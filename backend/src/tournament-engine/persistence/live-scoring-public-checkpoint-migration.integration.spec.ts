import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { PoolClient } from "pg";

import { loadDatabaseConfig } from "../../config/database.config";
import { PostgresDatabase } from "../../database";

const cleanDatabaseUrl = process.env.TEST_DATABASE_URL;
const populatedDatabaseUrl = process.env.POPULATED_MIGRATION_DATABASE_URL;
const postgresDescribe = cleanDatabaseUrl !== undefined &&
  populatedDatabaseUrl !== undefined
  ? describe
  : describe.skip;

const migrations = [
  "0001_initial_persistence.sql",
  "0002_account_authentication.sql",
  "0003_account_deletion.sql",
  "0004_comment_moderation.sql",
  "0005_comment_reporting.sql",
  "0006_user_blocking.sql",
  "0007_tournament_engine.sql",
  "0008_administrator_identity.sql",
  "0009_workbook_reconciliation.sql",
  "0010_canonical_scoring_statistics.sql",
  "0011_tournament_progression.sql",
  "0012_public_projection.sql",
  "0013_legacy_backfill_provenance.sql",
  "0014_scorekeeper_identity.sql",
  "0015_live_scoring_sessions.sql",
  "0016_live_scoring_public_checkpoints.sql"
] as const;

describe("0016 live public checkpoint migration contract", () => {
  it("adds one bounded checkpoint format without rewriting released data", async () => {
    const sql = await readFile(
      join(process.cwd(), "migrations/0016_live_scoring_public_checkpoints.sql"),
      "utf8"
    );

    expect(sql.match(/CREATE TABLE/gu)).toHaveLength(1);
    expect(sql).toContain("CREATE TABLE engine_live_public_projection_checkpoints");
    expect(sql).toContain("baseline_projection_version");
    expect(sql).toContain("tournament_summary jsonb NOT NULL");
    expect(sql).toContain("match_detail_stub jsonb NOT NULL");
    expect(sql).toContain("resolved_by_scorekeeper_id");
    expect(sql).toContain("advanced_by_scorekeeper_id");
    expect(sql).not.toMatch(/\bINSERT\s+INTO\b/iu);
    expect(sql).not.toMatch(/\bUPDATE\s+[a-z_][a-z0-9_]*\s+SET\b/iu);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/iu);
  });
});

postgresDescribe("live public checkpoint migration rehearsal", () => {
  jest.setTimeout(180_000);

  let cleanDatabase: PostgresDatabase | undefined;
  let populatedDatabase: PostgresDatabase | undefined;

  beforeAll(() => {
    if (cleanDatabaseUrl === undefined || populatedDatabaseUrl === undefined) {
      throw new Error("Both disposable migration database URLs are required.");
    }
    guardDisposableDatabase(cleanDatabaseUrl);
    guardDisposableDatabase(populatedDatabaseUrl);
    if (databaseIdentity(cleanDatabaseUrl) === databaseIdentity(populatedDatabaseUrl)) {
      throw new Error("Clean and populated rehearsals require distinct databases.");
    }
    cleanDatabase = new PostgresDatabase(loadDatabaseConfig({
      DATABASE_URL: cleanDatabaseUrl
    }));
    populatedDatabase = new PostgresDatabase(loadDatabaseConfig({
      DATABASE_URL: populatedDatabaseUrl
    }));
  });

  afterAll(async () => {
    await cleanDatabase?.onApplicationShutdown();
    await populatedDatabase?.onApplicationShutdown();
  });

  it("applies the clean chain once and then no-ops", async () => {
    if (cleanDatabase === undefined) throw new Error("Clean database was not initialized.");
    const client = await cleanDatabase.connect();
    const schema = `live_checkpoint_clean_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${ident(schema)}`);
      await client.query(`SET LOCAL search_path TO ${ident(schema)}`);
      expect(await migrateThrough(client, 16)).toEqual(
        migrations.map((_, index) => index + 1)
      );
      expect(await migrateThrough(client, 16)).toEqual([]);
      expect((await client.query<{ relation: string | null }>(`
        SELECT to_regclass('engine_live_public_projection_checkpoints')::text
          AS relation
      `)).rows[0]?.relation).not.toBeNull();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("upgrades populated schema 15 and qualifies v2 plus v3 activation guards", async () => {
    if (populatedDatabase === undefined) {
      throw new Error("Populated database was not initialized.");
    }
    const client = await populatedDatabase.connect();
    const schema = `live_checkpoint_populated_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${ident(schema)}`);
      await client.query(`SET LOCAL search_path TO ${ident(schema)}`);
      expect(await migrateThrough(client, 15)).toEqual(
        migrations.slice(0, 15).map((_, index) => index + 1)
      );
      const fixture = await seedSchema15(client);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const protectedTables = await listProtectedTables(client);
      const before = await fingerprintTables(client, protectedTables);

      expect(await migrateThrough(client, 16)).toEqual([16]);
      expect(await fingerprintTables(client, protectedTables)).toBe(before);
      expect(await migrateThrough(client, 16)).toEqual([]);
      await client.query("SET CONSTRAINTS ALL DEFERRED");

      await activateCheckpointProjection(client, fixture);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      expect((await client.query<{
        projection_version: string;
        baseline_projection_version: string;
        session_version: string;
        visibility: string;
      }>(`
        SELECT projection_version::text, baseline_projection_version::text,
               session_version::text, visibility
        FROM engine_live_public_projection_checkpoints
        WHERE tournament_id = $1::uuid
      `, [fixture.tournamentId])).rows).toEqual([{
        projection_version: "2",
        baseline_projection_version: "1",
        session_version: "1",
        visibility: "public"
      }]);
      await expectDatabaseRejection(client, () => client.query(`
        UPDATE engine_live_public_projection_checkpoints
        SET visibility = 'private'
        WHERE tournament_id = $1::uuid AND projection_version = 2
      `, [fixture.tournamentId]), /immutable/iu);

      await client.query("SET CONSTRAINTS ALL DEFERRED");
      await reactivateReleasedV2(client, fixture);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      expect(await activeVersion(client, fixture.tournamentId)).toBe("1");

      await client.query("SET CONSTRAINTS ALL DEFERRED");
      await expectDatabaseRejection(
        client,
        () => activateCheckpointProjectionWithoutCheckpoint(client, fixture),
        /must be active and materialized/iu
      );
      expect(await activeVersion(client, fixture.tournamentId)).toBe("1");

      const attribution = await client.query<{
        table_name: string;
        column_name: string;
        is_nullable: string;
      }>(`
        SELECT table_name, column_name, is_nullable
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND (table_name, column_name) IN (
            ('engine_bracket_match_resolutions', 'resolved_by_scorekeeper_id'),
            ('engine_bracket_advancements', 'advanced_by_scorekeeper_id')
          )
        ORDER BY table_name, column_name
      `);
      expect(attribution.rows).toEqual([
        {
          table_name: "engine_bracket_advancements",
          column_name: "advanced_by_scorekeeper_id",
          is_nullable: "YES"
        },
        {
          table_name: "engine_bracket_match_resolutions",
          column_name: "resolved_by_scorekeeper_id",
          is_nullable: "YES"
        }
      ]);
      const checks = await client.query<{ name: string; definition: string }>(`
        SELECT constraint_name AS name, check_clause AS definition
        FROM information_schema.check_constraints
        WHERE constraint_schema = current_schema()
          AND constraint_name IN (
            'engine_bracket_resolutions_provenance_consistent',
            'engine_bracket_advancements_provenance_consistent',
            'engine_bracket_resolution_scorekeeper_eligible'
          )
        ORDER BY constraint_name
      `);
      expect(checks.rows).toHaveLength(3);
      expect(checks.rows.map((row) => row.definition).join("\n"))
        .toContain("resolved_by_scorekeeper_id");
      expect(checks.rows.map((row) => row.definition).join("\n"))
        .toContain("advanced_by_scorekeeper_id");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

interface Fixture {
  tournamentId: string;
  matchId: string;
  sessionId: string;
  scorekeeperId: string;
  authSessionId: string;
  administratorId: string;
  tournamentPublicKey: string;
  matchPublicKey: string;
}

async function seedSchema15(client: PoolClient): Promise<Fixture> {
  const tournamentId = randomUUID();
  const matchId = randomUUID();
  const podId = randomUUID();
  const sessionId = randomUUID();
  const scorekeeperId = randomUUID();
  const authSessionId = randomUUID();
  const administratorId = randomUUID();
  const tournamentPublicKey = `checkpoint-${tournamentId.slice(0, 8)}`;
  const matchPublicKey = `checkpoint-match-${matchId.slice(0, 8)}`;
  const fixed = "2040-01-01T00:00:00.000Z";

  await client.query(`
    INSERT INTO tournaments (id, game_type, year, name, created_at)
    VALUES ($1, 'ruski', 2040, 'Checkpoint Fixture', $2)
  `, [tournamentPublicKey, fixed]);
  await client.query(`
    INSERT INTO admin_accounts (
      id, login_name, normalized_login_name, display_name, created_at, updated_at
    ) VALUES ($1::uuid, $2, $2, 'Checkpoint Admin', $3, $3)
  `, [administratorId, `admin-${tournamentId.slice(0, 8)}`, fixed]);
  await client.query(`
    INSERT INTO engine_tournaments (
      id, public_key, game_type, year, name, lifecycle, visibility,
      setup_published_at, created_at, updated_at
    ) VALUES (
      $1::uuid, $2, 'ruski', 2040, 'Checkpoint Fixture',
      'draft_setup', 'private', NULL, $3, $3
    )
  `, [tournamentId, tournamentPublicKey, fixed]);
  await client.query(`
    INSERT INTO engine_pods (
      id, tournament_id, public_key, name, normalized_name, sequence
    ) VALUES ($1::uuid, $2::uuid, 'pod-1', 'Pod 1', 'pod 1', 1)
  `, [podId, tournamentId]);
  await client.query(`
    INSERT INTO match_identities (match_id, tournament_id, created_at)
    VALUES ($1, $2, $3)
  `, [matchPublicKey, tournamentPublicKey, fixed]);
  await client.query(`
    INSERT INTO engine_matches (
      id, tournament_id, public_key, stage, pod_id, sequence, status,
      score_availability, created_at, updated_at
    ) VALUES (
      $1::uuid, $2::uuid, $3, 'pod_play', $4::uuid, 1, 'scheduled',
      'not_started', $5, $5
    )
  `, [matchId, tournamentId, matchPublicKey, podId, fixed]);
  await client.query(`
    UPDATE engine_tournaments
    SET lifecycle = 'setup_published', visibility = 'public',
        setup_published_at = $2, updated_at = $2
    WHERE id = $1::uuid
  `, [tournamentId, fixed]);
  await client.query(`
    INSERT INTO scorekeeper_accounts (
      id, login_name, normalized_login_name, display_name,
      created_by_admin_id, created_at, updated_at
    ) VALUES ($1::uuid, $2, $2, 'Checkpoint Scorer', $3::uuid, $4, $4)
  `, [scorekeeperId, `scorer-${tournamentId.slice(0, 8)}`, administratorId, fixed]);
  await client.query(`
    INSERT INTO scorekeeper_account_credentials (
      scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at
    ) VALUES ($1::uuid, 'scrypt', 1, 'sanitized-checkpoint-hash', $2)
  `, [scorekeeperId, fixed]);
  await client.query(`
    INSERT INTO scorekeeper_sessions (
      id, scorekeeper_id, token_hash, credential_version, created_at,
      last_seen_at, idle_expires_at, expires_at
    ) VALUES (
      $1::uuid, $2::uuid, $3, 1, $4, $4,
      $4::timestamptz + interval '1 hour',
      $4::timestamptz + interval '8 hours'
    )
  `, [authSessionId, scorekeeperId, digest(authSessionId), fixed]);

  await client.query(`
    INSERT INTO engine_projection_versions (
      tournament_id, version, status, payload_schema_version, source_digest,
      source_tournament_row_version, source_pointers, created_at, metadata
    ) VALUES (
      $1::uuid, 1, 'building', 2, $2, 1, '{}'::jsonb, $3,
      '{"fixtureBaseline":true}'::jsonb
    )
  `, [tournamentId, digest("baseline"), fixed]);
  const tournamentSummary = {
    id: tournamentPublicKey,
    gameType: "ruski",
    year: 2040,
    name: "Checkpoint Fixture",
    lifecycle: "setup_published"
  };
  const tournamentDetail = { ...tournamentSummary, matches: [{ id: matchPublicKey }] };
  const matchSummary = { id: matchPublicKey, status: "scheduled" };
  const matchDetail = { ...matchSummary, events: [] };
  await client.query(`
    INSERT INTO engine_public_tournament_projection_payloads (
      tournament_id, projection_version, tournament_public_key, visibility,
      lifecycle, year, tournament_summary, tournament_detail,
      tournament_summary_digest, tournament_detail_digest, match_count,
      source_tournament_row_version, source_pointers, created_at
    ) VALUES (
      $1::uuid, 1, $2, 'public', 'setup_published', 2040,
      $3::jsonb, $4::jsonb, $5, $6, 1, 1, '{}'::jsonb, $7
    )
  `, [
    tournamentId,
    tournamentPublicKey,
    JSON.stringify(tournamentSummary),
    JSON.stringify(tournamentDetail),
    digest(JSON.stringify(tournamentSummary)),
    digest(JSON.stringify(tournamentDetail)),
    fixed
  ]);
  await client.query(`
    INSERT INTO engine_public_match_projection_payloads (
      tournament_id, projection_version, match_id, match_public_key,
      summary_payload, detail_payload, summary_digest, detail_digest,
      source_match_row_version, created_at
    ) VALUES (
      $1::uuid, 1, $2::uuid, $3, $4::jsonb, $5::jsonb,
      $6, $7, 1, $8
    )
  `, [
    tournamentId,
    matchId,
    matchPublicKey,
    JSON.stringify(matchSummary),
    JSON.stringify(matchDetail),
    digest(JSON.stringify(matchSummary)),
    digest(JSON.stringify(matchDetail)),
    fixed
  ]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'ready', ready_at = $2
    WHERE tournament_id = $1::uuid AND version = 1
  `, [tournamentId, fixed]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'active', activated_at = $2
    WHERE tournament_id = $1::uuid AND version = 1
  `, [tournamentId, fixed]);
  await client.query(`
    INSERT INTO engine_active_projection_versions (
      tournament_id, projection_version, activated_at
    ) VALUES ($1::uuid, 1, $2)
  `, [tournamentId, fixed]);
  const auditId = randomUUID();
  await client.query(`
    INSERT INTO engine_audit_events (
      id, tournament_id, command_type, actor_kind, actor_id,
      occurred_at, details
    ) VALUES (
      $1::uuid, $2::uuid, 'fixture_projection_activated',
      'administrator', $3, $4, '{"fixture":true}'::jsonb
    )
  `, [auditId, tournamentId, administratorId, fixed]);
  await client.query(`
    INSERT INTO engine_public_projection_activations (
      audit_event_id, tournament_id, previous_projection_version,
      projection_version, action, activated_at, metadata
    ) VALUES (
      $1::uuid, $2::uuid, NULL, 1, 'activate', $3,
      '{"fixture":true}'::jsonb
    )
  `, [auditId, tournamentId, fixed]);
  const initialState = { sessionId, version: 0 };
  await client.query(`
    INSERT INTO engine_live_scoring_sessions (
      id, tournament_id, match_id, status, current_version,
      state_schema_version, rules_version, current_state,
      current_state_digest, latest_projection_version,
      created_by_scorekeeper_id, created_by_auth_session_id, created_at, updated_at
    ) VALUES (
      $1::uuid, $2::uuid, $3::uuid, 'open', 0,
      1, 1, $4::jsonb, $5, 1, $6::uuid, $7::uuid, $8, $8
    )
  `, [
    sessionId,
    tournamentId,
    matchId,
    JSON.stringify(initialState),
    digest(JSON.stringify(initialState)),
    scorekeeperId,
    authSessionId,
    fixed
  ]);
  return {
    tournamentId,
    matchId,
    sessionId,
    scorekeeperId,
    authSessionId,
    administratorId,
    tournamentPublicKey,
    matchPublicKey
  };
}

async function activateCheckpointProjection(
  client: PoolClient,
  fixture: Fixture
): Promise<void> {
  const activatedAt = "2040-01-01T00:01:00.000Z";
  await client.query(`
    INSERT INTO engine_projection_versions (
      tournament_id, version, status, payload_schema_version,
      source_digest, source_tournament_row_version, source_pointers,
      created_at, metadata
    ) VALUES (
      $1::uuid, 2, 'building', 3, $2, 1, '{}'::jsonb, $3,
      '{"liveCheckpoint":true}'::jsonb
    )
  `, [fixture.tournamentId, digest("checkpoint-2"), activatedAt]);
  const tournamentSummary = {
    id: fixture.tournamentPublicKey,
    gameType: "ruski",
    year: 2040,
    name: "Checkpoint Fixture",
    lifecycle: "pod_play"
  };
  const matchSummary = { id: fixture.matchPublicKey, status: "in_progress" };
  const matchDetailStub = {
    id: fixture.matchPublicKey,
    status: "in_progress",
    scoreAvailability: "partial"
  };
  await client.query(`
    INSERT INTO engine_live_public_projection_checkpoints (
      tournament_id, projection_version, baseline_projection_version,
      match_id, session_id, session_version, visibility,
      tournament_summary, match_summary, match_detail_stub,
      payload_digest, created_at
    ) VALUES (
      $1::uuid, 2, 1, $2::uuid, $3::uuid, 1, 'public',
      $4::jsonb, $5::jsonb, $6::jsonb, $7, $8
    )
  `, [
    fixture.tournamentId,
    fixture.matchId,
    fixture.sessionId,
    JSON.stringify(tournamentSummary),
    JSON.stringify(matchSummary),
    JSON.stringify(matchDetailStub),
    digest("checkpoint-payload"),
    activatedAt
  ]);
  const state = { sessionId: fixture.sessionId, version: 1 };
  const commandId = randomUUID();
  await client.query(`
    INSERT INTO engine_live_scoring_commands (
      session_id, sequence, command_id, actor_scorekeeper_id,
      actor_auth_session_id, expected_version, fencing_token,
      payload_digest, action_kind, action, occurred_at, accepted_at,
      projection_version, state_after, state_after_digest, receipt
    ) VALUES (
      $1::uuid, 1, $2::uuid, $3::uuid, $4::uuid, 0, 1,
      $5, 'start', '{"kind":"start"}'::jsonb, $6, $6,
      2, $7::jsonb, $8, $9::jsonb
    )
  `, [
    fixture.sessionId,
    commandId,
    fixture.scorekeeperId,
    fixture.authSessionId,
    digest("command-1"),
    activatedAt,
    JSON.stringify(state),
    digest(JSON.stringify(state)),
    JSON.stringify({
      commandId,
      acceptedVersion: 1,
      projectionVersion: 2,
      stateAfterCommand: state
    })
  ]);
  await client.query(`
    UPDATE engine_live_scoring_sessions
    SET current_version = 1, current_state = $2::jsonb,
        current_state_digest = $3, latest_projection_version = 2,
        last_command_id = $4::uuid, started_at = $5, updated_at = $5
    WHERE id = $1::uuid
  `, [
    fixture.sessionId,
    JSON.stringify(state),
    digest(JSON.stringify(state)),
    commandId,
    activatedAt
  ]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'ready', ready_at = $2
    WHERE tournament_id = $1::uuid AND version = 2
  `, [fixture.tournamentId, activatedAt]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'superseded'
    WHERE tournament_id = $1::uuid AND version = 1
  `, [fixture.tournamentId]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'active', activated_at = $2
    WHERE tournament_id = $1::uuid AND version = 2
  `, [fixture.tournamentId, activatedAt]);
  await client.query(`
    UPDATE engine_active_projection_versions
    SET projection_version = 2, activated_at = $2
    WHERE tournament_id = $1::uuid
  `, [fixture.tournamentId, activatedAt]);
  await insertActivation(client, fixture, {
    projectionVersion: 2,
    previousProjectionVersion: 1,
    activatedAt,
    action: "activate"
  });
}

async function reactivateReleasedV2(
  client: PoolClient,
  fixture: Fixture
): Promise<void> {
  const activatedAt = "2040-01-01T00:02:00.000Z";
  await client.query(`
    UPDATE engine_projection_versions SET status = 'superseded'
    WHERE tournament_id = $1::uuid AND version = 2
  `, [fixture.tournamentId]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'active', activated_at = $2
    WHERE tournament_id = $1::uuid AND version = 1
  `, [fixture.tournamentId, activatedAt]);
  await client.query(`
    UPDATE engine_active_projection_versions
    SET projection_version = 1, activated_at = $2
    WHERE tournament_id = $1::uuid
  `, [fixture.tournamentId, activatedAt]);
  await insertActivation(client, fixture, {
    projectionVersion: 1,
    previousProjectionVersion: 2,
    activatedAt,
    action: "reactivate"
  });
}

async function activateCheckpointProjectionWithoutCheckpoint(
  client: PoolClient,
  fixture: Fixture
): Promise<void> {
  const activatedAt = "2040-01-01T00:03:00.000Z";
  await client.query(`
    INSERT INTO engine_projection_versions (
      tournament_id, version, status, payload_schema_version,
      source_digest, source_tournament_row_version, source_pointers,
      created_at, ready_at, metadata
    ) VALUES (
      $1::uuid, 3, 'ready', 3, $2, 1, '{}'::jsonb, $3, $3,
      '{"missingCheckpoint":true}'::jsonb
    )
  `, [fixture.tournamentId, digest("checkpoint-3"), activatedAt]);
  await client.query(`
    UPDATE engine_projection_versions SET status = 'superseded'
    WHERE tournament_id = $1::uuid AND version = 1
  `, [fixture.tournamentId]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'active', activated_at = $2
    WHERE tournament_id = $1::uuid AND version = 3
  `, [fixture.tournamentId, activatedAt]);
  await client.query(`
    UPDATE engine_active_projection_versions
    SET projection_version = 3, activated_at = $2
    WHERE tournament_id = $1::uuid
  `, [fixture.tournamentId, activatedAt]);
  await insertActivation(client, fixture, {
    projectionVersion: 3,
    previousProjectionVersion: 1,
    activatedAt,
    action: "activate"
  });
  await client.query("SET CONSTRAINTS ALL IMMEDIATE");
}

async function insertActivation(
  client: PoolClient,
  fixture: Fixture,
  input: {
    projectionVersion: number;
    previousProjectionVersion: number;
    activatedAt: string;
    action: "activate" | "reactivate";
  }
): Promise<void> {
  const auditId = randomUUID();
  await client.query(`
    INSERT INTO engine_audit_events (
      id, tournament_id, command_type, actor_kind, actor_id,
      occurred_at, details
    ) VALUES (
      $1::uuid, $2::uuid, 'fixture_projection_activation',
      'administrator', $3, $4, '{"fixture":true}'::jsonb
    )
  `, [auditId, fixture.tournamentId, fixture.administratorId, input.activatedAt]);
  await client.query(`
    INSERT INTO engine_public_projection_activations (
      audit_event_id, tournament_id, previous_projection_version,
      projection_version, action, reason, activated_at, metadata
    ) VALUES (
      $1::uuid, $2::uuid, $3, $4, $5,
      CASE WHEN $5 = 'activate' THEN NULL ELSE 'qualification rollback' END,
      $6, '{"fixture":true}'::jsonb
    )
  `, [
    auditId,
    fixture.tournamentId,
    input.previousProjectionVersion,
    input.projectionVersion,
    input.action,
    input.activatedAt
  ]);
}

async function activeVersion(client: PoolClient, tournamentId: string): Promise<string | undefined> {
  return (await client.query<{ projection_version: string }>(`
    SELECT projection_version::text
    FROM engine_active_projection_versions
    WHERE tournament_id = $1::uuid
  `, [tournamentId])).rows[0]?.projection_version;
}

async function migrateThrough(
  client: PoolClient,
  throughVersion: number
): Promise<number[]> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  const result = await client.query<{ version: number }>(
    "SELECT version FROM schema_migrations"
  );
  const applied = new Set(result.rows.map((row) => row.version));
  const added: number[] = [];
  for (const filename of migrations.slice(0, throughVersion)) {
    const version = Number(filename.slice(0, 4));
    if (applied.has(version)) continue;
    await client.query(await readFile(join(process.cwd(), "migrations", filename), "utf8"));
    await client.query(
      "INSERT INTO schema_migrations (version, name) VALUES ($1, $2)",
      [version, filename]
    );
    added.push(version);
  }
  return added;
}

async function listProtectedTables(client: PoolClient): Promise<string[]> {
  const result = await client.query<{ tablename: string }>(`
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = current_schema()
      AND tablename <> 'schema_migrations'
    ORDER BY tablename
  `);
  return result.rows.map((row) => row.tablename);
}

async function fingerprintTables(
  client: PoolClient,
  tableNames: readonly string[]
): Promise<string> {
  const hash = createHash("sha256");
  for (const tableName of tableNames) {
    const result = await client.query<{ value: string }>(`
      SELECT COALESCE(
        jsonb_agg(
          jsonb_build_object('row', to_jsonb(item), 'xmin', item.xmin::text)
          ORDER BY to_jsonb(item)::text
        )::text,
        '[]'
      ) AS value
      FROM ${ident(tableName)} item
    `);
    hash.update(tableName);
    hash.update(result.rows[0]?.value ?? "[]");
  }
  return hash.digest("hex");
}

async function expectDatabaseRejection(
  client: PoolClient,
  operation: () => Promise<unknown>,
  pattern: RegExp
): Promise<void> {
  await client.query("SAVEPOINT checkpoint_expected_rejection");
  let caught: unknown;
  try {
    await operation();
  } catch (error) {
    caught = error;
  }
  await client.query("ROLLBACK TO SAVEPOINT checkpoint_expected_rejection");
  await client.query("RELEASE SAVEPOINT checkpoint_expected_rejection");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
  if (!(caught instanceof Error)) {
    throw new Error("Expected the database operation to be rejected.");
  }
  expect(caught.message).toMatch(pattern);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function guardDisposableDatabase(value: string): void {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("Migration rehearsal requires PostgreSQL.");
  }
  if (url.search !== "") {
    throw new Error("Migration rehearsal URL must not contain query overrides.");
  }
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) {
    throw new Error("Migration rehearsal requires a loopback host.");
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//u, ""));
  if (!/(?:^|[_-])(?:test|qualification|rehearsal)(?:[_-]|$)/iu.test(name)) {
    throw new Error("Migration rehearsal requires a disposable database.");
  }
}

function databaseIdentity(value: string): string {
  const url = new URL(value);
  return `${url.hostname}:${url.port}/${decodeURIComponent(url.pathname)}`;
}

function ident(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(value)) {
    throw new Error("Unsafe SQL identifier.");
  }
  return `"${value}"`;
}
