\set ON_ERROR_STOP on

SELECT quota.assert_equal('cross-project write key is denied',
  '"permission_denied"'::jsonb,
  quota.admit_fixture('auth', 'key_other', '2026-01-01 00:00:00+00') -> 'status');
SELECT quota.assert_equal('cross-environment write key is denied',
  '"permission_denied"'::jsonb,
  quota.admit_fixture('auth', 'key_shared_other_env', '2026-01-01 00:00:00+00') -> 'status');
UPDATE quota.write_keys SET active = false WHERE key_id = 'key_auth';
SELECT quota.assert_equal('revoked write key is denied inside reservation transaction',
  '"permission_denied"'::jsonb,
  quota.admit_fixture('auth', 'key_auth', '2026-01-01 00:00:00+00') -> 'status');
UPDATE quota.write_keys SET active = true WHERE key_id = 'key_auth';
SELECT quota.assert_equal('authorization failures consume no usage', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.project_usage WHERE project = 'prj_auth'));

SELECT quota.assert_equal('two-event envelope exceeds one-event monthly candidate atomically',
  '"rate_limited"'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-01-01 00:00:00+00') -> 'status');
SELECT quota.assert_equal('rejected envelope has no cycle', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.cycles WHERE project = 'prj_limits'));
SELECT quota.assert_equal('rejected envelope has no identity rows', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_index WHERE project = 'prj_limits'));
SELECT quota.assert_equal('rejected envelope has no partial usage', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.project_usage WHERE project = 'prj_limits'));
SELECT quota.assert_equal('processor fails closed for missing index',
  '"index_unavailable"'::jsonb,
  quota.processor_fixture('atomic_two', 1767225600000) -> 'status');
SELECT quota.assert_equal('missing index produces no event rows', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_store WHERE project = 'prj_limits'));

SELECT quota.admit_fixture('shared_prod', 'key_shared_prod', '2026-01-10 00:00:00+00') -> 'status' AS shared_prod;
SELECT quota.complete_fixture('shared_prod', 'ack', '2026-01-10 00:00:01+00') -> 'status';
SELECT quota.admit_fixture('shared_test', 'key_shared_test', '2026-01-10 00:00:02+00') -> 'status' AS shared_test;
SELECT quota.complete_fixture('shared_test', 'ack', '2026-01-10 00:00:03+00') -> 'status';
SELECT quota.assert_equal('same project aggregates production and test event items', '2'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_shared' AND period_start = '2026-01-01 00:00:00+00'));
SELECT quota.assert_equal('same project aggregates canonical bytes across environments',
  (SELECT to_jsonb(sum(canonical_bytes)) FROM quota.fixtures WHERE name IN ('shared_prod', 'shared_test')),
  (SELECT to_jsonb(reserved_bytes) FROM quota.project_usage
   WHERE project = 'prj_shared' AND period_start = '2026-01-01 00:00:00+00'));

SELECT quota.assert_equal('cross-tenant fixture deliberately uses the same UUID',
  to_jsonb(quota.fixture_event_id('tenant_alpha')),
  to_jsonb(quota.fixture_event_id('tenant_beta')));
SELECT quota.admit_fixture('tenant_alpha', 'key_alpha', '2026-01-10 00:00:00+00') -> 'status';
SELECT quota.admit_fixture('tenant_beta', 'key_beta', '2026-01-10 00:00:00+00') -> 'status';
SELECT quota.assert_equal('same UUID has independent tenant identities', '2'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_index WHERE event_id = quota.fixture_event_id('tenant_alpha')));
SELECT quota.assert_equal('tenant alpha has one event', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_tenant_alpha'));
SELECT quota.assert_equal('tenant beta has one event', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_tenant_beta'));

SELECT quota.admit_fixture('byte_first', 'key_bytes', '2026-01-10 00:00:00+00') -> 'status';
SELECT quota.complete_fixture('byte_first', 'ack', '2026-01-10 00:00:01+00') -> 'status';
SELECT quota.assert_equal('second envelope cannot exceed exact canonical byte budget',
  '"bytes"'::jsonb,
  quota.admit_fixture('byte_second', 'key_bytes', '2026-01-10 00:00:02+00') -> 'resource');
SELECT quota.assert_equal('byte rejection leaves exact prior byte charge',
  (SELECT to_jsonb(canonical_bytes) FROM quota.fixtures WHERE name = 'byte_first'),
  (SELECT to_jsonb(reserved_bytes) FROM quota.project_usage WHERE project = 'prj_bytes'));
SELECT quota.assert_equal('byte rejection creates no second reservation', '1'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.cycles WHERE project = 'prj_bytes'));

SELECT quota.admit_fixture('month_before', 'key_month', '2026-01-31 23:59:59.999+00') -> 'status';
SELECT quota.admit_fixture('month_after', 'key_month', '2026-02-01 00:00:00+00') -> 'status';
SELECT quota.assert_equal('last millisecond belongs to January UTC', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_month' AND period_start = '2026-01-01 00:00:00+00'));
SELECT quota.assert_equal('next millisecond belongs to February UTC', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_month' AND period_start = '2026-02-01 00:00:00+00'));

SELECT quota.assert_equal('full candidate-A buckets admit legal 100-item 1 MiB envelope',
  '"owner"'::jsonb,
  quota.admit_fixture('max_full', 'key_max_full', '2026-01-01 00:00:00+00') -> 'status');
SELECT quota.assert_equal('maximum envelope charges all 100 items', '100'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_max_full'));
SELECT quota.assert_equal('maximum envelope charges exactly 1 MiB', '1048576'::jsonb,
  (SELECT to_jsonb(reserved_bytes) FROM quota.project_usage WHERE project = 'prj_max_full'));
SELECT quota.complete_fixture('max_full', 'ack', '2026-01-01 00:00:01+00') -> 'status';

INSERT INTO quota.rate_buckets(scope_type, scope_id, resource, tokens, refilled_at)
VALUES
  ('project', 'prj_max_refill', 'events', 0, '2026-01-01 00:00:00+00'),
  ('project', 'prj_max_refill', 'bytes', 0, '2026-01-01 00:00:00+00'),
  ('key', 'key_max_refill', 'events', 0, '2026-01-01 00:00:00+00'),
  ('key', 'key_max_refill', 'bytes', 0, '2026-01-01 00:00:00+00');
SELECT quota.assert_equal('zero-token maximum envelope has finite five-second refill wait',
  '5'::jsonb,
  quota.admit_fixture('max_refill', 'key_max_refill', '2026-01-01 00:00:00+00') -> 'retry_after');
SELECT quota.assert_equal('zero-token rejection leaves no reservation', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.cycles WHERE project = 'prj_max_refill'));
SELECT quota.assert_equal('maximum legal envelope succeeds after finite refill',
  '"owner"'::jsonb,
  quota.admit_fixture('max_refill', 'key_max_refill', '2026-01-01 00:00:05+00') -> 'status');
SELECT quota.complete_fixture('max_refill', 'ack', '2026-01-01 00:00:06+00') -> 'status';
