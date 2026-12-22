\set ON_ERROR_STOP on

SELECT quota.assert_equal('old backup has no newer retirement barrier', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.retired_scopes));
SELECT quota.assert_equal('restored reads remain closed before independent checks',
  '"recovery_closed"'::jsonb,
  quota.processor_fixture('history_reordered', 1769817605000) -> 'status');
SELECT quota.assert_equal('missing old key fails version-specific known answer', 'false'::jsonb,
  to_jsonb(quota.check_known_answer(1, :'known_v1_input', :'known_v1_tag', NULL)));
SELECT quota.assert_equal('wrong old key fails version-specific known answer', 'false'::jsonb,
  to_jsonb(quota.check_known_answer(1, :'known_v1_input', :'known_v1_tag', 'public-wrong-dummy')));
SELECT quota.assert_equal('new version known answer remains independently available', 'true'::jsonb,
  to_jsonb(quota.check_known_answer(2, :'known_v2_input', :'known_v2_tag', 'quota-prototype-public-dummy-v2')));
SELECT quota.assert_equal('missing old key quarantines dependent mixed-version scope',
  '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[2], true)));
SELECT quota.assert_equal('missing association manifest closes scope even with all keys',
  '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[1, 2], false)));

SELECT quota.assert_equal('independently authenticated current policy meets floor', '2'::jsonb,
  to_jsonb(quota.apply_recovery_policy(
    :'current_policy', :'current_signature', 'quota-prototype-public-policy-dummy', 2
  )));
SELECT quota.assert_equal('current independent barrier retires scope from old backup',
  '"retired"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_retire', 'production', ARRAY[1, 2], true)));
SELECT quota.assert_equal('retired restored scope cannot admit',
  '"scope_retired"'::jsonb,
  quota.admit_fixture('retire', 'key_retire', '2026-02-01 00:00:00+00') -> 'status');
SELECT quota.assert_equal('retired restored scope cannot process replay',
  '"scope_retired"'::jsonb,
  quota.processor_fixture('retire', 1769817605000) -> 'status');
SELECT quota.assert_equal('retired restored scope has no visible projection',
  '0'::jsonb, to_jsonb(quota.visible_count('prj_retire', 'production', 1769817605000)));
SELECT quota.assert_equal('retirement did not delete restored identity', '1'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_index WHERE project = 'prj_retire'));
SELECT quota.assert_equal('retirement did not delete restored payload fixture', '1'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_store WHERE project = 'prj_retire'));

SELECT quota.assert_equal('correct old key passes independent known answer', 'true'::jsonb,
  to_jsonb(quota.check_known_answer(1, :'known_v1_input', :'known_v1_tag', 'quota-prototype-public-dummy-v1')));
SELECT quota.assert_equal('correct new key passes independent known answer', 'true'::jsonb,
  to_jsonb(quota.check_known_answer(2, :'known_v2_input', :'known_v2_tag', 'quota-prototype-public-dummy-v2')));
SELECT quota.assert_equal('mixed-version scope reopens only after key and manifest checks',
  '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[1, 2], true)));
SELECT quota.assert_equal('version-two-only scope opens without unrelated old key dependency',
  '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_v2', 'production', ARRAY[2], true)));
SELECT quota.assert_equal('restore preserves expired backing rows without making them visible',
  '1'::jsonb, to_jsonb(quota.visible_count('prj_history', 'production', 1769817605000)));
SELECT quota.assert_equal('restore retains old, new and legacy physical fixtures', '3'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_store WHERE project = 'prj_history'));
SELECT quota.assert_equal('restored mixed replay still processes only unexpired new event',
  '{"processed": 1, "skipped": 1}'::jsonb,
  quota.processor_fixture('history_reordered', 1769817605000));
SELECT quota.assert_equal('restored old replay cannot renew first admission', '1767225600000'::jsonb,
  (SELECT to_jsonb(first_ms) FROM quota.event_index
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('history_old')));
SELECT quota.assert_equal('restored legacy zero remains zero', '0'::jsonb,
  (SELECT to_jsonb(first_ms) FROM quota.event_index
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('legacy')));

SELECT quota.assert_equal('restored ACK-loss cycle remains uncertain', '"uncertain"'::jsonb,
  (SELECT to_jsonb(state) FROM quota.cycles WHERE project = 'prj_fence'));
SELECT quota.assert_equal('restore keeps uncertain original-month charge', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_fence' AND period_start = '2026-01-01 00:00:00+00'));
SELECT quota.assert_equal('restore did not infer February release from absence', '0'::jsonb,
  (SELECT to_jsonb(coalesce(sum(reserved_events), 0)) FROM quota.project_usage
   WHERE project = 'prj_fence' AND period_start = '2026-02-01 00:00:00+00'));
SELECT quota.assert_equal('closed restored scope fails processing rather than auto-release',
  '"recovery_closed"'::jsonb,
  quota.processor_fixture('fence', 1769817605000) -> 'status');
SELECT quota.assert_equal('independent recovery floor matches current cutoff', '1769817600000'::jsonb,
  (SELECT to_jsonb(recovery_floor_ms) FROM quota.retention_state));
