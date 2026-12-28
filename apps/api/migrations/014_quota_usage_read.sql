-- ADR-067 bounded default-off PR 5: read-only PostgreSQL usage projection
-- exposed strictly through a SECURITY DEFINER function owned by
-- spectro_quota_owner and executable solely by spectro_quota_reader.
-- Purely additive over migrations 012 and 013. Does not alter
-- quota.service_switches, add logical expiry, physical deletion, retention TTL,
-- self-serve, or billing semantics. No DELETE/TRUNCATE/DROP statements exist.

DO $role_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_owner') THEN
    RAISE EXCEPTION
      'Missing role spectro_quota_owner: apply migration 012 and infra/staging/postgres-quota-preflight.sh first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_reader') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles
      WHERE rolname = current_user
        AND (rolsuper OR rolcreaterole)
    ) THEN
      RAISE EXCEPTION
        'Missing role spectro_quota_reader: run infra/staging/postgres-quota-preflight.sh as the PostgreSQL admin role before applying migration 014';
    END IF;
    CREATE ROLE spectro_quota_reader
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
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

CREATE INDEX IF NOT EXISTS admission_reservations_project_period_idx
  ON quota.admission_reservations (project_id, period_start, state, environment)
  INCLUDE (reserved_events, reserved_bytes)
  WHERE state <> 'released';

CREATE INDEX IF NOT EXISTS admission_reservations_project_unresolved_period_idx
  ON quota.admission_reservations (project_id, period_start)
  WHERE state IN ('reserved', 'publishing', 'uncertain');

CREATE OR REPLACE FUNCTION quota.get_project_usage(
  p_project_id text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz;
  v_period_start timestamptz;
  v_period_reset timestamptz;
  v_result jsonb;
BEGIN
  IF p_project_id IS NULL
    OR char_length(p_project_id) NOT BETWEEN 1 AND 128
    OR char_length(trim(p_project_id)) = 0 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;

  v_now := clock_timestamp();
  v_period_start := quota.period_for(v_now);
  -- Compute the next UTC month boundary without session-timezone conversion.
  v_period_reset := ((v_period_start AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC';

  -- Aggregate policy, current-period confirmed/pending totals, per-environment
  -- breakdown, and prior-period unresolved reservations in one snapshot so
  -- concurrent admissions cannot skew totals relative to environment rows.
  WITH switch_row AS (
    SELECT quota_mode
    FROM quota.service_switches
    WHERE singleton
  ),
  policy_row AS (
    SELECT revision, mode, monthly_events, monthly_bytes
    FROM quota.project_admission_policies
    WHERE project_id = p_project_id
  ),
  effective AS (
    SELECT
      p.revision AS policy_revision,
      CASE
        WHEN s.quota_mode = 'off' THEN 'off'
        WHEN p.mode IS NULL THEN NULL
        WHEN p.mode = 'off' THEN 'off'
        WHEN s.quota_mode = 'shadow' OR p.mode = 'shadow' THEN 'shadow'
        ELSE 'enforce'
      END AS effective_mode,
      p.monthly_events,
      p.monthly_bytes
    FROM switch_row AS s
    LEFT JOIN policy_row AS p ON true
  ),
  env_usage AS (
    SELECT
      r.environment,
      coalesce(sum(r.reserved_events) FILTER (WHERE r.state = 'confirmed'), 0)::bigint AS confirmed_events,
      coalesce(
        sum(r.reserved_events) FILTER (WHERE r.state IN ('reserved', 'publishing', 'uncertain')),
        0
      )::bigint AS pending_events,
      coalesce(sum(r.reserved_bytes) FILTER (WHERE r.state = 'confirmed'), 0)::bigint AS confirmed_bytes,
      coalesce(
        sum(r.reserved_bytes) FILTER (WHERE r.state IN ('reserved', 'publishing', 'uncertain')),
        0
      )::bigint AS pending_bytes
    FROM quota.admission_reservations AS r
    WHERE r.project_id = p_project_id
      AND r.period_start = v_period_start
      AND r.state <> 'released'
    GROUP BY r.environment
  ),
  totals AS (
    SELECT
      coalesce(sum(eu.confirmed_events), 0)::bigint AS confirmed_events,
      coalesce(sum(eu.pending_events), 0)::bigint AS pending_events,
      coalesce(sum(eu.confirmed_bytes), 0)::bigint AS confirmed_bytes,
      coalesce(sum(eu.pending_bytes), 0)::bigint AS pending_bytes,
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'environment', eu.environment,
            'events', jsonb_build_object(
              'confirmed', eu.confirmed_events,
              'pending', eu.pending_events
            ),
            'bytes', jsonb_build_object(
              'confirmed', eu.confirmed_bytes,
              'pending', eu.pending_bytes
            )
          )
          ORDER BY eu.environment ASC
        ),
        '[]'::jsonb
      ) AS environments
    FROM env_usage AS eu
  ),
  prior_pending AS (
    SELECT count(*)::bigint AS pending_count
    FROM quota.admission_reservations AS r
    WHERE r.project_id = p_project_id
      AND r.period_start < v_period_start
      AND r.state IN ('reserved', 'publishing', 'uncertain')
  )
  SELECT
    CASE
      WHEN e.effective_mode IS NULL THEN jsonb_build_object('status', 'quota_unavailable')
      ELSE jsonb_build_object(
        'status', 'ok',
        'project_id', p_project_id,
        'policy_revision', e.policy_revision,
        'mode', e.effective_mode,
        'generated_at_ms', floor(extract(epoch FROM v_now) * 1000)::bigint,
        'period_start_ms', floor(extract(epoch FROM v_period_start) * 1000)::bigint,
        'period_reset_at_ms', floor(extract(epoch FROM v_period_reset) * 1000)::bigint,
        'events', jsonb_build_object(
          'confirmed', t.confirmed_events,
          'pending', t.pending_events,
          'limit', CASE WHEN e.effective_mode = 'off' THEN NULL ELSE e.monthly_events END,
          'remaining', CASE
            WHEN e.effective_mode = 'off' THEN NULL
            ELSE greatest(0::bigint, e.monthly_events - t.confirmed_events - t.pending_events)
          END
        ),
        'bytes', jsonb_build_object(
          'confirmed', t.confirmed_bytes,
          'pending', t.pending_bytes,
          'limit', CASE WHEN e.effective_mode = 'off' THEN NULL ELSE e.monthly_bytes END,
          'remaining', CASE
            WHEN e.effective_mode = 'off' THEN NULL
            ELSE greatest(0::bigint, e.monthly_bytes - t.confirmed_bytes - t.pending_bytes)
          END
        ),
        'environments', t.environments,
        'previous_periods_pending_count', pp.pending_count
      )
    END
  INTO v_result
  FROM effective AS e
  CROSS JOIN totals AS t
  CROSS JOIN prior_pending AS pp;

  IF v_result IS NULL THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  RETURN v_result;
END;
$fn$;

REVOKE ALL ON FUNCTION quota.get_project_usage(text) FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA quota FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA quota FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA quota FROM PUBLIC;

GRANT USAGE ON SCHEMA quota TO spectro_quota_reader;
GRANT EXECUTE ON FUNCTION quota.get_project_usage(text) TO spectro_quota_reader;

RESET ROLE;
