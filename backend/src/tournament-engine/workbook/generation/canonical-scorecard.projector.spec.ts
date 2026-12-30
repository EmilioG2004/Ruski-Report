import {
  parseStableUuid,
  RosterMembershipId,
  ScoringEventId,
  TournamentPlayerId,
  TournamentTeamId
} from "../../domain";
import type { MatchRevisionEventInput } from "../../persistence/contracts";
import { projectCanonicalEventsToScorecard } from "./canonical-scorecard.projector";

describe("projectCanonicalEventsToScorecard", () => {
  it("projects more than eighty rows with stable repeated-overtime provenance", () => {
    const events: MatchRevisionEventInput[] = [
      phase(1, null, { kind: "normal", overtimeRound: 0 }),
      ...Array.from({ length: 82 }, (_, index) => shot(
        index + 2,
        index % 2 === 0 ? PLAYER_ONE : PLAYER_TWO,
        index < 40
          ? { kind: "normal", overtimeRound: 0 }
          : index < 62
            ? { kind: "overtime", overtimeRound: 1 }
            : { kind: "overtime", overtimeRound: 2 },
        Math.floor(index / 2) + 1
      )),
      phase(84, { kind: "normal", overtimeRound: 0 }, {
        kind: "overtime", overtimeRound: 1
      }),
      phase(85, { kind: "overtime", overtimeRound: 1 }, {
        kind: "overtime", overtimeRound: 2
      })
    ];

    const projected = projectCanonicalEventsToScorecard({
      status: "LIVE GAME",
      participants: rosters(),
      events
    });

    expect(projected.rows).toHaveLength(82);
    expect(Math.max(...projected.rows.map((row) => row.worksheetRow))).toBe(91);
    expect(projected.rows.at(-1)?.provenance).toMatchObject({
      phase: "overtime",
      overtimeRound: 2
    });
    expect(projected.phaseTransitions?.map((transition) =>
      (transition.toPhase as { overtimeRound: number }).overtimeRound
    )).toEqual([0, 1, 2]);
  });

  it("preserves workbook-origin shot and Vom grouping on one logical row", () => {
    const common = {
      teamId: TEAM_ONE,
      playerId: PLAYER_ONE,
      metadata: {
        sourceContract: "canonical-workbook-scorecard-v1",
        worksheetRow: 10,
        rosterSlot: 1,
        sourcePhaseAvailability: "unrecorded"
      }
    } as const;
    const projected = projectCanonicalEventsToScorecard({
      status: "FINAL",
      participants: rosters(),
      events: [
        {
          id: scoringId(1),
          sequence: 1,
          type: "shot_attempt",
          ...common,
          shotAttempt: { outcome: "make", cupDelta: 1, phase: "overtime" },
          metadata: {
            ...common.metadata,
            phase: "overtime",
            overtimeRound: 2
          }
        },
        {
          id: scoringId(2),
          sequence: 2,
          type: "vom",
          ...common
        }
      ]
    });

    expect(projected.rows).toEqual([
      expect.objectContaining({
        worksheetRow: 10,
        markers: expect.objectContaining({ make: true, vom: true }),
        provenance: expect.objectContaining({
          shotOccurrenceId: scoringId(1),
          vomOccurrenceId: scoringId(2),
          sourceWorksheetRow: 10,
          phase: "overtime",
          overtimeRound: 2
        })
      })
    ]);
  });
});

const TEAM_ONE = teamId(1);
const TEAM_TWO = teamId(2);
const PLAYER_ONE = playerId(11);
const PLAYER_TWO = playerId(12);

function rosters() {
  return [
    {
      teamId: TEAM_ONE,
      players: [
        player(PLAYER_ONE, membershipId(21), 1, "One"),
        player(PLAYER_TWO, membershipId(22), 2, "Two")
      ]
    },
    {
      teamId: TEAM_TWO,
      players: [
        player(playerId(13), membershipId(23), 1, "Three"),
        player(playerId(14), membershipId(24), 2, "Four")
      ]
    }
  ] as const;
}

function player(
  id: TournamentPlayerId,
  rosterMembershipId: RosterMembershipId,
  rosterSlot: number,
  displayName: string
) {
  return { id, rosterMembershipId, rosterSlot, displayName };
}

function phase(
  sequence: number,
  fromPhase: Readonly<Record<string, unknown>> | null,
  toPhase: Readonly<Record<string, unknown>>
): MatchRevisionEventInput {
  return {
    id: scoringId(sequence),
    sequence,
    type: "phase_transition",
    metadata: { fromPhase, toPhase, selectedTeamId: null }
  };
}

function shot(
  sequence: number,
  playerIdValue: TournamentPlayerId,
  phaseValue: Readonly<Record<string, unknown>>,
  turnNumber: number
): MatchRevisionEventInput {
  return {
    id: scoringId(sequence),
    sequence,
    type: "shot_attempt",
    teamId: TEAM_ONE,
    playerId: playerIdValue,
    shotAttempt: {
      outcome: sequence % 3 === 0 ? "miss" : "make",
      cupDelta: sequence % 3 === 0 ? 0 : 1,
      phase: String(phaseValue.kind),
      turnNumber,
      teamTurnOrder: 1,
      shotInTeamTurn: playerIdValue === PLAYER_ONE ? 1 : 2
    },
    metadata: {
      phase: phaseValue,
      rosterMembershipId: playerIdValue === PLAYER_ONE
        ? membershipId(21)
        : membershipId(22),
      rosterSlot: playerIdValue === PLAYER_ONE ? 1 : 2
    }
  };
}

function teamId(value: number): TournamentTeamId {
  return parseStableUuid(uuid(value), "tournament_team");
}

function playerId(value: number): TournamentPlayerId {
  return parseStableUuid(uuid(value), "tournament_player");
}

function membershipId(value: number): RosterMembershipId {
  return parseStableUuid(uuid(value), "roster_membership");
}

function scoringId(value: number): ScoringEventId {
  return parseStableUuid(uuid(value + 100), "scoring_event");
}

function uuid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}
