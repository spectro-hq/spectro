\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on

CREATE FUNCTION pg_temp.assert_restore(p_label text, p_ok boolean) RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT coalesce(p_ok, false) THEN
    RAISE EXCEPTION 'assertion % failed', p_label;
  END IF;
  RETURN 'ok - ' || p_label;
END;
$$;

SELECT pg_temp.assert_restore(
  'restored database has three open scopes',
  (SELECT count(*) = 3 AND bool_and(is_open) FROM quota.scope_recovery)
);

SELECT pg_temp.assert_restore(
  'restored retention state matches synthetic cutover',
  (SELECT legacy_cutover_ms = 1767225600000 AND recovery_floor_ms = 0
   FROM quota.retention_state)
);

SELECT pg_temp.assert_restore(
  'restored database retains pending, uncertain and tombstoned quota state',
  EXISTS (SELECT 1 FROM quota.cycles WHERE state = 'publishing')
    AND EXISTS (SELECT 1 FROM quota.cycles WHERE state = 'uncertain')
    AND EXISTS (SELECT 1 FROM quota.event_index WHERE tombstone)
);

SELECT pg_temp.assert_restore(
  'restored project integrity faults are empty: ' || p.project,
  NOT EXISTS (SELECT 1 FROM quota.project_integrity_faults(p.project))
)
FROM (
  SELECT unnest(ARRAY['prj_capacity_alpha', 'prj_capacity_beta', 'prj_capacity_gamma']) AS project
) p
ORDER BY p.project;

SELECT pg_temp.assert_restore(
  'restored scope integrity faults are empty: ' || s.project || '/' || s.environment,
  NOT EXISTS (SELECT 1 FROM quota.scope_integrity_faults(s.project, s.environment))
)
FROM quota.scope_recovery s
ORDER BY s.project, s.environment;

SELECT pg_temp.assert_restore(
  'restored scope keeps open state, key-version requirements, and checkpoint digest: ' || s.project || '/' || s.environment,
  s.is_open
    AND s.required_key_versions = ARRAY[1, 2]
    AND quota.scope_checkpoint_digest(s.project, s.environment) ~ '^[0-9a-f]{64}$'
)
FROM quota.scope_recovery s
ORDER BY s.project, s.environment;

SELECT 'PASS - restored quota schema integrity and recovery checks passed';
