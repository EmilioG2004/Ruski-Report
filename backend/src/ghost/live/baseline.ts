import { isDeepStrictEqual } from "node:util";
import type { GhostLiveRead } from "./reader";

/** Offline replay coefficients. Registration and live issue are separate steps. */
export const LIVE_BASELINE = Object.freeze({
  version: "ghost-live-lead-v1",
  protocol: "ghost-eval-v1",
  scope: "development",
  cutoff: "Frozen 22-card partial 2026 snapshot, retrospective checkpoint filters",
  checkpoints: Object.freeze({
    10: Object.freeze({ trainingGames: 22, slope: 0.6686171008933429 }),
    20: Object.freeze({ trainingGames: 19, slope: 0.5546429145318775 })
  })
});

type Checkpoint = keyof typeof LIVE_BASELINE.checkpoints;

/** Comparator order for the v1 audit. The lead is cups scored by A minus B. */
export function leadBaselines(lead: number, slope: number) {
  if (!Number.isFinite(lead) || !Number.isFinite(slope)) {
    throw new Error("Live lead and slope must be finite.");
  }
  const fixed = lead === 0 ? 0.5 : lead > 0 ? 0.6 : 0.4;
  const p = 1 / (1 + Math.exp(-slope * lead));
  return [[0.5, 0.5], [fixed, 1 - fixed], [p, 1 - p]] as const;
}

function validCounts(pair: readonly number[]) {
  return Array.isArray(pair) && pair.length === 2 &&
    [...pair].every(n => Number.isSafeInteger(n) && n >= 0);
}

function unavailable(reason: "unsupported_checkpoint" | "inconsistent_timeline" | "unreached" |
  "skipped" | "unsupported_state" | "expired") {
  return { available: false, reason } as const;
}

/**
 * Compute private comparators only at the first boundary in a pinned M7 read.
 * The caller must separately ensure freshness and issue at most once.
 */
export function liveBaselines(read: GhostLiveRead, checkpoint: Checkpoint) {
  if (!read.available) return read;
  if (checkpoint !== 10 && checkpoint !== 20) return unavailable("unsupported_checkpoint");
  const { timeline, state } = read;
  if (timeline[0]?.kind !== "start" || timeline.length !== state.sessionVersion ||
      !isDeepStrictEqual(timeline.at(-1), state)) return unavailable("inconsistent_timeline");

  // Undo preserves the original crossing. Even a skipped or unsupported first
  // opportunity permanently closes this checkpoint, independently of the other.
  for (const [index, shot] of timeline.entries()) {
    if (shot.kind !== "shot") continue;
    if (!validCounts(shot.attempts)) return unavailable("unsupported_state");
    if (shot.attempts.some(n => n > checkpoint)) return unavailable("skipped");
    if (shot.attempts.some(n => n < checkpoint)) continue;
    if (shot.status !== "in_progress" || shot.scoreAvailability !== "partial" ||
        shot.resolvedRoster !== true || shot.orderKnown !== true || shot.phase !== "normal" ||
        shot.overtimeRound !== 0 || shot.revisionId !== null || shot.winnerTeamId !== null ||
        !validCounts(shot.cups) || shot.cups.some(n => n >= 10)) return unavailable("unsupported_state");
    if (index !== timeline.length - 1) return unavailable("expired");
    const { slope } = LIVE_BASELINE.checkpoints[checkpoint];
    return {
      available: true,
      modelVersion: LIVE_BASELINE.version,
      checkpoint,
      triggerId: shot.commandId,
      tournamentId: shot.tournamentId,
      matchId: shot.matchId,
      teamIds: shot.teamIds,
      sessionId: shot.sessionId,
      sessionVersion: shot.sessionVersion,
      projectionVersion: shot.projectionVersion,
      baselines: leadBaselines(shot.cups[0] - shot.cups[1], slope)
    } as const;
  }
  return unavailable("unreached");
}
