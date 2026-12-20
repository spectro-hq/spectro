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

ALTER TABLE api_tokens
  ADD CONSTRAINT api_tokens_id_organization_unique UNIQUE (id, organization_id);
ALTER TABLE projects
  ADD CONSTRAINT projects_id_organization_unique UNIQUE (id, organization_id);

CREATE INDEX api_tokens_organization_list_idx ON api_tokens (organization_id, id);
CREATE INDEX api_tokens_active_lookup_idx ON api_tokens (verifier)
  WHERE revoked_at IS NULL;

CREATE TABLE api_token_projects (
  token_id varchar(128) NOT NULL,
  organization_id varchar(128) NOT NULL,
  project_id varchar(128) NOT NULL,
  PRIMARY KEY (token_id, project_id),
  FOREIGN KEY (token_id, organization_id)
    REFERENCES api_tokens (id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, organization_id)
    REFERENCES projects (id, organization_id)
);

CREATE INDEX api_token_projects_project_idx ON api_token_projects (project_id, token_id);

CREATE TABLE api_token_environments (
  token_id varchar(128) NOT NULL REFERENCES api_tokens (id) ON DELETE CASCADE,
  environment varchar(64) NOT NULL CHECK (
    environment = trim(environment) AND char_length(environment) BETWEEN 1 AND 64
  ),
  PRIMARY KEY (token_id, environment)
);

CREATE INDEX api_token_environments_environment_idx
  ON api_token_environments (environment, token_id);

CREATE FUNCTION lock_api_token_allowlist_organization(target_organization_id varchar(128))
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF target_organization_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(
      hashtext('spectro_api_token_allowlist'),
      hashtext(target_organization_id)
    );
  END IF;
END;
$$;

CREATE FUNCTION lock_api_token_allowlist_organizations(
  first_organization_id varchar(128),
  second_organization_id varchar(128)
)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF first_organization_id IS NULL THEN
    PERFORM lock_api_token_allowlist_organization(second_organization_id);
  ELSIF second_organization_id IS NULL OR first_organization_id = second_organization_id THEN
    PERFORM lock_api_token_allowlist_organization(first_organization_id);
  ELSE
    PERFORM lock_api_token_allowlist_organization(
      LEAST(first_organization_id, second_organization_id)
    );
    PERFORM lock_api_token_allowlist_organization(
      GREATEST(first_organization_id, second_organization_id)
    );
  END IF;
END;
$$;

CREATE FUNCTION lock_api_token_projects_allowlist()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_organization_id varchar(128);
  new_organization_id varchar(128);
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    old_organization_id := OLD.organization_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    new_organization_id := NEW.organization_id;
  END IF;
  PERFORM lock_api_token_allowlist_organizations(old_organization_id, new_organization_id);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION lock_api_token_environments_allowlist()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_organization_id varchar(128);
  new_organization_id varchar(128);
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT organization_id INTO old_organization_id
    FROM api_tokens
    WHERE id = OLD.token_id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT organization_id INTO new_organization_id
    FROM api_tokens
    WHERE id = NEW.token_id;
  END IF;
  PERFORM lock_api_token_allowlist_organizations(old_organization_id, new_organization_id);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION lock_project_environments_allowlist()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_organization_id varchar(128);
  new_organization_id varchar(128);
BEGIN
  SELECT organization_id INTO old_organization_id
  FROM projects
  WHERE id = OLD.project_id;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.project_id IS DISTINCT FROM OLD.project_id THEN
      SELECT organization_id INTO new_organization_id
      FROM projects
      WHERE id = NEW.project_id;
    END IF;
  END IF;
  PERFORM lock_api_token_allowlist_organizations(old_organization_id, new_organization_id);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION assert_api_token_environment_allowlist_valid(target_token_id varchar(128))
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  target_organization_id varchar(128);
BEGIN
  SELECT organization_id INTO target_organization_id
  FROM api_tokens
  WHERE id = target_token_id;
  PERFORM lock_api_token_allowlist_organization(target_organization_id);

  IF EXISTS (
    SELECT 1
    FROM api_token_environments AS allowed
    WHERE allowed.token_id = target_token_id
      AND NOT EXISTS (
        SELECT 1
        FROM api_tokens AS token
        JOIN projects AS project ON project.organization_id = token.organization_id
        JOIN project_environments AS environment ON environment.project_id = project.id
        WHERE token.id = target_token_id
          AND environment.name = allowed.environment
          AND (
            NOT EXISTS (
              SELECT 1 FROM api_token_projects AS restriction
              WHERE restriction.token_id = target_token_id
            )
            OR EXISTS (
              SELECT 1 FROM api_token_projects AS restriction
              WHERE restriction.token_id = target_token_id
                AND restriction.project_id = project.id
            )
          )
      )
  ) THEN
    RAISE EXCEPTION 'API token environment allowlist does not match its organization and projects';
  END IF;
END;
$$;

CREATE FUNCTION validate_api_token_environment_allowlist()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM assert_api_token_environment_allowlist_valid(OLD.token_id);
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM assert_api_token_environment_allowlist_valid(NEW.token_id);
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.token_id IS DISTINCT FROM OLD.token_id THEN
      PERFORM assert_api_token_environment_allowlist_valid(NEW.token_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION validate_project_environment_token_allowlists()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_organization_id varchar(128);
  affected_token record;
BEGIN
  SELECT organization_id INTO target_organization_id
  FROM projects
  WHERE id = OLD.project_id;
  PERFORM lock_api_token_allowlist_organization(target_organization_id);

  FOR affected_token IN
    SELECT DISTINCT token.id
    FROM projects AS project
    JOIN api_tokens AS token ON token.organization_id = project.organization_id
    JOIN api_token_environments AS allowed ON allowed.token_id = token.id
    WHERE project.id = OLD.project_id
      AND allowed.environment = OLD.name
  LOOP
    PERFORM assert_api_token_environment_allowlist_valid(affected_token.id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER api_token_projects_allowlist_lock
  BEFORE INSERT OR UPDATE OR DELETE ON api_token_projects
  FOR EACH ROW EXECUTE FUNCTION lock_api_token_projects_allowlist();

CREATE TRIGGER api_token_environments_allowlist_lock
  BEFORE INSERT OR UPDATE OR DELETE ON api_token_environments
  FOR EACH ROW EXECUTE FUNCTION lock_api_token_environments_allowlist();

CREATE TRIGGER project_environments_allowlist_lock
  BEFORE UPDATE OR DELETE ON project_environments
  FOR EACH ROW EXECUTE FUNCTION lock_project_environments_allowlist();

CREATE CONSTRAINT TRIGGER api_token_environments_allowlist_check
  AFTER INSERT OR UPDATE OR DELETE ON api_token_environments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_api_token_environment_allowlist();

CREATE CONSTRAINT TRIGGER api_token_projects_allowlist_check
  AFTER INSERT OR UPDATE OR DELETE ON api_token_projects
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_api_token_environment_allowlist();

CREATE CONSTRAINT TRIGGER project_environments_token_allowlist_check
  AFTER UPDATE OR DELETE ON project_environments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_project_environment_token_allowlists();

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
