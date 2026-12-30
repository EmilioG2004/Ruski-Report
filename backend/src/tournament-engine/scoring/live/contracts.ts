import {
  RosterMembershipId,
  ScoringEventId,
  TournamentPlayerId,
  TournamentTeamId
} from "../../domain";
import { MatchRevisionEventInput } from "../../persistence/contracts";
import { CanonicalRuskiEventReduction } from "../contracts";
import type { LiveScoringAction } from "../live-action";

export type LiveScoringActionKind = LiveScoringAction["kind"];

export interface LiveScoringRosterPlayer {
  readonly playerId: TournamentPlayerId;
  readonly rosterMembershipId: RosterMembershipId;
  readonly displayName: string;
  readonly rosterSlot: number;
}

export interface LiveScoringRosterTeam {
  readonly side: 1 | 2;
  readonly teamId: TournamentTeamId;
  readonly displayName: string;
  readonly players: readonly LiveScoringRosterPlayer[];
}

export interface LiveScoringStartRoster {
  readonly teams: readonly [LiveScoringRosterTeam, LiveScoringRosterTeam];
}

export interface LiveScoringFrozenRoster extends LiveScoringStartRoster {
  readonly frozenAt: string;
  readonly frozenAtSequence: number;
}

export interface LiveScoringPhase {
  readonly kind: "guy2guy" | "normal" | "redemption" | "overtime";
  readonly overtimeRound: number;
  readonly hintTeamId: TournamentTeamId | null;
}

export interface LiveScoringTurn {
  readonly turnNumber: number;
  readonly teamId: TournamentTeamId;
  readonly teamTurnOrder: 1 | 2;
  readonly shotInTeamTurn: number;
  readonly phaseKey: string;
}

export interface LiveScoringTeamScore {
  readonly teamId: TournamentTeamId;
  readonly score: number;
}

export interface LiveScoringResultState {
  readonly reduction: CanonicalRuskiEventReduction;
  readonly scores: readonly LiveScoringTeamScore[];
  readonly winnerTeamId: TournamentTeamId | null;
}

/**
 * Compact authoritative state. It contains aggregates and the current undo
 * pointer, never the command or occurrence history.
 */
export interface LiveScoringState {
  readonly sessionId: string;
  readonly version: number;
  readonly status: "scheduled" | "in_progress" | "final";
  readonly scoreAvailability: "not_started" | "partial" | "complete";
  readonly roster: LiveScoringFrozenRoster | null;
  readonly phase: LiveScoringPhase | null;
  readonly turn: LiveScoringTurn | null;
  readonly lastTurnNumber: number;
  readonly suggestedPlayerId: TournamentPlayerId | null;
  readonly undoTargetSequence: number | null;
  readonly result: LiveScoringResultState;
}

export type LiveScoringUndoableActionKind =
  | "begin_normal"
  | "shot"
  | "vom"
  | "enter_redemption"
  | "begin_overtime";

/** One bounded inverse record persisted beside its target command. */
export interface LiveScoringUndoFrame {
  readonly sessionId: string;
  readonly targetSequence: number;
  readonly targetCommandId: string;
  readonly targetActionKind: LiveScoringUndoableActionKind;
  readonly targetOccurrenceId: ScoringEventId;
  readonly canonicalEvent: MatchRevisionEventInput;
  readonly previousUndoTargetSequence: number | null;
  readonly restore: {
    readonly phase: LiveScoringPhase | null;
    readonly turn: LiveScoringTurn | null;
    readonly lastTurnNumber: number;
    readonly suggestedPlayerId: TournamentPlayerId | null;
  };
}

export interface LiveScoringVoidInstruction {
  readonly reason: "scorer_undo";
  readonly sequence: number;
  readonly commandId: string;
  readonly targetSequence: number;
  readonly targetCommandId: string;
  readonly targetOccurrenceId: ScoringEventId;
  readonly occurredAt: string;
}

export interface ApplyLiveScoringCommandInput {
  readonly state: LiveScoringState;
  readonly commandId: string;
  readonly expectedVersion: number;
  readonly occurredAt: string;
  readonly action: LiveScoringAction;
  /** Required only by Start and obtained from canonical match participants. */
  readonly startRoster?: LiveScoringStartRoster;
  /** Required only by Undo and loaded by its explicit target sequence. */
  readonly targetUndoFrame?: LiveScoringUndoFrame;
}

export interface LiveScoringTransition {
  readonly state: LiveScoringState;
  readonly canonicalEvent: MatchRevisionEventInput | null;
  /** Persist this bounded inverse beside an undoable accepted command. */
  readonly undoFrame: LiveScoringUndoFrame | null;
  readonly voidInstruction: LiveScoringVoidInstruction | null;
  readonly allowedActions: readonly LiveScoringActionKind[];
}

/** A persisted command suffix sufficient for deterministic checkpoint replay. */
export type LiveScoringReplayCommand = Omit<
  ApplyLiveScoringCommandInput,
  "state"
>;

export interface LiveScoringReplayResult {
  readonly state: LiveScoringState;
  readonly transitions: readonly LiveScoringTransition[];
}

export type LiveScoringStateErrorCode =
  | "SCORING_VERSION_STALE"
  | "SCORING_ACTION_UNAVAILABLE"
  | "SCORING_RESULT_TIED"
  | "SCORING_STATE_INVALID";

export class LiveScoringStateError extends Error {
  constructor(
    readonly code: LiveScoringStateErrorCode,
    message: string
  ) {
    super(message);
    this.name = "LiveScoringStateError";
  }
}
