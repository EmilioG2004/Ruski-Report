import { HttpStatus } from "@nestjs/common";

import { AppError } from "../../errors";
import {
  LiveScoringPersistenceError,
  LiveScoringPersistenceErrorCode
} from "../../tournament-engine/persistence/live-scoring-contracts";

const conflictCodes = new Set<LiveScoringPersistenceErrorCode>([
  "SCORING_COMMAND_REUSED",
  "SCORING_VERSION_STALE",
  "SCORING_WRITER_CONFLICT",
  "SCORING_ACTION_UNAVAILABLE",
  "SCORING_RESULT_TIED"
]);

export function invalidLiveScoringRequest(
  code: string,
  message: string,
  path?: string
): AppError {
  return new AppError({
    code: "BAD_REQUEST",
    message,
    statusCode: HttpStatus.BAD_REQUEST,
    details: [{ code, message, ...(path === undefined ? {} : { path }) }]
  });
}

export function scoringWriterConflict(message: string): AppError {
  return scoringConflict("SCORING_WRITER_CONFLICT", message);
}

export function mapLiveScoringPersistenceError(error: unknown): unknown {
  if (!(error instanceof LiveScoringPersistenceError)) return error;

  if (error.code === "SCORER_AUTH_REQUIRED") {
    return new AppError({
      code: "UNAUTHORIZED",
      message: "Sign in with a scoring account to continue.",
      statusCode: HttpStatus.UNAUTHORIZED,
      details: [{ code: error.code, message: error.message }],
      cause: error
    });
  }
  if (error.code === "SCORER_ASSIGNMENT_REQUIRED") {
    return new AppError({
      code: "FORBIDDEN",
      message: "This scoring account is not assigned to that match.",
      statusCode: HttpStatus.FORBIDDEN,
      details: [{ code: error.code, message: error.message }],
      cause: error
    });
  }
  if (error.code === "SCORING_RECEIPT_NOT_FOUND") {
    return new AppError({
      code: "NOT_FOUND",
      message: "The scoring command receipt was not found.",
      statusCode: HttpStatus.NOT_FOUND,
      details: [{ code: error.code, message: error.message }],
      cause: error
    });
  }
  if (conflictCodes.has(error.code)) {
    return scoringConflict(error.code, error.message, error);
  }

  // SCORING_STATE_INVALID indicates an authoritative-state invariant, not a
  // client conflict. Do not expose raw persistence details.
  return new AppError({
    code: "INTERNAL_ERROR",
    message: "The live scorecard could not be processed.",
    statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
    details: [],
    cause: error
  });
}

function scoringConflict(
  code: LiveScoringPersistenceErrorCode,
  message: string,
  cause?: Error
): AppError {
  return new AppError({
    code: "CONFLICT",
    message,
    statusCode: HttpStatus.CONFLICT,
    details: [{ code, message }],
    ...(cause === undefined ? {} : { cause })
  });
}
