import { parseStableUuid, StableUuidKind } from "../tournament-engine/domain";
import type {
  ActivateMatchRevisionInput,
  MatchRevisionEventInput
} from "../tournament-engine/persistence/contracts";
import {
  buildGhostHistory, CommittedMatchRevision, GhostHistoryRequest, IdentityDecision
} from "./history";

function id<K extends StableUuidKind>(kind: K, n: number) {
  return parseStableUuid(`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, kind);
}

const tournament = id("tournament", 1);
const earlier = id("tournament", 2);
const player = (n: number) => id("tournament_player", n);
const match = (n: number) => id("match", n);
const team = (n: number) => id("tournament_team", n);

function side(teamNumber: number, first: number, second: number) {
  return {
    teamId: team(teamNumber),
    displayName: "Ignored team name",
    players: [first, second].map((n, i) => ({
      playerId: player(n),
      rosterMembershipId: id("roster_membership", n + 100),
      rosterSlot: i + 1,
      displayName: "Same name for everyone"
    }))
  };
}

const teams = [side(10, 1, 2), side(20, 3, 4)];

function event(n: number, shooter: number, outcome: "make" | "miss" | "vom" = "make",
  classification?: NonNullable<MatchRevisionEventInput["shotAttempt"]>["classification"]
): MatchRevisionEventInput {
  const base = {
    id: id("scoring_event", n),
    sequence: n,
    playerId: player(shooter),
    teamId: team(shooter <= 2 ? 10 : 20)
  };
  if (outcome === "vom") return { ...base, type: "vom" };
  const cupDelta = classification === "di" ? 2 : classification === "tri" ? 3 :
    outcome === "make" ? 1 : 0;
  return { ...base, type: "shot_attempt", shotAttempt: { outcome, cupDelta, classification } };
}

function final(order: number, changes: Partial<CommittedMatchRevision> = {}): CommittedMatchRevision {
  return {
    tournamentId: tournament,
    matchId: match(order),
    commitOrder: order,
    stage: "pod_play",
    revision: {
      id: id("match_revision", order),
      revisionNumber: 1,
      sourceAdapter: "in_app_live",
      status: "final",
      scoreAvailability: "complete"
    },
    teams,
    events: [event(1, 1), event(2, 2, "miss"), event(3, 3, "miss")],
    attemptSource: "canonical",
    ...changes
  };
}

function start(roster: CommittedMatchRevision["teams"] = teams) {
  return {
    commandId: "00000000-0000-4000-8000-900000000001",
    acceptedVersion: 1,
    projectionVersion: 78,
    stateAfterCommand: {
      sessionId: "00000000-0000-4000-8000-900000000002",
      version: 1,
      status: "in_progress",
      scoreAvailability: "partial",
      phase: { kind: "guy2guy", overtimeRound: 0 },
      roster: { teams: roster, frozenAtSequence: 1 },
      result: { reduction: { match: { attempts: 0 } },
        scores: roster.map(t => ({ teamId: t.teamId, score: 0 })) }
    }
  };
}

type Changes = Partial<GhostHistoryRequest> & { teams?: CommittedMatchRevision["teams"] };

function request({ teams: roster, ...changes }: Changes = {}): GhostHistoryRequest {
  return {
    tournamentId: tournament,
    matchId: match(99),
    startOrder: 30,
    poolBefore: 10,
    target: { kind: "start", receipt: start(roster) },
    history: [],
    identities: [],
    ...changes
  };
}

function read(changes: Changes = {}) {
  const data = buildGhostHistory(request(changes));
  if (!data.available) throw new Error(data.reason);
  return data;
}

function link(t: typeof tournament, n: number, person: number, order = 1): IdentityDecision {
  return { tournamentId: t, playerId: player(n), commitOrder: order, status: "verified",
    personId: id("tournament_player", person + 500) };
}

describe("GHOST at the committed Start boundary", () => {
  it("keeps two new teams eligible, separating confirmed newcomers from uncertain history", () => {
    const data = read({ identities: [{ tournamentId: tournament, playerId: player(1),
      commitOrder: 2, status: "confirmed_new" }] });
    expect(data.mode).toBe("start");
    expect(data.teams.map(t => t.pairGames)).toEqual([0, 0]);
    expect(data.teams[0].players[0]).toMatchObject({
      linkStatus: "confirmed_new", priorGames: 0, attempts: 0, verifiedGames: 0
    });
    expect(data.teams[0].players[1].linkStatus).toBe("uncertain");
    expect(data.pool).toMatchObject({ attempts: 0, makes: 0 });
    expect(JSON.stringify(data)).not.toMatch(/Ignored team|Same name|displayName/);
  });

  it("pins the real Start versions and refuses later, partial or mismatched states", () => {
    expect(read()).toMatchObject({
      commandId: "00000000-0000-4000-8000-900000000001", sessionId: "00000000-0000-4000-8000-900000000002",
      sessionVersion: 1, projectionVersion: 78
    });
    const receipt = start();
    const state = receipt.stateAfterCommand;
    for (const change of [
      { version: 2 }, { status: "final" },
      { roster: { ...state.roster, frozenAtSequence: 2 } },
      { phase: { kind: "normal", overtimeRound: 0 } },
      { scoreAvailability: "unrecorded" },
      { result: { ...state.result, scores: [] } },
      { result: { ...state.result, reduction: { match: { attempts: 1 } } } }
    ]) {
      const target = { kind: "start" as const, receipt: {
        ...receipt, stateAfterCommand: { ...state, ...change }
      } };
      expect(buildGhostHistory(request({ target }))).toEqual({
        available: false, reason: "invalid_source"
      });
    }
  });

  it("accepts a canonical activation's frozen participants and never emits audit metadata", () => {
    const activation: Pick<ActivateMatchRevisionInput, "teams" | "events"> = {
      teams: teams.map((t, i) => ({
        ...t, sideNumber: i === 0 ? 1 : 2, result: i === 0 ? "win" : "loss",
        metadata: { testValue: "do not export" }
      })),
      events: [{ ...event(1, 1), sourceReference: "do not export" }]
    };
    const data = read({ history: [final(3, activation)] });
    expect(data.pool).toMatchObject({ makes: 1, attempts: 1 });
    expect(JSON.stringify(data)).not.toMatch(/do not export|displayName|sourceReference/);
  });

  it("lets an unlinked player gain local history without changing the frozen pool", () => {
    const first = final(12);
    const input = { history: [first] };
    expect(read({ ...input, startOrder: 12 }).teams[0].players[0].priorGames).toBe(0);
    const data = read(input);
    expect(data.pool).toMatchObject({ attempts: 0, verifiedGames: 0 });
    expect(data.teams[0].players[0]).toMatchObject({
      priorGames: 1, verifiedGames: 1, makes: 1, attempts: 1, linkStatus: "uncertain"
    });
    expect(data.teams[0].pairGames).toBe(1);
  });

  it("selects one revision per cutoff, ignoring current, concurrent, equal and later records", () => {
    const original = final(5);
    const correction = final(14, {
      matchId: original.matchId,
      revision: { ...final(14).revision, revisionNumber: 2, sourceAdapter: "operator_correction" },
      events: [event(1, 1, "miss"), event(2, 3)]
    });
    const concurrent = final(16, {
      revision: { ...final(16).revision, status: "in_progress", scoreAvailability: "partial" }
    });
    const history = [correction, final(7, { matchId: match(99) }), original, concurrent,
      final(30), final(40, { matchId: original.matchId }), correction];
    const data = read({ history });
    expect(data).toEqual(read({ history: [original, correction] }));
    expect(data.poolSources.map(s => s.revisionId)).toEqual([original.revision.id]);
    expect(data.matches).toHaveLength(1);
    expect(data.matches[0]).toMatchObject({
      revisionId: correction.revision.id, commitOrder: 14, revisionNumber: 2
    });
    expect(data.teams[0].players[0]).toMatchObject({ makes: 0, attempts: 1, priorGames: 1 });
    expect(data).toMatchObject({ poolBefore: 10, startOrder: 30 });
  });

  it.each(["forfeited", "cancelled", "postponed", "scheduled", "in_progress"] as const)(
    "never falls back to an earlier final when the current status is %s", status => {
      const replacement = final(12, { matchId: match(3),
        revision: { ...final(12).revision, status, revisionNumber: 2 } });
      const data = read({ history: [replacement, final(3)] });
      expect(data.pool.verifiedGames).toBe(1);
      expect(data.matches).toEqual([]);
      expect(data.teams[0].players[0].priorGames).toBe(0);
    }
  );

  it("counts rematches by match ID, independent of team order, player order and stage", () => {
    const swapped = final(11, { stage: "playoffs",
      teams: [side(20, 4, 3), side(10, 2, 1)] });
    const data = read({ history: [swapped, final(10), final(10)] });
    expect(data.matches.map(m => m.stage)).toEqual(["pod_play", "playoffs"]);
    expect(data.poolSources).toEqual([]);
    expect(data.teams.map(t => t.pairGames)).toEqual([2, 2]);
    expect(data.teams[0].players[0].priorGames).toBe(2);
  });

  it("isolates even identical local IDs in same-year tournaments until both links are verified", () => {
    const other = final(5, { tournamentId: earlier, matchId: match(99) });
    const history = [other];
    expect(read({ history }).matches).toHaveLength(0);
    const identities = [link(earlier, 1, 1), link(tournament, 1, 1),
      link(earlier, 2, 2), link(tournament, 2, 2, 30)];
    const mixed = read({ history, identities });
    expect(mixed.pool.attempts).toBe(3);
    expect(mixed.teams[0].players.map(p => p.priorGames)).toEqual([1, 0]);
    expect(mixed.teams[0].pairGames).toBe(0);
    const later = read({ history, identities, startOrder: 31 });
    expect(later.teams[0].pairGames).toBe(1);
    expect(later.matches[0].tournamentId).toBe(earlier);
  });

  it("credits two veterans now paired together only for their own games", () => {
    const history = [final(4, { tournamentId: earlier })];
    const identities = [link(earlier, 1, 1), link(earlier, 3, 3),
      link(tournament, 6, 1), link(tournament, 7, 3)];
    const data = read({ history, identities, teams: [side(40, 6, 7), teams[1]] });
    expect(data.teams[0].players.map(p => p.priorGames)).toEqual([1, 1]);
    expect(data.teams[0].pairGames).toBe(0);
    expect(data.matches).toHaveLength(1);
    expect(data.matches[0].sides[0].participants[0]).toMatchObject({
      priorPlayerId: player(1), playerId: player(6)
    });
  });

  it("honors a link withdrawal without erasing valid local history", () => {
    const history = [final(4, { tournamentId: earlier }), final(12)];
    const identities: IdentityDecision[] = [link(tournament, 1, 1), link(earlier, 1, 1),
      { tournamentId: tournament, playerId: player(1), commitOrder: 17, status: "uncertain" }];
    expect(read({ history, identities, startOrder: 17 }).teams[0].players[0].priorGames).toBe(2);
    expect(read({ history, identities }).teams[0].players[0].priorGames).toBe(1);
  });

  it("uses the frozen membership, never the previous occupant of a slot", () => {
    const newTeams = [side(10, 8, 2), teams[1]];
    const data = read({ teams: newTeams, history: [final(5)] });
    expect(data.teams[0].pairGames).toBe(0);
    expect(data.teams[0].players[0]).toMatchObject({
      playerId: player(8), rosterMembershipId: id("roster_membership", 108),
      attempts: 0, priorGames: 0
    });
    expect(data.teams[0].players[1].attempts).toBe(1);
  });

  it("distinguishes a verified non-shooter from a missing or reconstructed scorecard", () => {
    const history = [
      final(2, { events: [] }),
      final(3, { attemptSource: "missing" }),
      final(4, { attemptSource: "reconstructed" }),
      final(5, { revision: { ...final(5).revision, scoreAvailability: "unrecorded" } }),
      final(6)
    ];
    const data = read({ history });
    expect(data.pool).toEqual({
      verifiedGames: 1, makes: 1, attempts: 3, missingGames: 3, reconstructedGames: 1
    });
    expect(data.teams[1]).toMatchObject({ pairGames: 5, verifiedPairGames: 1 });
    expect(data.teams[1].players[1]).toMatchObject({
      priorGames: 5, makes: 0, attempts: 0, verifiedGames: 1, missingGames: 3,
      reconstructedGames: 1
    });
    expect(data.matches.map(m => m.sides[1].participants[1].attempts)).toEqual([
      null, null, null, null, 0
    ]);
  });

  it("uses canonical attempts, ignoring cup multipliers, non-shot events and Vom", () => {
    const events = [
      event(1, 1, "miss", "di"), event(2, 1, "miss", "tri"),
      event(3, 1, "miss", "guy"), event(4, 1, "miss", "splash_out"),
      event(5, 1, "vom"), event(6, 1), event(7, 3, "miss")
    ];
    const data = read({ history: [final(2, { events })] });
    expect(data.pool).toMatchObject({ attempts: 6, makes: 1 });
    expect(data.teams[0].players[0]).toMatchObject({ attempts: 5, makes: 1 });
    expect(data.teams[1].players[0]).toMatchObject({ attempts: 1, makes: 0 });
  });

  it.each(["excel_import", "legacy_backfill", "operator_correction"] as const)(
    "labels %s targets as replay and tolerates missing historical membership references",
    sourceAdapter => {
      const archived = teams.map(t => ({ ...t, players: t.players.map(p => ({
        playerId: p.playerId, rosterSlot: p.rosterSlot
      })) }));
      const history = [final(3, {
        teams: archived, revision: { ...final(3).revision, sourceAdapter }
      })];
      const revision = { id: id("match_revision", 99), sourceAdapter };
      const result = read({ target: { kind: "replay", teams: archived, revision }, history });
      expect(result).toMatchObject({ revisionId: revision.id, sourceAdapter });
      expect(result.mode).toBe("replay");
      expect(result.matches[0].sourceAdapter).toBe(sourceAdapter);
      expect(result.pool.attempts).toBe(3);
      expect(buildGhostHistory(request({ teams: archived }))).toEqual({
        available: false, reason: "unresolved_roster"
      });
    }
  );

  it("rejects unresolved, repeated and ambiguous current roster members", () => {
    const receipt = start();
    const target = { kind: "start" as const, receipt: {
      ...receipt, stateAfterCommand: { ...receipt.stateAfterCommand, roster: null }
    } };
    expect(buildGhostHistory(request({ target }))).toEqual({
      available: false, reason: "unresolved_roster"
    });
    for (const current of [
      [teams[0]], [teams[0], teams[0]], [teams[0], side(20, 3, 1)],
      [teams[0], { ...teams[1], players: teams[1].players.slice(1) }],
      [teams[0], { ...teams[1], players: teams[1].players.map(p => ({ ...p, rosterSlot: 1 })) }]
    ]) {
      expect(buildGhostHistory(request({ teams: current }))).toEqual({
        available: false, reason: "unresolved_roster"
      });
    }
  });

  it("fails closed for unknown ordering, conflicting revisions or verified identities", () => {
    expect(buildGhostHistory(request({ poolBefore: 31 }))).toEqual({
      available: false, reason: "invalid_cutoff"
    });
    expect(buildGhostHistory(request({ startOrder: NaN }))).toEqual({
      available: false, reason: "invalid_cutoff"
    });
    expect(() => read({ history: [final(1, { commitOrder: NaN })] })).toThrow(/commit order/);
    expect(() => read({ history: [final(5), final(5, { events: [] })] })).toThrow(/Ambiguous/);
    expect(() => read({ identities: [link(tournament, 1, 1), link(tournament, 2, 1)] }))
      .toThrow(/Ambiguous verified/);
    expect(() => read({ identities: [link(earlier, 1, 7), link(earlier, 1, 8)] }))
      .toThrow(/Ambiguous history/);
  });

  it("rejects invalid attribution and inconsistent finals instead of silently counting them", () => {
    const bad = [event(1, 7), { ...event(1, 1), teamId: team(20) }];
    for (const e of bad) {
      expect(() => read({ history: [final(3, { events: [e] })] })).toThrow(/frozen roster/);
    }
    expect(() => read({ history: [final(2, { events: [
      event(1, 1), { type: "forfeit", id: id("scoring_event", 2), sequence: 2 }
    ] })] })).toThrow(/conflicting resolution/);
    expect(() => read({ history: [final(4, { events: [event(1, 1), event(1, 1)] })] }))
      .toThrow(/sequences/);
  });
});
