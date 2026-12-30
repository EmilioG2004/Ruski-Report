import { createHash, randomUUID } from "node:crypto";

import { loadDatabaseConfig } from "../../config/database.config";
import { MigrationRunner, PostgresDatabase } from "../../database";
import { LiveScoringCommand } from "../live-scoring-wire";
import { ScorekeeperPrincipal } from "../security";
import {
  createBracketMatchId,
  createBracketRoundId,
  createBracketSlotId,
  createSingleEliminationBracketId,
  createStablePlayoffMatchInstanceId
} from "../../tournament-engine/bracket";
import {
  BracketMatchId,
  MatchId,
  parseStableUuid,
  TournamentId,
  TournamentTeamId
} from "../../tournament-engine/domain";
import { TournamentEngineTransactionManager } from
  "../../tournament-engine/persistence/engine-transaction.manager";
import {
  engineExecutor
} from "../../tournament-engine/persistence/postgres-engine-executor";
import {
  PostgresLiveScoringRepository
} from "../../tournament-engine/persistence/postgres-live-scoring.repository";
import {
  PostgresTournamentProgressionRepository
} from "../../tournament-engine/persistence/postgres-tournament-progression.repository";
import {
  BracketNodeInput,
  BracketRoundInput,
  BracketSlotInput,
  PlayoffMatchInput
} from "../../tournament-engine/persistence/progression-contracts";
import {
  canonicalSha256
} from "../../tournament-engine/workbook/canonical-json";
import { LiveScoringProjectionWriter } from "./contracts";
import {
  PostgresLiveScoringMaterializer
} from "./postgres-live-scoring.materializer";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const postgresDescribe = testDatabaseUrl === undefined ? describe.skip : describe;

postgresDescribe("native playoff live-scoring finalization", () => {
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
    schema = `native_playoff_${randomUUID().replaceAll("-", "")}`;
    await adminDatabase.query(`CREATE SCHEMA ${ident(schema)}`);

    const scopedUrl = new URL(testDatabaseUrl);
    scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
    const config = loadDatabaseConfig({
      DATABASE_URL: scopedUrl.toString(),
      DATABASE_MIGRATIONS_DIR: `${process.cwd()}/migrations`
    });
    database = new PostgresDatabase(config);
    await new MigrationRunner(database, config).migrate();
  });

  afterAll(async () => {
    await database?.onApplicationShutdown();
    if (adminDatabase !== undefined && schema !== undefined) {
      await adminDatabase.query(`DROP SCHEMA ${ident(schema)} CASCADE`);
    }
    await adminDatabase?.onApplicationShutdown();
  });

  it("attributes native resolution and advancement to the scorekeeper while retaining admin correction", async () => {
    const fixture = await seedPlayoffFixture(database);
    const progression = new PostgresTournamentProgressionRepository(database);
    const publication = await progression.publishBracket({
      publicationId: randomUUID(),
      tournamentId: fixture.tournamentId,
      expectedTournamentRowVersion: 1,
      seedCalculationId: fixture.seedCalculationId,
      cumulativeWorkbookId: fixture.workbookId,
      bracket: fixture.bracket,
      confirmationDigest: "a".repeat(64),
      administratorId: fixture.administratorId,
      occurredAt: fixture.createdAt
    });
    expect(publication).toMatchObject({
      lifecycle: "playoffs",
      tournamentRowVersion: 2,
      playableMatchIds: [fixture.playableMatchId]
    });

    await seedProjectionBaseline(database, fixture);
    const principal = await seedScorekeeper(database, fixture);
    const repository = new PostgresLiveScoringRepository(
      database,
      new PostgresLiveScoringMaterializer(
        database,
        new LegacyProjectionHeadWriter(database)
      )
    );
    const claimed = await repository.claim({
      principal,
      tournamentId: fixture.tournamentId,
      matchId: fixture.playableMatchId,
      leaseSeconds: 120
    });
    if (!claimed.acquired) {
      throw new Error("The native playoff fixture could not be claimed.");
    }
    let expectedVersion = 0;
    const submit = async (action: LiveScoringCommand["action"]) => {
      const outcome = await repository.submitCommandWithOutcome({
        principal,
        sessionId: claimed.session.sessionId,
        command: {
          commandId: randomUUID(),
          expectedVersion,
          fencingToken: claimed.lease.fencingToken,
          action
        }
      });
      expectedVersion = outcome.receipt.acceptedVersion;
      return outcome;
    };

    await submit({ kind: "start" });
    await submit({ kind: "begin_normal", teamId: fixture.playableTeamIds[0] });
    await submit({
      kind: "shot",
      outcome: "make",
      playerId: fixture.playablePlayerIds[0]
    });
    const finalized = await submit({ kind: "finalize" });
    expect(finalized).toMatchObject({
      replayed: false,
      receipt: {
        acceptedVersion: 4,
        stateAfterCommand: {
          status: "final",
          scoreAvailability: "complete",
          result: {
            winnerTeamId: fixture.playableTeamIds[0]
          }
        }
      }
    });

    const canonical = await readCanonicalFinal(database, fixture.playableMatchId);
    expect(canonical).toMatchObject({
      status: "final",
      score_availability: "complete",
      reason: "in_app_scoring",
      source_adapter: "in_app_live",
      actor_id: principal.scorekeeperId,
      winner_team_id: fixture.playableTeamIds[0],
      event_types: ["phase_transition", "phase_transition", "shot_attempt"]
    });

    const scorerHistory = await readResolutionHistory(
      database,
      fixture.playableBracketMatchId
    );
    expect(scorerHistory).toEqual([expect.objectContaining({
      resolution_type: "match_result",
      match_status: "final",
      resolved_by_admin_id: null,
      resolved_by_scorekeeper_id: principal.scorekeeperId,
      advanced_by_admin_id: null,
      advanced_by_scorekeeper_id: principal.scorekeeperId
    })]);

    const structuralHistory = await readResolutionHistory(
      database,
      fixture.structuralBracketMatchId
    );
    expect(structuralHistory).toEqual([expect.objectContaining({
      resolution_type: "structural_bye",
      match_status: "bye",
      resolved_by_admin_id: fixture.administratorId,
      resolved_by_scorekeeper_id: null,
      advanced_by_admin_id: fixture.administratorId,
      advanced_by_scorekeeper_id: null
    })]);

    const tournament = (await database.query<{ row_version: string }>(`
      SELECT row_version::text FROM engine_tournaments WHERE id = $1::uuid
    `, [fixture.tournamentId])).rows[0];
    if (tournament === undefined || canonical.revision_id === null) {
      throw new Error("The finalized playoff fixture is incomplete.");
    }
    const finalizedRevisionId = canonical.revision_id;
    const adminResolutionId = randomUUID();
    await new TournamentEngineTransactionManager(database).run((transaction) =>
      progression.resolveBracketMatchInTransaction({
        resolutionId: adminResolutionId,
        advancementId: randomUUID(),
        tournamentId: fixture.tournamentId,
        expectedTournamentRowVersion: Number(tournament.row_version),
        bracketMatchId: fixture.playableBracketMatchId,
        matchId: fixture.playableMatchId,
        revisionId: parseStableUuid(
          finalizedRevisionId,
          "match_revision"
        ),
        winnerTeamId: fixture.playableTeamIds[0],
        resolutionType: "match_result",
        matchStatus: "final",
        confirmationDigest: "b".repeat(64),
        administratorId: fixture.administratorId,
        occurredAt: new Date().toISOString()
      }, transaction)
    );

    const correctedHistory = await readResolutionHistory(
      database,
      fixture.playableBracketMatchId
    );
    expect(correctedHistory).toEqual(expect.arrayContaining([
      expect.objectContaining({
        resolved_by_admin_id: null,
        resolved_by_scorekeeper_id: principal.scorekeeperId,
        advanced_by_admin_id: null,
        advanced_by_scorekeeper_id: principal.scorekeeperId
      }),
      expect.objectContaining({
        resolution_id: adminResolutionId,
        resolved_by_admin_id: fixture.administratorId,
        resolved_by_scorekeeper_id: null,
        advanced_by_admin_id: fixture.administratorId,
        advanced_by_scorekeeper_id: null
      })
    ]));
    expect(correctedHistory).toHaveLength(2);
  });
});

interface PlayoffFixture {
  readonly administratorId: string;
  readonly tournamentId: TournamentId;
  readonly teamIds: readonly [
    TournamentTeamId,
    TournamentTeamId,
    TournamentTeamId
  ];
  readonly playerIds: readonly [string, string, string];
  readonly playableTeamIds: readonly [TournamentTeamId, TournamentTeamId];
  readonly playablePlayerIds: readonly [string, string];
  readonly seedCalculationId: string;
  readonly workbookId: string;
  readonly structuralBracketMatchId: BracketMatchId;
  readonly playableBracketMatchId: BracketMatchId;
  readonly playableMatchId: MatchId;
  readonly bracket: {
    readonly id: ReturnType<typeof createSingleEliminationBracketId>;
    readonly publicKey: string;
    readonly name: string;
    readonly bracketSize: number;
    readonly rounds: readonly BracketRoundInput[];
  };
  readonly createdAt: string;
}

async function seedPlayoffFixture(
  database: PostgresDatabase
): Promise<PlayoffFixture> {
  const suffix = randomUUID().slice(0, 8);
  const publicTournamentId = `native-playoff-${suffix}`;
  const tournamentId = parseStableUuid(randomUUID(), "tournament");
  const administratorId = randomUUID();
  const podId = randomUUID();
  const teamIds = Array.from({ length: 3 }, () =>
    parseStableUuid(randomUUID(), "tournament_team")
  ) as [TournamentTeamId, TournamentTeamId, TournamentTeamId];
  const playerIds = Array.from({ length: 3 }, () => randomUUID()) as [
    string,
    string,
    string
  ];
  const createdAt = new Date().toISOString();

  await database.query(`
    INSERT INTO tournaments (id, game_type, year, name)
    VALUES ($1, 'ruski', 2037, 'Native Playoff Fixture')
  `, [publicTournamentId]);
  await database.query(`
    INSERT INTO admin_accounts (
      id, login_name, normalized_login_name, display_name
    ) VALUES ($1::uuid, $2, $2, 'Native Playoff Administrator')
  `, [administratorId, `native-admin-${suffix}`]);
  await database.query(`
    INSERT INTO engine_tournaments (
      id, public_key, game_type, year, name, lifecycle, visibility,
      row_version, setup_published_at, created_at, updated_at
    ) VALUES (
      $1::uuid, $2, 'ruski', 2037, 'Native Playoff Fixture',
      'draft_setup', 'private', 1, NULL, $3, $3
    )
  `, [tournamentId, publicTournamentId, createdAt]);
  await database.query(`
    INSERT INTO engine_tournament_configurations (
      tournament_id, format_version, format_type, team_count, pod_count,
      pod_sizes, players_per_team, games_per_pair, qualifiers_per_pod,
      bracket_size, allow_byes, standings_rules, locked_at
    ) VALUES (
      $1::uuid, 1, 'pod_and_single_elimination', 3, 1,
      ARRAY[3]::smallint[], 1, 1, 3, 4, true,
      ARRAY['record','cupDifferential','teamShootingPercentage',
            'administratorResolution']::text[], $2
    )
  `, [tournamentId, createdAt]);
  await database.query(`
    INSERT INTO engine_pods (
      id, tournament_id, public_key, name, normalized_name, sequence
    ) VALUES ($1::uuid, $2::uuid, 'pod-one', 'Pod One', 'pod one', 1)
  `, [podId, tournamentId]);

  for (const [index, teamId] of teamIds.entries()) {
    const number = index + 1;
    await database.query(`
      INSERT INTO engine_teams (
        id, tournament_id, public_key, name, normalized_name, sequence
      ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
    `, [
      teamId,
      tournamentId,
      `native-team-${number}-${suffix}`,
      `Native Team ${number}`,
      `native team ${number}`,
      number
    ]);
    await database.query(`
      INSERT INTO engine_pod_teams (
        tournament_id, pod_id, team_id, initial_seed, assigned_at
      ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)
    `, [tournamentId, podId, teamId, number, createdAt]);
    const membershipId = randomUUID();
    await database.query(`
      INSERT INTO engine_players (
        id, tournament_id, public_key, display_name, created_at
      ) VALUES ($1::uuid, $2::uuid, $3, $4, $5)
    `, [
      playerIds[index],
      tournamentId,
      `native-player-${number}-${suffix}`,
      `Native Player ${number}`,
      createdAt
    ]);
    await database.query(`
      INSERT INTO engine_roster_memberships (
        id, tournament_id, public_key, team_id, player_id, roster_slot,
        opened_at, opened_by
      ) VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5::uuid, 1, $6, 'fixture')
    `, [
      membershipId,
      tournamentId,
      `native-membership-${number}-${suffix}`,
      teamId,
      playerIds[index],
      createdAt
    ]);
  }

  const seedCalculationId = randomUUID();
  await database.query(`
    INSERT INTO engine_seed_calculations (
      id, tournament_id, input_digest, rules_version, created_at
    ) VALUES ($1::uuid, $2::uuid, $3, 1, $4)
  `, [seedCalculationId, tournamentId, "1".repeat(64), createdAt]);
  for (const [index, teamId] of teamIds.entries()) {
    const seed = index + 1;
    await database.query(`
      INSERT INTO engine_seed_rows (
        id, tournament_id, calculation_id, team_id, public_key,
        calculated_seed, qualified
      ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, true)
    `, [
      randomUUID(),
      tournamentId,
      seedCalculationId,
      teamId,
      `native-seed-${seed}-${suffix}`,
      seed
    ]);
    await database.query(`
      INSERT INTO engine_effective_seeds (
        tournament_id, team_id, calculated_seed, effective_seed, updated_at
      ) VALUES ($1::uuid, $2::uuid, $3, $3, $4)
    `, [tournamentId, teamId, seed, createdAt]);
  }
  await database.query(`
    INSERT INTO engine_active_seed_calculations (
      tournament_id, calculation_id, activated_at
    ) VALUES ($1::uuid, $2::uuid, $3)
  `, [tournamentId, seedCalculationId, createdAt]);

  const workbookId = randomUUID();
  await database.query(`
    INSERT INTO engine_generated_workbooks (
      id, tournament_id, generation_revision, workbook_schema_version,
      generation_kind, source_tournament_row_version, source_digest,
      artifact_digest, artifact_size_bytes, artifact, filename,
      generated_by_admin_id, generated_at
    ) VALUES (
      $1::uuid, $2::uuid, 1, 1, 'playoffs_cumulative', 1, $3, $4,
      1, decode('00','hex'), 'native-playoff.xlsx', $5::uuid, $6
    )
  `, [
    workbookId,
    tournamentId,
    "2".repeat(64),
    "3".repeat(64),
    administratorId,
    createdAt
  ]);
  await database.query(`
    UPDATE engine_tournaments
    SET lifecycle = 'setup_published', visibility = 'public',
        setup_published_at = $2, updated_at = $2
    WHERE id = $1::uuid
  `, [tournamentId, createdAt]);
  await database.query(`
    UPDATE engine_tournaments
    SET lifecycle = 'pod_play', updated_at = $2
    WHERE id = $1::uuid
  `, [tournamentId, createdAt]);
  await database.query(`
    UPDATE engine_tournaments
    SET lifecycle = 'seeding_review', updated_at = $2
    WHERE id = $1::uuid
  `, [tournamentId, createdAt]);

  const bracketId = createSingleEliminationBracketId(tournamentId);
  const roundOneId = createBracketRoundId(bracketId, 1);
  const finalRoundId = createBracketRoundId(bracketId, 2);
  const structuralBracketMatchId = createBracketMatchId(bracketId, 1, 1);
  const playableBracketMatchId = createBracketMatchId(bracketId, 1, 2);
  const finalBracketMatchId = createBracketMatchId(bracketId, 2, 1);
  const structural = structuralByeNode(
    structuralBracketMatchId,
    1,
    teamIds[0],
    1,
    4
  );
  const playable = playableNode(
    tournamentId,
    playableBracketMatchId,
    2,
    teamIds[1],
    2,
    teamIds[2],
    3
  );
  const final = futureNode(
    finalBracketMatchId,
    1,
    structuralBracketMatchId,
    playableBracketMatchId
  );
  const rounds: readonly BracketRoundInput[] = [
    {
      id: roundOneId,
      publicKey: `round-${roundOneId}`,
      name: "Semifinals",
      sequence: 1,
      matches: [structural, playable]
    },
    {
      id: finalRoundId,
      publicKey: `round-${finalRoundId}`,
      name: "Championship",
      sequence: 2,
      matches: [final]
    }
  ];
  if (playable.match === undefined) {
    throw new Error("The playable bracket node has no canonical match.");
  }
  return {
    administratorId,
    tournamentId,
    teamIds,
    playerIds,
    playableTeamIds: [teamIds[1], teamIds[2]],
    playablePlayerIds: [playerIds[1], playerIds[2]],
    seedCalculationId,
    workbookId,
    structuralBracketMatchId,
    playableBracketMatchId,
    playableMatchId: playable.match.id,
    bracket: {
      id: bracketId,
      publicKey: `bracket-${bracketId}`,
      name: "Native Playoff Bracket",
      bracketSize: 4,
      rounds
    },
    createdAt
  };
}

async function seedProjectionBaseline(
  database: PostgresDatabase,
  fixture: PlayoffFixture
): Promise<void> {
  await database.query(`
    INSERT INTO engine_projection_versions (
      tournament_id, version, status, payload_schema_version,
      source_digest, created_at, ready_at, activated_at, metadata
    ) VALUES (
      $1::uuid, 1, 'active', 1, $2, $3, $3, $3,
      '{"fixtureBaseline":true}'::jsonb
    )
  `, [
    fixture.tournamentId,
    canonicalSha256({ fixture: "native-playoff-baseline" }),
    fixture.createdAt
  ]);
  await database.query(`
    INSERT INTO engine_active_projection_versions (
      tournament_id, projection_version, activated_at
    ) VALUES ($1::uuid, 1, $2)
  `, [fixture.tournamentId, fixture.createdAt]);
}

async function seedScorekeeper(
  database: PostgresDatabase,
  fixture: PlayoffFixture
): Promise<ScorekeeperPrincipal> {
  const scorekeeperId = randomUUID();
  const sessionId = randomUUID();
  const suffix = scorekeeperId.slice(0, 8);
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await database.query(`
    INSERT INTO scorekeeper_accounts (
      id, login_name, normalized_login_name, display_name,
      created_by_admin_id, created_at, updated_at
    ) VALUES ($1::uuid, $2, $2, 'Native Playoff Scorekeeper', $3::uuid, $4, $4)
  `, [scorekeeperId, `native-scorer-${suffix}`, fixture.administratorId, createdAt]);
  await database.query(`
    INSERT INTO scorekeeper_account_credentials (
      scorekeeper_id, hash_algorithm, hash_version, password_hash, updated_at
    ) VALUES ($1::uuid, 'scrypt', 1, 'sanitized-fixture-hash', $2)
  `, [scorekeeperId, createdAt]);
  await database.query(`
    INSERT INTO scorekeeper_sessions (
      id, scorekeeper_id, token_hash, credential_version, created_at,
      last_seen_at, idle_expires_at, expires_at
    ) VALUES ($1::uuid, $2::uuid, $3, 1, $4, $4, $5, $5)
  `, [
    sessionId,
    scorekeeperId,
    createHash("sha256").update(sessionId).digest("hex"),
    createdAt,
    expiresAt
  ]);
  await database.query(`
    INSERT INTO scorekeeper_assignments (
      id, scorekeeper_id, scope_kind, tournament_id, match_id,
      granted_by_admin_id, granted_at
    ) VALUES (
      $1::uuid, $2::uuid, 'match', $3::uuid, $4::uuid, $5::uuid, $6
    )
  `, [
    randomUUID(),
    scorekeeperId,
    fixture.tournamentId,
    fixture.playableMatchId,
    fixture.administratorId,
    createdAt
  ]);
  return {
    scorekeeperId,
    loginName: `native-scorer-${suffix}`,
    displayName: "Native Playoff Scorekeeper",
    sessionId,
    authenticatedAt: createdAt,
    expiresAt
  };
}

class LegacyProjectionHeadWriter implements LiveScoringProjectionWriter {
  constructor(private readonly database: PostgresDatabase) {}

  async publishInTransaction(
    input: Parameters<LiveScoringProjectionWriter["publishInTransaction"]>[0],
    transaction: Parameters<LiveScoringProjectionWriter["publishInTransaction"]>[1]
  ): Promise<number> {
    const executor = engineExecutor(this.database, transaction);
    const active = (await executor.query<{ projection_version: string }>(`
      SELECT projection_version::text
      FROM engine_active_projection_versions
      WHERE tournament_id = $1::uuid
      FOR UPDATE
    `, [input.tournamentId])).rows[0];
    const previousVersion = Number(active?.projection_version);
    if (!Number.isSafeInteger(previousVersion) || previousVersion < 1) {
      throw new Error("The native playoff fixture has no projection baseline.");
    }
    const projectionVersion = previousVersion + 1;
    await executor.query(`
      UPDATE engine_projection_versions
      SET status = 'superseded'
      WHERE tournament_id = $1::uuid AND version = $2::bigint
    `, [input.tournamentId, previousVersion]);
    await executor.query(`
      INSERT INTO engine_projection_versions (
        tournament_id, version, status, payload_schema_version,
        source_digest, created_at, ready_at, activated_at, metadata
      ) VALUES (
        $1::uuid, $2::bigint, 'active', 1, $3, $4, $4, $4,
        '{"nativePlayoffFixture":true}'::jsonb
      )
    `, [
      input.tournamentId,
      projectionVersion,
      canonicalSha256({
        fixture: "native-playoff-command",
        commandId: input.command.commandId,
        projectionVersion
      }),
      input.occurredAt
    ]);
    await executor.query(`
      UPDATE engine_active_projection_versions
      SET projection_version = $2::bigint, activated_at = $3
      WHERE tournament_id = $1::uuid
    `, [input.tournamentId, projectionVersion, input.occurredAt]);
    return projectionVersion;
  }
}

function structuralByeNode(
  id: BracketMatchId,
  sequence: number,
  teamId: TournamentTeamId,
  seed: number,
  byeSeed: number
): BracketNodeInput {
  return {
    id,
    publicKey: `node-${id}`,
    sequence,
    playable: false,
    slots: [teamSlot(id, 1, teamId, seed), byeSlot(id, 2, byeSeed)]
  };
}

function playableNode(
  tournamentId: TournamentId,
  id: BracketMatchId,
  sequence: number,
  firstTeamId: TournamentTeamId,
  firstSeed: number,
  secondTeamId: TournamentTeamId,
  secondSeed: number
): BracketNodeInput {
  const slots = [
    teamSlot(id, 1, firstTeamId, firstSeed),
    teamSlot(id, 2, secondTeamId, secondSeed)
  ] as const;
  const match: PlayoffMatchInput = {
    id: createStablePlayoffMatchInstanceId({
      tournamentId,
      bracketMatchId: id,
      instanceNumber: 1
    }),
    publicKey: createStablePlayoffMatchInstanceId({
      tournamentId,
      bracketMatchId: id,
      instanceNumber: 1
    }),
    sequence,
    slots
  };
  return {
    id,
    publicKey: `node-${id}`,
    sequence,
    playable: true,
    match,
    slots
  };
}

function futureNode(
  id: BracketMatchId,
  sequence: number,
  firstSource: BracketMatchId,
  secondSource: BracketMatchId
): BracketNodeInput {
  return {
    id,
    publicKey: `node-${id}`,
    sequence,
    playable: false,
    slots: [winnerSlot(id, 1, firstSource), winnerSlot(id, 2, secondSource)]
  };
}

function teamSlot(
  bracketMatchId: BracketMatchId,
  slotNumber: 1 | 2,
  teamId: TournamentTeamId,
  seed: number
): BracketSlotInput {
  return {
    id: createBracketSlotId(bracketMatchId, slotNumber),
    publicKey: `slot-${slotNumber}`,
    slotNumber,
    sourceType: "team",
    teamId,
    seed
  };
}

function byeSlot(
  bracketMatchId: BracketMatchId,
  slotNumber: 1 | 2,
  seed: number
): BracketSlotInput {
  return {
    id: createBracketSlotId(bracketMatchId, slotNumber),
    publicKey: `slot-${slotNumber}`,
    slotNumber,
    sourceType: "bye",
    seed
  };
}

function winnerSlot(
  bracketMatchId: BracketMatchId,
  slotNumber: 1 | 2,
  sourceBracketMatchId: BracketMatchId
): BracketSlotInput {
  return {
    id: createBracketSlotId(bracketMatchId, slotNumber),
    publicKey: `slot-${slotNumber}`,
    slotNumber,
    sourceType: "match_winner",
    sourceBracketMatchId
  };
}

interface CanonicalFinalRow {
  readonly revision_id: string | null;
  readonly status: string;
  readonly score_availability: string;
  readonly reason: string;
  readonly source_adapter: string;
  readonly actor_id: string;
  readonly winner_team_id: string | null;
  readonly event_types: string[];
}

async function readCanonicalFinal(
  database: PostgresDatabase,
  matchId: MatchId
): Promise<CanonicalFinalRow> {
  const row = (await database.query<CanonicalFinalRow>(`
    SELECT revision.id::text AS revision_id, revision.status,
           revision.score_availability, revision.reason,
           revision.source_adapter, revision.actor_id,
           winner.team_id::text AS winner_team_id,
           ARRAY(
             SELECT event.event_type
             FROM engine_match_events event
             WHERE event.revision_id = revision.id
             ORDER BY event.sequence
           ) AS event_types
    FROM engine_matches match
    JOIN engine_match_revisions revision ON revision.id = match.active_revision_id
    LEFT JOIN engine_match_revision_teams winner
      ON winner.revision_id = revision.id AND winner.result = 'win'
    WHERE match.id = $1::uuid
  `, [matchId])).rows[0];
  if (row === undefined) throw new Error("The canonical final revision is missing.");
  return row;
}

interface ResolutionHistoryRow {
  readonly resolution_id: string;
  readonly resolution_type: string;
  readonly match_status: string;
  readonly resolved_by_admin_id: string | null;
  readonly resolved_by_scorekeeper_id: string | null;
  readonly advanced_by_admin_id: string | null;
  readonly advanced_by_scorekeeper_id: string | null;
}

async function readResolutionHistory(
  database: PostgresDatabase,
  bracketMatchId: BracketMatchId
): Promise<ResolutionHistoryRow[]> {
  return (await database.query<ResolutionHistoryRow>(`
    SELECT resolution.id::text AS resolution_id,
           resolution.resolution_type, resolution.match_status,
           resolution.resolved_by_admin_id::text,
           resolution.resolved_by_scorekeeper_id::text,
           advancement.advanced_by_admin_id::text,
           advancement.advanced_by_scorekeeper_id::text
    FROM engine_bracket_match_resolutions resolution
    LEFT JOIN engine_bracket_advancements advancement
      ON advancement.source_resolution_id = resolution.id
    WHERE resolution.bracket_match_id = $1::uuid
    ORDER BY resolution.resolved_at, resolution.id
  `, [bracketMatchId])).rows;
}

function guardDisposableDatabase(value: string): void {
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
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
