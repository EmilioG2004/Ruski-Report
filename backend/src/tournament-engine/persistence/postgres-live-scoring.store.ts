import type { LiveScoringCommand } from "../../live-scoring/live-scoring-wire";
import type { ScorekeeperPrincipal } from "../../live-scoring/security/scorekeeper-security.types";
import type { MatchRevisionEventInput } from "./contracts";
import {
  applyLiveScoringAction,
  createLiveScoringState,
  LiveScoringState,
  LiveScoringTransition,
  LiveScoringUndoFrame
} from "../scoring/live";
import { canonicalSha256 } from "../workbook/canonical-json";
import { EnginePersistenceConflictError, EnginePersistenceInvariantError } from "./errors";
import {
  LiveScoringPersistenceError,
  LiveScoringSessionRecord,
  PersistedLiveScoringReceipt
} from "./live-scoring-contracts";
import { EnginePostgresExecutor, writeEngineJson } from "./postgres-engine-executor";

export interface SessionScopeRow {
  id: string;
  tournament_id: string;
  match_id: string;
}

export interface SessionRow extends SessionScopeRow {
  status: "open" | "finalized" | "handed_off";
  current_version: string | number;
  state_schema_version: number;
  rules_version: number;
  current_state: unknown;
  current_state_digest: string;
  latest_projection_version: string | number;
  created_at: Date | string;
  started_at: Date | string | null;
  finalized_at: Date | string | null;
  finalized_revision_id: string | null;
}

export interface ReceiptRow {
  actor_scorekeeper_id: string;
  payload_digest: string;
  receipt: unknown;
}

export async function requireSessionScope(
  executor: EnginePostgresExecutor,
  sessionId: string
): Promise<SessionScopeRow> {
  const result = await executor.query<SessionScopeRow>(`
    SELECT id, tournament_id, match_id FROM engine_live_scoring_sessions
    WHERE id = $1::uuid
  `, [sessionId]);
  const row = result.rows[0];
  if (row === undefined) {
    throw new LiveScoringPersistenceError(
      "SCORER_ASSIGNMENT_REQUIRED",
      "The live scoring session is unavailable to this scorekeeper."
    );
  }
  return row;
}

export async function readSessionById(
  executor: EnginePostgresExecutor,
  sessionId: string,
  lock: boolean
): Promise<SessionRow | null> {
  return (await executor.query<SessionRow>(`
    SELECT * FROM engine_live_scoring_sessions
    WHERE id = $1::uuid
    ${lock ? "FOR UPDATE" : ""}
  `, [sessionId])).rows[0] ?? null;
}

export async function readSessionByMatch(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  matchId: string,
  lock: boolean
): Promise<SessionRow | null> {
  return (await executor.query<SessionRow>(`
    SELECT * FROM engine_live_scoring_sessions
    WHERE tournament_id = $1::uuid AND match_id = $2::uuid
    ${lock ? "FOR UPDATE" : ""}
  `, [tournamentId, matchId])).rows[0] ?? null;
}

export async function readCommandReceipt(
  executor: EnginePostgresExecutor,
  sessionId: string,
  commandId: string
): Promise<ReceiptRow | null> {
  return (await executor.query<ReceiptRow>(`
    SELECT actor_scorekeeper_id, payload_digest, receipt
    FROM engine_live_scoring_commands
    WHERE session_id = $1::uuid AND command_id = $2::uuid
  `, [sessionId, commandId])).rows[0] ?? null;
}

export async function readUndoFrame(
  executor: EnginePostgresExecutor,
  sessionId: string,
  sequence: number
): Promise<LiveScoringUndoFrame | undefined> {
  const result = await executor.query<{ undo_frame: LiveScoringUndoFrame | null }>(`
    SELECT undo_frame FROM engine_live_scoring_commands
    WHERE session_id = $1::uuid AND sequence = $2::bigint
  `, [sessionId, sequence]);
  return result.rows[0]?.undo_frame ?? undefined;
}

export async function readEffectiveLiveScoringEvents(
  executor: EnginePostgresExecutor,
  sessionId: string,
  pinnedVersion: number
): Promise<readonly MatchRevisionEventInput[]> {
  const result = await executor.query<{ canonical_event: MatchRevisionEventInput }>(`
    SELECT occurrence.canonical_event
    FROM engine_live_scoring_commands occurrence
    WHERE occurrence.session_id = $1::uuid
      AND occurrence.sequence <= $2::bigint AND occurrence.canonical_event IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM engine_live_scoring_commands reversal
        WHERE reversal.session_id = occurrence.session_id
          AND reversal.void_target_sequence = occurrence.sequence
          AND reversal.sequence <= $2::bigint
      )
    ORDER BY occurrence.sequence
  `, [sessionId, pinnedVersion]);
  return result.rows.map((row) => row.canonical_event);
}

/** Reconstruct one pinned head for recovery and qualification, outside the scoring hot path. */
export async function replayPersistedLiveScoringState(
  executor: EnginePostgresExecutor,
  sessionId: string
): Promise<LiveScoringState> {
  const session = await readSessionById(executor, sessionId, false);
  if (session === null) {
    throw new EnginePersistenceInvariantError("The live scorecard checkpoint is unavailable.");
  }
  const commands = await executor.query<{
    sequence: string | number;
    command_id: string;
    expected_version: string | number;
    occurred_at: Date | string;
    action: LiveScoringCommand["action"];
    state_after: LiveScoringState;
    state_after_digest: string;
  }>(`
    SELECT sequence, command_id, expected_version, occurred_at, action,
           state_after, state_after_digest
    FROM engine_live_scoring_commands
    WHERE session_id = $1::uuid AND sequence <= $2::bigint
    ORDER BY sequence
  `, [sessionId, session.current_version]);

  let state = createLiveScoringState(sessionId);
  const undoFrames = new Map<number, LiveScoringUndoFrame>();
  for (const row of commands.rows) {
    const sequence = Number(row.sequence);
    if (sequence !== state.version + 1) {
      throw new EnginePersistenceInvariantError("The live scorecard history has a missing command.");
    }
    const { action } = row;
    const transition = applyLiveScoringAction({
      state,
      action,
      commandId: row.command_id,
      expectedVersion: Number(row.expected_version),
      occurredAt: new Date(row.occurred_at).toISOString(),
      ...(action.kind === "start" && row.state_after.roster !== null
        ? { startRoster: row.state_after.roster }
        : {}),
      ...(action.kind === "undo"
        ? { targetUndoFrame: undoFrames.get(action.targetSequence) }
        : {})
    });
    if (canonicalSha256(transition.state) !== row.state_after_digest) {
      throw new EnginePersistenceInvariantError("A replayed live scoring command disagrees with its checkpoint.");
    }
    if (transition.undoFrame !== null) undoFrames.set(sequence, transition.undoFrame);
    state = transition.state;
  }
  if (state.version !== Number(session.current_version) ||
      canonicalSha256(state) !== session.current_state_digest) {
    throw new EnginePersistenceInvariantError("The live scorecard projection disagrees with its accepted history.");
  }
  return state;
}

export async function insertCommand(
  executor: EnginePostgresExecutor,
  input: {
    readonly session: LiveScoringSessionRecord;
    readonly principal: ScorekeeperPrincipal;
    readonly command: LiveScoringCommand;
    readonly digest: string;
    readonly occurredAt: string;
    readonly transition: LiveScoringTransition;
    readonly projectionVersion: number;
    readonly receipt: PersistedLiveScoringReceipt;
  }
): Promise<void> {
  const { session, principal, command, transition } = input;
  const { canonicalEvent, undoFrame, voidInstruction, state } = transition;
  await executor.query(`
    INSERT INTO engine_live_scoring_commands (
      session_id, sequence, command_id, actor_scorekeeper_id, actor_auth_session_id,
      expected_version, fencing_token, payload_digest, action_kind, action, occurred_at,
      occurrence_id, canonical_event, undo_frame, void_target_sequence,
      void_target_occurrence_id, void_instruction, projection_version, state_after,
      state_after_digest, receipt
    ) VALUES (
      $1::uuid, $2::bigint, $3::uuid, $4::uuid, $5::uuid,
      $6::bigint, $7::bigint, $8, $9, $10::jsonb, $11::timestamptz,
      $12::uuid, $13::jsonb, $14::jsonb, $15::bigint,
      $16::uuid, $17::jsonb, $18::bigint, $19::jsonb, $20, $21::jsonb
    )
  `, [
    session.sessionId, state.version, command.commandId, principal.scorekeeperId, principal.sessionId,
    command.expectedVersion, command.fencingToken, input.digest, command.action.kind,
    writeEngineJson(command.action), input.occurredAt, canonicalEvent?.id ?? null,
    nullableJson(canonicalEvent), nullableJson(undoFrame), voidInstruction?.targetSequence ?? null,
    voidInstruction?.targetOccurrenceId ?? null, nullableJson(voidInstruction), input.projectionVersion,
    writeEngineJson(state), canonicalSha256(state), writeEngineJson(input.receipt)
  ]);
}

export async function updateSession(
  executor: EnginePostgresExecutor,
  input: {
    readonly session: LiveScoringSessionRecord;
    readonly transition: LiveScoringTransition;
    readonly commandId: string;
    readonly projectionVersion: number;
    readonly occurredAt: string;
    readonly started: boolean;
    readonly finalizedRevisionId?: string;
  }
): Promise<void> {
  const { session, transition: { state } } = input;
  const result = await executor.query(`
    UPDATE engine_live_scoring_sessions
    SET current_version = $3::bigint,
        current_state = $4::jsonb,
        current_state_digest = $5,
        current_undo_target_sequence = $6::bigint,
        latest_projection_version = $7::bigint,
        last_command_id = $8::uuid,
        started_at = CASE WHEN $9::boolean THEN COALESCE(started_at, $10::timestamptz)
                     ELSE started_at END,
        finalized_at = CASE WHEN $11::uuid IS NOT NULL THEN $10::timestamptz END,
        finalized_revision_id = $11::uuid,
        status = CASE WHEN $11::uuid IS NOT NULL THEN 'finalized' ELSE 'open' END,
        updated_at = $10::timestamptz
    WHERE id = $1::uuid AND current_version = $2::bigint AND status = 'open'
  `, [
    session.sessionId, session.version, state.version, writeEngineJson(state), canonicalSha256(state),
    state.undoTargetSequence, input.projectionVersion, input.commandId, input.started, input.occurredAt,
    input.finalizedRevisionId ?? null
  ]);
  if (result.rowCount !== 1) {
    throw new EnginePersistenceConflictError("Live scorecard checkpoint changed during publication.");
  }
}

function nullableJson(value: unknown): string | null {
  return value === null || value === undefined ? null : writeEngineJson(value);
}
