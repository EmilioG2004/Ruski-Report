import { setImmediate as defer } from "node:timers/promises";
import { isStableUuid } from "../../tournament-engine/domain";
import { liveBaselines, LIVE_BASELINE } from "../live/baseline";
import { GhostLiveInput, GhostLiveRead, GhostLiveSnapshot, readGhostLiveState } from "../live/reader";
import { pregameAtStart } from "../pregame";

type Pair<T> = readonly [T, T];
type Checkpoint = 0 | 10 | 20;
type Read = Extract<GhostLiveRead, { available: true }>;
type Start = Extract<GhostLiveInput["history"], { mode: "start" }>;

export interface PilotOptions {
  readonly enabled?: boolean;
  readonly tournamentId: string;
  readonly matchId: string;
  /** Test seam for slow or failed work. Runs before the final freshness check. */
  readonly beforeIssue?: () => Promise<void>;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

export interface PilotOutcome {
  readonly status: string;
  readonly scoreAvailability: string;
  readonly sameParticipants: boolean;
  readonly winnerTeamId: string | null;
  readonly revisionId: string | null;
}

function freezeStart(history: Start) {
  const { teams: [a, b], shooting, fallback } = pregameAtStart(history);
  const attempts = (team: typeof a) => team.players.reduce((n, p) => n + p.attempts, 0);
  return {
    rosterReference: history.commandId,
    featureCutoff: history.startOrder,
    poolBefore: history.poolBefore,
    historyAttempts: [attempts(a), attempts(b)] as const,
    coverage: { fallback, cohorts: [a.cohort, b.cohort], uncertain: [a.uncertain, b.uncertain] },
    shooting
  } as const;
}

type FrozenStart = ReturnType<typeof freezeStart>;

interface Estimate extends Omit<FrozenStart, "shooting"> {
  readonly tournamentId: string;
  readonly matchId: string;
  readonly sessionId: string;
  readonly sessionVersion: number;
  readonly projectionVersion: number;
  readonly revisionId: null;
  readonly teamIds: Pair<string>;
  readonly checkpoint: Checkpoint;
  readonly triggerId: string;
  readonly sourceEventId: string;
  readonly protocolVersion: string;
  readonly modelVersion: string;
  readonly probabilities: Pair<number>;
  readonly baselines: readonly Pair<number>[];
  readonly candidate: null;
}

export interface Forecast extends Estimate {
  readonly scope: "synthetic";
  readonly issuedAt: string;
}

function estimate(input: GhostLiveInput, read: Read, start: FrozenStart): Estimate | null {
  const { state } = read;
  if (state.status !== "in_progress" || state.scoreAvailability !== "partial" ||
      state.revisionId !== null || read.timeline[0]?.commandId !== start.rosterReference) return null;
  const checkpoint = state.kind === "start" ? 0 : state.attempts[0];
  const { shooting, ...frozen } = start;
  let baselines: readonly Pair<number>[];
  if (checkpoint === 0 && state.kind === "start") {
    baselines = [[0.5, 0.5], [shooting, 1 - shooting]];
  } else if (checkpoint === 10 || checkpoint === 20) {
    const live = liveBaselines(read, checkpoint);
    if (!live.available) return null;
    baselines = live.baselines;
  } else return null;
  const event = input.effectiveEvents.find(e => e.sequence === state.sessionVersion);
  if (!event) return null;
  return {
    ...frozen,
    tournamentId: state.tournamentId, matchId: state.matchId, teamIds: state.teamIds,
    sessionId: state.sessionId, sessionVersion: state.sessionVersion,
    projectionVersion: state.projectionVersion, revisionId: null,
    checkpoint, triggerId: state.commandId, sourceEventId: event.id,
    protocolVersion: LIVE_BASELINE.protocol,
    modelVersion: checkpoint === 0 ? "ghost-pregame-neutral-v1" : LIVE_BASELINE.version,
    // Display one comparator for rehearsal only. There is no registered candidate.
    probabilities: baselines[checkpoint === 0 ? 0 : 2], baselines, candidate: null
  };
}

function matches(forecast: Forecast, state: GhostLiveSnapshot): boolean {
  return forecast.triggerId === state.commandId && forecast.sessionId === state.sessionId &&
    forecast.sessionVersion === state.sessionVersion && forecast.projectionVersion === state.projectionVersion &&
    forecast.teamIds.every((id, i) => id === state.teamIds[i]);
}

function resolution(read: Read, outcome: PilotOutcome) {
  const { status, scoreAvailability, sameParticipants, revisionId, winnerTeamId } = outcome;
  const { tournamentId, matchId, sessionId, teamIds } = read.state;
  if (status !== "final" || scoreAvailability !== "complete" || sameParticipants !== true || !winnerTeamId ||
      !revisionId || !isStableUuid(revisionId) || !teamIds.some(id => id === winnerTeamId)) return null;
  return {
    scope: "synthetic", tournamentId, matchId, sessionId,
    rosterReference: read.timeline[0].commandId, revisionId, winnerTeamId,
    y: winnerTeamId === teamIds[0] ? 1 : 0
  } as const;
}

// Reconstruct each opportunity independently from the committed history, even
// when the worker did not see the trigger. An Undo never reopens a crossing.
function audit(read: Read, k: Checkpoint, forecast: Forecast | undefined, outcome: PilotOutcome) {
  const counts = {
    excluded: 0, unavailable: 0, skipped: 0, unreached: 0, eligible: 0,
    missed: 0, issued: 0, scored: 0, unscorable: 0
  };
  const index = k === 0 ? 0 : read.timeline.findIndex(s => s.kind === "shot" &&
    (s.attempts.some(n => n > k) || s.attempts.every(n => n === k)));
  const state = read.timeline[index];
  if (!state) {
    if (["cancelled", "forfeited", "bye"].includes(outcome.status)) counts.excluded++;
    else counts.unreached++;
  } else if (k !== 0 && state.attempts.some(n => n > k)) counts.skipped++;
  else if (k !== 0 && !liveBaselines({
    available: true, state, timeline: read.timeline.slice(0, index + 1)
  }, k).available) counts.unavailable++;
  else {
    counts.eligible++;
    if (!forecast || !matches(forecast, state)) counts.missed++;
    else {
      counts.issued++;
      if (resolution(read, outcome)) counts.scored++;
      else counts.unscorable++;
    }
  }
  return {
    ...counts,
    coverage: counts.eligible ? counts.issued / counts.eligible : null,
    outcomeCompleteness: counts.issued ? counts.scored / counts.issued : null
  };
}

/**
 * One disposable, synthetic match. Only the private rehearsal adapter holds
 * this capability. Nothing is registered with Nest, written to disk or logged.
 * The owner supplies immutable committed pins and a synchronous authoritative
 * head check in the same process. Never await submit on the scoring path.
 */
export class SyntheticGhostPilot {
  #scope: PilotOptions | null = null;
  #expiresAt = 0;
  #timer?: NodeJS.Timeout;
  #invalidated = false;
  #latestProjection = 0;
  #startPin?: string;
  #current?: () => boolean;
  #frozen?: FrozenStart;
  #issued = new Map<Checkpoint, Forecast>();

  constructor(options: PilotOptions) {
    const ttl = options.ttlMs ?? 60 * 60 * 1000;
    if (process.env.NODE_ENV === "production" || options.enabled !== true || !Number.isSafeInteger(ttl) || ttl <= 0 ||
        !isStableUuid(options.tournamentId) || !isStableUuid(options.matchId)) return;
    const duration = Math.min(ttl, 24 * 60 * 60 * 1000);
    this.#scope = { ...options };
    this.#expiresAt = (options.now ?? Date.now)() + duration;
    this.#timer = setTimeout(() => this.close(), duration).unref();
  }

  #allowed(input: GhostLiveInput): boolean {
    if (this.#scope && !((this.#scope.now ?? Date.now)() < this.#expiresAt)) this.close();
    return this.#scope !== null && this.#scope.tournamentId === input?.projection?.tournamentId &&
      this.#scope.matchId === input.projection.matchId && input.history?.available && input.history.mode === "start";
  }

  // Pin the very first committed Start, even if its worker does not finish
  // before the opener. Another session can never inherit a match's entries.
  #sameStart(input: GhostLiveInput, bind = false): boolean {
    const { history } = input;
    if (!history.available || history.mode !== "start") return false;
    const key = JSON.stringify([history.sessionId, history.commandId, history.projectionVersion,
      history.startOrder, history.poolBefore]);
    if (bind) this.#startPin ??= key;
    return !this.#startPin || this.#startPin === key;
  }

  async submit(input: GhostLiveInput, isCurrent: () => boolean): Promise<void> {
    try {
      if (!this.#allowed(input) || this.#invalidated) return;
      const { projectionVersion } = input.projection;
      if (!this.#sameStart(input, true) || input.session.status === "handed_off" ||
          input.projection.sourceAdapter !== "in_app_live") return this.invalidate();
      // Invalidate the visible result immediately. All replay and model work
      // is deferred until after control returns to the scoring caller.
      if (!Number.isSafeInteger(projectionVersion) || projectionVersion < this.#latestProjection) return;
      if (projectionVersion > this.#latestProjection) this.#current = undefined;
      this.#latestProjection = projectionVersion;
      await defer();
      if (this.#invalidated || !this.#allowed(input) || this.#latestProjection !== projectionVersion) return;
      const { history } = input;
      if (!history.available || history.mode !== "start") return;
      const read = readGhostLiveState(input);
      if (!read.available) return;
      // The supplied history always comes from the original accepted Start,
      // even when recovering with the first worker callback at a later head.
      this.#frozen ??= freezeStart(history);
      const draft = estimate(input, read, this.#frozen);
      if (!draft || this.#issued.has(draft.checkpoint)) return;
      await this.#scope?.beforeIssue?.();
      // No await between the source's head check and the first insertion.
      const issuedAt = new Date((this.#scope?.now ?? Date.now)()).toISOString();
      if (!this.#allowed(input) || this.#invalidated || this.#latestProjection !== projectionVersion ||
          this.#issued.has(draft.checkpoint) || isCurrent() !== true) return;
      this.#issued.set(draft.checkpoint, { ...draft, issuedAt, scope: "synthetic" });
      // Capture only the adapter's generation check, never the source pin.
      this.#current = isCurrent;
    } catch {
      // A worker failure leaves a miss in the independent receipt audit.
    }
  }

  preview(input: GhostLiveInput): Forecast | null {
    try {
      if (!this.#allowed(input) || this.#invalidated || !this.#sameStart(input) ||
          this.#latestProjection !== input.projection.projectionVersion || this.#current?.() !== true) return null;
      const read = readGhostLiveState(input);
      if (!read.available) return null;
      for (const issued of this.#issued.values()) {
        if (matches(issued, read.state)) return structuredClone(issued);
      }
    } catch {
      // A missing or failed head check must hide any previously visible estimate.
      return null;
    }
    return null;
  }

  /** Recomputations never write to the issue log or reopen a boundary. */
  replay(input: GhostLiveInput) {
    if (!this.#allowed(input) || !this.#sameStart(input) ||
        !input.history.available || input.history.mode !== "start") return null;
    const read = readGhostLiveState(input);
    if (!read.available) return null;
    const draft = estimate(input, read, freezeStart(input.history));
    return draft && { ...draft, scope: "replay" as const, issuedAt: null };
  }

  /** Operator-only linkage. The final revision never enters an issued bundle. */
  resolution(input: GhostLiveInput, outcome?: PilotOutcome) {
    if (!this.#allowed(input) || !this.#sameStart(input)) return null;
    const read = readGhostLiveState(input);
    if (!read.available) return null;
    return resolution(read, outcome ?? { ...read.state, sameParticipants: true });
  }

  /** Join the separate final revision or its audited correction at read time. */
  report(input: GhostLiveInput, outcome?: PilotOutcome) {
    if (!this.#allowed(input) || !this.#sameStart(input)) return null;
    const read = readGhostLiveState(input);
    if (!read.available) return null;
    const resolved = outcome ?? { ...read.state, sameParticipants: true };
    const at = (k: Checkpoint) => audit(read, k, this.#issued.get(k), resolved);
    return { scope: "synthetic" as const, checkpoints: { 0: at(0), 10: at(10), 20: at(20) } };
  }

  /** Call on an external correction, handoff, cancellation or roster change. */
  invalidate(): void {
    this.#invalidated = true;
    this.#current = undefined;
  }

  close(): void {
    this.invalidate();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#issued.clear();
    this.#frozen = undefined;
    this.#startPin = undefined;
    this.#scope = null;
  }
}
