import { Injectable } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { QueryResultRow } from "pg";

import { PostgresDatabase } from "../../database";
import { TournamentEngineTransactionManager } from "../../tournament-engine/persistence/engine-transaction.manager";
import {
  engineExecutor,
  lockEngineMatch,
  lockEngineTournament,
  writeEngineAuditEvent
} from "../../tournament-engine/persistence/postgres-engine-executor";
import {
  ScorekeeperAssignmentSummary,
  ScorekeeperDisableImpact,
  ScorekeeperInvitationSummary,
  ScorekeeperManagementSnapshot,
  ScorekeeperRosterEntry,
  ScorekeeperTournamentOption,
  ScorekeeperWriterImpact
} from "./scorekeeper-management.types";

interface AccountRow extends QueryResultRow {
  id: string;
  login_name: string;
  display_name: string;
  status: "active" | "disabled";
  created_at: Date | string;
  last_authenticated_at: Date | string | null;
  active_session_count: number | string;
}

interface InvitationRow extends QueryResultRow {
  id: string;
  login_name: string;
  display_name: string;
  invitation_state: "invited" | "expired";
  created_at: Date | string;
  expires_at: Date | string;
}

interface AssignmentRow extends QueryResultRow {
  id: string;
  scorekeeper_id: string;
  scope_kind: "tournament" | "match";
  tournament_id: string;
  tournament_name: string;
  match_id: string | null;
  match_public_key: string | null;
  match_stage: string | null;
  match_sequence: number | string | null;
  expires_at: Date | string | null;
  effective: boolean;
}

interface WriterImpactRow extends QueryResultRow {
  scorekeeper_id: string;
  tournament_id: string;
  tournament_name: string;
  match_id: string;
  match_public_key: string;
  match_stage: string;
  match_sequence: number | string;
  expires_at: Date | string;
}

interface TournamentRow extends QueryResultRow {
  id: string;
  name: string;
  lifecycle: string;
}

interface MatchOptionRow extends QueryResultRow {
  tournament_id: string;
  id: string;
  public_key: string;
  stage: string;
  sequence: number | string;
  status: string;
  live_scoring_session_id: string | null;
  live_scoring_version: string | null;
}

@Injectable()
export class ScorekeeperManagementRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async list(): Promise<ScorekeeperManagementSnapshot> {
    const [accounts, invitations, assignments, impacts, targets] =
      await Promise.all([
        this.listAccounts(),
        this.listInvitations(),
        this.listAssignments(),
        this.listWriterImpact(),
        this.listAssignmentTargets()
      ]);
    return {
      scorekeepers: attachAccountDetails(accounts, assignments, impacts),
      invitations,
      tournaments: targets
    };
  }

  async disableImpact(scorekeeperId: string): Promise<ScorekeeperDisableImpact | null> {
    const [accounts, assignments, impacts] = await Promise.all([
      this.listAccounts(scorekeeperId),
      this.listAssignments(scorekeeperId),
      this.listWriterImpact(scorekeeperId)
    ]);
    const scorekeeper = attachAccountDetails(accounts, assignments, impacts)[0];
    if (scorekeeper === undefined) {
      return null;
    }
    return {
      scorekeeper,
      confirmationDigest: disableImpactDigest(scorekeeper)
    };
  }

  async assignmentBelongsTo(
    scorekeeperId: string,
    assignmentId: string
  ): Promise<boolean> {
    const result = await this.database.query(
      `
        SELECT id
        FROM scorekeeper_assignments
        WHERE id = $1::uuid AND scorekeeper_id = $2::uuid
          AND revoked_at IS NULL
      `,
      [assignmentId, scorekeeperId]
    );
    return result.rows[0] !== undefined;
  }

  async handoffLiveScorecard(
    sessionId: string,
    expectedVersion: number,
    administratorId: string,
    reason: string
  ): Promise<"handed_off" | "unavailable" | "changed"> {
    return new TournamentEngineTransactionManager(this.database).run(async (transaction) => {
      const executor = engineExecutor(this.database, transaction);
      const scope = (await executor.query<{ tournament_id: string; match_id: string }>(`
        SELECT tournament_id::text, match_id::text FROM engine_live_scoring_sessions WHERE id = $1::uuid
      `, [sessionId])).rows[0];
      if (scope === undefined) return "unavailable";
      await lockEngineTournament(executor, scope.tournament_id);
      await lockEngineMatch(executor, scope.match_id);
      const scorecard = (await executor.query<{ status: string; current_version: string; started_at: Date | null }>(`
        SELECT status, current_version::text, started_at
        FROM engine_live_scoring_sessions WHERE id = $1::uuid FOR UPDATE
      `, [sessionId])).rows[0];
      if (scorecard === undefined || scorecard.started_at === null || scorecard.status === "finalized") {
        return "unavailable";
      }
      if (Number(scorecard.current_version) !== expectedVersion) return "changed";
      if (scorecard.status === "handed_off") return "handed_off";

      const time = (await executor.query<{ occurred_at: string }>(`
        UPDATE engine_live_scoring_sessions
        SET status = 'handed_off', handed_off_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE id = $1::uuid RETURNING handed_off_at::text AS occurred_at
      `, [sessionId])).rows[0];
      if (time === undefined) throw new Error("The live scorecard handoff did not update its session.");
      await executor.query(`
        UPDATE engine_match_writer_leases
        SET released_at = $2::timestamptz
        WHERE match_id = $1::uuid AND mode = 'in_app_live' AND released_at IS NULL
      `, [scope.match_id, time.occurred_at]);
      await writeEngineAuditEvent(executor, scope.tournament_id, {
        eventId: randomUUID(),
        commandType: "live_scoring_handed_off_to_workbook",
        actor: { kind: "administrator", id: administratorId },
        occurredAt: new Date(time.occurred_at).toISOString(),
        details: { sessionId, version: expectedVersion, reason }
      }, scope.match_id);
      return "handed_off";
    }, { isolationLevel: "read committed" });
  }

  private async listAccounts(scorekeeperId?: string): Promise<AccountRow[]> {
    const result = await this.database.query<AccountRow>(
      `
        SELECT account.id, account.login_name, account.display_name,
               account.status, account.created_at,
               account.last_authenticated_at,
               count(session.id) FILTER (
                 WHERE account.status = 'active'
                   AND session.revoked_at IS NULL
                   AND session.idle_expires_at > clock_timestamp()
                   AND session.expires_at > clock_timestamp()
                   AND session.credential_version = account.credential_version
               )::integer AS active_session_count
        FROM scorekeeper_accounts account
        LEFT JOIN scorekeeper_sessions session
          ON session.scorekeeper_id = account.id
        WHERE ($1::uuid IS NULL OR account.id = $1::uuid)
        GROUP BY account.id
        ORDER BY account.display_name, account.login_name, account.id
      `,
      [scorekeeperId ?? null]
    );
    return result.rows;
  }

  private async listInvitations(): Promise<ScorekeeperInvitationSummary[]> {
    const result = await this.database.query<InvitationRow>(
      `
        SELECT invitation.id, invitation.login_name, invitation.display_name,
               CASE WHEN invitation.expires_at > clock_timestamp()
                 THEN 'invited' ELSE 'expired' END AS invitation_state,
               invitation.created_at, invitation.expires_at
        FROM scorekeeper_invitations invitation
        WHERE invitation.accepted_at IS NULL
          AND invitation.revoked_at IS NULL
        ORDER BY invitation.created_at DESC, invitation.id DESC
      `
    );
    return result.rows.map((row) => ({
      id: row.id,
      loginName: row.login_name,
      displayName: row.display_name,
      state: row.invitation_state,
      createdAt: iso(row.created_at),
      expiresAt: iso(row.expires_at)
    }));
  }

  private async listAssignments(scorekeeperId?: string): Promise<AssignmentRow[]> {
    const result = await this.database.query<AssignmentRow>(
      `
        SELECT assignment.id, assignment.scorekeeper_id,
               assignment.scope_kind, assignment.tournament_id,
               tournament.name AS tournament_name,
               assignment.match_id, match.public_key AS match_public_key,
               match.stage AS match_stage, match.sequence AS match_sequence,
               assignment.expires_at,
               (assignment.expires_at IS NULL OR
                 assignment.expires_at > clock_timestamp()) AS effective
        FROM scorekeeper_assignments assignment
        JOIN engine_tournaments tournament
          ON tournament.id = assignment.tournament_id
        LEFT JOIN engine_matches match
          ON match.tournament_id = assignment.tournament_id
         AND match.id = assignment.match_id
        WHERE assignment.revoked_at IS NULL
          AND ($1::uuid IS NULL OR assignment.scorekeeper_id = $1::uuid)
        ORDER BY tournament.year DESC, tournament.name,
                 assignment.scope_kind, match.sequence, assignment.id
      `,
      [scorekeeperId ?? null]
    );
    return result.rows;
  }

  private async listWriterImpact(scorekeeperId?: string): Promise<WriterImpactRow[]> {
    const result = await this.database.query<WriterImpactRow>(
      `
        SELECT session.scorekeeper_id, match.tournament_id,
               tournament.name AS tournament_name, match.id AS match_id,
               match.public_key AS match_public_key, match.stage AS match_stage,
               match.sequence AS match_sequence, lease.expires_at
        FROM engine_match_writer_leases lease
        JOIN scorekeeper_sessions session
          ON session.id::text = lease.holder_id
        JOIN engine_matches match ON match.id = lease.match_id
        JOIN engine_tournaments tournament ON tournament.id = match.tournament_id
        WHERE lease.mode = 'in_app_live'
          AND lease.released_at IS NULL
          AND lease.expires_at > clock_timestamp()
          AND ($1::uuid IS NULL OR session.scorekeeper_id = $1::uuid)
        ORDER BY lease.expires_at, match.tournament_id, match.id
      `,
      [scorekeeperId ?? null]
    );
    return result.rows;
  }

  private async listAssignmentTargets(): Promise<ScorekeeperTournamentOption[]> {
    const [tournaments, matches] = await Promise.all([
      this.database.query<TournamentRow>(
        `
          SELECT id, name, lifecycle
          FROM engine_tournaments
          WHERE lifecycle IN (
            'setup_published', 'pod_play', 'seeding_review', 'playoffs'
          )
          ORDER BY year DESC, name, id
        `
      ),
      this.database.query<MatchOptionRow>(
        `
          SELECT match.tournament_id, match.id, match.public_key, match.stage, match.sequence, match.status,
                 session.id::text AS live_scoring_session_id, session.current_version::text AS live_scoring_version
          FROM engine_matches match
          LEFT JOIN engine_live_scoring_sessions session
            ON session.match_id = match.id AND session.tournament_id = match.tournament_id
           AND session.status = 'open' AND session.started_at IS NOT NULL
          WHERE NOT match.identity_only
            AND match.status IN ('scheduled', 'in_progress', 'postponed')
          ORDER BY match.tournament_id, match.stage, match.sequence, match.id
        `
      )
    ]);
    return tournaments.rows.map((tournament) => ({
      id: tournament.id,
      name: tournament.name,
      lifecycle: tournament.lifecycle,
      matches: matches.rows
        .filter((match) => match.tournament_id === tournament.id)
        .map((match) => ({
          id: match.id,
          label: matchLabel(
            match.public_key,
            match.stage,
            Number(match.sequence)
          ),
          status: match.status,
          ...(match.live_scoring_session_id == null || match.live_scoring_version == null ? {} : {
            liveScorecard: { sessionId: match.live_scoring_session_id, version: Number(match.live_scoring_version) }
          })
        }))
    }));
  }
}

function attachAccountDetails(
  accounts: readonly AccountRow[],
  assignments: readonly AssignmentRow[],
  impacts: readonly WriterImpactRow[]
): ScorekeeperRosterEntry[] {
  return accounts.map((account) => {
    const accountAssignments = assignments
      .filter((assignment) => assignment.scorekeeper_id === account.id)
      .map(mapAssignment)
      .map((assignment) => ({
        ...assignment,
        effective: account.status === "active" && assignment.effective
      }));
    return {
      id: account.id,
      loginName: account.login_name,
      displayName: account.display_name,
      state: account.status,
      createdAt: iso(account.created_at),
      ...(account.last_authenticated_at === null
        ? {}
        : { lastAuthenticatedAt: iso(account.last_authenticated_at) }),
      activeSessionCount: Number(account.active_session_count),
      assignments: accountAssignments,
      writerImpact: impacts
        .filter((impact) => impact.scorekeeper_id === account.id)
        .map(mapWriterImpact)
    };
  });
}

function mapAssignment(row: AssignmentRow): ScorekeeperAssignmentSummary {
  return {
    id: row.id,
    scopeKind: row.scope_kind,
    tournamentId: row.tournament_id,
    tournamentName: row.tournament_name,
    ...(row.match_id === null
      ? {}
      : {
          matchId: row.match_id,
          matchLabel: matchLabel(
            row.match_public_key ?? row.match_id,
            row.match_stage ?? "match",
            Number(row.match_sequence ?? 0)
          )
        }),
    ...(row.expires_at === null ? {} : { expiresAt: iso(row.expires_at) }),
    effective: row.effective
  };
}

function mapWriterImpact(row: WriterImpactRow): ScorekeeperWriterImpact {
  return {
    tournamentId: row.tournament_id,
    tournamentName: row.tournament_name,
    matchId: row.match_id,
    matchLabel: matchLabel(
      row.match_public_key,
      row.match_stage,
      Number(row.match_sequence)
    ),
    expiresAt: iso(row.expires_at)
  };
}

function matchLabel(publicKey: string, stage: string, sequence: number): string {
  const stageLabel = stage.split("_").join(" ");
  return `${stageLabel} ${sequence} · ${publicKey}`;
}

function disableImpactDigest(scorekeeper: ScorekeeperRosterEntry): string {
  const canonical = JSON.stringify({
    contract: "scorekeeper-disable-impact-v1",
    scorekeeperId: scorekeeper.id,
    state: scorekeeper.state,
    activeSessionCount: scorekeeper.activeSessionCount,
    assignments: scorekeeper.assignments
      .filter((assignment) => assignment.effective)
      .map((assignment) => assignment.id)
      .sort(),
    writerMatches: scorekeeper.writerImpact.map((impact) => impact.matchId).sort()
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
