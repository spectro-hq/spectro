\set ON_ERROR_STOP on

-- Restore permission and ACL observation controls. Run against the disposable
-- restored mapping database after fixtures.sql reload. Probe roles are created
-- inside rolled-back transactions; existing quota ACLs are only observed here,
-- not expanded or hardened. PUBLIC execute on other prototype functions is
-- reported explicitly as an out-of-scope ACL observation.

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
  'PUBLIC execute is revoked on admit, finish_attempt, reconcile_ack and visible_count',
  '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(p.proname ORDER BY p.proname), '[]'::jsonb)
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'quota'
     AND p.proname IN ('admit', 'finish_attempt', 'reconcile_ack', 'visible_count')
     AND has_function_privilege('public', p.oid, 'EXECUTE')));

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
SELECT public.assert_acl_equal('unauthorized role cannot execute the four PUBLIC-revoked functions', '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(p.proname ORDER BY p.proname), '[]'::jsonb)
   FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'quota'
     AND p.proname IN ('admit', 'finish_attempt', 'reconcile_ack', 'visible_count')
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

-- Out-of-scope ACL observation, reproduced in a transaction that rolls back:
-- a synthetic role with only schema USAGE (no function grant) is denied the
-- four functions whose PUBLIC execute was revoked, but reaches the body of
-- PUBLIC-executable SECURITY DEFINER processor_apply. No ACL is modified by
-- this probe; the role and schema grant disappear on ROLLBACK.
BEGIN;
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
  'observed exposure: schema-usage-only role reaches PUBLIC-executable SECURITY DEFINER processor_apply body',
  '"P0001|invalid processor fixture"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.processor_apply('prj_mapping_alpha', 'production', ARRAY[]::uuid[], ARRAY[]::jsonb[], ARRAY[]::jsonb[], 1769817605000)$$)));
SELECT public.assert_acl_equal(
  'schema-usage-only role denied invoker open_restored_scope by table ACL',
  '"42501|permission denied for table scope_recovery"'::jsonb,
  to_jsonb(public.probe_error($$SELECT quota.open_restored_scope('prj_mapping_alpha', 'production', ARRAY[1, 2], true)$$)));
ROLLBACK;

DROP FUNCTION public.probe_error(text);
DROP FUNCTION public.assert_denied_acl(text, text);
DROP FUNCTION public.assert_acl_equal(text, jsonb, jsonb);
