CREATE TABLE engine_live_public_projection_checkpoints (
  tournament_id uuid NOT NULL,
  projection_version bigint NOT NULL,
  baseline_projection_version bigint NOT NULL,
  match_id uuid NOT NULL,
  session_id uuid NOT NULL,
  session_version bigint NOT NULL,
  visibility text NOT NULL,
  tournament_summary jsonb NOT NULL,
  match_summary jsonb NOT NULL,
  match_detail_stub jsonb NOT NULL,
  payload_digest text,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (tournament_id, projection_version),
  FOREIGN KEY (tournament_id, projection_version)
    REFERENCES engine_projection_versions(tournament_id, version)
    ON DELETE RESTRICT,
  FOREIGN KEY (tournament_id, baseline_projection_version)
    REFERENCES engine_public_tournament_projection_payloads(
      tournament_id, projection_version
    ) ON DELETE RESTRICT,
  FOREIGN KEY (tournament_id, match_id)
    REFERENCES engine_matches(tournament_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tournament_id, match_id, session_id)
    REFERENCES engine_live_scoring_sessions(tournament_id, match_id, id)
    ON DELETE RESTRICT,
  FOREIGN KEY (session_id, session_version)
    REFERENCES engine_live_scoring_commands(session_id, sequence)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT engine_live_public_checkpoint_version_valid CHECK (
    projection_version > 0
    AND projection_version <= 9007199254740991
    AND baseline_projection_version > 0
    AND baseline_projection_version < projection_version
    AND session_version > 0
    AND session_version <= 9007199254740991
  ),
  CONSTRAINT engine_live_public_checkpoint_visibility_valid
    CHECK (visibility IN ('private', 'public')),
  CONSTRAINT engine_live_public_checkpoint_tournament_summary_valid CHECK (
    jsonb_typeof(tournament_summary) = 'object'
    AND tournament_summary ?& ARRAY[
      'id', 'gameType', 'year', 'name', 'lifecycle'
    ]::text[]
    AND tournament_summary - ARRAY[
      'id', 'gameType', 'year', 'name', 'lifecycle'
    ]::text[] = '{}'::jsonb
    AND jsonb_typeof(tournament_summary -> 'id') = 'string'
    AND jsonb_typeof(tournament_summary -> 'gameType') = 'string'
    AND jsonb_typeof(tournament_summary -> 'year') = 'number'
    AND jsonb_typeof(tournament_summary -> 'name') = 'string'
    AND jsonb_typeof(tournament_summary -> 'lifecycle') = 'string'
    AND tournament_summary ->> 'lifecycle' IN (
      'setup_published', 'pod_play', 'seeding_review', 'playoffs',
      'completed', 'archived'
    )
    AND octet_length(tournament_summary::text) <= 16384
  ),
  CONSTRAINT engine_live_public_checkpoint_match_summary_valid CHECK (
    jsonb_typeof(match_summary) = 'object'
    AND jsonb_typeof(match_summary -> 'id') = 'string'
    AND octet_length(match_summary::text) <= 32768
  ),
  CONSTRAINT engine_live_public_checkpoint_match_detail_stub_valid CHECK (
    jsonb_typeof(match_detail_stub) = 'object'
    AND jsonb_typeof(match_detail_stub -> 'id') = 'string'
    AND octet_length(match_detail_stub::text) <= 65536
  ),
  CONSTRAINT engine_live_public_checkpoint_match_identity_consistent CHECK (
    match_summary ->> 'id' = match_detail_stub ->> 'id'
  ),
  CONSTRAINT engine_live_public_checkpoint_digest_valid CHECK (
    payload_digest IS NULL OR payload_digest ~ '^[a-f0-9]{64}$'
  ),
  UNIQUE (session_id, session_version)
);

CREATE INDEX engine_live_public_checkpoint_predecessor_idx
  ON engine_live_public_projection_checkpoints (
    tournament_id,
    baseline_projection_version,
    match_id,
    projection_version DESC
  );

CREATE INDEX engine_live_public_checkpoint_discovery_idx
  ON engine_live_public_projection_checkpoints (
    visibility,
    tournament_id,
    projection_version DESC
  );

CREATE TRIGGER engine_live_public_checkpoints_building_guard
  BEFORE INSERT ON engine_live_public_projection_checkpoints
  FOR EACH ROW EXECUTE FUNCTION engine_require_building_public_projection();

CREATE TRIGGER engine_live_public_checkpoints_immutable
  BEFORE UPDATE OR DELETE ON engine_live_public_projection_checkpoints
  FOR EACH ROW EXECUTE FUNCTION engine_reject_public_projection_payload_mutation();

ALTER TABLE engine_bracket_match_resolutions
  ADD COLUMN resolved_by_scorekeeper_id uuid
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT;

ALTER TABLE engine_bracket_match_resolutions
  DROP CONSTRAINT engine_bracket_resolutions_provenance_consistent,
  ADD CONSTRAINT engine_bracket_resolutions_provenance_consistent CHECK (
    (
      provenance_kind = 'canonical'
      AND legacy_backfill_run_id IS NULL
      AND num_nonnulls(
        resolved_by_admin_id,
        resolved_by_scorekeeper_id
      ) = 1
    ) OR (
      provenance_kind = 'legacy_backfill'
      AND legacy_backfill_run_id IS NOT NULL
      AND resolved_by_admin_id IS NULL
      AND resolved_by_scorekeeper_id IS NULL
    )
  ),
  ADD CONSTRAINT engine_bracket_resolution_scorekeeper_eligible CHECK (
    resolved_by_scorekeeper_id IS NULL
    OR (
      provenance_kind = 'canonical'
      AND resolution_type = 'match_result'
      AND match_status = 'final'
      AND match_id IS NOT NULL
      AND revision_id IS NOT NULL
    )
  );

CREATE INDEX engine_bracket_resolutions_scorekeeper_idx
  ON engine_bracket_match_resolutions (
    resolved_by_scorekeeper_id,
    resolved_at DESC,
    id
  ) WHERE resolved_by_scorekeeper_id IS NOT NULL;

ALTER TABLE engine_bracket_advancements
  ADD COLUMN advanced_by_scorekeeper_id uuid
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT;

ALTER TABLE engine_bracket_advancements
  DROP CONSTRAINT engine_bracket_advancements_provenance_consistent,
  ADD CONSTRAINT engine_bracket_advancements_provenance_consistent CHECK (
    (
      provenance_kind = 'canonical'
      AND legacy_backfill_run_id IS NULL
      AND num_nonnulls(
        advanced_by_admin_id,
        advanced_by_scorekeeper_id
      ) = 1
    ) OR (
      provenance_kind = 'legacy_backfill'
      AND legacy_backfill_run_id IS NOT NULL
      AND advanced_by_admin_id IS NULL
      AND advanced_by_scorekeeper_id IS NULL
    )
  );

CREATE INDEX engine_bracket_advancements_scorekeeper_idx
  ON engine_bracket_advancements (
    advanced_by_scorekeeper_id,
    advanced_at DESC,
    id
  ) WHERE advanced_by_scorekeeper_id IS NOT NULL;

CREATE OR REPLACE FUNCTION engine_validate_active_public_projection()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  selected_projection_version bigint;
BEGIN
  selected_projection_version := COALESCE(
    (to_jsonb(NEW) ->> 'projection_version')::bigint,
    (to_jsonb(NEW) ->> 'version')::bigint
  );
  -- Deferred row events can include a baseline that was superseded later in this transaction.
  IF NOT EXISTS (
    SELECT 1
    FROM engine_active_projection_versions active
    WHERE active.tournament_id = NEW.tournament_id
      AND active.projection_version = selected_projection_version
  ) THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM engine_projection_versions projection
    LEFT JOIN engine_public_tournament_projection_payloads payload
      ON payload.tournament_id = projection.tournament_id
     AND payload.projection_version = projection.version
    LEFT JOIN engine_live_public_projection_checkpoints checkpoint
      ON checkpoint.tournament_id = projection.tournament_id
     AND checkpoint.projection_version = projection.version
    WHERE projection.tournament_id = NEW.tournament_id
      AND projection.version = selected_projection_version
      AND projection.status = 'active'
      AND (
        projection.payload_schema_version < 2
        OR (
          projection.payload_schema_version = 2
          AND payload.tournament_id IS NOT NULL
          AND projection.source_tournament_row_version =
            payload.source_tournament_row_version
          AND projection.source_pointers = payload.source_pointers
          AND projection.activated_at = (
            SELECT active.activated_at
            FROM engine_active_projection_versions active
            WHERE active.tournament_id = projection.tournament_id
              AND active.projection_version = projection.version
          )
          AND payload.match_count = (
            SELECT count(*)
            FROM engine_public_match_projection_payloads match_payload
            WHERE match_payload.tournament_id = payload.tournament_id
              AND match_payload.projection_version = payload.projection_version
          )
          AND EXISTS (
            SELECT 1
            FROM engine_public_projection_activations activation
            WHERE activation.tournament_id = projection.tournament_id
              AND activation.projection_version = projection.version
              AND activation.activated_at = projection.activated_at
          )
        )
        OR (
          projection.payload_schema_version = 3
          AND checkpoint.tournament_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM engine_live_scoring_commands command
            WHERE command.session_id = checkpoint.session_id
              AND command.sequence = checkpoint.session_version
              AND command.projection_version = checkpoint.projection_version
          )
          AND projection.activated_at = (
            SELECT active.activated_at
            FROM engine_active_projection_versions active
            WHERE active.tournament_id = projection.tournament_id
              AND active.projection_version = projection.version
          )
          AND EXISTS (
            SELECT 1
            FROM engine_projection_versions baseline_projection
            JOIN engine_public_tournament_projection_payloads baseline
              ON baseline.tournament_id = baseline_projection.tournament_id
             AND baseline.projection_version = baseline_projection.version
            JOIN engine_public_match_projection_payloads baseline_match
              ON baseline_match.tournament_id = baseline.tournament_id
             AND baseline_match.projection_version = baseline.projection_version
             AND baseline_match.match_id = checkpoint.match_id
            WHERE baseline_projection.tournament_id = projection.tournament_id
              AND baseline_projection.version =
                checkpoint.baseline_projection_version
              AND baseline_projection.payload_schema_version = 2
              AND baseline_projection.status IN ('active', 'superseded')
              AND checkpoint.tournament_summary ->> 'id' =
                baseline.tournament_public_key
              AND checkpoint.visibility = baseline.visibility
              AND checkpoint.match_summary ->> 'id' =
                baseline_match.match_public_key
              AND checkpoint.match_detail_stub ->> 'id' =
                baseline_match.match_public_key
          )
          AND EXISTS (
            SELECT 1
            FROM engine_public_projection_activations activation
            WHERE activation.tournament_id = projection.tournament_id
              AND activation.projection_version = projection.version
              AND activation.activated_at = projection.activated_at
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'Active public projection must be active and materialized.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
