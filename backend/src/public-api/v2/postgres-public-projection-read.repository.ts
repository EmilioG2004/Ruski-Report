import { PostgresDatabase } from "../../database";
import {
  CanonicalMatchDetailEnvelope,
  CanonicalMatchListEnvelope,
  CanonicalPublicMatch,
  CanonicalPublicMatchSummary,
  CanonicalPublicProjectionRef,
  CanonicalPublicTournament,
  CanonicalPublicTournamentSummary,
  CanonicalTournamentDetailEnvelope,
  CanonicalTournamentDiscoveryItem,
  PUBLIC_PROJECTION_CONTRACT_VERSION
} from "../../tournament-engine/public-projection";
import {
  hydrateLiveMatch,
  LiveMatchStatisticSource,
  overlayLiveTournament
} from "../../tournament-engine/public-projection/live-match-projection";
import {
  PublicProjectionReadRepository,
  VisiblePublicMatchReference
} from "./public-projection-read.repository";
import { publicProjectionReadFailure } from "./public-v2.errors";

interface DiscoveryRow {
  tournament_public_key: string;
  projection_version: string | number;
  activated_at: Date | string;
  tournament_summary: unknown;
}

interface TournamentRow {
  tournament_public_key: string;
  projection_version: string | number;
  activated_at: Date | string;
  tournament_detail: unknown;
  live_summary?: CanonicalPublicTournamentSummary | null;
  live_matches?: readonly CanonicalPublicMatch[] | null;
  baseline_matches?: readonly LiveMatchStatisticSource[] | null;
}

interface MatchListRow {
  tournament_public_key: string;
  projection_version: string | number;
  activated_at: Date | string;
  match_summaries: unknown;
}

interface MatchRow {
  tournament_public_key: string;
  projection_version: string | number;
  activated_at: Date | string;
  detail_payload: unknown;
  session_id?: string | null;
  session_version?: string | number | null;
}

interface ExistsRow {
  present: boolean;
}

interface VisibleMatchReferenceRow {
  match_public_key: string;
  tournament_public_key: string;
  projection_version: string | number;
}

export class PostgresPublicProjectionReadRepository
implements PublicProjectionReadRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async listActiveTournaments(): Promise<
    readonly CanonicalTournamentDiscoveryItem[]
  > {
    return this.listTournamentsByLifecycle([
      "setup_published",
      "pod_play",
      "seeding_review",
      "playoffs"
    ]);
  }

  async listHistoricalTournaments(): Promise<
    readonly CanonicalTournamentDiscoveryItem[]
  > {
    return this.listTournamentsByLifecycle(["completed", "archived"]);
  }

  private async listTournamentsByLifecycle(
    lifecycles: readonly string[]
  ): Promise<readonly CanonicalTournamentDiscoveryItem[]> {
    try {
      const result = await this.database.query<DiscoveryRow>(`
        SELECT payload.tournament_public_key,
               active.projection_version,
               active.activated_at,
               COALESCE(live.tournament_summary, payload.tournament_summary) AS tournament_summary
        FROM engine_active_projection_versions active
        JOIN engine_projection_versions projection
          ON projection.tournament_id = active.tournament_id
         AND projection.version = active.projection_version
         AND projection.status = 'active'
        LEFT JOIN engine_live_public_projection_checkpoints live
          ON live.tournament_id = active.tournament_id
         AND live.projection_version = active.projection_version
        JOIN engine_public_tournament_projection_payloads payload
          ON payload.tournament_id = active.tournament_id
         AND payload.projection_version = COALESCE(live.baseline_projection_version, active.projection_version)
        WHERE COALESCE(live.visibility, payload.visibility) = 'public'
          AND COALESCE(live.tournament_summary->>'lifecycle', payload.lifecycle) = ANY($1::text[])
        ORDER BY payload.year DESC,
                 active.activated_at DESC,
                 payload.tournament_public_key
      `, [lifecycles]);

      return result.rows.map((row) => ({
        projection: projectionRef(row),
        tournament: row.tournament_summary as CanonicalPublicTournamentSummary
      }));
    } catch (error) {
      throw publicProjectionReadFailure(error);
    }
  }

  async hasPublicTournament(tournamentId: string): Promise<boolean> {
    try {
      const result = await this.database.query<ExistsRow>(
        `
          SELECT EXISTS (
            SELECT 1
            FROM engine_public_tournament_projection_payloads payload
            JOIN engine_projection_versions projection
              ON projection.tournament_id = payload.tournament_id
             AND projection.version = payload.projection_version
            WHERE payload.tournament_public_key = $1
              AND payload.visibility = 'public'
              AND projection.status IN ('active', 'superseded')
              AND projection.activated_at IS NOT NULL
          ) AS present
        `,
        [tournamentId]
      );
      return result.rows[0]?.present === true;
    } catch (error) {
      throw publicProjectionReadFailure(error);
    }
  }

  async findTournament(
    tournamentId: string,
    projectionVersion?: number
  ): Promise<CanonicalTournamentDetailEnvelope | null> {
    try {
      const result = await this.database.query<TournamentRow>(
        `${tournamentSelection(projectionVersion)}
         SELECT payload.tournament_public_key,
                selected.projection_version,
                selected.activated_at,
                payload.tournament_detail,
                live.tournament_summary AS live_summary,
                updates.live_matches, updates.baseline_matches
         FROM selected_projection selected
         ${liveProjectionJoin()}
         JOIN engine_public_tournament_projection_payloads payload
           ON payload.tournament_id = selected.tournament_id
          AND payload.projection_version = COALESCE(live.baseline_projection_version, selected.projection_version)
         LEFT JOIN LATERAL (
           SELECT jsonb_agg(latest.match_detail_stub ORDER BY latest.match_id) AS live_matches,
                  jsonb_agg(jsonb_build_object(
                    'id', original.match_public_key,
                    'podId', original.detail_payload->'podId',
                    'stage', original.detail_payload->'stage',
                    'statistics', original.detail_payload->'statistics'
                  ) ORDER BY latest.match_id) AS baseline_matches
           FROM (
             SELECT DISTINCT ON (checkpoint.match_id) checkpoint.match_id, checkpoint.match_detail_stub
             FROM engine_live_public_projection_checkpoints checkpoint
             WHERE checkpoint.tournament_id = selected.tournament_id
               AND checkpoint.baseline_projection_version = live.baseline_projection_version
               AND checkpoint.projection_version <= selected.projection_version
             ORDER BY checkpoint.match_id, checkpoint.projection_version DESC
           ) latest
           JOIN engine_public_match_projection_payloads original
             ON original.tournament_id = selected.tournament_id
            AND original.projection_version = live.baseline_projection_version
            AND original.match_id = latest.match_id
         ) updates ON live.projection_version IS NOT NULL
         WHERE payload.tournament_public_key = $1
           AND COALESCE(live.visibility, payload.visibility) = 'public'`,
        selectionValues(tournamentId, projectionVersion)
      );
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }

      return {
        contractVersion: PUBLIC_PROJECTION_CONTRACT_VERSION,
        projection: projectionRef(row),
        tournament: overlayLiveTournament(
          row.tournament_detail as CanonicalPublicTournament,
          row.live_summary,
          row.live_matches,
          row.baseline_matches
        )
      };
    } catch (error) {
      throw publicProjectionReadFailure(error);
    }
  }

  async findTournamentMatches(
    tournamentId: string,
    projectionVersion?: number
  ): Promise<CanonicalMatchListEnvelope | null> {
    try {
      const result = await this.database.query<MatchListRow>(
        `${tournamentSelection(projectionVersion)}
         SELECT payload.tournament_public_key,
                selected.projection_version,
                selected.activated_at,
                COALESCE((
                  SELECT jsonb_agg(
                    COALESCE(delta.match_summary, match.summary_payload)
                    ORDER BY
                      CASE match.summary_payload->>'stage'
                        WHEN 'pod_play' THEN 0
                        ELSE 1
                      END,
                      (match.summary_payload->>'sequence')::integer,
                      (match.summary_payload->>'instance')::integer,
                      match.match_public_key
                  )
                  FROM engine_public_match_projection_payloads match
                  ${liveCheckpointForMatch("match")}
                  WHERE match.tournament_id = payload.tournament_id
                    AND match.projection_version = payload.projection_version
                ), '[]'::jsonb) AS match_summaries
         FROM selected_projection selected
         ${liveProjectionJoin()}
         JOIN engine_public_tournament_projection_payloads payload
           ON payload.tournament_id = selected.tournament_id
          AND payload.projection_version = COALESCE(live.baseline_projection_version, selected.projection_version)
         WHERE payload.tournament_public_key = $1
           AND COALESCE(live.visibility, payload.visibility) = 'public'`,
        selectionValues(tournamentId, projectionVersion)
      );
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }

      return {
        contractVersion: PUBLIC_PROJECTION_CONTRACT_VERSION,
        projection: projectionRef(row),
        matches: row.match_summaries as readonly CanonicalPublicMatchSummary[]
      };
    } catch (error) {
      throw publicProjectionReadFailure(error);
    }
  }

  async findMatch(
    matchId: string,
    projectionVersion?: number
  ): Promise<CanonicalMatchDetailEnvelope | null> {
    try {
      const result = await this.database.query<MatchRow>(
        `${matchSelection(projectionVersion)}
         SELECT tournament.tournament_public_key,
                selected.projection_version,
                selected.activated_at,
                COALESCE(delta.match_detail_stub, match.detail_payload) AS detail_payload,
                delta.session_id, delta.session_version
         FROM selected_projection selected
         ${liveProjectionJoin()}
         JOIN engine_public_tournament_projection_payloads tournament
           ON tournament.tournament_id = selected.tournament_id
          AND tournament.projection_version = COALESCE(live.baseline_projection_version, selected.projection_version)
         JOIN engine_public_match_projection_payloads match
           ON match.tournament_id = tournament.tournament_id
          AND match.projection_version = tournament.projection_version
         ${liveCheckpointForMatch("match")}
         WHERE match.match_public_key = $1
           AND COALESCE(live.visibility, tournament.visibility) = 'public'`,
        selectionValues(matchId, projectionVersion)
      );
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }

      const match = row.detail_payload as CanonicalPublicMatch;
      return {
        contractVersion: PUBLIC_PROJECTION_CONTRACT_VERSION,
        projection: projectionRef(row),
        match: row.session_id == null || row.session_version == null ? match :
          await hydrateLiveMatch(this.database, match, row.session_id, Number(row.session_version))
      };
    } catch (error) {
      throw publicProjectionReadFailure(error);
    }
  }

  async findVisibleMatchReference(
    matchId: string
  ): Promise<VisiblePublicMatchReference | null> {
    try {
      const result = await this.database.query<VisibleMatchReferenceRow>(
        `
          ${matchSelection(undefined)}
          SELECT match.match_public_key,
                 tournament.tournament_public_key,
                 selected.projection_version
          FROM selected_projection selected
          ${liveProjectionJoin()}
          JOIN engine_public_tournament_projection_payloads tournament
            ON tournament.tournament_id = selected.tournament_id
           AND tournament.projection_version = COALESCE(live.baseline_projection_version, selected.projection_version)
          JOIN engine_public_match_projection_payloads match
            ON match.tournament_id = tournament.tournament_id
           AND match.projection_version = tournament.projection_version
          WHERE match.match_public_key = $1
            AND COALESCE(live.visibility, tournament.visibility) = 'public'
        `,
        [matchId]
      );
      const row = result.rows[0];
      return row === undefined
        ? null
        : {
            matchId: row.match_public_key,
            tournamentId: row.tournament_public_key,
            projectionVersion: Number(row.projection_version)
          };
    } catch (error) {
      throw publicProjectionReadFailure(error);
    }
  }
}

function liveProjectionJoin(): string {
  return `LEFT JOIN engine_live_public_projection_checkpoints live
          ON live.tournament_id = selected.tournament_id
         AND live.projection_version = selected.projection_version`;
}

function liveCheckpointForMatch(alias: "match"): string {
  return `LEFT JOIN LATERAL (
    SELECT match_summary, match_detail_stub, session_id, session_version
    FROM engine_live_public_projection_checkpoints checkpoint
    WHERE checkpoint.tournament_id = selected.tournament_id
      AND checkpoint.baseline_projection_version = live.baseline_projection_version
      AND checkpoint.match_id = ${alias}.match_id
      AND checkpoint.projection_version <= selected.projection_version
    ORDER BY checkpoint.projection_version DESC
    LIMIT 1
  ) delta ON live.projection_version IS NOT NULL`;
}

function tournamentSelection(projectionVersion: number | undefined): string {
  if (projectionVersion === undefined) {
    return `
      WITH selected_projection AS (
        SELECT active.tournament_id,
               active.projection_version,
               active.activated_at
        FROM engine_active_projection_versions active
        JOIN engine_projection_versions projection
          ON projection.tournament_id = active.tournament_id
         AND projection.version = active.projection_version
         AND projection.status = 'active'
      )`;
  }

  return `
    WITH selected_projection AS (
      SELECT projection.tournament_id,
             projection.version AS projection_version,
             projection.activated_at
      FROM engine_projection_versions projection
      WHERE projection.version = $2
        AND projection.status IN ('active', 'superseded')
        AND projection.activated_at IS NOT NULL
    )`;
}

function matchSelection(projectionVersion: number | undefined): string {
  return tournamentSelection(projectionVersion);
}

function selectionValues(
  publicId: string,
  projectionVersion: number | undefined
): readonly unknown[] {
  return projectionVersion === undefined
    ? [publicId]
    : [publicId, projectionVersion];
}

function projectionRef(row: {
  tournament_public_key: string;
  projection_version: string | number;
  activated_at: Date | string;
}): CanonicalPublicProjectionRef {
  return {
    tournamentId: row.tournament_public_key,
    version: Number(row.projection_version),
    activatedAt: isoTimestamp(row.activated_at),
    source: "canonical"
  };
}

function isoTimestamp(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString();
}
