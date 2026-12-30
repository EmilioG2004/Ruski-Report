import { isStableUuid } from "../../tournament-engine/domain";
import {
  InvalidLiveScoringCommand,
  LiveScoringCommand,
  LiveScoringLeaseRequest,
  parseLiveScoringCommand
} from "../live-scoring-wire";
import { invalidLiveScoringRequest } from "./live-scoring-command.errors";

export function readLiveScoringId(value: string, path: string): string {
  if (!isStableUuid(value)) {
    throw invalidLiveScoringRequest(
      "SCORING_IDENTIFIER_INVALID",
      "A stable scoring identifier is required.",
      path
    );
  }
  return value.toLowerCase();
}

export function readLiveScoringCommand(body: unknown): LiveScoringCommand {
  try {
    return parseLiveScoringCommand(body);
  } catch (error) {
    if (error instanceof InvalidLiveScoringCommand) {
      throw invalidLiveScoringRequest(
        "SCORING_COMMAND_INVALID",
        "The scoring command is invalid.",
        error.field
      );
    }
    throw error;
  }
}

export function readLiveScoringLeaseRequest(
  body: unknown
): LiveScoringLeaseRequest {
  if (!isRecord(body) || Object.keys(body).length !== 1 ||
      !Object.hasOwn(body, "fencingToken")) {
    throw invalidLiveScoringRequest(
      "SCORING_LEASE_REQUEST_INVALID",
      "The scoring lease request is invalid.",
      "fencingToken"
    );
  }
  const fencingToken = body.fencingToken;
  if (typeof fencingToken !== "string" ||
      !/^[1-9][0-9]{0,18}$/.test(fencingToken) ||
      BigInt(fencingToken) > 9223372036854775807n) {
    throw invalidLiveScoringRequest(
      "SCORING_LEASE_REQUEST_INVALID",
      "The scoring lease request is invalid.",
      "fencingToken"
    );
  }
  return { fencingToken };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
