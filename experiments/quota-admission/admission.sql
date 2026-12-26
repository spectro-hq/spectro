\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION quota.refill_bucket(
  p_scope_type text,
  p_scope_id text,
  p_resource text,
  p_capacity numeric,
  p_refill numeric,
  p_now timestamptz
) RETURNS numeric
LANGUAGE plpgsql
AS $$
DECLARE
  v_tokens numeric;
  v_refilled_at timestamptz;
BEGIN
  INSERT INTO quota.rate_buckets(scope_type, scope_id, resource, tokens, refilled_at)
  VALUES (p_scope_type, p_scope_id, p_resource, p_capacity, p_now)
  ON CONFLICT (scope_type, scope_id, resource) DO NOTHING;
  SELECT tokens, refilled_at INTO v_tokens, v_refilled_at
  FROM quota.rate_buckets
  WHERE scope_type = p_scope_type AND scope_id = p_scope_id AND resource = p_resource
  FOR UPDATE;
  v_tokens := least(
    p_capacity,
    v_tokens + greatest(0, extract(epoch FROM (p_now - v_refilled_at))) * p_refill
  );
  UPDATE quota.rate_buckets
  SET tokens = v_tokens, refilled_at = p_now
  WHERE scope_type = p_scope_type AND scope_id = p_scope_id AND resource = p_resource;
  RETURN v_tokens;
END;
$$;

CREATE OR REPLACE FUNCTION quota.admit(
  p_key_id text,
  p_project text,
  p_environment text,
  p_submission_id text,
  p_batch_digests jsonb,
  p_event_ids uuid[],
  p_event_digests jsonb[],
  p_canonical_bytes bigint,
  p_now timestamptz,
  p_lease_ms integer DEFAULT 60000,
  p_hold_ms integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_key quota.write_keys%ROWTYPE;
  v_policy quota.policies%ROWTYPE;
  v_submission quota.submissions%ROWTYPE;
  v_cycle quota.cycles%ROWTYPE;
  v_index quota.event_index%ROWTYPE;
  v_event_id uuid;
  v_ordinal integer;
  v_digest text;
  v_new_version integer;
  v_event_count integer;
  v_period timestamptz;
  v_candidate_ms bigint;
  v_token text;
  v_fence bigint;
  v_used_events bigint;
  v_used_bytes bigint;
  v_project_events numeric;
  v_project_bytes numeric;
  v_key_events numeric;
  v_key_bytes numeric;
  v_retry integer := 0;
  v_reset integer;
  v_scope text := 'project';
  v_window text := 'monthly';
  v_resource text := 'events';
  v_message text;
BEGIN
  v_event_count := coalesce(array_length(p_event_ids, 1), 0);
  IF v_event_count < 1 OR v_event_count > 100
    OR coalesce(array_length(p_event_digests, 1), 0) <> v_event_count
    OR p_canonical_bytes < 1 OR p_canonical_bytes > 1048576
    OR p_submission_id !~ '^[0-9a-f]{64}$'
    OR jsonb_typeof(p_batch_digests) <> 'object' THEN
    RAISE EXCEPTION 'invalid_fixture';
  END IF;
  -- A single envelope must name each event at most once. Repeated IDs would
  -- otherwise collide with the event-link key after the cycle is reserved;
  -- reject deterministically before any reservation or usage mutation.
  IF EXISTS (
    SELECT 1 FROM unnest(p_event_ids) AS ids(event_id)
    GROUP BY event_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'duplicate_event_id';
  END IF;

  SELECT * INTO v_key FROM quota.write_keys WHERE key_id = p_key_id FOR UPDATE;
  IF NOT FOUND OR NOT v_key.active OR v_key.project <> p_project OR v_key.environment <> p_environment THEN
    RAISE EXCEPTION 'permission_denied';
  END IF;
  SELECT * INTO v_policy FROM quota.policies WHERE project = p_project FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'permission_denied';
  END IF;
  IF EXISTS (
    SELECT 1 FROM quota.retired_scopes
    WHERE project = p_project AND environment = p_environment
  ) THEN
    RAISE EXCEPTION 'scope_retired';
  END IF;
  IF NOT (
    SELECT count(*) = 1 AND bool_and(is_open)
    FROM quota.scope_recovery
    WHERE project = p_project AND environment = p_environment
  ) THEN
    RAISE EXCEPTION 'recovery_closed';
  END IF;

  v_new_version := v_policy.current_digest_version;
  v_digest := p_batch_digests ->> v_new_version::text;
  IF v_digest IS NULL THEN
    RAISE EXCEPTION 'key_unavailable';
  END IF;
  INSERT INTO quota.submissions(
    project, environment, submission_id, batch_digest, digest_key_version
  ) VALUES (p_project, p_environment, p_submission_id, v_digest, v_new_version)
  ON CONFLICT (project, environment, submission_id) DO NOTHING;
  SELECT * INTO v_submission FROM quota.submissions
  WHERE project = p_project AND environment = p_environment
    AND submission_id = p_submission_id
  FOR UPDATE;
  v_digest := p_batch_digests ->> v_submission.digest_key_version::text;
  IF v_digest IS NULL THEN
    RAISE EXCEPTION 'key_unavailable';
  END IF;
  IF v_digest <> v_submission.batch_digest THEN
    RAISE EXCEPTION 'admission_conflict';
  END IF;

  IF v_submission.latest_cycle IS NOT NULL THEN
    SELECT * INTO v_cycle FROM quota.cycles WHERE cycle_id = v_submission.latest_cycle FOR UPDATE;
    IF v_cycle.state = 'confirmed' THEN
      RETURN jsonb_build_object('status', 'duplicate_success', 'cycle', v_cycle.cycle_id);
    END IF;
    IF v_cycle.state <> 'released' THEN
      IF v_cycle.attempt_token IS NOT NULL AND v_cycle.lease_expires_at > p_now THEN
        RETURN jsonb_build_object(
          'status', 'admission_in_progress',
          'cycle', v_cycle.cycle_id,
          'retry_after', greatest(1, ceil(extract(epoch FROM (v_cycle.lease_expires_at - p_now)))::integer)
        );
      END IF;

      UPDATE quota.attempts
      SET outcome = 'uncertain', updated_at = p_now
      WHERE cycle_id = v_cycle.cycle_id AND fence = v_cycle.fence AND outcome = 'publishing';
      v_fence := v_cycle.fence + 1;
      v_token := replace(gen_random_uuid()::text, '-', '');
      UPDATE quota.cycles
      SET state = 'uncertain', sticky_uncertainty = true, fence = v_fence,
          attempt_token = v_token, lease_expires_at = p_now + (p_lease_ms || ' milliseconds')::interval
      WHERE cycle_id = v_cycle.cycle_id;
      INSERT INTO quota.attempts(cycle_id, fence, attempt_token, outcome, updated_at)
      VALUES (v_cycle.cycle_id, v_fence, v_token, 'publishing', p_now);
      UPDATE quota.event_index i
      SET state = 'uncertain'
      FROM quota.event_links l
      WHERE l.cycle_id = v_cycle.cycle_id AND l.state = 'active'
        AND i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
        AND i.state IN ('pending', 'uncertain');
      RETURN jsonb_build_object(
        'status', 'owner', 'cycle', v_cycle.cycle_id, 'fence', v_fence, 'token', v_token,
        'candidate_ms', v_cycle.candidate_ms, 'period', quota.period_for(v_cycle.period_start)
      );
    END IF;
  END IF;

  v_period := quota.period_for(p_now);
  v_candidate_ms := floor(extract(epoch FROM p_now) * 1000)::bigint;
  INSERT INTO quota.project_usage(project, period_start)
  VALUES (p_project, v_period)
  ON CONFLICT (project, period_start) DO NOTHING;
  SELECT reserved_events, reserved_bytes INTO v_used_events, v_used_bytes
  FROM quota.project_usage WHERE project = p_project AND period_start = v_period FOR UPDATE;

  v_project_events := quota.refill_bucket(
    'project', p_project, 'events', v_policy.project_event_capacity,
    v_policy.project_event_refill, p_now
  );
  v_project_bytes := quota.refill_bucket(
    'project', p_project, 'bytes', v_policy.project_byte_capacity,
    v_policy.project_byte_refill, p_now
  );
  v_key_events := quota.refill_bucket(
    'key', p_key_id, 'events', v_policy.key_event_capacity,
    v_policy.key_event_refill, p_now
  );
  v_key_bytes := quota.refill_bucket(
    'key', p_key_id, 'bytes', v_policy.key_byte_capacity,
    v_policy.key_byte_refill, p_now
  );

  -- Compute the next UTC month boundary without session-timezone conversion;
  -- timestamptz + interval '1 month' shifts with the session TimeZone/DST.
  v_reset := greatest(1, ceil(extract(epoch FROM (
    ((v_period AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
  ) - p_now))::integer);
  IF v_used_events + v_event_count > v_policy.monthly_events THEN
    v_retry := v_reset;
    v_scope := 'project'; v_window := 'monthly'; v_resource := 'events';
  END IF;
  IF v_used_bytes + p_canonical_bytes > v_policy.monthly_bytes AND v_reset >= v_retry THEN
    v_retry := v_reset;
    v_scope := 'project'; v_window := 'monthly'; v_resource := 'bytes';
  END IF;
  IF v_project_events < v_event_count THEN
    v_reset := greatest(1, ceil((v_event_count - v_project_events) / v_policy.project_event_refill)::integer);
    IF v_reset >= v_retry THEN
      v_retry := v_reset; v_scope := 'project'; v_window := 'burst'; v_resource := 'events';
    END IF;
  END IF;
  IF v_project_bytes < p_canonical_bytes THEN
    v_reset := greatest(1, ceil((p_canonical_bytes - v_project_bytes) / v_policy.project_byte_refill)::integer);
    IF v_reset >= v_retry THEN
      v_retry := v_reset; v_scope := 'project'; v_window := 'burst'; v_resource := 'bytes';
    END IF;
  END IF;
  IF v_key_events < v_event_count THEN
    v_reset := greatest(1, ceil((v_event_count - v_key_events) / v_policy.key_event_refill)::integer);
    IF v_reset >= v_retry THEN
      v_retry := v_reset; v_scope := 'key'; v_window := 'burst'; v_resource := 'events';
    END IF;
  END IF;
  IF v_key_bytes < p_canonical_bytes THEN
    v_reset := greatest(1, ceil((p_canonical_bytes - v_key_bytes) / v_policy.key_byte_refill)::integer);
    IF v_reset >= v_retry THEN
      v_retry := v_reset; v_scope := 'key'; v_window := 'burst'; v_resource := 'bytes';
    END IF;
  END IF;
  IF v_retry > 0 THEN
    RAISE EXCEPTION 'rate_limited|%|%|%|%', v_retry, v_scope, v_window, v_resource;
  END IF;

  UPDATE quota.project_usage
  SET reserved_events = reserved_events + v_event_count,
      reserved_bytes = reserved_bytes + p_canonical_bytes
  WHERE project = p_project AND period_start = v_period;
  UPDATE quota.rate_buckets SET tokens = v_project_events - v_event_count
  WHERE scope_type = 'project' AND scope_id = p_project AND resource = 'events';
  UPDATE quota.rate_buckets SET tokens = v_project_bytes - p_canonical_bytes
  WHERE scope_type = 'project' AND scope_id = p_project AND resource = 'bytes';
  UPDATE quota.rate_buckets SET tokens = v_key_events - v_event_count
  WHERE scope_type = 'key' AND scope_id = p_key_id AND resource = 'events';
  UPDATE quota.rate_buckets SET tokens = v_key_bytes - p_canonical_bytes
  WHERE scope_type = 'key' AND scope_id = p_key_id AND resource = 'bytes';

  v_token := replace(gen_random_uuid()::text, '-', '');
  INSERT INTO quota.cycles(
    project, environment, submission_id, cycle_seq, period_start, candidate_ms,
    reserved_events, reserved_bytes, state, fence, attempt_token, lease_expires_at
  ) VALUES (
    p_project, p_environment, p_submission_id, v_submission.cycle_seq + 1, v_period,
    v_candidate_ms, v_event_count, p_canonical_bytes, 'publishing', 1, v_token,
    p_now + (p_lease_ms || ' milliseconds')::interval
  ) RETURNING * INTO v_cycle;
  UPDATE quota.submissions
  SET latest_cycle = v_cycle.cycle_id, cycle_seq = v_submission.cycle_seq + 1
  WHERE project = p_project AND environment = p_environment AND submission_id = p_submission_id;
  INSERT INTO quota.attempts(cycle_id, fence, attempt_token, outcome, updated_at)
  VALUES (v_cycle.cycle_id, 1, v_token, 'publishing', p_now);

  FOR v_event_id, v_ordinal IN
    SELECT event_id, ordinal FROM unnest(p_event_ids) WITH ORDINALITY AS u(event_id, ordinal)
    ORDER BY event_id
  LOOP
    v_digest := p_event_digests[v_ordinal] ->> v_new_version::text;
    IF v_digest IS NULL THEN
      RAISE EXCEPTION 'key_unavailable';
    END IF;
    INSERT INTO quota.event_index(
      project, environment, event_id, digest, digest_key_version, epoch, first_ms, state
    ) VALUES (
      p_project, p_environment, v_event_id, v_digest, v_new_version,
      v_cycle.cycle_id, v_candidate_ms, 'pending'
    ) ON CONFLICT (project, environment, event_id) DO NOTHING;
    SELECT * INTO v_index FROM quota.event_index
    WHERE project = p_project AND environment = p_environment AND event_id = v_event_id
    FOR UPDATE;
    v_digest := p_event_digests[v_ordinal] ->> v_index.digest_key_version::text;
    IF v_digest IS NULL THEN
      RAISE EXCEPTION 'key_unavailable';
    END IF;
    IF v_digest <> v_index.digest THEN
      RAISE EXCEPTION 'admission_conflict';
    END IF;
    IF v_index.state = 'released' OR v_index.first_ms IS NULL THEN
      IF v_index.tombstone THEN
        RAISE EXCEPTION 'admission_conflict';
      END IF;
      UPDATE quota.event_index
      SET digest = p_event_digests[v_ordinal] ->> v_new_version::text,
          digest_key_version = v_new_version, epoch = v_cycle.cycle_id,
          first_ms = v_candidate_ms, state = 'pending'
      WHERE project = p_project AND environment = p_environment AND event_id = v_event_id;
      v_index.epoch := v_cycle.cycle_id;
    END IF;
    INSERT INTO quota.event_links(project, environment, event_id, epoch, cycle_id)
    VALUES (p_project, p_environment, v_event_id, v_index.epoch, v_cycle.cycle_id);
  END LOOP;

  IF p_hold_ms > 0 THEN
    PERFORM pg_sleep(p_hold_ms / 1000.0);
  END IF;
  RETURN jsonb_build_object(
    'status', 'owner', 'cycle', v_cycle.cycle_id, 'fence', 1, 'token', v_token,
    'candidate_ms', v_candidate_ms, 'period', v_period
  );
EXCEPTION
  WHEN raise_exception THEN
    v_message := SQLERRM;
    IF v_message LIKE 'rate_limited|%' THEN
      RETURN jsonb_build_object(
        'status', 'rate_limited',
        'retry_after', split_part(v_message, '|', 2)::integer,
        'scope', split_part(v_message, '|', 3),
        'window', split_part(v_message, '|', 4),
        'resource', split_part(v_message, '|', 5)
      );
    END IF;
    IF v_message IN (
      'invalid_fixture', 'permission_denied', 'scope_retired', 'recovery_closed',
      'key_unavailable', 'admission_conflict', 'duplicate_event_id'
    ) THEN
      RETURN jsonb_build_object('status', v_message);
    END IF;
    RAISE;
END;
$$;

CREATE OR REPLACE FUNCTION quota.finish_attempt(
  p_cycle_id bigint,
  p_fence bigint,
  p_attempt_token text,
  p_outcome text,
  p_now timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_cycle quota.cycles%ROWTYPE;
  v_attempt quota.attempts%ROWTYPE;
  v_current boolean;
  v_rows integer;
BEGIN
  IF p_cycle_id IS NULL OR p_cycle_id <= 0 OR p_fence IS NULL OR p_fence <= 0
    OR p_attempt_token IS NULL OR p_attempt_token !~ '^[0-9a-f]{32}$'
    OR p_outcome IS NULL OR p_outcome NOT IN ('ack', 'refused', 'uncertain')
    OR p_now IS NULL THEN
    RAISE EXCEPTION 'invalid_callback';
  END IF;
  SELECT * INTO v_cycle FROM quota.cycles WHERE cycle_id = p_cycle_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown cycle'; END IF;
  SELECT * INTO v_attempt FROM quota.attempts
  WHERE cycle_id = p_cycle_id AND fence = p_fence FOR UPDATE;
  IF NOT FOUND OR p_attempt_token IS DISTINCT FROM v_attempt.attempt_token THEN
    RAISE EXCEPTION 'unknown attempt';
  END IF;

  -- Confirmed and released are monotonic terminals. Even contradictory replays
  -- cannot rewrite attempt evidence, accounting, identities, links, or leases.
  IF v_cycle.state = 'confirmed' THEN
    RETURN jsonb_build_object(
      'status', 'confirmed', 'cycle', p_cycle_id,
      'callback_ignored', p_outcome <> 'ack'
    );
  END IF;
  IF v_cycle.state = 'released' THEN
    RETURN jsonb_build_object(
      'status', 'released', 'cycle', p_cycle_id,
      'callback_ignored', p_outcome <> 'refused'
    );
  END IF;
  IF v_cycle.state NOT IN ('publishing', 'uncertain') THEN
    RAISE EXCEPTION 'invalid cycle state';
  END IF;

  v_current := v_cycle.fence = p_fence
    AND v_cycle.attempt_token IS NOT NULL
    AND v_cycle.attempt_token = p_attempt_token;

  IF NOT v_current THEN
    -- Lease takeover marks the prior attempt uncertain. Its first late result
    -- may add attempt-local evidence; later or contradictory replays are no-ops.
    IF v_attempt.outcome <> 'uncertain' THEN
      RETURN jsonb_build_object('status', 'callback_ignored', 'cycle', p_cycle_id);
    END IF;
    UPDATE quota.attempts
    SET outcome = 'stale_' || p_outcome,
        positive_evidence = positive_evidence OR p_outcome = 'ack', updated_at = p_now
    WHERE cycle_id = p_cycle_id AND fence = p_fence
      AND attempt_token = p_attempt_token AND outcome = 'uncertain';
    RETURN jsonb_build_object('status', 'stale_recorded', 'cycle', p_cycle_id);
  END IF;

  IF v_attempt.outcome <> 'publishing' THEN
    RETURN jsonb_build_object('status', 'callback_ignored', 'cycle', p_cycle_id);
  END IF;

  -- An expired owner may only make its own outcome uncertain. In particular,
  -- a late ACK is retained as evidence but cannot confirm shared state directly.
  IF v_cycle.lease_expires_at IS NULL OR v_cycle.lease_expires_at <= p_now THEN
    UPDATE quota.attempts
    SET outcome = 'stale_' || p_outcome,
        positive_evidence = positive_evidence OR p_outcome = 'ack', updated_at = p_now
    WHERE cycle_id = p_cycle_id AND fence = p_fence
      AND attempt_token = p_attempt_token AND outcome = 'publishing';
    UPDATE quota.cycles
    SET state = 'uncertain', sticky_uncertainty = true, attempt_token = NULL, lease_expires_at = NULL
    WHERE cycle_id = p_cycle_id AND fence = p_fence AND attempt_token = p_attempt_token
      AND state IN ('publishing', 'uncertain');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'fenced_cas_failed'; END IF;
    UPDATE quota.event_index i SET state = 'uncertain'
    FROM quota.event_links l
    WHERE l.cycle_id = p_cycle_id AND l.state = 'active'
      AND i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
      AND i.state <> 'confirmed';
    RETURN jsonb_build_object('status', 'uncertain', 'cycle', p_cycle_id);
  END IF;

  UPDATE quota.attempts
  SET outcome = p_outcome, positive_evidence = positive_evidence OR p_outcome = 'ack', updated_at = p_now
  WHERE cycle_id = p_cycle_id AND fence = p_fence
    AND attempt_token = p_attempt_token AND outcome = 'publishing';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'fenced_cas_failed'; END IF;

  IF p_outcome = 'ack' THEN
    UPDATE quota.cycles
    SET state = 'confirmed', positive_evidence = true, attempt_token = NULL, lease_expires_at = NULL
    WHERE cycle_id = p_cycle_id AND fence = p_fence AND attempt_token = p_attempt_token
      AND state IN ('publishing', 'uncertain');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'fenced_cas_failed'; END IF;
    UPDATE quota.event_index i SET state = 'confirmed'
    FROM quota.event_links l
    WHERE l.cycle_id = p_cycle_id AND l.state = 'active'
      AND i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id;
    RETURN jsonb_build_object('status', 'confirmed', 'cycle', p_cycle_id);
  END IF;

  IF p_outcome = 'uncertain' OR v_cycle.sticky_uncertainty OR v_cycle.positive_evidence OR EXISTS (
    SELECT 1 FROM quota.attempts
    WHERE cycle_id = p_cycle_id AND fence <> p_fence
      AND (positive_evidence OR outcome IN ('uncertain', 'stale_uncertain', 'stale_ack'))
  ) THEN
    UPDATE quota.cycles
    SET state = 'uncertain', sticky_uncertainty = true, attempt_token = NULL, lease_expires_at = NULL
    WHERE cycle_id = p_cycle_id AND fence = p_fence AND attempt_token = p_attempt_token
      AND state IN ('publishing', 'uncertain');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN RAISE EXCEPTION 'fenced_cas_failed'; END IF;
    UPDATE quota.event_index i SET state = 'uncertain'
    FROM quota.event_links l
    WHERE l.cycle_id = p_cycle_id AND l.state = 'active'
      AND i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
      AND i.state <> 'confirmed';
    RETURN jsonb_build_object('status', 'uncertain', 'cycle', p_cycle_id);
  END IF;

  -- Only a current, unexpired first attempt with no ambiguity can release.
  UPDATE quota.cycles
  SET state = 'released', attempt_token = NULL, lease_expires_at = NULL
  WHERE cycle_id = p_cycle_id AND fence = p_fence AND attempt_token = p_attempt_token
    AND state = 'publishing' AND NOT sticky_uncertainty AND NOT positive_evidence;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'fenced_cas_failed'; END IF;
  UPDATE quota.project_usage
  SET reserved_events = reserved_events - v_cycle.reserved_events,
      reserved_bytes = reserved_bytes - v_cycle.reserved_bytes
  WHERE project = v_cycle.project AND period_start = v_cycle.period_start;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'original usage period missing'; END IF;
  UPDATE quota.event_links SET state = 'released' WHERE cycle_id = p_cycle_id;
  UPDATE quota.event_index i
  SET state = 'released', first_ms = NULL
  WHERE (i.project, i.environment, i.event_id) IN (
    SELECT project, environment, event_id FROM quota.event_links WHERE cycle_id = p_cycle_id
  ) AND NOT i.tombstone AND NOT EXISTS (
    SELECT 1 FROM quota.event_links l JOIN quota.cycles c ON c.cycle_id = l.cycle_id
    WHERE l.project = i.project AND l.environment = i.environment AND l.event_id = i.event_id
      AND l.state = 'active' AND c.state IN ('publishing', 'uncertain', 'confirmed')
  );
  RETURN jsonb_build_object('status', 'released', 'cycle', p_cycle_id);
END;
$$;

CREATE OR REPLACE FUNCTION quota.reconcile_ack(p_cycle_id bigint, p_now timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_cycle quota.cycles%ROWTYPE;
  v_rows integer;
BEGIN
  IF p_cycle_id IS NULL OR p_cycle_id <= 0 OR p_now IS NULL THEN
    RAISE EXCEPTION 'invalid_reconciliation';
  END IF;
  SELECT * INTO v_cycle FROM quota.cycles WHERE cycle_id = p_cycle_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown cycle'; END IF;
  IF v_cycle.state = 'confirmed' THEN
    RETURN jsonb_build_object('status', 'confirmed', 'cycle', p_cycle_id, 'idempotent', true);
  END IF;
  IF v_cycle.state = 'released' THEN
    RETURN jsonb_build_object('status', 'released', 'cycle', p_cycle_id, 'callback_ignored', true);
  END IF;
  IF v_cycle.state NOT IN ('publishing', 'uncertain') THEN
    RAISE EXCEPTION 'invalid cycle state';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM quota.attempts WHERE cycle_id = p_cycle_id AND positive_evidence
  ) THEN
    RAISE EXCEPTION 'positive durable evidence required';
  END IF;
  UPDATE quota.cycles
  SET state = 'confirmed', positive_evidence = true, attempt_token = NULL, lease_expires_at = NULL
  WHERE cycle_id = p_cycle_id AND state IN ('publishing', 'uncertain');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN RAISE EXCEPTION 'reconciliation_cas_failed'; END IF;
  UPDATE quota.event_index i SET state = 'confirmed'
  FROM quota.event_links l
  WHERE l.cycle_id = p_cycle_id AND l.state = 'active'
    AND i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id;
  RETURN jsonb_build_object('status', 'confirmed', 'cycle', p_cycle_id);
END;
$$;

CREATE OR REPLACE FUNCTION quota.retire_scope(
  p_project text,
  p_environment text,
  p_revision bigint
) RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO quota.retired_scopes(project, environment, barrier_revision, reason)
  VALUES (p_project, p_environment, p_revision, 'erasure_simulation')
  ON CONFLICT (project, environment) DO UPDATE
  SET barrier_revision = greatest(quota.retired_scopes.barrier_revision, excluded.barrier_revision);
  UPDATE quota.scope_recovery SET is_open = false
  WHERE project = p_project AND environment = p_environment;
$$;

CREATE OR REPLACE FUNCTION quota.mark_tombstone(
  p_project text,
  p_environment text,
  p_event_id uuid,
  p_now_ms bigint
) RETURNS void
LANGUAGE sql
AS $$
  UPDATE quota.event_index SET tombstone = true, tombstone_ms = p_now_ms
  WHERE project = p_project AND environment = p_environment AND event_id = p_event_id;
$$;

REVOKE ALL ON FUNCTION quota.admit(text, text, text, text, jsonb, uuid[], jsonb[], bigint, timestamptz, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION quota.finish_attempt(bigint, bigint, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION quota.reconcile_ack(bigint, timestamptz) FROM PUBLIC;
