import { invalidLiveScoringRequest } from "./live-scoring-command.errors";

const CURSOR_VERSION = "v1";

export interface LiveScoringHistoryCursor {
  readonly sessionId: string;
  readonly pinnedVersion: number;
  readonly beforeSequence: number;
}

export function encodeLiveScoringHistoryCursor(
  cursor: LiveScoringHistoryCursor
): string {
  return Buffer.from([
    CURSOR_VERSION,
    cursor.sessionId,
    String(cursor.pinnedVersion),
    String(cursor.beforeSequence)
  ].join(":"), "utf8").toString("base64url");
}

export function decodeLiveScoringHistoryCursor(
  value: string | undefined,
  sessionId: string,
  currentVersion: number
): LiveScoringHistoryCursor {
  if (value === undefined || value.length === 0) {
    return {
      sessionId,
      pinnedVersion: currentVersion,
      beforeSequence: currentVersion + 1
    };
  }
  if (value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) invalidCursor();

  let decoded: string;
  try {
    decoded = Buffer.from(value, "base64url").toString("utf8");
  } catch {
    invalidCursor();
  }
  const [version, cursorSessionId, pinnedRaw, beforeRaw, extra] =
    decoded.split(":");
  const pinnedVersion = parseSafeInteger(pinnedRaw);
  const beforeSequence = parseSafeInteger(beforeRaw);
  if (version !== CURSOR_VERSION || extra !== undefined ||
      cursorSessionId !== sessionId || pinnedVersion === undefined ||
      beforeSequence === undefined || pinnedVersion > currentVersion ||
      beforeSequence < 1 || beforeSequence > pinnedVersion + 1) {
    invalidCursor();
  }
  return { sessionId, pinnedVersion, beforeSequence };
}

function parseSafeInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^(0|[1-9][0-9]*)$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function invalidCursor(): never {
  throw invalidLiveScoringRequest(
    "SCORING_HISTORY_CURSOR_INVALID",
    "The scoring history cursor is invalid.",
    "cursor"
  );
}
