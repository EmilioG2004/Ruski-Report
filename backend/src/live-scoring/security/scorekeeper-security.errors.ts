import { HttpStatus } from "@nestjs/common";

import { AppError } from "../../errors";

export function scorekeeperUnauthorizedError(): AppError {
  return new AppError({
    code: "UNAUTHORIZED",
    message: "Sign in with a scoring account to continue.",
    statusCode: HttpStatus.UNAUTHORIZED,
    details: [{
      code: "SCORER_AUTH_REQUIRED",
      message: "Scorekeeper authentication is required."
    }]
  });
}

export function invalidScorekeeperCredentialsError(): AppError {
  return new AppError({
    code: "UNAUTHORIZED",
    message: "Scoring account login name or password is incorrect.",
    statusCode: HttpStatus.UNAUTHORIZED,
    details: [{
      code: "SCORER_CREDENTIALS_INVALID",
      message: "Scorekeeper credentials are invalid."
    }]
  });
}

export function invalidScorekeeperTokenError(): AppError {
  return new AppError({
    code: "BAD_REQUEST",
    message: "The scoring account token is invalid or no longer available.",
    statusCode: HttpStatus.BAD_REQUEST,
    details: [{
      code: "SCORER_TOKEN_INVALID",
      message: "The scorekeeper token is invalid or no longer available."
    }]
  });
}

export function invalidScorekeeperInputError(
  code: string,
  message: string,
  path?: string
): AppError {
  return new AppError({
    code: "BAD_REQUEST",
    message,
    statusCode: HttpStatus.BAD_REQUEST,
    details: [{ code, message, path }]
  });
}

export function scorekeeperRateLimitedError(retryAfterSeconds: number): AppError {
  return new AppError({
    code: "RATE_LIMITED",
    message: "Too many scoring account requests. Try again later.",
    statusCode: HttpStatus.TOO_MANY_REQUESTS,
    details: [{
      code: "SCORER_RATE_LIMITED",
      message: "The scorekeeper request rate limit was exceeded.",
      metadata: { retryAfterSeconds }
    }]
  });
}

export function scorekeeperIdentityConflictError(): AppError {
  return new AppError({
    code: "CONFLICT",
    message: "Scoring account login name is unavailable.",
    statusCode: HttpStatus.CONFLICT,
    details: [{
      code: "SCORER_IDENTITY_CONFLICT",
      message: "Scoring account login name is unavailable."
    }]
  });
}

export function scorekeeperAccountUnavailableError(): AppError {
  return new AppError({
    code: "NOT_FOUND",
    message: "Scoring account is unavailable.",
    statusCode: HttpStatus.NOT_FOUND,
    details: [{
      code: "SCORER_ACCOUNT_UNAVAILABLE",
      message: "Scoring account is unavailable."
    }]
  });
}

export function scorekeeperAssignmentUnavailableError(): AppError {
  return new AppError({
    code: "NOT_FOUND",
    message: "Scoring assignment is unavailable.",
    statusCode: HttpStatus.NOT_FOUND,
    details: [{
      code: "SCORER_ASSIGNMENT_UNAVAILABLE",
      message: "Scoring assignment is unavailable."
    }]
  });
}
