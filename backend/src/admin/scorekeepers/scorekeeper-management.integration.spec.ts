import { randomUUID } from "node:crypto";

import { loadDatabaseConfig } from "../../config/database.config";
import { MigrationRunner, PostgresDatabase } from "../../database";
import { ScorekeeperManagementRepository } from "./scorekeeper-management.repository";

const databaseUrl = process.env.TEST_DATABASE_URL;
const postgresDescribe = databaseUrl === undefined ? describe.skip : describe;

postgresDescribe("scorekeeper management PostgreSQL read model", () => {
  jest.setTimeout(120_000);

  const schema = `scorer_management_${randomUUID().replaceAll("-", "")}`;
  let host: PostgresDatabase | undefined;
  let database: PostgresDatabase | undefined;

  beforeAll(async () => {
    const url = disposableUrl(databaseUrl!);
    host = new PostgresDatabase(loadDatabaseConfig({
      DATABASE_URL: url.toString()
    }));
    await host.query(`CREATE SCHEMA "${schema}"`);
    url.searchParams.set("options", `-c search_path=${schema}`);
    const config = loadDatabaseConfig({ DATABASE_URL: url.toString() });
    database = new PostgresDatabase(config);
    await new MigrationRunner(database, config).migrate();
  });

  afterAll(async () => {
    await database?.onApplicationShutdown();
    try {
      await host?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await host?.onApplicationShutdown();
    }
  });

  it("lists isolated account, invitation, assignment, target, and writer state", async () => {
    if (database === undefined) throw new Error("Database was not initialized.");
    const fixture = await seed(database);
    const repository = new ScorekeeperManagementRepository(database);

    const snapshot = await repository.list();
    const active = snapshot.scorekeepers.find((item) =>
      item.id === fixture.activeScorekeeperId
    );
    const disabled = snapshot.scorekeepers.find((item) =>
      item.id === fixture.disabledScorekeeperId
    );

    expect(active).toMatchObject({
      state: "active",
      activeSessionCount: 1,
      assignments: [expect.objectContaining({
        id: fixture.assignmentId,
        scopeKind: "match",
        effective: true
      })],
      writerImpact: [expect.objectContaining({ matchId: fixture.matchId })]
    });
    expect(disabled).toMatchObject({ state: "disabled", activeSessionCount: 0 });
    expect(snapshot.invitations.map((item) => item.state).sort())
      .toEqual(["expired", "invited"]);
    expect(snapshot.tournaments).toEqual([
      expect.objectContaining({
        id: fixture.tournamentId,
        matches: [expect.objectContaining({ id: fixture.matchId })]
      })
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("token_hash");
    expect(JSON.stringify(snapshot)).not.toContain(fixture.invitationTokenHash);
  });

  it("changes the disable confirmation digest when effective impact changes", async () => {
    if (database === undefined) throw new Error("Database was not initialized.");
    const fixture = await seed(database);
    const repository = new ScorekeeperManagementRepository(database);
    const before = await repository.disableImpact(fixture.activeScorekeeperId);

    await database.query(`
      INSERT INTO scorekeeper_assignments (
        id, scorekeeper_id, scope_kind, tournament_id, match_id,
        granted_by_admin_id
      ) VALUES ($1, $2, 'tournament', $3, NULL, $4)
    `, [
      randomUUID(), fixture.activeScorekeeperId,
      fixture.tournamentId, fixture.administratorId
    ]);

    const after = await repository.disableImpact(fixture.activeScorekeeperId);
    expect(before?.confirmationDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(after?.confirmationDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(after?.confirmationDigest).not.toBe(before?.confirmationDigest);
  });
});

async function seed(database: PostgresDatabase) {
  const suffix = randomUUID().slice(0, 8);
  const administratorId = randomUUID();
  const tournamentId = randomUUID();
  const matchId = randomUUID();
  const podId = randomUUID();
  const activeScorekeeperId = randomUUID();
  const disabledScorekeeperId = randomUUID();
  const authSessionId = randomUUID();
  const assignmentId = randomUUID();
  const invitationTokenHash = hashFor(suffix, "d");
  const publicTournamentId = `management-${suffix}`;
  const publicMatchId = `management-match-${suffix}`;

  await database.query(`
    INSERT INTO tournaments (id, game_type, year, name)
      VALUES ($1, 'ruski', 2035, 'Management tournament')
  `, [publicTournamentId]);
  await database.query(`
    INSERT INTO match_identities (match_id, tournament_id)
      VALUES ($1, $2)
  `, [publicMatchId, publicTournamentId]);
  await database.query(`
    INSERT INTO engine_tournaments (
      id, public_key, game_type, year, name, lifecycle, visibility
    ) VALUES (
      $1, $2, 'ruski', 2035, 'Management tournament',
      'draft_setup', 'private'
    )
  `, [tournamentId, publicTournamentId]);
  await database.query(`
    INSERT INTO engine_pods (
      id, tournament_id, public_key, name, normalized_name, sequence
    ) VALUES ($1, $2, 'management-pod', 'Management Pod', 'management pod', 1)
  `, [podId, tournamentId]);
  await database.query(`
    INSERT INTO engine_matches (
      id, tournament_id, public_key, stage, pod_id, sequence, status
    ) VALUES ($1, $2, $3, 'pod_play', $4, 1, 'scheduled')
  `, [matchId, tournamentId, publicMatchId, podId]);
  await database.query(`
    UPDATE engine_tournaments
    SET lifecycle = 'setup_published', setup_published_at = clock_timestamp()
    WHERE id = $1
  `, [tournamentId]);
  await database.query(`
    INSERT INTO admin_accounts (
      id, login_name, normalized_login_name, display_name
    ) VALUES ($1, $2, $2, 'Management Administrator')
  `, [administratorId, `management-admin-${suffix}`]);
  await database.query(`
    INSERT INTO scorekeeper_accounts (
      id, login_name, normalized_login_name, display_name,
      created_by_admin_id, status
    ) VALUES
      ($1, $3, $3, 'Active Scorer', $5, 'active'),
      ($2, $4, $4, 'Disabled Scorer', $5, 'disabled')
  `, [
    activeScorekeeperId,
    disabledScorekeeperId,
    `active-${suffix}`,
    `disabled-${suffix}`,
    administratorId
  ]);
  await database.query(`
    INSERT INTO scorekeeper_account_credentials (
      scorekeeper_id, hash_algorithm, hash_version, password_hash
    ) VALUES
      ($1, 'scrypt', 1, 'synthetic-active'),
      ($2, 'scrypt', 1, 'synthetic-disabled')
  `, [activeScorekeeperId, disabledScorekeeperId]);
  await database.query(`
    INSERT INTO scorekeeper_sessions (
      id, scorekeeper_id, token_hash, credential_version,
      idle_expires_at, expires_at
    ) VALUES (
      $1, $2, $3, 1,
      clock_timestamp() + interval '1 hour',
      clock_timestamp() + interval '2 hours'
    )
  `, [authSessionId, activeScorekeeperId, hashFor(suffix, "a")]);
  await database.query(`
    INSERT INTO scorekeeper_assignments (
      id, scorekeeper_id, scope_kind, tournament_id, match_id,
      granted_by_admin_id
    ) VALUES ($1, $2, 'match', $3, $4, $5)
  `, [
    assignmentId, activeScorekeeperId,
    tournamentId, matchId, administratorId
  ]);
  await database.query(`
    INSERT INTO engine_match_writer_leases (
      match_id, mode, holder_id, fencing_token,
      acquired_at, expires_at
    ) VALUES (
      $1, 'in_app_live', $2, 1,
      clock_timestamp(), clock_timestamp() + interval '5 minutes'
    )
  `, [matchId, authSessionId]);
  await database.query(`
    INSERT INTO scorekeeper_invitations (
      id, login_name, normalized_login_name, display_name,
      token_hash, invited_by_admin_id, created_at, expires_at
    ) VALUES
      ($1, $3, $3, 'Pending Scorer', $5, $7,
       clock_timestamp(), clock_timestamp() + interval '1 hour'),
      ($2, $4, $4, 'Expired Scorer', $6, $7,
       clock_timestamp() - interval '2 hours',
       clock_timestamp() - interval '1 hour')
  `, [
    randomUUID(), randomUUID(),
    `pending-${suffix}`, `expired-${suffix}`,
    invitationTokenHash, hashFor(suffix, "e"), administratorId
  ]);
  return {
    activeScorekeeperId,
    disabledScorekeeperId,
    administratorId,
    tournamentId,
    matchId,
    assignmentId,
    invitationTokenHash
  };
}

function hashFor(suffix: string, fill: string): string {
  return (fill + Buffer.from(suffix).toString("hex")).repeat(64).slice(0, 64)
    .replace(/[^a-f0-9]/gu, "a");
}

function disposableUrl(value: string): URL {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.search.length !== 0 ||
      !/(^|[_-])(test|testing|qualification|rehearsal)([_-]|$)/u
        .test(url.pathname.slice(1))) {
    throw new Error(
      "Scorekeeper management integration requires a disposable loopback database."
    );
  }
  return url;
}
