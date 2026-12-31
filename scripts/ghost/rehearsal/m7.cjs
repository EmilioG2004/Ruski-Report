'use strict';

// Opt-in rehearsal only. A fresh PGlite instance lives in memory behind a
// private Unix socket. Neither a URL nor a production Postgres pool is used.
const {randomBytes, randomUUID} = require('node:crypto');
const {mkdtemp, rm} = require('node:fs/promises');
const {join, resolve} = require('node:path');
const {createRequire} = require('node:module');
const assert = require('node:assert/strict');
const {PGlite} = require('@electric-sql/pglite');
const {PGLiteSocketServer} = require('@electric-sql/pglite-socket');
const {correctFinal} = require('./m7-correction.cjs');
const backend = resolve(__dirname, '../../../backend');
const app = createRequire(join(backend, 'package.json'));
const {Pool} = app('pg');
const {MigrationRunner} = app('./dist/database');
const {completeSmallTournamentFixture, createTournamentSetupPreview} = app('./dist/tournament-engine/setup');
const {PostgresTournamentSetupRepository} = app('./dist/tournament-engine/persistence/postgres-tournament-setup.repository');
const {PostgresProjectionRepository} = app('./dist/tournament-engine/persistence/postgres-projection.repository');
const {PostgresLiveScoringRepository} = app('./dist/tournament-engine/persistence/postgres-live-scoring.repository');
const {readEffectiveLiveScoringEvents} = app('./dist/tournament-engine/persistence/postgres-live-scoring.store');
const {PostgresLiveProjectionWriter} = app('./dist/tournament-engine/public-projection/postgres-live-projection.writer');
const {PostgresLiveScoringMaterializer} = app('./dist/live-scoring/materialization/postgres-live-scoring.materializer');
const {PostgresPublicProjectionReadRepository} = app('./dist/public-api/v2/postgres-public-projection-read.repository');

const now = () => new Date().toISOString();
const audit = commandType => ({eventId: randomUUID(), commandType,
  actor: {kind: 'administrator', id: 'synthetic-operator'}, occurredAt: now()});

async function seed(database, projections) {
  const {configuration, setup} = completeSmallTournamentFixture;
  const {tournamentId} = setup;
  const preview = createTournamentSetupPreview(configuration, setup, 1);
  assert(preview.valid && preview.digest);
  const pods = setup.pods.map(({id, name, sequence}) =>
    ({id, publicKey: id, name, normalizedName: name.toLowerCase(), sequence}));
  const teams = setup.teams.map(({id, name, playerIds}, i) => ({
    id, publicKey: id, name, normalizedName: name.toLowerCase(), sequence: i + 1,
    podId: pods[Math.floor(i / 2)].id, initialSeed: i % 2 + 1,
    players: playerIds.map((playerId, index) => ({
      id: playerId, publicKey: playerId, displayName: 'Synthetic Player ' + (2 * i + index + 1),
      membershipId: randomUUID(), membershipPublicKey: randomUUID(), rosterSlot: index + 1
    }))
  }));
  const repository = new PostgresTournamentSetupRepository(database);
  await repository.createDraft({
    tournament: {id: tournamentId, publicKey: tournamentId, gameType: 'ruski',
      year: 2039, name: 'Synthetic cup', visibility: 'public'},
    configuration, pods, teams, createdAt: now(), audit: audit('tournament_draft_created')
  });
  await repository.publishSetup({tournamentId, expectedRowVersion: 1, expectedPreviewDigest: preview.digest,
    visibility: 'public', publishedAt: now(), audit: audit('tournament_setup_published')});
  await projections.buildAndActivateCanonical({tournamentId, expectedTournamentRowVersion: 2,
    createdAt: now(), activatedAt: now(), audit: audit('canonical_projection_activated')});
  const {id: matchId, participantTeamIds} = preview.matches[0];
  const teamIds = [...participantTeamIds].sort();
  const sides = teamIds.map(id => setup.teams.find(t => t.id === id));
  return {tournamentId, matchId, teamIds, teamNames: sides.map(t => t.name), playerIds: sides.map(t => [...t.playerIds])};
}

// Create an assigned, local repository principal. No bearer or password is
// ever issued. The two one-way hash columns contain unredeemable random data.
async function assign(database, {tournamentId, matchId}) {
  const adminId = randomUUID(), scorekeeperId = randomUUID(), sessionId = randomUUID();
  const authenticatedAt = new Date(Date.now() - 1000).toISOString();
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const displayName = 'Synthetic Scorer', loginName = 'synthetic-scorer';
  await database.query(`INSERT INTO admin_accounts
    (id, login_name, normalized_login_name, display_name, created_at, updated_at)
    VALUES ($1, 'synthetic-operator', 'synthetic-operator', 'Test Operator', $2, $2)`,
    [adminId, authenticatedAt]);
  await database.query(`INSERT INTO scorekeeper_accounts
    (id, login_name, normalized_login_name, display_name, created_by_admin_id, created_at, updated_at)
    VALUES ($1, $2, $2, $3, $4, $5, $5)`, [scorekeeperId, loginName, displayName, adminId, authenticatedAt]);
  await database.query(`INSERT INTO scorekeeper_account_credentials
    (scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at)
    VALUES ($1, 'scrypt', 1, $2, $3)`, [scorekeeperId, randomBytes(32).toString('hex'), authenticatedAt]);
  await database.query(`INSERT INTO scorekeeper_sessions
    (id, scorekeeper_id, token_hash, credential_version, created_at, last_seen_at, idle_expires_at, expires_at)
    VALUES ($1, $2, $3, 1, $4, $4, $5, $5)`,
    [sessionId, scorekeeperId, randomBytes(32).toString('hex'), authenticatedAt, expiresAt]);
  await database.query(`INSERT INTO scorekeeper_assignments
    (id, scorekeeper_id, scope_kind, tournament_id, match_id, granted_by_admin_id, granted_at)
    VALUES ($1, $2, 'match', $3, $4, $5, $6)`, [randomUUID(), scorekeeperId, tournamentId, matchId, adminId, authenticatedAt]);
  return {adminId, principal: {scorekeeperId, sessionId, authenticatedAt, expiresAt, loginName, displayName}};
}

async function createMatch() {
  const dir = await mkdtemp('/tmp/ruski-ghost-m7-');
  let db, socket, database, heartbeat;
  // A fixture owns this database exclusively. Keep multi-query reads on one
  // committed checkpoint, including alongside a queued Undo or correction.
  let tail = Promise.resolve();
  function serialize(operation) {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  }
  async function close() {
    clearInterval(heartbeat);
    await tail;
    try {
      await database?.end();
      await socket?.stop();
      await db?.close();
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  }
  try {
    db = await PGlite.create();
    socket = new PGLiteSocketServer({db, path: join(dir, '.s.PGSQL.5432')});
    await socket.start();
    database = new Pool({host: dir, port: 5432, user: 'postgres', database: 'postgres',
      ssl: false, max: 1, idleTimeoutMillis: 0, connectionTimeoutMillis: 10000});
    await new MigrationRunner(database, {migrationsDirectory: join(backend,'migrations')}).migrate();
    const projections = new PostgresProjectionRepository(database);
    const fixture = await seed(database, projections);
    const {tournamentId, matchId} = fixture;
    const {adminId, principal} = await assign(database, fixture);
    const writer = new PostgresLiveProjectionWriter(database, projections);
    const materializer = new PostgresLiveScoringMaterializer(database, writer);
    const repository = new PostgresLiveScoringRepository(database, materializer);
    const spectator = new PostgresPublicProjectionReadRepository(database);
    const claim = await repository.claim({tournamentId, matchId, principal, leaseSeconds: 300});
    assert(claim.acquired, 'Cannot claim the synthetic match');
    const {sessionId, projectionVersion, version: sessionVersion} = claim.session;
    const {fencingToken} = claim.lease;

    // Keep the fixture's single lease alive while a simulator launches.
    heartbeat = setInterval(() => {
      serialize(() => repository.heartbeat({principal, sessionId, fencingToken, leaseSeconds: 300}))
        .catch(() => clearInterval(heartbeat)); // M7 rejects submissions on expired leases.
    }, 120000);
    heartbeat.unref();

    async function commit(commandId, expectedVersion, action) {
      const receipt = await repository.submitCommand({
        principal, sessionId, command: {commandId, expectedVersion, fencingToken, action}
      });
      if (action.kind === 'finalize') clearInterval(heartbeat);
      return receipt;
    }

    async function read(current = () => true) {
      const {session} = await repository.readSession({principal, sessionId});
      if (!current()) return null;
      const pin = session.version;
      const commands = (await database.query(`SELECT action, occurred_at, receipt
        FROM engine_live_scoring_commands WHERE session_id = $1 AND sequence <= $2
        ORDER BY sequence`, [sessionId, pin])).rows.map(({action, occurred_at, receipt}) =>
        ({action, occurredAt: occurred_at.toISOString(), receipt}));
      if (!current()) return null;
      const effectiveEvents = await readEffectiveLiveScoringEvents(database, sessionId, pin);
      if (!current()) return null;
      const active = (await database.query(`SELECT m.active_revision_id, r.source_adapter
        FROM engine_matches m LEFT JOIN engine_match_revisions r ON r.id = m.active_revision_id
        WHERE m.id = $1`, [matchId])).rows[0];
      if (!current()) return null;
      const published = await spectator.findMatch(matchId);
      if (!current()) return null;
      assert(published && published.projection.tournamentId === tournamentId && published.match.id === matchId);
      assert(!/forecast|probabilities|ghost/i.test(JSON.stringify(published)));
      const {status, scoreAvailability, participants} = published.match;
      const scores = participants.map(({team, score}) => ({teamId: team.id, score}));
      const sourceAdapter = active.source_adapter ?? 'in_app_live';
      const live = sourceAdapter === 'in_app_live';
      if (live) assert.equal(published.projection.version, session.projectionVersion);
      const projection = {tournamentId, matchId, sessionId: live ? sessionId : null, sessionVersion: live ? pin : null,
        projectionVersion: published.projection.version, revisionId: active.active_revision_id,
        sourceAdapter, status, scoreAvailability, scores};
      return {session, projection, commands, effectiveEvents};
    }

    async function correct() {
      const result = await correctFinal(database, projections, adminId, await read());
      const published = await spectator.findMatch(matchId);
      assert.equal(published.projection.version, result.projectionVersion);
      assert.equal(published.match.winner.id, result.winnerTeamId);
      const scores = published.match.participants.map(({team, score}) => ({teamId: team.id, score}));
      return {...result, scores};
    }
    async function progression() {
      const snapshot = await spectator.findTournament(tournamentId);
      assert(!/forecast|probabilities|ghost/i.test(JSON.stringify(snapshot)));
      const {pods,seeds,bracket} = snapshot.tournament;
      return {standings:pods.map(p=>p.standings),seeds,bracket};
    }
    return {...fixture, sessionId, projectionVersion, sessionVersion, progression,
      // Worker reads are interruptible and never join the writer queue.
      // PGlite still serializes individual SQL statements.
      readForWorker: read,
      commit: (...args) => serialize(() => commit(...args)),
      read: () => serialize(() => read()), correct: () => serialize(correct), close};
  } catch (error) {
    await close();
    throw error;
  }
}
module.exports = {createMatch};
