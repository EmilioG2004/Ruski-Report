import { isDeepStrictEqual } from "node:util";
import {
  isStableUuid,
  MatchId,
  TournamentId,
  TournamentPlayerId,
  TournamentTeamId,
  TournamentStage
} from "../tournament-engine/domain";
import type {
  ActivateMatchRevisionInput,
  MatchRevisionTeamInput
} from "../tournament-engine/persistence/contracts";
import { reduceCanonicalRuskiEvents } from "../tournament-engine/scoring/canonical-event.reducer";

type Revision = ActivateMatchRevisionInput["revision"];
type RosterPlayer = Pick<MatchRevisionTeamInput["players"][number],
  "playerId" | "rosterMembershipId" | "rosterSlot">;

interface RosterTeam {
  readonly teamId: TournamentTeamId;
  readonly players: readonly RosterPlayer[];
}

interface MatchKey {
  readonly tournamentId: TournamentId;
  readonly matchId: MatchId;
}

// Structural subset of M7 PersistedLiveScoringReceipt. This branch can consume
// the frozen roster without importing an unmerged live-scoring implementation.
interface StartReceipt {
  readonly commandId: string;
  readonly acceptedVersion: number;
  readonly projectionVersion: number;
  readonly stateAfterCommand: {
    readonly sessionId: string;
    readonly version: number;
    readonly status: string;
    readonly scoreAvailability: string;
    readonly phase: { readonly kind: string; readonly overtimeRound: number } | null;
    readonly roster: {
      readonly frozenAtSequence: number;
      readonly teams: readonly RosterTeam[];
    } | null;
    readonly result: {
      readonly reduction: { readonly match: { readonly attempts: number } };
      readonly scores: readonly { readonly teamId: TournamentTeamId; readonly score: number }[];
    };
  };
}

type Target =
  | { readonly kind: "start"; readonly receipt: StartReceipt }
  | { readonly kind: "replay"; readonly teams: readonly RosterTeam[];
      readonly revision: Pick<Revision, "id" | "sourceAdapter"> };

// Ordinals share one server-observed commit order across all tournaments and
// identity decisions. Neither revision.createdAt nor a local session counter
// supplies this order. Inputs at the boundary itself are always excluded.
export interface GhostHistoryRequest extends MatchKey {
  readonly target: Target;
  readonly startOrder: number;
  readonly poolBefore: number;
  readonly history: readonly CommittedMatchRevision[];
  readonly identities: readonly IdentityDecision[];
}

// Accepts the identity and scoring fields of a canonical activation. Callers
// should project away names, credentials and unrelated audit data.
export interface CommittedMatchRevision extends MatchKey {
  readonly commitOrder: number;
  readonly stage: TournamentStage;
  readonly revision: Pick<Revision, "id" | "revisionNumber" | "sourceAdapter" |
    "status" | "scoreAvailability">;
  readonly teams: readonly RosterTeam[];
  readonly events: ActivateMatchRevisionInput["events"];
  readonly attemptSource: "canonical" | "reconstructed" | "missing";
}

export type IdentityDecision = {
  readonly tournamentId: TournamentId;
  readonly playerId: TournamentPlayerId;
  readonly commitOrder: number;
} & (
  | { readonly status: "verified"; readonly personId: string }
  | { readonly status: "confirmed_new" | "uncertain" }
);

interface PriorParticipant {
  readonly playerId: TournamentPlayerId;
  readonly priorPlayerId: TournamentPlayerId;
  readonly makes: number | null;
  readonly attempts: number | null;
}

interface Counts {
  makes: number;
  attempts: number;
  verifiedGames: number;
  missingGames: number;
  reconstructedGames: number;
}

function emptyCounts(): Counts {
  return { makes: 0, attempts: 0, verifiedGames: 0, missingGames: 0, reconstructedGames: 0 };
}

function validOrder(order: number): boolean {
  return Number.isSafeInteger(order) && order > 0;
}

function canonicalId(value: string): boolean {
  return isStableUuid(value) && value === value.toLowerCase();
}

function validRoster(teams: readonly RosterTeam[], requireMembership: boolean): boolean {
  const seen = new Set<string>();
  const unique = (id: string): boolean => {
    if (!canonicalId(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  return teams.length === 2 && teams.every(team =>
    unique(team.teamId) && team.players.length === 2 &&
    team.players.some(p => p.rosterSlot === 1) && team.players.some(p => p.rosterSlot === 2) &&
    team.players.every(p => unique(p.playerId) &&
      (p.rosterMembershipId == null ? !requireMembership : unique(p.rosterMembershipId)))
  );
}

// Pick the visible revision BEFORE testing for a played final. Otherwise a
// cancellation or an invalidated score would resurrect the old result.
function latest<T extends { readonly commitOrder: number }>(
  rows: readonly T[],
  before: number,
  key: (item: T) => string
): Map<string, T> {
  const selected = new Map<string, T>();
  for (const row of rows) {
    if (!validOrder(row.commitOrder)) throw new Error("Unknown history commit order.");
    if (row.commitOrder >= before) continue;
    const id = key(row);
    const prior = selected.get(id);
    if (!prior || prior.commitOrder < row.commitOrder) selected.set(id, row);
  }
  // A repeat of one observation is harmless. Conflicting visible versions
  // cannot be resolved by input array order.
  for (const row of rows) {
    if (row.commitOrder >= before) continue;
    const prior = selected.get(key(row));
    if (prior?.commitOrder === row.commitOrder && !isDeepStrictEqual(prior, row)) {
      throw new Error("Ambiguous history at the requested cutoff.");
    }
  }
  return selected;
}

function playerKey(tournamentId: TournamentId, playerId: TournamentPlayerId): string {
  return tournamentId + "/" + playerId;
}

function identitiesAtStart(request: GhostHistoryRequest) {
  const decisions = latest(request.identities, request.startOrder,
    d => playerKey(d.tournamentId, d.playerId));
  const seen = new Set<string>();
  for (const d of decisions.values()) {
    if (!canonicalId(d.tournamentId) || !canonicalId(d.playerId)) {
      throw new Error("Missing player identity.");
    }
    if (d.status !== "verified") continue;
    const key = d.tournamentId + "/" + d.personId;
    if (!canonicalId(d.personId) || seen.has(key)) {
      throw new Error("Ambiguous verified identity.");
    }
    seen.add(key);
  }

  return (tournamentId: TournamentId, playerId: TournamentPlayerId) => {
    const local = playerKey(tournamentId, playerId);
    const d = decisions.get(local);
    return {
      status: d?.status ?? "uncertain",
      // Only an explicit, verified link can span tournament boundaries.
      key: d?.status === "verified" ? d.personId : local
    };
  };
}

function playedFinals(request: GhostHistoryRequest, before: number) {
  const revisions = latest(request.history, before, row => row.tournamentId + "/" + row.matchId);
  return [...revisions.values()].filter(row =>
    !(row.tournamentId === request.tournamentId && row.matchId === request.matchId) &&
    row.revision.status === "final"
  ).sort((a, b) => a.commitOrder - b.commitOrder ||
    a.tournamentId.localeCompare(b.tournamentId) || a.matchId.localeCompare(b.matchId));
}

function evidence(row: CommittedMatchRevision) {
  if (!canonicalId(row.tournamentId) || !canonicalId(row.matchId) ||
      !canonicalId(row.revision.id) || !validRoster(row.teams, false)) {
    throw new Error("Incomplete historical match identity.");
  }
  const source = {
    tournamentId: row.tournamentId,
    matchId: row.matchId,
    stage: row.stage,
    revisionId: row.revision.id,
    revisionNumber: row.revision.revisionNumber,
    sourceAdapter: row.revision.sourceAdapter,
    commitOrder: row.commitOrder
  };
  if (row.events.some(e => ["cancellation", "forfeit", "postponement"].includes(e.type))) {
    throw new Error("A played final contains a conflicting resolution.");
  }
  if (row.attemptSource === "reconstructed") {
    return { ...source, quality: "reconstructed" as const, reduction: undefined };
  }
  if (row.revision.scoreAvailability !== "complete" || row.attemptSource !== "canonical" ||
      !row.events.some(e => e.type === "shot_attempt")) {
    return { ...source, quality: "missing" as const, reduction: undefined };
  }

  const reduction = reduceCanonicalRuskiEvents(row.events);
  for (const { teamId, playerId } of reduction.players) {
    if (!row.teams.some(t => t.teamId === teamId && t.players.some(p => p.playerId === playerId))) {
      throw new Error("Historical attempt does not match the frozen roster.");
    }
  }
  return { ...source, quality: "verified" as const, reduction };
}

function include(counts: Counts, quality: ReturnType<typeof evidence>["quality"],
  totals?: { readonly makes: number; readonly attempts: number }): void {
  if (quality === "missing") counts.missingGames++;
  else if (quality === "reconstructed") counts.reconstructedGames++;
  else {
    counts.verifiedGames++;
    counts.makes += totals?.makes ?? 0;
    counts.attempts += totals?.attempts ?? 0;
  }
}

function resolveTarget(target: Target) {
  if (target.kind === "replay") {
    if (!canonicalId(target.revision.id)) return null;
    return {
      teams: target.teams,
      provenance: { mode: "replay", revisionId: target.revision.id,
        sourceAdapter: target.revision.sourceAdapter }
    } as const;
  }
  const { acceptedVersion, commandId, projectionVersion, stateAfterCommand: state } = target.receipt;
  const { roster, result } = state;
  if (!canonicalId(commandId) || !canonicalId(state.sessionId) || !validOrder(acceptedVersion) ||
      !validOrder(projectionVersion) || state.version !== acceptedVersion ||
      roster?.frozenAtSequence !== acceptedVersion || state.status !== "in_progress" ||
      state.scoreAvailability !== "partial" || state.phase?.kind !== "guy2guy" ||
      state.phase.overtimeRound !== 0 || result.reduction.match.attempts !== 0 ||
      result.scores.length !== 2 || !roster.teams.every(team =>
        result.scores.some(s => s.teamId === team.teamId && s.score === 0))) return null;
  return {
    teams: roster.teams,
    provenance: { mode: "start", commandId, sessionId: state.sessionId,
      sessionVersion: acceptedVersion, projectionVersion }
  } as const;
}

/** Read only. No identity inference, probability fitting or scoring writes. */
export function buildGhostHistory(request: GhostHistoryRequest) {
  if (!validOrder(request.startOrder) || !validOrder(request.poolBefore) ||
      request.poolBefore > request.startOrder) {
    return { available: false, reason: "invalid_cutoff" } as const;
  }
  const current = request.target.kind === "start"
    ? request.target.receipt.stateAfterCommand.roster?.teams : request.target.teams;
  if (!canonicalId(request.tournamentId) || !canonicalId(request.matchId) ||
      !current || !validRoster(current, request.target.kind === "start")) {
    return { available: false, reason: "unresolved_roster" } as const;
  }
  const target = resolveTarget(request.target);
  if (!target) return { available: false, reason: "invalid_source" } as const;
  const identity = identitiesAtStart(request);
  const teams = target.teams.map(team => ({
    teamId: team.teamId,
    pairGames: 0,
    verifiedPairGames: 0,
    players: team.players.map(player => ({
      playerId: player.playerId,
      rosterSlot: player.rosterSlot,
      rosterMembershipId: player.rosterMembershipId ?? null,
      linkStatus: identity(request.tournamentId, player.playerId).status,
      priorGames: 0,
      ...emptyCounts()
    }))
  }));
  const players = new Map(teams.flatMap(team => team.players.map(player =>
    [identity(request.tournamentId, player.playerId).key, player] as const
  )));

  const pool = emptyCounts();
  const cache = new Map<CommittedMatchRevision, ReturnType<typeof evidence>>();
  function read(row: CommittedMatchRevision) {
    const result = cache.get(row) ?? evidence(row);
    cache.set(row, result);
    return result;
  }
  const poolSources = playedFinals(request, request.poolBefore).map(row => {
    const { reduction, ...source } = read(row);
    include(pool, source.quality, reduction?.match);
    return source;
  });

  const matches = [];
  for (const row of playedFinals(request, request.startOrder)) {
    const { reduction, ...source } = read(row);
    const sides = [];
    for (const side of row.teams) {
      const participants: PriorParticipant[] = [];
      for (const prior of side.players) {
        const current = players.get(identity(row.tournamentId, prior.playerId).key);
        if (!current) continue;
        const totals = reduction?.players.find(p => p.playerId === prior.playerId)?.totals;
        current.priorGames++;
        include(current, source.quality, totals);
        participants.push({
          playerId: current.playerId,
          priorPlayerId: prior.playerId,
          makes: reduction ? totals?.makes ?? 0 : null,
          attempts: reduction ? totals?.attempts ?? 0 : null
        });
      }
      if (!participants.length) continue;
      for (const team of teams) {
        if (team.players.every(p => participants.some(x => x.playerId === p.playerId))) {
          team.pairGames++;
          if (source.quality === "verified") team.verifiedPairGames++;
        }
      }
      sides.push({ teamId: side.teamId, participants });
    }
    if (sides.length) matches.push({ ...source, sides });
  }

  return {
    available: true,
    ...target.provenance,
    tournamentId: request.tournamentId,
    matchId: request.matchId,
    startOrder: request.startOrder,
    poolBefore: request.poolBefore,
    pool,
    poolSources,
    teams,
    matches
  } as const;
}
