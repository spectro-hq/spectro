\set ON_ERROR_STOP on

-- Four clean scopes across two projects and two environments. Each scope admits
-- two events (one UUID shared across every scope, one scope-unique UUID),
-- confirms and processes them, then closes for recovery checks.
SELECT quota.assert_equal('mapping alpha production admitted', '"owner"'::jsonb,
  quota.admit_fixture('mapping_alpha_prod', 'key_map_alpha_prod', '2026-01-10 00:00:00+00') -> 'status');
SELECT quota.assert_equal('mapping alpha test admitted', '"owner"'::jsonb,
  quota.admit_fixture('mapping_alpha_test', 'key_map_alpha_test', '2026-01-10 00:00:02+00') -> 'status');
SELECT quota.assert_equal('mapping beta production admitted', '"owner"'::jsonb,
  quota.admit_fixture('mapping_beta_prod', 'key_map_beta_prod', '2026-01-10 00:00:04+00') -> 'status');
SELECT quota.assert_equal('mapping beta test admitted', '"owner"'::jsonb,
  quota.admit_fixture('mapping_beta_test', 'key_map_beta_test', '2026-01-10 00:00:06+00') -> 'status');

SELECT quota.assert_equal('mapping alpha production confirmed', '"confirmed"'::jsonb,
  quota.complete_fixture('mapping_alpha_prod', 'ack', '2026-01-10 00:00:01+00') -> 'status');
SELECT quota.assert_equal('mapping alpha test confirmed', '"confirmed"'::jsonb,
  quota.complete_fixture('mapping_alpha_test', 'ack', '2026-01-10 00:00:03+00') -> 'status');
SELECT quota.assert_equal('mapping beta production confirmed', '"confirmed"'::jsonb,
  quota.complete_fixture('mapping_beta_prod', 'ack', '2026-01-10 00:00:05+00') -> 'status');
SELECT quota.assert_equal('mapping beta test confirmed', '"confirmed"'::jsonb,
  quota.complete_fixture('mapping_beta_test', 'ack', '2026-01-10 00:00:07+00') -> 'status');

SELECT quota.assert_equal('mapping alpha production processes two events', '{"processed": 2, "skipped": 0}'::jsonb,
  quota.processor_fixture('mapping_alpha_prod', 1768006800000));
SELECT quota.assert_equal('mapping alpha test processes two events', '{"processed": 2, "skipped": 0}'::jsonb,
  quota.processor_fixture('mapping_alpha_test', 1768006800000));
SELECT quota.assert_equal('mapping beta production processes two events', '{"processed": 2, "skipped": 0}'::jsonb,
  quota.processor_fixture('mapping_beta_prod', 1768006800000));
SELECT quota.assert_equal('mapping beta test processes two events', '{"processed": 2, "skipped": 0}'::jsonb,
  quota.processor_fixture('mapping_beta_test', 1768006800000));

-- Apply the authenticated current policy so every mapping scope starts closed
-- with the current revision floor and required digest-key versions.
SELECT quota.assert_equal('mapping recovery policy authenticated', '2'::jsonb,
  to_jsonb(quota.apply_recovery_policy(
    (SELECT doc -> 'currentPolicy' ->> 'text' FROM quota.fixture_input),
    (SELECT doc -> 'currentPolicy' ->> 'signature' FROM quota.fixture_input),
    'quota-prototype-public-policy-dummy', 2)));

SELECT quota.assert_equal('mapping scopes start closed for recovery', '4'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.scope_recovery
   WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta') AND NOT is_open));

SELECT quota.assert_equal('mapping scopes have eight identities', '8'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_index
   WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')));
SELECT quota.assert_equal('mapping scopes have eight links', '8'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_links
   WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')));
SELECT quota.assert_equal('mapping scopes have four confirmed cycles', '4'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.cycles
   WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta') AND state = 'confirmed'));
SELECT quota.assert_equal('mapping scopes have eight processed store rows', '8'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_store
   WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')));
SELECT quota.assert_equal('mapping alpha project usage aggregates both environments', '4'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_mapping_alpha' AND period_start = '2026-01-01 00:00:00+00'));
SELECT quota.assert_equal('mapping beta project usage aggregates both environments', '4'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_mapping_beta' AND period_start = '2026-01-01 00:00:00+00'));
SELECT quota.assert_equal('mapping shared UUID has four independent identities', '4'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_index
   WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
     AND event_id = quota.fixture_event_id('mapping_alpha_prod', 0)));
