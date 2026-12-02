import {
  parseStableUuid,
  RosterMembershipId,
  StableUuidKind
} from "../../domain";
import type { LiveScoringAction } from "../live-action";
import {
  ApplyLiveScoringCommandInput,
  LiveScoringReplayCommand,
  LiveScoringStartRoster,
  LiveScoringState,
  LiveScoringStateError,
  LiveScoringTransition,
  LiveScoringUndoFrame
} from "./contracts";
import {
  applyLiveScoringAction,
  createLiveScoringState,
  MAX_SHOTS_PER_CANONICAL_TURN,
  replayLiveScoringFromCheckpoint
} from "./state-machine";

describe("incremental live scoring state machine", () => {
  it("freezes stable participants and records the human-selected first turn", () => {
    const scheduled = initial();
    expect(scheduled).toMatchObject({
      status: "scheduled",
      scoreAvailability: "not_started",
      roster: null,
      phase: null,
      result: { scores: [], winnerTeamId: null }
    });
    const started = execute(scheduled, { kind: "start" }, { startRoster: roster });
    expect(started.transition.state.roster?.teams[0]).not.toBe(roster.teams[0]);
    expect(started.transition.state.roster?.teams[0].players[0])
      .not.toBe(roster.teams[0].players[0]);
    expect(started.transition.state).toMatchObject({
      version: 1,
      status: "in_progress",
      scoreAvailability: "partial",
      phase: { kind: "guy2guy", overtimeRound: 0, hintTeamId: null },
      turn: null,
      suggestedPlayerId: null,
      undoTargetSequence: null,
      result: {
        scores: [
          { teamId: TEAM_ONE, score: 0 },
          { teamId: TEAM_TWO, score: 0 }
        ]
      }
    });
    expect(started.transition.state.result.reduction.match.attempts).toBe(0);
    expect(started.transition.canonicalEvent).toMatchObject({
      sequence: 1,
      type: "phase_transition"
    });
    expect(started.transition.undoFrame).toBeNull();
    expect(started.transition.allowedActions).toEqual(["begin_normal"]);

    const normal = execute(started.transition.state, {
      kind: "begin_normal",
      teamId: TEAM_TWO
    });
    expect(normal.transition.state).toMatchObject({
      phase: { kind: "normal", overtimeRound: 0, hintTeamId: TEAM_TWO },
      suggestedPlayerId: TEAM_TWO_PLAYER_ONE,
      turn: null
    });

    const override = execute(normal.transition.state, {
      kind: "shot",
      outcome: "make",
      playerId: TEAM_ONE_PLAYER_TWO
    });
    expect(override.transition.canonicalEvent).toMatchObject({
      teamId: TEAM_ONE,
      playerId: TEAM_ONE_PLAYER_TWO,
      shotAttempt: {
        cupDelta: 1,
        turnNumber: 1,
        teamTurnOrder: 1,
        shotInTeamTurn: 1
      }
    });
    expect(override.transition.state.suggestedPlayerId)
      .toBe(TEAM_TWO_PLAYER_ONE);
    expect(override.transition.state.roster).toEqual(started.transition.state.roster);
  });

  it("rejects a shooter outside the frozen roster", () => {
    const state = beginNormal();
    expect(() => execute(state, {
      kind: "shot",
      outcome: "make",
      playerId: uuid(999)
    })).toThrow(expect.objectContaining<Partial<LiveScoringStateError>>({
      code: "SCORING_ACTION_UNAVAILABLE"
    }));
  });

  it("records a Vom without moving the suggested shooter or current turn in normal play or overtime", () => {
    const normal = beginNormal();
    const redemption = execute(normal, { kind: "enter_redemption", teamId: TEAM_ONE }).transition.state;
    const overtime = execute(redemption, { kind: "begin_overtime", teamId: TEAM_ONE }).transition.state;
    for (const phaseState of [normal, overtime]) {
      const beforeVom = execute(phaseState, {
        kind: "shot", playerId: TEAM_ONE_PLAYER_ONE, outcome: "make"
      }).transition.state;
      const { state, canonicalEvent } = execute(beforeVom, {
        kind: "vom", playerId: TEAM_TWO_PLAYER_ONE
      }).transition;
      expect(canonicalEvent).toMatchObject({ type: "vom", playerId: TEAM_TWO_PLAYER_ONE });
      expect(state.suggestedPlayerId).toBe(beforeVom.suggestedPlayerId);
      expect(state.turn).toEqual(beforeVom.turn);
      expect(state.result.scores).toEqual(beforeVom.result.scores);
    }
  });

  it("uses the canonical reducer for every score marker incrementally", () => {
    let state = beginNormal();
    const actions: LiveScoringAction[] = [
      { kind: "shot", outcome: "make", playerId: TEAM_ONE_PLAYER_ONE },
      { kind: "shot", outcome: "miss", playerId: TEAM_TWO_PLAYER_ONE },
      {
        kind: "shot",
        outcome: "miss",
        classification: "splash_out",
        playerId: TEAM_ONE_PLAYER_TWO
      },
      {
        kind: "shot",
        outcome: "miss",
        classification: "guy",
        playerId: TEAM_TWO_PLAYER_TWO
      },
      {
        kind: "shot",
        outcome: "miss",
        classification: "di",
        playerId: TEAM_ONE_PLAYER_ONE
      },
      {
        kind: "shot",
        outcome: "miss",
        classification: "tri",
        playerId: TEAM_TWO_PLAYER_ONE
      },
      { kind: "vom", playerId: TEAM_ONE_PLAYER_TWO }
    ];
    for (const action of actions) state = execute(state, action).transition.state;

    expect(state.result.reduction.match).toEqual({
      attempts: 6,
      makes: 1,
      misses: 5,
      shootingPercentage: 1 / 6,
      splashOuts: 1,
      guys: 1,
      tris: 1,
      dis: 1,
      voms: 1,
      cupsScored: 6
    });
    expect(state.result.scores).toEqual([
      { teamId: TEAM_ONE, score: 3 },
      { teamId: TEAM_TWO, score: 3 }
    ]);
    expect("events" in state).toBe(false);
    expect("history" in state).toBe(false);
  });

  it("numbers repeated overtime without coupling phase to the result", () => {
    let state = beginNormal();
    state = execute(state, {
      kind: "shot",
      outcome: "make",
      playerId: TEAM_ONE_PLAYER_ONE
    }).transition.state;
    state = execute(state, {
      kind: "enter_redemption",
      teamId: TEAM_TWO
    }).transition.state;
    state = execute(state, {
      kind: "begin_overtime",
      teamId: TEAM_ONE
    }).transition.state;
    state = execute(state, {
      kind: "enter_redemption",
      teamId: TEAM_TWO
    }).transition.state;
    state = execute(state, {
      kind: "begin_overtime",
      teamId: TEAM_TWO
    }).transition.state;

    expect(state.phase).toEqual({
      kind: "overtime",
      overtimeRound: 2,
      hintTeamId: TEAM_TWO
    });
    expect(state.result.scores).toEqual([
      { teamId: TEAM_ONE, score: 1 },
      { teamId: TEAM_TWO, score: 0 }
    ]);
    expect(state.scoreAvailability).toBe("partial");
  });

  it("keeps redemption hints human-directed and guards overtime entry", () => {
    const normal = beginNormal();
    expect(() => execute(normal, {
      kind: "begin_overtime",
      teamId: TEAM_ONE
    })).toThrow(expect.objectContaining<Partial<LiveScoringStateError>>({
      code: "SCORING_ACTION_UNAVAILABLE"
    }));

    let state = execute(normal, {
      kind: "enter_redemption",
      teamId: TEAM_TWO
    }).transition.state;
    expect(state.suggestedPlayerId).toBe(TEAM_TWO_PLAYER_ONE);

    state = execute(state, {
      kind: "shot",
      outcome: "make",
      playerId: TEAM_ONE_PLAYER_ONE
    }).transition.state;
    expect(state.suggestedPlayerId).toBe(TEAM_TWO_PLAYER_ONE);

    state = execute(state, {
      kind: "vom",
      playerId: TEAM_ONE_PLAYER_TWO
    }).transition.state;
    expect(state.suggestedPlayerId).toBe(TEAM_TWO_PLAYER_ONE);

    state = execute(state, {
      kind: "shot",
      outcome: "miss",
      playerId: TEAM_ONE_PLAYER_ONE
    }).transition.state;
    expect(state.suggestedPlayerId).toBe(TEAM_TWO_PLAYER_TWO);
  });

  it("undoes only the latest effective phase or score with an audit target", () => {
    let state = beginNormal();
    const frames = new Map<number, LiveScoringUndoFrame>();
    const made = execute(state, {
      kind: "shot",
      outcome: "make",
      playerId: TEAM_ONE_PLAYER_ONE
    });
    state = retain(made, frames);
    const redemption = execute(state, {
      kind: "enter_redemption",
      teamId: TEAM_TWO
    });
    state = retain(redemption, frames);

    const staleTarget = requireFrame(frames, made.transition.state.undoTargetSequence);
    expect(() => execute(state, {
      kind: "undo",
      targetSequence: staleTarget.targetSequence
    }, { targetUndoFrame: staleTarget }))
      .toThrow(expect.objectContaining<Partial<LiveScoringStateError>>({
        code: "SCORING_ACTION_UNAVAILABLE"
      }));

    const phaseFrame = requireFrame(frames, state.undoTargetSequence);
    const phaseUndo = execute(state, {
      kind: "undo",
      targetSequence: phaseFrame.targetSequence
    }, { targetUndoFrame: phaseFrame });
    state = phaseUndo.transition.state;
    expect(state.phase).toEqual({
      kind: "normal",
      overtimeRound: 0,
      hintTeamId: TEAM_ONE
    });
    expect(state.result.scores[0]?.score).toBe(1);
    expect(phaseUndo.transition.voidInstruction).toMatchObject({
      targetSequence: phaseFrame.targetSequence,
      targetCommandId: phaseFrame.targetCommandId,
      targetOccurrenceId: phaseFrame.targetOccurrenceId,
      reason: "scorer_undo"
    });

    const scoreFrame = requireFrame(frames, state.undoTargetSequence);
    const scoreUndo = execute(state, {
      kind: "undo",
      targetSequence: scoreFrame.targetSequence
    }, { targetUndoFrame: scoreFrame });
    expect(scoreUndo.transition.state.result.scores).toEqual([
      { teamId: TEAM_ONE, score: 0 },
      { teamId: TEAM_TWO, score: 0 }
    ]);
    expect(scoreUndo.transition.state.result.reduction.match.attempts).toBe(0);
    expect(scoreUndo.transition.state.undoTargetSequence).toBe(2);
    expect(scoreUndo.transition.canonicalEvent).toBeNull();
  });

  it("replays a command suffix from a checkpoint deterministically", () => {
    let state = beginNormal();
    state = execute(state, {
      kind: "shot",
      outcome: "miss",
      classification: "di",
      playerId: TEAM_ONE_PLAYER_ONE
    }).transition.state;
    const checkpoint = clone(state);
    const suffix: LiveScoringReplayCommand[] = [];

    const redemption = execute(state, {
      kind: "enter_redemption",
      teamId: TEAM_TWO
    });
    suffix.push(redemption.record);
    state = redemption.transition.state;

    const overtime = execute(state, {
      kind: "begin_overtime",
      teamId: TEAM_ONE
    });
    suffix.push(overtime.record);
    state = overtime.transition.state;

    const target = required(overtime.transition.undoFrame);
    const undone = execute(state, {
      kind: "undo",
      targetSequence: target.targetSequence
    }, { targetUndoFrame: target });
    suffix.push(undone.record);
    state = undone.transition.state;

    const replay = replayLiveScoringFromCheckpoint(
      checkpoint,
      clone(suffix)
    );
    expect(replay.state).toEqual(state);
    expect(replay.transitions.map((item) => item.canonicalEvent?.id ?? null))
      .toEqual([
        redemption.transition.canonicalEvent?.id,
        overtime.transition.canonicalEvent?.id,
        null
      ]);
    expect(replay.transitions[2]?.voidInstruction)
      .toEqual(undone.transition.voidInstruction);
  });

  it("rejects tied finalization and finalizes the canonical leader", () => {
    let state = beginNormal();
    state = execute(state, {
      kind: "shot",
      outcome: "miss",
      playerId: TEAM_ONE_PLAYER_ONE
    }).transition.state;
    expect(() => execute(state, { kind: "finalize" }))
      .toThrow(expect.objectContaining<Partial<LiveScoringStateError>>({
        code: "SCORING_RESULT_TIED"
      }));

    state = execute(state, {
      kind: "shot",
      outcome: "miss",
      classification: "tri",
      playerId: TEAM_TWO_PLAYER_ONE
    }).transition.state;
    const final = execute(state, { kind: "finalize" }).transition;
    expect(final.state).toMatchObject({
      status: "final",
      scoreAvailability: "complete",
      phase: { kind: "normal", overtimeRound: 0 },
      suggestedPlayerId: null,
      undoTargetSequence: null,
      result: { winnerTeamId: TEAM_TWO }
    });
    expect(final.allowedActions).toEqual([]);
  });

  it("rolls a full SMALLINT shot ordinal into a new canonical turn", () => {
    let state = beginNormal();
    state = execute(state, {
      kind: "shot",
      outcome: "miss",
      playerId: TEAM_ONE_PLAYER_ONE
    }).transition.state;
    const boundary: LiveScoringState = {
      ...state,
      lastTurnNumber: 12,
      turn: {
        turnNumber: 12,
        teamId: TEAM_ONE,
        teamTurnOrder: 1,
        shotInTeamTurn: MAX_SHOTS_PER_CANONICAL_TURN,
        phaseKey: "normal:0"
      }
    };
    const next = execute(boundary, {
      kind: "shot",
      outcome: "miss",
      playerId: TEAM_ONE_PLAYER_TWO
    }).transition;
    expect(next.canonicalEvent?.shotAttempt).toMatchObject({
      turnNumber: 13,
      teamTurnOrder: 1,
      shotInTeamTurn: 1
    });
  });
});

interface Execution {
  readonly record: LiveScoringReplayCommand;
  readonly transition: LiveScoringTransition;
}

function execute(
  state: LiveScoringState,
  action: LiveScoringAction,
  options: Pick<
    ApplyLiveScoringCommandInput,
    "startRoster" | "targetUndoFrame"
  > = {}
): Execution {
  const nextVersion = state.version + 1;
  const record: LiveScoringReplayCommand = {
    commandId: uuid(nextVersion + 10_000),
    expectedVersion: state.version,
    occurredAt: new Date(Date.UTC(2027, 0, 1, 0, 0, nextVersion)).toISOString(),
    action,
    ...(options.startRoster === undefined
      ? {} : { startRoster: options.startRoster }),
    ...(options.targetUndoFrame === undefined
      ? {} : { targetUndoFrame: options.targetUndoFrame })
  };
  return {
    record,
    transition: applyLiveScoringAction({ ...record, state })
  };
}

function initial(): LiveScoringState {
  return createLiveScoringState(SESSION_ID);
}

function beginNormal(): LiveScoringState {
  const started = execute(initial(), { kind: "start" }, { startRoster: roster });
  return execute(started.transition.state, {
    kind: "begin_normal",
    teamId: TEAM_ONE
  }).transition.state;
}

function retain(
  execution: Execution,
  frames: Map<number, LiveScoringUndoFrame>
): LiveScoringState {
  if (execution.transition.undoFrame !== null) {
    frames.set(
      execution.transition.undoFrame.targetSequence,
      execution.transition.undoFrame
    );
  }
  return execution.transition.state;
}

function requireFrame(
  frames: ReadonlyMap<number, LiveScoringUndoFrame>,
  sequence: number | null
): LiveScoringUndoFrame {
  const frame = sequence === null ? undefined : frames.get(sequence);
  if (frame === undefined) throw new Error("Test undo frame is missing.");
  return frame;
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Test value missing.");
  return value;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stable<Kind extends StableUuidKind>(value: string, kind: Kind) {
  return parseStableUuid(value, kind);
}

function uuid(sequence: number): string {
  return `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`;
}

const SESSION_ID = uuid(1);
const TEAM_ONE = stable(uuid(101), "tournament_team");
const TEAM_TWO = stable(uuid(102), "tournament_team");
const TEAM_ONE_PLAYER_ONE = stable(uuid(201), "tournament_player");
const TEAM_ONE_PLAYER_TWO = stable(uuid(202), "tournament_player");
const TEAM_TWO_PLAYER_ONE = stable(uuid(203), "tournament_player");
const TEAM_TWO_PLAYER_TWO = stable(uuid(204), "tournament_player");

function membership(sequence: number): RosterMembershipId {
  return stable(uuid(sequence), "roster_membership");
}

const roster: LiveScoringStartRoster = {
  teams: [
    {
      side: 1,
      teamId: TEAM_ONE,
      displayName: "One",
      players: [
        {
          playerId: TEAM_ONE_PLAYER_TWO,
          rosterMembershipId: membership(302),
          displayName: "One B",
          rosterSlot: 2
        },
        {
          playerId: TEAM_ONE_PLAYER_ONE,
          rosterMembershipId: membership(301),
          displayName: "One A",
          rosterSlot: 1
        }
      ]
    },
    {
      side: 2,
      teamId: TEAM_TWO,
      displayName: "Two",
      players: [
        {
          playerId: TEAM_TWO_PLAYER_ONE,
          rosterMembershipId: membership(303),
          displayName: "Two A",
          rosterSlot: 1
        },
        {
          playerId: TEAM_TWO_PLAYER_TWO,
          rosterMembershipId: membership(304),
          displayName: "Two B",
          rosterSlot: 2
        }
      ]
    }
  ]
};
