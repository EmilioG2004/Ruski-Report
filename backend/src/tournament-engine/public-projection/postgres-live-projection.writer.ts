import { randomUUID } from "node:crypto";

import { PostgresDatabase } from "../../database";
import type { TransactionContext } from "../../repositories/transaction";
import { parseStableUuid } from "../domain";
import { EnginePersistenceInvariantError } from "../persistence/errors";
import type { LiveScoringMaterializationInput } from "../persistence/live-scoring-contracts";
import {
  engineExecutor,
  liveProjectionWasReactivated,
  writeEngineAuditEvent,
  writeEngineJson
} from "../persistence/postgres-engine-executor";
import { PostgresProjectionRepository } from "../persistence/postgres-projection.repository";
import { digestCanonicalPublicJson } from "./canonical-json";
import type {
  CanonicalPublicMatch,
  CanonicalPublicTournamentSummary,
  PublicTournamentLifecycle
} from "./contracts";
import { buildLiveMatchStub, liveMatchSummary } from "./live-match-projection";

interface ProjectionHead {
  readonly projection_version: string;
  readonly baseline_version: string;
  readonly row_version: string;
  readonly public_key: string;
  readonly game_type: string;
  readonly year: number;
  readonly name: string;
  readonly lifecycle: PublicTournamentLifecycle;
  readonly visibility: "public" | "private";
}

export class PostgresLiveProjectionWriter {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly projections: PostgresProjectionRepository
  ) {}

  /** The match gate/lock is already held by the live command repository. */
  async publishInTransaction(
    input: LiveScoringMaterializationInput & { readonly canonicalRevisionId?: string },
    transaction: TransactionContext
  ): Promise<number> {
    const executor = engineExecutor(this.database, transaction);
    const activeVersion = (await executor.query<{ projection_version: string }>(`
      SELECT projection_version::text
      FROM engine_active_projection_versions
      WHERE tournament_id = $1::uuid
      FOR UPDATE
    `, [input.tournamentId])).rows[0]?.projection_version;
    if (activeVersion === undefined) {
      throw new EnginePersistenceInvariantError("A live scorecard requires an active canonical projection.");
    }

    // Read the checkpoint in a new statement so it is visible after a concurrent head update.
    let head = (await executor.query<ProjectionHead>(`
      SELECT $2::text AS projection_version,
             COALESCE(checkpoint.baseline_projection_version, $2::bigint)::text AS baseline_version,
             tournament.row_version::text, tournament.public_key, tournament.game_type,
             tournament.year, tournament.name, tournament.lifecycle, tournament.visibility
      FROM engine_tournaments tournament
      LEFT JOIN engine_live_public_projection_checkpoints checkpoint
        ON checkpoint.tournament_id = tournament.id
       AND checkpoint.projection_version = $2::bigint
      WHERE tournament.id = $1::uuid
    `, [input.tournamentId, activeVersion])).rows[0];
    if (head === undefined) {
      throw new EnginePersistenceInvariantError("A live scorecard requires an active canonical projection.");
    }

    const time = (await executor.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]?.now;
    const activatedAt = time?.toISOString();
    if (activatedAt === undefined) {
      throw new EnginePersistenceInvariantError("Live projection publication time is unavailable.");
    }
    const audit = {
      eventId: randomUUID(),
      commandType: "canonical_public_projection_activated",
      actor: { kind: "scorekeeper" as const, id: input.principal.scorekeeperId },
      occurredAt: activatedAt,
      details: { liveScoringSessionId: input.sessionId, commandId: input.command.commandId }
    };

    if (input.canonicalRevisionId !== undefined) {
      const result = await this.projections.buildAndActivateCanonicalInTransaction({
        tournamentId: parseStableUuid(input.tournamentId, "tournament"),
        expectedTournamentRowVersion: Number(head.row_version),
        createdAt: activatedAt,
        activatedAt,
        audit
      }, transaction);
      return result.projectionVersion;
    }

    if (await liveProjectionWasReactivated(executor, input.tournamentId)) {
      const rebuilt = await this.projections.buildAndActivateCanonicalInTransaction({
        tournamentId: parseStableUuid(input.tournamentId, "tournament"),
        expectedTournamentRowVersion: Number(head.row_version),
        createdAt: activatedAt,
        activatedAt,
        audit: { ...audit, eventId: randomUUID() }
      }, transaction);
      const baselineVersion = String(rebuilt.projectionVersion);
      head = { ...head, projection_version: baselineVersion, baseline_version: baselineVersion };
    }

    const baseline = (await executor.query<{ detail_payload: CanonicalPublicMatch }>(`
      SELECT detail_payload FROM engine_public_match_projection_payloads
      WHERE tournament_id = $1::uuid AND projection_version = $2::bigint AND match_id = $3::uuid
    `, [input.tournamentId, head.baseline_version, input.matchId])).rows[0]?.detail_payload;
    if (baseline === undefined) {
      throw new EnginePersistenceInvariantError("The live match was not found in the projection baseline.");
    }
    const stub = await buildLiveMatchStub(executor, baseline, input.transition.state, input.occurredAt);
    const summary = liveMatchSummary(stub);
    const tournamentSummary: CanonicalPublicTournamentSummary = {
      id: head.public_key, gameType: head.game_type, name: head.name,
      lifecycle: head.lifecycle, year: head.year
    };
    const next = (await executor.query<{ version: string }>(`
      SELECT (MAX(version) + 1)::text AS version FROM engine_projection_versions
      WHERE tournament_id = $1::uuid
    `, [input.tournamentId])).rows[0]?.version;
    const version = Number(next);
    if (!Number.isSafeInteger(version) || version <= Number(head.projection_version)) {
      throw new EnginePersistenceInvariantError("Live projection version is invalid.");
    }
    const pointers = {
      baselineProjectionVersion: head.baseline_version,
      previousProjectionVersion: head.projection_version,
      liveScoringSessionId: input.sessionId,
      liveScoringVersion: input.transition.state.version
    };
    const digest = digestCanonicalPublicJson({ pointers, tournamentSummary, stub });

    await executor.query(`
      INSERT INTO engine_projection_versions (
        tournament_id, version, status, payload_schema_version, source_digest,
        source_tournament_row_version, source_pointers, created_at, metadata
      ) VALUES ($1::uuid, $2, 'building', 3, $3, $4, $5::jsonb, $6, $7::jsonb)
    `, [
      input.tournamentId, version, digest,
      head.row_version, writeEngineJson(pointers), activatedAt, writeEngineJson({ source: "canonical-live" })
    ]);
    await executor.query(`
      INSERT INTO engine_live_public_projection_checkpoints (
        tournament_id, projection_version, baseline_projection_version, match_id,
        session_id, session_version, tournament_summary, visibility, match_summary, match_detail_stub,
        payload_digest, created_at
      ) VALUES ($1::uuid, $2, $3, $4::uuid, $5::uuid, $6, $7::jsonb, $8, $9::jsonb, $10::jsonb, $11, $12)
    `, [
      input.tournamentId, version, head.baseline_version, input.matchId,
      input.sessionId, input.transition.state.version, writeEngineJson(tournamentSummary), head.visibility,
      writeEngineJson(summary), writeEngineJson(stub), digest, activatedAt
    ]);
    await executor.query(`
      UPDATE engine_projection_versions SET status = 'ready', ready_at = $3
      WHERE tournament_id = $1::uuid AND version = $2
    `, [input.tournamentId, version, activatedAt]);
    await executor.query(`
      UPDATE engine_projection_versions SET status = 'superseded'
      WHERE tournament_id = $1::uuid AND version = $2
    `, [input.tournamentId, head.projection_version]);
    await executor.query(`
      UPDATE engine_projection_versions SET status = 'active', activated_at = $3
      WHERE tournament_id = $1::uuid AND version = $2
    `, [input.tournamentId, version, activatedAt]);
    await executor.query(`
      UPDATE engine_active_projection_versions SET projection_version = $2, activated_at = $3
      WHERE tournament_id = $1::uuid
    `, [input.tournamentId, version, activatedAt]);
    await writeEngineAuditEvent(executor, input.tournamentId, audit, input.matchId);
    await executor.query(`
      INSERT INTO engine_public_projection_activations (
        audit_event_id, tournament_id, previous_projection_version, projection_version,
        action, activated_at, metadata
      ) VALUES ($1::uuid, $2::uuid, $3, $4, 'activate', $5, $6::jsonb)
    `, [
      audit.eventId, input.tournamentId, head.projection_version, version,
      activatedAt, writeEngineJson({ source: "live_checkpoint" })
    ]);
    return version;
  }
}
