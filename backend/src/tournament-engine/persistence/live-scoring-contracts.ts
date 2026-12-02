import type {
  LiveScoringCommand
} from "../../live-scoring/live-scoring-wire";
import type {
  ScorekeeperPrincipal
} from "../../live-scoring/security/scorekeeper-security.types";
import type { TransactionContext } from "../../repositories/transaction";
import type { MatchRevisionId, ScoringWriterMode } from "../domain";
import type {
  LiveScoringState,
  LiveScoringTransition
} from "../scoring/live";

export interface PersistedLiveScoringReceipt {
  readonly commandId: string;
  readonly acceptedVersion: number;
  readonly projectionVersion: number;
  readonly stateAfterCommand: LiveScoringState;
}

export interface LiveScoringSessionRecord {
  readonly sessionId: string;
  readonly tournamentId: string;
  readonly matchId: string;
  readonly status: "open" | "finalized" | "handed_off";
  readonly version: number;
  readonly state: LiveScoringState;
  readonly projectionVersion: number;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finalizedAt: string | null;
  readonly finalizedRevisionId: string | null;
}

export interface LiveScoringOwnedLease {
  readonly fencingToken: string;
  readonly expiresAt: string;
}

export interface ClaimLiveScoringSessionInput {
  readonly principal: ScorekeeperPrincipal;
  readonly tournamentId: string;
  readonly matchId: string;
  readonly leaseSeconds: number;
}

export type ClaimLiveScoringSessionResult =
  | {
      readonly acquired: true;
      readonly created: boolean;
      readonly session: LiveScoringSessionRecord;
      readonly lease: LiveScoringOwnedLease;
    }
  | {
      readonly acquired: false;
      readonly activeMode: ScoringWriterMode;
      readonly expiresAt: string;
    }
  | {
      readonly acquired: false;
      readonly session: LiveScoringSessionRecord;
      readonly lease: { readonly kind: "read_only"; readonly reason: "administrator_takeover" | "final" };
    };

export interface ReadLiveScoringSessionInput {
  readonly principal: ScorekeeperPrincipal;
  readonly sessionId: string;
}

export interface LiveScoringSessionLeaseView {
  readonly session: LiveScoringSessionRecord;
  readonly lease:
    | { readonly kind: "owned"; readonly fencingToken: string;
        readonly expiresAt: string }
    | { readonly kind: "read_only";
        readonly reason: "expired" | "other_writer" | "administrator_takeover" | "final" }
    | { readonly kind: "unclaimed" };
}

export interface RenewLiveScoringLeaseInput
extends ReadLiveScoringSessionInput {
  readonly fencingToken: string;
  readonly leaseSeconds: number;
}

export interface ReleaseLiveScoringLeaseInput
extends ReadLiveScoringSessionInput {
  readonly fencingToken: string;
}

export interface SubmitLiveScoringCommandInput
extends ReadLiveScoringSessionInput {
  readonly command: LiveScoringCommand;
}

/** Lets the post-commit transport suppress duplicate realtime broadcasts. */
export interface SubmitLiveScoringCommandOutcome {
  readonly receipt: PersistedLiveScoringReceipt;
  readonly replayed: boolean;
}

export interface ReadLiveScoringReceiptInput
extends ReadLiveScoringSessionInput {
  readonly commandId: string;
}

export interface LiveScoringMaterializationInput {
  readonly tournamentId: string;
  readonly matchId: string;
  readonly sessionId: string;
  readonly principal: ScorekeeperPrincipal;
  readonly command: LiveScoringCommand;
  readonly occurredAt: string;
  readonly previousState: LiveScoringState;
  readonly transition: LiveScoringTransition;
}

export interface LiveScoringMaterializationResult {
  readonly projectionVersion: number;
  readonly finalizedRevisionId?: MatchRevisionId;
}

/**
 * #59 owns this implementation. It must publish inside the supplied
 * transaction and acquire the projection-head row after the match lock.
 */
export interface LiveScoringMaterializationPort {
  materializeInTransaction(
    input: LiveScoringMaterializationInput,
    transaction: TransactionContext
  ): Promise<LiveScoringMaterializationResult>;
}

export type LiveScoringPersistenceErrorCode =
  | "SCORER_AUTH_REQUIRED"
  | "SCORER_ASSIGNMENT_REQUIRED"
  | "SCORING_RECEIPT_NOT_FOUND"
  | "SCORING_COMMAND_REUSED"
  | "SCORING_VERSION_STALE"
  | "SCORING_WRITER_CONFLICT"
  | "SCORING_ACTION_UNAVAILABLE"
  | "SCORING_RESULT_TIED"
  | "SCORING_STATE_INVALID";

export class LiveScoringPersistenceError extends Error {
  constructor(
    readonly code: LiveScoringPersistenceErrorCode,
    message: string
  ) {
    super(message);
    this.name = "LiveScoringPersistenceError";
  }
}
