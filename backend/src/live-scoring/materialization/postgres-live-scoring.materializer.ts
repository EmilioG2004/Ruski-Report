import { randomUUID } from "node:crypto";

import { PostgresDatabase } from "../../database";
import { TransactionContext } from "../../repositories/transaction";
import {
  MatchRevisionId,
  parseStableUuid,
  TournamentTeamId
} from "../../tournament-engine/domain";
import {
  ActivateMatchRevisionInput,
  MatchRevisionTeamInput
} from "../../tournament-engine/persistence/contracts";
import {
  EnginePersistenceConflictError,
  EnginePersistenceInvariantError
} from "../../tournament-engine/persistence/errors";
import {
  LiveScoringMaterializationInput,
  LiveScoringMaterializationPort,
  LiveScoringMaterializationResult
} from "../../tournament-engine/persistence/live-scoring-contracts";
import {
  engineExecutor,
  EnginePostgresExecutor
} from "../../tournament-engine/persistence/postgres-engine-executor";
import {
  readEffectiveLiveScoringEvents
} from "../../tournament-engine/persistence/postgres-live-scoring.store";
import {
  PostgresCanonicalStatisticRepository
} from "../../tournament-engine/persistence/postgres-canonical-statistic.repository";
import {
  PostgresMatchRevisionRepository
} from "../../tournament-engine/persistence/postgres-match-revision.repository";
import {
  PostgresTournamentProgressionRepository
} from "../../tournament-engine/persistence/postgres-tournament-progression.repository";
import {
  RefreshProgressionAfterRevisionInput
} from "../../tournament-engine/persistence/progression-contracts";
import { createUuidV5 } from "../../tournament-engine/scheduling/uuid-v5";
import {
  reduceCanonicalRuskiEvents
} from "../../tournament-engine/scoring/canonical-event.reducer";
import {
  RUSKI_CANONICAL_SCORING_RULES_VERSION
} from "../../tournament-engine/scoring/contracts";
import { LiveScoringState } from "../../tournament-engine/scoring/live";
import {
  canonicalSha256
} from "../../tournament-engine/workbook/canonical-json";
import { LiveScoringProjectionWriter } from "./contracts";

interface MatchMaterializationRow {
  row_version: string | number;
  status: string;
  score_availability: string;
  active_revision_id: string | null;
  active_revision_number: number | null;
  identity_only: boolean;
  stage: "pod_play" | "playoffs" | "legacy_unknown";
  lifecycle: string;
}

interface MatchRevisionWriter {
  activateRevisionInTransaction(
    input: ActivateMatchRevisionInput,
    transaction: TransactionContext
  ): Promise<{ readonly revisionId: MatchRevisionId }>;
}

interface StatisticWriter {
  refreshActiveRevisionsInTransaction(
    input: {
      readonly tournamentId: string;
      readonly rulesVersion: number;
      readonly calculatedAt: string;
      readonly revisions: readonly {
        readonly matchId: string;
        readonly revisionId: string;
      }[];
    },
    transaction: TransactionContext
  ): Promise<unknown>;
}

interface ProgressionWriter {
  refreshProgressionAfterRevisionInTransaction(
    input: RefreshProgressionAfterRevisionInput,
    transaction: TransactionContext
  ): Promise<unknown>;
}

export class PostgresLiveScoringMaterializer
implements LiveScoringMaterializationPort {
  constructor(
    private readonly database: PostgresDatabase,
    private readonly projections: LiveScoringProjectionWriter,
    private readonly revisions: MatchRevisionWriter =
      new PostgresMatchRevisionRepository(database),
    private readonly statistics: StatisticWriter =
      new PostgresCanonicalStatisticRepository(database),
    private readonly progression: ProgressionWriter =
      new PostgresTournamentProgressionRepository(database)
  ) {
    if (typeof projections?.publishInTransaction !== "function") {
      throw new TypeError("Live scoring requires a transactional projection writer.");
    }
  }

  async materializeInTransaction(
    input: LiveScoringMaterializationInput,
    transaction: TransactionContext
  ): Promise<LiveScoringMaterializationResult> {
    const executor = engineExecutor(this.database, transaction);
    const match = await readMatch(executor, input);
    assertTransitionMatchesCanonical(input, match);

    if (input.command.action.kind !== "finalize") {
      if (input.transition.state.status === "final") {
        invariant("Only Finalize may create a final live scoring checkpoint.");
      }
      await updateIncrementalMatch(executor, input, match);
      const projectionVersion = await this.projections.publishInTransaction(
        input,
        transaction
      );
      return { projectionVersion };
    }

    if (input.transition.state.status !== "final") {
      invariant("Finalize must produce a final live scoring checkpoint.");
    }
    return this.finalize(input, match, executor, transaction);
  }

  private async finalize(
    input: LiveScoringMaterializationInput,
    match: MatchMaterializationRow,
    executor: EnginePostgresExecutor,
    transaction: TransactionContext
  ): Promise<LiveScoringMaterializationResult> {
    if (match.active_revision_id !== null || match.active_revision_number !== null) {
      invariant("A live scorecard cannot overwrite an active canonical revision.");
    }
    const state = input.transition.state;
    const roster = state.roster;
    const winnerTeamId = state.result.winnerTeamId;
    if (roster === null || winnerTeamId === null) {
      invariant("A final live scorecard requires frozen participants and one winner.");
    }
    const events = await readEffectiveLiveScoringEvents(
      executor,
      input.sessionId,
      input.previousState.version
    );
    if (canonicalSha256(reduceCanonicalRuskiEvents(events)) !==
        canonicalSha256(state.result.reduction)) {
      invariant("The effective live event stream disagrees with its final score.");
    }
    const revisionId = parseStableUuid(
      createUuidV5(
        input.matchId,
        `live-scoring-revision-v1:${input.command.commandId}`
      ),
      "match_revision"
    );
    const confirmationDigest = canonicalSha256({
      contract: "live-scoring-final-v1",
      tournamentId: input.tournamentId,
      matchId: input.matchId,
      sessionId: input.sessionId,
      commandId: input.command.commandId,
      cutoffVersion: input.previousState.version,
      state,
      events
    });
    const activation = await this.revisions.activateRevisionInTransaction({
      tournamentId: parseStableUuid(input.tournamentId, "tournament"),
      matchId: parseStableUuid(input.matchId, "match"),
      expectedMatchRowVersion: safeRowVersion(match.row_version),
      revision: {
        id: revisionId,
        publicKey: `live-revision-${revisionId}`,
        revisionNumber: 1,
        status: "final",
        scoreAvailability: "complete",
        reason: "in_app_scoring",
        sourceAdapter: "in_app_live",
        sourceReference: input.sessionId,
        actorId: input.principal.scorekeeperId,
        confirmationDigest,
        createdAt: input.occurredAt,
        metadata: {
          liveScoringSessionId: input.sessionId,
          finalCommandId: input.command.commandId,
          eventCutoffVersion: input.previousState.version
        }
      },
      teams: finalTeams(state, winnerTeamId),
      events,
      writerFence: {
        mode: "in_app_live",
        holderId: input.principal.sessionId,
        fencingToken: safeFence(input.command.fencingToken),
        checkedAt: input.occurredAt
      },
      audit: {
        eventId: randomUUID(),
        commandType: "live_scoring_match_revision_activated",
        actor: { kind: "scorekeeper", id: input.principal.scorekeeperId },
        occurredAt: input.occurredAt,
        details: {
          liveScoringSessionId: input.sessionId,
          commandId: input.command.commandId,
          revisionId,
          confirmationDigest
        }
      }
    }, transaction);
    if (activation.revisionId !== revisionId) {
      invariant("Canonical revision activation returned another revision identity.");
    }
    await this.statistics.refreshActiveRevisionsInTransaction({
      tournamentId: input.tournamentId,
      rulesVersion: RUSKI_CANONICAL_SCORING_RULES_VERSION,
      calculatedAt: input.occurredAt,
      revisions: [{ matchId: input.matchId, revisionId }]
    }, transaction);
    await this.progression.refreshProgressionAfterRevisionInTransaction({
      tournamentId: parseStableUuid(input.tournamentId, "tournament"),
      matchId: parseStableUuid(input.matchId, "match"),
      revisionId,
      confirmationDigest,
      actor: { kind: "scorekeeper", id: input.principal.scorekeeperId },
      occurredAt: input.occurredAt
    }, transaction);
    const projectionVersion = await this.projections.publishInTransaction({
      ...input,
      canonicalRevisionId: revisionId
    }, transaction);
    return { projectionVersion, finalizedRevisionId: revisionId };
  }
}

async function readMatch(
  executor: EnginePostgresExecutor,
  input: LiveScoringMaterializationInput
): Promise<MatchMaterializationRow> {
  const result = await executor.query<MatchMaterializationRow>(`
    SELECT match.row_version, match.status, match.score_availability,
           match.active_revision_id::text,
           revision.revision_number AS active_revision_number,
           match.identity_only, match.stage, tournament.lifecycle
    FROM engine_matches match
    JOIN engine_tournaments tournament ON tournament.id = match.tournament_id
    LEFT JOIN engine_match_revisions revision ON revision.id = match.active_revision_id
    WHERE match.tournament_id = $1::uuid AND match.id = $2::uuid
    FOR UPDATE OF match
  `, [input.tournamentId, input.matchId]);
  const row = result.rows[0];
  if (row === undefined || row.identity_only || row.stage === "legacy_unknown") {
    invariant("The canonical match is unavailable for live materialization.");
  }
  return row;
}

function assertTransitionMatchesCanonical(
  input: LiveScoringMaterializationInput,
  match: MatchMaterializationRow
): void {
  if (match.status !== input.previousState.status ||
      match.score_availability !== input.previousState.scoreAvailability) {
    throw new EnginePersistenceConflictError(
      "The canonical match changed before live scoring materialization."
    );
  }
  if (input.previousState.sessionId !== input.sessionId ||
      input.transition.state.sessionId !== input.sessionId ||
      input.transition.state.version !== input.previousState.version + 1) {
    invariant("The live scoring transition is not contiguous with its session.");
  }
}

async function updateIncrementalMatch(
  executor: EnginePostgresExecutor,
  input: LiveScoringMaterializationInput,
  match: MatchMaterializationRow
): Promise<void> {
  const isStart = input.command.action.kind === "start";
  const updated = await executor.query(`
    UPDATE engine_matches
    SET status = $4, score_availability = $5,
        participants_frozen_at = CASE WHEN $6::boolean
          THEN COALESCE(participants_frozen_at, $7::timestamptz)
          ELSE participants_frozen_at END,
        started_at = CASE WHEN $6::boolean
          THEN COALESCE(started_at, $7::timestamptz)
          ELSE started_at END,
        row_version = row_version + 1, updated_at = $7::timestamptz
    WHERE tournament_id = $1::uuid AND id = $2::uuid
      AND row_version = $3::bigint
    RETURNING row_version
  `, [
    input.tournamentId,
    input.matchId,
    safeRowVersion(match.row_version),
    input.transition.state.status,
    input.transition.state.scoreAvailability,
    isStart,
    input.occurredAt
  ]);
  if (updated.rowCount !== 1) {
    throw new EnginePersistenceConflictError(
      "The canonical match changed during live scoring materialization."
    );
  }
  if (isStart && match.stage === "pod_play" && match.lifecycle === "setup_published") {
    const lifecycle = await executor.query(`
      UPDATE engine_tournaments
      SET lifecycle = 'pod_play', row_version = row_version + 1,
          updated_at = $2::timestamptz
      WHERE id = $1::uuid AND lifecycle = 'setup_published'
    `, [input.tournamentId, input.occurredAt]);
    if (lifecycle.rowCount !== 1) {
      throw new EnginePersistenceConflictError(
        "The tournament lifecycle changed while the live match started."
      );
    }
  }
}

function finalTeams(
  state: LiveScoringState,
  winnerTeamId: TournamentTeamId
): readonly MatchRevisionTeamInput[] {
  const roster = state.roster;
  if (roster === null) invariant("Final participants are unavailable.");
  const scores = new Map(state.result.scores.map((score) => [
    score.teamId,
    score.score
  ]));
  return roster.teams.map((team): MatchRevisionTeamInput => {
    const score = scores.get(team.teamId);
    if (score === undefined) invariant("A final participant score is missing.");
    return {
      sideNumber: team.side,
      teamId: team.teamId,
      displayName: team.displayName,
      score,
      result: team.teamId === winnerTeamId ? "win" : "loss",
      players: team.players.map((player) => ({
        playerId: player.playerId,
        rosterMembershipId: player.rosterMembershipId,
        rosterSlot: player.rosterSlot,
        displayName: player.displayName
      }))
    };
  });
}

function safeRowVersion(value: string | number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    invariant("The canonical match row version is invalid.");
  }
  return parsed;
}

function safeFence(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    invariant("The live scoring fence exceeds the canonical writer range.");
  }
  return parsed;
}

function invariant(message: string): never {
  throw new EnginePersistenceInvariantError(message);
}
