import { QueryResult, QueryResultRow } from "pg";

import { PostgresDatabase } from "../../database";
import { getPostgresTransactionClient } from "../../database/postgres-transaction-context";
import { TransactionContext } from "../../repositories/transaction";
import { EngineAuditCommand, EngineMetadata } from "./contracts";

export interface EnginePostgresExecutor {
  query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[]
  ): Promise<QueryResult<Row>>;
}

export function engineExecutor(
  database: PostgresDatabase,
  transaction: TransactionContext
): EnginePostgresExecutor {
  return getPostgresTransactionClient(transaction);
}

export async function lockEngineTournament(
  executor: EnginePostgresExecutor,
  tournamentId: string
): Promise<void> {
  await executor.query(
    `
      SELECT pg_advisory_xact_lock(
        hashtextextended('engine:tournament:' || $1::text, 0)
      )
    `,
    [tournamentId]
  );
}

/** Acquire before the match lock. A shared holder must never upgrade to exclusive. */
export async function lockEngineTournamentForLiveUpdate(
  executor: EnginePostgresExecutor,
  tournamentId: string
): Promise<void> {
  await executor.query(
    `
      SELECT pg_advisory_xact_lock_shared(
        hashtextextended('engine:tournament:' || $1::text, 0)
      )
    `,
    [tournamentId]
  );
}

export async function lockEngineMatch(
  executor: EnginePostgresExecutor,
  matchId: string
): Promise<void> {
  await executor.query(
    `
      SELECT pg_advisory_xact_lock(
        hashtextextended('engine:match:' || $1::text, 0)
      )
    `,
    [matchId]
  );
}

/** A rollback can point at a baseline that already has a different checkpoint history. */
export async function liveProjectionWasReactivated(
  executor: EnginePostgresExecutor,
  tournamentId: string
): Promise<boolean> {
  const result = await executor.query<{ reactivated: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM engine_projection_versions newer
      WHERE newer.tournament_id = active.tournament_id
        AND newer.version > active.projection_version AND newer.activated_at IS NOT NULL
    ) AS reactivated
    FROM engine_active_projection_versions active
    WHERE active.tournament_id = $1::uuid
  `, [tournamentId]);
  return result.rows[0]?.reactivated === true;
}

export async function writeEngineAuditEvent(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  audit: EngineAuditCommand,
  matchId?: string
): Promise<void> {
  await executor.query(
    `
      INSERT INTO engine_audit_events (
        id, tournament_id, match_id, command_type, actor_kind, actor_id,
        correlation_id, causation_id, occurred_at, details
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
        $7::uuid, $8::uuid, $9, $10::jsonb
      )
    `,
    [
      audit.eventId,
      tournamentId,
      matchId ?? null,
      audit.commandType,
      audit.actor.kind,
      audit.actor.id ?? null,
      audit.correlationId ?? null,
      audit.causationId ?? null,
      audit.occurredAt,
      writeEngineJson(audit.details ?? {})
    ]
  );
}

export function writeEngineJson(value: EngineMetadata | unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Tournament engine values must be JSON-serializable.");
  }
  return serialized;
}
