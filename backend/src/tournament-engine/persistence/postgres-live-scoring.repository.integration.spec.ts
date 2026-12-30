import { createHash, randomUUID } from "node:crypto";

import { PoolClient } from "pg";

import { loadDatabaseConfig } from "../../config/database.config";
import {
  MigrationRunner,
  PostgresDatabase
} from "../../database";
import { getPostgresTransactionClient } from "../../database/postgres-transaction-context";
import { LiveScoringCommand } from "../../live-scoring/live-scoring-wire";
import { ScorekeeperPrincipal } from "../../live-scoring/security";
import { TransactionContext } from "../../repositories/transaction";
import { parseStableUuid } from "../domain";
import { canonicalSha256 } from "../workbook/canonical-json";
import { EngineWriterLeaseConflictError } from "./errors";
import {
  LiveScoringMaterializationInput,
  LiveScoringMaterializationPort,
  LiveScoringMaterializationResult
} from "./live-scoring-contracts";
import { PostgresLiveScoringRepository } from "./postgres-live-scoring.repository";
import {
  readEffectiveLiveScoringEvents,
  replayPersistedLiveScoringState
} from "./postgres-live-scoring.store";
import { PostgresMatchWriterRepository } from "./postgres-match-writer.repository";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const postgresDescribe = testDatabaseUrl === undefined ? describe.skip : describe;

postgresDescribe("live-scoring PostgreSQL persistence", () => {
  jest.setTimeout(180_000);

  let adminDatabase: PostgresDatabase;
  let database: PostgresDatabase;
  let schema: string;

  beforeAll(async () => {
    if (testDatabaseUrl === undefined) {
      throw new Error("A disposable TEST_DATABASE_URL is required.");
    }
    guardDisposableDatabase(testDatabaseUrl);
    adminDatabase = new PostgresDatabase(loadDatabaseConfig({
      DATABASE_URL: testDatabaseUrl
    }));
    schema = `live_repository_${randomUUID().replaceAll("-", "")}`;
    await adminDatabase.query(`CREATE SCHEMA ${ident(schema)}`);

    const scopedUrl = new URL(testDatabaseUrl);
    scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
    const config = loadDatabaseConfig({
      DATABASE_URL: scopedUrl.toString(),
      DATABASE_MIGRATIONS_DIR: `${process.cwd()}/migrations`
    });
    database = new PostgresDatabase(config);
    await new MigrationRunner(database, config).migrate();
    expect((await database.query<{ schema: string }>(
      "SELECT current_schema() AS schema"
    )).rows[0]?.schema).toBe(schema);
  });

  afterAll(async () => {
    await database?.onApplicationShutdown();
    if (adminDatabase !== undefined && schema !== undefined) {
      await adminDatabase.query(`DROP SCHEMA ${ident(schema)} CASCADE`);
    }
    await adminDatabase?.onApplicationShutdown();
  });

  it("serializes a same-key command race into one receipt and one publication", async () => {
    const fixture = await seedFixture(database);
    const materializer = new TestProjectionMaterializer();
    const repository = new PostgresLiveScoringRepository(database, materializer);
    const claimed = await repository.claim({
      principal: fixture.principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.matchId,
      leaseSeconds: 120
    });
    if (!claimed.acquired) throw new Error("The live scoring fixture was not claimed.");
    const command: LiveScoringCommand = {
      commandId: randomUUID(),
      expectedVersion: 0,
      fencingToken: claimed.lease.fencingToken,
      action: { kind: "start" }
    };

    const outcomes = await Promise.all([
      repository.submitCommandWithOutcome({
        principal: fixture.principal,
        sessionId: claimed.session.sessionId,
        command
      }),
      repository.submitCommandWithOutcome({
        principal: fixture.principal,
        sessionId: claimed.session.sessionId,
        command
      })
    ]);

    expect(outcomes.map((outcome) => outcome.replayed).sort()).toEqual([
      false,
      true
    ]);
    expect(outcomes[0]?.receipt).toEqual(outcomes[1]?.receipt);
    expect(outcomes[0]?.receipt).toMatchObject({
      commandId: command.commandId,
      acceptedVersion: 1,
      projectionVersion: 2,
      stateAfterCommand: {
        status: "in_progress",
        scoreAvailability: "partial"
      }
    });
    expect(materializer.commandIds).toEqual([command.commandId]);
    expect((await database.query<{ commands: string; projections: string }>(`
      SELECT
        (SELECT count(*)::text FROM engine_live_scoring_commands
         WHERE session_id = $1::uuid) AS commands,
        (SELECT count(*)::text FROM engine_projection_versions
         WHERE tournament_id = $2::uuid) AS projections
    `, [claimed.session.sessionId, fixture.tournamentId])).rows).toEqual([{
      commands: "1",
      projections: "2"
    }]);
  });

  it("rolls back canonical state, publication, and receipt when materialization fails", async () => {
    const fixture = await seedFixture(database);
    const materializer = new TestProjectionMaterializer();
    materializer.failAfterWrite = true;
    const repository = new PostgresLiveScoringRepository(database, materializer);
    const claimed = await repository.claim({
      principal: fixture.principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.matchId,
      leaseSeconds: 120
    });
    if (!claimed.acquired) throw new Error("The live scoring fixture was not claimed.");

    await expect(repository.submitCommand({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      command: {
        commandId: randomUUID(),
        expectedVersion: 0,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "start" }
      }
    })).rejects.toThrow("injected transactional materializer failure");

    expect((await database.query<{
      current_version: string;
      match_status: string;
      projection_version: string;
      command_count: string;
      projection_count: string;
    }>(`
      SELECT session.current_version::text,
             match.status AS match_status,
             active.projection_version::text,
             (SELECT count(*)::text FROM engine_live_scoring_commands command
              WHERE command.session_id = session.id) AS command_count,
             (SELECT count(*)::text FROM engine_projection_versions projection
              WHERE projection.tournament_id = session.tournament_id)
               AS projection_count
      FROM engine_live_scoring_sessions session
      JOIN engine_matches match ON match.id = session.match_id
      JOIN engine_active_projection_versions active
        ON active.tournament_id = session.tournament_id
      WHERE session.id = $1::uuid
    `, [claimed.session.sessionId])).rows).toEqual([{
      current_version: "0",
      match_status: "scheduled",
      projection_version: "1",
      command_count: "0",
      projection_count: "1"
    }]);
  });

  it("pins effective occurrences across Undo and deterministically replays the checkpoint", async () => {
    const fixture = await seedFixture(database);
    const materializer = new TestProjectionMaterializer();
    const repository = new PostgresLiveScoringRepository(database, materializer);
    const claimed = await repository.claim({
      principal: fixture.principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.matchId,
      leaseSeconds: 120
    });
    if (!claimed.acquired) throw new Error("The live scoring fixture was not claimed.");
    const commands: LiveScoringCommand[] = [
      {
        commandId: randomUUID(),
        expectedVersion: 0,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "start" }
      },
      {
        commandId: randomUUID(),
        expectedVersion: 1,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "begin_normal", teamId: fixture.teamIds[0] }
      },
      {
        commandId: randomUUID(),
        expectedVersion: 2,
        fencingToken: claimed.lease.fencingToken,
        action: {
          kind: "shot",
          outcome: "make",
          playerId: fixture.playerIds[0]
        }
      },
      {
        commandId: randomUUID(),
        expectedVersion: 3,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "undo", targetSequence: 3 }
      }
    ];
    for (const command of commands) {
      await repository.submitCommand({
        principal: fixture.principal,
        sessionId: claimed.session.sessionId,
        command
      });
    }
    const shotOccurrence = (await database.query<{ occurrence_id: string }>(`
      SELECT occurrence_id
      FROM engine_live_scoring_commands
      WHERE session_id = $1::uuid AND sequence = 3
    `, [claimed.session.sessionId])).rows[0]?.occurrence_id;
    expect(shotOccurrence).toEqual(expect.any(String));
    expect((await readEffectiveLiveScoringEvents(
      database,
      claimed.session.sessionId,
      3
    )).map((event) => event.id)).toContain(shotOccurrence);
    expect((await readEffectiveLiveScoringEvents(
      database,
      claimed.session.sessionId,
      4
    )).map((event) => event.id)).not.toContain(shotOccurrence);
    const current = await repository.readSession({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId
    });
    expect(await replayPersistedLiveScoringState(
      database,
      claimed.session.sessionId
    )).toEqual(current.session.state);
  });

  it("keeps a released Start scorecard closed to stale fences and Excel writers", async () => {
    const fixture = await seedFixture(database);
    const materializer = new TestProjectionMaterializer();
    const repository = new PostgresLiveScoringRepository(database, materializer);
    const writers = new PostgresMatchWriterRepository(database);
    const claimed = await repository.claim({
      principal: fixture.principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.matchId,
      leaseSeconds: 120
    });
    if (!claimed.acquired) throw new Error("The live scoring fixture was not claimed.");
    await repository.submitCommand({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      command: {
        commandId: randomUUID(),
        expectedVersion: 0,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "start" }
      }
    });
    expect(await repository.release({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      fencingToken: claimed.lease.fencingToken
    })).toBe(true);

    await expect(repository.submitCommand({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      command: {
        commandId: randomUUID(),
        expectedVersion: 1,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "begin_normal", teamId: fixture.teamIds[0] }
      }
    })).rejects.toMatchObject({ code: "SCORING_WRITER_CONFLICT" });
    const acquiredAt = new Date().toISOString();
    await expect(writers.acquire({
      tournamentId: parseStableUuid(fixture.tournamentId, "tournament"),
      matchId: parseStableUuid(fixture.matchId, "match"),
      mode: "excel_import",
      holderId: "sanitized-workbook-fixture",
      acquiredAt,
      expiresAt: new Date(Date.parse(acquiredAt) + 60_000).toISOString()
    })).rejects.toBeInstanceOf(EngineWriterLeaseConflictError);
    const reclaimed = await repository.claim({
      principal: fixture.principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.matchId,
      leaseSeconds: 120
    });
    if (!reclaimed.acquired) throw new Error("The released scorecard was not reclaimed.");
    expect(reclaimed).toMatchObject({
      created: false,
      session: { sessionId: claimed.session.sessionId, version: 1 }
    });
    expect(BigInt(reclaimed.lease.fencingToken))
      .toBeGreaterThan(BigInt(claimed.lease.fencingToken));
    await repository.submitCommand({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      command: {
        commandId: randomUUID(),
        expectedVersion: 1,
        fencingToken: reclaimed.lease.fencingToken,
        action: { kind: "begin_normal", teamId: fixture.teamIds[0] }
      }
    });
  });

  it("replays the final receipt after atomically releasing the writer fence", async () => {
    const fixture = await seedFixture(database);
    const materializer = new TestProjectionMaterializer();
    const repository = new PostgresLiveScoringRepository(database, materializer);
    const claimed = await repository.claim({
      principal: fixture.principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.matchId,
      leaseSeconds: 120
    });
    if (!claimed.acquired) throw new Error("The live scoring fixture was not claimed.");

    const commands: LiveScoringCommand[] = [
      {
        commandId: randomUUID(),
        expectedVersion: 0,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "start" }
      },
      {
        commandId: randomUUID(),
        expectedVersion: 1,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "begin_normal", teamId: fixture.teamIds[0] }
      },
      {
        commandId: randomUUID(),
        expectedVersion: 2,
        fencingToken: claimed.lease.fencingToken,
        action: {
          kind: "shot",
          outcome: "make",
          playerId: fixture.playerIds[0]
        }
      },
      {
        commandId: randomUUID(),
        expectedVersion: 3,
        fencingToken: claimed.lease.fencingToken,
        action: { kind: "finalize" }
      }
    ];
    for (const command of commands.slice(0, -1)) {
      await repository.submitCommand({
        principal: fixture.principal,
        sessionId: claimed.session.sessionId,
        command
      });
    }
    const finalCommand = commands[3];
    if (finalCommand === undefined) throw new Error("Final command fixture is missing.");
    const first = await repository.submitCommandWithOutcome({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      command: finalCommand
    });
    const replay = await repository.submitCommandWithOutcome({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      command: finalCommand
    });

    expect(first.replayed).toBe(false);
    expect(replay).toEqual({ receipt: first.receipt, replayed: true });
    expect(await repository.readReceipt({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      commandId: finalCommand.commandId
    })).toEqual(first.receipt);
    expect(await replayPersistedLiveScoringState(
      database,
      claimed.session.sessionId
    )).toEqual(first.receipt.stateAfterCommand);
    expect(await repository.readSession({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId
    })).toMatchObject({
      session: { status: "finalized", version: 4 },
      lease: { kind: "read_only", reason: "final" }
    });
    expect((await database.query<{
      status: string;
      active_revision_id: string | null;
      released_at: Date | string | null;
    }>(`
      SELECT match.status, match.active_revision_id, lease.released_at
      FROM engine_matches match
      JOIN engine_match_writer_leases lease ON lease.match_id = match.id
      WHERE match.id = $1::uuid
    `, [fixture.matchId])).rows[0]).toMatchObject({
      status: "final",
      active_revision_id: expect.any(String),
      released_at: expect.anything()
    });
    expect(await repository.release({
      principal: fixture.principal,
      sessionId: claimed.session.sessionId,
      fencingToken: claimed.lease.fencingToken
    })).toBe(false);
  });
});

interface Fixture {
  tournamentId: string;
  matchId: string;
  teamIds: readonly [string, string];
  playerIds: readonly [string, string];
  principal: ScorekeeperPrincipal;
}

class TestProjectionMaterializer implements LiveScoringMaterializationPort {
  readonly commandIds: string[] = [];
  failAfterWrite = false;

  async materializeInTransaction(
    input: LiveScoringMaterializationInput,
    transaction: TransactionContext
  ): Promise<LiveScoringMaterializationResult> {
    const client = getPostgresTransactionClient(transaction);
    this.commandIds.push(input.command.commandId);
    const active = await client.query<{ projection_version: string }>(`
      SELECT projection_version::text
      FROM engine_active_projection_versions
      WHERE tournament_id = $1::uuid
      FOR UPDATE
    `, [input.tournamentId]);
    const previousVersion = Number(active.rows[0]?.projection_version);
    if (!Number.isSafeInteger(previousVersion) || previousVersion < 1) {
      throw new Error("The materializer fixture requires an active baseline.");
    }
    const projectionVersion = previousVersion + 1;
    let finalizedRevisionId: string | undefined;
    if (input.transition.state.status === "final") {
      finalizedRevisionId = await insertFinalRevision(client, input);
    }
    await client.query(`
      UPDATE engine_matches
      SET status = $3,
          score_availability = $4,
          started_at = CASE WHEN $3 = 'in_progress'
            THEN COALESCE(started_at, $5::timestamptz) ELSE started_at END,
          ended_at = CASE WHEN $3 = 'final' THEN $5::timestamptz ELSE NULL END,
          participants_frozen_at = CASE WHEN $6::boolean
            THEN COALESCE(participants_frozen_at, $5::timestamptz)
            ELSE participants_frozen_at END,
          active_revision_id = $7::uuid,
          row_version = row_version + 1,
          updated_at = $5::timestamptz
      WHERE tournament_id = $1::uuid AND id = $2::uuid
    `, [
      input.tournamentId,
      input.matchId,
      input.transition.state.status,
      input.transition.state.scoreAvailability,
      input.occurredAt,
      input.command.action.kind === "start",
      finalizedRevisionId ?? null
    ]);
    const sourceDigest = canonicalSha256({
      fixture: "released-projection-v1",
      tournamentId: input.tournamentId,
      matchId: input.matchId,
      commandId: input.command.commandId,
      projectionVersion
    });
    await client.query(`
      INSERT INTO engine_projection_versions (
        tournament_id, version, status, payload_schema_version,
        source_digest, created_at, ready_at, metadata
      ) VALUES (
        $1::uuid, $2::bigint, 'ready', 1, $3, $4::timestamptz,
        $4::timestamptz, '{"testMaterializer":true}'::jsonb
      )
    `, [input.tournamentId, projectionVersion, sourceDigest, input.occurredAt]);
    await client.query(`
      UPDATE engine_projection_versions
      SET status = 'superseded'
      WHERE tournament_id = $1::uuid AND version = $2::bigint
    `, [input.tournamentId, previousVersion]);
    await client.query(`
      UPDATE engine_projection_versions
      SET status = 'active', activated_at = $3::timestamptz
      WHERE tournament_id = $1::uuid AND version = $2::bigint
    `, [input.tournamentId, projectionVersion, input.occurredAt]);
    await client.query(`
      UPDATE engine_active_projection_versions
      SET projection_version = $2::bigint, activated_at = $3::timestamptz
      WHERE tournament_id = $1::uuid
    `, [input.tournamentId, projectionVersion, input.occurredAt]);
    if (this.failAfterWrite) {
      throw new Error("injected transactional materializer failure");
    }
    return {
      projectionVersion,
      ...(finalizedRevisionId === undefined ? {} : {
        finalizedRevisionId: parseStableUuid(
          finalizedRevisionId,
          "match_revision"
        )
      })
    };
  }
}

async function insertFinalRevision(
  client: PoolClient,
  input: LiveScoringMaterializationInput
): Promise<string> {
  const revisionId = randomUUID();
  const roster = input.transition.state.roster;
  if (roster === null || input.transition.state.result.winnerTeamId === null) {
    throw new Error("The final materializer fixture requires a winner and roster.");
  }
  await client.query(`
    INSERT INTO engine_match_revisions (
      id, tournament_id, match_id, public_key, revision_number,
      status, score_availability, reason, source_adapter, actor_id,
      created_at, metadata
    )
    SELECT $1::uuid, $2::uuid, $3::uuid, $4,
           COALESCE(max(revision_number), 0) + 1,
           'final', 'complete', 'in_app_scoring', 'in_app_live', $5,
           $6::timestamptz, '{"testMaterializer":true}'::jsonb
    FROM engine_match_revisions
    WHERE tournament_id = $2::uuid AND match_id = $3::uuid
  `, [
    revisionId,
    input.tournamentId,
    input.matchId,
    `live-final-${input.sessionId}-${input.transition.state.version}`,
    input.principal.scorekeeperId,
    input.occurredAt
  ]);
  for (const team of roster.teams) {
    const score = input.transition.state.result.scores.find(
      (item) => item.teamId === team.teamId
    )?.score;
    if (score === undefined) throw new Error("The final score fixture is incomplete.");
    await client.query(`
      INSERT INTO engine_match_revision_teams (
        tournament_id, revision_id, side_number, team_id, score,
        result, display_name_at_revision, metadata
      ) VALUES (
        $1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7,
        '{"testMaterializer":true}'::jsonb
      )
    `, [
      input.tournamentId,
      revisionId,
      team.side,
      team.teamId,
      score,
      team.teamId === input.transition.state.result.winnerTeamId ? "win" : "loss",
      team.displayName
    ]);
    for (const player of team.players) {
      await client.query(`
        INSERT INTO engine_match_revision_players (
          tournament_id, revision_id, side_number, team_id, player_id,
          roster_membership_id, roster_slot, display_name_at_revision, metadata
        ) VALUES (
          $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, $6::uuid, $7, $8,
          '{"testMaterializer":true}'::jsonb
        )
      `, [
        input.tournamentId,
        revisionId,
        team.side,
        team.teamId,
        player.playerId,
        player.rosterMembershipId,
        player.rosterSlot,
        player.displayName
      ]);
    }
  }
  const effectiveEvents = await readEffectiveLiveScoringEvents(
    client,
    input.sessionId,
    input.previousState.version
  );
  for (const event of effectiveEvents) {
    await client.query(`
      INSERT INTO engine_match_events (
        id, tournament_id, revision_id, sequence, event_type,
        team_id, player_id, occurred_at, source_reference, created_at, metadata
      ) VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7::uuid,
        $8::timestamptz, $9, $10::timestamptz, $11::jsonb
      )
    `, [
      event.id,
      input.tournamentId,
      revisionId,
      event.sequence,
      event.type,
      event.teamId ?? null,
      event.playerId ?? null,
      event.occurredAt ?? null,
      event.sourceReference ?? null,
      input.occurredAt,
      JSON.stringify(event.metadata ?? {})
    ]);
    if (event.shotAttempt !== undefined) {
      const attempt = event.shotAttempt;
      await client.query(`
        INSERT INTO engine_shot_attempts (
          event_id, outcome, cup_delta, phase, turn_number,
          team_turn_order, shot_in_team_turn
        ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)
      `, [
        event.id,
        attempt.outcome,
        attempt.cupDelta,
        attempt.phase ?? null,
        attempt.turnNumber ?? null,
        attempt.teamTurnOrder ?? null,
        attempt.shotInTeamTurn ?? null
      ]);
      if (attempt.classification !== undefined) {
        await client.query(`
          INSERT INTO engine_shot_classifications (event_id, classification)
          VALUES ($1::uuid, $2)
        `, [event.id, attempt.classification]);
      }
    }
  }
  return revisionId;
}

async function seedFixture(database: PostgresDatabase): Promise<Fixture> {
  const tournamentId = randomUUID();
  const matchId = randomUUID();
  const podId = randomUUID();
  const teamIds = [randomUUID(), randomUUID()] as const;
  const playerIds = [randomUUID(), randomUUID()] as const;
  const membershipIds = [randomUUID(), randomUUID()] as const;
  const administratorId = randomUUID();
  const scorekeeperId = randomUUID();
  const authSessionId = randomUUID();
  const assignmentId = randomUUID();
  const suffix = tournamentId.replaceAll("-", "").slice(0, 12);
  const tournamentPublicKey = `live-repository-${suffix}`;
  const matchPublicKey = `live-match-${suffix}`;
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const client = await database.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      INSERT INTO tournaments (id, game_type, year, name, created_at)
      VALUES ($1, 'ruski', 2039, 'Live Repository Fixture', $2)
    `, [tournamentPublicKey, createdAt]);
    await client.query(`
      INSERT INTO admin_accounts (
        id, login_name, normalized_login_name, display_name, created_at, updated_at
      ) VALUES ($1::uuid, $2, $2, 'Fixture Administrator', $3, $3)
    `, [administratorId, `admin-${suffix}`, createdAt]);
    await client.query(`
      INSERT INTO engine_tournaments (
        id, public_key, game_type, year, name, lifecycle, visibility,
        setup_published_at, created_at, updated_at, metadata
      ) VALUES (
        $1::uuid, $2, 'ruski', 2039, 'Live Repository Fixture',
        'draft_setup', 'private', NULL, $3, $3, '{"fixture":true}'::jsonb
      )
    `, [tournamentId, tournamentPublicKey, createdAt]);
    await client.query(`
      INSERT INTO engine_pods (
        id, tournament_id, public_key, name, normalized_name, sequence
      ) VALUES ($1::uuid, $2::uuid, 'pod-1', 'Pod 1', 'pod 1', 1)
    `, [podId, tournamentId]);
    for (const [index, teamId] of teamIds.entries()) {
      const playerId = playerIds[index];
      const membershipId = membershipIds[index];
      if (playerId === undefined || membershipId === undefined) {
        throw new Error("The roster fixture is incomplete.");
      }
      await client.query(`
        INSERT INTO engine_teams (
          id, tournament_id, public_key, name, normalized_name, sequence
        ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
      `, [
        teamId,
        tournamentId,
        `team-${index + 1}`,
        `Team ${index + 1}`,
        `team ${index + 1}`,
        index + 1
      ]);
      await client.query(`
        INSERT INTO engine_pod_teams (
          tournament_id, pod_id, team_id, initial_seed, assigned_at
        ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)
      `, [tournamentId, podId, teamId, index + 1, createdAt]);
      await client.query(`
        INSERT INTO engine_players (
          id, tournament_id, public_key, display_name, created_at
        ) VALUES ($1::uuid, $2::uuid, $3, $4, $5)
      `, [
        playerId,
        tournamentId,
        `player-${index + 1}`,
        `Player ${index + 1}`,
        createdAt
      ]);
      await client.query(`
        INSERT INTO engine_roster_memberships (
          id, tournament_id, public_key, team_id, player_id, roster_slot,
          opened_at, opened_by
        ) VALUES (
          $1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, 1, $6, 'fixture'
        )
      `, [
        membershipId,
        tournamentId,
        `membership-${index + 1}`,
        teamId,
        playerId,
        createdAt
      ]);
    }
    await client.query(`
      INSERT INTO match_identities (match_id, tournament_id, created_at)
      VALUES ($1, $2, $3)
    `, [matchPublicKey, tournamentPublicKey, createdAt]);
    await client.query(`
      INSERT INTO engine_matches (
        id, tournament_id, public_key, stage, pod_id, sequence, status,
        score_availability, created_at, updated_at
      ) VALUES (
        $1::uuid, $2::uuid, $3, 'pod_play', $4::uuid, 1, 'scheduled',
        'not_started', $5, $5
      )
    `, [matchId, tournamentId, matchPublicKey, podId, createdAt]);
    for (const [index, teamId] of teamIds.entries()) {
      await client.query(`
        INSERT INTO engine_match_slots (
          tournament_id, match_id, slot_number, source_type, team_id, seed
        ) VALUES (
          $1::uuid, $2::uuid, $3::smallint, 'team', $4::uuid, $3::integer
        )
      `, [tournamentId, matchId, index + 1, teamId]);
    }
    await client.query(`
      UPDATE engine_tournaments
      SET lifecycle = 'setup_published', visibility = 'public',
          setup_published_at = $2, updated_at = $2
      WHERE id = $1::uuid
    `, [tournamentId, createdAt]);
    await client.query(`
      INSERT INTO engine_projection_versions (
        tournament_id, version, status, payload_schema_version,
        source_digest, created_at, ready_at, activated_at, metadata
      ) VALUES (
        $1::uuid, 1, 'active', 1, $2, $3, $3, $3,
        '{"fixtureBaseline":true}'::jsonb
      )
    `, [tournamentId, createHash("sha256").update(tournamentId).digest("hex"), createdAt]);
    await client.query(`
      INSERT INTO engine_active_projection_versions (
        tournament_id, projection_version, activated_at
      ) VALUES ($1::uuid, 1, $2)
    `, [tournamentId, createdAt]);
    await client.query(`
      INSERT INTO scorekeeper_accounts (
        id, login_name, normalized_login_name, display_name,
        created_by_admin_id, created_at, updated_at
      ) VALUES (
        $1::uuid, $2, $2, 'Fixture Scorekeeper', $3::uuid, $4, $4
      )
    `, [scorekeeperId, `scorer-${suffix}`, administratorId, createdAt]);
    await client.query(`
      INSERT INTO scorekeeper_account_credentials (
        scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at
      ) VALUES ($1::uuid, 'scrypt', 1, 'sanitized-fixture-hash', $2)
    `, [scorekeeperId, createdAt]);
    await client.query(`
      INSERT INTO scorekeeper_sessions (
        id, scorekeeper_id, token_hash, credential_version, created_at,
        last_seen_at, idle_expires_at, expires_at
      ) VALUES ($1::uuid, $2::uuid, $3, 1, $4, $4, $5, $5)
    `, [
      authSessionId,
      scorekeeperId,
      createHash("sha256").update(authSessionId).digest("hex"),
      createdAt,
      expiresAt
    ]);
    await client.query(`
      INSERT INTO scorekeeper_assignments (
        id, scorekeeper_id, scope_kind, tournament_id, match_id,
        granted_by_admin_id, granted_at
      ) VALUES (
        $1::uuid, $2::uuid, 'match', $3::uuid, $4::uuid, $5::uuid, $6
      )
    `, [
      assignmentId,
      scorekeeperId,
      tournamentId,
      matchId,
      administratorId,
      createdAt
    ]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  return {
    tournamentId,
    matchId,
    teamIds,
    playerIds,
    principal: {
      scorekeeperId,
      loginName: `scorer-${suffix}`,
      displayName: "Fixture Scorekeeper",
      sessionId: authSessionId,
      authenticatedAt: createdAt,
      expiresAt
    }
  };
}

function guardDisposableDatabase(value: string): void {
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error("PostgreSQL integration tests require PostgreSQL.");
  }
  if (url.search !== "") {
    throw new Error("PostgreSQL integration test URL must not contain query overrides.");
  }
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) {
    throw new Error("PostgreSQL integration tests require a loopback host.");
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//u, ""));
  if (!/(?:^|[_-])(?:test|qualification|rehearsal)(?:[_-]|$)/iu.test(name)) {
    throw new Error("PostgreSQL integration tests require a disposable database.");
  }
}

function ident(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(value)) {
    throw new Error("Unsafe PostgreSQL identifier.");
  }
  return `"${value}"`;
}
