CREATE TABLE scorekeeper_accounts (
  id uuid PRIMARY KEY,
  login_name text NOT NULL,
  normalized_login_name text NOT NULL UNIQUE,
  display_name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  credential_version integer NOT NULL DEFAULT 1,
  created_by_admin_id uuid NOT NULL
    REFERENCES admin_accounts(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_authenticated_at timestamptz,
  CONSTRAINT scorekeeper_accounts_login_name_valid
    CHECK (login_name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$'),
  CONSTRAINT scorekeeper_accounts_normalized_login_name_valid
    CHECK (normalized_login_name ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  CONSTRAINT scorekeeper_accounts_display_name_nonempty
    CHECK (length(btrim(display_name)) > 0 AND char_length(display_name) <= 80),
  CONSTRAINT scorekeeper_accounts_status_valid
    CHECK (status IN ('active', 'disabled')),
  CONSTRAINT scorekeeper_accounts_credential_version_positive
    CHECK (credential_version > 0),
  CONSTRAINT scorekeeper_accounts_authentication_time_valid
    CHECK (last_authenticated_at IS NULL OR last_authenticated_at >= created_at)
);

CREATE TABLE scorekeeper_account_credentials (
  scorekeeper_id uuid PRIMARY KEY
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT,
  hash_algorithm text NOT NULL,
  hash_version smallint NOT NULL,
  password_hash text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scorekeeper_credentials_algorithm_nonempty
    CHECK (length(btrim(hash_algorithm)) > 0),
  CONSTRAINT scorekeeper_credentials_hash_version_positive
    CHECK (hash_version > 0),
  CONSTRAINT scorekeeper_credentials_password_hash_nonempty
    CHECK (length(password_hash) > 0)
);

CREATE TABLE scorekeeper_sessions (
  id uuid PRIMARY KEY,
  scorekeeper_id uuid NOT NULL
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT,
  token_hash text NOT NULL UNIQUE,
  credential_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  idle_expires_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text,
  CONSTRAINT scorekeeper_sessions_token_hash_valid
    CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT scorekeeper_sessions_credential_version_positive
    CHECK (credential_version > 0),
  CONSTRAINT scorekeeper_sessions_expiration_valid CHECK (
    created_at <= last_seen_at
    AND last_seen_at < expires_at
    AND created_at < idle_expires_at
    AND idle_expires_at <= expires_at
  ),
  CONSTRAINT scorekeeper_sessions_revocation_consistent CHECK (
    (
      revoked_at IS NULL
      AND revoke_reason IS NULL
    ) OR (
      revoked_at IS NOT NULL
      AND revoked_at >= created_at
      AND revoke_reason IS NOT NULL
      AND length(btrim(revoke_reason)) > 0
    )
  ),
  UNIQUE (scorekeeper_id, id)
);

CREATE INDEX scorekeeper_sessions_account_active_idx
  ON scorekeeper_sessions (scorekeeper_id, expires_at, id)
  WHERE revoked_at IS NULL;

CREATE INDEX scorekeeper_sessions_token_active_idx
  ON scorekeeper_sessions (token_hash)
  WHERE revoked_at IS NULL;

CREATE TABLE scorekeeper_invitations (
  id uuid PRIMARY KEY,
  login_name text NOT NULL,
  normalized_login_name text NOT NULL,
  display_name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  invited_by_admin_id uuid NOT NULL
    REFERENCES admin_accounts(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by_scorekeeper_id uuid
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  CONSTRAINT scorekeeper_invitations_login_name_valid
    CHECK (login_name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$'),
  CONSTRAINT scorekeeper_invitations_normalized_login_name_valid
    CHECK (normalized_login_name ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  CONSTRAINT scorekeeper_invitations_display_name_nonempty
    CHECK (length(btrim(display_name)) > 0 AND char_length(display_name) <= 80),
  CONSTRAINT scorekeeper_invitations_token_hash_valid
    CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT scorekeeper_invitations_expiration_valid
    CHECK (expires_at > created_at),
  CONSTRAINT scorekeeper_invitations_acceptance_consistent CHECK (
    (
      accepted_at IS NULL
      AND accepted_by_scorekeeper_id IS NULL
    ) OR (
      accepted_at IS NOT NULL
      AND accepted_at >= created_at
      AND accepted_at <= expires_at
      AND accepted_by_scorekeeper_id IS NOT NULL
    )
  ),
  CONSTRAINT scorekeeper_invitations_revocation_time_valid
    CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CONSTRAINT scorekeeper_invitations_terminal_state_unique
    CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);

CREATE INDEX scorekeeper_invitations_pending_login_idx
  ON scorekeeper_invitations (normalized_login_name, expires_at, id)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE UNIQUE INDEX scorekeeper_invitations_single_pending_login_idx
  ON scorekeeper_invitations (normalized_login_name)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE scorekeeper_recovery_tokens (
  id uuid PRIMARY KEY,
  scorekeeper_id uuid NOT NULL
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT,
  token_hash text NOT NULL UNIQUE,
  issued_by_admin_id uuid REFERENCES admin_accounts(id) ON DELETE RESTRICT,
  issued_via text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  CONSTRAINT scorekeeper_recovery_tokens_hash_valid
    CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT scorekeeper_recovery_tokens_issued_via_valid
    CHECK (issued_via IN ('administrator', 'local_operator')),
  CONSTRAINT scorekeeper_recovery_tokens_issuer_consistent CHECK (
    (issued_via = 'administrator' AND issued_by_admin_id IS NOT NULL)
    OR (issued_via = 'local_operator' AND issued_by_admin_id IS NULL)
  ),
  CONSTRAINT scorekeeper_recovery_tokens_expiration_valid
    CHECK (expires_at > created_at),
  CONSTRAINT scorekeeper_recovery_tokens_consumption_time_valid
    CHECK (
      consumed_at IS NULL
      OR (consumed_at >= created_at AND consumed_at <= expires_at)
    ),
  CONSTRAINT scorekeeper_recovery_tokens_revocation_time_valid
    CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CONSTRAINT scorekeeper_recovery_tokens_terminal_state_unique
    CHECK (consumed_at IS NULL OR revoked_at IS NULL)
);

CREATE INDEX scorekeeper_recovery_tokens_account_pending_idx
  ON scorekeeper_recovery_tokens (scorekeeper_id, expires_at, id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE UNIQUE INDEX scorekeeper_recovery_tokens_single_pending_account_idx
  ON scorekeeper_recovery_tokens (scorekeeper_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE scorekeeper_assignments (
  id uuid PRIMARY KEY,
  scorekeeper_id uuid NOT NULL
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT,
  scope_kind text NOT NULL,
  tournament_id uuid NOT NULL
    REFERENCES engine_tournaments(id) ON DELETE RESTRICT,
  match_id uuid,
  granted_by_admin_id uuid NOT NULL
    REFERENCES admin_accounts(id) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by_admin_id uuid REFERENCES admin_accounts(id) ON DELETE RESTRICT,
  revocation_reason text,
  FOREIGN KEY (tournament_id, match_id)
    REFERENCES engine_matches(tournament_id, id) ON DELETE RESTRICT,
  CONSTRAINT scorekeeper_assignments_scope_kind_valid
    CHECK (scope_kind IN ('tournament', 'match')),
  CONSTRAINT scorekeeper_assignments_scope_consistent CHECK (
    (scope_kind = 'tournament' AND match_id IS NULL)
    OR (scope_kind = 'match' AND match_id IS NOT NULL)
  ),
  CONSTRAINT scorekeeper_assignments_expiration_valid
    CHECK (expires_at IS NULL OR expires_at > granted_at),
  CONSTRAINT scorekeeper_assignments_revocation_consistent CHECK (
    (
      revoked_at IS NULL
      AND revoked_by_admin_id IS NULL
      AND revocation_reason IS NULL
    ) OR (
      revoked_at IS NOT NULL
      AND revoked_at >= granted_at
      AND revoked_by_admin_id IS NOT NULL
      AND revocation_reason IS NOT NULL
      AND length(btrim(revocation_reason)) > 0
    )
  )
);

CREATE INDEX scorekeeper_assignments_effective_lookup_idx
  ON scorekeeper_assignments (
    scorekeeper_id, tournament_id, scope_kind, match_id, id
  )
  WHERE revoked_at IS NULL;

CREATE INDEX scorekeeper_assignments_tournament_lookup_idx
  ON scorekeeper_assignments (tournament_id, match_id, scorekeeper_id, id)
  WHERE revoked_at IS NULL;

CREATE UNIQUE INDEX scorekeeper_assignments_one_unrevoked_tournament_idx
  ON scorekeeper_assignments (scorekeeper_id, tournament_id)
  WHERE scope_kind = 'tournament'
    AND match_id IS NULL
    AND revoked_at IS NULL;

CREATE UNIQUE INDEX scorekeeper_assignments_one_unrevoked_match_idx
  ON scorekeeper_assignments (scorekeeper_id, tournament_id, match_id)
  WHERE scope_kind = 'match'
    AND match_id IS NOT NULL
    AND revoked_at IS NULL;

CREATE TABLE scorekeeper_rate_limit_buckets (
  scope text NOT NULL,
  subject_hash text NOT NULL,
  window_started_at timestamptz NOT NULL,
  attempt_count integer NOT NULL,
  blocked_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, subject_hash),
  CONSTRAINT scorekeeper_rate_limit_scope_nonempty
    CHECK (length(btrim(scope)) > 0),
  CONSTRAINT scorekeeper_rate_limit_subject_hash_valid
    CHECK (subject_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT scorekeeper_rate_limit_attempt_count_positive
    CHECK (attempt_count > 0),
  CONSTRAINT scorekeeper_rate_limit_window_valid
    CHECK (updated_at >= window_started_at),
  CONSTRAINT scorekeeper_rate_limit_block_valid
    CHECK (blocked_until IS NULL OR blocked_until > window_started_at)
);

CREATE INDEX scorekeeper_rate_limit_cleanup_idx
  ON scorekeeper_rate_limit_buckets (updated_at);

CREATE TABLE scorekeeper_security_audit_events (
  id uuid PRIMARY KEY,
  actor_kind text NOT NULL,
  scorekeeper_id uuid
    REFERENCES scorekeeper_accounts(id) ON DELETE RESTRICT,
  administrator_id uuid
    REFERENCES admin_accounts(id) ON DELETE RESTRICT,
  session_id uuid,
  event_type text NOT NULL,
  outcome text NOT NULL,
  reason_code text,
  target_type text,
  target_id text,
  request_id text,
  correlation_id uuid,
  network_key_hash text,
  user_agent_hash text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  FOREIGN KEY (scorekeeper_id, session_id)
    REFERENCES scorekeeper_sessions(scorekeeper_id, id) ON DELETE RESTRICT,
  CONSTRAINT scorekeeper_security_audit_actor_kind_valid
    CHECK (actor_kind IN ('scorekeeper', 'administrator', 'system', 'anonymous')),
  CONSTRAINT scorekeeper_security_audit_actor_consistent CHECK (
    (
      actor_kind = 'scorekeeper'
      AND scorekeeper_id IS NOT NULL
      AND administrator_id IS NULL
    ) OR (
      actor_kind = 'administrator'
      AND scorekeeper_id IS NULL
      AND administrator_id IS NOT NULL
    ) OR (
      actor_kind IN ('system', 'anonymous')
      AND scorekeeper_id IS NULL
      AND administrator_id IS NULL
    )
  ),
  CONSTRAINT scorekeeper_security_audit_session_consistent
    CHECK (session_id IS NULL OR actor_kind = 'scorekeeper'),
  CONSTRAINT scorekeeper_security_audit_event_type_nonempty
    CHECK (length(btrim(event_type)) > 0),
  CONSTRAINT scorekeeper_security_audit_outcome_valid
    CHECK (outcome IN ('accepted', 'rejected')),
  CONSTRAINT scorekeeper_security_audit_network_hash_valid
    CHECK (network_key_hash IS NULL OR network_key_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT scorekeeper_security_audit_user_agent_hash_valid
    CHECK (user_agent_hash IS NULL OR user_agent_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT scorekeeper_security_audit_details_object
    CHECK (jsonb_typeof(details) = 'object')
);

CREATE INDEX scorekeeper_security_audit_time_idx
  ON scorekeeper_security_audit_events (occurred_at DESC, id);

CREATE INDEX scorekeeper_security_audit_scorekeeper_idx
  ON scorekeeper_security_audit_events (scorekeeper_id, occurred_at DESC, id)
  WHERE scorekeeper_id IS NOT NULL;

CREATE INDEX scorekeeper_security_audit_administrator_idx
  ON scorekeeper_security_audit_events (administrator_id, occurred_at DESC, id)
  WHERE administrator_id IS NOT NULL;

CREATE FUNCTION scorekeeper_reject_security_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Scorekeeper security audit events are immutable.'
    USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER scorekeeper_security_audit_events_immutable
  BEFORE UPDATE OR DELETE ON scorekeeper_security_audit_events
  FOR EACH ROW EXECUTE FUNCTION scorekeeper_reject_security_audit_mutation();

ALTER TABLE engine_audit_events
  DROP CONSTRAINT engine_audit_events_actor_kind_valid,
  ADD CONSTRAINT engine_audit_events_actor_kind_valid
    CHECK (
      actor_kind IN (
        'administrator', 'scorekeeper', 'system', 'legacy_backfill'
      )
    ) NOT VALID;

ALTER TABLE engine_audit_events
  VALIDATE CONSTRAINT engine_audit_events_actor_kind_valid;
