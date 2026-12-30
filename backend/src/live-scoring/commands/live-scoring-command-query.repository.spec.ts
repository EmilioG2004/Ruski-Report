import type { PostgresDatabase } from "../../database";
import {
  applyLiveScoringAction,
  createLiveScoringState,
  LiveScoringStartRoster
} from "../../tournament-engine/scoring/live";
import type { ScorekeeperPrincipal } from "../security/scorekeeper-security.types";
import { LiveScoringCommandQueryRepository } from "./live-scoring-command-query.repository";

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

describe("LiveScoringCommandQueryRepository", () => {
  it("deduplicates overlapping assignment rows and reports device ownership", async () => {
    const database = databaseReturning([
      assignmentRow(1, TEAM_ONE, PLAYER_ONE, MEMBERSHIP_ONE),
      assignmentRow(2, TEAM_TWO, PLAYER_TWO, MEMBERSHIP_TWO)
    ]);
    const repository = new LiveScoringCommandQueryRepository(database);

    await expect(repository.listAssignments(principal)).resolves.toEqual([{
      tournamentId: TOURNAMENT_ID,
      tournamentName: "Ruski 2027",
      matchId: MATCH_ID,
      status: "scheduled",
      phase: null,
      ownership: "owned_by_this_session",
      participants: [{
        side: 1,
        teamId: TEAM_ONE,
        displayName: "Team 1",
        score: null,
        players: [{
          playerId: PLAYER_ONE,
          displayName: "Player 1",
          rosterMembershipId: MEMBERSHIP_ONE,
          rosterSlot: 1
        }]
      }, {
        side: 2,
        teamId: TEAM_TWO,
        displayName: "Team 2",
        score: null,
        players: [{
          playerId: PLAYER_TWO,
          displayName: "Player 2",
          rosterMembershipId: MEMBERSHIP_TWO,
          rosterSlot: 1
        }]
      }]
    }]);
    expect(database.query).toHaveBeenCalledWith(
      expect.stringContaining("EXISTS ("),
      [SCOREKEEPER_ID, AUTH_SESSION_ID]
    );
  });

  it("maps pinned history phase, turn and void state from persisted checkpoints", async () => {
    const started = applyLiveScoringAction({
      state: createLiveScoringState(LIVE_SESSION_ID),
      commandId: COMMAND_ID,
      expectedVersion: 0,
      occurredAt: "2026-11-27T15:01:00.000Z",
      action: { kind: "start" },
      startRoster: roster()
    }).state;
    const database = databaseReturning([{
      sequence: "1",
      action: { kind: "start" },
      occurrence_id: COMMAND_ID,
      state_after: started,
      voided: false
    }]);
    const repository = new LiveScoringCommandQueryRepository(database);

    await expect(repository.readHistory(
      principal,
      LIVE_SESSION_ID,
      1,
      2,
      50
    )).resolves.toEqual({
      entries: [{
        sequence: 1,
        action: { kind: "start" },
        occurrenceId: COMMAND_ID,
        phase: { kind: "guy2guy", overtimeRound: 0 },
        turn: null,
        voided: false
      }],
      hasMore: false
    });
    expect(database.query).toHaveBeenCalledWith(
      expect.stringContaining("reversal.sequence <= $2::bigint"),
      [LIVE_SESSION_ID, 1, 2, 51, SCOREKEEPER_ID, AUTH_SESSION_ID]
    );
  });
});

function databaseReturning(rows: readonly unknown[]): jest.Mocked<PostgresDatabase> {
  return {
    query: jest.fn().mockResolvedValue({ rows, rowCount: rows.length })
  } as unknown as jest.Mocked<PostgresDatabase>;
}

function assignmentRow(
  side: 1 | 2,
  teamId: string,
  playerId: string,
  membershipId: string
) {
  return {
    tournament_id: TOURNAMENT_ID,
    public_tournament_id: "2027-ruski",
    tournament_name: "Ruski 2027",
    match_id: MATCH_ID,
    public_match_id: "2027-ruski-pod-1",
    match_status: "scheduled",
    session_id: LIVE_SESSION_ID,
    session_state: createLiveScoringState(LIVE_SESSION_ID),
    session_projection_version: "11",
    side,
    team_id: teamId,
    team_name: `Team ${side}`,
    membership_id: membershipId,
    player_id: playerId,
    player_name: `Player ${side}`,
    roster_slot: 1,
    lease_mode: "in_app_live",
    lease_holder_id: AUTH_SESSION_ID,
    lease_active: true
  };
}

function roster(): LiveScoringStartRoster {
  return {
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
}
