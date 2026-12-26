\set ON_ERROR_STOP on

INSERT INTO quota.retention_state(singleton, legacy_cutover_ms, recovery_floor_ms)
SELECT true, (doc ->> 'baseMs')::bigint, 0 FROM quota.fixture_input;

SELECT quota.add_policy('prj_mapping_alpha', 100000, 262144000);
SELECT quota.add_policy('prj_mapping_beta', 100000, 262144000);
SELECT quota.add_key('key_map_alpha_prod', 'prj_mapping_alpha', 'production');
SELECT quota.add_key('key_map_alpha_test', 'prj_mapping_alpha', 'test');
SELECT quota.add_key('key_map_beta_prod', 'prj_mapping_beta', 'production');
SELECT quota.add_key('key_map_beta_test', 'prj_mapping_beta', 'test');
UPDATE quota.scope_recovery SET is_open = true WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta');

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'quota_caller') THEN
    CREATE ROLE quota_caller NOLOGIN;
  END IF;
END;
$$;
GRANT USAGE ON SCHEMA quota TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.admit_fixture(text, text, timestamptz, integer, integer) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.admit(text, text, text, text, jsonb, uuid[], jsonb[], bigint, timestamptz, integer, integer) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.finish_attempt(bigint, bigint, text, text, timestamptz) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.reconcile_ack(bigint, timestamptz) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.processor_fixture(text, bigint) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.processor_apply(text, text, uuid[], jsonb[], jsonb[], bigint) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.visible_count(text, text, bigint) TO quota_caller;
