import { parseStableUuid, StableUuidKind } from "../../tournament-engine/domain";
import { buildGhostHistory, CommittedMatchRevision, GhostHistoryRequest, IdentityDecision } from "../history";
import { pregameFeatures, pregameFromSummary, pregameProbabilities, PregameOptions } from "./index";

function id<K extends StableUuidKind>(kind: K, value: number) {
  return parseStableUuid(`00000000-0000-4000-8000-${String(value).padStart(12, "0")}`, kind);
}

const current = id("tournament", 1);
const older = id("tournament", 2);
const player = (n: number) => id("tournament_player", n);
const side = (n: number, a: number, b: number) => ({
  teamId: id("tournament_team", n),
  players: [a, b].map((p, i) => ({ playerId: player(p), rosterSlot: i + 1 }))
});
const teams = [side(11, 1, 2), side(12, 3, 4)];

function game(order: number, shots: [number, "make" | "miss"][],
  change: Partial<CommittedMatchRevision> = {}
): CommittedMatchRevision {
  return {
    tournamentId: current,
    matchId: id("match", order),
    commitOrder: order,
    stage: "pod_play",
    revision: {
      id: id("match_revision", order), revisionNumber: 1, status: "final",
      sourceAdapter: "in_app_live", scoreAvailability: "complete"
    },
    teams,
    events: shots.map(([n, outcome], i) => ({
      id: id("scoring_event", order * 100 + i),
      sequence: i + 1,
      type: "shot_attempt",
      playerId: player(n),
      teamId: teams[n < 3 ? 0 : 1].teamId,
      shotAttempt: { outcome, cupDelta: outcome === "make" ? 1 : 0 }
    })),
    attemptSource: "canonical",
    ...change
  };
}

function read(history: CommittedMatchRevision[], change: Partial<GhostHistoryRequest> = {}) {
  const result = buildGhostHistory({
    tournamentId: current, matchId: id("match", 99), poolBefore: 1, startOrder: 50,
    target: { kind: "replay", teams,
      revision: { id: id("match_revision", 99), sourceAdapter: "excel_import" } },
    history, identities: [], ...change
  });
  if (!result.available) throw new Error(result.reason);
  return result;
}

const shots = game(5, [[1, "make"], [2, "miss"], [3, "miss"]]);
const playoff = game(9, [[1, "miss"], [2, "make"], [2, "miss"]], { stage: "playoffs" });
const links: IdentityDecision[] = [current, older].flatMap(tournamentId =>
  [1, 2, 3, 4].map(n => ({
    tournamentId, playerId: player(n), personId: player(n + 100),
    commitOrder: 2, status: "verified" as const
  }))
);
const twoSeasons = read([{ ...shots, tournamentId: older }, playoff], { identities: links });
const ageByTournament = { [current]: 0, [older]: 1 };

describe("GHOST pregame evidence", () => {
  it("shrinks four makes in ten attempts to 28.6% with an empty reference pool", () => {
    const ten = game(3, Array.from({ length: 10 }, (_, i) => [1, i < 4 ? "make" : "miss"]));
    const f = pregameFeatures(read([ten]));
    expect(f).toMatchObject({ prior: 0.248, fallback: true, shooting: 0.6 });
    expect(f.teams[0].players[0].rate).toBeCloseTo(0.286, 12);
    expect(f.teams[0].rate).toBeCloseTo(0.267, 12);
  });

  it("uses the exact verified pool before each fold and holds it fixed for subsequent games", () => {
    const miss = game(3, [[1, "miss"]]);
    const history = [miss, shots, playoff];
    const atStart = pregameFeatures(read(history, { poolBefore: 5, startOrder: 5 }));
    const later = pregameFeatures(read(history, { poolBefore: 5 }));
    expect(atStart).toMatchObject({ prior: 0, fallback: false });
    expect(later.prior).toBe(atStart.prior);
    expect(later.teams[0].players[0].attempts).toBe(3);
    expect(pregameFeatures(read(history, { poolBefore: 6 })).prior).toBe(0.25);
  });

  it("never uses later games, missing cards or reconstructed attempts", () => {
    const unseen = [game(50, [[1, "make"]]), game(55, [[1, "miss"]]),
      game(12, [[1, "make"]], { attemptSource: "missing" }),
      game(16, [[1, "make"]], { attemptSource: "reconstructed" })];
    const options = { variant: "pair" } as const;
    expect(pregameFeatures(read([shots, ...unseen], { poolBefore: 40 }), options))
      .toEqual(pregameFeatures(read([shots], { poolBefore: 40 }), options));
  });

  it("uses the same prior for confirmed newcomers and uncertain records", () => {
    const f = pregameFeatures(read([], { identities: [{
      tournamentId: current, playerId: player(1), status: "confirmed_new", commitOrder: 3
    }] }));
    expect(f).toMatchObject({ shooting: 0.5, advantage: 0 });
    expect(f.teams[0].players.map(p => p.linkStatus)).toEqual(["confirmed_new", "uncertain"]);
    expect(f.teams[0].players.map(p => p.rate)).toEqual([f.prior, f.prior]);
    expect(f.teams[0]).toMatchObject({ cohort: "newcomers", uncertain: true, replacement: null });
  });

  it("keeps ties neutral when a shrunk rate matches the pool to floating precision", () => {
    const recorded = { makes: 3, attempts: 14 };
    const unknown = { makes: 0, attempts: 0 };
    const f = pregameFromSummary({
      pool: { makes: 6, attempts: 28 },
      teams: [
        { teamId: "A", players: [recorded, recorded] },
        { teamId: "B", players: [unknown, unknown] }
      ]
    });
    expect(f).toMatchObject({ advantage: 0, shooting: 0.5 });
  });

  it("uses verified local counts despite uncertain links, without a bonus or penalty", () => {
    const known = pregameFeatures(read([shots], { identities: links }));
    const uncertain = pregameFeatures(read([shots]));
    expect(uncertain.teams[1]).toMatchObject({ cohort: "mixed", uncertain: true });
    expect(known.teams[1].uncertain).toBe(false);
    expect(known.advantage).toBe(uncertain.advantage);
    expect(known.shooting).toBe(uncertain.shooting);
  });

  it("preserves veteran histories without carrying effects to a new pair or substitute", () => {
    const history = read([shots], { target: {
      kind: "replay", teams: [side(11, 1, 3), side(12, 2, 5)],
      revision: { id: id("match_revision", 99), sourceAdapter: "excel_import" }
    } });
    const f = pregameFeatures(history, { variant: "pair", replacementTeamIds: [teams[1].teamId] });
    expect(f.teams[0]).toMatchObject({ cohort: "new_partnership", pairEffect: 0, replacement: false });
    expect(f.teams[1]).toMatchObject({ cohort: "mixed", pairEffect: 0, replacement: true });
    expect(f.teams[1].players[1]).toMatchObject({ attempts: 0, rate: f.prior });
    expect(f.advantage).toBe(pregameFeatures(history).advantage);
  });
});

describe("one-factor pregame comparisons", () => {
  it("weights age separately from stage and leaves the comparator unchanged", () => {
    const a = pregameFeatures(twoSeasons);
    const b = pregameFeatures(twoSeasons, { variant: "recency", ageByTournament });
    const c = pregameFeatures(twoSeasons, { variant: "playoff" });
    expect(a.teams[0].players[0].rate).toBeCloseTo((1 + 30 * a.prior) / 32, 12);
    expect(b.teams[0].players[0].rate).toBeCloseTo((0.5 + 30 * a.prior) / 31.5, 12);
    expect(c.teams[0].players[0].rate).toBeCloseTo((1 + 30 * a.prior) / 32.4, 12);
    for (const f of [b, c]) {
      expect(f.shooting).toBe(a.shooting);
      expect(f.teams[0].pairEffect).toBe(0);
    }
  });

  it("shrinks the verified joint shooting effect and leaves the baseline alone", () => {
    const pair = pregameFeatures(twoSeasons, { variant: "pair" });
    const team = pair.teams[0];
    expect(team.cohort).toBe("returning_pair");
    expect(team.pairEffect).toBeCloseTo(0.2 * (2 - 5 * team.baseRate) / 65, 12);
    expect(team.rate).toBeCloseTo(team.baseRate + team.pairEffect, 12);
    expect(pair.teams[1].pairEffect).toBe(0);
    expect(pair.shooting).toBe(pregameFeatures(twoSeasons).shooting);
  });

  it.each<PregameOptions>([
    {}, { variant: "recency", ageByTournament }, { variant: "playoff" }, { variant: "pair" }
  ])("complements predictions under team reversal with %j", options => {
    const f = pregameFeatures(twoSeasons, options);
    const reverse = pregameFeatures({ ...twoSeasons, teams: [...twoSeasons.teams].reverse() }, options);
    expect(f.advantage).toBeCloseTo(-reverse.advantage, 12);
    expect(f.shooting + reverse.shooting).toBe(1);
    const p = pregameProbabilities(f.advantage, 10);
    expect(p[0] + p[1]).toBe(1);
    expect(p).toEqual([...pregameProbabilities(reverse.advantage, 10)].reverse());
  });

  it("uses a no-intercept logistic slope and handles extreme valid inputs", () => {
    expect(pregameProbabilities(0, 30)).toEqual([0.5, 0.5]);
    expect(pregameProbabilities(0.5, 2)[0]).toBeCloseTo(1 / (1 + Math.exp(-1)), 12);
    expect(pregameProbabilities(-1, 1e6)).toEqual([0, 1]);
    expect(() => pregameProbabilities(0, NaN)).toThrow(/Invalid/);
    expect(() => pregameProbabilities(2, 3)).toThrow(/Invalid/);
  });

  it("rejects unknown age, incomplete breakdowns and invalid summary counts", () => {
    const bad = { variant: "recency", ageByTournament: { [current]: 0, [older]: -1 } } as const;
    expect(() => pregameFeatures(twoSeasons, { variant: "recency" })).toThrow(/age/);
    expect(() => pregameFeatures(twoSeasons, bad)).toThrow(/age/);
    const summary = { pool: twoSeasons.pool, teams: twoSeasons.teams };
    expect(pregameFromSummary(summary).advantage).toBe(pregameFeatures(twoSeasons).advantage);
    expect(() => pregameFromSummary(summary, { variant: "playoff" })).toThrow(/breakdown/);
    expect(() => pregameFromSummary({ ...summary, pool: { makes: 2, attempts: 1 } }))
      .toThrow(/counts/);
  });
});
