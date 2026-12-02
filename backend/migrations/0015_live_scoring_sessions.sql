CREATE TABLE engine_live_scoring_sessions (
  id uuid PRIMARY KEY,
  tournament_id uuid NOT NULL,
  match_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open',
  current_version bigint NOT NULL DEFAULT 0,
  state_schema_version integer NOT NULL,
  rules_version integer NOT NULL,
  current_state jsonb NOT NULL,
  current_state_digest text NOT NULL,
  current_undo_target_sequence bigint,
  latest_projection_version bigint NOT NULL,
  last_command_id uuid,
  created_by_scorekeeper_id uuid NOT NULL,
  created_by_auth_session_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finalized_at timestamptz,
  handed_off_at timestamptz,
  finalized_revision_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tournament_id, match_id)
    REFERENCES engine_matches(tournament_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_scorekeeper_id, created_by_auth_session_id)
    REFERENCES scorekeeper_sessions(scorekeeper_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tournament_id, latest_projection_version)
    REFERENCES engine_projection_versions(tournament_id, version)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tournament_id, match_id, finalized_revision_id)
    REFERENCES engine_match_revisions(tournament_id, match_id, id)
    ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT engine_live_scoring_sessions_status_valid
    CHECK (status IN ('open', 'finalized', 'handed_off')),
  CONSTRAINT engine_live_scoring_sessions_version_json_safe CHECK (
    current_version >= 0
    AND current_version <= 9007199254740991
  ),
  CONSTRAINT engine_live_scoring_sessions_schema_versions_positive
    CHECK (state_schema_version > 0 AND rules_version > 0),
  CONSTRAINT engine_live_scoring_sessions_state_object
    CHECK (jsonb_typeof(current_state) = 'object'),
  CONSTRAINT engine_live_scoring_sessions_state_bounded
    CHECK (octet_length(current_state::text) <= 65536),
  CONSTRAINT engine_live_scoring_sessions_state_digest_valid
    CHECK (current_state_digest ~ '^[a-f0-9]{64}$'),
  CONSTRAINT engine_live_scoring_sessions_projection_version_json_safe CHECK (
    latest_projection_version > 0
    AND latest_projection_version <= 9007199254740991
  ),
  CONSTRAINT engine_live_scoring_sessions_last_command_consistent CHECK (
    (current_version = 0 AND last_command_id IS NULL)
    OR (current_version > 0 AND last_command_id IS NOT NULL)
  ),
  CONSTRAINT engine_live_scoring_sessions_undo_target_valid CHECK (
    current_undo_target_sequence IS NULL
    OR (
      current_undo_target_sequence > 0
      AND current_undo_target_sequence <= current_version
    )
  ),
  CONSTRAINT engine_live_scoring_sessions_started_time_valid
    CHECK (started_at IS NULL OR started_at >= created_at),
  CONSTRAINT engine_live_scoring_sessions_terminal_state_consistent CHECK (
    (
      status = 'open'
      AND finalized_at IS NULL
      AND handed_off_at IS NULL
      AND finalized_revision_id IS NULL
    ) OR (
      status = 'finalized'
      AND current_version > 0
      AND started_at IS NOT NULL
      AND finalized_at IS NOT NULL
      AND finalized_at >= started_at
      AND handed_off_at IS NULL
      AND finalized_revision_id IS NOT NULL
    ) OR (
      status = 'handed_off'
      AND finalized_at IS NULL
      AND handed_off_at IS NOT NULL
      AND handed_off_at >= created_at
      AND finalized_revision_id IS NULL
    )
  ),
  CONSTRAINT engine_live_scoring_sessions_updated_time_valid
    CHECK (updated_at >= created_at),
  UNIQUE (tournament_id, match_id),
  UNIQUE (tournament_id, match_id, id)
);

CREATE INDEX engine_live_scoring_sessions_tournament_status_idx
  ON engine_live_scoring_sessions (tournament_id, status, updated_at DESC, id);

CREATE INDEX engine_live_scoring_sessions_creator_idx
  ON engine_live_scoring_sessions (
    created_by_scorekeeper_id, created_at DESC, id
  );

CREATE TABLE engine_live_scoring_commands (
  session_id uuid NOT NULL
    REFERENCES engine_live_scoring_sessions(id) ON DELETE RESTRICT,
  sequence bigint NOT NULL,
  command_id uuid NOT NULL,
  actor_scorekeeper_id uuid NOT NULL,
  actor_auth_session_id uuid NOT NULL,
  expected_version bigint NOT NULL,
  fencing_token bigint NOT NULL,
  payload_digest text NOT NULL,
  action_kind text NOT NULL,
  action jsonb NOT NULL,
  occurred_at timestamptz NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  occurrence_id uuid,
  canonical_event jsonb,
  undo_frame jsonb,
  void_target_sequence bigint,
  void_target_occurrence_id uuid,
  void_instruction jsonb,
  projection_version bigint NOT NULL,
  state_after jsonb NOT NULL,
  state_after_digest text NOT NULL,
  receipt jsonb NOT NULL,
  PRIMARY KEY (session_id, sequence),
  FOREIGN KEY (actor_scorekeeper_id, actor_auth_session_id)
    REFERENCES scorekeeper_sessions(scorekeeper_id, id) ON DELETE RESTRICT,
  CONSTRAINT engine_live_scoring_commands_sequence_json_safe CHECK (
    sequence > 0
    AND sequence <= 9007199254740991
    AND expected_version >= 0
    AND expected_version <= 9007199254740990
    AND sequence = expected_version + 1
  ),
  CONSTRAINT engine_live_scoring_commands_fence_positive
    CHECK (fencing_token > 0),
  CONSTRAINT engine_live_scoring_commands_payload_digest_valid
    CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
  CONSTRAINT engine_live_scoring_commands_action_kind_valid CHECK (
    action_kind IN (
      'start',
      'begin_normal',
      'shot',
      'vom',
      'enter_redemption',
      'begin_overtime',
      'undo',
      'finalize'
    )
  ),
  CONSTRAINT engine_live_scoring_commands_action_object
    CHECK (jsonb_typeof(action) = 'object'),
  CONSTRAINT engine_live_scoring_commands_action_bounded
    CHECK (octet_length(action::text) <= 16384),
  CONSTRAINT engine_live_scoring_commands_acceptance_time_valid
    CHECK (accepted_at >= occurred_at),
  CONSTRAINT engine_live_scoring_commands_occurrence_consistent CHECK (
    (occurrence_id IS NULL AND canonical_event IS NULL)
    OR (occurrence_id IS NOT NULL AND canonical_event IS NOT NULL)
  ),
  CONSTRAINT engine_live_scoring_commands_canonical_event_object
    CHECK (canonical_event IS NULL OR jsonb_typeof(canonical_event) = 'object'),
  CONSTRAINT engine_live_scoring_commands_canonical_event_bounded
    CHECK (
      canonical_event IS NULL
      OR octet_length(canonical_event::text) <= 16384
    ),
  CONSTRAINT engine_live_scoring_commands_undo_frame_valid CHECK (
    undo_frame IS NULL
    OR (
      action_kind IN (
        'begin_normal', 'shot', 'vom', 'enter_redemption', 'begin_overtime'
      )
      AND jsonb_typeof(undo_frame) = 'object'
      AND octet_length(undo_frame::text) <= 65536
    )
  ),
  CONSTRAINT engine_live_scoring_commands_void_consistent CHECK (
    (
      action_kind <> 'undo'
      AND void_target_sequence IS NULL
      AND void_target_occurrence_id IS NULL
      AND void_instruction IS NULL
    ) OR (
      action_kind = 'undo'
      AND void_target_sequence IS NOT NULL
      AND void_target_sequence > 0
      AND void_target_sequence < sequence
      AND void_target_occurrence_id IS NOT NULL
      AND void_instruction IS NOT NULL
      AND jsonb_typeof(void_instruction) = 'object'
      AND octet_length(void_instruction::text) <= 16384
    )
  ),
  CONSTRAINT engine_live_scoring_commands_projection_version_json_safe CHECK (
    projection_version > 0
    AND projection_version <= 9007199254740991
  ),
  CONSTRAINT engine_live_scoring_commands_state_object
    CHECK (jsonb_typeof(state_after) = 'object'),
  CONSTRAINT engine_live_scoring_commands_state_bounded
    CHECK (octet_length(state_after::text) <= 65536),
  CONSTRAINT engine_live_scoring_commands_state_digest_valid
    CHECK (state_after_digest ~ '^[a-f0-9]{64}$'),
  CONSTRAINT engine_live_scoring_commands_receipt_object
    CHECK (jsonb_typeof(receipt) = 'object'),
  CONSTRAINT engine_live_scoring_commands_receipt_bounded
    CHECK (octet_length(receipt::text) <= 131072),
  UNIQUE (session_id, command_id),
  UNIQUE (session_id, projection_version),
  UNIQUE (session_id, sequence, command_id),
  UNIQUE (session_id, occurrence_id),
  UNIQUE (session_id, sequence, occurrence_id),
  FOREIGN KEY (
    session_id, void_target_sequence, void_target_occurrence_id
  ) REFERENCES engine_live_scoring_commands(
    session_id, sequence, occurrence_id
  ) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED
);

CREATE UNIQUE INDEX engine_live_scoring_commands_occurrence_id_idx
  ON engine_live_scoring_commands (occurrence_id)
  WHERE occurrence_id IS NOT NULL;

CREATE UNIQUE INDEX engine_live_scoring_commands_one_void_per_target_idx
  ON engine_live_scoring_commands (session_id, void_target_sequence)
  WHERE void_target_sequence IS NOT NULL;

CREATE INDEX engine_live_scoring_commands_history_idx
  ON engine_live_scoring_commands (session_id, sequence DESC);

CREATE INDEX engine_live_scoring_commands_actor_idx
  ON engine_live_scoring_commands (
    actor_scorekeeper_id, accepted_at DESC, session_id, sequence
  );

CREATE INDEX engine_live_scoring_commands_projection_idx
  ON engine_live_scoring_commands (session_id, projection_version, sequence);

ALTER TABLE engine_live_scoring_sessions
  ADD CONSTRAINT engine_live_scoring_sessions_last_command_fk
  FOREIGN KEY (id, current_version, last_command_id)
  REFERENCES engine_live_scoring_commands(session_id, sequence, command_id)
  ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT engine_live_scoring_sessions_undo_target_fk
  FOREIGN KEY (id, current_undo_target_sequence)
  REFERENCES engine_live_scoring_commands(session_id, sequence)
  ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION engine_validate_live_scoring_command_projection()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM engine_live_scoring_sessions session
    JOIN engine_projection_versions projection
      ON projection.tournament_id = session.tournament_id
     AND projection.version = NEW.projection_version
    WHERE session.id = NEW.session_id
      AND projection.status IN ('active', 'superseded')
  ) THEN
    RAISE EXCEPTION
      'Live scoring command projection must belong to its session tournament.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER engine_live_scoring_command_projection_guard
  AFTER INSERT ON engine_live_scoring_commands
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION engine_validate_live_scoring_command_projection();

CREATE TRIGGER engine_live_scoring_commands_immutable
  BEFORE UPDATE OR DELETE ON engine_live_scoring_commands
  FOR EACH ROW EXECUTE FUNCTION engine_reject_immutable_artifact_mutation();
