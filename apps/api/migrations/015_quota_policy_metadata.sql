-- ADR-067 PR 6 review fix (P1-1, P1-4, P2-7): purely additive read-only
-- policy metadata function exposed strictly through a SECURITY DEFINER
-- function owned by spectro_quota_owner and executable only by
-- spectro_quota_reserver and spectro_quota_processor.
-- Leaves migrations 012, 013, and 014 untouched, never modifies
-- quota.service_switches, and keeps all live activation switches off.

DO $role_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_owner')
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_reserver')
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_processor') THEN
    RAISE EXCEPTION
      'Missing quota roles: apply migrations 012-014 and infra/staging/postgres-quota-preflight.sh first';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN (
      'spectro_quota_owner', 'spectro_quota_reserver',
      'spectro_quota_processor', 'spectro_quota_reader',
      'spectro_quota_reconciler'
    )
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Unexpected privileges on a quota role';
  END IF;
END
$role_check$;

SET ROLE spectro_quota_owner;

CREATE OR REPLACE FUNCTION quota.get_policy_metadata(
  p_project_id text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_switch_mode text;
  v_revision bigint;
  v_policy_mode text;
  v_digest_version integer;
  v_effective_mode text;
BEGIN
  IF p_project_id IS NULL
    OR char_length(p_project_id) NOT BETWEEN 1 AND 128
    OR char_length(trim(p_project_id)) = 0 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;

  SELECT quota_mode INTO v_switch_mode
  FROM quota.service_switches
  WHERE singleton;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'quota_unavailable');
  END IF;

  SELECT revision, mode, current_digest_version
  INTO v_revision, v_policy_mode, v_digest_version
  FROM quota.project_admission_policies
  WHERE project_id = p_project_id;

  IF NOT FOUND THEN
    IF v_switch_mode = 'off' THEN
      RETURN jsonb_build_object(
        'status', 'off',
        'switch_mode', 'off',
        'policy_mode', NULL,
        'effective_mode', 'off',
        'policy_revision', NULL,
        'current_digest_version', NULL
      );
    END IF;
    RETURN jsonb_build_object('status', 'quota_unavailable');
  END IF;

  IF v_switch_mode = 'off' OR v_policy_mode = 'off' THEN
    v_effective_mode := 'off';
  ELSIF v_switch_mode = 'shadow' OR v_policy_mode = 'shadow' THEN
    v_effective_mode := 'shadow';
  ELSE
    v_effective_mode := 'enforce';
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'project_id', p_project_id,
    'switch_mode', v_switch_mode,
    'policy_mode', v_policy_mode,
    'effective_mode', v_effective_mode,
    'policy_revision', v_revision,
    'current_digest_version', v_digest_version
  );
END;
$fn$;

REVOKE ALL ON FUNCTION quota.get_policy_metadata(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION quota.get_policy_metadata(text)
  TO spectro_quota_reserver, spectro_quota_processor;

RESET ROLE;
