import type { CanonicalPublicMatch, CanonicalPublicMatchParticipant, PublicMatchupHistory } from "./contracts";

// Match participation is frozen. Neither display names, player order nor
// today's team roster can stand in for the lineup in another final.
function lineup(side: CanonicalPublicMatchParticipant): string | undefined {
  const ids = side.players.map(p => p.id).sort();
  if (ids.length !== 2 || !ids[0] || !ids[1] || ids[0] === ids[1]) return undefined;
  return JSON.stringify([side.team.id, ...ids]);
}

function measured(match: CanonicalPublicMatch, teamId: string) {
  const rows = match.statistics.filter(s => s.scope === "match" && s.scopeId === match.id && s.stage === match.stage &&
    s.subject && "name" in s.subject && s.subject.id === teamId);
  if (rows.length !== 1) return undefined;
  const { makes, attempts, misses } = rows[0].values;
  if (makes == null || attempts == null || !Number.isSafeInteger(makes) ||
      !Number.isSafeInteger(attempts) || makes < 0 || attempts < makes ||
      (misses != null && misses !== attempts - makes)) return undefined;
  return { makes, attempts };
}

// Build once per canonical publication from this tournament's active revisions.
// "Other recorded games" deliberately makes no claim about time order.
export function indexMatchupHistory(matches: readonly CanonicalPublicMatch[]) {
  const totals = new Map<string, PublicMatchupHistory>();
  const samples = new Map<string, Map<string, { makes: number; attempts: number }>>();
  for (const match of matches) {
    if (match.status !== "final" || match.scoreAvailability !== "complete" ||
        match.correction.replacedByMatchId !== null) continue;
    for (const side of match.participants) {
      const key = lineup(side);
      if (!key) continue;
      const teamId = side.team.id;
      const sample = measured(match, teamId);
      if (!sample) continue;
      const games = samples.get(key) ?? new Map<string, { makes: number; attempts: number }>();
      if (games.has(match.id)) continue;
      games.set(match.id, sample);
      samples.set(key, games);
      const total = totals.get(key) ?? { teamId, games: 0, makes: 0, attempts: 0 };
      total.games++;
      total.makes += sample.makes;
      total.attempts += sample.attempts;
      totals.set(key, total);
    }
  }

  return (match: CanonicalPublicMatch): PublicMatchupHistory[] => match.participants.flatMap(side => {
    const key = lineup(side);
    if (!key) return [];
    const total = totals.get(key);
    if (!total) return [{ teamId: side.team.id, games: 0, makes: 0, attempts: 0 }];
    const own = samples.get(key)?.get(match.id);
    return [{
      teamId: total.teamId, games: total.games - (own ? 1 : 0),
      makes: total.makes - (own?.makes ?? 0), attempts: total.attempts - (own?.attempts ?? 0)
    }];
  });
}

// A live delta may inherit a materialized sample only for the exact lineup
// that started. Every final, correction or roster publication rebuilds it.
export function historyForFrozenLineup(
  baseline: CanonicalPublicMatch,
  frozen: readonly CanonicalPublicMatchParticipant[]
): readonly PublicMatchupHistory[] | undefined {
  return baseline.matchupHistory?.filter(({ teamId }) => {
    const before = baseline.participants.find(p => p.team.id === teamId);
    const now = frozen.find(p => p.team.id === teamId);
    const key = before && lineup(before);
    return key !== undefined && now !== undefined && key === lineup(now);
  });
}
