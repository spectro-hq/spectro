-- Offline experiment helpers only. These functions adapt JSON parameters to
-- the PostgreSQL-only quota prototype in experiments/quota-admission. They are
-- not production schema, do not modify production code, and are restored only
-- inside fresh disposable offline databases.
\set ON_ERROR_STOP on

CREATE SCHEMA c3;

CREATE OR REPLACE FUNCTION c3.admit_fixture(
  p_key_id text,
  p_project text,
  p_environment text,
  p_submission_id text,
  p_batch_digests jsonb,
  p_events jsonb,
  p_canonical_bytes bigint,
  p_now timestamptz,
  p_lease_ms integer DEFAULT 60000,
  p_hold_ms integer DEFAULT 0
) RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT quota.admit(
    p_key_id, p_project, p_environment, p_submission_id, p_batch_digests,
    ARRAY(
      SELECT (entry.value ->> 'id')::uuid
      FROM jsonb_array_elements(p_events) WITH ORDINALITY AS entry(value, ord)
      ORDER BY entry.ord
    ),
    ARRAY(
      SELECT entry.value -> 'digests'
      FROM jsonb_array_elements(p_events) WITH ORDINALITY AS entry(value, ord)
      ORDER BY entry.ord
    ),
    p_canonical_bytes, p_now, p_lease_ms, p_hold_ms
  );
$$;

CREATE OR REPLACE FUNCTION c3.processor_safe(
  p_project text,
  p_environment text,
  p_events jsonb,
  p_now_ms bigint
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN quota.processor_apply(
    p_project, p_environment,
    ARRAY(
      SELECT (entry.value ->> 'id')::uuid
      FROM jsonb_array_elements(p_events) WITH ORDINALITY AS entry(value, ord)
      ORDER BY entry.ord
    ),
    ARRAY(
      SELECT entry.value -> 'digests'
      FROM jsonb_array_elements(p_events) WITH ORDINALITY AS entry(value, ord)
      ORDER BY entry.ord
    ),
    ARRAY(
      SELECT entry.value -> 'event'
      FROM jsonb_array_elements(p_events) WITH ORDINALITY AS entry(value, ord)
      ORDER BY entry.ord
    ),
    p_now_ms
  );
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM IN (
    'scope_retired', 'recovery_closed', 'index_unavailable',
    'admission_conflict', 'key_unavailable'
  ) THEN
    RETURN jsonb_build_object('status', SQLERRM);
  END IF;
  RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION c3.open_restored_scope(
  p_project text,
  p_environment text,
  p_available_versions jsonb,
  p_manifest_matches boolean,
  p_expected_manifest text DEFAULT NULL
) RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT quota.open_restored_scope(
    p_project, p_environment,
    ARRAY(SELECT value::integer FROM jsonb_array_elements_text(p_available_versions)),
    p_manifest_matches, p_expected_manifest
  );
$$;

CREATE OR REPLACE FUNCTION c3.visible_count(
  p_project text,
  p_environment text,
  p_now_ms bigint
) RETURNS bigint
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT quota.visible_count(p_project, p_environment, p_now_ms);
$$;
