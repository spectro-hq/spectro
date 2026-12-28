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

-- Atomic checked reservation eliminating TOCTOU drift between
-- quota.get_policy_metadata(), external S3 Object Lock floor verification,
-- KMS digest generation, and quota.admit(). Locks quota.service_switches,
-- the write-key advisory lock, and quota.project_admission_policies in the
-- exact same order as quota.admit() and verifies expected effective mode,
-- policy revision, and current_digest_version before returning 'off' or
-- delegating to quota.admit() inside the same transaction.
CREATE OR REPLACE FUNCTION quota.admit_checked(
  p_write_key_id text,
  p_project_id text,
  p_environment text,
  p_submission_id text,
  p_canonical_bytes bigint,
  p_event_ids jsonb,
  p_batch_digests jsonb,
  p_event_digests jsonb,
  p_lease_ms integer,
  p_expected_effective_mode text,
  p_expected_policy_revision bigint,
  p_expected_digest_version integer
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_switch_mode text;
  v_key_project_id text;
  v_key_environment text;
  v_key_revoked_at timestamptz;
  v_revision bigint;
  v_policy_mode text;
  v_digest_version integer;
  v_effective_mode text;
BEGIN
  IF p_write_key_id IS NULL OR char_length(p_write_key_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_project_id IS NULL OR char_length(p_project_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_environment IS NULL
    OR char_length(p_environment) NOT BETWEEN 1 AND 64
    OR char_length(trim(p_environment)) = 0 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_expected_effective_mode IS NULL
    OR p_expected_effective_mode NOT IN ('off', 'shadow', 'enforce') THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_expected_effective_mode <> 'off' THEN
    IF p_expected_policy_revision IS NULL OR p_expected_policy_revision < 1 THEN
      RAISE EXCEPTION 'invalid_request';
    END IF;
    IF p_expected_digest_version IS NULL
      OR p_expected_digest_version < 1
      OR p_expected_digest_version > 65535 THEN
      RAISE EXCEPTION 'invalid_request';
    END IF;
  ELSE
    IF (p_expected_policy_revision IS NULL) <> (p_expected_digest_version IS NULL) THEN
      RAISE EXCEPTION 'invalid_request';
    END IF;
    IF p_expected_policy_revision IS NOT NULL AND p_expected_policy_revision < 1 THEN
      RAISE EXCEPTION 'invalid_request';
    END IF;
    IF p_expected_digest_version IS NOT NULL
      AND (p_expected_digest_version < 1 OR p_expected_digest_version > 65535) THEN
      RAISE EXCEPTION 'invalid_request';
    END IF;
  END IF;

  SELECT quota_mode INTO v_switch_mode
  FROM quota.service_switches
  WHERE singleton
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'quota_unavailable');
  END IF;

  IF v_switch_mode <> 'off' THEN
    PERFORM pg_advisory_xact_lock_shared(
      hashtextextended('spectro-write-key:' || p_write_key_id, 0)
    );
    SELECT project_id, environment, revoked_at
    INTO v_key_project_id, v_key_environment, v_key_revoked_at
    FROM public.project_write_keys
    WHERE id = p_write_key_id;
    IF NOT FOUND
      OR v_key_revoked_at IS NOT NULL
      OR v_key_project_id <> p_project_id
      OR v_key_environment <> p_environment THEN
      RETURN jsonb_build_object('status', 'permission_denied');
    END IF;
  END IF;

  SELECT revision, mode, current_digest_version
  INTO v_revision, v_policy_mode, v_digest_version
  FROM quota.project_admission_policies
  WHERE project_id = p_project_id
  FOR SHARE;

  IF NOT FOUND THEN
    IF v_switch_mode = 'off'
      AND p_expected_effective_mode = 'off'
      AND p_expected_policy_revision IS NULL
      AND p_expected_digest_version IS NULL THEN
      RETURN jsonb_build_object('status', 'off');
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

  IF p_expected_policy_revision IS NULL
    OR v_revision <> p_expected_policy_revision
    OR v_effective_mode <> p_expected_effective_mode THEN
    RETURN jsonb_build_object('status', 'quota_unavailable');
  END IF;

  IF v_effective_mode = 'off' THEN
    IF p_expected_digest_version IS NULL OR v_digest_version <> p_expected_digest_version THEN
      RETURN jsonb_build_object('status', 'quota_unavailable');
    END IF;
    RETURN jsonb_build_object('status', 'off');
  END IF;

  IF v_digest_version <> p_expected_digest_version THEN
    RETURN jsonb_build_object('status', 'key_unavailable');
  END IF;

  RETURN quota.admit(
    p_write_key_id,
    p_project_id,
    p_environment,
    p_submission_id,
    p_canonical_bytes,
    p_event_ids,
    p_batch_digests,
    p_event_digests,
    p_lease_ms
  );
END;
$fn$;

REVOKE ALL ON FUNCTION quota.admit_checked(
  text, text, text, text, bigint, jsonb, jsonb, jsonb, integer, text, bigint, integer
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION quota.admit_checked(
  text, text, text, text, bigint, jsonb, jsonb, jsonb, integer, text, bigint, integer
) TO spectro_quota_reserver;

RESET ROLE;
