\set ON_ERROR_STOP on

CREATE TABLE quota.fixture_input(doc jsonb);
\copy quota.fixture_input FROM 'fixtures.json' WITH (FORMAT csv, DELIMITER E'\t', QUOTE '~')

CREATE TABLE quota.fixtures AS
SELECT f ->> 'name' AS name,
  f ->> 'project' AS project,
  f ->> 'environment' AS environment,
  f ->> 'submissionId' AS submission_id,
  f -> 'batchDigests' AS batch_digests,
  (f ->> 'canonicalBytes')::bigint AS canonical_bytes,
  f -> 'events' AS events,
  f -> 'envelope' AS envelope
FROM quota.fixture_input, jsonb_array_elements(doc -> 'fixtures') f;
ALTER TABLE quota.fixtures ADD PRIMARY KEY(name);

CREATE OR REPLACE FUNCTION quota.admit_fixture(
  p_name text,
  p_key_id text,
  p_now timestamptz,
  p_lease_ms integer DEFAULT 60000,
  p_hold_ms integer DEFAULT 0
) RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT quota.admit(
    p_key_id, f.project, f.environment, f.submission_id, f.batch_digests,
    ARRAY(SELECT (event ->> 'id')::uuid FROM jsonb_array_elements(f.events) event),
    ARRAY(SELECT event -> 'digests' FROM jsonb_array_elements(f.events) event),
    f.canonical_bytes, p_now, p_lease_ms, p_hold_ms
  ) FROM quota.fixtures f WHERE f.name = p_name;
$$;

CREATE OR REPLACE FUNCTION quota.complete_fixture(
  p_name text,
  p_outcome text,
  p_now timestamptz
) RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT quota.finish_attempt(c.cycle_id, c.fence, c.attempt_token, p_outcome, p_now)
  FROM quota.fixtures f
  JOIN quota.submissions s ON s.project = f.project AND s.environment = f.environment
    AND s.submission_id = f.submission_id
  JOIN quota.cycles c ON c.cycle_id = s.latest_cycle
  WHERE f.name = p_name;
$$;

CREATE OR REPLACE FUNCTION quota.processor_fixture(p_name text, p_now_ms bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  f quota.fixtures%ROWTYPE;
BEGIN
  SELECT * INTO f FROM quota.fixtures WHERE name = p_name;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown fixture'; END IF;
  RETURN quota.processor_apply(
    f.project, f.environment,
    ARRAY(SELECT (event ->> 'id')::uuid FROM jsonb_array_elements(f.events) event),
    ARRAY(SELECT event -> 'digests' FROM jsonb_array_elements(f.events) event),
    ARRAY(SELECT item -> 'payload' FROM jsonb_array_elements(f.envelope -> 'items') item),
    p_now_ms
  );
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM IN ('scope_retired', 'recovery_closed', 'index_unavailable', 'admission_conflict', 'key_unavailable') THEN
    RETURN jsonb_build_object('status', SQLERRM);
  END IF;
  RAISE;
END;
$$;

REVOKE ALL ON FUNCTION quota.admit_fixture(text, text, timestamptz, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION quota.processor_fixture(text, bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION quota.fixture_event_id(p_name text, p_index integer DEFAULT 0)
RETURNS uuid
LANGUAGE sql
AS $$
  SELECT (jsonb_array_elements(events) ->> 'id')::uuid
  FROM quota.fixtures WHERE name = p_name
  LIMIT 1 OFFSET p_index;
$$;
