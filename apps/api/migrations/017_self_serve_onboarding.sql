-- ADR-067 PR 9. The migration runner replaces the three checks atomically.
CREATE TABLE public.onboarding_attempts (
  id varchar(128) PRIMARY KEY CHECK (id ~ '^onb_[A-Za-z0-9_-]{1,120}$'),
  user_id varchar(128) NOT NULL REFERENCES public.console_users (id),
  idempotency_key_hash bytea NOT NULL CHECK (octet_length(idempotency_key_hash) = 32),
  state varchar(24) NOT NULL CHECK (state IN ('completed')),
  organization_id varchar(128) NOT NULL REFERENCES public.organizations (id),
  project_id varchar(128) NOT NULL REFERENCES public.projects (id),
  environment varchar(64) NOT NULL,
  write_key_id varchar(128) NOT NULL REFERENCES public.project_write_keys (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  UNIQUE (user_id, idempotency_key_hash),
  FOREIGN KEY (project_id, environment) REFERENCES public.project_environments (project_id, name)
);

CREATE INDEX onboarding_attempts_user_created_idx
  ON public.onboarding_attempts (user_id, created_at DESC);

ALTER TABLE public.oidc_login_attempts
  DROP CONSTRAINT oidc_login_attempts_return_path_check,
  ADD CONSTRAINT oidc_login_attempts_return_path_check
    CHECK (return_path IN ('/', '/invite', '/app', '/app/invite', '/app/onboarding'));

ALTER TABLE public.workspace_audit_log
  DROP CONSTRAINT workspace_audit_log_action_check,
  ADD CONSTRAINT workspace_audit_log_action_check
    CHECK (action IN (
      'organization.created', 'project.created', 'api_key.created', 'api_key.revoked',
      'invitation.created', 'invitation.revoked', 'invitation.accepted',
      'member.role_changed', 'member.removed', 'api_token.created', 'api_token.revoked',
      'release_artifact.finalized', 'notification_channel.created',
      'notification_channel.updated', 'notification_channel.revoked',
      'alert_rule.created', 'alert_rule.updated', 'alert_rule.revoked',
      'onboarding.completed'
    )),
  DROP CONSTRAINT workspace_audit_log_resource_id_check,
  ADD CONSTRAINT workspace_audit_log_resource_id_check
    CHECK (resource_id ~ '^(org|prj|key|inv|usr|tok|art|nch|alr|onb)_[A-Za-z0-9_-]{1,120}$');

DO $role_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_owner')
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_reader') THEN
    RAISE EXCEPTION 'Missing quota roles: apply migrations 012-016 and quota preflight first';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN ('spectro_quota_owner', 'spectro_quota_reader')
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Unexpected privileges on a quota role';
  END IF;
END
$role_check$;

SET ROLE spectro_quota_owner;

CREATE FUNCTION quota.get_self_serve_mode()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
BEGIN
  RETURN COALESCE((SELECT self_serve_mode FROM quota.service_switches WHERE singleton), 'off');
END;
$fn$;

REVOKE ALL ON FUNCTION quota.get_self_serve_mode() FROM PUBLIC;
GRANT USAGE ON SCHEMA quota TO spectro_quota_reader;
GRANT EXECUTE ON FUNCTION quota.get_self_serve_mode() TO spectro_quota_reader;

RESET ROLE;
