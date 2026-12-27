\set ON_ERROR_STOP on

-- Restore permission and definer ACL controls. Run against the disposable
-- restored mapping database after fixtures.sql reload. Probe roles are created
-- inside rolled-back transactions and leave no persistent changes. All
-- SECURITY DEFINER functions must reject schema-usage-only roles; invoker
-- helpers remain bounded by table ACLs.

CREATE OR REPLACE FUNCTION public.assert_acl_equal(
  p_label text,
  p_expected jsonb,
  p_actual jsonb
) RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_expected IS DISTINCT FROM p_actual THEN
    RAISE EXCEPTION 'assertion % failed: expected %, got %', p_label, p_expected, p_actual;
  END IF;
  RETURN 'ok - ' || p_label;
END;
$$;

CREATE OR REPLACE FUNCTION public.assert_denied_acl(p_label text, p_sql text)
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

CREATE OR REPLACE FUNCTION public.probe_error(p_sql text)
RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    RETURN SQLSTATE || '|' || SQLERRM;
  END;
  RETURN '00000|<success>';
END;
$$;

SELECT (e ->> 'id') AS probe_event_id,
       (e -> 'digests')::text AS probe_event_digests,
       (item -> 'payload')::text AS probe_payload
FROM quota.fixtures f,
     jsonb_array_elements(f.events) e,
     jsonb_array_elements(f.envelope -> 'items') item
WHERE f.name = 'mapping_alpha_prod'
LIMIT 1
\gset

-- Raw ACL observation for the restored mapping database.
SELECT 'acl observation: ' || jsonb_build_object(
  'schema_public_usage', has_schema_privilege('public', 'quota', 'USAGE'),
  'schema_caller_usage', has_schema_privilege('quota_caller', 'quota', 'USAGE'),
  'public_execute_functions', coalesce((
    SELECT jsonb_agg(p.proname ORDER BY p.proname)
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'quota' AND has_function_privilege('public', p.oid, 'EXECUTE')
  ), '[]'::jsonb),
  'revoked_public_execute_functions', coalesce((
    SELECT jsonb_agg(p.proname ORDER BY p.proname)
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'quota' AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
  ), '[]'::jsonb)
)::text;

SELECT public.assert_acl_equal('quota schema is not usable by PUBLIC', 'false'::jsonb,
  to_jsonb(has_schema_privilege('public', 'quota', 'USAGE')));
SELECT public.assert_acl_equal(
  'PUBLIC execute is revoked on all SECURITY DEFINER functions',
  '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(p.proname ORDER BY p.proname), '[]'::jsonb)
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'quota' AND p.prosecdef
     AND has_function_privilege('public', p.oid, 'EXECUTE')));
SELECT public.assert_acl_equal(
  'PUBLIC execute is revoked on admit, admit_fixture, finish_attempt, processor_apply, processor_fixture, reconcile_ack and visible_count',
  '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(p.proname ORDER BY p.proname), '[]'::jsonb)
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'quota'
     AND p.proname IN ('admit', 'admit_fixture', 'finish_attempt', 'processor_apply', 'processor_fixture', 'reconcile_ack', 'visible_count')
     AND has_function_privilege('public', p.oid, 'EXECUTE')));
SELECT public.assert_acl_equal(
  'quota_caller retains explicit execute on all SECURITY DEFINER functions',
  '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(p.proname ORDER BY p.proname), '[]'::jsonb)
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'quota' AND p.prosecdef
     AND NOT has_function_privilege('quota_caller', p.oid, 'EXECUTE')));

-- An unauthorized role with no grants is denied on the restored database.
BEGIN;
CREATE ROLE quota_unauthorized NOLOGIN;
SELECT public.assert_acl_equal('unauthorized role has no schema usage', 'false'::jsonb,
  to_jsonb(has_schema_privilege('quota_unauthorized', 'quota', 'USAGE')));
SELECT public.assert_acl_equal('unauthorized role has no function grant beyond PUBLIC defaults', '0'::jsonb,
  (SELECT to_jsonb(count(*))
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'quota'
     AND has_function_privilege('quota_unauthorized', p.oid, 'EXECUTE')
     AND NOT has_function_privilege('public', p.oid, 'EXECUTE')));
SELECT public.assert_acl_equal('unauthorized role cannot execute the seven PUBLIC-revoked SECURITY DEFINER functions', '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(p.proname ORDER BY p.proname), '[]'::jsonb)
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'quota'
     AND p.proname IN ('admit', 'admit_fixture', 'finish_attempt', 'processor_apply', 'processor_fixture', 'reconcile_ack', 'visible_count')
     AND has_function_privilege('quota_unauthorized', p.oid, 'EXECUTE')));
SELECT public.assert_acl_equal('unauthorized role has no quota table privileges', '0'::jsonb,
  (SELECT to_jsonb(count(*))
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'quota' AND c.relkind IN ('r', 'p')
     AND (
       has_table_privilege('quota_unauthorized', c.oid, 'SELECT')
       OR has_table_privilege('quota_unauthorized', c.oid, 'INSERT')
       OR has_table_privilege('quota_unauthorized', c.oid, 'UPDATE')
       OR has_table_privilege('quota_unauthorized', c.oid, 'DELETE')
       OR has_table_privilege('quota_unauthorized', c.oid, 'TRUNCATE')
     )));
SET LOCAL ROLE quota_unauthorized;
SELECT public.assert_denied_acl('unauthorized role denied visible_count',
  $$SELECT quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)$$);
SELECT public.assert_denied_acl('unauthorized role denied processor_apply',
  $$SELECT quota.processor_apply('prj_mapping_alpha', 'production', ARRAY[]::uuid[], ARRAY[]::jsonb[], ARRAY[]::jsonb[], 1769817605000)$$);
SELECT public.assert_denied_acl('unauthorized role denied admit_fixture',
  $$SELECT quota.admit_fixture('mapping_alpha_prod', 'key_map_alpha_prod', '2026-01-10 01:00:00+00')$$);
SELECT public.assert_denied_acl('unauthorized role denied open_restored_scope',
  $$SELECT quota.open_restored_scope('prj_mapping_alpha', 'production', ARRAY[1, 2], true)$$);
SELECT public.assert_denied_acl('unauthorized role denied direct event_store read',
  $$SELECT count(*) FROM quota.event_store$$);
ROLLBACK;

-- Schema-usage-only role probe inside a transaction that rolls back. All
-- SECURITY DEFINER functions (including processor_apply and fixture helpers)
-- must reject the role before executing any body or mutating event_store.
BEGIN;
SELECT public.assert_acl_equal(
  'mapping scope opens cleanly for the permission mutation probe',
  '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_mapping_alpha', 'production', ARRAY[1, 2], true)));
CREATE TEMP TABLE permission_probe_store_before AS
SELECT to_jsonb(s) AS row_data
FROM quota.event_store s
WHERE s.project = 'prj_mapping_alpha' AND s.environment = 'production'
  AND s.event_id = quota.fixture_event_id('mapping_alpha_prod', 0);
CREATE ROLE quota_schema_probe NOLOGIN;
GRANT USAGE ON SCHEMA quota TO quota_schema_probe;
SET LOCAL ROLE quota_schema_probe;
SELECT public.assert_acl_equal(
  'schema-usage-only role denied visible_count because PUBLIC execute was revoked',
  '"42501|permission denied for function visible_count"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.visible_count('prj_mapping_alpha', 'production', 1769817605000)$$)));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied admit because PUBLIC execute was revoked',
  '"42501|permission denied for function admit"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.admit('key_map_alpha_prod', 'prj_mapping_alpha', 'production', repeat('a', 64), '{}'::jsonb, ARRAY[]::uuid[], ARRAY[]::jsonb[], 1, '2026-01-10 01:00:00+00')$$)));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied processor_apply before body execution',
  '"42501|permission denied for function processor_apply"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.processor_apply('prj_mapping_alpha', 'production', ARRAY[]::uuid[], ARRAY[]::jsonb[], ARRAY[]::jsonb[], 1769817605000)$$)));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied valid-argument processor_apply mutation',
  '"42501|permission denied for function processor_apply"'::jsonb,
  to_jsonb(public.probe_error(format(
    $q$SELECT quota.processor_apply('prj_mapping_alpha', 'production', ARRAY[%L::uuid], ARRAY[%L::jsonb], ARRAY[%L::jsonb], 1769817605000)$q$,
    :'probe_event_id', :'probe_event_digests', :'probe_payload'))));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied admit_fixture because PUBLIC execute was revoked',
  '"42501|permission denied for function admit_fixture"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.admit_fixture('mapping_alpha_prod', 'key_map_alpha_prod', '2026-01-10 01:00:00+00')$$)));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied processor_fixture because PUBLIC execute was revoked',
  '"42501|permission denied for function processor_fixture"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.processor_fixture('mapping_alpha_prod', 1769817605000)$$)));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied invoker complete_fixture by table ACL',
  '"42501|permission denied for table fixtures"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.complete_fixture('mapping_alpha_prod', 'ack', '2026-01-10 01:00:00+00')$$)));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied invoker open_restored_scope by table ACL',
  '"42501|permission denied for table scope_recovery"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.open_restored_scope('prj_mapping_alpha', 'production', ARRAY[1, 2], true)$$)));
RESET ROLE;
SELECT public.assert_acl_equal(
  'denied processor_apply attempt leaves open-scope event_store unchanged',
  (SELECT row_data FROM permission_probe_store_before),
  (SELECT to_jsonb(s) FROM quota.event_store s
   WHERE s.project = 'prj_mapping_alpha' AND s.environment = 'production'
     AND s.event_id = quota.fixture_event_id('mapping_alpha_prod', 0)));
ROLLBACK;

DROP FUNCTION public.probe_error(text);
DROP FUNCTION public.assert_denied_acl(text, text);
DROP FUNCTION public.assert_acl_equal(text, jsonb, jsonb);
