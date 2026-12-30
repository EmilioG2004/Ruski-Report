import {
  isStableUuid,
  parseStableUuid,
  RosterMembershipId,
  ScoringEventId,
  TournamentPlayerId,
  TournamentTeamId
} from "../../domain";
import { MatchRevisionEventInput } from "../../persistence/contracts";
import { createUuidV5 } from "../../scheduling/uuid-v5";
import {
  canonicalRuskiCupDelta,
  reduceCanonicalRuskiEvents
} from "../canonical-event.reducer";
import {
  CanonicalRuskiEventReduction,
  CanonicalRuskiScoringTotals
} from "../contracts";
import type { LiveScoringAction } from "../live-action";
import {
  ApplyLiveScoringCommandInput,
  LiveScoringActionKind,
  LiveScoringFrozenRoster,
  LiveScoringPhase,
  LiveScoringReplayCommand,
  LiveScoringReplayResult,
  LiveScoringResultState,
  LiveScoringRosterPlayer,
  LiveScoringRosterTeam,
  LiveScoringStartRoster,
  LiveScoringState,
  LiveScoringStateError,
  LiveScoringTeamScore,
  LiveScoringTransition,
  LiveScoringTurn,
  LiveScoringUndoFrame,
  LiveScoringUndoableActionKind
} from "./contracts";

const EMPTY_TOTALS: CanonicalRuskiScoringTotals = Object.freeze({
  attempts: 0,
  makes: 0,
  misses: 0,
  shootingPercentage: null,
  splashOuts: 0,
  guys: 0,
  tris: 0,
  dis: 0,
  voms: 0,
  cupsScored: 0
});

// Final revision storage uses SMALLINT for this ordinal. Continuing the same
// real-world team turn opens another canonical turn instead of imposing a row
// cap on pathological manual entry.
export const MAX_SHOTS_PER_CANONICAL_TURN = 32_767;

interface IndexedPlayer {
  readonly team: LiveScoringRosterTeam;
  readonly player: LiveScoringRosterPlayer;
}

interface RosterIndex {
  readonly teamsById: ReadonlyMap<TournamentTeamId, LiveScoringRosterTeam>;
  readonly playersById: ReadonlyMap<TournamentPlayerId, IndexedPlayer>;
}

interface TransitionParts {
  readonly state: LiveScoringState;
  readonly event: MatchRevisionEventInput | null;
  readonly undoFrame: LiveScoringUndoFrame | null;
  readonly voidInstruction: LiveScoringTransition["voidInstruction"];
}

export function createLiveScoringState(sessionId: string): LiveScoringState {
  if (!isStableUuid(sessionId)) {
    invalid("A live scoring session requires a non-nil UUID.");
  }
  return {
    sessionId: sessionId.toLowerCase(),
    version: 0,
    status: "scheduled",
    scoreAvailability: "not_started",
    roster: null,
    phase: null,
    turn: null,
    lastTurnNumber: 0,
    suggestedPlayerId: null,
    undoTargetSequence: null,
    result: emptyResult()
  };
}

/** Apply one accepted action without replaying prior commands or occurrences. */
export function applyLiveScoringAction(
  input: ApplyLiveScoringCommandInput
): LiveScoringTransition {
  validateEnvelope(input);
  const command = input.commandId === input.commandId.toLowerCase()
    ? input
    : { ...input, commandId: input.commandId.toLowerCase() };
  const sequence = input.state.version + 1;
  if (!Number.isSafeInteger(sequence)) {
    invalid("The live scoring session version is exhausted.");
  }

  const parts = applyAction(command, sequence);
  const state = { ...parts.state, version: sequence };
  return {
    state,
    canonicalEvent: parts.event,
    undoFrame: parts.undoFrame,
    voidInstruction: parts.voidInstruction,
    allowedActions: allowedLiveScoringActions(state)
  };
}

/** Replay only a persisted suffix after a compact checkpoint. */
export function replayLiveScoringFromCheckpoint(
  checkpoint: LiveScoringState,
  commands: readonly LiveScoringReplayCommand[]
): LiveScoringReplayResult {
  let state = checkpoint;
  const transitions: LiveScoringTransition[] = [];
  for (const command of commands) {
    const transition = applyLiveScoringAction({ ...command, state });
    transitions.push(transition);
    state = transition.state;
  }
  return { state, transitions };
}

export function allowedLiveScoringActions(
  state: LiveScoringState
): readonly LiveScoringActionKind[] {
  if (state.status === "scheduled") {
    return ["start"];
  }
  if (state.status === "final") {
    return [];
  }
  if (state.phase?.kind === "guy2guy") {
    return ["begin_normal"];
  }

  const actions: LiveScoringActionKind[] = ["shot", "vom"];
  if (state.phase?.kind === "redemption") {
    actions.push("begin_overtime");
  } else {
    actions.push("enter_redemption");
  }
  if (state.undoTargetSequence !== null) {
    actions.push("undo");
  }
  if (state.result.reduction.match.attempts > 0 && leader(state) !== null) {
    actions.push("finalize");
  }
  return actions;
}

function applyAction(
  input: ApplyLiveScoringCommandInput,
  sequence: number
): TransitionParts {
  if (input.state.status === "final") {
    unavailable("A finalized scorecard cannot accept scorer commands.");
  }

  switch (input.action.kind) {
  case "start":
    return start(input, sequence);
  case "begin_normal":
    return changePhase(input, sequence, "normal");
  case "enter_redemption":
    return changePhase(input, sequence, "redemption");
  case "begin_overtime":
    return changePhase(input, sequence, "overtime");
  case "shot":
  case "vom":
    return score(input, sequence, input.action);
  case "undo":
    return undo(input, sequence);
  case "finalize":
    return finalize(input);
  }
}

function start(
  input: ApplyLiveScoringCommandInput,
  sequence: number
): TransitionParts {
  if (input.state.status !== "scheduled" || input.state.phase !== null ||
      input.state.roster !== null) {
    unavailable("Start is available only before the match begins.");
  }
  if (input.startRoster === undefined) {
    invalid("Start requires server-resolved participants and roster membership.");
  }
  const roster = freezeRoster(input.startRoster, input.occurredAt, sequence);
  const phase: LiveScoringPhase = {
    kind: "guy2guy",
    overtimeRound: 0,
    hintTeamId: null
  };
  const event = phaseEvent(input, sequence, null, phase, null);
  return {
    state: {
      ...input.state,
      status: "in_progress",
      scoreAvailability: "partial",
      roster,
      phase,
      result: {
        ...emptyResult(),
        scores: roster.teams.map((team): LiveScoringTeamScore => ({
          teamId: team.teamId,
          score: 0
        }))
      }
    },
    event,
    undoFrame: null,
    voidInstruction: null
  };
}

function changePhase(
  input: ApplyLiveScoringCommandInput,
  sequence: number,
  kind: "normal" | "redemption" | "overtime"
): TransitionParts {
  const roster = requireRoster(input.state);
  const previous = requirePhase(input.state);
  const action = input.action;
  if (action.kind !== "begin_normal" && action.kind !== "enter_redemption" &&
      action.kind !== "begin_overtime") {
    invalid("The phase transition action is inconsistent with its handler.");
  }
  const team = requireTeam(indexRoster(roster), action.teamId);

  if (kind === "normal" && previous.kind !== "guy2guy") {
    unavailable("Normal play begins only from Guy2Guy.");
  }
  if (kind === "redemption" && previous.kind !== "normal" &&
      previous.kind !== "overtime") {
    unavailable("Redemption begins only from normal play or overtime.");
  }
  if (kind === "overtime" && previous.kind !== "redemption") {
    unavailable("Overtime begins only from redemption.");
  }

  const overtimeRound = kind === "overtime"
    ? previous.overtimeRound + 1
    : kind === "normal" ? 0 : previous.overtimeRound;
  if (!Number.isSafeInteger(overtimeRound)) {
    invalid("The overtime round counter is exhausted.");
  }
  const phase: LiveScoringPhase = {
    kind,
    overtimeRound,
    hintTeamId: team.teamId
  };
  const event = phaseEvent(
    input,
    sequence,
    previous,
    phase,
    team.teamId
  );
  const nextState: LiveScoringState = {
    ...input.state,
    phase,
    turn: null,
    suggestedPlayerId: firstPlayer(team).playerId,
    undoTargetSequence: sequence
  };
  return {
    state: nextState,
    event,
    undoFrame: undoFrame(
      input,
      sequence,
      event,
      action.kind
    ),
    voidInstruction: null
  };
}

function score(
  input: ApplyLiveScoringCommandInput,
  sequence: number,
  action: Extract<LiveScoringAction, { kind: "shot" | "vom" }>
): TransitionParts {
  const roster = requireRoster(input.state);
  const phase = requirePhase(input.state);
  if (phase.kind === "guy2guy") {
    unavailable("Opening Guy2Guy attempts are adjudicated outside the scorecard.");
  }
  const index = indexRoster(roster);
  const selected = requirePlayer(index, action.playerId);
  const prior = input.state;

  let event: MatchRevisionEventInput;
  let turn = prior.turn;
  let lastTurnNumber = prior.lastTurnNumber;
  if (action.kind === "vom") {
    event = attributedEvent(input, sequence, selected, phase, "vom");
  } else {
    const nextTurn = shotTurn(prior, phase, selected.team);
    turn = nextTurn;
    lastTurnNumber = nextTurn.turnNumber;
    const classification = action.outcome === "miss"
      ? action.classification
      : undefined;
    event = {
      ...attributedEvent(input, sequence, selected, phase, "shot_attempt"),
      shotAttempt: {
        outcome: action.outcome,
        ...(classification === undefined ? {} : { classification }),
        cupDelta: canonicalRuskiCupDelta(action.outcome, classification),
        phase: phase.kind,
        turnNumber: nextTurn.turnNumber,
        teamTurnOrder: nextTurn.teamTurnOrder,
        shotInTeamTurn: nextTurn.shotInTeamTurn
      }
    };
  }

  const contribution = reduceCanonicalRuskiEvents([event]);
  const reduction = mergeReduction(
    prior.result.reduction,
    contribution,
    1
  );
  const nextState: LiveScoringState = {
    ...prior,
    turn,
    lastTurnNumber,
    suggestedPlayerId: nextSuggestion(
      roster,
      index,
      phase,
      prior.suggestedPlayerId,
      selected.player.playerId,
      action.kind === "vom"
        ? "vom"
        : action.outcome === "make" ? "make" : "miss"
    ),
    undoTargetSequence: sequence,
    result: resultWithReduction(prior.result, roster, reduction)
  };
  return {
    state: nextState,
    event,
    undoFrame: undoFrame(input, sequence, event, action.kind),
    voidInstruction: null
  };
}

function undo(
  input: ApplyLiveScoringCommandInput,
  sequence: number
): TransitionParts {
  if (input.action.kind !== "undo") {
    invalid("The Undo action is inconsistent with its handler.");
  }
  const frame = input.targetUndoFrame;
  if (frame === undefined ||
      input.state.undoTargetSequence !== input.action.targetSequence ||
      frame.targetSequence !== input.action.targetSequence ||
      frame.sessionId !== input.state.sessionId ||
      frame.canonicalEvent.sequence !== frame.targetSequence ||
      frame.canonicalEvent.id !== frame.targetOccurrenceId) {
    unavailable("Undo must load and target the latest effective score or phase action.");
  }
  validateUndoFrame(input.state, frame);
  const roster = requireRoster(input.state);
  const contribution = reduceCanonicalRuskiEvents([frame.canonicalEvent]);
  const reduction = mergeReduction(
    input.state.result.reduction,
    contribution,
    -1
  );
  const state: LiveScoringState = {
    ...input.state,
    phase: frame.restore.phase,
    turn: frame.restore.turn,
    lastTurnNumber: frame.restore.lastTurnNumber,
    suggestedPlayerId: frame.restore.suggestedPlayerId,
    undoTargetSequence: frame.previousUndoTargetSequence,
    result: resultWithReduction(input.state.result, roster, reduction)
  };
  return {
    state,
    event: null,
    undoFrame: null,
    voidInstruction: {
      sequence,
      commandId: input.commandId,
      targetSequence: frame.targetSequence,
      targetCommandId: frame.targetCommandId,
      targetOccurrenceId: frame.targetOccurrenceId,
      occurredAt: input.occurredAt,
      reason: "scorer_undo"
    }
  };
}

function finalize(input: ApplyLiveScoringCommandInput): TransitionParts {
  const phase = requirePhase(input.state);
  if (input.state.status !== "in_progress" || phase.kind === "guy2guy") {
    unavailable("Only an active scored match can be finalized.");
  }
  if (input.state.result.reduction.match.attempts === 0) {
    unavailable("Finalization requires at least one canonical shot attempt.");
  }
  const winnerTeamId = leader(input.state);
  if (winnerTeamId === null) {
    throw new LiveScoringStateError(
      "SCORING_RESULT_TIED",
      "A tied Ruski score cannot be finalized."
    );
  }
  return {
    state: {
      ...input.state,
      status: "final",
      scoreAvailability: "complete",
      suggestedPlayerId: null,
      undoTargetSequence: null,
      result: { ...input.state.result, winnerTeamId }
    },
    event: null,
    undoFrame: null,
    voidInstruction: null
  };
}

function validateEnvelope(input: ApplyLiveScoringCommandInput): void {
  if (!isStableUuid(input.commandId)) {
    invalid("A live scoring command requires a non-nil UUID.");
  }
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0 ||
      input.expectedVersion !== input.state.version) {
    throw new LiveScoringStateError(
      "SCORING_VERSION_STALE",
      `Expected live scoring session version ${input.state.version}.`
    );
  }
  if (!Number.isFinite(Date.parse(input.occurredAt))) {
    invalid("A live scoring command requires a valid occurrence time.");
  }
  if (!isStableUuid(input.state.sessionId) ||
      !Number.isSafeInteger(input.state.version) || input.state.version < 0) {
    invalid("The live scoring checkpoint is invalid.");
  }
}

function validateUndoFrame(
  state: LiveScoringState,
  frame: LiveScoringUndoFrame
): void {
  const expectedEventType: Record<
    LiveScoringUndoableActionKind,
    MatchRevisionEventInput["type"]
  > = {
    begin_normal: "phase_transition",
    enter_redemption: "phase_transition",
    begin_overtime: "phase_transition",
    shot: "shot_attempt",
    vom: "vom"
  };
  if (!isStableUuid(frame.targetCommandId) ||
      frame.targetSequence <= 0 || frame.targetSequence > state.version ||
      (frame.previousUndoTargetSequence !== null &&
        (frame.previousUndoTargetSequence <= 0 ||
         frame.previousUndoTargetSequence >= frame.targetSequence)) ||
      frame.canonicalEvent.type !== expectedEventType[frame.targetActionKind] ||
      frame.targetOccurrenceId !== occurrenceId(
        state.sessionId,
        frame.targetCommandId
      ) ||
      frame.canonicalEvent.sourceReference !== sourceReference(
        frame.targetCommandId
      ) ||
      !Number.isSafeInteger(frame.restore.lastTurnNumber) ||
      frame.restore.lastTurnNumber < 0) {
    invalid("The persisted live scoring Undo frame is invalid.");
  }
}

function phaseEvent(
  input: ApplyLiveScoringCommandInput,
  sequence: number,
  previous: LiveScoringPhase | null,
  next: LiveScoringPhase,
  selectedTeamId: TournamentTeamId | null
): MatchRevisionEventInput {
  return {
    id: occurrenceId(input.state.sessionId, input.commandId),
    sequence,
    type: "phase_transition",
    occurredAt: input.occurredAt,
    sourceReference: sourceReference(input.commandId),
    metadata: {
      contract: "live-scoring-state-v1",
      commandId: input.commandId,
      fromPhase: previous,
      toPhase: next,
      selectedTeamId
    }
  };
}

function attributedEvent(
  input: ApplyLiveScoringCommandInput,
  sequence: number,
  selected: IndexedPlayer,
  phase: LiveScoringPhase,
  type: "shot_attempt" | "vom"
): MatchRevisionEventInput {
  return {
    id: occurrenceId(input.state.sessionId, input.commandId),
    sequence,
    type,
    teamId: selected.team.teamId,
    playerId: selected.player.playerId,
    occurredAt: input.occurredAt,
    sourceReference: sourceReference(input.commandId),
    metadata: {
      contract: "live-scoring-state-v1",
      commandId: input.commandId,
      phase,
      side: selected.team.side,
      rosterMembershipId: selected.player.rosterMembershipId,
      rosterSlot: selected.player.rosterSlot
    }
  };
}

function undoFrame(
  input: ApplyLiveScoringCommandInput,
  sequence: number,
  event: MatchRevisionEventInput,
  actionKind: LiveScoringUndoableActionKind
): LiveScoringUndoFrame {
  return {
    sessionId: input.state.sessionId,
    targetSequence: sequence,
    targetCommandId: input.commandId,
    targetActionKind: actionKind,
    targetOccurrenceId: event.id,
    canonicalEvent: event,
    previousUndoTargetSequence: input.state.undoTargetSequence,
    restore: {
      phase: input.state.phase,
      turn: input.state.turn,
      lastTurnNumber: input.state.lastTurnNumber,
      suggestedPlayerId: input.state.suggestedPlayerId
    }
  };
}

function resultWithReduction(
  current: LiveScoringResultState,
  roster: LiveScoringFrozenRoster,
  reduction: CanonicalRuskiEventReduction
): LiveScoringResultState {
  const totalsByTeam = new Map(reduction.teams.map((team) => [
    team.teamId,
    team.totals.cupsScored
  ]));
  return {
    reduction,
    scores: roster.teams.map((team): LiveScoringTeamScore => ({
      teamId: team.teamId,
      score: totalsByTeam.get(team.teamId) ?? 0
    })),
    winnerTeamId: current.winnerTeamId
  };
}

function mergeReduction(
  current: CanonicalRuskiEventReduction,
  contribution: CanonicalRuskiEventReduction,
  direction: 1 | -1
): CanonicalRuskiEventReduction {
  const teams = mergeSubjectTotals(current.teams, contribution.teams, direction);
  const players = mergePlayerTotals(
    current.players,
    contribution.players,
    direction
  );
  return {
    match: combineTotals(current.match, contribution.match, direction),
    teams,
    players
  };
}

function mergeSubjectTotals(
  current: CanonicalRuskiEventReduction["teams"],
  contribution: CanonicalRuskiEventReduction["teams"],
  direction: 1 | -1
): CanonicalRuskiEventReduction["teams"] {
  const values = new Map(current.map((item) => [item.teamId, item.totals]));
  for (const item of contribution) {
    const totals = combineTotals(
      values.get(item.teamId) ?? EMPTY_TOTALS,
      item.totals,
      direction
    );
    if (hasContribution(totals)) values.set(item.teamId, totals);
    else values.delete(item.teamId);
  }
  return [...values.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([teamId, totals]) => ({ teamId, totals }));
}

function mergePlayerTotals(
  current: CanonicalRuskiEventReduction["players"],
  contribution: CanonicalRuskiEventReduction["players"],
  direction: 1 | -1
): CanonicalRuskiEventReduction["players"] {
  const values = new Map(current.map((item) => [item.playerId, {
    teamId: item.teamId,
    totals: item.totals
  }]));
  for (const item of contribution) {
    const prior = values.get(item.playerId);
    if (prior !== undefined && prior.teamId !== item.teamId) {
      invalid("A live scorer contribution changed a frozen player's team.");
    }
    const totals = combineTotals(
      prior?.totals ?? EMPTY_TOTALS,
      item.totals,
      direction
    );
    if (hasContribution(totals)) {
      values.set(item.playerId, { teamId: item.teamId, totals });
    } else {
      values.delete(item.playerId);
    }
  }
  return [...values.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([playerId, value]) => ({
      playerId,
      teamId: value.teamId,
      totals: value.totals
    }));
}

function combineTotals(
  current: CanonicalRuskiScoringTotals,
  contribution: CanonicalRuskiScoringTotals,
  direction: 1 | -1
): CanonicalRuskiScoringTotals {
  const totals = {
    attempts: current.attempts + direction * contribution.attempts,
    makes: current.makes + direction * contribution.makes,
    misses: current.misses + direction * contribution.misses,
    splashOuts: current.splashOuts + direction * contribution.splashOuts,
    guys: current.guys + direction * contribution.guys,
    tris: current.tris + direction * contribution.tris,
    dis: current.dis + direction * contribution.dis,
    voms: current.voms + direction * contribution.voms,
    cupsScored: current.cupsScored + direction * contribution.cupsScored
  };
  if (Object.values(totals).some((value) => value < 0)) {
    invalid("Undo would make canonical Ruski totals negative.");
  }
  return {
    ...totals,
    shootingPercentage: totals.attempts === 0
      ? null
      : totals.makes / totals.attempts
  };
}

function hasContribution(totals: CanonicalRuskiScoringTotals): boolean {
  return totals.attempts !== 0 || totals.voms !== 0 || totals.cupsScored !== 0;
}

function shotTurn(
  state: LiveScoringState,
  phase: LiveScoringPhase,
  team: LiveScoringRosterTeam
): LiveScoringTurn {
  const phaseKey = `${phase.kind}:${phase.overtimeRound}`;
  if (state.turn !== null && state.turn.teamId === team.teamId &&
      state.turn.phaseKey === phaseKey &&
      state.turn.shotInTeamTurn < MAX_SHOTS_PER_CANONICAL_TURN) {
    return {
      ...state.turn,
      shotInTeamTurn: state.turn.shotInTeamTurn + 1
    };
  }
  return {
    turnNumber: state.lastTurnNumber + 1,
    teamId: team.teamId,
    teamTurnOrder: team.side,
    shotInTeamTurn: 1,
    phaseKey
  };
}

function nextSuggestion(
  roster: LiveScoringFrozenRoster,
  index: RosterIndex,
  phase: LiveScoringPhase,
  currentSuggestion: TournamentPlayerId | null,
  selectedPlayerId: TournamentPlayerId,
  outcome: "make" | "miss" | "vom"
): TournamentPlayerId {
  if (phase.hintTeamId === null) {
    invalid("A scoring phase requires a first-turn hint team.");
  }
  const hintedTeam = requireTeam(index, phase.hintTeamId);
  if (outcome === "vom") {
    return currentSuggestion ?? firstPlayer(hintedTeam).playerId;
  }
  if (phase.kind === "redemption") {
    if (outcome === "make") {
      return currentSuggestion ?? firstPlayer(hintedTeam).playerId;
    }
    const players = orderedPlayers(hintedTeam);
    const currentIndex = players.findIndex((player) =>
      player.playerId === currentSuggestion
    );
    return players[(currentIndex + 1 + players.length) % players.length].playerId;
  }

  const otherTeam = roster.teams.find((team) => team.teamId !== hintedTeam.teamId);
  if (otherTeam === undefined) {
    invalid("Live scoring requires two distinct participant teams.");
  }
  const cycle = [...orderedPlayers(hintedTeam), ...orderedPlayers(otherTeam)];
  const selectedIndex = cycle.findIndex((player) =>
    player.playerId === selectedPlayerId
  );
  if (selectedIndex < 0) {
    invalid("The selected shooter is not part of the frozen roster.");
  }
  return cycle[(selectedIndex + 1) % cycle.length].playerId;
}

function leader(state: LiveScoringState): TournamentTeamId | null {
  if (state.result.scores.length !== 2) return null;
  const first = state.result.scores[0];
  const second = state.result.scores[1];
  if (first === undefined || second === undefined || first.score === second.score) {
    return null;
  }
  return first.score > second.score ? first.teamId : second.teamId;
}

function freezeRoster(
  source: LiveScoringStartRoster,
  frozenAt: string,
  sequence: number
): LiveScoringFrozenRoster {
  indexRoster(source);
  const teams = [...source.teams]
    .sort((left, right) => left.side - right.side)
    .map((team): LiveScoringRosterTeam => ({
      side: team.side,
      teamId: parseStableUuid(team.teamId, "tournament_team"),
      displayName: team.displayName,
      players: orderedPlayers(team).map((player) => ({
        ...player,
        playerId: parseStableUuid(player.playerId, "tournament_player"),
        rosterMembershipId: parseStableUuid(
          player.rosterMembershipId,
          "roster_membership"
        )
      }))
    }));
  if (teams.length !== 2 || teams[0]?.side !== 1 || teams[1]?.side !== 2) {
    invalid("Start requires exactly participant sides one and two.");
  }
  const roster: LiveScoringFrozenRoster = {
    frozenAt,
    frozenAtSequence: sequence,
    teams: [teams[0], teams[1]]
  };
  indexRoster(roster);
  return roster;
}

function indexRoster(roster: LiveScoringStartRoster): RosterIndex {
  const teamsById = new Map<TournamentTeamId, LiveScoringRosterTeam>();
  const playersById = new Map<TournamentPlayerId, IndexedPlayer>();
  const membershipIds = new Set<RosterMembershipId>();
  for (const team of roster.teams) {
    if (!isStableUuid(team.teamId) || team.displayName.trim().length === 0 ||
        teamsById.has(team.teamId) || team.players.length === 0) {
      invalid("Frozen match teams require distinct IDs, names, and players.");
    }
    teamsById.set(team.teamId, team);
    const slots = new Set<number>();
    for (const player of team.players) {
      if (!isStableUuid(player.playerId) ||
          !isStableUuid(player.rosterMembershipId) ||
          player.displayName.trim().length === 0 ||
          !Number.isSafeInteger(player.rosterSlot) || player.rosterSlot <= 0 ||
          slots.has(player.rosterSlot) ||
          playersById.has(player.playerId) ||
          membershipIds.has(player.rosterMembershipId)) {
        invalid("Frozen roster players require distinct stable IDs and slots.");
      }
      slots.add(player.rosterSlot);
      membershipIds.add(player.rosterMembershipId);
      playersById.set(player.playerId, { team, player });
    }
  }
  if (teamsById.size !== 2 || roster.teams[0].side === roster.teams[1].side) {
    invalid("Live scoring requires two distinct participant sides.");
  }
  return { teamsById, playersById };
}

function requireRoster(state: LiveScoringState): LiveScoringFrozenRoster {
  if (state.roster === null) {
    unavailable("Start must freeze participants before scorer actions.");
  }
  return state.roster;
}

function requirePhase(state: LiveScoringState): LiveScoringPhase {
  if (state.phase === null) {
    unavailable("Start must establish a scoring phase first.");
  }
  return state.phase;
}

function requireTeam(
  index: RosterIndex,
  teamId: string
): LiveScoringRosterTeam {
  const team = index.teamsById.get(teamId.toLowerCase() as TournamentTeamId);
  if (team === undefined) {
    unavailable("The selected team is not a frozen match participant.");
  }
  return team;
}

function requirePlayer(index: RosterIndex, playerId: string): IndexedPlayer {
  const player = index.playersById.get(
    playerId.toLowerCase() as TournamentPlayerId
  );
  if (player === undefined) {
    unavailable("The selected shooter is not a frozen match participant.");
  }
  return player;
}

function firstPlayer(team: LiveScoringRosterTeam): LiveScoringRosterPlayer {
  const player = orderedPlayers(team)[0];
  if (player === undefined) {
    invalid("The frozen match team has no player.");
  }
  return player;
}

function orderedPlayers(team: LiveScoringRosterTeam): LiveScoringRosterPlayer[] {
  return [...team.players].sort((left, right) =>
    left.rosterSlot - right.rosterSlot ||
    left.playerId.localeCompare(right.playerId)
  );
}

function occurrenceId(sessionId: string, commandId: string): ScoringEventId {
  return parseStableUuid(
    createUuidV5(sessionId, `live-scoring-occurrence-v1:${commandId}`),
    "scoring_event"
  );
}

function sourceReference(commandId: string): string {
  return `live-command:${commandId}`;
}

function emptyResult(): LiveScoringResultState {
  return {
    reduction: {
      match: EMPTY_TOTALS,
      teams: [],
      players: []
    },
    scores: [],
    winnerTeamId: null
  };
}

function unavailable(message: string): never {
  throw new LiveScoringStateError("SCORING_ACTION_UNAVAILABLE", message);
}

function invalid(message: string): never {
  throw new LiveScoringStateError("SCORING_STATE_INVALID", message);
}
