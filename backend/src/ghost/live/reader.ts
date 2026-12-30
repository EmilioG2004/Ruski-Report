import type { buildGhostHistory } from "../history";
import {
  isStableUuid, MatchStatus, ScoreAvailability, ScoringWriterMode, TournamentPlayerId, TournamentTeamId
} from "../../tournament-engine/domain";
import type { MatchRevisionEventInput } from "../../tournament-engine/persistence/contracts";
import type {
  LiveScoringSessionRecord, PersistedLiveScoringReceipt
} from "../../tournament-engine/persistence/live-scoring-contracts";
import {
  applyLiveScoringAction, createLiveScoringState, LiveScoringActionKind,
  LiveScoringReplayCommand, LiveScoringState, LiveScoringTransition, LiveScoringUndoFrame
} from "../../tournament-engine/scoring/live";
import { canonicalJson } from "../../tournament-engine/workbook/canonical-json";

type History = ReturnType<typeof buildGhostHistory>;
type Start = Extract<History, { available: true; mode: "start" }>;
type Pair<T> = readonly [T, T];

/** Internal IDs from the activated match checkpoint, never display names or public keys. */
export interface GhostMatchProjection {
  readonly tournamentId: string;
  readonly matchId: string;
  readonly projectionVersion: number;
  readonly sessionId: string | null;
  readonly sessionVersion: number | null;
  readonly revisionId: string | null;
  readonly sourceAdapter: ScoringWriterMode | "legacy_backfill";
  readonly status: MatchStatus;
  readonly scoreAvailability: ScoreAvailability;
  readonly scores: readonly { readonly teamId: string; readonly score: number | null }[];
}

export interface GhostCommittedCommand extends Pick<LiveScoringReplayCommand, "action" | "occurredAt"> {
  readonly receipt: PersistedLiveScoringReceipt;
}

/**
 * One exact match publication. The caller supplies immutable inputs through
 * the selected command, including commands since voided and their Undo actions.
 * effectiveEvents is readEffectiveLiveScoringEvents(sessionId, sessionVersion)
 * at that same cutoff, so the two histories can be reconciled independently.
 */
export interface GhostLiveInput {
  readonly history: History;
  readonly projection: GhostMatchProjection;
  readonly session: Pick<LiveScoringSessionRecord, "tournamentId" | "matchId" | "sessionId" |
    "version" | "status" | "projectionVersion" | "finalizedRevisionId">;
  readonly commands: readonly GhostCommittedCommand[];
  readonly effectiveEvents: readonly MatchRevisionEventInput[];
}

type UnavailableReason = "unsupported_source" | "unresolved_roster" | "version_mismatch" |
  "missing_score" | "ambiguous_order" | "inconsistent_receipt" | "inconsistent_events" |
  "ambiguous_redemption";

function unavailable(reason: UnavailableReason) {
  return { available: false, reason } as const;
}

function positiveVersion(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}

function validatePin({ projection: p, session: s }: GhostLiveInput, start: Start): UnavailableReason | null {
  if (p.sourceAdapter !== "in_app_live" || s.status === "handed_off" ||
      (p.status !== "in_progress" && p.status !== "final")) return "unsupported_source";
  if (p.tournamentId !== s.tournamentId || p.matchId !== s.matchId ||
      p.tournamentId !== start.tournamentId || p.matchId !== start.matchId ||
      p.sessionId !== s.sessionId || p.sessionId !== start.sessionId ||
      !positiveVersion(s.version) || p.sessionVersion !== s.version ||
      !positiveVersion(p.projectionVersion) || p.projectionVersion !== s.projectionVersion ||
      p.revisionId !== s.finalizedRevisionId ||
      (p.status === "final"
        ? s.status !== "finalized" || !p.revisionId || !isStableUuid(p.revisionId)
        : s.status !== "open" || p.revisionId !== null)) return "version_mismatch";
  if (p.scoreAvailability !== (p.status === "final" ? "complete" : "partial") ||
      p.scores?.length !== 2 || !start.teams.every(team => p.scores.some(score =>
        score.teamId === team.teamId && score.score !== null &&
        Number.isSafeInteger(score.score) && score.score >= 0))) return "missing_score";
  return null;
}

function matchesStart(start: Start, receipt: PersistedLiveScoringReceipt): boolean {
  const roster = receipt.stateAfterCommand.roster;
  return receipt.commandId === start.commandId && receipt.acceptedVersion === start.sessionVersion &&
    receipt.projectionVersion === start.projectionVersion && start.teams.length === 2 &&
    roster?.teams.length === 2 &&
    roster.teams.every(side => {
      const frozen = start.teams.find(t => t.teamId === side.teamId);
      return frozen && frozen.players.length === side.players.length &&
        side.players.every(player => frozen.players.some(p =>
          p.playerId === player.playerId && p.rosterSlot === player.rosterSlot &&
          p.rosterMembershipId === player.rosterMembershipId));
    });
}

function pair<T>(ids: Pair<TournamentTeamId>, value: (id: TournamentTeamId) => T): Pair<T> {
  return [value(ids[0]), value(ids[1])];
}

interface Round {
  // Cumulative official scores when this rack was set. Redemption continues
  // the same rack. Only an observed begin_overtime creates a fresh six cups.
  readonly openingCups: Pair<number>;
  readonly eligible: readonly TournamentPlayerId[] | null;
  readonly lastShooterId: TournamentPlayerId | null;
}

function nextRound(
  previous: Round, kind: LiveScoringActionKind,
  transition: LiveScoringTransition, cups: Pair<number>, ids: Pair<TournamentTeamId>
): Round {
  const { state, canonicalEvent: event } = transition;
  const hint = state.phase?.hintTeamId;
  if (kind === "begin_overtime") return { openingCups: cups, eligible: null, lastShooterId: null };
  const side = hint === ids[0] ? 0 : 1;
  const target = state.phase?.overtimeRound === 0 ? 10 : 6;
  if (kind === "enter_redemption") {
    // M7 honors a manual phase change. Only infer eligible shooters when
    // the selected team still has cups to clear and the other side has none.
    const other = 1 - side;
    const canRedeem = cups[side] - previous.openingCups[side] < target &&
      cups[other] - previous.openingCups[other] >= target;
    const players = state.roster?.teams.find(t => t.teamId === hint)?.players;
    return { ...previous, eligible: canRedeem && players ? players.map(p => p.playerId) : null,
      lastShooterId: null };
  }
  if (event?.type !== "shot_attempt" || !event.playerId) return previous;
  const shooter = event.playerId;
  let eligible = previous.eligible;
  if (state.phase?.kind === "redemption") {
    // Keep the original command in the timeline. A later Undo can restore
    // unambiguous eligibility without rewriting the earlier snapshot.
    if (!hint || event.teamId !== hint || !eligible?.includes(shooter)) {
      return { ...previous, eligible: null, lastShooterId: shooter };
    }
    // Use the actual shooter, even when the scorer overrode the suggestion.
    if (event.shotAttempt?.outcome === "miss") eligible = eligible.filter(id => id !== shooter);
    if (cups[side] - previous.openingCups[side] >= target) eligible = [];
  }
  return { ...previous, eligible, lastShooterId: shooter };
}

function snapshot(
  start: Start, ids: Pair<TournamentTeamId>, command: GhostCommittedCommand,
  state: LiveScoringState, cups: Pair<number>, round: Round, revisionId: string | null
) {
  const { kind, overtimeRound, hintTeamId } = state.phase!;
  const rack = overtimeRound === 0 ? 10 : 6;
  const remaining = (i: 0 | 1) => Math.max(0, rack - (cups[i] - round.openingCups[i]));
  return {
    tournamentId: start.tournamentId, matchId: start.matchId, teamIds: ids,
    commandId: command.receipt.commandId, kind: command.action.kind,
    projectionVersion: command.receipt.projectionVersion,
    sessionId: state.sessionId, sessionVersion: state.version,
    revisionId: state.status === "final" ? revisionId : null,
    status: state.status, scoreAvailability: state.scoreAvailability,
    phase: kind, overtimeRound, phaseOpeningTeamId: hintTeamId,
    resolvedRoster: true, orderKnown: kind !== "redemption" || round.eligible !== null,
    cups,
    attempts: pair(ids, id =>
      state.result.reduction.teams.find(t => t.teamId === id)?.totals.attempts ?? 0),
    // Each value is how many opposing cups that side has left to clear.
    remainingCups: [remaining(0), remaining(1)] as const,
    turn: state.turn && { ...state.turn }, lastShooterId: round.lastShooterId,
    suggestedPlayerId: state.suggestedPlayerId,
    redemptionEligiblePlayerIds: round.eligible,
    winnerTeamId: state.result.winnerTeamId
  } as const;
}

export type GhostLiveSnapshot = ReturnType<typeof snapshot>;
export type GhostLiveRead = ReturnType<typeof unavailable> | {
  readonly available: true;
  readonly state: GhostLiveSnapshot;
  readonly timeline: readonly GhostLiveSnapshot[];
};

/**
 * Pure, post-commit replay. The M7 state machine alone decides scoring,
 * phase transitions, turn boundaries, suggestions, Undo and finality.
 * No command can issue a forecast or modify a stored state here.
 */
export function readGhostLiveState(input: GhostLiveInput): GhostLiveRead {
  const { history, projection, session, commands, effectiveEvents } = input;
  if (!history.available) return unavailable("unresolved_roster");
  if (history.mode !== "start") return unavailable("unsupported_source");
  const reason = validatePin(input, history);
  if (reason) return unavailable(reason);

  const [a, b] = history.teams.map(t => t.teamId).sort();
  const ids: Pair<TournamentTeamId> = [a, b];
  const timeline: GhostLiveSnapshot[] = [];
  const accepted = new Map<string, GhostCommittedCommand>();
  const frames = new Map<number, LiveScoringUndoFrame>();
  const effective = new Map<number, MatchRevisionEventInput>();
  const rounds: Round[] = [{ openingCups: [0, 0], lastShooterId: null, eligible: null }];
  let state = createLiveScoringState(session.sessionId);
  let previousProjection = 0;

  for (const command of commands) {
    const { receipt, action, occurredAt } = command;
    const { commandId, acceptedVersion, projectionVersion, stateAfterCommand } = receipt;
    const duplicate = accepted.get(commandId);
    if (duplicate) {
      if (canonicalJson(duplicate) !== canonicalJson(command)) return unavailable("ambiguous_order");
      continue;
    }
    if (stateAfterCommand.sessionId !== session.sessionId ||
        stateAfterCommand.version !== acceptedVersion || acceptedVersion > session.version ||
        !positiveVersion(projectionVersion) || projectionVersion > projection.projectionVersion) {
      return unavailable("version_mismatch");
    }
    if (acceptedVersion !== state.version + 1 || projectionVersion <= previousProjection) {
      return unavailable("ambiguous_order");
    }
    if (state.version === 0 && (action.kind !== "start" || !matchesStart(history, receipt))) {
      return unavailable("unresolved_roster");
    }
    let transition: LiveScoringTransition;
    try {
      transition = applyLiveScoringAction({
        state, commandId, action, expectedVersion: state.version, occurredAt,
        startRoster: action.kind === "start" ? stateAfterCommand.roster ?? undefined : undefined,
        targetUndoFrame: action.kind === "undo" ? frames.get(action.targetSequence) : undefined
      });
    } catch {
      return unavailable("inconsistent_receipt");
    }
    state = transition.state;
    if (!state.phase || canonicalJson(state) !== canonicalJson(stateAfterCommand)) {
      return unavailable("inconsistent_receipt");
    }
    if (transition.undoFrame) frames.set(acceptedVersion, transition.undoFrame);
    if (transition.canonicalEvent) effective.set(acceptedVersion, transition.canonicalEvent);
    if (transition.voidInstruction) effective.delete(transition.voidInstruction.targetSequence);

    // Scores come from a verified canonical receipt, never from zero defaults.
    const cups = pair(ids, id => state.result.scores.find(s => s.teamId === id)!.score);
    const round = action.kind === "undo" ? rounds[action.targetSequence - 1] :
      nextRound(rounds[state.version - 1], action.kind, transition, cups, ids);
    rounds.push(round);
    timeline.push(snapshot(history, ids, command, state, cups, round, projection.revisionId));
    previousProjection = projectionVersion;
    accepted.set(commandId, command);
  }

  const latest = timeline.at(-1);
  if (!latest || state.version !== session.version || previousProjection !== projection.projectionVersion ||
      state.status !== projection.status || state.scoreAvailability !== projection.scoreAvailability ||
      !state.result.scores.every(s => projection.scores.some(p =>
        p.teamId === s.teamId && p.score === s.score))) return unavailable("version_mismatch");
  if (canonicalJson([...effective.values()]) !== canonicalJson(effectiveEvents)) {
    return unavailable("inconsistent_events");
  }
  if (!latest.orderKnown) return unavailable("ambiguous_redemption");
  return { available: true, state: latest, timeline };
}
