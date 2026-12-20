CREATE TABLE api_tokens (
  id varchar(128) PRIMARY KEY CHECK (id ~ '^tok_[A-Za-z0-9_-]{1,120}$'),
  organization_id varchar(128) NOT NULL REFERENCES organizations (id),
  label varchar(120) NOT NULL CHECK (char_length(trim(label)) > 0),
  verifier bytea NOT NULL UNIQUE CHECK (octet_length(verifier) = 32),
  token_hint varchar(64) NOT NULL,
  scopes text[] NOT NULL CHECK (
    cardinality(scopes) BETWEEN 1 AND 2
    AND array_position(scopes, NULL) IS NULL
    AND scopes <@ ARRAY['releases:write', 'telemetry:read']::text[]
    AND (cardinality(scopes) = 1 OR scopes[1] <> scopes[2])
  ),
  created_by varchar(128) NOT NULL REFERENCES console_users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '90 days'
    CHECK (expires_at > created_at),
  revoked_at timestamptz,
  last_used_at timestamptz,
  CHECK (expires_at >= created_at + interval '1 day'),
  CHECK (expires_at <= created_at + interval '365 days')
);

CREATE INDEX api_tokens_organization_list_idx ON api_tokens (organization_id, id);
CREATE INDEX api_tokens_active_lookup_idx ON api_tokens (verifier)
  WHERE revoked_at IS NULL;

CREATE TABLE api_token_projects (
  token_id varchar(128) NOT NULL REFERENCES api_tokens (id) ON DELETE CASCADE,
  project_id varchar(128) NOT NULL REFERENCES projects (id),
  PRIMARY KEY (token_id, project_id)
);

CREATE INDEX api_token_projects_project_idx ON api_token_projects (project_id, token_id);

CREATE TABLE api_token_environments (
  token_id varchar(128) NOT NULL REFERENCES api_tokens (id) ON DELETE CASCADE,
  environment varchar(64) NOT NULL CHECK (char_length(trim(environment)) > 0),
  PRIMARY KEY (token_id, environment)
);

CREATE INDEX api_token_environments_environment_idx
  ON api_token_environments (environment, token_id);

ALTER TABLE workspace_audit_log DROP CONSTRAINT workspace_audit_log_action_check;
ALTER TABLE workspace_audit_log ADD CONSTRAINT workspace_audit_log_action_check
  CHECK (action IN (
    'organization.created', 'project.created', 'api_key.created', 'api_key.revoked',
    'invitation.created', 'invitation.revoked', 'invitation.accepted',
    'member.role_changed', 'member.removed', 'api_token.created', 'api_token.revoked'
  ));
ALTER TABLE workspace_audit_log DROP CONSTRAINT workspace_audit_log_resource_id_check;
ALTER TABLE workspace_audit_log ADD CONSTRAINT workspace_audit_log_resource_id_check
  CHECK (resource_id ~ '^(org|prj|key|inv|usr|tok)_[A-Za-z0-9_-]{1,120}$');
ALTER TABLE workspace_audit_log ADD COLUMN api_token_scopes text[]
  CHECK (
    api_token_scopes IS NULL OR (
      cardinality(api_token_scopes) BETWEEN 1 AND 2
      AND array_position(api_token_scopes, NULL) IS NULL
      AND api_token_scopes <@ ARRAY['releases:write', 'telemetry:read']::text[]
      AND (cardinality(api_token_scopes) = 1 OR api_token_scopes[1] <> api_token_scopes[2])
    )
  );
