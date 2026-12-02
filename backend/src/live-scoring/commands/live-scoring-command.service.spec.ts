import type { RealtimeUpdatePublisher } from "../../realtime";
import {
  LiveScoringPersistenceError,
  LiveScoringSessionRecord
} from "../../tournament-engine/persistence/live-scoring-contracts";
import {
  applyLiveScoringAction,
  createLiveScoringState,
  LiveScoringStartRoster
} from "../../tournament-engine/scoring/live";
import type { ScorekeeperPrincipal } from "../security/scorekeeper-security.types";
import { decodeLiveScoringHistoryCursor } from "./live-scoring-history.cursor";
import type { LiveScoringCommandQueryRepository } from "./live-scoring-command-query.repository";
import type { LiveScoringCommandRepository } from "./live-scoring-command.repository";
import { LiveScoringCommandService } from "./live-scoring-command.service";

const SCOREKEEPER_ID = "00000000-0000-4000-8000-000000000001";
const AUTH_SESSION_ID = "00000000-0000-4000-8000-000000000002";
const TOURNAMENT_ID = "00000000-0000-4000-8000-000000000003";
const MATCH_ID = "00000000-0000-4000-8000-000000000004";
const LIVE_SESSION_ID = "00000000-0000-4000-8000-000000000005";
const COMMAND_ID = "00000000-0000-4000-8000-000000000006";
const TEAM_ONE = "00000000-0000-4000-8000-000000000007";
const TEAM_TWO = "00000000-0000-4000-8000-000000000008";
const PLAYER_ONE = "00000000-0000-4000-8000-000000000009";
const PLAYER_TWO = "00000000-0000-4000-8000-00000000000a";
const MEMBERSHIP_ONE = "00000000-0000-4000-8000-00000000000b";
const MEMBERSHIP_TWO = "00000000-0000-4000-8000-00000000000c";

const principal: ScorekeeperPrincipal = {
  scorekeeperId: SCOREKEEPER_ID,
  loginName: "scorer.one",
  displayName: "Scorer One",
  sessionId: AUTH_SESSION_ID,
  authenticatedAt: "2026-11-27T15:00:00.000Z",
  expiresAt: "2026-11-27T18:00:00.000Z"
};

const roster: LiveScoringStartRoster = {
  teams: [{
    side: 1,
    teamId: TEAM_ONE as never,
    displayName: "Team One",
    players: [{
      playerId: PLAYER_ONE as never,
      rosterMembershipId: MEMBERSHIP_ONE as never,
      displayName: "Player One",
      rosterSlot: 1
    }]
  }, {
    side: 2,
    teamId: TEAM_TWO as never,
    displayName: "Team Two",
    players: [{
      playerId: PLAYER_TWO as never,
      rosterMembershipId: MEMBERSHIP_TWO as never,
      displayName: "Player Two",
      rosterSlot: 1
    }]
  }]
};

describe("LiveScoringCommandService", () => {
  it("returns the exact enriched receipt and notifies only a new committed outcome", async () => {
    const fixture = serviceFixture();
    const response = await fixture.service.submitCommand(
      principal,
      LIVE_SESSION_ID,
      {
        commandId: COMMAND_ID,
        expectedVersion: 0,
        fencingToken: "7",
        action: { kind: "start" }
      }
    );

    expect(response).toMatchObject({
      commandId: COMMAND_ID,
      acceptedVersion: 1,
      projectionVersion: 12,
      stateAfterCommand: {
        tournamentId: TOURNAMENT_ID,
        matchId: MATCH_ID,
        sessionId: LIVE_SESSION_ID,
        status: "in_progress",
        scoreAvailability: "partial",
        phase: { kind: "guy2guy", overtimeRound: 0 },
        participants: [
          { teamId: TEAM_ONE, score: 0 },
          { teamId: TEAM_TWO, score: 0 }
        ],
        allowedActions: ["begin_normal"]
      }
    });
    expect(fixture.realtime.publishTournamentUpdated).toHaveBeenCalledWith({
      tournamentId: "2027-ruski",
      projectionVersion: 12,
      metadata: { membershipMayHaveChanged: false }
    });
    expect(fixture.realtime.publishMatchUpdated).toHaveBeenCalledWith({
      tournamentId: "2027-ruski",
      matchId: "2027-ruski-pod-1",
      projectionVersion: 12
    });

    fixture.scoring.submitCommandWithOutcome.mockResolvedValueOnce({
      receipt: persistedReceipt(),
      replayed: true
    });
    fixture.realtime.publishTournamentUpdated.mockClear();
    fixture.realtime.publishMatchUpdated.mockClear();
    await fixture.service.submitCommand(principal, LIVE_SESSION_ID, {
      commandId: COMMAND_ID,
      expectedVersion: 0,
      fencingToken: "7",
      action: { kind: "start" }
    });
    expect(fixture.realtime.publishTournamentUpdated).not.toHaveBeenCalled();
    expect(fixture.realtime.publishMatchUpdated).not.toHaveBeenCalled();
  });

  it("uses richer committed projection identities and never fails after notification throws", async () => {
    const fixture = serviceFixture();
    fixture.scoring.submitCommandWithOutcome.mockResolvedValueOnce({
      receipt: persistedReceipt(),
      replayed: false,
      notification: {
        publicTournamentId: "2027-ruski",
        changedPublicMatchIds: ["match-a", "match-b", "match-b"],
        membershipMayHaveChanged: true
      }
    });
    fixture.realtime.publishMatchUpdated.mockImplementationOnce(() => {
      throw new Error("broadcaster unavailable");
    });

    await expect(fixture.service.submitCommand(principal, LIVE_SESSION_ID, {
      commandId: COMMAND_ID,
      expectedVersion: 0,
      fencingToken: "7",
      action: { kind: "start" }
    })).resolves.toMatchObject({ acceptedVersion: 1 });
  });

  it("keeps scoring updates for a private tournament out of the public realtime feed", async () => {
    const fixture = serviceFixture();
    fixture.queries.readPublicProjectionNotification.mockResolvedValueOnce(null);
    await expect(fixture.service.submitCommand(principal, LIVE_SESSION_ID, {
      commandId: COMMAND_ID,
      expectedVersion: 0,
      fencingToken: "7",
      action: { kind: "start" }
    })).resolves.toMatchObject({ acceptedVersion: 1 });
    expect(fixture.realtime.publishTournamentUpdated).not.toHaveBeenCalled();
    expect(fixture.realtime.publishMatchUpdated).not.toHaveBeenCalled();
  });

  it("pins history pagination to the first observed session version", async () => {
    const fixture = serviceFixture();
    fixture.scoring.readSession.mockResolvedValueOnce({
      session: { ...scheduledSession(), version: 8 },
      lease: { kind: "unclaimed" }
    });
    fixture.queries.readHistory.mockResolvedValueOnce({
      entries: [{
        sequence: 8,
        action: { kind: "finalize" },
        occurrenceId: null,
        phase: { kind: "normal", overtimeRound: 0 },
        turn: null,
        voided: false
      }],
      hasMore: true
    });

    const page = await fixture.service.readHistory(
      principal,
      LIVE_SESSION_ID,
      undefined
    );
    expect(page.version).toBe(8);
    expect(fixture.queries.readHistory).toHaveBeenCalledWith(
      principal,
      LIVE_SESSION_ID,
      8,
      9,
      50
    );
    expect(page.nextCursor).not.toBeNull();
    expect(decodeLiveScoringHistoryCursor(
      page.nextCursor ?? undefined,
      LIVE_SESSION_ID,
      9
    )).toEqual({
      sessionId: LIVE_SESSION_ID,
      pinnedVersion: 8,
      beforeSequence: 8
    });
  });

  it("maps private authentication, assignment and scoring conflicts", async () => {
    const fixture = serviceFixture();
    fixture.scoring.release.mockRejectedValueOnce(new LiveScoringPersistenceError(
      "SCORER_ASSIGNMENT_REQUIRED",
      "Assignment revoked."
    ));

    await expect(fixture.service.release(principal, LIVE_SESSION_ID, {
      fencingToken: "7"
    })).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
      details: [{
        code: "SCORER_ASSIGNMENT_REQUIRED",
        message: "Assignment revoked."
      }]
    });

    fixture.scoring.heartbeat.mockRejectedValueOnce(new LiveScoringPersistenceError(
      "SCORING_WRITER_CONFLICT",
      "Fence changed."
    ));
    await expect(fixture.service.heartbeat(principal, LIVE_SESSION_ID, {
      fencingToken: "7"
    })).rejects.toMatchObject({
      code: "CONFLICT",
      statusCode: 409,
      details: [{ code: "SCORING_WRITER_CONFLICT", message: "Fence changed." }]
    });
  });

  it("previews the exact state of undo for the owning scorer without mutating the stream", async () => {
    const fixture = serviceFixture();
    const started = persistedReceipt().stateAfterCommand;
    const normal = applyLiveScoringAction({
      state: started,
      commandId: "00000000-0000-4000-8000-000000000011",
      expectedVersion: 1,
      occurredAt: "2026-11-27T15:02:00.000Z",
      action: { kind: "begin_normal", teamId: TEAM_ONE }
    }).state;
    const action = { kind: "shot", outcome: "make", playerId: PLAYER_ONE } as const;
    const made = applyLiveScoringAction({
      state: normal,
      commandId: "00000000-0000-4000-8000-000000000012",
      expectedVersion: 2,
      occurredAt: "2026-11-27T15:03:00.000Z",
      action
    });
    if (made.undoFrame === null) throw new Error("A make must have an undo frame.");
    fixture.scoring.readSession.mockResolvedValue({
      session: { ...scheduledSession(), version: 3, state: made.state },
      lease: { kind: "owned", fencingToken: "7", expiresAt: principal.expiresAt }
    });
    fixture.queries.readUndoTarget.mockResolvedValue({ action, frame: made.undoFrame });

    await expect(fixture.service.readUndoPreview(principal, LIVE_SESSION_ID)).resolves.toEqual({
      version: 3,
      targetSequence: 3,
      action,
      restoredPhase: { kind: "normal", overtimeRound: 0 },
      restoredScores: normal.result.scores,
      restoredSuggestedPlayerId: normal.suggestedPlayerId,
      restoredTurn: normal.turn === null ? null : {
        turnNumber: normal.turn.turnNumber,
        teamTurnOrder: normal.turn.teamTurnOrder,
        shotInTeamTurn: normal.turn.shotInTeamTurn
      }
    });
    expect(fixture.scoring.submitCommandWithOutcome).not.toHaveBeenCalled();
    expect(fixture.realtime.publishMatchUpdated).not.toHaveBeenCalled();
  });
});

function serviceFixture(): {
  service: LiveScoringCommandService;
  scoring: jest.Mocked<LiveScoringCommandRepository>;
  queries: jest.Mocked<LiveScoringCommandQueryRepository>;
  realtime: jest.Mocked<Pick<
    RealtimeUpdatePublisher,
    "publishTournamentUpdated" | "publishMatchUpdated"
  >>;
} {
  const scoring: jest.Mocked<LiveScoringCommandRepository> = {
    claim: jest.fn(),
    readSession: jest.fn().mockResolvedValue({
      session: scheduledSession(),
      lease: { kind: "owned", fencingToken: "7", expiresAt: principal.expiresAt }
    }),
    heartbeat: jest.fn(),
    release: jest.fn(),
    submitCommandWithOutcome: jest.fn().mockResolvedValue({
      receipt: persistedReceipt(),
      replayed: false
    }),
    readReceipt: jest.fn()
  };
  const queries = {
    listAssignments: jest.fn(),
    resolveAssignedMatch: jest.fn(),
    readMatchContext: jest.fn(),
    readPublicProjectionNotification: jest.fn().mockResolvedValue({
      publicTournamentId: "2027-ruski",
      changedPublicMatchIds: ["2027-ruski-pod-1"],
      membershipMayHaveChanged: false
    }),
    findOpenSessionId: jest.fn(),
    readHistory: jest.fn(),
    readUndoTarget: jest.fn()
  } as unknown as jest.Mocked<LiveScoringCommandQueryRepository>;
  const realtime = {
    publishTournamentUpdated: jest.fn(),
    publishMatchUpdated: jest.fn()
  };
  return {
    service: new LiveScoringCommandService(
      scoring,
      queries,
      realtime as unknown as RealtimeUpdatePublisher
    ),
    scoring,
    queries,
    realtime
  };
}

function scheduledSession(): LiveScoringSessionRecord {
  return {
    sessionId: LIVE_SESSION_ID,
    tournamentId: TOURNAMENT_ID,
    matchId: MATCH_ID,
    status: "open",
    version: 0,
    state: createLiveScoringState(LIVE_SESSION_ID),
    projectionVersion: 11,
    createdAt: "2026-11-27T15:00:00.000Z",
    startedAt: null,
    finalizedAt: null,
    finalizedRevisionId: null
  };
}

function persistedReceipt() {
  const state = applyLiveScoringAction({
    state: createLiveScoringState(LIVE_SESSION_ID),
    commandId: COMMAND_ID,
    expectedVersion: 0,
    occurredAt: "2026-11-27T15:01:00.000Z",
    action: { kind: "start" },
    startRoster: roster
  }).state;
  return {
    commandId: COMMAND_ID,
    acceptedVersion: 1,
    projectionVersion: 12,
    stateAfterCommand: state
  };
}
