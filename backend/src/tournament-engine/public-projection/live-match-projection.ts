import type { MatchRevisionEventInput } from "../persistence/contracts";
import { EnginePersistenceInvariantError } from "../persistence/errors";
import type { EnginePostgresExecutor } from "../persistence/postgres-engine-executor";
import { readEffectiveLiveScoringEvents } from "../persistence/postgres-live-scoring.store";
import { reduceCanonicalRuskiEvents } from "../scoring/canonical-event.reducer";
import { historyForFrozenLineup } from "./matchup-history";
import type { CanonicalRuskiScoringTotals } from "../scoring/contracts";
import type { LiveScoringState } from "../scoring/live";
import type {
  CanonicalPublicMatch,
  CanonicalPublicMatchEvent,
  CanonicalPublicMatchParticipant,
  CanonicalPublicMatchSummary,
  CanonicalPublicScorecard,
  CanonicalPublicStatistic,
  CanonicalPublicTournament,
  CanonicalPublicTournamentSummary
} from "./contracts";

const scorecardColumns: CanonicalPublicScorecard["columns"] = [
  { key: "sequence", label: "Play", kind: "sequence" },
  { key: "player", label: "Player", kind: "participant" },
  { key: "outcome", label: "Result", kind: "value" },
  { key: "classification", label: "Type", kind: "marker" },
  { key: "cupDelta", label: "Cups", kind: "value" }
];

const emptyTotals = reduceCanonicalRuskiEvents([]).match;

const boxScoreColumns = [
  { key: "attempts", label: "Attempts", format: "integer" },
  { key: "makes", label: "Makes", format: "integer" },
  { key: "misses", label: "Misses", format: "integer" },
  { key: "shooting_percentage", label: "Shooting Percentage", format: "percentage" },
  { key: "cups_scored", label: "Cups Scored", format: "integer" },
  { key: "cups_against", label: "Cups Against", format: "integer" },
  { key: "cup_differential", label: "Cup Differential", format: "integer" },
  { key: "splash_outs", label: "Splash Outs", format: "integer" },
  { key: "guys", label: "Guys", format: "integer" },
  { key: "dis", label: "Dis", format: "integer" },
  { key: "tris", label: "Tris", format: "integer" },
  { key: "voms", label: "Voms", format: "integer" }
] as const;

export async function buildLiveMatchStub(
  executor: EnginePostgresExecutor,
  baseline: CanonicalPublicMatch,
  state: LiveScoringState,
  occurredAt: string
): Promise<CanonicalPublicMatch> {
  if (state.status !== "in_progress" || state.roster === null) {
    throw new EnginePersistenceInvariantError("An open live projection requires frozen participants.");
  }
  const frozenTeams = state.roster.teams;
  const keys = await readPublicKeys(executor,
    frozenTeams.map((team) => team.teamId),
    frozenTeams.flatMap((team) => team.players.map((player) => player.playerId))
  );
  const scores = new Map(state.result.scores.map((team) => [team.teamId, team.score]));
  const participants: CanonicalPublicMatchParticipant[] = frozenTeams.map((team) => {
    const teamId = mustFindKey(keys.teams, team.teamId);
    const existing = baseline.participants.find((item) => item.side === team.side);
    return {
      side: team.side,
      role: team.side === 1 ? "home" : "away",
      team: { id: teamId, name: team.displayName },
      players: team.players.map((player) => ({
        id: mustFindKey(keys.players, player.playerId),
        displayName: player.displayName,
        rosterSlot: player.rosterSlot
      })),
      seed: existing?.seed ?? null,
      score: scores.get(team.teamId) ?? 0,
      result: null
    };
  });

  const totals = state.result.reduction;
  const teamTotals = new Map(totals.teams.map((item) => [item.teamId, item.totals]));
  const playerTotals = new Map(totals.players.map((item) => [item.playerId, item.totals]));
  const lines = frozenTeams.flatMap((team) => {
    const teamId = mustFindKey(keys.teams, team.teamId);
    return [{
      id: teamId, name: team.displayName, type: "team" as const,
      teamId, totals: teamTotals.get(team.teamId) ?? emptyTotals
    }, ...team.players.map((player) => ({
      id: mustFindKey(keys.players, player.playerId),
      name: player.displayName, type: "player" as const,
      teamId, totals: playerTotals.get(player.playerId) ?? emptyTotals
    }))];
  });
  const valuesForLine = (line: (typeof lines)[number]) => {
    const values = statisticValues(line.totals);
    if (line.type !== "team") return values;
    const against = participants.find((item) => item.team.id !== line.teamId)?.score ?? 0;
    return { ...values, cups_against: against, cup_differential: line.totals.cupsScored - against };
  };
  const statistics: CanonicalPublicStatistic[] = lines.map((line) => ({
    scope: "match",
    scopeId: baseline.id,
    stage: baseline.stage,
    subject: line.type === "team"
      ? { id: line.id, name: line.name }
      : { id: line.id, displayName: line.name },
    values: valuesForLine(line)
  }));
  return {
    ...baseline,
    matchupHistory: historyForFrozenLineup(baseline, participants),
    status: "in_progress",
    scoreAvailability: "partial",
    participants,
    winner: null,
    timestamps: {
      ...baseline.timestamps,
      startedAt: state.roster.frozenAt,
      endedAt: null,
      updatedAt: occurredAt
    },
    events: [],
    statistics,
    boxScore: {
      columns: boxScoreColumns,
      rows: lines.map((line) => ({
        id: `live-box-${line.type}-${line.id}`,
        subject: { id: line.id, displayName: line.name, type: line.type },
        teamId: line.teamId,
        values: valuesForLine(line)
      })),
      totals: {}
    },
    scorecard: { columns: scorecardColumns, rows: [] }
  };
}

export async function hydrateLiveMatch(
  executor: EnginePostgresExecutor,
  stub: CanonicalPublicMatch,
  sessionId: string,
  sessionVersion: number
): Promise<CanonicalPublicMatch> {
  const canonical = await readEffectiveLiveScoringEvents(executor, sessionId, sessionVersion);
  const keys = await readPublicKeys(executor,
    canonical.flatMap((event) => event.teamId === undefined ? [] : [event.teamId]),
    canonical.flatMap((event) => event.playerId === undefined ? [] : [event.playerId])
  );
  const events: CanonicalPublicMatchEvent[] = canonical.map((event) =>
    projectEvent(stub.id, event, keys)
  );
  const rows: CanonicalPublicScorecard["rows"] = events.flatMap((event) => {
    if (event.type !== "shot_attempt") return [];
    const participant = stub.participants.find((item) => item.team.id === event.teamId);
    if (participant === undefined) {
      throw new EnginePersistenceInvariantError("A live attempt has no public match participant.");
    }
    const player = participant.players.find((item) => item.id === event.playerId);
    if (player === undefined) {
      throw new EnginePersistenceInvariantError("A live attempt has no public match player.");
    }
    return [{
      id: event.id,
      sequence: event.sequence,
      side: participant.side,
      teamId: participant.team.id,
      playerId: player.id,
      playerDisplayName: player.displayName,
      values: {
        sequence: event.sequence,
        player: player.displayName,
        outcome: String(event.details.outcome),
        classification: typeof event.details.classification === "string"
          ? event.details.classification : null,
        cupDelta: Number(event.details.cupDelta)
      }
    }];
  });
  return { ...stub, events, scorecard: { columns: scorecardColumns, rows } };
}

export function liveMatchSummary(detail: CanonicalPublicMatch): CanonicalPublicMatchSummary {
  const { events, statistics, boxScore, scorecard, matchupHistory, ...summary } = detail;
  return summary;
}

export function overlayLiveTournament(
  baseline: CanonicalPublicTournament,
  summary?: CanonicalPublicTournamentSummary | null,
  details?: readonly CanonicalPublicMatch[] | null,
  previousMatches?: readonly LiveMatchStatisticSource[] | null
): CanonicalPublicTournament {
  if (summary == null && (details == null || details.length === 0)) return baseline;
  const live = new Map((details ?? []).map((match) => [match.id, match]));
  const bracket = baseline.bracket === null ? null : {
    ...baseline.bracket,
    rounds: baseline.bracket.rounds.map((round) => ({
      ...round,
      matches: round.matches.map((match) =>
        match.matchId !== null && live.get(match.matchId)?.status === "in_progress"
          ? { ...match, status: "in_progress" as const }
          : match
      )
    }))
  };
  return {
    ...baseline,
    ...summary,
    matches: baseline.matches.map((match) => {
      const updated = live.get(match.id);
      return updated === undefined ? match : liveMatchSummary(updated);
    }),
    statistics: overlayStatistics(baseline, live, previousMatches ?? []),
    bracket
  };
}

export type LiveMatchStatisticSource = Pick<CanonicalPublicMatch, "id" | "podId" | "stage" | "statistics">;

function overlayStatistics(
  baseline: CanonicalPublicTournament,
  live: ReadonlyMap<string, CanonicalPublicMatch>,
  previousMatches: readonly LiveMatchStatisticSource[]
): readonly CanonicalPublicStatistic[] {
  const entries = new Map(baseline.statistics
    .filter((statistic) => statistic.scope !== "match" || !live.has(statistic.scopeId))
    .map((statistic) => [statisticKey(statistic), statistic]));
  for (const match of previousMatches) {
    if (live.has(match.id)) adjustAggregate(entries, baseline.id, match, -1);
  }
  for (const match of live.values()) {
    adjustAggregate(entries, baseline.id, match, 1);
    for (const statistic of match.statistics) entries.set(statisticKey(statistic), statistic);
  }
  return [...entries.values()];
}

function adjustAggregate(
  entries: Map<string, CanonicalPublicStatistic>,
  tournamentId: string,
  match: LiveMatchStatisticSource,
  direction: 1 | -1
): void {
  for (const statistic of match.statistics) {
    const targets: CanonicalPublicStatistic[] = [
      { ...statistic, scope: "tournament", scopeId: tournamentId, stage: null },
      { ...statistic, scope: "tournament", scopeId: tournamentId, stage: match.stage }
    ];
    if (match.podId !== null) targets.push({ ...statistic, scope: "pod", scopeId: match.podId, stage: "pod_play" });
    for (const target of targets) {
      const key = statisticKey(target);
      const values: Record<string, number | null> = { ...entries.get(key)?.values };
      for (const [metric, count] of Object.entries(target.values)) {
        if (metric !== "shooting_percentage" && count !== null) {
          values[metric] = (values[metric] ?? 0) + direction * count;
        }
      }
      const attempts = values.attempts ?? 0;
      values.shooting_percentage = attempts === 0 ? null : (values.makes ?? 0) / attempts;
      entries.set(key, { ...target, values });
    }
  }
}

function statisticKey(statistic: CanonicalPublicStatistic): string {
  const type = statistic.subject === null ? null : "name" in statistic.subject ? "team" : "player";
  return JSON.stringify([statistic.scope, statistic.scopeId, statistic.stage, type, statistic.subject?.id]);
}

function statisticValues(totals: CanonicalRuskiScoringTotals): Readonly<Record<string, number | null>> {
  return {
    attempts: totals.attempts,
    makes: totals.makes,
    misses: totals.misses,
    shooting_percentage: totals.shootingPercentage,
    cups_scored: totals.cupsScored,
    splash_outs: totals.splashOuts,
    guys: totals.guys,
    dis: totals.dis,
    tris: totals.tris,
    voms: totals.voms
  };
}

interface PublicKeys {
  readonly teams: ReadonlyMap<string, string>;
  readonly players: ReadonlyMap<string, string>;
}

async function readPublicKeys(
  executor: EnginePostgresExecutor,
  teamIds: readonly string[],
  playerIds: readonly string[]
): Promise<PublicKeys> {
  const result = await executor.query<{ kind: "team" | "player"; id: string; public_key: string }>(`
    SELECT 'team' AS kind, id, public_key FROM engine_teams WHERE id = ANY($1::uuid[])
    UNION ALL
    SELECT 'player' AS kind, id, public_key FROM engine_players WHERE id = ANY($2::uuid[])
  `, [[...new Set(teamIds)], [...new Set(playerIds)]]);
  const teams = new Map<string, string>();
  const players = new Map<string, string>();
  for (const row of result.rows) {
    (row.kind === "team" ? teams : players).set(row.id, row.public_key);
  }
  return { teams, players };
}

function mustFindKey(keys: ReadonlyMap<string, string>, id: string): string {
  const key = keys.get(id);
  if (key === undefined) {
    throw new EnginePersistenceInvariantError("Live scoring could not resolve a public participant identity.");
  }
  return key;
}

function projectEvent(
  matchId: string,
  event: MatchRevisionEventInput,
  keys: PublicKeys
): CanonicalPublicMatchEvent {
  const phase = event.metadata?.phase ?? event.metadata?.toPhase;
  const overtimeRound = typeof phase === "object" && phase !== null && "overtimeRound" in phase
    ? phase.overtimeRound
    : undefined;
  return {
    id: `${matchId}:event:${event.sequence}`,
    sequence: event.sequence,
    type: event.type,
    teamId: event.teamId === undefined ? null : mustFindKey(keys.teams, event.teamId),
    playerId: event.playerId === undefined ? null : mustFindKey(keys.players, event.playerId),
    occurredAt: event.occurredAt ?? null,
    details: {
      ...event.shotAttempt,
      ...(typeof overtimeRound === "number" && overtimeRound > 0 ? { overtimeRound } : {})
    }
  };
}
