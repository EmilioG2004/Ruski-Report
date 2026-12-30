import type {
  LiveScoringHistoryEntry,
  LiveScoringLease,
  LiveScoringParticipant,
  LivePhase,
  LiveScoringReceipt,
  LiveScoringSessionView,
  LiveScoringState as WireLiveScoringState
} from "../live-scoring-wire";
import type {
  LiveScoringSessionLeaseView,
  LiveScoringSessionRecord,
  PersistedLiveScoringReceipt
} from "../../tournament-engine/persistence/live-scoring-contracts";
import {
  allowedLiveScoringActions,
  LiveScoringRosterTeam,
  LiveScoringPhase as DomainLiveScoringPhase,
  LiveScoringState
} from "../../tournament-engine/scoring/live";

export type LiveScoringParticipantPair = readonly [
  LiveScoringParticipant,
  LiveScoringParticipant
];

export interface LiveScoringMatchTransportContext {
  readonly tournamentId: string;
  readonly matchId: string;
  readonly publicTournamentId: string;
  readonly publicMatchId: string;
  readonly tournamentName: string;
  readonly participants: LiveScoringParticipantPair;
}

export interface PersistedLiveScoringHistoryRow {
  readonly sequence: number;
  readonly action: LiveScoringHistoryEntry["action"];
  readonly occurrenceId: string | null;
  readonly phase: LiveScoringHistoryEntry["phase"];
  readonly turn: LiveScoringHistoryEntry["turn"];
  readonly voided: boolean;
}

export function liveScoringSessionView(
  view: LiveScoringSessionLeaseView,
  fallbackParticipants?: LiveScoringParticipantPair
): LiveScoringSessionView {
  return {
    state: liveScoringState(view.session, fallbackParticipants),
    lease: view.lease as LiveScoringLease
  };
}

export function ownedLiveScoringSessionView(
  session: LiveScoringSessionRecord,
  lease: { readonly fencingToken: string; readonly expiresAt: string },
  fallbackParticipants?: LiveScoringParticipantPair
): LiveScoringSessionView {
  return {
    state: liveScoringState(session, fallbackParticipants),
    lease: { kind: "owned", ...lease }
  };
}

export function liveScoringReceipt(
  receipt: PersistedLiveScoringReceipt,
  scope: Pick<LiveScoringSessionRecord, "tournamentId" | "matchId">,
  fallbackParticipants?: LiveScoringParticipantPair
): LiveScoringReceipt {
  return {
    commandId: receipt.commandId,
    acceptedVersion: receipt.acceptedVersion,
    projectionVersion: receipt.projectionVersion,
    stateAfterCommand: liveScoringState({
      tournamentId: scope.tournamentId,
      matchId: scope.matchId,
      state: receipt.stateAfterCommand,
      projectionVersion: receipt.projectionVersion
    }, fallbackParticipants)
  };
}

export function liveScoringState(
  session: Pick<
    LiveScoringSessionRecord,
    "tournamentId" | "matchId" | "state" | "projectionVersion"
  >,
  fallbackParticipants?: LiveScoringParticipantPair
): WireLiveScoringState {
  const { state } = session;
  const participants = state.roster === null
    ? requireFallbackParticipants(fallbackParticipants)
    : participantsFromState(state);
  const base = {
    tournamentId: session.tournamentId,
    matchId: session.matchId,
    sessionId: state.sessionId,
    version: state.version,
    projectionVersion: session.projectionVersion,
    participants,
    turn: state.turn === null ? null : {
      turnNumber: state.turn.turnNumber,
      teamTurnOrder: state.turn.teamTurnOrder,
      shotInTeamTurn: state.turn.shotInTeamTurn
    },
    suggestedPlayerId: state.suggestedPlayerId,
    undoTargetSequence: state.undoTargetSequence,
    allowedActions: allowedLiveScoringActions(state)
  };
  if (state.status === "scheduled") {
    return {
      ...base,
      status: "scheduled",
      scoreAvailability: "not_started",
      phase: null
    };
  }
  const phase = state.phase;
  if (phase === null) invariant("An active live scorecard has no phase.");
  const mappedPhase = liveScoringPhase(phase);
  if (state.status === "final") {
    return {
      ...base,
      status: "final",
      scoreAvailability: "complete",
      phase: mappedPhase
    };
  }
  return {
    ...base,
    status: "in_progress",
    scoreAvailability: "partial",
    phase: mappedPhase
  };
}

export function liveScoringPhase(
  phase: DomainLiveScoringPhase
): LivePhase {
  if (phase.kind === "guy2guy" || phase.kind === "normal") {
    if (phase.overtimeRound !== 0) {
      invariant("A regulation live scoring phase has an overtime round.");
    }
    return { kind: phase.kind, overtimeRound: 0 };
  }
  return { kind: phase.kind, overtimeRound: phase.overtimeRound };
}

function participantsFromState(state: LiveScoringState): LiveScoringParticipantPair {
  const roster = state.roster;
  if (roster === null) invariant("The frozen live scoring roster is unavailable.");
  const first = participantFromTeam(roster.teams[0], state);
  const second = participantFromTeam(roster.teams[1], state);
  return [first, second];
}

function participantFromTeam(
  team: LiveScoringRosterTeam,
  state: LiveScoringState
): LiveScoringParticipant {
  const score = state.result.scores.find((candidate) => candidate.teamId === team.teamId);
  if (state.scoreAvailability !== "not_started" && score === undefined) {
    invariant("The live scorecard is missing a participant score.");
  }
  return {
    side: team.side,
    teamId: team.teamId,
    displayName: team.displayName,
    score: state.scoreAvailability === "not_started" ? null : score?.score ?? null,
    players: team.players.map((player) => ({
      playerId: player.playerId,
      displayName: player.displayName,
      rosterMembershipId: player.rosterMembershipId,
      rosterSlot: player.rosterSlot
    }))
  };
}

function requireFallbackParticipants(
  participants: LiveScoringParticipantPair | undefined
): LiveScoringParticipantPair {
  if (participants === undefined) {
    invariant("A scheduled live scorecard has no canonical participants.");
  }
  return participants;
}

function invariant(message: string): never {
  throw new Error(message);
}
