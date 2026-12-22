\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION quota.recovery_snapshot()
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'retention', (SELECT jsonb_agg(to_jsonb(r)) FROM quota.retention_state r),
    'retired', coalesce((
      SELECT jsonb_agg(to_jsonb(r) ORDER BY project, environment) FROM quota.retired_scopes r
    ), '[]'::jsonb),
    'scopes', coalesce((
      SELECT jsonb_agg(to_jsonb(s) ORDER BY project, environment) FROM quota.scope_recovery s
    ), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION quota.assert_policy_rejected(
  p_label text,
  p_policy text,
  p_signature text,
  p_key text,
  p_minimum bigint
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  failed boolean := false;
BEGIN
  BEGIN
    PERFORM quota.apply_recovery_policy(p_policy, p_signature, p_key, p_minimum);
  EXCEPTION WHEN OTHERS THEN
    failed := true;
  END;
  IF NOT failed THEN
    RAISE EXCEPTION 'assertion % failed: invalid recovery policy was accepted', p_label;
  END IF;
  RETURN 'ok - ' || p_label;
END;
$$;

CREATE OR REPLACE FUNCTION quota.assert_policy_document_rejected(
  p_label text,
  p_policy jsonb
) RETURNS text
LANGUAGE sql
AS $$
  SELECT quota.assert_policy_rejected(
    p_label, p_policy::text,
    encode(public.hmac(p_policy::text, 'quota-prototype-public-policy-dummy', 'sha256'), 'hex'),
    'quota-prototype-public-policy-dummy', 2
  );
$$;

SELECT quota.assert_equal('NULL known-answer version fails closed', 'false'::jsonb,
  to_jsonb(quota.check_known_answer(NULL, 'input', repeat('0', 64), 'key')));
SELECT quota.assert_equal('empty known-answer input fails closed', 'false'::jsonb,
  to_jsonb(quota.check_known_answer(1, '', repeat('0', 64), 'key')));
SELECT quota.assert_equal('NULL known-answer expected tag fails closed', 'false'::jsonb,
  to_jsonb(quota.check_known_answer(1, 'input', NULL, 'key')));
SELECT quota.assert_equal('empty supplied key fails closed', 'false'::jsonb,
  to_jsonb(quota.check_known_answer(1, 'input', repeat('0', 64), '')));

CREATE TEMP TABLE recovery_policy_input(current_text text, current_signature text);
INSERT INTO recovery_policy_input VALUES (:'current_policy', :'current_signature');

DO $$
DECLARE
  before jsonb := quota.recovery_snapshot();
  current_text text;
  current_signature text;
BEGIN
  SELECT input.current_text, input.current_signature INTO current_text, current_signature
  FROM recovery_policy_input input;
  PERFORM quota.assert_policy_rejected('NULL policy text', NULL, NULL,
    'quota-prototype-public-policy-dummy', 2);
  PERFORM quota.assert_policy_rejected('empty policy text and signature', '', '',
    'quota-prototype-public-policy-dummy', 2);
  PERFORM quota.assert_policy_rejected('NULL policy signature', current_text, NULL,
    'quota-prototype-public-policy-dummy', 2);
  PERFORM quota.assert_policy_rejected('empty policy signature', current_text, '',
    'quota-prototype-public-policy-dummy', 2);
  PERFORM quota.assert_policy_rejected('NULL policy key', current_text, current_signature, NULL, 2);
  PERFORM quota.assert_policy_rejected('empty policy key', current_text, current_signature, '', 2);
  PERFORM quota.assert_policy_rejected('NULL minimum revision', current_text, current_signature,
    'quota-prototype-public-policy-dummy', NULL);
  PERFORM quota.assert_policy_rejected('zero minimum revision', current_text, current_signature,
    'quota-prototype-public-policy-dummy', 0);
  PERFORM quota.assert_policy_document_rejected('missing policy revision', jsonb_build_object(
    'recoveryFloorMs', 0, 'requiredKeyVersions', jsonb_build_array(1), 'retired', jsonb_build_array()
  ));
  PERFORM quota.assert_policy_document_rejected('empty policy revision', jsonb_build_object(
    'revision', '', 'recoveryFloorMs', 0, 'requiredKeyVersions', jsonb_build_array(1), 'retired', jsonb_build_array()
  ));
  PERFORM quota.assert_policy_document_rejected('NULL recovery floor', jsonb_build_object(
    'revision', 2, 'recoveryFloorMs', NULL, 'requiredKeyVersions', jsonb_build_array(1), 'retired', jsonb_build_array()
  ));
  PERFORM quota.assert_policy_document_rejected('empty recovery floor', jsonb_build_object(
    'revision', 2, 'recoveryFloorMs', '', 'requiredKeyVersions', jsonb_build_array(1), 'retired', jsonb_build_array()
  ));
  PERFORM quota.assert_policy_document_rejected('negative recovery floor', jsonb_build_object(
    'revision', 2, 'recoveryFloorMs', -1, 'requiredKeyVersions', jsonb_build_array(1), 'retired', jsonb_build_array()
  ));
  PERFORM quota.assert_policy_document_rejected('empty required key versions', jsonb_build_object(
    'revision', 2, 'recoveryFloorMs', 0, 'requiredKeyVersions', jsonb_build_array(), 'retired', jsonb_build_array()
  ));
  PERFORM quota.assert_policy_document_rejected('NULL required key version', jsonb_build_object(
    'revision', 2, 'recoveryFloorMs', 0, 'requiredKeyVersions', jsonb_build_array(1, NULL), 'retired', jsonb_build_array()
  ));
  PERFORM quota.assert_policy_document_rejected('invalid retired scope entry', jsonb_build_object(
    'revision', 2, 'recoveryFloorMs', 0, 'requiredKeyVersions', jsonb_build_array(1),
    'retired', jsonb_build_array(NULL)
  ));
  PERFORM quota.assert_equal('invalid policy controls leave recovery state untouched',
    before, quota.recovery_snapshot());
END;
$$;

SELECT quota.assert_equal('valid keys cannot bypass an unverified recovery policy',
  '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[1, 2], true)));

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
SELECT quota.assert_equal('NULL manifest decision fails closed', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[1, 2], NULL)));
SELECT quota.assert_equal('NULL available versions fail closed', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', NULL, true)));
SELECT quota.assert_equal('NULL element in available versions fails closed', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[2, NULL], true)));
SELECT quota.assert_equal('empty available versions fail closed', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[]::integer[], true)));
SELECT quota.assert_equal('invalid zero key version fails closed', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[0, 1, 2], true)));
SELECT quota.assert_equal('duplicate available versions fail closed', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[1, 1, 2], true)));
SELECT quota.assert_equal('unknown key version outside authenticated policy fails closed', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_history', 'production', ARRAY[1, 2, 3], true)));
SELECT quota.assert_equal('nonexistent scope cannot be opened', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_missing', 'production', ARRAY[1, 2], true)));
SELECT quota.assert_equal('scope without identity or submission dependencies stays quarantined', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_auth', 'production', ARRAY[1, 2], true)));
SELECT quota.assert_equal('NULL project scope cannot be opened', '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope(NULL, 'production', ARRAY[1, 2], true)));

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

BEGIN;
UPDATE quota.submissions SET digest_key_version = 1 WHERE project = 'prj_v2';
SELECT quota.assert_equal('old submission key version is required even for a version-two identity',
  '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_v2', 'production', ARRAY[2], true)));
SELECT quota.assert_equal('mixed submission and identity versions open only with both keys',
  '"open"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_v2', 'production', ARRAY[1, 2], true)));
ROLLBACK;

BEGIN;
UPDATE quota.cycles SET reserved_events = 2 WHERE project = 'prj_v2';
SELECT quota.assert_equal('incomplete cycle-link dependencies close despite a claimed valid manifest',
  '"quarantined"'::jsonb,
  to_jsonb(quota.open_restored_scope('prj_v2', 'production', ARRAY[2], true)));
ROLLBACK;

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
