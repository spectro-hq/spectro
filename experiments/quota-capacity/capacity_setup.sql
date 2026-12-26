\set ON_ERROR_STOP on

-- Synthetic capacity-measurement harness around the unchanged prototype schema,
-- admission, and recovery functions. Everything in schema "capacity" is test
-- harness state and is excluded from the quota-only backup archive.

CREATE SCHEMA capacity;
REVOKE ALL ON SCHEMA capacity FROM PUBLIC;

CREATE TABLE capacity.requests (
  request_id bigint PRIMARY KEY,
  request_key text NOT NULL UNIQUE,
  tenant text NOT NULL,
  project text NOT NULL,
  environment text NOT NULL,
  key_id text NOT NULL,
  submission_id text NOT NULL CHECK (submission_id ~ '^[0-9a-f]{64}$'),
  batch_digest_v1 text NOT NULL CHECK (batch_digest_v1 ~ '^[0-9a-f]{64}$'),
  batch_digest_v2 text NOT NULL CHECK (batch_digest_v2 ~ '^[0-9a-f]{64}$'),
  canonical_bytes bigint NOT NULL CHECK (canonical_bytes > 0 AND canonical_bytes <= 1048576),
  item_count integer NOT NULL CHECK (item_count > 0 AND item_count <= 100),
  lease_ms integer NOT NULL CHECK (lease_ms > 0),
  category text NOT NULL
);

CREATE TABLE capacity.request_events (
  request_id bigint NOT NULL REFERENCES capacity.requests ON DELETE RESTRICT,
  ordinal integer NOT NULL,
  event_id uuid NOT NULL,
  digest_v1 text NOT NULL CHECK (digest_v1 ~ '^[0-9a-f]{64}$'),
  digest_v2 text NOT NULL CHECK (digest_v2 ~ '^[0-9a-f]{64}$'),
  event_role text NOT NULL CHECK (event_role IN ('new', 'old')),
  source_request_id bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (request_id, ordinal)
);

CREATE TABLE capacity.operations (
  client_id integer NOT NULL,
  seq integer NOT NULL,
  op_kind text NOT NULL CHECK (op_kind IN (
    'admit', 'duplicate_ack', 'takeover',
    'finish_ack', 'finish_refused', 'finish_uncertain', 'expired_ack'
  )),
  request_id bigint NOT NULL DEFAULT 0,
  target_request_id bigint NOT NULL DEFAULT 0,
  now_ms bigint NOT NULL CHECK (now_ms > 0),
  expected_status text NOT NULL,
  is_warmup boolean NOT NULL,
  project text NOT NULL,
  environment text NOT NULL,
  PRIMARY KEY (client_id, seq)
);

CREATE TABLE capacity.lookup_ops (
  client_id integer NOT NULL,
  seq integer NOT NULL,
  source_request_id bigint NOT NULL REFERENCES capacity.requests ON DELETE RESTRICT,
  is_warmup boolean NOT NULL,
  project text NOT NULL,
  environment text NOT NULL,
  PRIMARY KEY (client_id, seq)
);

CREATE TABLE capacity.expectations (
  name text PRIMARY KEY,
  value jsonb NOT NULL
);

CREATE UNLOGGED TABLE capacity.outcomes (
  client_id integer NOT NULL,
  seq integer NOT NULL,
  op_kind text NOT NULL,
  request_id bigint NOT NULL,
  project text NOT NULL,
  environment text NOT NULL,
  expected_status text NOT NULL,
  actual_status text NOT NULL,
  op_now_ms bigint NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  duration_us bigint NOT NULL CHECK (duration_us >= 0),
  PRIMARY KEY (client_id, seq)
);

CREATE UNLOGGED TABLE capacity.progress (
  client_id integer PRIMARY KEY,
  next_seq integer NOT NULL DEFAULT 0
);

CREATE UNLOGGED TABLE capacity.lookup_progress (
  client_id integer PRIMARY KEY,
  next_seq integer NOT NULL DEFAULT 0
);

CREATE OR REPLACE FUNCTION capacity.assert_equal(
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

CREATE OR REPLACE FUNCTION capacity.lookup_check(
  p_project text,
  p_environment text,
  p_source_request_id bigint
) RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT count(*)::integer
  FROM capacity.request_events e
  JOIN quota.event_index i
    ON i.project = p_project
   AND i.environment = p_environment
   AND i.event_id = e.event_id
   AND i.digest = e.digest_v1
   AND i.first_ms IS NOT NULL
  WHERE e.request_id = p_source_request_id;
$$;

CREATE OR REPLACE FUNCTION capacity.resolve_finish_target(
  p_project text,
  p_environment text,
  p_submission_id text
) RETURNS TABLE(cycle_id bigint, fence bigint, attempt_token text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT c.cycle_id, c.fence, c.attempt_token
  FROM quota.cycles c
  JOIN quota.submissions s
    ON s.latest_cycle = c.cycle_id
   AND s.project = c.project
   AND s.environment = c.environment
   AND s.submission_id = c.submission_id
  WHERE s.project = p_project
    AND s.environment = p_environment
    AND s.submission_id = p_submission_id;
$$;

CREATE OR REPLACE FUNCTION capacity.run_next_op(p_client_id integer)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_seq integer;
  v_op capacity.operations%ROWTYPE;
  v_req capacity.requests%ROWTYPE;
  v_cycle_id bigint;
  v_fence bigint;
  v_attempt_token text;
  v_ids uuid[];
  v_digests jsonb[];
  v_batch jsonb;
  v_now timestamptz;
  v_result jsonb;
  v_status text;
  v_started timestamptz;
  v_finished timestamptz;
  v_duration_us bigint;
BEGIN
  IF p_client_id IS NULL OR p_client_id < 0 THEN
    RAISE EXCEPTION 'invalid_client';
  END IF;
  UPDATE capacity.progress
  SET next_seq = next_seq + 1
  WHERE client_id = p_client_id
  RETURNING next_seq - 1 INTO v_seq;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown_client:%', p_client_id;
  END IF;
  SELECT * INTO v_op
  FROM capacity.operations
  WHERE client_id = p_client_id AND seq = v_seq;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations_exhausted:%:%', p_client_id, v_seq;
  END IF;

  v_now := '1970-01-01 00:00:00+00'::timestamptz
    + ((v_op.now_ms / 1000)::text || ' seconds')::interval
    + ((v_op.now_ms % 1000)::text || ' milliseconds')::interval;

  IF v_op.op_kind IN ('admit', 'duplicate_ack', 'takeover') THEN
    SELECT * INTO v_req FROM capacity.requests WHERE request_id = v_op.request_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'unknown_request:%', v_op.request_id;
    END IF;
    SELECT
      array_agg(event_id ORDER BY ordinal),
      array_agg(jsonb_build_object('1', digest_v1, '2', digest_v2) ORDER BY ordinal)
    INTO v_ids, v_digests
    FROM capacity.request_events
    WHERE request_id = v_req.request_id;
    v_batch := jsonb_build_object('1', v_req.batch_digest_v1, '2', v_req.batch_digest_v2);
    v_started := clock_timestamp();
    v_result := quota.admit(
      v_req.key_id,
      v_req.project,
      v_req.environment,
      v_req.submission_id,
      v_batch,
      v_ids,
      v_digests,
      v_req.canonical_bytes,
      v_now,
      v_req.lease_ms,
      0
    );
    v_status := v_result ->> 'status';
  ELSIF v_op.op_kind IN ('finish_ack', 'finish_refused', 'finish_uncertain', 'expired_ack') THEN
    SELECT * INTO v_req FROM capacity.requests WHERE request_id = v_op.target_request_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'unknown_target_request:%', v_op.target_request_id;
    END IF;
    SELECT t.cycle_id, t.fence, t.attempt_token
      INTO v_cycle_id, v_fence, v_attempt_token
    FROM capacity.resolve_finish_target(
      v_req.project, v_req.environment, v_req.submission_id
    ) t;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'target_submission_missing:%', v_op.target_request_id;
    END IF;
    IF v_attempt_token IS NULL THEN
      RAISE EXCEPTION 'target_attempt_missing:%', v_op.target_request_id;
    END IF;
    v_started := clock_timestamp();
    v_result := quota.finish_attempt(
      v_cycle_id,
      v_fence,
      v_attempt_token,
      CASE
        WHEN v_op.op_kind IN ('finish_ack', 'expired_ack') THEN 'ack'
        WHEN v_op.op_kind = 'finish_refused' THEN 'refused'
        ELSE 'uncertain'
      END,
      v_now
    );
    v_status := v_result ->> 'status';
  ELSE
    RAISE EXCEPTION 'unknown_op_kind:%', v_op.op_kind;
  END IF;

  IF v_status IS DISTINCT FROM v_op.expected_status THEN
    RAISE EXCEPTION 'capacity_status_mismatch:client=%:seq=%:kind=%:expected=%:actual=%',
      p_client_id, v_seq, v_op.op_kind, v_op.expected_status, coalesce(v_status, '<null>');
  END IF;
  v_finished := clock_timestamp();
  v_duration_us := round(extract(epoch FROM (v_finished - v_started)) * 1000000)::bigint;

  INSERT INTO capacity.outcomes(
    client_id, seq, op_kind, request_id, project, environment,
    expected_status, actual_status, op_now_ms, started_at, finished_at, duration_us
  ) VALUES (
    p_client_id, v_seq, v_op.op_kind,
    CASE WHEN v_op.request_id > 0 THEN v_op.request_id ELSE v_op.target_request_id END,
    v_req.project, v_req.environment,
    v_op.expected_status, v_status, v_op.now_ms, v_started, v_finished, v_duration_us
  );
  RETURN jsonb_build_object('status', v_status, 'client', p_client_id, 'seq', v_seq);
END;
$$;

CREATE OR REPLACE FUNCTION capacity.run_next_lookup(p_client_id integer)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_seq integer;
  v_op capacity.lookup_ops%ROWTYPE;
  v_req capacity.requests%ROWTYPE;
  v_found integer;
BEGIN
  IF p_client_id IS NULL OR p_client_id < 0 THEN
    RAISE EXCEPTION 'invalid_client';
  END IF;
  UPDATE capacity.lookup_progress
  SET next_seq = next_seq + 1
  WHERE client_id = p_client_id
  RETURNING next_seq - 1 INTO v_seq;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown_client:%', p_client_id;
  END IF;
  SELECT * INTO v_op
  FROM capacity.lookup_ops
  WHERE client_id = p_client_id AND seq = v_seq;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lookup_exhausted:%:%', p_client_id, v_seq;
  END IF;
  SELECT * INTO v_req FROM capacity.requests WHERE request_id = v_op.source_request_id;
  v_found := capacity.lookup_check(v_req.project, v_req.environment, v_op.source_request_id);
  IF v_found <> v_req.item_count THEN
    RAISE EXCEPTION 'capacity_lookup_mismatch:client=%:seq=%:found=%:expected=%',
      p_client_id, v_seq, v_found, v_req.item_count;
  END IF;
  RETURN jsonb_build_object('status', 'matched', 'items', v_found);
END;
$$;

REVOKE ALL ON FUNCTION capacity.resolve_finish_target(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION capacity.run_next_op(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION capacity.run_next_lookup(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION capacity.lookup_check(text, text, bigint) FROM PUBLIC;

-- Prototype seed using the approved monthly inputs and a synthetic wide-burst
-- measurement profile so admission admission latency is not dominated by the
-- unapproved candidate-A burst limiter. No production burst value is selected.
INSERT INTO quota.retention_state(singleton, legacy_cutover_ms, recovery_floor_ms)
VALUES (true, 1767225600000, 0);

SELECT quota.add_policy('prj_capacity_alpha', 100000, 262144000);
SELECT quota.add_policy('prj_capacity_beta', 100000, 262144000);
SELECT quota.add_policy('prj_capacity_gamma', 100000, 262144000);
UPDATE quota.policies
SET key_event_capacity = 1000000,
    key_event_refill = 1000000,
    project_event_capacity = 1000000,
    project_event_refill = 1000000,
    key_byte_capacity = 1073741824,
    key_byte_refill = 1073741824,
    project_byte_capacity = 1073741824,
    project_byte_refill = 1073741824
WHERE project IN ('prj_capacity_alpha', 'prj_capacity_beta', 'prj_capacity_gamma');

SELECT quota.add_key('key_cap_alpha', 'prj_capacity_alpha', 'production');
SELECT quota.add_key('key_cap_beta', 'prj_capacity_beta', 'production');
SELECT quota.add_key('key_cap_gamma', 'prj_capacity_gamma', 'production');
UPDATE quota.scope_recovery SET is_open = true;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capacity_runner') THEN
    CREATE ROLE capacity_runner LOGIN;
  END IF;
END;
$$;
GRANT USAGE ON SCHEMA quota TO capacity_runner;
GRANT EXECUTE ON FUNCTION quota.admit(
  text, text, text, text, jsonb, uuid[], jsonb[], bigint, timestamptz, integer, integer
) TO capacity_runner;
GRANT EXECUTE ON FUNCTION quota.finish_attempt(bigint, bigint, text, text, timestamptz)
  TO capacity_runner;
GRANT USAGE ON SCHEMA capacity TO capacity_runner;
GRANT SELECT ON capacity.requests, capacity.request_events, capacity.operations,
  capacity.lookup_ops TO capacity_runner;
GRANT SELECT, UPDATE ON capacity.progress, capacity.lookup_progress TO capacity_runner;
GRANT INSERT ON capacity.outcomes TO capacity_runner;
GRANT EXECUTE ON FUNCTION capacity.resolve_finish_target(text, text, text) TO capacity_runner;
GRANT EXECUTE ON FUNCTION capacity.run_next_op(integer) TO capacity_runner;
GRANT EXECUTE ON FUNCTION capacity.run_next_lookup(integer) TO capacity_runner;
GRANT EXECUTE ON FUNCTION capacity.lookup_check(text, text, bigint) TO capacity_runner;
