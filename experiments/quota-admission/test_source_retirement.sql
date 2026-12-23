\set ON_ERROR_STOP on

DO $$
DECLARE
  before_identities bigint;
  before_payloads bigint;
BEGIN
  SELECT count(*) INTO before_identities FROM quota.event_index WHERE project = 'prj_retire';
  SELECT count(*) INTO before_payloads FROM quota.event_store WHERE project = 'prj_retire';
  PERFORM quota.retire_scope('prj_retire', 'production', 2);
  PERFORM quota.assert_equal('source scope retirement preserves identity rows',
    to_jsonb(before_identities),
    (SELECT to_jsonb(count(*)) FROM quota.event_index WHERE project = 'prj_retire'));
  PERFORM quota.assert_equal('source erasure simulation preserves payload fixtures',
    to_jsonb(before_payloads),
    (SELECT to_jsonb(count(*)) FROM quota.event_store WHERE project = 'prj_retire'));
END;
$$;
SELECT quota.assert_equal('source retired scope has empty read projection', '0'::jsonb,
  to_jsonb(quota.visible_count('prj_retire', 'production', 1769817605000)));
SELECT quota.assert_equal('source retired scope denies later admission', '"scope_retired"'::jsonb,
  quota.admit_fixture('retire', 'key_retire', '2026-02-01 00:00:00+00') -> 'status');
SELECT quota.assert_equal('source retired scope denies replay', '"scope_retired"'::jsonb,
  quota.processor_fixture('retire', 1769817605000) -> 'status');
