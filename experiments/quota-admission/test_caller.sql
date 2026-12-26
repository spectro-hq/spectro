\set ON_ERROR_STOP on

-- Real executable-role regression controls. The mapping database starts with
-- all four scopes closed after test_mapping_setup.sql; every state change here
-- runs inside one rolled-back transaction. Caller probes use SET LOCAL ROLE so
-- visibility and denial are exercised as quota_caller rather than superuser.
CREATE OR REPLACE FUNCTION quota.assert_denied(p_label text, p_sql text)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN insufficient_privilege THEN
    RETURN 'ok - ' || p_label;
  END;
  RAISE EXCEPTION 'assertion % failed: statement unexpectedly succeeded', p_label;
END;
$$;

SELECT quota.assert_equal('visible_count is security definer with pinned search_path',
  'true'::jsonb,
  to_jsonb((
    SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog']
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'quota' AND p.proname = 'visible_count' AND p.pronargs = 3
  )));
SELECT quota.assert_equal('visible_count is not executable by PUBLIC', '0'::jsonb,
  (SELECT to_jsonb(count(*))
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
   WHERE n.nspname = 'quota' AND p.proname = 'visible_count' AND p.pronargs = 3
     AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'));
SELECT quota.assert_equal('caller has no privileges on any private quota table', '0'::jsonb,
  (SELECT to_jsonb(count(*))
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p')
     AND (
       has_table_privilege('quota_caller', c.oid, 'SELECT')
       OR has_table_privilege('quota_caller', c.oid, 'INSERT')
       OR has_table_privilege('quota_caller', c.oid, 'UPDATE')
       OR has_table_privilege('quota_caller', c.oid, 'DELETE')
       OR has_table_privilege('quota_caller', c.oid, 'TRUNCATE')
     )));

BEGIN;

-- Closed scopes fail closed for the executable caller role.
SET LOCAL ROLE quota_caller;
SELECT quota.assert_equal('caller sees zero events in closed alpha production scope',
  '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)));
SELECT quota.assert_equal('caller sees zero events in closed alpha test scope',
  '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'test', 1769817605000)));
SELECT quota.assert_equal('caller sees zero events in closed beta production scope',
  '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_beta', 'production', 1769817605000)));
SELECT quota.assert_equal('caller sees zero events in closed beta test scope',
  '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_beta', 'test', 1769817605000)));
SELECT quota.assert_denied('caller denied direct read of quota.write_keys',
  'SELECT count(*) FROM quota.write_keys');
SELECT quota.assert_denied('caller denied direct read of quota.policies',
  'SELECT count(*) FROM quota.policies');
SELECT quota.assert_denied('caller denied direct read of quota.project_usage',
  'SELECT count(*) FROM quota.project_usage');
SELECT quota.assert_denied('caller denied direct read of quota.rate_buckets',
  'SELECT count(*) FROM quota.rate_buckets');
SELECT quota.assert_denied('caller denied direct read of quota.submissions',
  'SELECT count(*) FROM quota.submissions');
SELECT quota.assert_denied('caller denied direct read of quota.cycles',
  'SELECT count(*) FROM quota.cycles');
SELECT quota.assert_denied('caller denied direct read of quota.attempts',
  'SELECT count(*) FROM quota.attempts');
SELECT quota.assert_denied('caller denied direct read of quota.event_index',
  'SELECT count(*) FROM quota.event_index');
SELECT quota.assert_denied('caller denied direct read of quota.event_links',
  'SELECT count(*) FROM quota.event_links');
SELECT quota.assert_denied('caller denied direct read of quota.event_store',
  'SELECT count(*) FROM quota.event_store');
SELECT quota.assert_denied('caller denied direct read of quota.retired_scopes',
  'SELECT count(*) FROM quota.retired_scopes');
SELECT quota.assert_denied('caller denied direct read of quota.scope_recovery',
  'SELECT count(*) FROM quota.scope_recovery');
SELECT quota.assert_denied('caller denied direct read of quota.retention_state',
  'SELECT count(*) FROM quota.retention_state');
SELECT quota.assert_denied('caller denied direct read of quota.fixture_input',
  'SELECT count(*) FROM quota.fixture_input');
SELECT quota.assert_denied('caller denied direct read of quota.fixtures',
  'SELECT count(*) FROM quota.fixtures');
RESET ROLE;

-- Open one clean scope; only that scope becomes visible to the caller.
SELECT quota.assert_equal('caller-control setup opens alpha production', '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_mapping_alpha', 'production', ARRAY[1, 2], true)));
SET LOCAL ROLE quota_caller;
SELECT quota.assert_equal('caller reads two events in clean open alpha production scope',
  '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)));
SELECT quota.assert_equal('caller still sees zero in closed alpha test scope', '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'test', 1769817605000)));
SELECT quota.assert_equal('caller still sees zero in closed beta production scope', '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_beta', 'production', 1769817605000)));
SELECT quota.assert_equal('caller still sees zero in closed beta test scope', '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_beta', 'test', 1769817605000)));
RESET ROLE;

-- Open all four clean scopes; caller sees each scope's own two events only.
SELECT quota.assert_equal('caller-control setup opens alpha test', '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_mapping_alpha', 'test', ARRAY[1, 2], true)));
SELECT quota.assert_equal('caller-control setup opens beta production', '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_mapping_beta', 'production', ARRAY[1, 2], true)));
SELECT quota.assert_equal('caller-control setup opens beta test', '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_mapping_beta', 'test', ARRAY[1, 2], true)));
SET LOCAL ROLE quota_caller;
SELECT quota.assert_equal('caller reads two events in clean open alpha production scope',
  '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)));
SELECT quota.assert_equal('caller reads two events in clean open alpha test scope', '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'test', 1769817605000)));
SELECT quota.assert_equal('caller reads two events in clean open beta production scope', '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_beta', 'production', 1769817605000)));
SELECT quota.assert_equal('caller reads two events in clean open beta test scope', '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_beta', 'test', 1769817605000)));
SELECT quota.assert_equal('caller sees zero events for unknown scope', '0'::jsonb,
  to_jsonb(quota.visible_count('prj_missing', 'production', 1769817605000)));
SET LOCAL search_path = pg_temp;
SELECT quota.assert_equal('caller session search_path cannot redirect visible_count',
  '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)));
RESET search_path;
RESET ROLE;

-- Exact duplicate open scope rows fail closed for the caller while other scopes stay readable.
SAVEPOINT duplicate_open;
ALTER TABLE quota.scope_recovery DROP CONSTRAINT scope_recovery_pkey;
INSERT INTO quota.scope_recovery(project, environment, is_open, required_key_versions)
SELECT project, environment, is_open, required_key_versions
FROM quota.scope_recovery
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SET LOCAL ROLE quota_caller;
SELECT quota.assert_equal('caller sees zero events in duplicate open scope', '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)));
SELECT quota.assert_equal('caller still reads unaffected clean scope during duplicate', '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'test', 1769817605000)));
RESET ROLE;
ROLLBACK TO SAVEPOINT duplicate_open;

-- Mixed open/closed duplicate scope rows also fail closed for the caller.
SAVEPOINT duplicate_mixed;
ALTER TABLE quota.scope_recovery DROP CONSTRAINT scope_recovery_pkey;
INSERT INTO quota.scope_recovery(project, environment, is_open, required_key_versions)
SELECT project, environment, false, required_key_versions
FROM quota.scope_recovery
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SET LOCAL ROLE quota_caller;
SELECT quota.assert_equal('caller sees zero events in mixed-state duplicate scope', '0'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)));
SELECT quota.assert_equal('caller still reads unaffected clean scope during mixed duplicate',
  '2'::jsonb,
  to_jsonb(quota.visible_count('prj_mapping_beta', 'test', 1769817605000)));
RESET ROLE;
ROLLBACK TO SAVEPOINT duplicate_mixed;

ROLLBACK;
