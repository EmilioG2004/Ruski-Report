import type { buildGhostHistory, IdentityDecision } from "../history";
import type { TournamentStage } from "../../tournament-engine/domain";

type AvailableHistory = Extract<ReturnType<typeof buildGhostHistory>, { available: true }>;

interface Counts {
  readonly makes: number;
  readonly attempts: number;
}

interface ShootingRecord extends Counts {
  readonly tournamentId: string;
  readonly stage: TournamentStage;
}

interface PlayerSummary extends Counts {
  readonly linkStatus?: IdentityDecision["status"];
  readonly breakdown?: readonly ShootingRecord[];
}

interface TeamSummary {
  readonly teamId: string;
  readonly players: readonly PlayerSummary[];
  /** Verified attempts by these two participants while playing together. */
  readonly joint?: Counts;
}

export interface PregameSummary {
  readonly pool: Counts;
  readonly teams: readonly TeamSummary[];
}

export interface PregameOptions {
  /** Change one factor at a time. Keep the v1 comparator fixed. */
  readonly variant?: "pooled" | "recency" | "playoff" | "pair";
  /** Age in seasons relative to the prediction cutoff, keyed by tournament ID. */
  readonly ageByTournament?: Readonly<Record<string, number>>;
  /** Omit if the roster change history at Start is unknown. Diagnostic only. */
  readonly replacementTeamIds?: readonly string[];
}

const PRIOR_ATTEMPTS = 30;
const EMPTY_POOL_RATE = 0.248;

function checkCounts({ makes, attempts }: Counts): void {
  if (!Number.isSafeInteger(makes) || !Number.isSafeInteger(attempts) ||
      makes < 0 || attempts < makes) {
    throw new Error("Invalid pregame shooting counts.");
  }
}

function rate({ makes, attempts }: Counts, prior: number): number {
  return attempts === 0 ? prior : (makes + PRIOR_ATTEMPTS * prior) / (attempts + PRIOR_ATTEMPTS);
}

// The player evidence changes in these experiments. The frozen league prior
// and the simple shooting comparator are always calculated from raw counts.
function weightedCounts(player: PlayerSummary, options: PregameOptions): Counts {
  if (options.variant !== "recency" && options.variant !== "playoff") return player;
  let makes = 0;
  let attempts = 0;
  let rawMakes = 0;
  let rawAttempts = 0;
  for (const record of player.breakdown ?? []) {
    checkCounts(record);
    if (!record.attempts) continue;
    let weight = 1;
    if (options.variant === "recency") {
      const age = options.ageByTournament?.[record.tournamentId];
      if (age === undefined || !Number.isSafeInteger(age) || age < 0) {
        throw new Error("Recency requires a known, nonnegative season age.");
      }
      weight = 0.5 ** age;
    } else if (record.stage === "playoffs") {
      weight = 1.4;
    } else if (record.stage !== "pod_play") {
      throw new Error("Playoff weighting requires a known stage.");
    }
    makes += weight * record.makes;
    attempts += weight * record.attempts;
    rawMakes += record.makes;
    rawAttempts += record.attempts;
  }
  if (rawMakes !== player.makes || rawAttempts !== player.attempts) {
    throw new Error("Incomplete pregame shooting breakdown.");
  }
  return { makes, attempts };
}

function rateTeam(team: TeamSummary, prior: number, options: PregameOptions) {
  if (!team.teamId || team.players.length !== 2) {
    throw new Error("Pregame estimates require two players on each team.");
  }
  const players = team.players.map(player => {
    checkCounts(player);
    return {
      makes: player.makes,
      attempts: player.attempts,
      linkStatus: player.linkStatus ?? "uncertain",
      baseRate: rate(player, prior),
      rate: rate(weightedCounts(player, options), prior)
    };
  });
  const [a, b] = players;
  const baseRate = (a.baseRate + b.baseRate) / 2;
  const meanRate = (a.rate + b.rate) / 2;
  const joint = team.joint ?? { makes: 0, attempts: 0 };
  checkCounts(joint);
  if (joint.makes > a.makes + b.makes ||
      joint.attempts - joint.makes > a.attempts - a.makes + b.attempts - b.makes) {
    throw new Error("Joint attempts must be a subset of the players' history.");
  }

  // Cohorts measure evidence, never inferred class year. A reliable local
  // history remains useful even when the cross-tournament link is uncertain.
  const zeroHistory = players.filter(p => p.attempts === 0).length;
  const cohort = zeroHistory === 2 ? "newcomers" : zeroHistory === 1 ? "mixed" :
    joint.attempts === 0 ? "new_partnership" : "returning_pair";

  // In the pair experiment only, blend 20% toward joint shooting, shrunk
  // toward the two individual rates by 30 pseudo-attempts per player.
  const pairEffect = options.variant === "pair" && cohort === "returning_pair"
    ? 0.2 * (joint.makes - joint.attempts * meanRate) / (joint.attempts + 2 * PRIOR_ATTEMPTS)
    : 0;
  return {
    teamId: team.teamId,
    players,
    cohort,
    uncertain: players.some(p => p.linkStatus === "uncertain"),
    replacement: options.replacementTeamIds?.includes(team.teamId) ?? null,
    baseRate,
    pairEffect,
    rate: meanRate + pairEffect
  } as const;
}

// Algebraically equal team means can differ by a rounding bit after shrinkage.
// Such a difference must never turn a tie into a 60/40 prediction.
function rateDifference(a: number, b: number): number {
  return Math.abs(a - b) <= Number.EPSILON ? 0 : a - b;
}

/** For offline replay of archived summaries. Counts must be restricted to the
 * same cutoff as the registered history. This path cannot verify chronology. */
export function pregameFromSummary(summary: PregameSummary, options: PregameOptions = {}) {
  const variant = options.variant ?? "pooled";
  if (!["pooled", "recency", "playoff", "pair"].includes(variant)) {
    throw new Error("Unknown pregame variant.");
  }
  if (summary.teams.length !== 2 || summary.teams[0].teamId === summary.teams[1].teamId) {
    throw new Error("Pregame estimates require two distinct teams.");
  }
  checkCounts(summary.pool);
  const fallback = summary.pool.attempts === 0;
  const prior = fallback ? EMPTY_POOL_RATE : summary.pool.makes / summary.pool.attempts;
  const teams = summary.teams.map(team => rateTeam(team, prior, options));
  const [a, b] = teams;
  const baseDifference = rateDifference(a.baseRate, b.baseRate);
  return {
    variant, prior, fallback, teams,
    advantage: rateDifference(a.rate, b.rate),
    shooting: baseDifference === 0 ? 0.5 : baseDifference > 0 ? 0.6 : 0.4
  };
}

/** Preserve the caller's A/B orientation. Use ascending stable IDs for v1
 * evaluation. No class, display name or outcome enters these features. */
export function pregameFeatures(history: AvailableHistory, options: PregameOptions = {}) {
  if (!history.available) throw new Error("Pregame history is unavailable.");
  const teams = history.teams.map(team => {
    const players = team.players.map(player => ({ ...player, breakdown: [] as ShootingRecord[] }));
    const joint = { makes: 0, attempts: 0 };
    for (const match of history.matches) {
      if (match.quality !== "verified") continue;
      for (const side of match.sides) {
        const together = players.every(p => side.participants.some(x => x.playerId === p.playerId));
        for (const { playerId, makes, attempts } of side.participants) {
          const player = players.find(p => p.playerId === playerId);
          if (!player) continue;
          if (makes === null || attempts === null) throw new Error("Missing verified counts.");
          player.breakdown.push({ tournamentId: match.tournamentId, stage: match.stage, makes, attempts });
          if (together) {
            joint.makes += makes;
            joint.attempts += attempts;
          }
        }
      }
    }
    return { teamId: team.teamId, players, joint };
  });
  return pregameFromSummary({ pool: history.pool, teams }, options);
}

/** Match the live reader's stable A/B orientation for a committed Start.
 * Replay callers must instead align their outcome to the supplied side order. */
export function pregameAtStart(history: Extract<AvailableHistory, { mode: "start" }>,
  options: PregameOptions = {}) {
  if (history.mode !== "start") throw new Error("A committed Start is required.");
  const teams = [...history.teams].sort((a, b) => a.teamId < b.teamId ? -1 : 1);
  return pregameFeatures({ ...history, teams }, options);
}

/** Symmetric, no-intercept logistic model. Fit the slope offline only. */
export function pregameProbabilities(advantage: number, slope: number): readonly [number, number] {
  if (!Number.isFinite(slope) || !Number.isFinite(advantage) || Math.abs(advantage) > 1) {
    throw new Error("Invalid pregame model input.");
  }
  const logOdds = advantage * slope;
  const odds = Math.exp(-Math.abs(logOdds));
  const lower = odds / (1 + odds);
  return logOdds < 0 ? [lower, 1 - lower] : [1 - lower, lower];
}
