import type {
  ClaimLiveScoringSessionInput,
  ClaimLiveScoringSessionResult,
  LiveScoringSessionLeaseView,
  PersistedLiveScoringReceipt,
  ReadLiveScoringReceiptInput,
  ReadLiveScoringSessionInput,
  ReleaseLiveScoringLeaseInput,
  RenewLiveScoringLeaseInput,
  SubmitLiveScoringCommandInput,
  SubmitLiveScoringCommandOutcome
} from "../../tournament-engine/persistence/live-scoring-contracts";

export const LIVE_SCORING_COMMAND_REPOSITORY = Symbol(
  "LIVE_SCORING_COMMAND_REPOSITORY"
);

/** Optional richer post-commit notification data for multi-match finalization. */
export interface LiveScoringProjectionNotification {
  readonly publicTournamentId: string;
  readonly changedPublicMatchIds: readonly string[];
  readonly membershipMayHaveChanged: boolean;
}

export interface LiveScoringCommandSubmissionOutcome
extends SubmitLiveScoringCommandOutcome {
  readonly notification?: LiveScoringProjectionNotification;
}

/**
 * Private transport-facing subset of PostgresLiveScoringRepository. The root
 * module supplies the materializer-backed implementation under the token.
 */
export interface LiveScoringCommandRepository {
  claim(input: ClaimLiveScoringSessionInput): Promise<ClaimLiveScoringSessionResult>;
  readSession(input: ReadLiveScoringSessionInput): Promise<LiveScoringSessionLeaseView>;
  heartbeat(input: RenewLiveScoringLeaseInput): Promise<{
    readonly fencingToken: string;
    readonly expiresAt: string;
  }>;
  release(input: ReleaseLiveScoringLeaseInput): Promise<boolean>;
  submitCommandWithOutcome(
    input: SubmitLiveScoringCommandInput
  ): Promise<LiveScoringCommandSubmissionOutcome>;
  readReceipt(input: ReadLiveScoringReceiptInput): Promise<PersistedLiveScoringReceipt>;
}
