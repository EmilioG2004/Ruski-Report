import { createPublicMatch } from "../../public-api/v2/public-v2.fixture";
import { CanonicalPublicMatch } from "./contracts";
import { liveMatchSummary } from "./live-match-projection";
import { historyForFrozenLineup, indexMatchupHistory } from "./matchup-history";
import { toCanonicalMatchSummary } from "./postgres-canonical-source.reader";

function final(id: string, makes = 4, attempts = 8): CanonicalPublicMatch {
  const detail = createPublicMatch(id);
  detail.statistics = detail.participants.map(p => ({
    scope: "match", scopeId: id, stage: detail.stage, subject: p.team, values: { makes, attempts }
  }));
  return detail;
}

describe("matchup history per published tournament", () => {
  it("excludes the requested match, counts rematches once and recomputes only the new version", () => {
    const first = final("pod", 0, 8);
    const rematch = final("playoff");
    const earlier = indexMatchupHistory([first, rematch]);
    const corrected = indexMatchupHistory([first, final("playoff", 6, 10)]);
    expect(earlier(first)[0]).toEqual({ teamId: "team-red", games: 1, makes: 4, attempts: 8 });
    expect(corrected(first)[0]).toEqual({ teamId: "team-red", games: 1, makes: 6, attempts: 10 });
    expect(earlier(rematch)[0]).toEqual({ teamId: "team-red", games: 1, makes: 0, attempts: 8 });
    expect(indexMatchupHistory([first])(first)[0]).toMatchObject({ games: 0, attempts: 0 });
  });

  it("excludes other lineups even with identical names, but ignores player order", () => {
    const previous = final("previous");
    const current = createPublicMatch("scheduled", "scheduled", "not_started");
    current.participants[0].players = current.participants[0].players.map(p => ({ ...p, id: p.id + "-new" }));
    current.participants[1].players = [...current.participants[1].players].reverse();
    expect(indexMatchupHistory([previous, current])(current)).toEqual([
      { teamId: "team-red", games: 0, makes: 0, attempts: 0 },
      { teamId: "team-blue", games: 1, makes: 4, attempts: 8 }
    ]);
    previous.matchupHistory = indexMatchupHistory([previous])(previous);
    expect(historyForFrozenLineup(previous, current.participants)?.map(t => t.teamId)).toEqual(["team-blue"]);
    expect(liveMatchSummary(previous)).not.toHaveProperty("matchupHistory");
    expect(toCanonicalMatchSummary(previous)).not.toHaveProperty("matchupHistory");
  });

  it("does not turn incomplete or superseded games into measured zero", () => {
    const target = createPublicMatch("live", "in_progress", "partial");
    const replaced = final("original");
    replaced.correction.replacedByMatchId = "replacement";
    const history = indexMatchupHistory([
      target, replaced, final("impossible", 9, 3), final("replacement", 0, 0),
      { ...final("unknown"), statistics: [] },
      { ...final("cancelled"), status: "cancelled" },
      { ...final("forfeited"), status: "forfeited" },
      { ...final("unrecorded"), scoreAvailability: "unrecorded" }
    ]);
    expect(history(target)[0]).toEqual({ teamId: "team-red", games: 1, makes: 0, attempts: 0 });
    target.participants[0].players = [];
    expect(history(target).map(t => t.teamId)).toEqual(["team-blue"]);
  });
});
