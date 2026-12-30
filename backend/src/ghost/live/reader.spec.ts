import { buildGhostHistory } from "../history";
import { pregameAtStart } from "../pregame";
import { parseStableUuid } from "../../tournament-engine/domain";
import type { MatchRevisionEventInput } from "../../tournament-engine/persistence/contracts";
import {
  applyLiveScoringAction, createLiveScoringState, LiveScoringStartRoster, LiveScoringUndoFrame
} from "../../tournament-engine/scoring/live";
import type { LiveScoringAction } from "../../tournament-engine/scoring/live-action";
import { liveBaselines } from "./baseline";
import { GhostCommittedCommand, GhostLiveInput, readGhostLiveState } from "./reader";

// Exercise the actual offline boundary audit rather than duplicating its rules.
const { opportunity } = require("../../../../scripts/ghost/prospective.cjs");
const { nativeObservation } = require("../../../../scripts/ghost/live.cjs");

function id(n: number) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

const tournamentId = parseStableUuid(id(1), "tournament");
const matchId = parseStableUuid(id(2), "match");
const sessionId = id(3);
const revisionId = parseStableUuid(id(4), "match_revision");
function side(n: 1 | 2) {
  return {
    side: n,
    // Public home/away is intentionally reversed from protocol A/B order.
    teamId: parseStableUuid(id(30 - n * 10), "tournament_team"),
    displayName: "Synthetic team " + n,
    players: [1, 2].map(slot => ({
      playerId: parseStableUuid(id(100 * n + slot), "tournament_player"),
      rosterMembershipId: parseStableUuid(id(100 * n + 50 + slot), "roster_membership"),
      rosterSlot: slot,
      displayName: "Synthetic player " + n + slot
    }))
  };
}
const a = side(2);
const b = side(1);
const [a1, a2] = a.players.map(p => p.playerId);
const [b1, b2] = b.players.map(p => p.playerId);
const roster: LiveScoringStartRoster = { teams: [b, a] };

/** Simulate immutable M7 receipts and the void-aware event read at each commit. */
function game() {
  let state = createLiveScoringState(sessionId);
  const commands: GhostCommittedCommand[] = [];
  const frames = new Map<number, LiveScoringUndoFrame>();
  const occurrences = new Map<number, MatchRevisionEventInput>();
  function play(action: LiveScoringAction) {
    const commandId = id(1000 + state.version);
    const occurredAt = new Date(10_000 + state.version * 1000).toISOString();
    const transition = applyLiveScoringAction({
      state, commandId, action, occurredAt, expectedVersion: state.version,
      startRoster: action.kind === "start" ? roster : undefined,
      targetUndoFrame: action.kind === "undo" ? frames.get(action.targetSequence) : undefined
    });
    state = transition.state;
    const receipt = {
      commandId,
      acceptedVersion: state.version,
      // Other matches have their own publications between these commands.
      projectionVersion: 100 + 3 * state.version,
      stateAfterCommand: state
    };
    commands.push({ receipt, occurredAt, action });
    if (transition.undoFrame) frames.set(state.version, transition.undoFrame);
    if (transition.canonicalEvent) occurrences.set(state.version, transition.canonicalEvent);
    if (transition.voidInstruction) occurrences.delete(transition.voidInstruction.targetSequence);
  }
  play({ kind: "start" });
  const history = buildGhostHistory({
    tournamentId, matchId, startOrder: 30, poolBefore: 10, history: [], identities: [],
    target: { kind: "start", receipt: commands[0].receipt }
  });
  function pin(): GhostLiveInput {
    const final = state.status === "final";
    const projectionVersion = commands[commands.length - 1].receipt.projectionVersion;
    const scope = { tournamentId, matchId, sessionId, projectionVersion };
    const input: GhostLiveInput = {
      history,
      projection: {
        ...scope, sessionVersion: state.version, revisionId: final ? revisionId : null,
        sourceAdapter: "in_app_live", status: state.status,
        scoreAvailability: state.scoreAvailability, scores: state.result.scores
      },
      session: {
        ...scope, version: state.version, status: final ? "finalized" : "open",
        finalizedRevisionId: final ? revisionId : null
      },
      commands,
      effectiveEvents: [...occurrences.values()]
    };
    // Round-trip through JSON just as persisted receipts and events do.
    return JSON.parse(JSON.stringify(input));
  }
  function makes(playerId: string, n: number) {
    for (let i = 0; i < n; i++) play({ kind: "shot", outcome: "make", playerId });
  }
  return {
    play, pin, makes,
    normal: () => play({ kind: "begin_normal", teamId: b.teamId }),
    undo: () => play({ kind: "undo", targetSequence: state.undoTargetSequence! }),
    redemption: () => play({ kind: "enter_redemption", teamId: b.teamId }),
    overtime: () => play({ kind: "begin_overtime", teamId: a.teamId }),
    miss: (playerId: string) => play({ kind: "shot", outcome: "miss", playerId })
  };
}

function read(input: GhostLiveInput) {
  const result = readGhostLiveState(input);
  if (!result.available) throw new Error(result.reason);
  return result;
}

function freeze(value: unknown): void {
  if (value && typeof value === "object") {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
}

describe("readGhostLiveState", () => {
  it("pins Guy2Guy before the opener without mutating the projection or emitting roster names", () => {
    const input = game().pin();
    freeze(input);
    const { state, timeline } = read(input);
    const { history } = input;
    if (!history.available || history.mode !== "start") throw new Error("Expected Start");
    const pregame = pregameAtStart(history);
    expect(pregame.teams.map(t => t.teamId)).toEqual(state.teamIds);
    expect(pregame.shooting).toBe(0.5);
    expect(timeline).toHaveLength(1);
    expect(state).toMatchObject({
      tournamentId, matchId, sessionId, sessionVersion: 1, projectionVersion: 103, revisionId: null,
      teamIds: [a.teamId, b.teamId], phase: "guy2guy", phaseOpeningTeamId: null,
      attempts: [0, 0], cups: [0, 0], remainingCups: [10, 10], turn: null,
      suggestedPlayerId: null, lastShooterId: null, redemptionEligiblePlayerIds: null
    });
    expect(JSON.stringify(timeline)).not.toMatch(/Synthetic|displayName|rosterMembershipId|receipt/);
  });

  it("tracks the explicit shooter, canonical turns and cup effects independently of suggestions", () => {
    const g = game();
    g.normal();
    g.play({ kind: "shot", playerId: a2, outcome: "miss", classification: "di" });
    g.play({ kind: "shot", playerId: a1, outcome: "miss", classification: "tri" });
    g.play({ kind: "shot", playerId: b2, outcome: "miss", classification: "guy" });
    g.play({ kind: "vom", playerId: b1 });
    g.play({ kind: "shot", playerId: b1, outcome: "miss", classification: "splash_out" });
    const { timeline, state } = read(g.pin());
    expect(timeline[1]).toMatchObject({ phase: "normal", suggestedPlayerId: b1, turn: null });
    expect(timeline[2]).toMatchObject({
      lastShooterId: a2, attempts: [1, 0], cups: [2, 0], turn: { teamId: a.teamId, turnNumber: 1 }
    });
    expect(timeline[3]).toMatchObject({
      attempts: [2, 0], cups: [5, 0], turn: { turnNumber: 1, shotInTeamTurn: 2 }
    });
    expect(timeline[4]).toMatchObject({
      attempts: [2, 1], cups: [5, 0], lastShooterId: b2,
      turn: { teamId: b.teamId, shotInTeamTurn: 1, turnNumber: 2 }
    });
    expect(timeline[5]).toMatchObject({
      kind: "vom", attempts: [2, 1], cups: [5, 0], lastShooterId: b2,
      suggestedPlayerId: timeline[4].suggestedPlayerId
    });
    expect(state).toMatchObject({ attempts: [2, 2], cups: [5, 0], remainingCups: [5, 10] });
  });

  it("withholds eligibility when a manual Redemption choice conflicts with the rack", () => {
    const g = game();
    g.normal();
    g.redemption();
    const ambiguous = { available: false, reason: "ambiguous_redemption" };
    expect(readGhostLiveState(g.pin())).toEqual(ambiguous);
    g.undo();
    g.makes(a1, 10);
    g.play({ kind: "enter_redemption", teamId: a.teamId });
    expect(readGhostLiveState(g.pin())).toEqual(ambiguous);
    g.undo();
    g.redemption();
    expect(read(g.pin()).state.redemptionEligiblePlayerIds).toEqual([b1, b2]);
  });

  it("tracks Redemption eligibility by actual misses, retaining makes and reversing Undo", () => {
    const g = game();
    g.normal();
    g.makes(a1, 10);
    g.redemption();
    g.makes(b2, 2);
    expect(read(g.pin()).state).toMatchObject({
      phase: "redemption", lastShooterId: b2, remainingCups: [0, 8],
      redemptionEligiblePlayerIds: [b1, b2]
    });
    g.miss(b2);
    expect(read(g.pin()).state.redemptionEligiblePlayerIds).toEqual([b1]);
    g.undo();
    expect(read(g.pin()).state.redemptionEligiblePlayerIds).toEqual([b1, b2]);
    g.miss(b2);
    g.miss(b1);
    expect(read(g.pin()).state.redemptionEligiblePlayerIds).toEqual([]);
    // The official scorer can adjudicate exceptional play. Do not guess
    // remaining eligibility after a player shoots again following a miss.
    g.miss(b2);
    expect(readGhostLiveState(g.pin())).toEqual({ available: false, reason: "ambiguous_redemption" });
    g.undo();
    const restored = read(g.pin());
    expect(restored.timeline.at(-2)).toMatchObject({
      orderKnown: false, redemptionEligiblePlayerIds: null
    });
    expect(restored.state).toMatchObject({ orderKnown: true, redemptionEligiblePlayerIds: [] });
  });

  it("resets only the rack on successive overtimes and preserves the official final", () => {
    const g = game();
    g.normal();
    g.makes(a1, 10);
    g.makes(b1, 9);
    g.redemption();
    g.makes(b2, 1);
    expect(read(g.pin()).state.redemptionEligiblePlayerIds).toEqual([]);
    g.overtime();
    expect(read(g.pin()).state).toMatchObject({
      phase: "overtime", overtimeRound: 1, cups: [10, 10], remainingCups: [6, 6]
    });
    g.makes(a1, 6);
    g.makes(b1, 5);
    g.redemption();
    expect(read(g.pin()).state).toMatchObject({
      phase: "redemption", overtimeRound: 1, remainingCups: [0, 1]
    });
    g.makes(b2, 1);
    g.overtime();
    g.undo();
    expect(read(g.pin()).state).toMatchObject({
      phase: "redemption", overtimeRound: 1, cups: [16, 16], remainingCups: [0, 0]
    });
    g.overtime();
    g.makes(a2, 1);
    expect(read(g.pin()).state).toMatchObject({
      phase: "overtime", overtimeRound: 2, cups: [17, 16], remainingCups: [5, 6]
    });
    g.play({ kind: "finalize" });
    const { state, timeline } = read(g.pin());
    expect(state).toMatchObject({ status: "final", revisionId, winnerTeamId: a.teamId, cups: [17, 16] });
    expect(timeline.slice(0, -1).every(s => s.revisionId === null && s.winnerTeamId === null)).toBe(true);
  });

  it("preserves a first crossing and its original publication through Undo, recrossing and retries", () => {
    const g = game();
    g.normal();
    for (let i = 0; i < 10; i++) { g.miss(a1); g.miss(b1); }
    const original = g.pin();
    const first = read(original);
    g.undo();
    const undone = g.pin();
    g.makes(b2, 1);
    const newer = g.pin();
    const retry = { ...newer, commands: [...newer.commands, newer.commands[21]] };
    const { timeline, state } = read(retry);
    expect(timeline).toHaveLength(newer.commands.length);
    expect(timeline.slice(0, first.timeline.length)).toEqual(first.timeline);
    expect(timeline[22]).toMatchObject({ kind: "undo", attempts: [10, 9], cups: [0, 0] });
    expect(state).toMatchObject({ attempts: [10, 10], cups: [0, 1] });
    expect(read(original)).toEqual(first);
    expect(readGhostLiveState({ ...original, effectiveEvents: undone.effectiveEvents }).available).toBe(false);
    const originalRead = liveBaselines(first, 10);
    if (!originalRead.available) throw new Error(originalRead.reason);
    expect(liveBaselines({ available: true, state, timeline }, 10))
      .toEqual({ available: false, reason: "expired" });
    const issued = {
      kind: "forecast", checkpoint: 10, triggerId: first.state.commandId, candidate: [0.62, 0.38],
      baselines: originalRead.baselines
    };
    expect(opportunity(10, [...first.timeline, issued, ...timeline.slice(first.timeline.length)]))
      .toMatchObject({ status: "issued", p: 0.62 });
    expect(opportunity(10, [...timeline, issued])).toEqual({ status: "missed" });
  });

  it("evaluates Start and 20 each independently when uneven attempts skip 10 each", () => {
    const g = game();
    g.normal();
    for (let i = 0; i < 11; i++) g.miss(b1);
    for (let i = 0; i < 20; i++) g.miss(a2);
    for (let i = 11; i < 20; i++) g.miss(b2);
    const current = read(g.pin());
    const { timeline, state } = current;
    expect(liveBaselines(current, 10)).toEqual({ available: false, reason: "skipped" });
    const atTwenty = liveBaselines(current, 20);
    if (!atTwenty.available) throw new Error(atTwenty.reason);
    const forecast = {
      kind: "forecast", candidate: [0.5, 0.5], baselines: [[0.5, 0.5], [0.5, 0.5]]
    };
    expect(opportunity(0, [timeline[0], {
      ...forecast, checkpoint: 0, triggerId: timeline[0].commandId
    }, ...timeline.slice(1)])).toMatchObject({ status: "issued" });
    expect(opportunity(10, timeline)).toEqual({ status: "skipped" });
    expect(opportunity(20, [...timeline, {
      ...forecast, checkpoint: 20, triggerId: state.commandId,
      baselines: atTwenty.baselines
    }])).toMatchObject({ status: "issued" });
  });

  it("never joins a newer session, different match, stale publication or missing score", () => {
    const g = game();
    g.normal();
    const pin = g.pin();
    g.makes(a1, 1);
    const later = g.pin();
    const bad: GhostLiveInput[] = [
      { ...pin, session: later.session },
      { ...pin, commands: later.commands },
      { ...pin, session: { ...pin.session, tournamentId: id(100) } },
      { ...pin, session: { ...pin.session, matchId: id(101) } },
      { ...pin, projection: { ...pin.projection, projectionVersion: 99 } },
      { ...pin, projection: { ...pin.projection, sessionId: id(102) } },
      { ...pin, projection: { ...pin.projection, sessionVersion: 1 } },
      { ...pin, projection: { ...pin.projection, revisionId } },
      { ...pin, projection: { ...pin.projection, scoreAvailability: "unrecorded" } },
      { ...pin, projection: { ...pin.projection, scores: [] } },
      { ...pin, projection: { ...pin.projection, scores: [
        pin.projection.scores[0], { teamId: a.teamId, score: null }
      ] } },
      { ...pin, projection: { ...pin.projection, scores: [
        pin.projection.scores[0], { teamId: a.teamId, score: 1 }
      ] } }
    ];
    for (const input of bad) expect(readGhostLiveState(input).available).toBe(false);
  });

  it("rejects handoffs, corrected revisions and unsupported historical scores", () => {
    const g = game();
    g.normal();
    g.makes(a1, 1);
    const open = g.pin();
    expect(readGhostLiveState({ ...open, session: { ...open.session, status: "handed_off" } }))
      .toEqual({ available: false, reason: "unsupported_source" });
    g.play({ kind: "finalize" });
    const final = g.pin();
    for (const sourceAdapter of ["operator_correction", "legacy_backfill", "excel_import"] as const) {
      expect(readGhostLiveState({ ...final, projection: {
        ...final.projection, sourceAdapter, revisionId: id(90)
      } })).toEqual({ available: false, reason: "unsupported_source" });
    }
    expect(readGhostLiveState({ ...final, projection: { ...final.projection, revisionId: id(90) } }))
      .toEqual({ available: false, reason: "version_mismatch" });
    expect(readGhostLiveState({ ...final, commands: [], effectiveEvents: [] }).available).toBe(false);
    expect(read(open).state.revisionId).toBeNull();
  });

  it("fails closed for a changed roster, gaps, conflicting duplicates, phase and event mismatches", () => {
    const g = game();
    g.normal();
    g.makes(a2, 1);
    const input = g.pin();
    const { commands, effectiveEvents, history } = input;
    if (!history.available) throw new Error("Expected synthetic roster");
    const changedTeams = history.teams.map(team => ({ ...team,
      players: team.players.map(p => ({ ...p, rosterMembershipId: null }))
    }));
    const receipt = commands[2].receipt;
    const altered = { ...receipt, stateAfterCommand: { ...receipt.stateAfterCommand, phase: null } };
    const invalid: GhostLiveInput[] = [
      { ...input, history: { ...history, teams: changedTeams } },
      { ...input, commands: [commands[0], commands[2]] },
      { ...input, commands: [commands[0], commands[2], commands[1]] },
      { ...input, commands: [...commands, { ...commands[1], occurredAt: "changed" }] },
      { ...input, commands: [...commands.slice(0, 2), { ...commands[2], receipt: altered }] },
      { ...input, effectiveEvents: effectiveEvents.slice(1) },
      { ...input, effectiveEvents: [...effectiveEvents].reverse() },
      { ...input, effectiveEvents: [...effectiveEvents, effectiveEvents[2]] },
      { ...input, effectiveEvents: [...effectiveEvents.slice(0, 2), {
        ...effectiveEvents[2], metadata: { phase: "unknown" }
      }] }
    ];
    for (const bad of invalid) expect(readGhostLiveState(bad).available).toBe(false);
  });
});

describe("liveBaselines with pinned M7 commands", () => {
  it.each([10, 20] as const)("uses the current %i-each shot without seeing a later event", k => {
    const g = game();
    g.normal();
    for (let i = 1; i < k; i++) { g.miss(a1); g.miss(b2); }
    g.play({ kind: "shot", playerId: a2, outcome: "miss", classification: "di" });
    g.play({ kind: "vom", playerId: b2 });
    expect(liveBaselines(read(g.pin()), k)).toEqual({ available: false, reason: "unreached" });
    g.makes(b1, 1);
    const input = g.pin();
    const current = read(input);
    freeze(current);
    const result = liveBaselines(current, k);
    if (!result.available) throw new Error(result.reason);
    expect(result).toMatchObject({
      modelVersion: "ghost-live-lead-v1", checkpoint: k, tournamentId, matchId,
      teamIds: [a.teamId, b.teamId], sessionId, sessionVersion: input.session.version,
      projectionVersion: input.projection.projectionVersion, triggerId: current.state.commandId
    });
    expect(current.state.turn?.teamId).toBe(b.teamId);
    const replay = nativeObservation({ liveBaselines }, current, k);
    expect(replay.observation).toEqual({
      cups: [2, 1], remainingCups: [8, 9], phase: "normal", turnSide: -1, shotInTurn: 1
    });
    expect(replay.baselines).toEqual(result.baselines);
    const [neutral, fixed, fitted] = result.baselines;
    expect(neutral).toEqual([0.5, 0.5]);
    expect(fixed).toEqual([0.6, 0.4]);
    expect(fitted[0]).toBeCloseTo(k === 10 ? 0.6611934358 : 0.6352121103, 9);
    expect(opportunity(k, [...current.timeline, {
      ...result, kind: "forecast", candidate: [0.65, 0.35]
    }])).toMatchObject({ status: "issued", baselines: [0.5, 0.6, fitted[0]] });
    expect(liveBaselines(read({ ...input, commands: [...input.commands, input.commands.at(-1)!] }), k))
      .toEqual(result);
    g.play({ kind: "finalize" });
    expect(liveBaselines(read(g.pin()), k)).toEqual({ available: false, reason: "expired" });
    expect(nativeObservation({ liveBaselines }, read(g.pin()), k).available).toBe(false);
  });

  it("keeps a skipped crossing closed when Undo brings a team back to ten", () => {
    const g = game();
    g.normal();
    for (let i = 0; i < 11; i++) g.miss(a1);
    g.undo();
    for (let i = 0; i < 10; i++) g.miss(b1);
    const current = read(g.pin());
    expect(current.state.attempts).toEqual([10, 10]);
    expect(liveBaselines(current, 10)).toEqual({ available: false, reason: "skipped" });
  });

  it("keeps a cleared rack ineligible through Undo, Redemption and overtime", () => {
    const g = game();
    g.normal();
    g.makes(a1, 9);
    for (let i = 0; i < 10; i++) g.miss(b2);
    g.makes(a2, 1);
    const excluded = { available: false, reason: "unsupported_state" };
    expect(liveBaselines(read(g.pin()), 10)).toEqual(excluded);
    g.undo();
    g.miss(a1);
    const recrossed = read(g.pin());
    expect(recrossed.state.cups).toEqual([9, 0]);
    expect(liveBaselines(recrossed, 10)).toEqual(excluded);
    g.makes(a2, 1);
    g.redemption();
    g.makes(b1, 10);
    g.overtime();
    for (let i = 11; i < 20; i++) g.miss(a1);
    const overtime = read(g.pin());
    expect(overtime.state).toMatchObject({ phase: "overtime", attempts: [20, 20] });
    expect(liveBaselines(overtime, 20)).toEqual(excluded);
  });

  it("rejects an unavailable read, an unsupported checkpoint and an incomplete timeline", () => {
    const g = game();
    const start = g.pin();
    g.normal();
    const current = read(g.pin());
    const stale = readGhostLiveState({ ...start, session: g.pin().session });
    expect(liveBaselines(stale, 10)).toEqual({ available: false, reason: "version_mismatch" });
    expect(liveBaselines(current, 0 as 10)).toEqual({ available: false, reason: "unsupported_checkpoint" });
    expect(liveBaselines({ ...current, timeline: current.timeline.slice(1) }, 10))
      .toEqual({ available: false, reason: "inconsistent_timeline" });
  });
});
