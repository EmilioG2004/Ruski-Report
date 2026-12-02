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
  "0015_live_scoring_sessions.sql"
] as const;

describe("0015 live-scoring session migration contract", () => {
  it("adds only session and command storage without legacy DML or projection payloads", async () => {
    const sql = await readFile(
      join(process.cwd(), "migrations/0015_live_scoring_sessions.sql"),
      "utf8"
    );

    expect(sql.match(/CREATE TABLE/gu)).toHaveLength(2);
    expect(sql).toContain("CREATE TABLE engine_live_scoring_sessions");
    expect(sql).toContain("CREATE TABLE engine_live_scoring_commands");
    expect(sql).not.toMatch(/\bINSERT\s+INTO\b/iu);
    expect(sql).not.toMatch(/\bUPDATE\s+[a-z_][a-z0-9_]*\s+SET\b/iu);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/iu);
    expect(sql).not.toContain("CREATE TABLE engine_live_projection");
    expect(sql).not.toContain("ALTER TABLE engine_match_writer_leases");
  });
});

postgresDescribe("live-scoring session migration rehearsal", () => {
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

  it("applies the clean migration chain once and then no-ops", async () => {
    if (cleanDatabase === undefined) throw new Error("Clean database was not initialized.");
    const client = await cleanDatabase.connect();
    const schema = `live_session_clean_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${ident(schema)}`);
      await client.query(`SET LOCAL search_path TO ${ident(schema)}`);
      expect(await migrateThrough(client, 15)).toEqual(
        migrations.map((_, index) => index + 1)
      );
      expect(await migrateThrough(client, 15)).toEqual([]);
      const relations = await client.query<{ name: string | null }>(`
        SELECT to_regclass(item)::text AS name
        FROM unnest(ARRAY[
          'engine_live_scoring_sessions',
          'engine_live_scoring_commands'
        ]) item
      `);
      expect(relations.rows.every((row) => row.name !== null)).toBe(true);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("upgrades populated schema 14 without rewriting protected history", async () => {
    if (populatedDatabase === undefined) {
      throw new Error("Populated database was not initialized.");
    }
    const client = await populatedDatabase.connect();
    const schema = `live_session_populated_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${ident(schema)}`);
      await client.query(`SET LOCAL search_path TO ${ident(schema)}`);
      expect(await migrateThrough(client, 14)).toEqual(
        migrations.slice(0, 14).map((_, index) => index + 1)
      );
      const fixture = await seedSchema14(client);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const protectedTables = await listProtectedTables(client);
      const before = await fingerprintTables(client, protectedTables);

      expect(await migrateThrough(client, 15)).toEqual([15]);
      expect(await fingerprintTables(client, protectedTables)).toBe(before);
      expect(await migrateThrough(client, 15)).toEqual([]);
      const empty = await client.query<{ sessions: string; commands: string }>(`
        SELECT
          (SELECT count(*)::text FROM engine_live_scoring_sessions) AS sessions,
          (SELECT count(*)::text FROM engine_live_scoring_commands) AS commands
      `);
      expect(empty.rows).toEqual([{ sessions: "0", commands: "0" }]);

      await client.query("SET CONSTRAINTS ALL DEFERRED");
      await exerciseLiveSession(client, fixture);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

interface Fixture {
  tournamentId: string;
  matchId: string;
  scorekeeperId: string;
  authSessionId: string;
}

async function seedSchema14(client: PoolClient): Promise<Fixture> {
  const fixed = "2038-01-01T00:00:00.000Z";
  const administratorId = randomUUID();
  const tournamentId = randomUUID();
  const matchId = randomUUID();
  const podId = randomUUID();
  const scorekeeperId = randomUUID();
  const authSessionId = randomUUID();

  await client.query(`
    INSERT INTO scorebook_sources (
      id, original_name, checksum, metadata, created_at, updated_at
    ) VALUES (
      'live-migration-source', 'sanitized-2026.xlsx', $1,
      '{"fixture":true}'::jsonb, $2, $2
    )
  `, ["1".repeat(64), fixed]);
  await client.query(`
    INSERT INTO tournaments (id, game_type, year, name, created_at)
    VALUES ('live-migration-2026', 'ruski', 2026, 'Legacy 2026', $1)
  `, [fixed]);
  await client.query(`
    INSERT INTO tournament_snapshot_versions (
      tournament_id, version, status, format, active_match_ids,
      featured_match_ids, metadata, game_definition, validation, source_id,
      generated_at, published_at, updated_at
    ) VALUES (
      'live-migration-2026', 1, 'completed', '{"type":"legacy"}'::jsonb,
      ARRAY['live-migration-legacy-match'], ARRAY[]::text[],
      '{"fixture":true}'::jsonb, '{}'::jsonb, '{"valid":true}'::jsonb,
      'live-migration-source', $1, $1, $1
    )
  `, [fixed]);
  await client.query(`
    INSERT INTO active_tournament_snapshots (
      tournament_id, snapshot_version, activated_at
    ) VALUES ('live-migration-2026', 1, $1)
  `, [fixed]);
  await client.query(`
    INSERT INTO match_identities (match_id, tournament_id, created_at)
    VALUES ('live-migration-legacy-match', 'live-migration-2026', $1)
  `, [fixed]);
  await client.query(`
    INSERT INTO matches (
      tournament_id, snapshot_version, match_id, sequence, game_type, status,
      participants, score, metadata, box_score, scorecard, events,
      domain_version, updated_at
    ) VALUES (
      'live-migration-2026', 1, 'live-migration-legacy-match', 1,
      'ruski', 'final', '[]'::jsonb,
      '{"participants":[],"isFinal":true}'::jsonb,
      '{"fixture":true}'::jsonb, '{}'::jsonb,
      '{"matchId":"live-migration-legacy-match","rows":[]}'::jsonb,
      '[]'::jsonb, 1, $1
    )
  `, [fixed]);
  await client.query(`
    INSERT INTO comments (
      id, match_id, author_kind, author_display_name, body, created_at
    ) VALUES (
      'live-migration-comment', 'live-migration-legacy-match', 'guest',
      'Sanitized Guest', 'Sanitized migration fixture.', $1
    )
  `, [fixed]);

  await client.query(`
    INSERT INTO admin_accounts (
      id, login_name, normalized_login_name, display_name, created_at, updated_at
    ) VALUES ($1::uuid, 'live-admin', 'live-admin', 'Live Admin', $2, $2)
  `, [administratorId, fixed]);
  await client.query(`
    INSERT INTO tournaments (id, game_type, year, name, created_at)
    VALUES ('live-migration-engine', 'ruski', 2038, 'Live Engine', $1)
  `, [fixed]);
  await client.query(`
    INSERT INTO engine_tournaments (
      id, public_key, game_type, year, name, lifecycle, visibility,
      row_version, created_at, updated_at, metadata
    ) VALUES (
      $1::uuid, 'live-migration-engine', 'ruski', 2038, 'Live Engine',
      'draft_setup', 'private', 1, $2, $2, '{"preserved":true}'::jsonb
    )
  `, [tournamentId, fixed]);
  await client.query(`
    INSERT INTO engine_pods (
      id, tournament_id, public_key, name, normalized_name, sequence
    ) VALUES ($1::uuid, $2::uuid, 'pod-1', 'Pod 1', 'pod 1', 1)
  `, [podId, tournamentId]);
  await client.query(`
    INSERT INTO match_identities (match_id, tournament_id, created_at)
    VALUES ('live-migration-match', 'live-migration-engine', $1)
  `, [fixed]);
  await client.query(`
    INSERT INTO engine_matches (
      id, tournament_id, public_key, stage, pod_id, sequence, status,
      score_availability, row_version, created_at, updated_at
    ) VALUES (
      $1::uuid, $2::uuid, 'live-migration-match', 'pod_play', $3::uuid,
      1, 'scheduled', 'not_started', 1, $4, $4
    )
  `, [matchId, tournamentId, podId, fixed]);
  await client.query(`
    INSERT INTO engine_projection_versions (
      tournament_id, version, status, payload_schema_version, source_digest,
      created_at, ready_at, activated_at, metadata
    ) VALUES (
      $1::uuid, 1, 'active', 1, $2, $3, $3, $3,
      '{"baseline":true}'::jsonb
    )
  `, [tournamentId, "2".repeat(64), fixed]);
  await client.query(`
    INSERT INTO engine_active_projection_versions (
      tournament_id, projection_version, activated_at
    ) VALUES ($1::uuid, 1, $2)
  `, [tournamentId, fixed]);
  await client.query(`
    INSERT INTO engine_match_writer_leases (
      match_id, mode, holder_id, fencing_token, acquired_at, expires_at,
      released_at, metadata
    ) VALUES (
      $1::uuid, 'excel_import', 'preserved-writer', 1, $2,
      $2::timestamptz + interval '10 minutes',
      $2::timestamptz + interval '1 minute', '{"preserved":true}'::jsonb
    )
  `, [matchId, fixed]);

  await client.query(`
    INSERT INTO scorekeeper_accounts (
      id, login_name, normalized_login_name, display_name,
      created_by_admin_id, created_at, updated_at
    ) VALUES (
      $1::uuid, 'live-scorer', 'live-scorer', 'Live Scorer', $2::uuid, $3, $3
    )
  `, [scorekeeperId, administratorId, fixed]);
  await client.query(`
    INSERT INTO scorekeeper_account_credentials (
      scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at
    ) VALUES ($1::uuid, 'argon2id', 1, 'sanitized-hash', $2)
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
  `, [authSessionId, scorekeeperId, "3".repeat(64), fixed]);
  await client.query(`
    INSERT INTO scorekeeper_assignments (
      id, scorekeeper_id, scope_kind, tournament_id, match_id,
      granted_by_admin_id, granted_at
    ) VALUES (
      $1::uuid, $2::uuid, 'match', $3::uuid, $4::uuid, $5::uuid, $6
    )
  `, [randomUUID(), scorekeeperId, tournamentId, matchId, administratorId, fixed]);
  await client.query(`
    INSERT INTO engine_audit_events (
      id, tournament_id, match_id, command_type, actor_kind, actor_id,
      occurred_at, details
    ) VALUES (
      $1::uuid, $2::uuid, $3::uuid, 'migration.fixture', 'administrator',
      $4, $5, '{"preserved":true}'::jsonb
    )
  `, [randomUUID(), tournamentId, matchId, administratorId, fixed]);

  return { tournamentId, matchId, scorekeeperId, authSessionId };
}

async function exerciseLiveSession(
  client: PoolClient,
  fixture: Fixture
): Promise<void> {
  const sessionId = randomUUID();
  await client.query(`
    INSERT INTO engine_live_scoring_sessions (
      id, tournament_id, match_id, status, current_version,
      state_schema_version, rules_version, current_state,
      current_state_digest, latest_projection_version,
      created_by_scorekeeper_id, created_by_auth_session_id
    ) VALUES (
      $1::uuid, $2::uuid, $3::uuid, 'open', 0,
      1, 1, '{"version":0}'::jsonb, $4, 1, $5::uuid, $6::uuid
    )
  `, [sessionId, fixture.tournamentId, fixture.matchId, "4".repeat(64),
    fixture.scorekeeperId, fixture.authSessionId]);

  const first = await appendCommand(client, fixture, sessionId, {
    sequence: 1,
    projectionVersion: 2,
    actionKind: "start",
    action: { type: "start" },
    occurrenceId: randomUUID(),
    canonicalEvent: { type: "phase_transition", phase: "guy2guy" },
    state: { version: 1, phase: "guy2guy" }
  });
  const secondOccurrenceId = randomUUID();
  const second = await appendCommand(client, fixture, sessionId, {
    sequence: 2,
    projectionVersion: 3,
    actionKind: "shot",
    action: { type: "shot", outcome: "make" },
    occurrenceId: secondOccurrenceId,
    canonicalEvent: { type: "shot_attempt", outcome: "make" },
    undoFrame: { previousUndoTargetSequence: null },
    state: { version: 2, score: [1, 0] },
    currentUndoTargetSequence: 2
  });
  await appendCommand(client, fixture, sessionId, {
    sequence: 3,
    projectionVersion: 4,
    actionKind: "undo",
    action: { type: "undo", targetSequence: 2 },
    voidTargetSequence: 2,
    voidTargetOccurrenceId: secondOccurrenceId,
    voidInstruction: { kind: "void", cutoffVersion: 3 },
    state: { version: 3, score: [0, 0] }
  });

  const stored = await client.query<{
    sequence: string;
    command_id: string;
    receipt: unknown;
  }>(`
    SELECT sequence, command_id, receipt
    FROM engine_live_scoring_commands
    WHERE session_id = $1::uuid
    ORDER BY sequence
  `, [sessionId]);
  expect(stored.rows).toHaveLength(3);
  expect(stored.rows[1]).toMatchObject({
    sequence: "2",
    command_id: second.commandId,
    receipt: { commandId: second.commandId, acceptedVersion: 2 }
  });
  const head = await client.query<{
    current_version: string;
    current_undo_target_sequence: string | null;
    last_command_id: string;
    latest_projection_version: string;
  }>(`
    SELECT current_version, current_undo_target_sequence,
           last_command_id, latest_projection_version
    FROM engine_live_scoring_sessions
    WHERE id = $1::uuid
  `, [sessionId]);
  expect(head.rows).toEqual([{
    current_version: "3",
    current_undo_target_sequence: null,
    last_command_id: expect.any(String),
    latest_projection_version: "4"
  }]);

  await expectDatabaseRejection(client, async () => {
    await client.query(`
      INSERT INTO engine_live_scoring_commands (
        session_id, sequence, command_id, actor_scorekeeper_id,
        actor_auth_session_id, expected_version, fencing_token,
        payload_digest, action_kind, action, occurred_at,
        projection_version, state_after, state_after_digest, receipt
      ) VALUES (
        $1::uuid, 4, $2::uuid, $3::uuid, $4::uuid, 3, 1,
        $5, 'finalize', '{"type":"finalize"}'::jsonb,
        clock_timestamp(), 999, '{"version":4}'::jsonb, $6,
        '{"acceptedVersion":4}'::jsonb
      )
    `, [sessionId, randomUUID(), fixture.scorekeeperId, fixture.authSessionId,
      "9".repeat(64), "a".repeat(64)]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  }, /projection must belong/iu);
  await expectDatabaseRejection(client, () => client.query(`
    UPDATE engine_live_scoring_commands
    SET receipt = '{"rewritten":true}'::jsonb
    WHERE session_id = $1::uuid AND sequence = 1
  `, [sessionId]), /immutable/iu);
  await expectDatabaseRejection(client, () => client.query(`
    INSERT INTO engine_live_scoring_commands (
      session_id, sequence, command_id, actor_scorekeeper_id,
      actor_auth_session_id, expected_version, fencing_token,
      payload_digest, action_kind, action, occurred_at,
      projection_version, state_after, state_after_digest, receipt
    ) VALUES (
      $1::uuid, 4, $2::uuid, $3::uuid, $4::uuid, 3, 1,
      $5, 'shot', $6::jsonb, clock_timestamp(), 999,
      '{"version":4}'::jsonb, $7, '{"acceptedVersion":4}'::jsonb
    )
  `, [sessionId, randomUUID(), fixture.scorekeeperId, fixture.authSessionId,
    "b".repeat(64), JSON.stringify({ padding: "x".repeat(17_000) }),
    "c".repeat(64)]), /action_bounded/iu);
  expect(first.commandId).toMatch(/^[0-9a-f-]{36}$/u);
}

interface AppendInput {
  sequence: number;
  projectionVersion: number;
  actionKind: string;
  action: object;
  occurrenceId?: string;
  canonicalEvent?: object;
  undoFrame?: object;
  voidTargetSequence?: number;
  voidTargetOccurrenceId?: string;
  voidInstruction?: object;
  state: object;
  currentUndoTargetSequence?: number;
}

async function appendCommand(
  client: PoolClient,
  fixture: Fixture,
  sessionId: string,
  input: AppendInput
): Promise<{ commandId: string }> {
  await activateProjection(client, fixture.tournamentId, input.projectionVersion);
  const commandId = randomUUID();
  const stateDigest = input.sequence.toString(16).padStart(64, "0");
  await client.query(`
    INSERT INTO engine_live_scoring_commands (
      session_id, sequence, command_id, actor_scorekeeper_id,
      actor_auth_session_id, expected_version, fencing_token,
      payload_digest, action_kind, action, occurred_at,
      occurrence_id, canonical_event, undo_frame,
      void_target_sequence, void_target_occurrence_id, void_instruction,
      projection_version, state_after, state_after_digest, receipt
    ) VALUES (
      $1::uuid, $2::bigint, $3::uuid, $4::uuid, $5::uuid,
      $2::bigint - 1, 1,
      $6, $7, $8::jsonb, clock_timestamp(),
      $9::uuid, $10::jsonb, $11::jsonb,
      $12, $13::uuid, $14::jsonb,
      $15, $16::jsonb, $17, $18::jsonb
    )
  `, [
    sessionId, input.sequence, commandId, fixture.scorekeeperId,
    fixture.authSessionId, input.sequence.toString(16).repeat(64).slice(0, 64),
    input.actionKind, JSON.stringify(input.action), input.occurrenceId ?? null,
    input.canonicalEvent === undefined ? null : JSON.stringify(input.canonicalEvent),
    input.undoFrame === undefined ? null : JSON.stringify(input.undoFrame),
    input.voidTargetSequence ?? null, input.voidTargetOccurrenceId ?? null,
    input.voidInstruction === undefined ? null : JSON.stringify(input.voidInstruction),
    input.projectionVersion, JSON.stringify(input.state), stateDigest,
    JSON.stringify({
      commandId,
      acceptedVersion: input.sequence,
      projectionVersion: input.projectionVersion,
      stateAfterCommand: input.state
    })
  ]);
  await client.query(`
    UPDATE engine_live_scoring_sessions
    SET current_version = $2::bigint,
        current_state = $3::jsonb,
        current_state_digest = $4,
        current_undo_target_sequence = $5::bigint,
        latest_projection_version = $6::bigint,
        last_command_id = $7::uuid,
        started_at = CASE
          WHEN $2::bigint = 1 THEN clock_timestamp()
          ELSE started_at
        END,
        updated_at = clock_timestamp()
    WHERE id = $1::uuid
  `, [sessionId, input.sequence, JSON.stringify(input.state), stateDigest,
    input.currentUndoTargetSequence ?? null, input.projectionVersion, commandId]);
  return { commandId };
}

async function activateProjection(
  client: PoolClient,
  tournamentId: string,
  version: number
): Promise<void> {
  await client.query(`
    INSERT INTO engine_projection_versions (
      tournament_id, version, status, payload_schema_version,
      source_digest, created_at, ready_at
    ) VALUES (
      $1::uuid, $2, 'ready', 1, $3, clock_timestamp(), clock_timestamp()
    )
  `, [tournamentId, version, version.toString(16).repeat(64).slice(0, 64)]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'superseded'
    WHERE tournament_id = $1::uuid AND status = 'active'
  `, [tournamentId]);
  await client.query(`
    UPDATE engine_projection_versions
    SET status = 'active', activated_at = clock_timestamp()
    WHERE tournament_id = $1::uuid AND version = $2
  `, [tournamentId, version]);
  await client.query(`
    UPDATE engine_active_projection_versions
    SET projection_version = $2, activated_at = clock_timestamp()
    WHERE tournament_id = $1::uuid
  `, [tournamentId, version]);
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
    hash.update(tableName);
    const rows = await client.query<{ value: string; xmin: string }>(`
      SELECT to_jsonb(row)::text AS value, xmin::text AS xmin
      FROM ${ident(tableName)} row
      ORDER BY to_jsonb(row)::text
    `);
    for (const row of rows.rows) hash.update(`${row.xmin}:${row.value}`);
  }
  return hash.digest("hex");
}

async function expectDatabaseRejection(
  client: PoolClient,
  operation: () => Promise<unknown>,
  expected: RegExp
): Promise<void> {
  await client.query("SAVEPOINT expected_live_scoring_rejection");
  let caught: unknown;
  try {
    await operation();
  } catch (error) {
    caught = error;
  }
  await client.query("ROLLBACK TO SAVEPOINT expected_live_scoring_rejection");
  await client.query("RELEASE SAVEPOINT expected_live_scoring_rejection");
  await client.query("SET CONSTRAINTS ALL DEFERRED");
  if (!(caught instanceof Error)) {
    throw new Error("Expected the database operation to be rejected.");
  }
  expect(caught.message).toMatch(expected);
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
