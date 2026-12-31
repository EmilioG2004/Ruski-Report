import { parseStableUuid } from "../../tournament-engine/domain";
import type { MatchRevisionEventInput } from "../../tournament-engine/persistence/contracts";
import { applyLiveScoringAction, createLiveScoringState, LiveScoringUndoFrame } from "../../tournament-engine/scoring/live";
import type { LiveScoringAction } from "../../tournament-engine/scoring/live-action";
import { buildGhostHistory } from "../history";
import { GhostCommittedCommand, GhostLiveInput } from "../live/reader";
import { SyntheticGhostPilot } from "./index";

const id = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const tournamentId = parseStableUuid(id(1), "tournament");
const matchId = parseStableUuid(id(2), "match");
const sessionId = id(3);
const enabled = { enabled: true, tournamentId, matchId };
const current = () => true;

function side(n: number, side: 1 | 2) {
  return {
    side, teamId: parseStableUuid(id(n), "tournament_team"), displayName: "Synthetic side",
    players: [1, 2].map(rosterSlot => ({
      playerId: parseStableUuid(id(n + rosterSlot), "tournament_player"),
      rosterMembershipId: parseStableUuid(id(n + rosterSlot + 100), "roster_membership"),
      rosterSlot, displayName: "Synthetic participant"
    }))
  };
}
const a = side(10, 2), b = side(20, 1);

function syntheticGame(liveSessionId = sessionId, commandBase = 2000) {
  let state = createLiveScoringState(liveSessionId);
  const commands: GhostCommittedCommand[] = [];
  const events = new Map<number, MatchRevisionEventInput>();
  const undo = new Map<number, LiveScoringUndoFrame>();
  function play(action: LiveScoringAction) {
    const commandId = id(commandBase + state.version);
    const occurredAt = new Date(1000 * state.version).toISOString();
    const next = applyLiveScoringAction({
      action, state, commandId, expectedVersion: state.version, occurredAt,
      startRoster: action.kind === "start" ? { teams: [b, a] } : undefined,
      targetUndoFrame: action.kind === "undo" ? undo.get(action.targetSequence) : undefined
    });
    state = next.state;
    commands.push({ action, occurredAt, receipt: {
      commandId, acceptedVersion: state.version, projectionVersion: state.version * 3, stateAfterCommand: state
    } });
    if (next.undoFrame) undo.set(state.version, next.undoFrame);
    if (next.canonicalEvent) events.set(state.version, next.canonicalEvent);
    if (next.voidInstruction) events.delete(next.voidInstruction.targetSequence);
  }
  play({ kind: "start" });
  const history = buildGhostHistory({
    tournamentId, matchId, poolBefore: 2, startOrder: 5, identities: [],
    target: { kind: "start", receipt: commands[0].receipt },
    history: [{
      tournamentId, matchId: parseStableUuid(id(7), "match"), stage: "pod_play", commitOrder: 3,
      revision: { id: parseStableUuid(id(8), "match_revision"), revisionNumber: 1,
        sourceAdapter: "in_app_live", status: "final", scoreAvailability: "complete" },
      attemptSource: "canonical", teams: [side(30, 1), a],
      events: a.players.map(({ playerId }, index) => ({
        id: parseStableUuid(id(400 + index), "scoring_event"), type: "shot_attempt",
        teamId: a.teamId, playerId, sequence: index + 1, shotAttempt: { outcome: "make", cupDelta: 1 }
      }))
    }]
  });
  function pin(): GhostLiveInput {
    const scope = { tournamentId, matchId, sessionId: liveSessionId, projectionVersion: state.version * 3 };
    const final = state.status === "final";
    const revisionId = final ? id(4) : null;
    return {
      history, commands: [...commands], effectiveEvents: [...events.values()],
      session: { ...scope, version: state.version, status: final ? "finalized" : "open",
        finalizedRevisionId: revisionId },
      projection: { ...scope, revisionId, sessionVersion: state.version, sourceAdapter: "in_app_live",
        status: state.status, scores: state.result.scores, scoreAvailability: state.scoreAvailability }
    };
  }
  function shot(side: typeof a, make = false) {
    play({ kind: "shot", playerId: side.players[0].playerId, outcome: make ? "make" : "miss" });
  }
  return {
    pin, play, shot, normal: () => play({ kind: "begin_normal", teamId: a.teamId }),
    undo: () => play({ kind: "undo", targetSequence: state.undoTargetSequence! }),
    ten: () => { for (let n = 0; n < 10; n++) { shot(a, n === 0); shot(b); } }
  };
}

describe("synthetic post-commit pilot", () => {
  it("cannot opt in from a production process", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, NODE_ENV: "production" });
    try {
      const input = syntheticGame().pin();
      const pilot = new SyntheticGhostPilot(enabled);
      await pilot.submit(input, current);
      expect(pilot.preview(input)).toBeNull();
      expect(pilot.report(input)).toBeNull();
    } finally {
      env.restore();
    }
  });

  it("stays disabled without opt-in, excludes other scopes and leaves scoring inputs unchanged", async () => {
    const input = syntheticGame().pin();
    const original = JSON.stringify(input);
    const worker = jest.fn();
    for (const opts of [{ tournamentId, matchId }, { ...enabled, tournamentId: id(6) },
      { ...enabled, matchId: id(7) }, { ...enabled, ttlMs: 0 }]) {
      const pilot = new SyntheticGhostPilot({ ...opts, beforeIssue: worker });
      await pilot.submit(input, current);
      expect(pilot.preview(input)).toBeNull();
      expect(pilot.report(input)).toBeNull();
      expect(pilot.replay(input)).toBeNull();
      pilot.close();
    }
    expect(worker).not.toHaveBeenCalled();
    expect(JSON.stringify(input)).toBe(original);
  });

  it("retains one compact bundle per trigger, independent from replay and later outcome changes", async () => {
    const game = syntheticGame();
    let now = 5000;
    const pilot = new SyntheticGhostPilot({ ...enabled, now: () => now });
    const start = game.pin();
    await Promise.all([pilot.submit(start, current), pilot.submit(start, current)]);
    const result = pilot.preview(start)!;
    expect(result).toMatchObject({
      scope: "synthetic", tournamentId, matchId, teamIds: [a.teamId, b.teamId],
      sessionId, sessionVersion: 1, projectionVersion: 3, checkpoint: 0, candidate: null,
      triggerId: start.commands[0].receipt.commandId, sourceEventId: start.effectiveEvents[0].id,
      issuedAt: new Date(now).toISOString(), protocolVersion: "ghost-eval-v1",
      modelVersion: "ghost-pregame-neutral-v1", probabilities: [0.5, 0.5],
      featureCutoff: 5, poolBefore: 2, historyAttempts: [2, 0], revisionId: null,
      baselines: [[0.5, 0.5], [0.6, 0.4]], coverage: { cohorts: ["returning_pair", "newcomers"] }
    });
    expect(JSON.stringify(result)).not.toMatch(/Synthetic participant|Synthetic side|playerId|membershipId|receipt|stateAfterCommand/i);
    now += 100;
    await pilot.submit(start, current);
    expect(pilot.preview(start)).toEqual(result);
    expect(pilot.replay(start)).toMatchObject({ scope: "replay", issuedAt: null });
    expect(pilot.resolution(start)).toBeNull();
    expect(pilot.preview(start)).toEqual(result);
    game.normal();
    await pilot.submit(game.pin(), current);
    expect(pilot.preview(start)).toBeNull();
    expect(pilot.preview(game.pin())).toBeNull();
    for (const k of [10, 20] as const) {
      game.ten();
      const input = game.pin();
      await pilot.submit(input, current);
      const issued = pilot.preview(input)!;
      expect(issued).toMatchObject({
        checkpoint: k, modelVersion: "ghost-live-lead-v1", historyAttempts: [2, 0],
        sessionVersion: k * 2 + 2, projectionVersion: (k * 2 + 2) * 3, revisionId: null
      });
      expect(issued.probabilities).toEqual(issued.baselines[2]);
      expect(issued.baselines.slice(0, 2)).toEqual([[0.5, 0.5], [0.6, 0.4]]);
      expect(issued.probabilities[0] + issued.probabilities[1]).toBe(1);
    }
    game.play({ kind: "finalize" });
    const final = game.pin();
    await pilot.submit(final, current);
    expect(pilot.preview(final)).toBeNull();
    pilot.invalidate();
    const report = pilot.report(final)!;
    for (const item of Object.values(report.checkpoints)) {
      expect(item).toMatchObject({ eligible: 1, issued: 1, scored: 1, missed: 0, unscorable: 0, coverage: 1 });
    }
    expect(JSON.stringify(report)).not.toContain("00000000-");
    const corrected = { status: "final", scoreAvailability: "complete", sameParticipants: true,
      winnerTeamId: b.teamId, revisionId: id(70) };
    expect(pilot.resolution(final)).toMatchObject({
      tournamentId, matchId, sessionId, rosterReference: result.triggerId,
      revisionId: id(4), winnerTeamId: a.teamId, y: 1
    });
    expect(pilot.resolution(final, corrected)).toMatchObject({
      rosterReference: result.triggerId, revisionId: id(70), winnerTeamId: b.teamId, y: 0
    });
    expect(pilot.resolution(final)?.revisionId).toBe(id(4));
    expect(result.revisionId).toBeNull();
    expect(pilot.report(final, corrected)).toEqual(report);
    for (const change of [{ status: "forfeited" }, { revisionId: null }, { sameParticipants: false },
      { winnerTeamId: id(80) }, { scoreAvailability: "unrecorded" }]) {
      expect(pilot.report(final, { ...corrected, ...change })?.checkpoints[10])
        .toMatchObject({ issued: 1, unscorable: 1, scored: 0, missed: 0, outcomeCompleteness: 0 });
      expect(pilot.resolution(final, { ...corrected, ...change })).toBeNull();
    }
    pilot.close();
    expect(pilot.report(final)).toBeNull();
    expect(pilot.resolution(final)).toBeNull();
  });

  it("expires stale heads during worker downtime and refuses a second Start on the same match", async () => {
    const pilot = new SyntheticGhostPilot(enabled);
    const game = syntheticGame();
    const start = game.pin();
    let generation = 1;
    await pilot.submit(start, () => generation === 1);
    expect(pilot.preview(start)?.checkpoint).toBe(0);
    game.normal();
    generation++;
    // No submit at all for the new head. A stale reader must still see nothing.
    expect(pilot.preview(start)).toBeNull();
    game.ten();
    const input = game.pin();
    const newStart = syntheticGame(id(500), 3000).pin();
    await pilot.submit(newStart, current);
    expect(pilot.report(newStart)).toBeNull();
    await pilot.submit(input, current);
    expect(pilot.preview(input)).toBeNull();
    const report = pilot.report(input)!;
    expect(report.checkpoints[0].issued).toBe(1);
    expect(report.checkpoints[10].missed).toBe(1);
    pilot.close();
  });

  it("reconciles downtime, failed jobs and skips from receipts without backfilling", async () => {
    const game = syntheticGame();
    const pilot = new SyntheticGhostPilot({ ...enabled, beforeIssue: async () => { throw Error("offline"); } });
    game.normal();
    for (let n = 0; n < 11; n++) game.shot(a);
    for (let n = 0; n < 20; n++) game.shot(b);
    for (let n = 11; n < 20; n++) game.shot(a, n === 11);
    const twenty = game.pin();
    await expect(pilot.submit(twenty, current)).resolves.toBeUndefined();
    expect(pilot.preview(twenty)).toBeNull();
    expect(pilot.replay(twenty)?.checkpoint).toBe(20);
    const counts = pilot.report(twenty)!.checkpoints;
    expect(counts[0]).toMatchObject({ eligible: 1, missed: 1, coverage: 0 });
    expect(counts[10]).toMatchObject({ skipped: 1, eligible: 0, coverage: null });
    expect(counts[20]).toMatchObject({ eligible: 1, issued: 0, missed: 1 });
    pilot.close();
  });

  it("keeps an issued forecast through Undo while hiding it and blocking a recrossing", async () => {
    const game = syntheticGame();
    const pilot = new SyntheticGhostPilot(enabled);
    game.normal();
    game.ten();
    const beforeUndo = game.pin();
    await pilot.submit(beforeUndo, current);
    expect(pilot.preview(beforeUndo)?.checkpoint).toBe(10);
    game.undo();
    const afterUndo = game.pin();
    await pilot.submit(afterUndo, current);
    expect(pilot.preview(afterUndo)).toBeNull();
    game.shot(b, true);
    const fresh = game.pin();
    await pilot.submit(fresh, current);
    expect(pilot.preview(fresh)).toBeNull();
    expect(pilot.preview(beforeUndo)).toBeNull();
    expect(pilot.report(fresh)?.checkpoints[10]).toMatchObject({ issued: 1, missed: 0 });
    pilot.close();
  });

  it.each(["handoff", "undo", "stale", "close"])("discards pending work after %s", async reason => {
    const game = syntheticGame();
    game.normal();
    game.ten();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pilot = new SyntheticGhostPilot({ ...enabled, beforeIssue: () => { entered(); return wait; } });
    const input = game.pin();
    let fresh = true;
    const pending = pilot.submit(input, () => fresh);
    expect(pilot.preview(input)).toBeNull();
    await started;
    if (reason === "handoff") pilot.invalidate();
    if (reason === "close") pilot.close();
    if (reason === "stale") fresh = false;
    if (reason === "undo") {
      game.undo();
      await pilot.submit(game.pin(), current);
    }
    release();
    await pending;
    expect(pilot.preview(input)).toBeNull();
    if (reason !== "close") expect(pilot.report(game.pin())?.checkpoints[10].missed).toBe(1);
    pilot.close();
  });

  it("expires memory-only access and separates unreached from excluded", async () => {
    let now = 0;
    const pilot = new SyntheticGhostPilot({ ...enabled, now: () => now, ttlMs: 60_000 });
    const input = syntheticGame().pin();
    await pilot.submit(input, current);
    expect(pilot.preview(input)).not.toBeNull();
    expect(pilot.report(input)?.checkpoints[10].unreached).toBe(1);
    expect(pilot.report(input, { status: "cancelled", scoreAvailability: "not_applicable",
      sameParticipants: true, winnerTeamId: null, revisionId: null })?.checkpoints[10].excluded).toBe(1);
    now = 60_000;
    expect(pilot.preview(input)).toBeNull();
    expect(pilot.report(input)).toBeNull();
    expect(pilot.replay(input)).toBeNull();
  });
});
