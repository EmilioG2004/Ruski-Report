import { Injectable } from "@nestjs/common";

import { PostgresDatabase } from "../../database";
import type { ScorekeeperPrincipal } from "../security/scorekeeper-security.types";
import type {
  LiveScoringAction,
  LiveScoringAssignment,
  LiveScoringHistoryEntry,
  LiveScoringParticipant
} from "../live-scoring-wire";
import { LiveScoringPersistenceError } from "../../tournament-engine/persistence/live-scoring-contracts";
import type {
  LiveScoringState as DomainLiveScoringState,
  LiveScoringUndoFrame
} from "../../tournament-engine/scoring/live";
import {
  liveScoringState,
  liveScoringPhase,
  LiveScoringMatchTransportContext,
  LiveScoringParticipantPair,
  PersistedLiveScoringHistoryRow
} from "./live-scoring-command.mapper";
import type { LiveScoringProjectionNotification } from "./live-scoring-command.repository";

interface AssignmentRow extends RosterRow {
  tournament_name: string;
  match_status: "scheduled" | "in_progress";
  session_id: string | null;
  session_state: unknown | null;
  session_projection_version: string | number | null;
  lease_mode: string | null;
  lease_holder_id: string | null;
  lease_active: boolean;
}

interface RosterRow {
  tournament_id: string;
  public_tournament_id: string;
  match_id: string;
  public_match_id: string;
  side: string | number;
  team_id: string;
  team_name: string;
  membership_id: string;
  player_id: string;
  player_name: string;
  roster_slot: string | number;
}

interface HistoryRow {
  sequence: string | number;
  action: LiveScoringAction;
  occurrence_id: string | null;
  state_after: unknown;
  voided: boolean;
}

export interface LiveScoringHistorySlice {
  readonly entries: readonly PersistedLiveScoringHistoryRow[];
  readonly hasMore: boolean;
}

@Injectable()
export class LiveScoringCommandQueryRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async readUndoTarget(
    sessionId: string,
    sequence: number
  ): Promise<{ readonly action: LiveScoringAction; readonly frame: LiveScoringUndoFrame } | null> {
    const result = await this.database.query<{
      action: LiveScoringAction;
      frame: LiveScoringUndoFrame;
    }>(`
      SELECT action, undo_frame AS frame
      FROM engine_live_scoring_commands
      WHERE session_id = $1::uuid AND sequence = $2::bigint AND undo_frame IS NOT NULL
    `, [sessionId, sequence]);
    return result.rows[0] ?? null;
  }

  async listAssignments(
    principal: ScorekeeperPrincipal
  ): Promise<readonly LiveScoringAssignment[]> {
    const result = await this.database.query<AssignmentRow>(`
      SELECT tournament.id::text AS tournament_id,
             tournament.public_key AS public_tournament_id,
             tournament.name AS tournament_name,
             match.id::text AS match_id,
             match.public_key AS public_match_id,
             match.status AS match_status,
             scoring_session.id::text AS session_id,
             scoring_session.current_state AS session_state,
             scoring_session.latest_projection_version AS session_projection_version,
             slot.slot_number AS side,
             team.id::text AS team_id,
             team.name AS team_name,
             membership.id::text AS membership_id,
             player.id::text AS player_id,
             player.display_name AS player_name,
             membership.roster_slot,
             lease.mode AS lease_mode,
             lease.holder_id AS lease_holder_id,
             COALESCE(
               lease.released_at IS NULL
               AND lease.expires_at > clock_timestamp(),
               false
             ) AS lease_active
      FROM engine_matches match
      JOIN engine_tournaments tournament ON tournament.id = match.tournament_id
      JOIN scorekeeper_accounts account
        ON account.id = $1::uuid AND account.status = 'active'
      JOIN scorekeeper_sessions auth_session
        ON auth_session.id = $2::uuid
       AND auth_session.scorekeeper_id = account.id
       AND auth_session.credential_version = account.credential_version
       AND auth_session.revoked_at IS NULL
       AND auth_session.idle_expires_at > clock_timestamp()
       AND auth_session.expires_at > clock_timestamp()
      LEFT JOIN engine_live_scoring_sessions scoring_session
        ON scoring_session.tournament_id = match.tournament_id
       AND scoring_session.match_id = match.id
      JOIN engine_match_slots slot
        ON slot.tournament_id = match.tournament_id
       AND slot.match_id = match.id
       AND slot.slot_number IN (1, 2)
       AND slot.team_id IS NOT NULL
      JOIN engine_teams team
        ON team.tournament_id = slot.tournament_id AND team.id = slot.team_id
      JOIN engine_roster_memberships membership
        ON membership.tournament_id = team.tournament_id
       AND membership.team_id = team.id AND membership.closed_at IS NULL
      JOIN engine_players player
        ON player.tournament_id = membership.tournament_id
       AND player.id = membership.player_id
      LEFT JOIN engine_match_writer_leases lease ON lease.match_id = match.id
      WHERE NOT match.identity_only
        AND match.status IN ('scheduled', 'in_progress')
        AND (
          (match.stage = 'pod_play'
           AND tournament.lifecycle IN ('setup_published', 'pod_play'))
          OR (match.stage = 'playoffs' AND tournament.lifecycle = 'playoffs')
        )
        AND (
          scoring_session.status = 'open'
          OR (
            scoring_session.id IS NULL
            AND match.status = 'scheduled'
            AND match.score_availability = 'not_started'
            AND match.active_revision_id IS NULL
          )
        )
        AND EXISTS (
          SELECT 1 FROM scorekeeper_assignments assignment
          WHERE assignment.scorekeeper_id = account.id
            AND assignment.tournament_id = match.tournament_id
            AND assignment.revoked_at IS NULL
            AND (assignment.expires_at IS NULL
                 OR assignment.expires_at > clock_timestamp())
            AND (
              assignment.scope_kind = 'tournament'
              OR (assignment.scope_kind = 'match'
                  AND assignment.match_id = match.id)
            )
        )
      ORDER BY tournament.name, tournament.id, match.stage, match.sequence,
               match.id, slot.slot_number, membership.roster_slot, player.id
    `, [principal.scorekeeperId, principal.sessionId]);

    return assignmentsFromRows(result.rows, principal.sessionId);
  }

  async resolveAssignedMatch(
    principal: ScorekeeperPrincipal,
    matchId: string
  ): Promise<{ readonly tournamentId: string }> {
    const result = await this.database.query<{ tournament_id: string }>(`
      SELECT match.tournament_id::text AS tournament_id
      FROM engine_matches match
      JOIN scorekeeper_accounts account
        ON account.id = $1::uuid AND account.status = 'active'
      JOIN scorekeeper_sessions auth_session
        ON auth_session.id = $2::uuid
       AND auth_session.scorekeeper_id = account.id
       AND auth_session.credential_version = account.credential_version
       AND auth_session.revoked_at IS NULL
       AND auth_session.idle_expires_at > clock_timestamp()
       AND auth_session.expires_at > clock_timestamp()
      WHERE match.id = $3::uuid
        AND EXISTS (
          SELECT 1 FROM scorekeeper_assignments assignment
          WHERE assignment.scorekeeper_id = account.id
            AND assignment.tournament_id = match.tournament_id
            AND assignment.revoked_at IS NULL
            AND (assignment.expires_at IS NULL
                 OR assignment.expires_at > clock_timestamp())
            AND (
              assignment.scope_kind = 'tournament'
              OR (assignment.scope_kind = 'match'
                  AND assignment.match_id = match.id)
            )
        )
      LIMIT 1
    `, [principal.scorekeeperId, principal.sessionId, matchId]);
    const row = result.rows[0];
    if (row === undefined) assignmentRequired();
    return { tournamentId: row.tournament_id };
  }

  async readMatchContext(
    principal: ScorekeeperPrincipal,
    tournamentId: string,
    matchId: string
  ): Promise<LiveScoringMatchTransportContext> {
    const result = await this.database.query<RosterRow & { tournament_name: string }>(`
      SELECT tournament.id::text AS tournament_id,
             tournament.public_key AS public_tournament_id,
             tournament.name AS tournament_name,
             match.id::text AS match_id,
             match.public_key AS public_match_id,
             slot.slot_number AS side,
             team.id::text AS team_id,
             team.name AS team_name,
             membership.id::text AS membership_id,
             player.id::text AS player_id,
             player.display_name AS player_name,
             membership.roster_slot
      FROM engine_matches match
      JOIN engine_tournaments tournament ON tournament.id = match.tournament_id
      JOIN scorekeeper_accounts account
        ON account.id = $1::uuid AND account.status = 'active'
      JOIN scorekeeper_sessions auth_session
        ON auth_session.id = $2::uuid
       AND auth_session.scorekeeper_id = account.id
       AND auth_session.credential_version = account.credential_version
       AND auth_session.revoked_at IS NULL
       AND auth_session.idle_expires_at > clock_timestamp()
       AND auth_session.expires_at > clock_timestamp()
      JOIN engine_match_slots slot
        ON slot.tournament_id = match.tournament_id
       AND slot.match_id = match.id
       AND slot.slot_number IN (1, 2)
       AND slot.team_id IS NOT NULL
      JOIN engine_teams team
        ON team.tournament_id = slot.tournament_id AND team.id = slot.team_id
      JOIN engine_roster_memberships membership
        ON membership.tournament_id = team.tournament_id
       AND membership.team_id = team.id AND membership.closed_at IS NULL
      JOIN engine_players player
        ON player.tournament_id = membership.tournament_id
       AND player.id = membership.player_id
      WHERE match.tournament_id = $3::uuid AND match.id = $4::uuid
        AND EXISTS (
          SELECT 1 FROM scorekeeper_assignments assignment
          WHERE assignment.scorekeeper_id = account.id
            AND assignment.tournament_id = match.tournament_id
            AND assignment.revoked_at IS NULL
            AND (assignment.expires_at IS NULL
                 OR assignment.expires_at > clock_timestamp())
            AND (
              assignment.scope_kind = 'tournament'
              OR (assignment.scope_kind = 'match'
                  AND assignment.match_id = match.id)
            )
        )
      ORDER BY slot.slot_number, membership.roster_slot, player.id
    `, [principal.scorekeeperId, principal.sessionId, tournamentId, matchId]);
    const first = result.rows[0];
    if (first === undefined) assignmentRequired();
    return {
      tournamentId: first.tournament_id,
      matchId: first.match_id,
      publicTournamentId: first.public_tournament_id,
      publicMatchId: first.public_match_id,
      tournamentName: first.tournament_name,
      participants: participantsFromRows(result.rows)
    };
  }

  async readPublicProjectionNotification(
    tournamentId: string,
    matchId: string,
    version: number
  ): Promise<LiveScoringProjectionNotification | null> {
    const result = await this.database.query<{
      public_tournament_id: string;
      public_match_ids: string[];
      membership_may_have_changed: boolean;
    }>(`
      SELECT live.tournament_summary->>'id' AS public_tournament_id,
             ARRAY[live.match_summary->>'id'] AS public_match_ids,
             false AS membership_may_have_changed
      FROM engine_live_public_projection_checkpoints live
      WHERE live.tournament_id = $1::uuid AND live.match_id = $2::uuid
        AND live.projection_version = $3::bigint AND live.visibility = 'public'
      UNION ALL
      SELECT tournament.tournament_public_key,
             ARRAY(
               SELECT match.match_public_key
               FROM engine_public_match_projection_payloads match
               LEFT JOIN engine_public_match_projection_payloads previous
                 ON previous.tournament_id = match.tournament_id AND previous.match_id = match.match_id
                AND previous.projection_version = COALESCE(prior_live.baseline_projection_version, activation.previous_projection_version)
               WHERE match.tournament_id = tournament.tournament_id
                 AND match.projection_version = tournament.projection_version
                 AND (match.match_id = $2::uuid OR previous.summary_digest IS DISTINCT FROM match.summary_digest)
             ),
             true
      FROM engine_public_tournament_projection_payloads tournament
      JOIN engine_public_projection_activations activation
        ON activation.tournament_id = tournament.tournament_id AND activation.projection_version = tournament.projection_version
       AND activation.action = 'activate'
      LEFT JOIN engine_live_public_projection_checkpoints prior_live
        ON prior_live.tournament_id = activation.tournament_id
       AND prior_live.projection_version = activation.previous_projection_version
      WHERE tournament.tournament_id = $1::uuid AND tournament.projection_version = $3::bigint
        AND tournament.visibility = 'public'
    `, [tournamentId, matchId, version]);
    const row = result.rows[0];
    return row === undefined ? null : {
      publicTournamentId: row.public_tournament_id,
      changedPublicMatchIds: row.public_match_ids,
      membershipMayHaveChanged: row.membership_may_have_changed
    };
  }

  async findOpenSessionId(
    principal: ScorekeeperPrincipal,
    matchId: string
  ): Promise<string | null> {
    const result = await this.database.query<{ session_id: string }>(`
      SELECT scoring_session.id::text AS session_id
      FROM engine_live_scoring_sessions scoring_session
      JOIN engine_matches match
        ON match.tournament_id = scoring_session.tournament_id
       AND match.id = scoring_session.match_id
      WHERE scoring_session.match_id = $3::uuid
        AND scoring_session.status = 'open'
        AND EXISTS (
          SELECT 1
          FROM scorekeeper_accounts account
          JOIN scorekeeper_sessions auth_session
            ON auth_session.id = $2::uuid
           AND auth_session.scorekeeper_id = account.id
           AND auth_session.credential_version = account.credential_version
           AND auth_session.revoked_at IS NULL
           AND auth_session.idle_expires_at > clock_timestamp()
           AND auth_session.expires_at > clock_timestamp()
          JOIN scorekeeper_assignments assignment
            ON assignment.scorekeeper_id = account.id
           AND assignment.tournament_id = match.tournament_id
           AND assignment.revoked_at IS NULL
           AND (assignment.expires_at IS NULL
                OR assignment.expires_at > clock_timestamp())
           AND (
             assignment.scope_kind = 'tournament'
             OR (assignment.scope_kind = 'match'
                 AND assignment.match_id = match.id)
           )
          WHERE account.id = $1::uuid AND account.status = 'active'
        )
      LIMIT 1
    `, [principal.scorekeeperId, principal.sessionId, matchId]);
    return result.rows[0]?.session_id ?? null;
  }

  async readHistory(
    principal: ScorekeeperPrincipal,
    sessionId: string,
    pinnedVersion: number,
    beforeSequence: number,
    pageSize: number
  ): Promise<LiveScoringHistorySlice> {
    const result = await this.database.query<HistoryRow>(`
      SELECT command.sequence, command.action, command.occurrence_id,
             command.state_after,
             EXISTS (
               SELECT 1 FROM engine_live_scoring_commands reversal
               WHERE reversal.session_id = command.session_id
                 AND reversal.void_target_sequence = command.sequence
                 AND reversal.sequence <= $2::bigint
             ) AS voided
      FROM engine_live_scoring_commands command
      WHERE command.session_id = $1::uuid
        AND command.sequence <= $2::bigint
        AND command.sequence < $3::bigint
        AND EXISTS (
          SELECT 1
          FROM engine_live_scoring_sessions scoring_session
          JOIN scorekeeper_accounts account
            ON account.id = $5::uuid AND account.status = 'active'
          JOIN scorekeeper_sessions auth_session
            ON auth_session.id = $6::uuid
           AND auth_session.scorekeeper_id = account.id
           AND auth_session.credential_version = account.credential_version
           AND auth_session.revoked_at IS NULL
           AND auth_session.idle_expires_at > clock_timestamp()
           AND auth_session.expires_at > clock_timestamp()
          JOIN scorekeeper_assignments assignment
            ON assignment.scorekeeper_id = account.id
           AND assignment.tournament_id = scoring_session.tournament_id
           AND assignment.revoked_at IS NULL
           AND (assignment.expires_at IS NULL
                OR assignment.expires_at > clock_timestamp())
           AND (
             assignment.scope_kind = 'tournament'
             OR (assignment.scope_kind = 'match'
                 AND assignment.match_id = scoring_session.match_id)
           )
          WHERE scoring_session.id = command.session_id
        )
      ORDER BY command.sequence DESC
      LIMIT $4::integer
    `, [
      sessionId,
      pinnedVersion,
      beforeSequence,
      pageSize + 1,
      principal.scorekeeperId,
      principal.sessionId
    ]);
    const hasMore = result.rows.length > pageSize;
    return {
      entries: result.rows.slice(0, pageSize).map(historyEntry),
      hasMore
    };
  }
}

function assignmentsFromRows(
  rows: readonly AssignmentRow[],
  authSessionId: string
): readonly LiveScoringAssignment[] {
  const groups = new Map<string, AssignmentRow[]>();
  for (const row of rows) {
    const current = groups.get(row.match_id);
    if (current === undefined) groups.set(row.match_id, [row]);
    else current.push(row);
  }

  const assignments: LiveScoringAssignment[] = [];
  for (const matchRows of groups.values()) {
    const first = matchRows[0];
    if (first === undefined) continue;
    let participants: LiveScoringParticipantPair;
    let status = first.match_status;
    let phase: LiveScoringAssignment["phase"] = null;
    const persistedState = domainState(first.session_state);
    try {
      if (persistedState === null) {
        participants = participantsFromRows(matchRows);
      } else {
        const projectionVersion = safeVersion(first.session_projection_version);
        const state = liveScoringState({
          tournamentId: first.tournament_id,
          matchId: first.match_id,
          state: persistedState,
          projectionVersion
        }, participantsFromRows(matchRows));
        if (state.status === "final") continue;
        participants = state.participants;
        status = state.status;
        phase = state.phase;
      }
    } catch {
      // An incomplete roster is not an eligible scorekeeper assignment.
      continue;
    }
    const ownership = !first.lease_active
      ? "available" as const
      : first.lease_mode === "in_app_live" &&
          first.lease_holder_id === authSessionId
        ? "owned_by_this_session" as const
        : "busy" as const;
    assignments.push({
      tournamentId: first.tournament_id,
      tournamentName: first.tournament_name,
      matchId: first.match_id,
      participants,
      status,
      phase,
      ownership
    });
  }
  return assignments;
}

function participantsFromRows(rows: readonly RosterRow[]): LiveScoringParticipantPair {
  const participants = [1, 2].map((side) => {
    const sideRows = rows.filter((row) => Number(row.side) === side);
    const first = sideRows[0];
    if (first === undefined || sideRows.some((row) => row.team_id !== first.team_id)) {
      throw new Error("A live scoring participant has no stable active roster.");
    }
    const participant: LiveScoringParticipant = {
      side: side as 1 | 2,
      teamId: first.team_id,
      displayName: first.team_name,
      score: null,
      players: sideRows.map((row) => ({
        playerId: row.player_id,
        displayName: row.player_name,
        rosterMembershipId: row.membership_id,
        rosterSlot: Number(row.roster_slot)
      }))
    };
    return participant;
  });
  const first = participants[0];
  const second = participants[1];
  if (first === undefined || second === undefined || first.teamId === second.teamId) {
    throw new Error("Live scoring requires two distinct participant teams.");
  }
  return [first, second];
}

function historyEntry(row: HistoryRow): PersistedLiveScoringHistoryRow {
  const sequence = safeVersion(row.sequence);
  const state = domainState(row.state_after);
  if (state === null) throw new Error("A live scoring history checkpoint is invalid.");
  return {
    sequence,
    action: row.action,
    occurrenceId: row.occurrence_id,
    phase: state.phase === null ? null : liveScoringPhase(state.phase),
    turn: state.turn === null
      ? null
      : {
          turnNumber: state.turn.turnNumber,
          teamTurnOrder: state.turn.teamTurnOrder,
          shotInTeamTurn: state.turn.shotInTeamTurn
        },
    voided: row.voided
  };
}

function domainState(value: unknown): DomainLiveScoringState | null {
  if (!isRecord(value) || typeof value.sessionId !== "string" ||
      !Number.isSafeInteger(value.version) ||
      !["scheduled", "in_progress", "final"].includes(String(value.status)) ||
      !["not_started", "partial", "complete"].includes(
        String(value.scoreAvailability)
      ) || !isRecord(value.result)) {
    return null;
  }
  return value as unknown as DomainLiveScoringState;
}

function safeVersion(value: unknown): number {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && /^[0-9]+$/.test(value)
      ? Number(value)
      : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("A persisted live scoring version is invalid.");
  }
  return parsed;
}

function assignmentRequired(): never {
  throw new LiveScoringPersistenceError(
    "SCORER_ASSIGNMENT_REQUIRED",
    "The scorekeeper is not assigned to this match."
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
