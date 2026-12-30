import { randomBytes, randomUUID } from "node:crypto";

import { AdministratorPasswordHasher } from "../admin/security/administrator-password.hasher";
import { loadAdministratorAuthConfig } from "../config/admin-auth.config";
import { loadDatabaseConfig } from "../config/database.config";
import { MigrationRunner, PostgresDatabase, PostgresTransactionManager } from "../database";
import type { TransactionContext } from "../repositories/transaction";
import { EngineWriterLeaseConflictError } from "../tournament-engine/persistence/errors";
import { engineExecutor, lockEngineMatch } from "../tournament-engine/persistence/postgres-engine-executor";
import { PostgresMatchWriterRepository } from "../tournament-engine/persistence/postgres-match-writer.repository";
import {
  ScorekeeperAccountUnavailablePersistenceError,
  ScorekeeperSecurityRepository
} from "./security/scorekeeper-security.repository";
import { ScorekeeperSecurityAuditService } from "./security/scorekeeper-security.audit";
import { loadScorekeeperSecurityConfig } from "./security/scorekeeper-security.config";
import { ScorekeeperSecurityService } from "./security/scorekeeper-security.service";
import { ScorekeeperSecurityTokens } from "./security/scorekeeper-security.tokens";
import type { ScorekeeperPrincipal } from "./security/scorekeeper-security.types";

const databaseUrl = process.env.TEST_DATABASE_URL;
const postgresDescribe = databaseUrl === undefined ? describe.skip : describe;

postgresDescribe("scorekeeper authorization inside a PostgreSQL transaction", () => {
  const schema = `scorer_auth_${randomUUID().replaceAll("-", "")}`;
  let host: PostgresDatabase | undefined;
  let database: PostgresDatabase;
  let createdSchema = false;

  beforeAll(async () => {
    const url = disposableUrl(databaseUrl!);
    host = new PostgresDatabase(loadDatabaseConfig({ DATABASE_URL: url.toString() }));
    await host.query(`CREATE SCHEMA "${schema}"`);
    createdSchema = true;
    url.searchParams.set("options", `-c search_path=${schema}`);
    const config = loadDatabaseConfig({ DATABASE_URL: url.toString() });
    database = new PostgresDatabase(config);
    await new MigrationRunner(database, config).migrate();
  });

  afterAll(async () => {
    await database?.onApplicationShutdown();
    try {
      if (createdSchema) await host?.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await host?.onApplicationShutdown();
    }
  });

  it("locks authorizing grants against revocation and honors overlapping scopes", async () => {
    const fixture = await seedAuthorization(database, "grants");
    const repository = new ScorekeeperSecurityRepository(database);
    const transactions = new PostgresTransactionManager(database);
    const input = {
      principal: fixture.principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.matchId
    };

    await transactions.runInTransaction(async (transaction) => {
      const authorized = await repository.authorizeMatch(transaction, input);
      expect(authorized?.assignmentIds).toEqual(
        expect.arrayContaining([fixture.matchGrant, fixture.tournamentGrant])
      );

      const revoker = await database.connect();
      try {
        await revoker.query("BEGIN");
        await revoker.query("SET LOCAL lock_timeout = '100ms'");
        // The scorer has authorized its account and grants. Existing engine
        // commands must still be able to lock the match before a scorer does.
        await expect(revoker.query(
          "SELECT id FROM engine_matches WHERE id = $1 FOR UPDATE NOWAIT",
          [fixture.matchId]
        )).resolves.toMatchObject({ rowCount: 1 });
        await expect(revoker.query(`
          UPDATE scorekeeper_assignments SET revoked_at = clock_timestamp(),
            revoked_by_admin_id = $2, revocation_reason = 'test'
          WHERE id = $1
        `, [fixture.matchGrant, fixture.administratorId])).rejects.toMatchObject({ code: "55P03" });
      } finally {
        await revoker.query("ROLLBACK");
        revoker.release();
      }
    });

    const revoke = (assignmentId: string) => repository.revokeAssignment({
      assignmentId,
      administratorId: fixture.administratorId,
      reason: "Qualification fixture",
      audit: { actorKind: "administrator", eventType: "assignment_revoke", outcome: "accepted", details: {} }
    });
    const authorize = () => transactions.runInTransaction(
      (transaction) => repository.authorizeMatch(transaction, input)
    );

    await revoke(fixture.matchGrant);
    expect((await authorize())?.assignmentIds).toEqual([fixture.tournamentGrant]);
    await revoke(fixture.tournamentGrant);
    expect(await authorize()).toBeNull();

    // Recovery can replace credentials between verification and issuance.
    await database.query(
      "UPDATE scorekeeper_accounts SET credential_version = 2 WHERE id = $1",
      [fixture.principal.scorekeeperId]
    );
    await expect(repository.createSession({
      scorekeeperId: fixture.principal.scorekeeperId,
      expectedCredentialVersion: 1,
      tokenHash: "b".repeat(64),
      sessionLifetimeSeconds: 120,
      idleLifetimeSeconds: 60,
      audit: {
        actorKind: "scorekeeper", eventType: "scorekeeper_login", outcome: "accepted", details: {}
      }
    })).rejects.toBeInstanceOf(ScorekeeperAccountUnavailablePersistenceError);
  });

  it("keeps a resumed lease stable and fences the former scorer after takeover", async () => {
    const fixture = await seedAuthorization(database, "lease");
    const writers = new PostgresMatchWriterRepository(database);
    const transactions = new PostgresTransactionManager(database);
    const contender = await seedScorer(database, fixture.administratorId, "contender");
    await database.query(`
      INSERT INTO scorekeeper_assignments
        (id, scorekeeper_id, scope_kind, tournament_id, granted_by_admin_id)
      VALUES ($1, $2, 'tournament', $3, $4)
    `, [randomUUID(), contender.scorekeeperId, fixture.tournamentId, fixture.administratorId]);

    const locked = <T>(operation: (transaction: TransactionContext) => Promise<T>) =>
      transactions.runInTransaction(async (transaction) => {
        await lockEngineMatch(engineExecutor(database, transaction), fixture.matchId);
        return operation(transaction);
      });
    const scope = { tournamentId: fixture.tournamentId, matchId: fixture.matchId };
    const claim = (holderId: string) => locked((transaction) =>
      writers.claimLiveInTransaction({ ...scope, holderId, leaseSeconds: 90 }, transaction)
    );

    const first = await claim(fixture.principal.sessionId);
    if (!first.acquired) throw new Error("Fixture did not acquire scoring ownership.");
    expect(await claim(fixture.principal.sessionId)).toEqual(first);
    expect(await claim(contender.sessionId)).toMatchObject({
      acquired: false, activeMode: "in_app_live"
    });

    await database.query("UPDATE scorekeeper_accounts SET status = 'disabled' WHERE id = $1", [
      fixture.principal.scorekeeperId
    ]);
    const next = await claim(contender.sessionId);
    if (!next.acquired) throw new Error("Disabled scorer's lease did not become reclaimable.");
    expect(BigInt(next.lease.fencingToken)).toBe(BigInt(first.lease.fencingToken) + 1n);
    expect(next.previous?.holderId).toBe(fixture.principal.sessionId);

    const oldFence = { ...scope, holderId: fixture.principal.sessionId, fencingToken: first.lease.fencingToken };
    await expect(locked((transaction) => writers.assertLiveFenceInTransaction(oldFence, transaction)))
      .rejects.toBeInstanceOf(EngineWriterLeaseConflictError);
    expect(await locked((transaction) => writers.releaseLiveInTransaction(oldFence, transaction))).toBe(false);

    const fence = { ...scope, holderId: contender.sessionId, fencingToken: next.lease.fencingToken };
    const renewed = await locked((transaction) => writers.renewLiveInTransaction(
      { ...fence, leaseSeconds: 120 }, transaction
    ));
    expect(renewed.fencingToken).toBe(next.lease.fencingToken);
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(next.lease.expiresAt));
    expect(await locked((transaction) => writers.releaseLiveInTransaction(fence, transaction))).toBe(true);
    expect(await locked((transaction) => writers.releaseLiveInTransaction(fence, transaction))).toBe(false);
  });

  it("redeems an invitation once and recovery revokes the original credentials", async () => {
    const fixture = await seedAuthorization(database, "invite");
    const repository = new ScorekeeperSecurityRepository(database);
    const config = loadScorekeeperSecurityConfig({});
    const tokens = new ScorekeeperSecurityTokens(config);
    const service = new ScorekeeperSecurityService(
      repository,
      new AdministratorPasswordHasher(loadAdministratorAuthConfig({})),
      tokens,
      new ScorekeeperSecurityAuditService(repository, tokens),
      config
    );
    const administrator = {
      administratorId: fixture.administratorId,
      loginName: "fixture-admin-invite",
      displayName: "Fixture Administrator",
      sessionId: randomUUID(),
      authenticatedAt: new Date().toISOString(),
      expiresAt: "2099-01-01T00:00:00.000Z"
    };
    const identity = { loginName: "invited-fixture", displayName: "Invited Scorer" };
    const firstPassword = randomBytes(16).toString("hex");
    const nextPassword = randomBytes(16).toString("hex");
    const invite = await service.createInvitation(identity, administrator, {});
    const issued = await service.activate({ token: invite.rawToken, password: firstPassword }, {});
    const stored = await database.query<{ token_hash: string }>(
      "SELECT token_hash FROM scorekeeper_sessions WHERE id = $1",
      [issued.principal.sessionId]
    );
    expect(stored.rows[0]?.token_hash === tokens.hash("session", issued.rawSessionToken)).toBe(true);
    await expect(service.activate({ token: invite.rawToken, password: firstPassword }, {}))
      .rejects.toMatchObject({ statusCode: 400 });

    const recovery = await service.createRecoveryToken(issued.principal.scorekeeperId, administrator, {});
    const recovered = await service.activate({ token: recovery.rawToken, password: nextPassword }, {});
    expect(recovered.principal.scorekeeperId).toBe(issued.principal.scorekeeperId);
    await expect(service.authenticateSession(issued.rawSessionToken)).rejects.toMatchObject({ statusCode: 401 });
    await expect(service.login({ loginName: identity.loginName, password: firstPassword }, {}))
      .rejects.toMatchObject({ statusCode: 401 });
    const signedIn = await service.login({ loginName: identity.loginName, password: nextPassword }, {});
    expect(signedIn.principal.scorekeeperId).toBe(issued.principal.scorekeeperId);
  });
});

function disposableUrl(value: string): URL {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.search.length !== 0 ||
      !/(^|[_-])(test|testing|qualification|rehearsal)([_-]|$)/u.test(url.pathname.slice(1))) {
    throw new Error("Scorekeeper authorization requires a disposable loopback database.");
  }
  return url;
}

async function seedAuthorization(database: PostgresDatabase, suffix: string) {
  const administratorId = randomUUID();
  const tournamentId = randomUUID();
  const matchId = randomUUID();
  const podId = randomUUID();
  const matchGrant = randomUUID();
  const tournamentGrant = randomUUID();
  const publicTournamentId = `scorer-fixture-${suffix}`;
  const publicMatchId = `${publicTournamentId}-match`;

  await database.query(`
    INSERT INTO tournaments (id, game_type, year, name)
      VALUES ($1, 'ruski', 2035, 'Fixture tournament')
  `, [publicTournamentId]);
  await database.query("INSERT INTO match_identities (match_id, tournament_id) VALUES ($1, $2)", [
    publicMatchId, publicTournamentId
  ]);
  await database.query(`
    INSERT INTO engine_tournaments (id, public_key, game_type, year, name, lifecycle, visibility)
      VALUES ($1, $2, 'ruski', 2035, 'Fixture tournament', 'draft_setup', 'private')
  `, [tournamentId, publicTournamentId]);
  await database.query(`
    INSERT INTO engine_pods (id, tournament_id, public_key, name, normalized_name, sequence)
      VALUES ($1, $2, 'fixture-pod', 'Fixture Pod', 'fixture pod', 1)
  `, [podId, tournamentId]);
  await database.query(`
    INSERT INTO engine_matches (id, tournament_id, public_key, stage, pod_id, sequence, status)
      VALUES ($1, $2, $3, 'pod_play', $4, 1, 'scheduled')
  `, [matchId, tournamentId, publicMatchId, podId]);
  await database.query(`
    INSERT INTO admin_accounts (id, login_name, normalized_login_name, display_name)
      VALUES ($1, $2, $2, 'Fixture Administrator')
  `, [administratorId, `fixture-admin-${suffix}`]);
  const principal = await seedScorer(database, administratorId, suffix);
  await database.query(`
    INSERT INTO scorekeeper_assignments (id, scorekeeper_id, scope_kind, tournament_id, match_id, granted_by_admin_id)
      VALUES ($1, $2, 'match', $3, $4, $5), ($6, $2, 'tournament', $3, NULL, $5)
  `, [matchGrant, principal.scorekeeperId, tournamentId, matchId, administratorId, tournamentGrant]);

  return { principal, administratorId, tournamentId, matchId, matchGrant, tournamentGrant };
}

async function seedScorer(
  database: PostgresDatabase,
  administratorId: string,
  suffix: string
): Promise<ScorekeeperPrincipal> {
  const principal: ScorekeeperPrincipal = {
    scorekeeperId: randomUUID(),
    sessionId: randomUUID(),
    loginName: `fixture-scorer-${suffix}`,
    displayName: "Fixture Scorer",
    authenticatedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z"
  };
  await database.query(`
    INSERT INTO scorekeeper_accounts (id, login_name, normalized_login_name, display_name, created_by_admin_id)
      VALUES ($1, $2, $2, $3, $4)
  `, [principal.scorekeeperId, principal.loginName, principal.displayName, administratorId]);
  await database.query(`
    INSERT INTO scorekeeper_account_credentials (scorekeeper_id, hash_algorithm, hash_version, password_hash)
      VALUES ($1, 'scrypt', 1, 'synthetic-hash')
  `, [principal.scorekeeperId]);
  await database.query(`
    INSERT INTO scorekeeper_sessions (id, scorekeeper_id, token_hash, credential_version, idle_expires_at, expires_at)
      VALUES ($1, $2, $3, 1, now() + interval '1 hour', now() + interval '2 hours')
  `, [principal.sessionId, principal.scorekeeperId, randomBytes(32).toString("hex")]);
  return principal;
}
