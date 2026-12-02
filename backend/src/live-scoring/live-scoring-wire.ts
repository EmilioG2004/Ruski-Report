/** Private live scoring transport and command admission contract. */

import { isStableUuid } from "../tournament-engine/domain";
import {
  liveMissClassifications,
  LiveScoringAction
} from "../tournament-engine/scoring/live-action";
import { canonicalSha256 } from "../tournament-engine/workbook/canonical-json";

export {
  liveMissClassifications,
  LiveMissClassification,
  LiveScoringAction
} from "../tournament-engine/scoring/live-action";

export type LivePhase =
  | { readonly kind: "guy2guy" | "normal"; readonly overtimeRound: 0 }
  | { readonly kind: "overtime" | "redemption"; readonly overtimeRound: number };

export interface LiveScoringCommand {
  readonly commandId: string;
  readonly expectedVersion: number;
  readonly fencingToken: string;
  readonly action: LiveScoringAction;
}

export interface LiveScoringParticipant {
  readonly side: 1 | 2;
  readonly teamId: string;
  readonly displayName: string;
  readonly score: number | null;
  readonly players: readonly {
    readonly playerId: string;
    readonly displayName: string;
    readonly rosterMembershipId: string;
    readonly rosterSlot: number;
  }[];
}

export interface LiveScorerProfile {
  readonly scorerId: string;
  readonly displayName: string;
}

export interface LiveScorerActivation {
  readonly token: string;
  readonly password: string;
}

export interface LiveScorerLogin {
  readonly loginName: string;
  readonly password: string;
}

export interface LiveScorerSession {
  readonly profile: LiveScorerProfile;
  readonly expiresAt: string;
}

export interface IssuedLiveScorerSession extends LiveScorerSession {
  readonly accessToken: string;
}

export interface LiveScoringAssignment {
  readonly tournamentId: string;
  readonly tournamentName: string;
  readonly matchId: string;
  readonly participants: readonly [LiveScoringParticipant, LiveScoringParticipant];
  readonly status: "scheduled" | "in_progress";
  readonly phase: LivePhase | null;
  readonly ownership: "available" | "owned_by_this_session" | "busy";
}

export interface LiveScoringTurn {
  readonly turnNumber: number;
  readonly teamTurnOrder: number;
  readonly shotInTeamTurn: number;
}

interface LiveScoringStateBase {
  readonly tournamentId: string;
  readonly matchId: string;
  readonly sessionId: string;
  readonly version: number;
  readonly projectionVersion: number;
  readonly participants: readonly [LiveScoringParticipant, LiveScoringParticipant];
  readonly turn: LiveScoringTurn | null;
  readonly suggestedPlayerId: string | null;
  readonly undoTargetSequence: number | null;
  readonly allowedActions: readonly LiveScoringAction["kind"][];
}

export type LiveScoringState = LiveScoringStateBase & (
  | { readonly status: "scheduled"; readonly scoreAvailability: "not_started"; readonly phase: null }
  | { readonly status: "in_progress"; readonly scoreAvailability: "partial"; readonly phase: LivePhase }
  | { readonly status: "final"; readonly scoreAvailability: "complete"; readonly phase: LivePhase }
);

export interface LiveScoringReceipt {
  readonly commandId: string;
  readonly acceptedVersion: number;
  readonly projectionVersion: number;
  readonly stateAfterCommand: LiveScoringState;
}

export interface LiveScoringUndoPreview {
  readonly version: number;
  readonly targetSequence: number;
  readonly action: LiveScoringAction;
  readonly restoredPhase: LivePhase;
  readonly restoredScores: readonly { readonly teamId: string; readonly score: number }[];
  readonly restoredSuggestedPlayerId: string | null;
  readonly restoredTurn: LiveScoringTurn | null;
}

export type LiveScoringLease =
  | { readonly kind: "owned"; readonly fencingToken: string; readonly expiresAt: string }
  | { readonly kind: "read_only"; readonly reason: "expired" | "other_writer" | "administrator_takeover" | "final" }
  | { readonly kind: "unclaimed" };

export interface LiveScoringSessionView {
  readonly state: LiveScoringState;
  readonly lease: LiveScoringLease;
}

export interface LiveScoringLeaseRequest {
  readonly fencingToken: string;
}

export interface LiveScoringLeaseRelease {
  readonly released: boolean;
}

export type LiveScoringHistoryEntry = {
  readonly sequence: number;
  readonly action: LiveScoringAction;
  readonly occurrenceId: string | null;
  readonly phase: LivePhase | null;
  readonly turn: LiveScoringTurn | null;
  readonly voided: boolean;
};

export interface LiveScoringHistoryPage {
  readonly version: number;
  readonly entries: readonly LiveScoringHistoryEntry[];
  readonly nextCursor: string | null;
}

export const liveScoringErrors = {
  SCORER_AUTH_REQUIRED: 401,
  SCORER_ASSIGNMENT_REQUIRED: 403,
  SCORING_RECEIPT_NOT_FOUND: 404,
  SCORING_COMMAND_REUSED: 409,
  SCORING_VERSION_STALE: 409,
  SCORING_WRITER_CONFLICT: 409,
  SCORING_ACTION_UNAVAILABLE: 409,
  SCORING_RESULT_TIED: 409
} as const;

export interface LiveScoringAdmissionContext {
  readonly authenticatedScorerId: string | null;
  readonly assigned: boolean;
  readonly currentVersion: number;
  readonly finalized: boolean;
  /** Supplied only for the requesting device's active, unexpired writer lease. */
  readonly ownedFence: string | null;
  readonly existingCommand?: {
    readonly scorerId: string;
    readonly digest: string;
    readonly receipt: LiveScoringReceipt;
  };
}

export type LiveScoringAdmission =
  | { readonly kind: "accept" }
  | { readonly kind: "replay"; readonly receipt: LiveScoringReceipt }
  | { readonly kind: "reject"; readonly code: keyof typeof liveScoringErrors };

/** Evaluate admission against one transaction's locked identity, assignment and match state. */
export function checkLiveScoringAdmission(
  command: LiveScoringCommand,
  context: LiveScoringAdmissionContext
): LiveScoringAdmission {
  if (context.authenticatedScorerId === null) {
    return { kind: "reject", code: "SCORER_AUTH_REQUIRED" };
  }
  if (!context.assigned) {
    return { kind: "reject", code: "SCORER_ASSIGNMENT_REQUIRED" };
  }
  const existing = context.existingCommand;
  if (existing !== undefined) {
    if (existing.scorerId !== context.authenticatedScorerId ||
        existing.digest !== liveScoringCommandDigest(command)) {
      return { kind: "reject", code: "SCORING_COMMAND_REUSED" };
    }
    return { kind: "replay", receipt: existing.receipt };
  }
  if (context.finalized) {
    return { kind: "reject", code: "SCORING_ACTION_UNAVAILABLE" };
  }
  if (context.ownedFence !== command.fencingToken) {
    return { kind: "reject", code: "SCORING_WRITER_CONFLICT" };
  }
  if (context.currentVersion !== command.expectedVersion) {
    return { kind: "reject", code: "SCORING_VERSION_STALE" };
  }
  return { kind: "accept" };
}

export class InvalidLiveScoringCommand extends Error {
  constructor(readonly field: string) {
    super("Invalid live scoring command.");
  }
}

/** Parse the decoded JSON body before using it for authorization or receipt lookup. */
export function parseLiveScoringCommand(body: unknown): LiveScoringCommand {
  const command = readObject(body, "command");
  requireFields(command, ["commandId", "expectedVersion", "fencingToken", "action"], "command");
  const commandId = readId(command.commandId, "commandId");
  const expectedVersion = readVersion(command.expectedVersion, 0, "expectedVersion");
  const fencingToken = command.fencingToken;
  if (typeof fencingToken !== "string" || !/^[1-9][0-9]{0,18}$/.test(fencingToken) ||
      BigInt(fencingToken) > 9223372036854775807n) {
    throw new InvalidLiveScoringCommand("fencingToken");
  }
  return { commandId, expectedVersion, fencingToken, action: readAction(command.action) };
}

export function liveScoringCommandDigest(command: LiveScoringCommand): string {
  return canonicalSha256({
    contract: "live-scoring-v1",
    expectedVersion: command.expectedVersion,
    fencingToken: command.fencingToken,
    action: command.action
  });
}

function readAction(value: unknown): LiveScoringAction {
  const action = readObject(value, "action");
  const kind = action.kind;
  switch (kind) {
  case "start":
  case "finalize":
    requireFields(action, ["kind"], "action");
    return { kind };
  case "begin_normal":
  case "enter_redemption":
  case "begin_overtime":
    requireFields(action, ["kind", "teamId"], "action");
    return { kind, teamId: readId(action.teamId, "action.teamId") };
  case "shot":
    return readShot(action);
  case "vom":
    requireFields(action, ["kind", "playerId"], "action");
    return { kind, playerId: readId(action.playerId, "action.playerId") };
  case "undo":
    requireFields(action, ["kind", "targetSequence"], "action");
    return { kind, targetSequence: readVersion(action.targetSequence, 1, "action.targetSequence") };
  default:
    throw new InvalidLiveScoringCommand("action.kind");
  }
}

function readShot(action: Record<string, unknown>): LiveScoringAction {
  const playerId = readId(action.playerId, "action.playerId");
  const outcome = action.outcome;
  if (outcome !== "make" && outcome !== "miss") {
    throw new InvalidLiveScoringCommand("action.outcome");
  }
  if (outcome === "make" || !Object.hasOwn(action, "classification")) {
    requireFields(action, ["kind", "outcome", "playerId"], "action");
    return { kind: "shot", outcome, playerId };
  }
  requireFields(action, ["kind", "outcome", "playerId", "classification"], "action");
  const classification = liveMissClassifications.find((item) => item === action.classification);
  if (classification === undefined) {
    throw new InvalidLiveScoringCommand("action.classification");
  }
  return { kind: "shot", outcome, playerId, classification };
}

function readObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidLiveScoringCommand(field);
  }
  return value as Record<string, unknown>;
}

function requireFields(record: Record<string, unknown>, fields: readonly string[], path: string): void {
  if (Object.keys(record).length !== fields.length ||
      fields.some((field) => !Object.hasOwn(record, field))) {
    throw new InvalidLiveScoringCommand(path);
  }
}

function readId(value: unknown, field: string): string {
  if (typeof value !== "string" || !isStableUuid(value)) {
    throw new InvalidLiveScoringCommand(field);
  }
  return value.toLowerCase();
}

function readVersion(value: unknown, minimum: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new InvalidLiveScoringCommand(field);
  }
  return value;
}
