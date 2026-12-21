ALTER TABLE issue_lifecycle
  ADD COLUMN resolved_at timestamptz NULL,
  ADD COLUMN resolved_release_version varchar(128) NULL,
  ADD COLUMN observed_admission_watermark_ms bigint NOT NULL DEFAULT 0,
  ADD COLUMN observation_cursor bigint NOT NULL DEFAULT 0;

UPDATE issue_lifecycle SET resolved_at = updated_at WHERE status = 'resolved';

ALTER TABLE issue_lifecycle
  ADD CONSTRAINT issue_lifecycle_resolution_fields_check CHECK (
    (status = 'resolved' AND resolved_at IS NOT NULL)
    OR (status <> 'resolved' AND resolved_at IS NULL AND resolved_release_version IS NULL)
  ),
  ADD CONSTRAINT issue_lifecycle_resolved_release_fk
    FOREIGN KEY (project_id, resolved_release_version)
    REFERENCES releases (project_id, release_version) ON DELETE RESTRICT;

ALTER TABLE issue_lifecycle_history
  ADD COLUMN action varchar(32) NOT NULL DEFAULT 'status_change'
    CHECK (action IN ('status_change', 'regression')),
  ADD COLUMN source_event_id uuid NULL,
  ADD COLUMN source_admitted_at_ms bigint NULL,
  ADD COLUMN source_release_version varchar(128) NULL;

CREATE UNIQUE INDEX issue_lifecycle_regression_source_idx
  ON issue_lifecycle_history (project_id, environment, fingerprint, source_event_id)
  WHERE action = 'regression' AND source_event_id IS NOT NULL;

CREATE TABLE issue_occurrence_observations (
  id bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  fingerprint char(32) NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{32}$'),
  event_id uuid NOT NULL,
  admitted_at_ms bigint NOT NULL CHECK (admitted_at_ms > 0),
  event_timestamp_ms bigint NOT NULL,
  release_version varchar(128) NULL,
  first_observed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (project_id, environment, fingerprint, event_id)
);

CREATE INDEX issue_occurrence_observations_issue_idx
  ON issue_occurrence_observations (
    project_id, environment, fingerprint, first_observed_at, id
  );
CREATE INDEX issue_occurrence_observations_retention_idx
  ON issue_occurrence_observations (first_observed_at, id);

CREATE TABLE notification_channels (
  id varchar(128) PRIMARY KEY CHECK (id ~ '^nch_[A-Za-z0-9_-]{1,120}$'),
  organization_id varchar(128) NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  type varchar(16) NOT NULL CHECK (type IN ('webhook', 'slack', 'email')),
  label varchar(120) NOT NULL CHECK (char_length(trim(label)) > 0),
  destination_hint varchar(320) NOT NULL,
  encrypted_secret bytea NOT NULL CHECK (octet_length(encrypted_secret) BETWEEN 1 AND 8192),
  secret_nonce bytea NOT NULL CHECK (octet_length(secret_nonce) = 12),
  secret_authentication_tag bytea NOT NULL CHECK (octet_length(secret_authentication_tag) = 16),
  secret_key_version integer NOT NULL CHECK (secret_key_version > 0),
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by varchar(128) NOT NULL REFERENCES console_users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz NULL,
  FOREIGN KEY (project_id, environment)
    REFERENCES project_environments (project_id, name) ON DELETE CASCADE,
  UNIQUE (id, project_id, environment)
);

CREATE INDEX notification_channels_scope_idx
  ON notification_channels (project_id, environment, enabled, id);

CREATE TABLE alert_rules (
  id varchar(128) PRIMARY KEY CHECK (id ~ '^alr_[A-Za-z0-9_-]{1,120}$'),
  organization_id varchar(128) NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  type varchar(32) NOT NULL CHECK (type IN ('new_issue', 'issue_regression', 'threshold')),
  label varchar(120) NOT NULL CHECK (char_length(trim(label)) > 0),
  config_json jsonb NOT NULL CHECK (octet_length(config_json::text) <= 4096),
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  cooldown_last_triggered_at timestamptz NULL,
  last_evaluated_window_end timestamptz NULL,
  created_by varchar(128) NOT NULL REFERENCES console_users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz NULL,
  FOREIGN KEY (project_id, environment)
    REFERENCES project_environments (project_id, name) ON DELETE CASCADE,
  UNIQUE (id, project_id, environment)
);

CREATE INDEX alert_rules_evaluation_idx
  ON alert_rules (type, enabled, last_evaluated_window_end)
  WHERE deleted_at IS NULL;
CREATE INDEX alert_rules_scope_idx
  ON alert_rules (project_id, environment, enabled, id);

CREATE TABLE alert_rule_channels (
  rule_id varchar(128) NOT NULL,
  channel_id varchar(128) NOT NULL,
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  PRIMARY KEY (rule_id, channel_id),
  FOREIGN KEY (rule_id, project_id, environment)
    REFERENCES alert_rules (id, project_id, environment) ON DELETE CASCADE,
  FOREIGN KEY (channel_id, project_id, environment)
    REFERENCES notification_channels (id, project_id, environment) ON DELETE CASCADE
);

CREATE INDEX alert_rule_channels_channel_idx ON alert_rule_channels (channel_id, rule_id);

CREATE TABLE alert_deliveries (
  id varchar(128) PRIMARY KEY CHECK (id ~ '^dlv_[A-Za-z0-9_-]{1,120}$'),
  delivery_sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  organization_id varchar(128) NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  rule_id varchar(128) NOT NULL,
  rule_revision integer NOT NULL CHECK (rule_revision > 0),
  channel_id varchar(128) NOT NULL,
  idempotency_key varchar(512) NOT NULL UNIQUE CHECK (char_length(idempotency_key) BETWEEN 1 AND 512),
  rule_type varchar(32) NOT NULL CHECK (rule_type IN ('new_issue', 'issue_regression', 'threshold')),
  source_event_id uuid NULL,
  fingerprint char(32) NULL CHECK (fingerprint IS NULL OR fingerprint ~ '^[0-9a-f]{32}$'),
  window_start timestamptz NULL,
  window_end timestamptz NULL,
  payload_json jsonb NOT NULL CHECK (octet_length(payload_json::text) <= 32768),
  state varchar(16) NOT NULL CHECK (
    state IN ('queued', 'sending', 'delivered', 'retrying', 'failed', 'suppressed')
  ),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 5),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_owner varchar(128) NULL,
  lease_expires_at timestamptz NULL,
  last_error_code varchar(64) NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL,
  FOREIGN KEY (rule_id, project_id, environment)
    REFERENCES alert_rules (id, project_id, environment) ON DELETE RESTRICT,
  FOREIGN KEY (channel_id, project_id, environment)
    REFERENCES notification_channels (id, project_id, environment) ON DELETE RESTRICT,
  CHECK ((state = 'sending') = (lease_expires_at IS NOT NULL)),
  CHECK ((state = 'delivered') = (delivered_at IS NOT NULL))
);

CREATE INDEX alert_deliveries_worker_idx
  ON alert_deliveries (state, next_attempt_at, lease_expires_at, delivery_sequence);
CREATE INDEX alert_deliveries_recent_idx
  ON alert_deliveries (project_id, environment, delivery_sequence DESC);
CREATE INDEX alert_deliveries_source_idx
  ON alert_deliveries (project_id, environment, fingerprint, source_event_id);

ALTER TABLE workspace_audit_log DROP CONSTRAINT workspace_audit_log_action_check;
ALTER TABLE workspace_audit_log ADD CONSTRAINT workspace_audit_log_action_check
  CHECK (action IN (
    'organization.created', 'project.created', 'api_key.created', 'api_key.revoked',
    'invitation.created', 'invitation.revoked', 'invitation.accepted',
    'member.role_changed', 'member.removed', 'api_token.created', 'api_token.revoked',
    'release_artifact.finalized', 'notification_channel.created',
    'notification_channel.updated', 'notification_channel.revoked',
    'alert_rule.created', 'alert_rule.updated', 'alert_rule.revoked'
  ));

ALTER TABLE workspace_audit_log DROP CONSTRAINT workspace_audit_log_resource_id_check;
ALTER TABLE workspace_audit_log ADD CONSTRAINT workspace_audit_log_resource_id_check
  CHECK (resource_id ~ '^(org|prj|key|inv|usr|tok|art|nch|alr)_[A-Za-z0-9_-]{1,120}$');
