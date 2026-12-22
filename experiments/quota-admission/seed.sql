\set ON_ERROR_STOP on

INSERT INTO quota.retention_state(singleton, legacy_cutover_ms, recovery_floor_ms)
SELECT true, (doc ->> 'baseMs')::bigint, 0 FROM quota.fixture_input;

SELECT quota.add_policy('prj_race', 100000, 262144000);
SELECT quota.add_policy('prj_atomic', 4, 262144000);
SELECT quota.add_policy('prj_shared', 100000, 262144000);
SELECT quota.add_policy('prj_month', 100000, 262144000);
SELECT quota.add_policy('prj_tenant_alpha', 100000, 262144000);
SELECT quota.add_policy('prj_tenant_beta', 100000, 262144000);
SELECT quota.add_policy('prj_bytes', 100000, (
  SELECT canonical_bytes FROM quota.fixtures WHERE name = 'byte_first'
));
SELECT quota.add_policy('prj_limits', 1, 262144000);
SELECT quota.add_policy('prj_auth', 100000, 262144000);
SELECT quota.add_policy('prj_other', 100000, 262144000);
SELECT quota.add_policy('prj_fence', 100000, 262144000);
SELECT quota.add_policy('prj_reconcile', 100000, 262144000);
SELECT quota.add_policy('prj_release', 100000, 262144000);
SELECT quota.add_policy('prj_history', 100000, 262144000);
SELECT quota.add_policy('prj_retire', 100000, 262144000);
SELECT quota.add_policy('prj_v2', 100000, 262144000, 2);
SELECT quota.add_policy('prj_max_full', 100000, 262144000);
SELECT quota.add_policy('prj_max_refill', 100000, 262144000);

SELECT quota.add_key('key_race', 'prj_race', 'production');
SELECT quota.add_key('key_atomic', 'prj_atomic', 'production');
SELECT quota.add_key('key_shared_prod', 'prj_shared', 'production');
SELECT quota.add_key('key_shared_test', 'prj_shared', 'test');
SELECT quota.add_key('key_month', 'prj_month', 'production');
SELECT quota.add_key('key_alpha', 'prj_tenant_alpha', 'production');
SELECT quota.add_key('key_beta', 'prj_tenant_beta', 'production');
SELECT quota.add_key('key_bytes', 'prj_bytes', 'production');
SELECT quota.add_key('key_limits', 'prj_limits', 'production');
SELECT quota.add_key('key_auth', 'prj_auth', 'production');
SELECT quota.add_key('key_other', 'prj_other', 'production');
SELECT quota.add_key('key_shared_other_env', 'prj_auth', 'test');
SELECT quota.add_key('key_fence', 'prj_fence', 'production');
SELECT quota.add_key('key_reconcile', 'prj_reconcile', 'production');
SELECT quota.add_key('key_release', 'prj_release', 'production');
SELECT quota.add_key('key_history', 'prj_history', 'production');
SELECT quota.add_key('key_retire', 'prj_retire', 'production');
SELECT quota.add_key('key_v2', 'prj_v2', 'production');
SELECT quota.add_key('key_max_full', 'prj_max_full', 'test');
SELECT quota.add_key('key_max_refill', 'prj_max_refill', 'test');
UPDATE quota.scope_recovery SET is_open = true;

CREATE ROLE quota_caller NOLOGIN;
GRANT USAGE ON SCHEMA quota TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.admit_fixture(text, text, timestamptz, integer, integer) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.admit(text, text, text, text, jsonb, uuid[], jsonb[], bigint, timestamptz, integer, integer) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.finish_attempt(bigint, bigint, text, text, timestamptz) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.reconcile_ack(bigint, timestamptz) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.processor_fixture(text, bigint) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.processor_apply(text, text, uuid[], jsonb[], jsonb[], bigint) TO quota_caller;
GRANT EXECUTE ON FUNCTION quota.visible_count(text, text, bigint) TO quota_caller;

SELECT quota.assert_equal('protocol maximum envelope is exactly 1 MiB',
  '1048576'::jsonb, doc -> 'protocolControls' -> 'maximumEnvelopeBytes') FROM quota.fixture_input;
SELECT quota.assert_equal('101 items fail schema',
  'true'::jsonb, doc -> 'protocolControls' -> 'oneHundredOneItemsFailsSchema') FROM quota.fixture_input;
SELECT quota.assert_equal('oversize byte control remains schema-valid',
  'true'::jsonb, doc -> 'protocolControls' -> 'oversizedEnvelopePassesSchema') FROM quota.fixture_input;
