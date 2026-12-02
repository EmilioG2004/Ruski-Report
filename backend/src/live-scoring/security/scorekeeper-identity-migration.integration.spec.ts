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

const migrationFilenames = [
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
  "0014_scorekeeper_identity.sql"
] as const;

describe("0014 scorekeeper identity migration contract", () => {
  it("is additive and does not backfill or rewrite legacy data", async () => {
    const sql = await readFile(
      join(process.cwd(), "migrations/0014_scorekeeper_identity.sql"),
      "utf8"
    );

    expect(sql).not.toMatch(/\bINSERT\s+INTO\b/iu);
    expect(sql).not.toMatch(/\bUPDATE\s+[a-z_][a-z0-9_]*\s+SET\b/iu);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/iu);
    expect(sql).toContain(
      "REFERENCES engine_matches(tournament_id, id) ON DELETE RESTRICT"
    );
    expect(sql).toContain("'administrator', 'scorekeeper', 'system'");
  });
});

postgresDescribe("scorekeeper identity migration rehearsal", () => {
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
      throw new Error("Clean and populated migration rehearsals require distinct databases.");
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

  it("applies clean migrations once and leaves the second runner pass empty", async () => {
    if (cleanDatabase === undefined) throw new Error("Clean database was not initialized.");
    const client = await cleanDatabase.connect();
    const schema = `scorekeeper_clean_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${ident(schema)}`);
      await client.query(`SET LOCAL search_path TO ${ident(schema)}`);

      expect(await migrateThrough(client, 14)).toEqual(
        migrationFilenames.map((_, index) => index + 1)
      );
      expect(await migrateThrough(client, 14)).toEqual([]);

      const relations = await client.query<{ relation_name: string | null }>(`
        SELECT to_regclass(name)::text AS relation_name
        FROM unnest(ARRAY[
          'scorekeeper_accounts',
          'scorekeeper_account_credentials',
          'scorekeeper_sessions',
          'scorekeeper_invitations',
          'scorekeeper_recovery_tokens',
          'scorekeeper_assignments',
          'scorekeeper_rate_limit_buckets',
          'scorekeeper_security_audit_events'
        ]) AS name
      `);
      expect(relations.rows.every((row) => row.relation_name !== null)).toBe(true);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("upgrades populated schema 13 without changing protected rows", async () => {
    if (populatedDatabase === undefined) {
      throw new Error("Populated database was not initialized.");
    }
    const client = await populatedDatabase.connect();
    const schema = `scorekeeper_populated_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${ident(schema)}`);
      await client.query(`SET LOCAL search_path TO ${ident(schema)}`);
      expect(await migrateThrough(client, 13)).toEqual(
        migrationFilenames.slice(0, 13).map((_, index) => index + 1)
      );
      const fixture = await seedProtectedRows(client);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
      const protectedTables = await listProtectedTables(client);
      const before = await fingerprintTables(client, protectedTables);

      expect(await migrateThrough(client, 14)).toEqual([14]);
      expect(await fingerprintTables(client, protectedTables)).toBe(before);
      expect(await migrateThrough(client, 14)).toEqual([]);

      await exerciseScorekeeperSchema(client, fixture);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});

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
  const applied = await client.query<{ version: number }>(
    "SELECT version FROM schema_migrations"
  );
  const existing = new Set(applied.rows.map((row) => row.version));
  const newlyApplied: number[] = [];
  for (const filename of migrationFilenames.slice(0, throughVersion)) {
    const version = Number(filename.slice(0, 4));
    if (existing.has(version)) continue;
    await client.query(await readFile(join(process.cwd(), "migrations", filename), "utf8"));
    await client.query(
      "INSERT INTO schema_migrations (version, name) VALUES ($1, $2)",
      [version, filename]
    );
    newlyApplied.push(version);
  }
  return newlyApplied;
}

interface ProtectedFixture {
  administratorId: string;
  tournamentIds: readonly [string, string];
  matchIds: readonly [string, string];
}

async function seedProtectedRows(client: PoolClient): Promise<ProtectedFixture> {
  const now = "2036-01-01T00:00:00.000Z";
  const administratorId = randomUUID();
  const userId = "migration-community-user";
  await client.query(`
    INSERT INTO user_accounts (
      id, display_name, normalized_display_name, provider, created_at, updated_at
    ) VALUES ($1, 'Migration User', 'migration user', 'local_account', $2, $2)
  `, [userId, now]);
  await client.query(`
    INSERT INTO local_account_credentials (user_id, password_hash, updated_at)
    VALUES ($1, 'sanitized-password-hash', $2)
  `, [userId, now]);
  await client.query(`
    INSERT INTO auth_sessions (
      id, user_id, token_hash, created_at, expires_at, last_seen_at
    ) VALUES ('migration-community-session', $1, $2, $3, $3::timestamptz + interval '1 day', $3)
  `, [userId, "1".repeat(64), now]);

  await client.query(`
    INSERT INTO scorebook_sources (
      id, original_name, checksum, metadata, created_at, updated_at
    ) VALUES (
      'migration-source-2026', 'sanitized-legacy.xlsx', $1,
      '{"fixture":true}'::jsonb, $2, $2
    )
  `, ["2".repeat(64), now]);
  await client.query(`
    INSERT INTO tournaments (id, game_type, year, name, created_at)
    VALUES ('migration-legacy-2026', 'ruski', 2026, 'Legacy 2026', $1)
  `, [now]);
  await client.query(`
    INSERT INTO tournament_snapshot_versions (
      tournament_id, version, status, format, active_match_ids,
      featured_match_ids, metadata, game_definition, validation, source_id,
      generated_at, published_at, updated_at
    ) VALUES (
      'migration-legacy-2026', 1, 'completed', '{"type":"legacy"}'::jsonb,
      ARRAY['migration-legacy-match'], ARRAY[]::text[],
      '{"fixture":true}'::jsonb, '{}'::jsonb, '{"valid":true}'::jsonb,
      'migration-source-2026', $1, $1, $1
    )
  `, [now]);
  await client.query(`
    INSERT INTO active_tournament_snapshots (
      tournament_id, snapshot_version, activated_at
    ) VALUES ('migration-legacy-2026', 1, $1)
  `, [now]);
  await client.query(`
    INSERT INTO match_identities (match_id, tournament_id, created_at)
    VALUES ('migration-legacy-match', 'migration-legacy-2026', $1)
  `, [now]);
  await client.query(`
    INSERT INTO matches (
      tournament_id, snapshot_version, match_id, sequence, game_type, status,
      participants, score, metadata, box_score, scorecard, events,
      domain_version, updated_at
    ) VALUES (
      'migration-legacy-2026', 1, 'migration-legacy-match', 1, 'ruski', 'final',
      '[]'::jsonb, '{"participants":[],"isFinal":true}'::jsonb,
      '{"fixture":true}'::jsonb, '{}'::jsonb,
      '{"matchId":"migration-legacy-match","rows":[]}'::jsonb,
      '[]'::jsonb, 1, $1
    )
  `, [now]);
  await client.query(`
    INSERT INTO comments (
      id, match_id, author_kind, author_display_name, author_user_id,
      body, created_at
    ) VALUES (
      'migration-comment', 'migration-legacy-match', 'account',
      'Migration User', $1, 'Sanitized migration fixture.', $2
    )
  `, [userId, now]);

  await client.query(`
    INSERT INTO admin_accounts (
      id, login_name, normalized_login_name, display_name, created_at, updated_at
    ) VALUES (
      $1::uuid, 'migration-admin', 'migration-admin', 'Migration Admin', $2, $2
    )
  `, [administratorId, now]);
  await client.query(`
    INSERT INTO admin_account_credentials (
      administrator_id, hash_algorithm, hash_version, password_hash, updated_at
    ) VALUES ($1::uuid, 'argon2id', 1, 'sanitized-admin-hash', $2)
  `, [administratorId, now]);
  await client.query(`
    INSERT INTO admin_sessions (
      id, administrator_id, token_hash, csrf_token_hash,
      authenticated_at, created_at, last_seen_at, idle_expires_at, expires_at
    ) VALUES (
      $1::uuid, $2::uuid, $3, $4, $5, $5, $5,
      $5::timestamptz + interval '1 hour',
      $5::timestamptz + interval '8 hours'
    )
  `, [randomUUID(), administratorId, "3".repeat(64), "4".repeat(64), now]);
  await client.query(`
    INSERT INTO admin_security_audit_events (
      id, administrator_id, event_type, outcome, occurred_at, details
    ) VALUES (
      $1::uuid, $2::uuid, 'migration.fixture', 'accepted', $3,
      '{"sanitized":true}'::jsonb
    )
  `, [randomUUID(), administratorId, now]);

  const tournamentIds: [string, string] = [randomUUID(), randomUUID()];
  const matchIds: [string, string] = [randomUUID(), randomUUID()];
  for (let index = 0; index < tournamentIds.length; index += 1) {
    const publicTournamentId = `migration-engine-${index + 1}`;
    const publicMatchId = `migration-engine-match-${index + 1}`;
    const podId = randomUUID();
    await client.query(`
      INSERT INTO tournaments (id, game_type, year, name, created_at)
      VALUES ($1, 'ruski', $2, $3, $4)
    `, [publicTournamentId, 2036 + index, `Engine ${index + 1}`, now]);
    await client.query(`
      INSERT INTO engine_tournaments (
        id, public_key, game_type, year, name, lifecycle, visibility,
        row_version, created_at, updated_at, metadata
      ) VALUES (
        $1::uuid, $2, 'ruski', $3, $4, 'draft_setup', 'private',
        1, $5, $5, '{"preserved":true}'::jsonb
      )
    `, [tournamentIds[index], publicTournamentId, 2036 + index,
      `Engine ${index + 1}`, now]);
    await client.query(`
      INSERT INTO engine_pods (
        id, tournament_id, public_key, name, normalized_name, sequence
      ) VALUES ($1::uuid, $2::uuid, 'pod-1', 'Pod 1', 'pod 1', 1)
    `, [podId, tournamentIds[index]]);
    await client.query(`
      INSERT INTO match_identities (match_id, tournament_id, created_at)
      VALUES ($1, $2, $3)
    `, [publicMatchId, publicTournamentId, now]);
    await client.query(`
      INSERT INTO engine_matches (
        id, tournament_id, public_key, stage, pod_id, sequence, status,
        score_availability, row_version, created_at, updated_at
      ) VALUES (
        $1::uuid, $2::uuid, $3, 'pod_play', $4::uuid, 1, 'scheduled',
        'not_started', 1, $5, $5
      )
    `, [matchIds[index], tournamentIds[index], publicMatchId, podId, now]);
  }
  await client.query(`
    INSERT INTO engine_audit_events (
      id, tournament_id, match_id, command_type, actor_kind, actor_id,
      occurred_at, details
    ) VALUES (
      $1::uuid, $2::uuid, $3::uuid, 'migration.fixture', 'administrator',
      $4, $5, '{"preserved":true}'::jsonb
    )
  `, [randomUUID(), tournamentIds[0], matchIds[0], administratorId, now]);

  return { administratorId, tournamentIds, matchIds };
}

async function exerciseScorekeeperSchema(
  client: PoolClient,
  fixture: ProtectedFixture
): Promise<void> {
  const now = "2036-02-01T00:00:00.000Z";
  const scorekeeperId = randomUUID();
  const sessionId = randomUUID();
  const invitationId = randomUUID();
  const invitationHash = "5".repeat(64);
  await client.query(`
    INSERT INTO scorekeeper_invitations (
      id, login_name, normalized_login_name, display_name, token_hash,
      invited_by_admin_id, created_at, expires_at
    ) VALUES (
      $1::uuid, 'scorekeeper-one', 'scorekeeper-one', 'Scorekeeper One', $2,
      $3::uuid, $4, $4::timestamptz + interval '1 day'
    )
  `, [invitationId, invitationHash, fixture.administratorId, now]);
  await client.query(`
    INSERT INTO scorekeeper_accounts (
      id, login_name, normalized_login_name, display_name, status,
      credential_version, created_by_admin_id, created_at, updated_at
    ) VALUES (
      $1::uuid, 'scorekeeper-one', 'scorekeeper-one', 'Scorekeeper One',
      'active', 1, $2::uuid, $3, $3
    )
  `, [scorekeeperId, fixture.administratorId, now]);
  await client.query(`
    UPDATE scorekeeper_invitations
    SET accepted_at = $2, accepted_by_scorekeeper_id = $3::uuid
    WHERE id = $1::uuid
  `, [invitationId, now, scorekeeperId]);
  await client.query(`
    INSERT INTO scorekeeper_account_credentials (
      scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at
    ) VALUES ($1::uuid, 'argon2id', 1, 'sanitized-scorekeeper-hash', $2)
  `, [scorekeeperId, now]);
  await client.query(`
    INSERT INTO scorekeeper_sessions (
      id, scorekeeper_id, token_hash, credential_version, created_at,
      last_seen_at, idle_expires_at, expires_at
    ) VALUES (
      $1::uuid, $2::uuid, $3, 1, $4, $4,
      $4::timestamptz + interval '1 hour',
      $4::timestamptz + interval '8 hours'
    )
  `, [sessionId, scorekeeperId, "6".repeat(64), now]);
  await client.query(`
    INSERT INTO scorekeeper_recovery_tokens (
      id, scorekeeper_id, token_hash, issued_by_admin_id, issued_via,
      created_at, expires_at
    ) VALUES (
      $1::uuid, $2::uuid, $3, $4::uuid, 'administrator', $5,
      $5::timestamptz + interval '1 hour'
    )
  `, [randomUUID(), scorekeeperId, "7".repeat(64), fixture.administratorId, now]);
  await client.query(`
    INSERT INTO scorekeeper_assignments (
      id, scorekeeper_id, scope_kind, tournament_id,
      granted_by_admin_id, granted_at
    ) VALUES ($1::uuid, $2::uuid, 'tournament', $3::uuid, $4::uuid, $5)
  `, [randomUUID(), scorekeeperId, fixture.tournamentIds[0],
    fixture.administratorId, now]);
  await client.query(`
    INSERT INTO scorekeeper_assignments (
      id, scorekeeper_id, scope_kind, tournament_id, match_id,
      granted_by_admin_id, granted_at
    ) VALUES (
      $1::uuid, $2::uuid, 'match', $3::uuid, $4::uuid, $5::uuid, $6
    )
  `, [randomUUID(), scorekeeperId, fixture.tournamentIds[0], fixture.matchIds[0],
    fixture.administratorId, now]);
  await expectDatabaseRejection(client, () => client.query(`
    INSERT INTO scorekeeper_assignments (
      id, scorekeeper_id, scope_kind, tournament_id,
      granted_by_admin_id, granted_at
    ) VALUES ($1::uuid, $2::uuid, 'tournament', $3::uuid, $4::uuid, $5)
  `, [randomUUID(), scorekeeperId, fixture.tournamentIds[0],
    fixture.administratorId, now]), /unique/iu);
  await client.query(`
    INSERT INTO scorekeeper_rate_limit_buckets (
      scope, subject_hash, window_started_at, attempt_count, updated_at
    ) VALUES ('login', $1, $2, 1, $2)
  `, ["8".repeat(64), now]);
  const auditId = randomUUID();
  await client.query(`
    INSERT INTO scorekeeper_security_audit_events (
      id, actor_kind, scorekeeper_id, session_id, event_type, outcome,
      occurred_at, details
    ) VALUES (
      $1::uuid, 'scorekeeper', $2::uuid, $3::uuid,
      'session.authenticated', 'accepted', $4, '{"sanitized":true}'::jsonb
    )
  `, [auditId, scorekeeperId, sessionId, now]);
  await client.query(`
    INSERT INTO engine_audit_events (
      id, tournament_id, match_id, command_type, actor_kind, actor_id,
      occurred_at, details
    ) VALUES (
      $1::uuid, $2::uuid, $3::uuid, 'live_scoring.test', 'scorekeeper',
      $4, $5, '{"sanitized":true}'::jsonb
    )
  `, [randomUUID(), fixture.tournamentIds[0], fixture.matchIds[0],
    scorekeeperId, now]);

  await expectDatabaseRejection(client, () => client.query(`
    INSERT INTO scorekeeper_assignments (
      id, scorekeeper_id, scope_kind, tournament_id, match_id,
      granted_by_admin_id, granted_at
    ) VALUES (
      $1::uuid, $2::uuid, 'match', $3::uuid, $4::uuid, $5::uuid, $6
    )
  `, [randomUUID(), scorekeeperId, fixture.tournamentIds[1], fixture.matchIds[0],
    fixture.administratorId, now]), /foreign key/iu);
  const otherScorekeeperId = randomUUID();
  await client.query(`
    INSERT INTO scorekeeper_accounts (
      id, login_name, normalized_login_name, display_name,
      created_by_admin_id, created_at, updated_at
    ) VALUES (
      $1::uuid, 'scorekeeper-two', 'scorekeeper-two', 'Scorekeeper Two',
      $2::uuid, $3, $3
    )
  `, [otherScorekeeperId, fixture.administratorId, now]);
  await expectDatabaseRejection(client, () => client.query(`
    INSERT INTO scorekeeper_security_audit_events (
      id, actor_kind, scorekeeper_id, session_id, event_type, outcome,
      occurred_at
    ) VALUES (
      $1::uuid, 'scorekeeper', $2::uuid, $3::uuid,
      'session.mismatch', 'rejected', $4
    )
  `, [randomUUID(), otherScorekeeperId, sessionId, now]), /foreign key/iu);
  await expectDatabaseRejection(client, () => client.query(`
    UPDATE scorekeeper_security_audit_events
    SET details = '{"rewritten":true}'::jsonb
    WHERE id = $1::uuid
  `, [auditId]), /immutable/iu);

  const counts = await client.query<{ relation: string; count: string }>(`
    SELECT relation, count(*)::text AS count
    FROM (
      SELECT 'accounts' AS relation FROM scorekeeper_accounts
      UNION ALL SELECT 'credentials' FROM scorekeeper_account_credentials
      UNION ALL SELECT 'sessions' FROM scorekeeper_sessions
      UNION ALL SELECT 'invitations' FROM scorekeeper_invitations
      UNION ALL SELECT 'recovery' FROM scorekeeper_recovery_tokens
      UNION ALL SELECT 'assignments' FROM scorekeeper_assignments
      UNION ALL SELECT 'rate_limits' FROM scorekeeper_rate_limit_buckets
      UNION ALL SELECT 'audit' FROM scorekeeper_security_audit_events
    ) rows
    GROUP BY relation
    ORDER BY relation
  `);
  expect(Object.fromEntries(
    counts.rows.map((row) => [row.relation, Number(row.count)])
  )).toEqual({
    accounts: 2,
    assignments: 2,
    audit: 1,
    credentials: 1,
    invitations: 1,
    rate_limits: 1,
    recovery: 1,
    sessions: 1
  });

  const rawSecretColumns = await client.query<{ column_name: string }>(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name IN (
        'scorekeeper_sessions',
        'scorekeeper_invitations',
        'scorekeeper_recovery_tokens'
      )
      AND column_name IN ('token', 'access_token', 'activation_token')
  `);
  expect(rawSecretColumns.rows).toEqual([]);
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
  await client.query("SAVEPOINT expected_scorekeeper_rejection");
  let caught: unknown;
  try {
    await operation();
  } catch (error) {
    caught = error;
  }
  await client.query("ROLLBACK TO SAVEPOINT expected_scorekeeper_rejection");
  await client.query("RELEASE SAVEPOINT expected_scorekeeper_rejection");
  if (!(caught instanceof Error)) {
    throw new Error("Expected the database operation to be rejected.");
  }
  expect(caught.message).toMatch(expected);
}

function guardDisposableDatabase(value: string): void {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("Migration rehearsal requires a PostgreSQL URL.");
  }
  if (url.search !== "") {
    throw new Error("Migration rehearsal URL must not contain query overrides.");
  }
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) {
    throw new Error("Migration rehearsal requires a loopback PostgreSQL host.");
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//u, ""));
  if (
    name === "" || name.includes("/") ||
    !/(?:^|[_-])(?:test|qualification|rehearsal)(?:[_-]|$)/iu.test(name)
  ) {
    throw new Error("Migration rehearsal requires an explicitly disposable database.");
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
