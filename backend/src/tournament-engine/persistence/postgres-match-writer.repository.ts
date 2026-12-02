import { PostgresDatabase } from "../../database";
import { TransactionContext } from "../../repositories/transaction";
import { ScoringWriterMode } from "../domain";
import {
  AcquireMatchWriterInput,
  MatchWriterRepositoryContract,
  MatchWriterLeaseResult,
  ReleaseMatchWriterInput
} from "./contracts";
import { TournamentEngineTransactionManager } from "./engine-transaction.manager";
import {
  EnginePersistenceInvariantError,
  EngineWriterLeaseConflictError
} from "./errors";
import {
  engineExecutor,
  EnginePostgresExecutor,
  lockEngineMatch,
  lockEngineTournament
} from "./postgres-engine-executor";

interface WriterLeaseRow {
  mode: ScoringWriterMode;
  holder_id: string;
  fencing_token: string | number;
  expires_at: Date | string;
  released_at: Date | string | null;
  active: boolean;
}

interface AcquiredWriterLeaseRow {
  fencing_token: string | number;
  expires_at: Date | string;
}

export interface LiveMatchWriterFence {
  readonly tournamentId: string;
  readonly matchId: string;
  readonly holderId: string;
  readonly fencingToken: string;
}

export interface LiveMatchWriterLease {
  readonly fencingToken: string;
  readonly expiresAt: string;
}

export type LiveMatchWriterClaim =
  | {
      readonly acquired: true;
      readonly lease: LiveMatchWriterLease;
      readonly previous?: LiveMatchWriterLease & {
        readonly mode: ScoringWriterMode;
        readonly holderId: string;
      };
    }
  | {
      readonly acquired: false;
      readonly activeMode: ScoringWriterMode;
      readonly expiresAt: string;
    };

export class PostgresMatchWriterRepository
implements MatchWriterRepositoryContract {
  private readonly transactions: TournamentEngineTransactionManager;

  constructor(
    private readonly database: PostgresDatabase,
    transactions?: TournamentEngineTransactionManager
  ) {
    this.transactions = transactions ?? new TournamentEngineTransactionManager(database);
  }

  acquire(input: AcquireMatchWriterInput): Promise<MatchWriterLeaseResult> {
    return this.transactions.run((transaction) =>
      this.acquireInTransaction(input, transaction)
    );
  }

  release(input: ReleaseMatchWriterInput): Promise<boolean> {
    return this.transactions.run((transaction) =>
      this.releaseInTransaction(input, transaction)
    );
  }

  /** The caller holds the match lock and has verified the requesting assignment. */
  async claimLiveInTransaction(
    input: Omit<LiveMatchWriterFence, "fencingToken"> & { readonly leaseSeconds: number },
    transaction: TransactionContext
  ): Promise<LiveMatchWriterClaim> {
    assertLiveLeaseDuration(input.leaseSeconds);
    const executor = engineExecutor(this.database, transaction);
    await assertMatchScope(executor, input.tournamentId, input.matchId);
    const existing = await lockWriterLease(executor, input.matchId);

    if (existing?.active) {
      if (existing.mode === "in_app_live" && existing.holder_id === input.holderId) {
        return { acquired: true, lease: liveLease(existing) };
      }
      if (existing.mode !== "in_app_live" ||
          await isEligibleLiveHolder(executor, input, existing.holder_id)) {
        return {
          acquired: false,
          activeMode: existing.mode,
          expiresAt: liveLease(existing).expiresAt
        };
      }
    }

    const result = await executor.query<AcquiredWriterLeaseRow>(`
      WITH server_time AS (SELECT clock_timestamp() AS acquired_at)
      INSERT INTO engine_match_writer_leases (
        match_id, mode, holder_id, fencing_token, acquired_at, expires_at
      )
      SELECT $1::uuid, 'in_app_live', $2, 1, acquired_at,
             acquired_at + make_interval(secs => $3::integer)
      FROM server_time
      ON CONFLICT (match_id) DO UPDATE SET
        mode = EXCLUDED.mode,
        holder_id = EXCLUDED.holder_id,
        fencing_token = engine_match_writer_leases.fencing_token + 1,
        acquired_at = EXCLUDED.acquired_at,
        expires_at = EXCLUDED.expires_at,
        released_at = NULL,
        metadata = '{}'::jsonb
      RETURNING fencing_token, expires_at
    `, [input.matchId, input.holderId, input.leaseSeconds]);
    const row = result.rows[0];
    if (row === undefined) {
      throw new EnginePersistenceInvariantError("Live scoring did not acquire its writer lease.");
    }
    return {
      acquired: true,
      lease: liveLease(row),
      ...(existing === undefined ? {} : {
        previous: { ...liveLease(existing), mode: existing.mode, holderId: existing.holder_id }
      })
    };
  }

  async assertLiveFenceInTransaction(
    input: LiveMatchWriterFence,
    transaction: TransactionContext
  ): Promise<LiveMatchWriterLease> {
    const executor = engineExecutor(this.database, transaction);
    const lease = await lockWriterLease(executor, input.matchId);
    if (lease === undefined || lease.mode !== "in_app_live" || !lease.active ||
        lease.holder_id !== input.holderId || String(lease.fencing_token) !== input.fencingToken) {
      throw liveFenceConflict();
    }
    return liveLease(lease);
  }

  /** Heartbeat serializes on the match lease without acquiring the tournament gate. */
  async renewLiveInTransaction(
    input: LiveMatchWriterFence & { readonly leaseSeconds: number },
    transaction: TransactionContext
  ): Promise<LiveMatchWriterLease> {
    assertLiveLeaseDuration(input.leaseSeconds);
    const executor = engineExecutor(this.database, transaction);
    const result = await executor.query<AcquiredWriterLeaseRow>(`
      WITH server_time AS (SELECT clock_timestamp() AS renewed_at)
      UPDATE engine_match_writer_leases lease
      SET expires_at = server_time.renewed_at + make_interval(secs => $4::integer)
      FROM server_time
      WHERE lease.match_id = $1::uuid AND lease.mode = 'in_app_live'
        AND lease.holder_id = $2 AND lease.fencing_token = $3::bigint
        AND lease.released_at IS NULL AND lease.expires_at > server_time.renewed_at
      RETURNING lease.fencing_token, lease.expires_at
    `, [input.matchId, input.holderId, input.fencingToken, input.leaseSeconds]);
    const row = result.rows[0];
    if (row === undefined) throw liveFenceConflict();
    return liveLease(row);
  }

  async releaseLiveInTransaction(
    input: LiveMatchWriterFence,
    transaction: TransactionContext
  ): Promise<boolean> {
    const executor = engineExecutor(this.database, transaction);
    const released = await executor.query(`
      UPDATE engine_match_writer_leases
      SET released_at = clock_timestamp()
      WHERE match_id = $1::uuid AND mode = 'in_app_live'
        AND holder_id = $2 AND fencing_token = $3::bigint AND released_at IS NULL
    `, [input.matchId, input.holderId, input.fencingToken]);
    return released.rowCount === 1;
  }

  async acquireInTransaction(
    input: AcquireMatchWriterInput,
    transaction: TransactionContext
  ): Promise<MatchWriterLeaseResult> {
    const requestedAcquiredAt = Date.parse(input.acquiredAt);
    const requestedExpiresAt = Date.parse(input.expiresAt);
    const requestedDurationMilliseconds = requestedExpiresAt - requestedAcquiredAt;
    if (
      !Number.isFinite(requestedAcquiredAt) ||
      !Number.isFinite(requestedExpiresAt) ||
      !Number.isSafeInteger(requestedDurationMilliseconds) ||
      requestedDurationMilliseconds <= 0
    ) {
      throw new EnginePersistenceInvariantError(
        "Writer lease timestamps must define a positive finite duration."
      );
    }

    const executor = engineExecutor(this.database, transaction);
    await lockEngineTournament(executor, input.tournamentId);
    await lockEngineMatch(executor, input.matchId);
    await assertMatchScope(executor, input.tournamentId, input.matchId);
    if (input.mode !== "in_app_live") {
      await assertNoOpenLiveStream(executor, input.tournamentId, input.matchId);
    }
    const existing = await lockWriterLease(executor, input.matchId);

    if (
      existing !== undefined &&
      existing.active
    ) {
      return {
        acquired: false,
        activeMode: existing.mode,
        activeHolderId: existing.holder_id,
        expiresAt: new Date(existing.expires_at).toISOString()
      };
    }

    const fencingToken = Number(existing?.fencing_token ?? 0) + 1;
    const acquired = await executor.query<AcquiredWriterLeaseRow>(
      `
        WITH server_time AS (
          SELECT clock_timestamp() AS acquired_at
        )
        INSERT INTO engine_match_writer_leases (
          match_id, mode, holder_id, fencing_token, acquired_at, expires_at,
          released_at, metadata
        )
        SELECT $1::uuid, $2, $3, $4,
               server_time.acquired_at,
               server_time.acquired_at + ($5::bigint * interval '1 millisecond'),
               NULL,
               '{}'::jsonb
        FROM server_time
        ON CONFLICT (match_id) DO UPDATE SET
          mode = EXCLUDED.mode,
          holder_id = EXCLUDED.holder_id,
          fencing_token = EXCLUDED.fencing_token,
          acquired_at = EXCLUDED.acquired_at,
          expires_at = EXCLUDED.expires_at,
          released_at = NULL,
          metadata = EXCLUDED.metadata
        RETURNING fencing_token, expires_at
      `,
      [
        input.matchId,
        input.mode,
        input.holderId,
        fencingToken,
        requestedDurationMilliseconds
      ]
    );
    const storedLease = acquired.rows[0];
    if (storedLease === undefined) {
      throw new EnginePersistenceInvariantError(
        "Writer lease acquisition did not return its server-owned expiration."
      );
    }

    return {
      acquired: true,
      fencingToken: Number(storedLease.fencing_token),
      expiresAt: new Date(storedLease.expires_at).toISOString()
    };
  }

  async releaseInTransaction(
    input: ReleaseMatchWriterInput,
    transaction: TransactionContext
  ): Promise<boolean> {
    const executor = engineExecutor(this.database, transaction);
    await lockEngineTournament(executor, input.tournamentId);
    await lockEngineMatch(executor, input.matchId);
    await assertMatchScope(executor, input.tournamentId, input.matchId);
    const released = await executor.query(
      `
        UPDATE engine_match_writer_leases
        SET released_at = clock_timestamp()
        WHERE match_id = $1::uuid
          AND holder_id = $2
          AND fencing_token = $3
          AND released_at IS NULL
      `,
      [
        input.matchId,
        input.holderId,
        input.fencingToken
      ]
    );
    return released.rowCount === 1;
  }
}

async function assertNoOpenLiveStream(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  matchId: string
): Promise<void> {
  const result = await executor.query(`
    SELECT 1 FROM engine_live_scoring_sessions
    WHERE tournament_id = $1::uuid AND match_id = $2::uuid
      AND status = 'open' AND started_at IS NOT NULL
  `, [tournamentId, matchId]);
  if (result.rows.length > 0) {
    throw new EngineWriterLeaseConflictError(
      "Hand off the open live scorecard before applying a workbook or operator correction."
    );
  }
}

function liveLease(row: AcquiredWriterLeaseRow): LiveMatchWriterLease {
  return {
    fencingToken: String(row.fencing_token),
    expiresAt: new Date(row.expires_at).toISOString()
  };
}

function assertLiveLeaseDuration(leaseSeconds: number): void {
  if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 300) {
    throw new EnginePersistenceInvariantError("Live writer lease duration must be between 1 and 300 seconds.");
  }
}

function liveFenceConflict(): EngineWriterLeaseConflictError {
  return new EngineWriterLeaseConflictError(
    "The live match writer lease is missing, expired, released, or superseded."
  );
}

async function isEligibleLiveHolder(
  executor: EnginePostgresExecutor,
  input: { readonly tournamentId: string; readonly matchId: string },
  holderId: string
): Promise<boolean> {
  const result = await executor.query<{ eligible: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM scorekeeper_sessions session
      JOIN scorekeeper_accounts account ON account.id = session.scorekeeper_id
      WHERE session.id::text = $1
        AND account.status = 'active' AND session.credential_version = account.credential_version
        AND session.revoked_at IS NULL AND session.expires_at > clock_timestamp()
        AND session.idle_expires_at > clock_timestamp()
        AND EXISTS (
          SELECT 1 FROM scorekeeper_assignments assignment
          WHERE assignment.scorekeeper_id = account.id AND assignment.tournament_id = $2::uuid
            AND (assignment.scope_kind = 'tournament' OR assignment.match_id = $3::uuid)
            AND assignment.revoked_at IS NULL
            AND (assignment.expires_at IS NULL OR assignment.expires_at > clock_timestamp())
        )
    ) AS eligible
  `, [holderId, input.tournamentId, input.matchId]);
  return result.rows[0]?.eligible === true;
}

export async function assertEngineWriterFence(
  executor: EnginePostgresExecutor,
  input: {
    matchId: string;
    mode: ScoringWriterMode;
    holderId: string;
    fencingToken: number;
    checkedAt: string;
  }
): Promise<void> {
  if (!Number.isFinite(Date.parse(input.checkedAt))) {
    throw new EnginePersistenceInvariantError(
      "Writer fence observation time must be a valid timestamp."
    );
  }
  const result = await executor.query<WriterLeaseRow>(
    `
      SELECT mode, holder_id, fencing_token, expires_at, released_at,
             released_at IS NULL AND expires_at > clock_timestamp() AS active
      FROM engine_match_writer_leases
      WHERE match_id = $1::uuid
      FOR UPDATE
    `,
    [input.matchId]
  );
  const lease = result.rows[0];
  const valid =
    lease !== undefined &&
    lease.mode === input.mode &&
    lease.holder_id === input.holderId &&
    Number(lease.fencing_token) === input.fencingToken &&
    lease.active;

  if (!valid) {
    throw new EngineWriterLeaseConflictError(
      "The match writer lease is missing, expired, released, or superseded."
    );
  }
}

async function assertMatchScope(
  executor: EnginePostgresExecutor,
  tournamentId: string,
  matchId: string
): Promise<void> {
  const result = await executor.query(
    `
      SELECT 1
      FROM engine_matches
      WHERE id = $1::uuid
        AND tournament_id = $2::uuid
        AND NOT identity_only
      FOR UPDATE
    `,
    [matchId, tournamentId]
  );
  if (result.rows[0] === undefined) {
    throw new EnginePersistenceInvariantError(
      "Writable match was not found in the selected tournament."
    );
  }
}

async function lockWriterLease(
  executor: EnginePostgresExecutor,
  matchId: string
): Promise<WriterLeaseRow | undefined> {
  const result = await executor.query<WriterLeaseRow>(
    `
      SELECT mode, holder_id, fencing_token, expires_at, released_at,
             released_at IS NULL AND expires_at > clock_timestamp() AS active
      FROM engine_match_writer_leases
      WHERE match_id = $1::uuid
      FOR UPDATE
    `,
    [matchId]
  );
  return result.rows[0];
}
