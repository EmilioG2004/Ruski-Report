import type { TransactionContext } from "../../repositories/transaction";
import type { MatchRevisionId } from "../../tournament-engine/domain";
import type {
  LiveScoringMaterializationInput
} from "../../tournament-engine/persistence/live-scoring-contracts";

export const LIVE_SCORING_PROJECTION_WRITER = Symbol(
  "LIVE_SCORING_PROJECTION_WRITER"
);

/**
 * Publishes one coherent tournament head after the match mutation. For a
 * final command, canonicalRevisionId tells the writer to release the live
 * overlay and hydrate the released-format canonical match instead.
 */
export interface LiveScoringProjectionWriter {
  publishInTransaction(
    input: LiveScoringMaterializationInput & {
      readonly canonicalRevisionId?: MatchRevisionId;
    },
    transaction: TransactionContext
  ): Promise<number>;
}
