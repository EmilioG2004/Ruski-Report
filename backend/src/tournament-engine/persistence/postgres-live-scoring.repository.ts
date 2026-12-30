import { randomUUID } from "node:crypto";

import { PostgresDatabase } from "../../database";
import {
  liveScoringCommandDigest,
  LiveScoringCommand
} from "../../live-scoring/live-scoring-wire";
import {
  ScorekeeperPrincipal,
  ScorekeeperSecurityRepository
} from "../../live-scoring/security";
import { TransactionContext } from "../../repositories/transaction";
import { isStableUuid, parseStableUuid, ScoringWriterMode } from "../domain";
import {
  applyLiveScoringAction,
  createLiveScoringState,
  LiveScoringStartRoster,
  LiveScoringState,
  LiveScoringStateError,
  LiveScoringUndoFrame
} from "../scoring/live";
import { RUSKI_CANONICAL_SCORING_RULES_VERSION } from "../scoring";
import { canonicalSha256 } from "../workbook/canonical-json";
import { TournamentEngineTransactionManager } from "./engine-transaction.manager";
import {
  EnginePersistenceInvariantError,
  EngineWriterLeaseConflictError
} from "./errors";
import {
  engineExecutor,
  EnginePostgresExecutor,
  liveProjectionWasReactivated,
  lockEngineMatch,
  lockEngineTournament,
  lockEngineTournamentForLiveUpdate,
  writeEngineAuditEvent,
  writeEngineJson
} from "./postgres-engine-executor";
import { PostgresMatchWriterRepository } from "./postgres-match-writer.repository";
import {
  insertCommand,
  readCommandReceipt,
  readSessionById,
  readSessionByMatch,
  readUndoFrame,
  ReceiptRow,
  requireSessionScope,
  SessionRow,
  updateSession
} from "./postgres-live-scoring.store";
import {
  ClaimLiveScoringSessionInput,
  ClaimLiveScoringSessionResult,
  LiveScoringMaterializationPort,
  LiveScoringMaterializationResult,
  LiveScoringOwnedLease,
  LiveScoringPersistenceError,
  LiveScoringSessionLeaseView,
  LiveScoringSessionRecord,
  PersistedLiveScoringReceipt,
  ReadLiveScoringReceiptInput,
  ReadLiveScoringSessionInput,
  ReleaseLiveScoringLeaseInput,
  RenewLiveScoringLeaseInput,
  SubmitLiveScoringCommandInput,
  SubmitLiveScoringCommandOutcome
} from "./live-scoring-contracts";

const LIVE_SCORING_STATE_SCHEMA_VERSION = 1;

interface MatchRow {
  status: string;
  score_availability: string;
  active_revision_id: string | null;
  identity_only: boolean;
  stage: string;
  lifecycle: string;
}

interface StartRosterRow {
  side: 1 | 2;
  team_id: string;
  team_name: string;
  membership_id: string;
  player_id: string;
  player_name: string;
  roster_slot: number;
}

interface LeaseViewRow {
  mode: ScoringWriterMode;
  holder_id: string;
  fencing_token: string | number;
  expires_at: Date | string;
  released_at: Date | string | null;
  active: boolean;
}

export class PostgresLiveScoringRepository {
  private readonly transactions: TournamentEngineTransactionManager;

  constructor(
    private readonly database: PostgresDatabase,
    private readonly materializer: LiveScoringMaterializationPort,
    private readonly writers = new PostgresMatchWriterRepository(database),
    private readonly security = new ScorekeeperSecurityRepository(database),
    transactions?: TournamentEngineTransactionManager
  ) {
    if (materializer === undefined ||
        typeof materializer.materializeInTransaction !== "function") {
      throw new TypeError("Live scoring requires a transactional materialization port.");
    }
    this.transactions = transactions ?? new TournamentEngineTransactionManager(database);
  }

  claim(
    input: ClaimLiveScoringSessionInput
  ): Promise<ClaimLiveScoringSessionResult> {
    validatePrincipal(input.principal);
    validateId(input.tournamentId, "tournamentId");
    validateId(input.matchId, "matchId");
    return this.transactions.run(
      (transaction) => this.claimInTransaction(input, transaction),
      { isolationLevel: "read committed" }
    );
  }

  readSession(
    input: ReadLiveScoringSessionInput
  ): Promise<LiveScoringSessionLeaseView> {
    validatePrincipal(input.principal);
    validateId(input.sessionId, "sessionId");
    return this.transactions.run(
      (transaction) => this.readSessionInTransaction(input, transaction),
      { isolationLevel: "read committed" }
    );
  }

  heartbeat(input: RenewLiveScoringLeaseInput): Promise<LiveScoringOwnedLease> {
    validatePrincipal(input.principal);
    validateId(input.sessionId, "sessionId");
    validateFence(input.fencingToken);
    return this.transactions.run(
      (transaction) => this.heartbeatInTransaction(input, transaction),
      { isolationLevel: "read committed" }
    );
  }

  release(input: ReleaseLiveScoringLeaseInput): Promise<boolean> {
    validatePrincipal(input.principal);
    validateId(input.sessionId, "sessionId");
    validateFence(input.fencingToken);
    return this.transactions.run(
      (transaction) => this.releaseInTransaction(input, transaction),
      { isolationLevel: "read committed" }
    );
  }

  submitCommand(
    input: SubmitLiveScoringCommandInput
  ): Promise<PersistedLiveScoringReceipt> {
    return this.submitCommandWithOutcome(input).then((outcome) => outcome.receipt);
  }

  async submitCommandWithOutcome(
    input: SubmitLiveScoringCommandInput
  ): Promise<SubmitLiveScoringCommandOutcome> {
    validatePrincipal(input.principal);
    validateId(input.sessionId, "sessionId");
    validateId(input.command.commandId, "commandId");
    validateFence(input.command.fencingToken);
    try {
      return await this.transactions.run(
        (transaction) => this.submitCommandInTransaction(input, transaction, false),
        { isolationLevel: "read committed" }
      );
    } catch (error) {
      if (!(error instanceof LiveProjectionBaselineResetRequired)) throw error;
      return this.transactions.run(
        (transaction) => this.submitCommandInTransaction(input, transaction, true),
        { isolationLevel: "read committed" }
      );
    }
  }

  readReceipt(
    input: ReadLiveScoringReceiptInput
  ): Promise<PersistedLiveScoringReceipt> {
    validatePrincipal(input.principal);
    validateId(input.sessionId, "sessionId");
    validateId(input.commandId, "commandId");
    return this.transactions.run(
      (transaction) => this.readReceiptInTransaction(input, transaction),
      { isolationLevel: "read committed" }
    );
  }

  private async claimInTransaction(
    input: ClaimLiveScoringSessionInput,
    transaction: TransactionContext
  ): Promise<ClaimLiveScoringSessionResult> {
    const executor = engineExecutor(this.database, transaction);
    await this.authorize(
      transaction,
      input.principal,
      input.tournamentId,
      input.matchId
    );
    await lockEngineTournamentForLiveUpdate(executor, input.tournamentId);
    await lockEngineMatch(executor, input.matchId);
    const existingRow = await readSessionByMatch(
      executor,
      input.tournamentId,
      input.matchId,
      true
    );
    let existing = existingRow === null ? null : sessionRecord(existingRow);
    if (existing !== null && existing.status !== "open") {
      return {
        acquired: false,
        session: existing,
        lease: { kind: "read_only", reason: existing.status === "finalized" ? "final" : "administrator_takeover" }
      };
    }
    const match = await lockMatch(executor, input.tournamentId, input.matchId);
    if (existing === null) {
      assertNewSessionEligibility(match);
      await assertResolvedParticipants(executor, input.tournamentId, input.matchId);
    } else {
      assertMatchState(existing, match);
    }

    const claimed = await this.writers.claimLiveInTransaction({
      tournamentId: input.tournamentId,
      matchId: input.matchId,
      holderId: input.principal.sessionId,
      leaseSeconds: input.leaseSeconds
    }, transaction);
    if (!claimed.acquired) return claimed;

    const created = existing === null;
    if (existing === null) {
      const sessionId = randomUUID();
      const state = createLiveScoringState(sessionId);
      const projectionVersion = await requireActiveProjectionVersion(
        executor,
        input.tournamentId
      );
      const result = await executor.query<SessionRow>(`
        INSERT INTO engine_live_scoring_sessions (
          id, tournament_id, match_id, status, current_version,
          state_schema_version, rules_version, current_state,
          current_state_digest, latest_projection_version,
          created_by_scorekeeper_id, created_by_auth_session_id
        ) VALUES (
          $1::uuid, $2::uuid, $3::uuid, 'open', 0,
          $4, $5, $6::jsonb, $7, $8::bigint, $9::uuid, $10::uuid
        )
        RETURNING *
      `, [
        sessionId,
        input.tournamentId,
        input.matchId,
        LIVE_SCORING_STATE_SCHEMA_VERSION,
        RUSKI_CANONICAL_SCORING_RULES_VERSION,
        writeEngineJson(state),
        canonicalSha256(state),
        projectionVersion,
        input.principal.scorekeeperId,
        input.principal.sessionId
      ]);
      const row = result.rows[0];
      if (row === undefined) invariant("Live scoring session creation returned no row.");
      existing = sessionRecord(row);
    }
    if (created || claimed.previous !== undefined) {
      const occurredAt = await readServerTime(executor);
      const takeover = claimed.previous !== undefined &&
        (claimed.previous.mode !== "in_app_live" ||
         claimed.previous.holderId !== input.principal.sessionId);
      await writeEngineAuditEvent(executor, input.tournamentId, {
        eventId: randomUUID(),
        commandType: takeover
          ? "live_scoring_writer_takeover"
          : "live_scoring_writer_claim",
        actor: { kind: "scorekeeper", id: input.principal.scorekeeperId },
        occurredAt,
        details: {
          liveScoringSessionId: existing.sessionId,
          actorAuthSessionId: input.principal.sessionId,
          fencingToken: claimed.lease.fencingToken,
          ...(claimed.previous === undefined ? {} : {
            previousMode: claimed.previous.mode,
            previousHolderId: claimed.previous.holderId,
            previousFencingToken: claimed.previous.fencingToken,
            previousExpiresAt: claimed.previous.expiresAt
          })
        }
      }, input.matchId);
    }
    return {
      acquired: true,
      created,
      session: existing,
      lease: claimed.lease
    };
  }

  private async readSessionInTransaction(
    input: ReadLiveScoringSessionInput,
    transaction: TransactionContext
  ): Promise<LiveScoringSessionLeaseView> {
    const executor = engineExecutor(this.database, transaction);
    const scope = await requireSessionScope(executor, input.sessionId);
    await this.authorize(
      transaction,
      input.principal,
      scope.tournament_id,
      scope.match_id
    );
    const row = await readSessionById(executor, input.sessionId, false);
    if (row === null) unavailable("The live scoring session is unavailable.");
    const session = sessionRecord(row);
    if (session.status === "handed_off") {
      return { session, lease: { kind: "read_only", reason: "administrator_takeover" } };
    }
    if (session.status === "finalized") {
      return { session, lease: { kind: "read_only", reason: "final" } };
    }
    const lease = await executor.query<LeaseViewRow>(`
      SELECT mode, holder_id, fencing_token, expires_at, released_at,
             released_at IS NULL AND expires_at > clock_timestamp() AS active
      FROM engine_match_writer_leases WHERE match_id = $1::uuid
    `, [scope.match_id]);
    const active = lease.rows[0];
    if (active === undefined || active.released_at !== null) {
      return { session, lease: { kind: "unclaimed" } };
    }
    if (!active.active) {
      return { session, lease: { kind: "read_only", reason: "expired" } };
    }
    if (active.mode === "in_app_live" &&
        active.holder_id === input.principal.sessionId) {
      return {
        session,
        lease: {
          kind: "owned",
          fencingToken: String(active.fencing_token),
          expiresAt: toIso(active.expires_at)
        }
      };
    }
    return {
      session,
      lease: { kind: "read_only", reason: active.mode === "in_app_live" ? "other_writer" : "administrator_takeover" }
    };
  }

  private async heartbeatInTransaction(
    input: RenewLiveScoringLeaseInput,
    transaction: TransactionContext
  ): Promise<LiveScoringOwnedLease> {
    const executor = engineExecutor(this.database, transaction);
    const scope = await requireSessionScope(executor, input.sessionId);
    await this.authorize(
      transaction,
      input.principal,
      scope.tournament_id,
      scope.match_id
    );
    await lockEngineMatch(executor, scope.match_id);
    try {
      return await this.writers.renewLiveInTransaction({
        tournamentId: scope.tournament_id,
        matchId: scope.match_id,
        holderId: input.principal.sessionId,
        fencingToken: input.fencingToken,
        leaseSeconds: input.leaseSeconds
      }, transaction);
    } catch (error) {
      throw mapWriterError(error);
    }
  }

  private async releaseInTransaction(
    input: ReleaseLiveScoringLeaseInput,
    transaction: TransactionContext
  ): Promise<boolean> {
    const executor = engineExecutor(this.database, transaction);
    const scope = await requireSessionScope(executor, input.sessionId);
    await this.authorize(
      transaction,
      input.principal,
      scope.tournament_id,
      scope.match_id
    );
    await lockEngineMatch(executor, scope.match_id);
    const released = await this.writers.releaseLiveInTransaction({
      tournamentId: scope.tournament_id,
      matchId: scope.match_id,
      holderId: input.principal.sessionId,
      fencingToken: input.fencingToken
    }, transaction);
    if (released) {
      const occurredAt = await readServerTime(executor);
      await writeEngineAuditEvent(executor, scope.tournament_id, {
        eventId: randomUUID(),
        commandType: "live_scoring_writer_release",
        actor: { kind: "scorekeeper", id: input.principal.scorekeeperId },
        occurredAt,
        details: {
          liveScoringSessionId: input.sessionId,
          actorAuthSessionId: input.principal.sessionId,
          fencingToken: input.fencingToken,
          reason: "explicit_release"
        }
      }, scope.match_id);
    }
    return released;
  }

  private async submitCommandInTransaction(
    input: SubmitLiveScoringCommandInput,
    transaction: TransactionContext,
    forceExclusiveTournamentGate: boolean
  ): Promise<SubmitLiveScoringCommandOutcome> {
    const executor = engineExecutor(this.database, transaction);
    const scope = await requireSessionScope(executor, input.sessionId);
    await this.authorize(
      transaction,
      input.principal,
      scope.tournament_id,
      scope.match_id
    );
    const digest = liveScoringCommandDigest(input.command);
    const replay = await readCommandReceipt(
      executor,
      input.sessionId,
      input.command.commandId
    );
    if (replay !== null) {
      return {
        receipt: replayReceipt(replay, input.principal, digest),
        replayed: true
      };
    }

    if (forceExclusiveTournamentGate || requiresExclusiveTournamentGate(input.command)) {
      await lockEngineTournament(executor, scope.tournament_id);
    } else {
      await lockEngineTournamentForLiveUpdate(executor, scope.tournament_id);
      if (await liveProjectionWasReactivated(executor, scope.tournament_id)) {
        throw new LiveProjectionBaselineResetRequired();
      }
    }
    await lockEngineMatch(executor, scope.match_id);

    // Close the race between the optimistic receipt lookup and the match lock.
    const committed = await readCommandReceipt(
      executor,
      input.sessionId,
      input.command.commandId
    );
    if (committed !== null) {
      return {
        receipt: replayReceipt(committed, input.principal, digest),
        replayed: true
      };
    }
    const match = await lockMatch(executor, scope.tournament_id, scope.match_id);
    const sessionRow = await readSessionById(executor, input.sessionId, true);
    if (sessionRow === null) unavailable("The live scoring session is unavailable.");
    const session = sessionRecord(sessionRow);
    if (session.status !== "open") {
      unavailable("A finalized or handed-off scorecard cannot accept commands.");
    }
    assertMatchState(session, match);
    try {
      await this.writers.assertLiveFenceInTransaction({
        tournamentId: scope.tournament_id,
        matchId: scope.match_id,
        holderId: input.principal.sessionId,
        fencingToken: input.command.fencingToken
      }, transaction);
    } catch (error) {
      throw mapWriterError(error);
    }

    const occurredAt = await readServerTime(executor);
    const targetUndoFrame = input.command.action.kind === "undo"
      ? await readUndoFrame(
        executor,
        input.sessionId,
        input.command.action.targetSequence
      )
      : undefined;
    const startRoster = input.command.action.kind === "start"
      ? await readStartRoster(executor, scope.tournament_id, scope.match_id)
      : undefined;
    let transition;
    try {
      transition = applyLiveScoringAction({
        state: session.state,
        commandId: input.command.commandId,
        expectedVersion: input.command.expectedVersion,
        occurredAt,
        action: input.command.action,
        ...(targetUndoFrame === undefined ? {} : { targetUndoFrame }),
        ...(startRoster === undefined ? {} : { startRoster })
      });
    } catch (error) {
      throw mapStateError(error);
    }

    const materialized = await this.materializer.materializeInTransaction({
      tournamentId: scope.tournament_id,
      matchId: scope.match_id,
      sessionId: input.sessionId,
      principal: input.principal,
      command: input.command,
      occurredAt,
      previousState: session.state,
      transition
    }, transaction);
    await validateMaterialization(
      executor,
      scope.tournament_id,
      session.projectionVersion,
      transition.state,
      materialized
    );
    const receipt: PersistedLiveScoringReceipt = {
      commandId: input.command.commandId,
      acceptedVersion: transition.state.version,
      projectionVersion: materialized.projectionVersion,
      stateAfterCommand: transition.state
    };
    await insertCommand(executor, {
      session,
      principal: input.principal,
      command: input.command,
      digest,
      occurredAt,
      transition,
      projectionVersion: materialized.projectionVersion,
      receipt
    });
    await updateSession(executor, {
      session,
      transition,
      commandId: input.command.commandId,
      projectionVersion: materialized.projectionVersion,
      occurredAt,
      started: input.command.action.kind === "start",
      finalizedRevisionId: materialized.finalizedRevisionId
    });
    await writeEngineAuditEvent(executor, scope.tournament_id, {
      eventId: randomUUID(),
      commandType: `live_scoring_${input.command.action.kind}`,
      actor: { kind: "scorekeeper", id: input.principal.scorekeeperId },
      occurredAt,
      details: {
        liveScoringSessionId: input.sessionId,
        commandId: input.command.commandId,
        acceptedVersion: transition.state.version,
        projectionVersion: materialized.projectionVersion
      }
    }, scope.match_id);
    if (input.command.action.kind === "finalize") {
      const released = await this.writers.releaseLiveInTransaction({
        tournamentId: scope.tournament_id,
        matchId: scope.match_id,
        holderId: input.principal.sessionId,
        fencingToken: input.command.fencingToken
      }, transaction);
      if (!released) {
        throw new LiveScoringPersistenceError(
          "SCORING_WRITER_CONFLICT",
          "The live scoring writer changed before finalization committed."
        );
      }
      await writeEngineAuditEvent(executor, scope.tournament_id, {
        eventId: randomUUID(),
        commandType: "live_scoring_writer_release",
        actor: { kind: "scorekeeper", id: input.principal.scorekeeperId },
        occurredAt,
        details: {
          liveScoringSessionId: input.sessionId,
          actorAuthSessionId: input.principal.sessionId,
          fencingToken: input.command.fencingToken,
          reason: "match_finalized"
        }
      }, scope.match_id);
    }
    return { receipt, replayed: false };
  }

  private async readReceiptInTransaction(
    input: ReadLiveScoringReceiptInput,
    transaction: TransactionContext
  ): Promise<PersistedLiveScoringReceipt> {
    const executor = engineExecutor(this.database, transaction);
    const scope = await requireSessionScope(executor, input.sessionId);
    await this.authorize(
      transaction,
      input.principal,
      scope.tournament_id,
      scope.match_id
    );
    const row = await readCommandReceipt(executor, input.sessionId, input.commandId);
    if (row === null || row.actor_scorekeeper_id !== input.principal.scorekeeperId) {
      throw new LiveScoringPersistenceError(
        "SCORING_RECEIPT_NOT_FOUND",
        "The live scoring command receipt was not found."
      );
    }
    return parseReceipt(row.receipt);
  }

  private async authorize(
    transaction: TransactionContext,
    principal: ScorekeeperPrincipal,
    tournamentId: string,
    matchId: string
  ): Promise<void> {
    const authorization = await this.security.inspectMatchAuthorization(
      transaction,
      { principal, tournamentId, matchId }
    );
    if (authorization.kind === "invalid_identity") {
      throw new LiveScoringPersistenceError(
        "SCORER_AUTH_REQUIRED",
        "The scorekeeper identity is no longer authorized."
      );
    }
    if (authorization.kind === "unassigned") {
      throw new LiveScoringPersistenceError(
        "SCORER_ASSIGNMENT_REQUIRED",
        "The scorekeeper is not assigned to this match."
      );
    }
  }
}

function requiresExclusiveTournamentGate(command: LiveScoringCommand): boolean {
  return command.action.kind === "start" || command.action.kind === "finalize";
}

class LiveProjectionBaselineResetRequired extends Error {}

async function lockMatch(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  matchId: string
): Promise<MatchRow> {
  const result = await executor.query<MatchRow>(`
    SELECT match.status, match.score_availability, match.active_revision_id,
           match.identity_only, match.stage, tournament.lifecycle
    FROM engine_matches match
    JOIN engine_tournaments tournament ON tournament.id = match.tournament_id
    WHERE match.tournament_id = $1::uuid AND match.id = $2::uuid
    FOR UPDATE OF match
  `, [tournamentId, matchId]);
  const row = result.rows[0];
  const lifecycleEligible = row?.stage === "pod_play"
    ? row.lifecycle === "setup_published" || row.lifecycle === "pod_play"
    : row?.stage === "playoffs" && row.lifecycle === "playoffs";
  if (row === undefined || row.identity_only || !lifecycleEligible) {
    unavailable("The canonical match is not eligible for live scoring.");
  }
  return row;
}

function assertNewSessionEligibility(match: MatchRow): void {
  if (match.status !== "scheduled" ||
      match.score_availability !== "not_started" ||
      match.active_revision_id !== null) {
    unavailable("A new live scorecard requires an unscored scheduled match.");
  }
}

function assertMatchState(session: LiveScoringSessionRecord, match: MatchRow): void {
  const expected = session.state.status === "scheduled"
    ? { status: "scheduled", scoreAvailability: "not_started" }
    : session.state.status === "in_progress"
      ? { status: "in_progress", scoreAvailability: "partial" }
      : { status: "final", scoreAvailability: "complete" };
  if (match.status !== expected.status ||
      match.score_availability !== expected.scoreAvailability) {
    throw new LiveScoringPersistenceError(
      "SCORING_VERSION_STALE",
      "The canonical match no longer matches the live scoring checkpoint."
    );
  }
}

async function assertResolvedParticipants(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  matchId: string
): Promise<void> {
  const result = await executor.query<{ side_count: string; team_count: string }>(`
    SELECT count(*)::text AS side_count,
           count(DISTINCT team_id)::text AS team_count
    FROM engine_match_slots
    WHERE tournament_id = $1::uuid AND match_id = $2::uuid
      AND slot_number IN (1, 2) AND team_id IS NOT NULL
  `, [tournamentId, matchId]);
  if (result.rows[0]?.side_count !== "2" || result.rows[0]?.team_count !== "2") {
    unavailable("Live scoring requires two resolved participant teams.");
  }
}

async function readStartRoster(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  matchId: string
): Promise<LiveScoringStartRoster> {
  const result = await executor.query<StartRosterRow>(`
    SELECT slot.slot_number AS side, team.id::text AS team_id,
           team.name AS team_name, membership.id::text AS membership_id,
           player.id::text AS player_id, player.display_name AS player_name,
           membership.roster_slot
    FROM engine_match_slots slot
    JOIN engine_teams team
      ON team.tournament_id = slot.tournament_id AND team.id = slot.team_id
    JOIN engine_roster_memberships membership
      ON membership.tournament_id = team.tournament_id
     AND membership.team_id = team.id AND membership.closed_at IS NULL
    JOIN engine_players player
      ON player.tournament_id = membership.tournament_id
     AND player.id = membership.player_id
    WHERE slot.tournament_id = $1::uuid AND slot.match_id = $2::uuid
      AND slot.slot_number IN (1, 2) AND slot.team_id IS NOT NULL
    ORDER BY slot.slot_number, membership.roster_slot, player.id
  `, [tournamentId, matchId]);
  const teams = [1, 2].map((side) => {
    const rows = result.rows.filter((row) => Number(row.side) === side);
    const first = rows[0];
    if (first === undefined || rows.some((row) => row.team_id !== first.team_id)) {
      unavailable("A live scoring participant has no stable active roster.");
    }
    return {
      side: side as 1 | 2,
      teamId: parseStableUuid(first.team_id, "tournament_team"),
      displayName: first.team_name,
      players: rows.map((row) => ({
        playerId: parseStableUuid(row.player_id, "tournament_player"),
        rosterMembershipId: parseStableUuid(
          row.membership_id,
          "roster_membership"
        ),
        displayName: row.player_name,
        rosterSlot: Number(row.roster_slot)
      }))
    };
  });
  const first = teams[0];
  const second = teams[1];
  if (first === undefined || second === undefined) {
    unavailable("Live scoring requires exactly two participant teams.");
  }
  return { teams: [first, second] };
}

async function requireActiveProjectionVersion(
  executor: EnginePostgresExecutor,
  tournamentId: string
): Promise<number> {
  const result = await executor.query<{ projection_version: string | number }>(`
    SELECT projection_version
    FROM engine_active_projection_versions
    WHERE tournament_id = $1::uuid
  `, [tournamentId]);
  const value = result.rows[0]?.projection_version;
  if (value === undefined) {
    unavailable("Live scoring requires an active public projection baseline.");
  }
  return safeVersion(value, "projection version", false);
}

function sessionRecord(row: SessionRow): LiveScoringSessionRecord {
  if (row.state_schema_version !== LIVE_SCORING_STATE_SCHEMA_VERSION ||
      row.rules_version !== RUSKI_CANONICAL_SCORING_RULES_VERSION) {
    invariant("The persisted live scoring state schema is unsupported.");
  }
  const version = safeVersion(row.current_version, "session version", true);
  const state = parseState(row.current_state, row.id, version);
  if (canonicalSha256(state) !== row.current_state_digest) {
    invariant("The persisted live scoring state digest is invalid.");
  }
  return {
    sessionId: row.id,
    tournamentId: row.tournament_id,
    matchId: row.match_id,
    status: row.status,
    version,
    state,
    projectionVersion: safeVersion(
      row.latest_projection_version,
      "projection version",
      false
    ),
    createdAt: toIso(row.created_at),
    startedAt: nullableIso(row.started_at),
    finalizedAt: nullableIso(row.finalized_at),
    finalizedRevisionId: row.finalized_revision_id
  };
}

function replayReceipt(
  row: ReceiptRow,
  principal: ScorekeeperPrincipal,
  digest: string
): PersistedLiveScoringReceipt {
  if (row.actor_scorekeeper_id !== principal.scorekeeperId ||
      row.payload_digest !== digest) {
    throw new LiveScoringPersistenceError(
      "SCORING_COMMAND_REUSED",
      "The command identifier is already bound to a different command."
    );
  }
  return parseReceipt(row.receipt);
}

async function validateMaterialization(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  previousProjectionVersion: number,
  state: LiveScoringState,
  result: LiveScoringMaterializationResult
): Promise<void> {
  const projectionVersion = safeVersion(
    result.projectionVersion,
    "projection version",
    false
  );
  if (projectionVersion <= previousProjectionVersion) {
    invariant("Live scoring materialization did not advance the projection version.");
  }
  const active = await executor.query<{ projection_version: string | number }>(`
    SELECT projection_version FROM engine_active_projection_versions
    WHERE tournament_id = $1::uuid
  `, [tournamentId]);
  const activeVersion = active.rows[0]?.projection_version;
  if (activeVersion === undefined ||
      safeVersion(activeVersion, "active projection version", false) !==
        projectionVersion) {
    invariant("Live scoring materialization did not activate its projection version.");
  }
  if (state.status === "final") {
    if (result.finalizedRevisionId === undefined ||
        !isStableUuid(result.finalizedRevisionId)) {
      invariant("Final materialization must return its canonical revision id.");
    }
  } else if (result.finalizedRevisionId !== undefined) {
    invariant("A non-final materialization cannot return a final revision id.");
  }
}

async function readServerTime(
  executor: EnginePostgresExecutor
): Promise<string> {
  const result = await executor.query<{ occurred_at: Date | string }>(`
    SELECT clock_timestamp() AS occurred_at
  `);
  const value = result.rows[0]?.occurred_at;
  if (value === undefined) invariant("PostgreSQL returned no command time.");
  return toIso(value);
}

function parseState(
  value: unknown,
  sessionId: string,
  version: number
): LiveScoringState {
  if (!isRecord(value) || value.sessionId !== sessionId ||
      value.version !== version ||
      !["scheduled", "in_progress", "final"].includes(String(value.status)) ||
      !["not_started", "partial", "complete"].includes(
        String(value.scoreAvailability)
      ) || !isRecord(value.result)) {
    invariant("The persisted live scoring checkpoint is malformed.");
  }
  return value as unknown as LiveScoringState;
}

function parseReceipt(value: unknown): PersistedLiveScoringReceipt {
  if (!isRecord(value) || typeof value.commandId !== "string" ||
      !isStableUuid(value.commandId)) {
    invariant("The persisted live scoring receipt is malformed.");
  }
  const acceptedVersion = safeVersion(
    value.acceptedVersion,
    "accepted version",
    false
  );
  const projectionVersion = safeVersion(
    value.projectionVersion,
    "projection version",
    false
  );
  if (!isRecord(value.stateAfterCommand) ||
      typeof value.stateAfterCommand.sessionId !== "string") {
    invariant("The persisted live scoring receipt has no checkpoint.");
  }
  const stateAfterCommand = parseState(
    value.stateAfterCommand,
    value.stateAfterCommand.sessionId,
    acceptedVersion
  );
  return {
    commandId: value.commandId,
    acceptedVersion,
    projectionVersion,
    stateAfterCommand
  };
}

function validatePrincipal(principal: ScorekeeperPrincipal): void {
  validateId(principal.scorekeeperId, "scorekeeperId");
  validateId(principal.sessionId, "scorekeeperSessionId");
}

function validateId(value: string, field: string): void {
  if (!isStableUuid(value)) {
    throw new TypeError(`${field} must be a non-nil UUID.`);
  }
}

function validateFence(value: string): void {
  if (!/^[1-9][0-9]{0,18}$/.test(value) ||
      BigInt(value) > 9223372036854775807n) {
    throw new TypeError("fencingToken must be a positive PostgreSQL bigint.");
  }
}

function safeVersion(
  value: unknown,
  label: string,
  allowZero: boolean
): number {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && /^[0-9]+$/.test(value)
      ? Number(value)
      : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
    invariant(`The persisted ${label} is outside the JSON-safe range.`);
  }
  return parsed;
}

function toIso(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.valueOf())) {
    invariant("A persisted live scoring timestamp is invalid.");
  }
  return date.toISOString();
}

function nullableIso(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapWriterError(error: unknown): unknown {
  if (error instanceof EngineWriterLeaseConflictError) {
    return new LiveScoringPersistenceError(
      "SCORING_WRITER_CONFLICT",
      "This device no longer owns the live scoring writer lease."
    );
  }
  return error;
}

function mapStateError(error: unknown): unknown {
  if (error instanceof LiveScoringStateError) {
    return new LiveScoringPersistenceError(error.code, error.message);
  }
  return error;
}

function unavailable(message: string): never {
  throw new LiveScoringPersistenceError("SCORING_ACTION_UNAVAILABLE", message);
}

function invariant(message: string): never {
  throw new EnginePersistenceInvariantError(message);
}
