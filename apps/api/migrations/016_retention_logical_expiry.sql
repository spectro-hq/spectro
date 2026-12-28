-- ADR-067 bounded default-off PR 7: additive logical retention state and
-- read-only policy lookup function exposed strictly through a SECURITY DEFINER
-- function owned by spectro_quota_owner and executable only by
-- spectro_quota_reader and spectro_quota_processor.
-- Leaves migrations 012, 013, 014, and 015 untouched, never modifies
-- quota.service_switches, adds NO physical ClickHouse TTL deletion, and keeps
-- all live activation switches strictly off. No DELETE/TRUNCATE/DROP
-- statements or extensions exist.

DO $role_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_owner')
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_reader')
    OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_processor') THEN
    RAISE EXCEPTION
      'Missing quota roles: apply migrations 012-015 and infra/staging/postgres-quota-preflight.sh first';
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

CREATE TABLE quota.retention_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  policy_revision bigint NOT NULL DEFAULT 1 CHECK (policy_revision > 0),
  mode text NOT NULL DEFAULT 'off'
    CHECK (mode IN ('off', 'logical', 'physical')),
  retention_interval_ms bigint
    CHECK (retention_interval_ms IS NULL OR retention_interval_ms > 0),
  legacy_cutover_ms bigint
    CHECK (legacy_cutover_ms IS NULL OR legacy_cutover_ms > 0),
  recovery_floor_ms bigint NOT NULL DEFAULT 0
    CHECK (recovery_floor_ms >= 0),
  coverage_verified boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    mode = 'off'
    OR (
      retention_interval_ms IS NOT NULL
      AND retention_interval_ms > 0
      AND legacy_cutover_ms IS NOT NULL
      AND legacy_cutover_ms > 0
    )
  )
);

INSERT INTO quota.retention_state (singleton) VALUES (true)
ON CONFLICT (singleton) DO NOTHING;

CREATE OR REPLACE FUNCTION quota.enforce_retention_state_monotonicity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $fn$
BEGIN
  IF NEW.recovery_floor_ms < OLD.recovery_floor_ms THEN
    RAISE EXCEPTION 'recovery_floor_cannot_decrease';
  END IF;
  IF NEW.policy_revision < OLD.policy_revision THEN
    RAISE EXCEPTION 'retention_policy_revision_cannot_decrease';
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE TRIGGER retention_state_monotonicity
  BEFORE UPDATE ON quota.retention_state
  FOR EACH ROW
  EXECUTE FUNCTION quota.enforce_retention_state_monotonicity();

CREATE OR REPLACE FUNCTION quota.get_retention_state()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_switch_mode text;
  v_state quota.retention_state%ROWTYPE;
  v_effective_mode text;
BEGIN
  SELECT retention_mode INTO v_switch_mode
  FROM quota.service_switches
  WHERE singleton;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'retention_unavailable');
  END IF;

  SELECT * INTO v_state
  FROM quota.retention_state
  WHERE singleton;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'retention_unavailable');
  END IF;

  IF v_switch_mode = 'off' THEN
    v_effective_mode := 'off';
  ELSIF v_switch_mode IN ('logical', 'physical') THEN
    IF v_state.mode = 'off'
      OR v_state.retention_interval_ms IS NULL
      OR v_state.retention_interval_ms <= 0
      OR v_state.legacy_cutover_ms IS NULL
      OR v_state.legacy_cutover_ms <= 0 THEN
      RETURN jsonb_build_object('status', 'retention_unavailable');
    END IF;
    IF v_switch_mode = 'logical' OR v_state.mode = 'logical' THEN
      v_effective_mode := 'logical';
    ELSE
      v_effective_mode := 'physical';
    END IF;
  ELSE
    RETURN jsonb_build_object('status', 'retention_unavailable');
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'policy_revision', v_state.policy_revision,
    'switch_mode', v_switch_mode,
    'state_mode', v_state.mode,
    'mode', v_effective_mode,
    'retention_interval_ms', v_state.retention_interval_ms,
    'legacy_cutover_ms', v_state.legacy_cutover_ms,
    'recovery_floor_ms', v_state.recovery_floor_ms,
    'coverage_verified', v_state.coverage_verified,
    'server_now_ms', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
    'updated_at_ms', floor(extract(epoch FROM v_state.updated_at) * 1000)::bigint
  );
END;
$fn$;

REVOKE ALL ON TABLE quota.retention_state FROM PUBLIC;
REVOKE ALL ON FUNCTION quota.enforce_retention_state_monotonicity() FROM PUBLIC;
REVOKE ALL ON FUNCTION quota.get_retention_state() FROM PUBLIC;

GRANT USAGE ON SCHEMA quota TO spectro_quota_reader, spectro_quota_processor;
GRANT EXECUTE ON FUNCTION quota.get_retention_state()
  TO spectro_quota_reader, spectro_quota_processor;

RESET ROLE;
