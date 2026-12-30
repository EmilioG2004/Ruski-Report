import { PoolClient, QueryResult, QueryResultRow } from "pg";

import { PostgresDatabase } from "../../database";
import {
  createPostgresTransactionContext
} from "../../database/postgres-transaction-context";
import { TransactionContext } from "../../repositories/transaction";
import { parseStableUuid } from "../../tournament-engine/domain";
import {
  ActivateMatchRevisionInput
} from "../../tournament-engine/persistence/contracts";
import {
  RefreshProgressionAfterRevisionInput
} from "../../tournament-engine/persistence/progression-contracts";
import {
  applyLiveScoringAction,
  createLiveScoringState,
  LiveScoringStartRoster,
  LiveScoringTransition
} from "../../tournament-engine/scoring/live";
import {
  LiveScoringCommand
} from "../live-scoring-wire";
import { ScorekeeperPrincipal } from "../security";
import { LiveScoringProjectionWriter } from "./contracts";
import { PostgresLiveScoringMaterializer } from
  "./postgres-live-scoring.materializer";

const TOURNAMENT_ID = "11111111-1111-4111-8111-111111111111";
const MATCH_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const SCOREKEEPER_ID = "44444444-4444-4444-8444-444444444444";
const AUTH_SESSION_ID = "55555555-5555-4555-8555-555555555555";
const TEAM_ONE_ID = "66666666-6666-4666-8666-666666666666";
const TEAM_TWO_ID = "77777777-7777-4777-8777-777777777777";
const PLAYER_ONE_ID = "88888888-8888-4888-8888-888888888888";
const PLAYER_TWO_ID = "99999999-9999-4999-8999-999999999999";
const MEMBERSHIP_ONE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBERSHIP_TWO_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const START_COMMAND_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const BEGIN_COMMAND_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SHOT_COMMAND_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const FINAL_COMMAND_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const OCCURRED_AT = "2027-01-10T18:00:00.000Z";

describe("PostgresLiveScoringMaterializer", () => {
  it("starts the match, enters pod play, and publishes the incremental head", async () => {
    const stream = liveStream();
    const client = clientFor({
      match: canonicalMatch("scheduled", "not_started", "setup_published", 1),
      events: stream.events
    });
    const dependencies = fakeDependencies(2);
    const materializer = new PostgresLiveScoringMaterializer(
      {} as PostgresDatabase,
      dependencies.projections,
      dependencies.revisions,
      dependencies.statistics,
      dependencies.progression
    );

    const result = await materializer.materializeInTransaction({
      ...baseInput(stream.startCommand, stream.start),
      previousState: createLiveScoringState(SESSION_ID)
    }, transaction(client));

    expect(result).toEqual({ projectionVersion: 2 });
    expect(dependencies.projections.publishInTransaction).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls.some(([sql]) =>
      String(sql).includes("UPDATE engine_matches")
    )).toBe(true);
    expect(client.query.mock.calls.some(([sql]) =>
      String(sql).includes("SET lifecycle = 'pod_play'")
    )).toBe(true);
    expect(dependencies.revisions.activateRevisionInTransaction)
      .not.toHaveBeenCalled();
  });

  it("finalizes one canonical revision, statistics, progression, and projection", async () => {
    const stream = liveStream();
    const client = clientFor({
      match: canonicalMatch("in_progress", "partial", "pod_play", 4),
      events: stream.events
    });
    const dependencies = fakeDependencies(6);
    const materializer = new PostgresLiveScoringMaterializer(
      {} as PostgresDatabase,
      dependencies.projections,
      dependencies.revisions,
      dependencies.statistics,
      dependencies.progression
    );
    const input = {
      ...baseInput(stream.finalCommand, stream.final),
      previousState: stream.shot.state
    };

    const result = await materializer.materializeInTransaction(
      input,
      transaction(client)
    );

    expect(result.projectionVersion).toBe(6);
    expect(result.finalizedRevisionId).toEqual(expect.any(String));
    const activation = dependencies.revisions.activateRevisionInTransaction
      .mock.calls[0]?.[0];
    expect(activation).toMatchObject({
      tournamentId: TOURNAMENT_ID,
      matchId: MATCH_ID,
      expectedMatchRowVersion: 4,
      revision: {
        status: "final",
        scoreAvailability: "complete",
        reason: "in_app_scoring",
        sourceAdapter: "in_app_live",
        actorId: SCOREKEEPER_ID
      },
      writerFence: {
        mode: "in_app_live",
        holderId: AUTH_SESSION_ID,
        fencingToken: 7
      }
    });
    expect(activation?.teams).toEqual([
      expect.objectContaining({ teamId: TEAM_ONE_ID, score: 1, result: "win" }),
      expect.objectContaining({ teamId: TEAM_TWO_ID, score: 0, result: "loss" })
    ]);
    expect(activation?.events).toEqual(stream.events);
    expect(dependencies.statistics.refreshActiveRevisionsInTransaction)
      .toHaveBeenCalledTimes(1);
    expect(dependencies.progression.refreshProgressionAfterRevisionInTransaction)
      .toHaveBeenCalledWith(expect.objectContaining({
        actor: { kind: "scorekeeper", id: SCOREKEEPER_ID }
      }), expect.anything());
    expect(dependencies.projections.publishInTransaction)
      .toHaveBeenCalledWith(expect.objectContaining({
        canonicalRevisionId: result.finalizedRevisionId
      }), expect.anything());
  });

  it("rejects a final checkpoint that disagrees with its effective stream", async () => {
    const stream = liveStream();
    const client = clientFor({
      match: canonicalMatch("in_progress", "partial", "pod_play", 4),
      events: stream.events.slice(0, -1)
    });
    const dependencies = fakeDependencies(6);
    const materializer = new PostgresLiveScoringMaterializer(
      {} as PostgresDatabase,
      dependencies.projections,
      dependencies.revisions,
      dependencies.statistics,
      dependencies.progression
    );

    await expect(materializer.materializeInTransaction({
      ...baseInput(stream.finalCommand, stream.final),
      previousState: stream.shot.state
    }, transaction(client))).rejects.toThrow(/effective live event stream/i);
    expect(dependencies.revisions.activateRevisionInTransaction)
      .not.toHaveBeenCalled();
    expect(dependencies.projections.publishInTransaction).not.toHaveBeenCalled();
  });
});

function baseInput(command: LiveScoringCommand, transition: LiveScoringTransition) {
  return {
    tournamentId: TOURNAMENT_ID,
    matchId: MATCH_ID,
    sessionId: SESSION_ID,
    principal: principal(),
    command,
    occurredAt: OCCURRED_AT,
    previousState: createLiveScoringState(SESSION_ID),
    transition
  };
}

function liveStream() {
  const initial = createLiveScoringState(SESSION_ID);
  const startCommand: LiveScoringCommand = {
    commandId: START_COMMAND_ID,
    expectedVersion: 0,
    fencingToken: "7",
    action: { kind: "start" }
  };
  const start = applyLiveScoringAction({
    state: initial,
    commandId: startCommand.commandId,
    expectedVersion: startCommand.expectedVersion,
    occurredAt: OCCURRED_AT,
    action: startCommand.action,
    startRoster: roster()
  });
  const beginCommand: LiveScoringCommand = {
    commandId: BEGIN_COMMAND_ID,
    expectedVersion: 1,
    fencingToken: "7",
    action: { kind: "begin_normal", teamId: TEAM_ONE_ID }
  };
  const begin = applyLiveScoringAction({
    state: start.state,
    commandId: beginCommand.commandId,
    expectedVersion: beginCommand.expectedVersion,
    occurredAt: OCCURRED_AT,
    action: beginCommand.action
  });
  const shotCommand: LiveScoringCommand = {
    commandId: SHOT_COMMAND_ID,
    expectedVersion: 2,
    fencingToken: "7",
    action: { kind: "shot", playerId: PLAYER_ONE_ID, outcome: "make" }
  };
  const shot = applyLiveScoringAction({
    state: begin.state,
    commandId: shotCommand.commandId,
    expectedVersion: shotCommand.expectedVersion,
    occurredAt: OCCURRED_AT,
    action: shotCommand.action
  });
  const finalCommand: LiveScoringCommand = {
    commandId: FINAL_COMMAND_ID,
    expectedVersion: 3,
    fencingToken: "7",
    action: { kind: "finalize" }
  };
  const final = applyLiveScoringAction({
    state: shot.state,
    commandId: finalCommand.commandId,
    expectedVersion: finalCommand.expectedVersion,
    occurredAt: OCCURRED_AT,
    action: finalCommand.action
  });
  return {
    startCommand,
    start,
    shot,
    finalCommand,
    final,
    events: [start, begin, shot].flatMap((item) =>
      item.canonicalEvent === null ? [] : [item.canonicalEvent]
    )
  };
}

function roster(): LiveScoringStartRoster {
  return {
    teams: [{
      side: 1,
      teamId: parseStableUuid(TEAM_ONE_ID, "tournament_team"),
      displayName: "One",
      players: [{
        playerId: parseStableUuid(PLAYER_ONE_ID, "tournament_player"),
        rosterMembershipId: parseStableUuid(
          MEMBERSHIP_ONE_ID,
          "roster_membership"
        ),
        displayName: "Player One",
        rosterSlot: 1
      }]
    }, {
      side: 2,
      teamId: parseStableUuid(TEAM_TWO_ID, "tournament_team"),
      displayName: "Two",
      players: [{
        playerId: parseStableUuid(PLAYER_TWO_ID, "tournament_player"),
        rosterMembershipId: parseStableUuid(
          MEMBERSHIP_TWO_ID,
          "roster_membership"
        ),
        displayName: "Player Two",
        rosterSlot: 1
      }]
    }]
  };
}

function principal(): ScorekeeperPrincipal {
  return {
    scorekeeperId: SCOREKEEPER_ID,
    sessionId: AUTH_SESSION_ID,
    loginName: "fixture",
    displayName: "Fixture Scorer",
    authenticatedAt: OCCURRED_AT,
    expiresAt: "2027-01-10T20:00:00.000Z"
  };
}

function canonicalMatch(
  status: string,
  scoreAvailability: string,
  lifecycle: string,
  rowVersion: number
) {
  return {
    row_version: rowVersion,
    status,
    score_availability: scoreAvailability,
    active_revision_id: null,
    active_revision_number: null,
    identity_only: false,
    stage: "pod_play",
    lifecycle
  };
}

function clientFor(input: {
  match: ReturnType<typeof canonicalMatch>;
  events: readonly unknown[];
}) {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes("FROM engine_matches match")) {
      return result([input.match]);
    }
    if (sql.includes("FROM engine_live_scoring_commands occurrence")) {
      return result(input.events.map((canonical_event) => ({ canonical_event })));
    }
    if (sql.includes("UPDATE engine_matches") ||
        sql.includes("UPDATE engine_tournaments")) {
      return result([{ row_version: 2 }], 1);
    }
    throw new Error(`Unexpected materializer SQL: ${sql}`);
  });
  return { query };
}

function transaction(client: ReturnType<typeof clientFor>): TransactionContext {
  return createPostgresTransactionContext({
    id: "10101010-1010-4010-8010-101010101010",
    startedAt: OCCURRED_AT
  }, client as unknown as PoolClient);
}

function fakeDependencies(projectionVersion: number) {
  const projections: jest.Mocked<LiveScoringProjectionWriter> = {
    publishInTransaction: jest.fn(async (
      _input: Parameters<LiveScoringProjectionWriter["publishInTransaction"]>[0],
      _transaction: TransactionContext
    ) => projectionVersion)
  };
  const revisions = {
    activateRevisionInTransaction: jest.fn(async (
      input: ActivateMatchRevisionInput,
      _transaction: TransactionContext
    ) => ({ revisionId: input.revision.id }))
  };
  const statistics = {
    refreshActiveRevisionsInTransaction: jest.fn(async () => ({
      matches: [],
      tournamentStatisticRunId: "",
      tournamentStatisticRunDigest: ""
    }))
  };
  const progression = {
    refreshProgressionAfterRevisionInTransaction: jest.fn(async (
      _input: RefreshProgressionAfterRevisionInput,
      _transaction: TransactionContext
    ) => ({
      stage: "pod_play" as const,
      tournamentCompleted: false,
      tournamentRowVersion: 1
    }))
  };
  return { projections, revisions, statistics, progression };
}

function result<Row extends QueryResultRow>(
  rows: readonly Row[],
  rowCount = rows.length
): QueryResult<Row> {
  return {
    command: "SELECT",
    rowCount,
    oid: 0,
    fields: [],
    rows: [...rows]
  };
}
