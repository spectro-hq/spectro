-- ADR-067 bounded default-off PR 3: fenced publish ownership, attempt evidence,
-- reconciliation functions, and read-only processor event-admission lookup.
-- Purely additive over migration 012. Every live activation switch remains `off`
-- and this migration does not modify quota.service_switches, add logical expiry,
-- physical deletion, retention TTL, or self-serve registration.
--
-- Lock order (deterministic across all quota functions):
--   quota.admit:
--     1. shared write-key serialization (advisory lock keyed by write key ID)
--     2. policy row (FOR SHARE)
--     3. submission row (ON CONFLICT insert + FOR UPDATE)
--     4. existing reservation row (FOR UPDATE)
--     5. (new cycle / released retry) project monthly usage period (FOR UPDATE),
--        project event/byte buckets, key event/byte buckets
--     6. event admission index rows in ascending UUID order
--   quota.finish_attempt:
--     1. reservation row (FOR UPDATE)
--     2. attempt row (FOR UPDATE)
--     3. (on release) project monthly usage period (FOR UPDATE)
--     4. event admission index rows in ascending UUID order
--   quota.reconcile_ack / quota.operator_release:
--     1. reservation row (FOR UPDATE)
--     2. attempt rows (FOR UPDATE)
--     3. (on operator release) project monthly usage period (FOR UPDATE)
--     4. event admission index rows in ascending UUID order

DO $role_setup$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_reconciler') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_roles
      WHERE rolname = current_user
        AND (rolsuper OR rolcreaterole)
    ) THEN
      RAISE EXCEPTION
        'Missing role spectro_quota_reconciler: run infra/staging/postgres-quota-preflight.sh as the PostgreSQL admin role before applying migration 013';
    END IF;
    CREATE ROLE spectro_quota_reconciler
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN (
      'spectro_quota_owner', 'spectro_quota_reserver',
      'spectro_quota_processor', 'spectro_quota_reader',
      'spectro_quota_reconciler'
    )
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Unexpected privileges on a quota role';
  END IF;
END
$role_setup$;

SET ROLE spectro_quota_owner;

ALTER TABLE quota.admission_reservations
  ALTER COLUMN candidate_ms DROP NOT NULL,
  ADD COLUMN attempt_token text
    CHECK (attempt_token IS NULL OR attempt_token ~ '^[0-9a-f]{32}$'),
  ADD COLUMN lease_expires_at timestamptz,
  ADD COLUMN positive_evidence boolean NOT NULL DEFAULT false,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE quota.admission_reservations
  ADD CONSTRAINT admission_reservations_candidate_ms_state_chk
    CHECK (
      (state = 'released' AND candidate_ms IS NULL)
      OR (state <> 'released' AND candidate_ms IS NOT NULL AND candidate_ms >= 0)
    ),
  ADD CONSTRAINT admission_reservations_lease_state_chk
    CHECK (
      (attempt_token IS NULL AND lease_expires_at IS NULL)
      OR (
        attempt_token IS NOT NULL
        AND lease_expires_at IS NOT NULL
        AND state IN ('publishing', 'uncertain')
        AND fence > 0
      )
    );

CREATE INDEX admission_reservations_unresolved_idx
  ON quota.admission_reservations (created_at, cycle_id)
  WHERE state IN ('reserved', 'publishing', 'uncertain');

CREATE INDEX admission_reservations_unresolved_cycle_idx
  ON quota.admission_reservations (cycle_id)
  WHERE state IN ('reserved', 'publishing', 'uncertain');

CREATE INDEX admission_reservations_unresolved_positive_cycle_idx
  ON quota.admission_reservations (cycle_id)
  WHERE state IN ('reserved', 'publishing', 'uncertain')
    AND positive_evidence;

CREATE TABLE quota.admission_attempts (
  cycle_id bigint NOT NULL,
  fence bigint NOT NULL CHECK (fence > 0),
  attempt_token text NOT NULL UNIQUE CHECK (attempt_token ~ '^[0-9a-f]{32}$'),
  outcome text NOT NULL CHECK (
    outcome IN (
      'publishing', 'ack', 'refused', 'uncertain',
      'stale_ack', 'stale_refused', 'stale_uncertain'
    )
  ),
  positive_evidence boolean NOT NULL DEFAULT false,
  broker_stream varchar(128),
  broker_sequence bigint CHECK (broker_sequence IS NULL OR broker_sequence > 0),
  broker_duplicate boolean,
  lease_started_at timestamptz NOT NULL,
  lease_expires_at timestamptz NOT NULL CHECK (lease_expires_at > lease_started_at),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (cycle_id, fence),
  FOREIGN KEY (cycle_id)
    REFERENCES quota.admission_reservations (cycle_id)
    ON DELETE RESTRICT,
  CHECK (
    (broker_stream IS NULL AND broker_sequence IS NULL AND broker_duplicate IS NULL)
    OR (
      broker_stream IS NOT NULL
      AND char_length(trim(broker_stream)) > 0
      AND broker_sequence IS NOT NULL
      AND broker_sequence > 0
      AND broker_duplicate IS NOT NULL
      AND positive_evidence
    )
  )
);

CREATE TABLE quota.reconciliation_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cycle_id bigint NOT NULL
    REFERENCES quota.admission_reservations (cycle_id)
    ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('confirm_ack', 'operator_release')),
  actor_id varchar(128) NOT NULL CHECK (char_length(trim(actor_id)) > 0),
  reason varchar(256) NOT NULL CHECK (char_length(trim(reason)) > 0),
  evidence_ref varchar(256) NOT NULL CHECK (char_length(trim(evidence_ref)) > 0),
  broker_stream varchar(128),
  broker_sequence bigint CHECK (broker_sequence IS NULL OR broker_sequence > 0),
  verified_attempt_fences bigint[] NOT NULL DEFAULT ARRAY[]::bigint[],
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX reconciliation_events_cycle_idx
  ON quota.reconciliation_events (cycle_id, created_at);

CREATE OR REPLACE FUNCTION quota.admit(
  p_write_key_id text,
  p_project_id text,
  p_environment text,
  p_submission_id text,
  p_canonical_bytes bigint,
  p_event_ids jsonb,
  p_batch_digests jsonb,
  p_event_digests jsonb,
  p_lease_ms integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_switch_mode text;
  v_policy quota.project_admission_policies%ROWTYPE;
  v_key_project_id text;
  v_key_environment text;
  v_key_revoked_at timestamptz;
  v_effective_mode text;
  v_now timestamptz;
  v_lease_now timestamptz;
  v_event_count integer;
  v_submission quota.admission_submissions%ROWTYPE;
  v_new_version integer;
  v_batch_digest_new text;
  v_batch_digest text;
  v_existing_reservation quota.admission_reservations%ROWTYPE;
  v_lease_active boolean;
  v_becomes_uncertain boolean;
  v_fence bigint;
  v_attempt_token text;
  v_lease_expires_at timestamptz;
  v_cycle_id bigint;
  v_period timestamptz;
  v_candidate_ms bigint;
  v_used_events bigint;
  v_used_bytes bigint;
  v_project_events numeric;
  v_project_bytes numeric;
  v_key_events numeric;
  v_key_bytes numeric;
  v_month_reset integer;
  v_retry integer := 0;
  v_retry_candidate integer;
  v_scope text := 'project';
  v_window text := 'monthly';
  v_resource text := 'events';
  v_would_reject jsonb;
  v_event_id uuid;
  v_digest_new text;
  v_digest_stored text;
  v_index quota.event_admission_index%ROWTYPE;
  v_rows integer;
  v_message text;
BEGIN
  IF p_write_key_id IS NULL OR char_length(p_write_key_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_project_id IS NULL OR char_length(p_project_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_environment IS NULL
    OR char_length(p_environment) NOT BETWEEN 1 AND 64
    OR char_length(trim(p_environment)) = 0 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_submission_id IS NULL OR p_submission_id !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_canonical_bytes IS NULL OR p_canonical_bytes < 1 OR p_canonical_bytes > 1048576 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF p_lease_ms IS NULL OR p_lease_ms < 50 OR p_lease_ms > 300000 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;

  IF p_event_ids IS NULL OR jsonb_typeof(p_event_ids) <> 'array' THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  v_event_count := jsonb_array_length(p_event_ids);
  IF v_event_count < 1 OR v_event_count > 100 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(p_event_ids) AS ids(event_id)
    WHERE ids.event_id IS NULL
      OR ids.event_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(p_event_ids) AS ids(event_id)
    GROUP BY ids.event_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'duplicate_event_id';
  END IF;

  IF p_batch_digests IS NULL OR jsonb_typeof(p_batch_digests) <> 'object' THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_batch_digests)) < 1
    OR (SELECT count(*) FROM jsonb_object_keys(p_batch_digests)) > 64 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_each(p_batch_digests) AS d(version_key, digest_value)
    WHERE d.version_key !~ '^[1-9][0-9]{0,4}$'
      OR jsonb_typeof(d.digest_value) <> 'string'
      OR (d.digest_value #>> '{}') !~ '^[0-9a-f]{64}$'
  ) THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;

  IF p_event_digests IS NULL OR jsonb_typeof(p_event_digests) <> 'object' THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_event_digests)) <> v_event_count THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_event_digests) AS k(event_id)
    WHERE NOT (p_event_ids ? k.event_id)
  ) THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_each(p_event_digests) AS e(event_id, digest_versions)
    WHERE jsonb_typeof(e.digest_versions) <> 'object'
  ) THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_each(p_event_digests) AS e(event_id, digest_versions)
    WHERE (SELECT count(*) FROM jsonb_object_keys(e.digest_versions)) < 1
      OR (SELECT count(*) FROM jsonb_object_keys(e.digest_versions)) > 64
  ) THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM jsonb_each(p_event_digests) AS e(event_id, digest_versions),
         jsonb_each(e.digest_versions) AS d(version_key, digest_value)
    WHERE d.version_key !~ '^[1-9][0-9]{0,4}$'
      OR jsonb_typeof(d.digest_value) <> 'string'
      OR (d.digest_value #>> '{}') !~ '^[0-9a-f]{64}$'
  ) THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;

  SELECT quota_mode INTO v_switch_mode
  FROM quota.service_switches
  WHERE singleton;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;
  IF v_switch_mode = 'off' THEN
    RETURN jsonb_build_object('status', 'off');
  END IF;

  PERFORM pg_advisory_xact_lock_shared(
    hashtextextended('spectro-write-key:' || p_write_key_id, 0)
  );
  SELECT project_id, environment, revoked_at
  INTO v_key_project_id, v_key_environment, v_key_revoked_at
  FROM public.project_write_keys
  WHERE id = p_write_key_id;
  IF NOT FOUND
    OR v_key_revoked_at IS NOT NULL
    OR v_key_project_id <> p_project_id
    OR v_key_environment <> p_environment THEN
    RETURN jsonb_build_object('status', 'permission_denied');
  END IF;

  SELECT * INTO v_policy
  FROM quota.project_admission_policies
  WHERE project_id = p_project_id
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'quota_unavailable');
  END IF;
  IF v_policy.mode = 'off' THEN
    RETURN jsonb_build_object('status', 'off');
  END IF;
  IF v_switch_mode = 'shadow' OR v_policy.mode = 'shadow' THEN
    v_effective_mode := 'shadow';
  ELSE
    v_effective_mode := 'enforce';
  END IF;

  v_new_version := v_policy.current_digest_version;
  v_batch_digest_new := p_batch_digests ->> v_new_version::text;
  IF v_batch_digest_new IS NULL THEN
    RAISE EXCEPTION 'key_unavailable';
  END IF;

  INSERT INTO quota.admission_submissions (
    project_id, environment, submission_id, batch_digest, digest_key_version
  ) VALUES (
    p_project_id, p_environment, p_submission_id, v_batch_digest_new, v_new_version
  )
  ON CONFLICT (project_id, environment, submission_id) DO NOTHING;

  SELECT * INTO v_submission
  FROM quota.admission_submissions
  WHERE project_id = p_project_id
    AND environment = p_environment
    AND submission_id = p_submission_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  v_batch_digest := p_batch_digests ->> v_submission.digest_key_version::text;
  IF v_batch_digest IS NULL THEN
    RAISE EXCEPTION 'key_unavailable';
  END IF;
  IF v_batch_digest <> v_submission.batch_digest THEN
    RAISE EXCEPTION 'admission_conflict';
  END IF;

  IF v_submission.latest_cycle_id IS NOT NULL THEN
    SELECT * INTO v_existing_reservation
    FROM quota.admission_reservations
    WHERE cycle_id = v_submission.latest_cycle_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'quota_unavailable';
    END IF;

    IF v_existing_reservation.state <> 'released' THEN
      v_now := clock_timestamp();
      IF v_existing_reservation.candidate_ms IS NULL THEN
        RAISE EXCEPTION 'quota_unavailable';
      END IF;

      v_lease_active := v_existing_reservation.state <> 'confirmed'
        AND v_existing_reservation.attempt_token IS NOT NULL
        AND v_existing_reservation.lease_expires_at IS NOT NULL
        AND v_existing_reservation.lease_expires_at > v_now;

      -- Every existing-cycle retry validates every event identity, its stored
      -- digest key version, content digest, and active link in ascending UUID
      -- order before reporting duplicate, admission_in_progress, or granting a
      -- lease takeover. Missing key material, identity, or link evidence fails
      -- closed without deducting quota or issuing a new lease.
      FOR v_event_id IN
        SELECT ids.event_id::uuid
        FROM jsonb_array_elements_text(p_event_ids) AS ids(event_id)
        ORDER BY ids.event_id::uuid
      LOOP
        IF v_existing_reservation.state = 'confirmed' OR v_lease_active THEN
          SELECT * INTO v_index
          FROM quota.event_admission_index
          WHERE project_id = p_project_id
            AND environment = p_environment
            AND event_id = v_event_id
          FOR SHARE;
        ELSE
          SELECT * INTO v_index
          FROM quota.event_admission_index
          WHERE project_id = p_project_id
            AND environment = p_environment
            AND event_id = v_event_id
          FOR UPDATE;
        END IF;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'quota_unavailable';
        END IF;
        IF v_index.state = 'released' OR v_index.first_admission_ms IS NULL THEN
          RAISE EXCEPTION 'quota_unavailable';
        END IF;

        v_digest_stored := p_event_digests -> (v_event_id::text) ->> v_index.digest_key_version::text;
        IF v_digest_stored IS NULL THEN
          RAISE EXCEPTION 'key_unavailable';
        END IF;
        IF v_digest_stored <> v_index.digest THEN
          RAISE EXCEPTION 'admission_conflict';
        END IF;

        PERFORM 1
        FROM quota.event_admission_links
        WHERE project_id = p_project_id
          AND environment = p_environment
          AND event_id = v_event_id
          AND epoch = v_index.epoch
          AND cycle_id = v_existing_reservation.cycle_id
          AND state = 'active';
        IF NOT FOUND THEN
          RAISE EXCEPTION 'quota_unavailable';
        END IF;
      END LOOP;

      IF v_existing_reservation.state = 'confirmed' THEN
        RETURN jsonb_build_object(
          'status', 'duplicate',
          'cycle_id', v_existing_reservation.cycle_id,
          'candidate_ms', v_existing_reservation.candidate_ms,
          'period_ms', floor(extract(epoch FROM v_existing_reservation.period_start) * 1000)::bigint,
          'mode', v_existing_reservation.mode
        );
      END IF;

      IF v_lease_active THEN
        v_now := clock_timestamp();
        IF v_existing_reservation.lease_expires_at > v_now THEN
          RETURN jsonb_build_object(
            'status', 'admission_in_progress',
            'cycle_id', v_existing_reservation.cycle_id,
            'fence', v_existing_reservation.fence,
            'retry_after', greatest(
              1,
              ceil(extract(epoch FROM (v_existing_reservation.lease_expires_at - v_now)))::integer
            )
          );
        END IF;
      END IF;

      -- Lease expired or cleared: sample time only after all blocking locks
      -- (reservation and ascending-UUID event-index rows) are held so the new
      -- owner never receives an already-degraded lease.
      v_now := clock_timestamp();
      IF v_existing_reservation.fence > 0 THEN
        UPDATE quota.admission_attempts
        SET outcome = 'uncertain',
            updated_at = v_now
        WHERE cycle_id = v_existing_reservation.cycle_id
          AND fence = v_existing_reservation.fence
          AND outcome = 'publishing';
      END IF;

      v_fence := v_existing_reservation.fence + 1;
      v_attempt_token := replace(gen_random_uuid()::text, '-', '');
      v_lease_expires_at := v_now + make_interval(secs => (p_lease_ms / 1000.0)::double precision);
      v_becomes_uncertain := v_existing_reservation.sticky_uncertainty
        OR v_existing_reservation.fence > 0;

      UPDATE quota.admission_reservations
      SET state = CASE WHEN v_becomes_uncertain THEN 'uncertain' ELSE 'publishing' END,
          sticky_uncertainty = v_becomes_uncertain,
          fence = v_fence,
          attempt_token = v_attempt_token,
          lease_expires_at = v_lease_expires_at,
          updated_at = v_now
      WHERE cycle_id = v_existing_reservation.cycle_id;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> 1 THEN
        RAISE EXCEPTION 'quota_unavailable';
      END IF;

      INSERT INTO quota.admission_attempts (
        cycle_id, fence, attempt_token, outcome, positive_evidence,
        lease_started_at, lease_expires_at, updated_at
      ) VALUES (
        v_existing_reservation.cycle_id, v_fence, v_attempt_token, 'publishing', false,
        v_now, v_lease_expires_at, v_now
      );

      IF v_becomes_uncertain THEN
        UPDATE quota.event_admission_index AS i
        SET state = 'uncertain',
            updated_at = v_now
        FROM quota.event_admission_links AS l
        WHERE l.cycle_id = v_existing_reservation.cycle_id
          AND l.state = 'active'
          AND i.project_id = l.project_id
          AND i.environment = l.environment
          AND i.event_id = l.event_id
          AND i.state = 'pending';
      END IF;

      RETURN jsonb_build_object(
        'status', 'reserved',
        'cycle_id', v_existing_reservation.cycle_id,
        'fence', v_fence,
        'attempt_token', v_attempt_token,
        'lease_expires_at_ms', floor(extract(epoch FROM v_lease_expires_at) * 1000)::bigint,
        'lease_duration_ms', p_lease_ms,
        'candidate_ms', v_existing_reservation.candidate_ms,
        'period_ms', floor(extract(epoch FROM v_existing_reservation.period_start) * 1000)::bigint,
        'mode', v_existing_reservation.mode,
        'takeover', true
      );
    END IF;
  END IF;

  v_now := clock_timestamp();
  v_period := quota.period_for(v_now);

  INSERT INTO quota.project_usage_periods (project_id, period_start)
  VALUES (p_project_id, v_period)
  ON CONFLICT (project_id, period_start) DO NOTHING;

  SELECT reserved_events, reserved_bytes
  INTO v_used_events, v_used_bytes
  FROM quota.project_usage_periods
  WHERE project_id = p_project_id AND period_start = v_period
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  -- Re-sample time after acquiring the usage-period lock; handle rollover if
  -- lock wait crossed a UTC month boundary.
  v_now := clock_timestamp();
  IF quota.period_for(v_now) <> v_period THEN
    v_period := quota.period_for(v_now);
    INSERT INTO quota.project_usage_periods (project_id, period_start)
    VALUES (p_project_id, v_period)
    ON CONFLICT (project_id, period_start) DO NOTHING;

    SELECT reserved_events, reserved_bytes
    INTO v_used_events, v_used_bytes
    FROM quota.project_usage_periods
    WHERE project_id = p_project_id AND period_start = v_period
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'quota_unavailable';
    END IF;
    v_now := clock_timestamp();
  END IF;
  v_candidate_ms := floor(extract(epoch FROM v_now) * 1000)::bigint;

  v_project_events := quota.refill_bucket(
    'project', p_project_id, 'events',
    v_policy.project_event_capacity, v_policy.project_event_refill, v_now
  );
  v_project_bytes := quota.refill_bucket(
    'project', p_project_id, 'bytes',
    v_policy.project_byte_capacity, v_policy.project_byte_refill, v_now
  );
  v_key_events := quota.refill_bucket(
    'key', p_write_key_id, 'events',
    v_policy.key_event_capacity, v_policy.key_event_refill, v_now
  );
  v_key_bytes := quota.refill_bucket(
    'key', p_write_key_id, 'bytes',
    v_policy.key_byte_capacity, v_policy.key_byte_refill, v_now
  );

  -- If bucket lock waits crossed a UTC month boundary, abort this
  -- subtransaction so no usage or bucket deduction survives on the old month.
  IF quota.period_for(clock_timestamp()) <> v_period THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  -- Compute the next UTC month boundary without session-timezone conversion.
  v_month_reset := greatest(1, ceil(extract(epoch FROM (
    ((v_period AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'
  ) - v_now))::integer);
  IF v_used_events + v_event_count > v_policy.monthly_events THEN
    v_retry := v_month_reset;
    v_scope := 'project';
    v_window := 'monthly';
    v_resource := 'events';
  END IF;
  IF v_used_bytes + p_canonical_bytes > v_policy.monthly_bytes
    AND v_month_reset >= v_retry THEN
    v_retry := v_month_reset;
    v_scope := 'project';
    v_window := 'monthly';
    v_resource := 'bytes';
  END IF;
  IF v_project_events < v_event_count THEN
    v_retry_candidate := greatest(
      1,
      ceil((v_event_count - v_project_events) / v_policy.project_event_refill)::integer
    );
    IF v_retry_candidate >= v_retry THEN
      v_retry := v_retry_candidate;
      v_scope := 'project';
      v_window := 'burst';
      v_resource := 'events';
    END IF;
  END IF;
  IF v_project_bytes < p_canonical_bytes THEN
    v_retry_candidate := greatest(
      1,
      ceil((p_canonical_bytes - v_project_bytes) / v_policy.project_byte_refill)::integer
    );
    IF v_retry_candidate >= v_retry THEN
      v_retry := v_retry_candidate;
      v_scope := 'project';
      v_window := 'burst';
      v_resource := 'bytes';
    END IF;
  END IF;
  IF v_key_events < v_event_count THEN
    v_retry_candidate := greatest(
      1,
      ceil((v_event_count - v_key_events) / v_policy.key_event_refill)::integer
    );
    IF v_retry_candidate >= v_retry THEN
      v_retry := v_retry_candidate;
      v_scope := 'key';
      v_window := 'burst';
      v_resource := 'events';
    END IF;
  END IF;
  IF v_key_bytes < p_canonical_bytes THEN
    v_retry_candidate := greatest(
      1,
      ceil((p_canonical_bytes - v_key_bytes) / v_policy.key_byte_refill)::integer
    );
    IF v_retry_candidate >= v_retry THEN
      v_retry := v_retry_candidate;
      v_scope := 'key';
      v_window := 'burst';
      v_resource := 'bytes';
    END IF;
  END IF;

  IF v_retry > 0 THEN
    IF v_effective_mode = 'enforce' THEN
      RAISE EXCEPTION 'rate_limited|%|%|%|%',
        v_retry, v_scope, v_window, v_resource;
    END IF;
    v_would_reject := jsonb_build_object(
      'retry_after', v_retry,
      'scope', v_scope,
      'window', v_window,
      'resource', v_resource
    );
  ELSE
    v_would_reject := NULL;
  END IF;

  UPDATE quota.project_usage_periods
  SET reserved_events = reserved_events + v_event_count,
      reserved_bytes = reserved_bytes + p_canonical_bytes,
      updated_at = v_now
  WHERE project_id = p_project_id AND period_start = v_period;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  IF v_effective_mode = 'enforce' THEN
    UPDATE quota.admission_rate_buckets
    SET tokens = v_project_events - v_event_count
    WHERE scope_type = 'project' AND scope_id = p_project_id AND resource = 'events';
    UPDATE quota.admission_rate_buckets
    SET tokens = v_project_bytes - p_canonical_bytes
    WHERE scope_type = 'project' AND scope_id = p_project_id AND resource = 'bytes';
    UPDATE quota.admission_rate_buckets
    SET tokens = v_key_events - v_event_count
    WHERE scope_type = 'key' AND scope_id = p_write_key_id AND resource = 'events';
    UPDATE quota.admission_rate_buckets
    SET tokens = v_key_bytes - p_canonical_bytes
    WHERE scope_type = 'key' AND scope_id = p_write_key_id AND resource = 'bytes';
  ELSE
    UPDATE quota.admission_rate_buckets
    SET tokens = greatest(0::numeric, v_project_events - v_event_count)
    WHERE scope_type = 'project' AND scope_id = p_project_id AND resource = 'events';
    UPDATE quota.admission_rate_buckets
    SET tokens = greatest(0::numeric, v_project_bytes - p_canonical_bytes)
    WHERE scope_type = 'project' AND scope_id = p_project_id AND resource = 'bytes';
    UPDATE quota.admission_rate_buckets
    SET tokens = greatest(0::numeric, v_key_events - v_event_count)
    WHERE scope_type = 'key' AND scope_id = p_write_key_id AND resource = 'events';
    UPDATE quota.admission_rate_buckets
    SET tokens = greatest(0::numeric, v_key_bytes - p_canonical_bytes)
    WHERE scope_type = 'key' AND scope_id = p_write_key_id AND resource = 'bytes';
  END IF;

  v_attempt_token := replace(gen_random_uuid()::text, '-', '');
  v_lease_expires_at := v_now + make_interval(secs => (p_lease_ms / 1000.0)::double precision);

  INSERT INTO quota.admission_reservations (
    project_id, environment, submission_id, cycle_seq, period_start, candidate_ms,
    reserved_events, reserved_bytes, mode, state, sticky_uncertainty, fence,
    attempt_token, lease_expires_at, positive_evidence, created_at, updated_at
  ) VALUES (
    p_project_id, p_environment, p_submission_id, v_submission.cycle_seq + 1,
    v_period, v_candidate_ms, v_event_count, p_canonical_bytes, v_effective_mode,
    'publishing', false, 1, v_attempt_token, v_lease_expires_at, false, v_now, v_now
  )
  RETURNING cycle_id INTO v_cycle_id;

  UPDATE quota.admission_submissions
  SET latest_cycle_id = v_cycle_id,
      cycle_seq = v_submission.cycle_seq + 1
  WHERE project_id = p_project_id
    AND environment = p_environment
    AND submission_id = p_submission_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  INSERT INTO quota.admission_attempts (
    cycle_id, fence, attempt_token, outcome, positive_evidence,
    lease_started_at, lease_expires_at, updated_at
  ) VALUES (
    v_cycle_id, 1, v_attempt_token, 'publishing', false,
    v_now, v_lease_expires_at, v_now
  );

  FOR v_event_id IN
    SELECT ids.event_id::uuid
    FROM jsonb_array_elements_text(p_event_ids) AS ids(event_id)
    ORDER BY ids.event_id::uuid
  LOOP
    v_digest_new := p_event_digests -> (v_event_id::text) ->> v_new_version::text;
    IF v_digest_new IS NULL THEN
      RAISE EXCEPTION 'key_unavailable';
    END IF;

    INSERT INTO quota.event_admission_index (
      project_id, environment, event_id, digest, digest_key_version, epoch,
      first_admission_ms, state, tombstone, tombstone_ms, updated_at
    ) VALUES (
      p_project_id, p_environment, v_event_id, v_digest_new, v_new_version,
      v_cycle_id, v_candidate_ms, 'pending', false, NULL, v_now
    )
    ON CONFLICT (project_id, environment, event_id) DO NOTHING;

    SELECT * INTO v_index
    FROM quota.event_admission_index
    WHERE project_id = p_project_id
      AND environment = p_environment
      AND event_id = v_event_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'quota_unavailable';
    END IF;

    v_digest_stored := p_event_digests -> (v_event_id::text) ->> v_index.digest_key_version::text;
    IF v_digest_stored IS NULL THEN
      RAISE EXCEPTION 'key_unavailable';
    END IF;
    IF v_digest_stored <> v_index.digest THEN
      RAISE EXCEPTION 'admission_conflict';
    END IF;

    IF v_index.state = 'released' OR v_index.first_admission_ms IS NULL THEN
      IF v_index.tombstone THEN
        RAISE EXCEPTION 'admission_conflict';
      END IF;
      UPDATE quota.event_admission_index
      SET digest = v_digest_new,
          digest_key_version = v_new_version,
          epoch = v_cycle_id,
          first_admission_ms = v_candidate_ms,
          state = 'pending',
          updated_at = v_now
      WHERE project_id = p_project_id
        AND environment = p_environment
        AND event_id = v_event_id;
      v_index.epoch := v_cycle_id;
    END IF;

    INSERT INTO quota.event_admission_links (
      project_id, environment, event_id, epoch, cycle_id, state
    ) VALUES (
      p_project_id, p_environment, v_event_id, v_index.epoch, v_cycle_id, 'active'
    );
  END LOOP;

  -- Establish the returned publish lease after all blocking locks (including
  -- every event_admission_index row) are acquired so contention cannot return
  -- an already-expired lease to the winning caller. If lock waits crossed a
  -- UTC month boundary, abort so the entire reservation rolls back cleanly.
  v_lease_now := clock_timestamp();
  IF quota.period_for(v_lease_now) <> v_period THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;
  v_lease_expires_at := v_lease_now + make_interval(secs => (p_lease_ms / 1000.0)::double precision);

  UPDATE quota.admission_reservations
  SET lease_expires_at = v_lease_expires_at,
      updated_at = v_lease_now
  WHERE cycle_id = v_cycle_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  UPDATE quota.admission_attempts
  SET lease_started_at = v_lease_now,
      lease_expires_at = v_lease_expires_at,
      updated_at = v_lease_now
  WHERE cycle_id = v_cycle_id
    AND fence = 1
    AND attempt_token = v_attempt_token;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'quota_unavailable';
  END IF;

  IF v_would_reject IS NULL THEN
    RETURN jsonb_build_object(
      'status', 'reserved',
      'cycle_id', v_cycle_id,
      'fence', 1,
      'attempt_token', v_attempt_token,
      'lease_expires_at_ms', floor(extract(epoch FROM v_lease_expires_at) * 1000)::bigint,
      'lease_duration_ms', p_lease_ms,
      'candidate_ms', v_candidate_ms,
      'period_ms', floor(extract(epoch FROM v_period) * 1000)::bigint,
      'mode', v_effective_mode,
      'takeover', false
    );
  END IF;
  RETURN jsonb_build_object(
    'status', 'reserved',
    'cycle_id', v_cycle_id,
    'fence', 1,
    'attempt_token', v_attempt_token,
    'lease_expires_at_ms', floor(extract(epoch FROM v_lease_expires_at) * 1000)::bigint,
    'lease_duration_ms', p_lease_ms,
    'candidate_ms', v_candidate_ms,
    'period_ms', floor(extract(epoch FROM v_period) * 1000)::bigint,
    'mode', v_effective_mode,
    'takeover', false,
    'would_reject', v_would_reject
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
      'invalid_request', 'duplicate_event_id', 'permission_denied', 'key_unavailable',
      'admission_conflict', 'quota_unavailable'
    ) THEN
      RETURN jsonb_build_object('status', v_message);
    END IF;
    RAISE;
END;
$fn$;

CREATE OR REPLACE FUNCTION quota.admit(
  p_write_key_id text,
  p_project_id text,
  p_environment text,
  p_submission_id text,
  p_canonical_bytes bigint,
  p_event_ids jsonb,
  p_batch_digests jsonb,
  p_event_digests jsonb
) RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
  SELECT quota.admit(
    p_write_key_id,
    p_project_id,
    p_environment,
    p_submission_id,
    p_canonical_bytes,
    p_event_ids,
    p_batch_digests,
    p_event_digests,
    60000
  );
$fn$;

CREATE OR REPLACE FUNCTION quota.finish_attempt(
  p_cycle_id bigint,
  p_fence bigint,
  p_attempt_token text,
  p_outcome text,
  p_broker_stream text DEFAULT NULL,
  p_broker_sequence bigint DEFAULT NULL,
  p_broker_duplicate boolean DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz;
  v_cycle quota.admission_reservations%ROWTYPE;
  v_attempt quota.admission_attempts%ROWTYPE;
  v_current boolean;
  v_has_broker boolean;
  v_rows integer;
  v_event_id uuid;
  v_project_id text;
  v_environment text;
  v_tombstone boolean;
  v_first_admission_ms bigint;
BEGIN
  IF p_cycle_id IS NULL OR p_cycle_id <= 0
    OR p_fence IS NULL OR p_fence <= 0
    OR p_attempt_token IS NULL OR p_attempt_token !~ '^[0-9a-f]{32}$'
    OR p_outcome IS NULL OR p_outcome NOT IN ('ack', 'refused', 'uncertain') THEN
    RAISE EXCEPTION 'invalid_callback';
  END IF;

  v_has_broker := p_broker_stream IS NOT NULL
    OR p_broker_sequence IS NOT NULL
    OR p_broker_duplicate IS NOT NULL;
  IF v_has_broker THEN
    IF p_outcome <> 'ack'
      OR p_broker_stream IS NULL
      OR char_length(trim(p_broker_stream)) NOT BETWEEN 1 AND 128
      OR p_broker_sequence IS NULL
      OR p_broker_sequence <= 0 THEN
      RAISE EXCEPTION 'invalid_callback';
    END IF;
  END IF;

  SELECT * INTO v_cycle
  FROM quota.admission_reservations
  WHERE cycle_id = p_cycle_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown_cycle';
  END IF;

  SELECT * INTO v_attempt
  FROM quota.admission_attempts
  WHERE cycle_id = p_cycle_id
    AND fence = p_fence
  FOR UPDATE;
  IF NOT FOUND OR p_attempt_token IS DISTINCT FROM v_attempt.attempt_token THEN
    RAISE EXCEPTION 'unknown_attempt';
  END IF;

  -- Sample wall time only after both reservation and attempt locks are held so
  -- lock-wait delays cannot bypass lease-expiry checks.
  v_now := clock_timestamp();

  -- Confirmed and released are monotonic terminal states.
  IF v_cycle.state = 'confirmed' THEN
    RETURN jsonb_build_object(
      'status', 'confirmed',
      'cycle_id', p_cycle_id,
      'callback_ignored', p_outcome <> 'ack'
    );
  END IF;
  IF v_cycle.state = 'released' THEN
    RETURN jsonb_build_object(
      'status', 'released',
      'cycle_id', p_cycle_id,
      'callback_ignored', p_outcome <> 'refused'
    );
  END IF;
  IF v_cycle.state NOT IN ('publishing', 'uncertain') THEN
    RAISE EXCEPTION 'invalid_cycle_state';
  END IF;

  v_current := v_cycle.fence = p_fence
    AND v_cycle.attempt_token IS NOT NULL
    AND v_cycle.attempt_token = p_attempt_token;

  IF NOT v_current THEN
    -- Positive ACK evidence is monotonic: a late durable ACK upgrades any prior
    -- non-positive attempt outcome (including stale_uncertain / stale_refused)
    -- without altering the active reservation, usage, buckets, or newer lease.
    IF p_outcome = 'ack' THEN
      IF v_attempt.positive_evidence THEN
        RETURN jsonb_build_object(
          'status', 'callback_ignored',
          'cycle_id', p_cycle_id,
          'fence', p_fence
        );
      END IF;
      UPDATE quota.admission_attempts
      SET outcome = 'stale_ack',
          positive_evidence = true,
          broker_stream = CASE WHEN v_has_broker THEN p_broker_stream ELSE broker_stream END,
          broker_sequence = CASE WHEN v_has_broker THEN p_broker_sequence ELSE broker_sequence END,
          broker_duplicate = CASE
            WHEN v_has_broker THEN coalesce(p_broker_duplicate, false)
            ELSE broker_duplicate
          END,
          updated_at = v_now
      WHERE cycle_id = p_cycle_id
        AND fence = p_fence
        AND attempt_token = p_attempt_token
        AND NOT positive_evidence;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      IF v_rows <> 1 THEN
        RAISE EXCEPTION 'fenced_cas_failed';
      END IF;
      -- Surface positive evidence on the reservation row for O(limit) indexed
      -- priority discovery without changing state, fence, lease, or usage.
      IF NOT v_cycle.positive_evidence THEN
        UPDATE quota.admission_reservations
        SET positive_evidence = true,
            updated_at = v_now
        WHERE cycle_id = p_cycle_id
          AND state IN ('reserved', 'publishing', 'uncertain');
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows <> 1 THEN
          RAISE EXCEPTION 'fenced_cas_failed';
        END IF;
      END IF;
      RETURN jsonb_build_object(
        'status', 'stale_recorded',
        'cycle_id', p_cycle_id,
        'fence', p_fence,
        'positive_evidence', true
      );
    END IF;

    -- Non-positive stale callbacks are recorded once only while uncertain and
    -- never overwrite prior positive or already-recorded stale outcomes.
    IF v_attempt.outcome <> 'uncertain' OR v_attempt.positive_evidence THEN
      RETURN jsonb_build_object(
        'status', 'callback_ignored',
        'cycle_id', p_cycle_id,
        'fence', p_fence
      );
    END IF;
    UPDATE quota.admission_attempts
    SET outcome = 'stale_' || p_outcome,
        updated_at = v_now
    WHERE cycle_id = p_cycle_id
      AND fence = p_fence
      AND attempt_token = p_attempt_token
      AND outcome = 'uncertain'
      AND NOT positive_evidence;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'fenced_cas_failed';
    END IF;
    RETURN jsonb_build_object(
      'status', 'stale_recorded',
      'cycle_id', p_cycle_id,
      'fence', p_fence,
      'positive_evidence', false
    );
  END IF;

  IF v_attempt.outcome <> 'publishing' THEN
    RETURN jsonb_build_object(
      'status', 'callback_ignored',
      'cycle_id', p_cycle_id,
      'fence', p_fence
    );
  END IF;

  -- An expired current owner can only record conservative uncertainty and
  -- optional positive attempt-local evidence; it cannot confirm or release.
  IF v_cycle.lease_expires_at IS NULL OR v_cycle.lease_expires_at <= v_now THEN
    UPDATE quota.admission_attempts
    SET outcome = 'stale_' || p_outcome,
        positive_evidence = positive_evidence OR (p_outcome = 'ack'),
        broker_stream = CASE WHEN v_has_broker THEN p_broker_stream ELSE broker_stream END,
        broker_sequence = CASE WHEN v_has_broker THEN p_broker_sequence ELSE broker_sequence END,
        broker_duplicate = CASE
          WHEN v_has_broker THEN coalesce(p_broker_duplicate, false)
          ELSE broker_duplicate
        END,
        updated_at = v_now
    WHERE cycle_id = p_cycle_id
      AND fence = p_fence
      AND attempt_token = p_attempt_token
      AND outcome = 'publishing';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'fenced_cas_failed';
    END IF;

    UPDATE quota.admission_reservations
    SET state = 'uncertain',
        sticky_uncertainty = true,
        positive_evidence = positive_evidence OR (p_outcome = 'ack'),
        attempt_token = NULL,
        lease_expires_at = NULL,
        updated_at = v_now
    WHERE cycle_id = p_cycle_id
      AND fence = p_fence
      AND attempt_token = p_attempt_token
      AND state IN ('publishing', 'uncertain');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'fenced_cas_failed';
    END IF;

    FOR v_project_id, v_environment, v_event_id IN
      SELECT l.project_id, l.environment, l.event_id
      FROM quota.event_admission_links AS l
      WHERE l.cycle_id = p_cycle_id
        AND l.state = 'active'
      ORDER BY l.event_id
    LOOP
      PERFORM 1
      FROM quota.event_admission_index AS i
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id
      FOR UPDATE;

      UPDATE quota.event_admission_index AS i
      SET state = 'uncertain',
          updated_at = v_now
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id
        AND i.state = 'pending';
    END LOOP;

    RETURN jsonb_build_object(
      'status', 'uncertain',
      'cycle_id', p_cycle_id,
      'fence', p_fence,
      'lease_expired', true,
      'positive_evidence', p_outcome = 'ack'
    );
  END IF;

  UPDATE quota.admission_attempts
  SET outcome = p_outcome,
      positive_evidence = positive_evidence OR (p_outcome = 'ack'),
      broker_stream = CASE WHEN v_has_broker THEN p_broker_stream ELSE broker_stream END,
      broker_sequence = CASE WHEN v_has_broker THEN p_broker_sequence ELSE broker_sequence END,
      broker_duplicate = CASE
        WHEN v_has_broker THEN coalesce(p_broker_duplicate, false)
        ELSE broker_duplicate
      END,
      updated_at = v_now
  WHERE cycle_id = p_cycle_id
    AND fence = p_fence
    AND attempt_token = p_attempt_token
    AND outcome = 'publishing';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'fenced_cas_failed';
  END IF;

  IF p_outcome = 'ack' THEN
    UPDATE quota.admission_reservations
    SET state = 'confirmed',
        positive_evidence = true,
        attempt_token = NULL,
        lease_expires_at = NULL,
        updated_at = v_now
    WHERE cycle_id = p_cycle_id
      AND fence = p_fence
      AND attempt_token = p_attempt_token
      AND state IN ('publishing', 'uncertain');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'fenced_cas_failed';
    END IF;

    FOR v_project_id, v_environment, v_event_id IN
      SELECT l.project_id, l.environment, l.event_id
      FROM quota.event_admission_links AS l
      WHERE l.cycle_id = p_cycle_id
        AND l.state = 'active'
      ORDER BY l.event_id
    LOOP
      PERFORM 1
      FROM quota.event_admission_index AS i
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id
      FOR UPDATE;

      UPDATE quota.event_admission_index AS i
      SET state = 'confirmed',
          updated_at = v_now
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id;
    END LOOP;

    RETURN jsonb_build_object(
      'status', 'confirmed',
      'cycle_id', p_cycle_id,
      'fence', p_fence
    );
  END IF;

  IF p_outcome = 'uncertain'
    OR v_cycle.sticky_uncertainty
    OR v_cycle.positive_evidence
    OR v_cycle.fence > 1
    OR EXISTS (
      SELECT 1
      FROM quota.admission_attempts AS a
      WHERE a.cycle_id = p_cycle_id
        AND a.fence <> p_fence
        AND (
          a.positive_evidence
          OR a.outcome IN ('uncertain', 'stale_uncertain', 'stale_ack', 'stale_refused')
        )
    ) THEN
    UPDATE quota.admission_reservations
    SET state = 'uncertain',
        sticky_uncertainty = true,
        positive_evidence = positive_evidence OR (p_outcome = 'ack'),
        attempt_token = NULL,
        lease_expires_at = NULL,
        updated_at = v_now
    WHERE cycle_id = p_cycle_id
      AND fence = p_fence
      AND attempt_token = p_attempt_token
      AND state IN ('publishing', 'uncertain');
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'fenced_cas_failed';
    END IF;

    FOR v_project_id, v_environment, v_event_id IN
      SELECT l.project_id, l.environment, l.event_id
      FROM quota.event_admission_links AS l
      WHERE l.cycle_id = p_cycle_id
        AND l.state = 'active'
      ORDER BY l.event_id
    LOOP
      PERFORM 1
      FROM quota.event_admission_index AS i
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id
      FOR UPDATE;

      UPDATE quota.event_admission_index AS i
      SET state = 'uncertain',
          updated_at = v_now
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id
        AND i.state = 'pending';
    END LOOP;

    RETURN jsonb_build_object(
      'status', 'uncertain',
      'cycle_id', p_cycle_id,
      'fence', p_fence
    );
  END IF;

  -- Definitive refusal on the current, unexpired first attempt with no earlier
  -- uncertainty or positive evidence: release original month allowance only
  -- (burst buckets are never refunded).
  UPDATE quota.admission_reservations
  SET state = 'released',
      candidate_ms = NULL,
      attempt_token = NULL,
      lease_expires_at = NULL,
      updated_at = v_now
  WHERE cycle_id = p_cycle_id
    AND fence = p_fence
    AND fence = 1
    AND attempt_token = p_attempt_token
    AND state = 'publishing'
    AND NOT sticky_uncertainty
    AND NOT positive_evidence;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'fenced_cas_failed';
  END IF;

  UPDATE quota.project_usage_periods
  SET reserved_events = reserved_events - v_cycle.reserved_events,
      reserved_bytes = reserved_bytes - v_cycle.reserved_bytes,
      updated_at = v_now
  WHERE project_id = v_cycle.project_id
    AND period_start = v_cycle.period_start;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'original_usage_period_missing';
  END IF;

  UPDATE quota.event_admission_links
  SET state = 'released'
  WHERE cycle_id = p_cycle_id
    AND state = 'active';

  FOR v_project_id, v_environment, v_event_id IN
    SELECT l.project_id, l.environment, l.event_id
    FROM quota.event_admission_links AS l
    WHERE l.cycle_id = p_cycle_id
    ORDER BY l.event_id
  LOOP
    SELECT i.tombstone, i.first_admission_ms
    INTO v_tombstone, v_first_admission_ms
    FROM quota.event_admission_index AS i
    WHERE i.project_id = v_project_id
      AND i.environment = v_environment
      AND i.event_id = v_event_id
    FOR UPDATE;
    IF NOT FOUND OR v_tombstone OR v_first_admission_ms = 0 THEN
      CONTINUE;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM quota.event_admission_links AS l
      JOIN quota.admission_reservations AS r
        ON r.cycle_id = l.cycle_id
       AND r.project_id = l.project_id
       AND r.environment = l.environment
      WHERE l.project_id = v_project_id
        AND l.environment = v_environment
        AND l.event_id = v_event_id
        AND l.state = 'active'
        AND r.state IN ('reserved', 'publishing', 'uncertain', 'confirmed')
    ) THEN
      UPDATE quota.event_admission_index AS i
      SET state = 'released',
          first_admission_ms = NULL,
          updated_at = v_now
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id
        AND NOT i.tombstone
        AND (i.first_admission_ms IS NULL OR i.first_admission_ms <> 0);
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'status', 'released',
    'cycle_id', p_cycle_id,
    'fence', p_fence
  );
END;
$fn$;

CREATE OR REPLACE FUNCTION quota.list_unresolved_reservations(
  p_limit integer DEFAULT 100,
  p_after_cycle_id bigint DEFAULT NULL,
  p_positive_only boolean DEFAULT false,
  p_attempt_limit integer DEFAULT 16
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz;
  v_after_cycle_id bigint;
  v_candidate_ids bigint[];
  v_page_ids bigint[];
  v_reservations jsonb;
  v_has_more boolean;
  v_next_cursor_cycle_id bigint;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500
    OR (p_after_cycle_id IS NOT NULL AND p_after_cycle_id <= 0)
    OR p_positive_only IS NULL
    OR p_attempt_limit IS NULL OR p_attempt_limit < 1 OR p_attempt_limit > 50 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  v_now := clock_timestamp();
  v_after_cycle_id := coalesce(p_after_cycle_id, 0::bigint);

  IF p_positive_only THEN
    SELECT array_agg(sub.cycle_id ORDER BY sub.cycle_id)
    INTO v_candidate_ids
    FROM (
      SELECT r.cycle_id
      FROM quota.admission_reservations AS r
      WHERE r.state IN ('reserved', 'publishing', 'uncertain')
        AND r.positive_evidence
        AND r.cycle_id > v_after_cycle_id
      ORDER BY r.cycle_id
      LIMIT p_limit + 1
    ) AS sub;
  ELSE
    SELECT array_agg(sub.cycle_id ORDER BY sub.cycle_id)
    INTO v_candidate_ids
    FROM (
      SELECT r.cycle_id
      FROM quota.admission_reservations AS r
      WHERE r.state IN ('reserved', 'publishing', 'uncertain')
        AND r.cycle_id > v_after_cycle_id
      ORDER BY r.cycle_id
      LIMIT p_limit + 1
    ) AS sub;
  END IF;

  v_has_more := coalesce(array_length(v_candidate_ids, 1), 0) > p_limit;
  v_page_ids := coalesce(v_candidate_ids[1:p_limit], ARRAY[]::bigint[]);
  v_next_cursor_cycle_id := CASE
    WHEN v_has_more THEN v_page_ids[array_length(v_page_ids, 1)]
    ELSE NULL
  END;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'cycle_id', r.cycle_id,
        'project_id', r.project_id,
        'environment', r.environment,
        'submission_id', r.submission_id,
        'cycle_seq', r.cycle_seq,
        'period_ms', floor(extract(epoch FROM r.period_start) * 1000)::bigint,
        'candidate_ms', r.candidate_ms,
        'reserved_events', r.reserved_events,
        'reserved_bytes', r.reserved_bytes,
        'mode', r.mode,
        'state', r.state,
        'sticky_uncertainty', r.sticky_uncertainty,
        'fence', r.fence,
        'positive_evidence', r.positive_evidence,
        'lease_active', (
          r.attempt_token IS NOT NULL
          AND r.lease_expires_at IS NOT NULL
          AND r.lease_expires_at > v_now
        ),
        'lease_expires_at_ms', CASE
          WHEN r.lease_expires_at IS NULL THEN NULL
          ELSE floor(extract(epoch FROM r.lease_expires_at) * 1000)::bigint
        END,
        'created_at_ms', floor(extract(epoch FROM r.created_at) * 1000)::bigint,
        'age_ms', greatest(0::bigint, floor(extract(epoch FROM (v_now - r.created_at)) * 1000)::bigint),
        'has_attempt_positive_evidence', (
          r.positive_evidence
          OR EXISTS (
            SELECT 1
            FROM quota.admission_attempts AS a
            WHERE a.cycle_id = r.cycle_id
              AND a.positive_evidence
          )
        ),
        'attempts_truncated', coalesce(att.attempts_truncated, false),
        'attempts', coalesce(att.attempts_json, '[]'::jsonb)
      )
      ORDER BY r.cycle_id
    ),
    '[]'::jsonb
  ) INTO v_reservations
  FROM quota.admission_reservations AS r
  LEFT JOIN LATERAL (
    SELECT
      coalesce(
        jsonb_agg(
          jsonb_build_object(
            'fence', recent.fence,
            'outcome', recent.outcome,
            'positive_evidence', recent.positive_evidence,
            'broker_stream', recent.broker_stream,
            'broker_sequence', recent.broker_sequence,
            'broker_duplicate', recent.broker_duplicate,
            'updated_at_ms', floor(extract(epoch FROM recent.updated_at) * 1000)::bigint
          )
          ORDER BY recent.fence
        ) FILTER (WHERE recent.rn <= p_attempt_limit),
        '[]'::jsonb
      ) AS attempts_json,
      coalesce(bool_or(recent.rn > p_attempt_limit), false) AS attempts_truncated
    FROM (
      SELECT
        a.fence,
        a.outcome,
        a.positive_evidence,
        a.broker_stream,
        a.broker_sequence,
        a.broker_duplicate,
        a.updated_at,
        row_number() OVER (ORDER BY a.fence DESC) AS rn
      FROM quota.admission_attempts AS a
      WHERE a.cycle_id = r.cycle_id
      ORDER BY a.fence DESC
      LIMIT p_attempt_limit + 1
    ) AS recent
  ) AS att ON true
  WHERE r.cycle_id = ANY(v_page_ids);

  RETURN jsonb_build_object(
    'reservations', v_reservations,
    'has_more', v_has_more,
    'next_cursor_cycle_id', v_next_cursor_cycle_id
  );
END;
$fn$;

CREATE OR REPLACE FUNCTION quota.unresolved_reservation_metrics() RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz;
  v_summary jsonb;
BEGIN
  v_now := clock_timestamp();
  SELECT jsonb_build_object(
    'total_count', count(*)::bigint,
    'reserved_count', count(*) FILTER (WHERE r.state = 'reserved')::bigint,
    'publishing_count', count(*) FILTER (WHERE r.state = 'publishing')::bigint,
    'uncertain_count', count(*) FILTER (WHERE r.state = 'uncertain')::bigint,
    'expired_lease_count', count(*) FILTER (
      WHERE r.attempt_token IS NULL
         OR r.lease_expires_at IS NULL
         OR r.lease_expires_at <= v_now
    )::bigint,
    'total_reserved_events', coalesce(sum(r.reserved_events), 0)::bigint,
    'total_reserved_bytes', coalesce(sum(r.reserved_bytes), 0)::bigint,
    'uncertain_reserved_events', coalesce(
      sum(r.reserved_events) FILTER (WHERE r.state = 'uncertain'),
      0
    )::bigint,
    'uncertain_reserved_bytes', coalesce(
      sum(r.reserved_bytes) FILTER (WHERE r.state = 'uncertain'),
      0
    )::bigint,
    'oldest_age_ms', coalesce(
      max(greatest(0::bigint, floor(extract(epoch FROM (v_now - r.created_at)) * 1000)::bigint)),
      0::bigint
    )
  ) INTO v_summary
  FROM quota.admission_reservations AS r
  WHERE r.state IN ('reserved', 'publishing', 'uncertain');

  RETURN v_summary;
END;
$fn$;

CREATE OR REPLACE FUNCTION quota.reconcile_ack(
  p_cycle_id bigint,
  p_actor_id text,
  p_reason text,
  p_evidence_ref text,
  p_broker_stream text DEFAULT NULL,
  p_broker_sequence bigint DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz;
  v_cycle quota.admission_reservations%ROWTYPE;
  v_has_broker boolean;
  v_rows integer;
  v_project_id text;
  v_environment text;
  v_event_id uuid;
BEGIN
  IF p_cycle_id IS NULL OR p_cycle_id <= 0
    OR p_actor_id IS NULL OR char_length(trim(p_actor_id)) NOT BETWEEN 1 AND 128
    OR p_reason IS NULL OR char_length(trim(p_reason)) NOT BETWEEN 1 AND 256
    OR p_evidence_ref IS NULL OR char_length(trim(p_evidence_ref)) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'invalid_reconciliation';
  END IF;

  v_has_broker := p_broker_stream IS NOT NULL OR p_broker_sequence IS NOT NULL;
  IF v_has_broker AND (
    p_broker_stream IS NULL
    OR char_length(trim(p_broker_stream)) NOT BETWEEN 1 AND 128
    OR p_broker_sequence IS NULL
    OR p_broker_sequence <= 0
  ) THEN
    RAISE EXCEPTION 'invalid_reconciliation';
  END IF;

  SELECT * INTO v_cycle
  FROM quota.admission_reservations
  WHERE cycle_id = p_cycle_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown_cycle';
  END IF;

  v_now := clock_timestamp();

  IF v_cycle.state = 'confirmed' THEN
    RETURN jsonb_build_object(
      'status', 'confirmed',
      'cycle_id', p_cycle_id,
      'idempotent', true
    );
  END IF;
  IF v_cycle.state = 'released' THEN
    RETURN jsonb_build_object(
      'status', 'released',
      'cycle_id', p_cycle_id,
      'callback_ignored', true
    );
  END IF;
  IF v_cycle.state NOT IN ('reserved', 'publishing', 'uncertain') THEN
    RAISE EXCEPTION 'invalid_cycle_state';
  END IF;

  IF NOT v_has_broker AND NOT v_cycle.positive_evidence AND NOT EXISTS (
    SELECT 1
    FROM quota.admission_attempts AS a
    WHERE a.cycle_id = p_cycle_id
      AND a.positive_evidence
  ) THEN
    RAISE EXCEPTION 'positive_durable_evidence_required';
  END IF;

  UPDATE quota.admission_reservations
  SET state = 'confirmed',
      positive_evidence = true,
      attempt_token = NULL,
      lease_expires_at = NULL,
      updated_at = v_now
  WHERE cycle_id = p_cycle_id
    AND state IN ('reserved', 'publishing', 'uncertain');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'reconciliation_cas_failed';
  END IF;

  FOR v_project_id, v_environment, v_event_id IN
    SELECT l.project_id, l.environment, l.event_id
    FROM quota.event_admission_links AS l
    WHERE l.cycle_id = p_cycle_id
      AND l.state = 'active'
    ORDER BY l.event_id
  LOOP
    PERFORM 1
    FROM quota.event_admission_index AS i
    WHERE i.project_id = v_project_id
      AND i.environment = v_environment
      AND i.event_id = v_event_id
    FOR UPDATE;

    UPDATE quota.event_admission_index AS i
    SET state = 'confirmed',
        updated_at = v_now
    WHERE i.project_id = v_project_id
      AND i.environment = v_environment
      AND i.event_id = v_event_id;
  END LOOP;

  INSERT INTO quota.reconciliation_events (
    cycle_id, action, actor_id, reason, evidence_ref, broker_stream, broker_sequence, created_at
  ) VALUES (
    p_cycle_id, 'confirm_ack', p_actor_id, p_reason, p_evidence_ref,
    p_broker_stream, p_broker_sequence, v_now
  );

  RETURN jsonb_build_object(
    'status', 'confirmed',
    'cycle_id', p_cycle_id,
    'idempotent', false
  );
END;
$fn$;

CREATE OR REPLACE FUNCTION quota.operator_release(
  p_cycle_id bigint,
  p_actor_id text,
  p_reason text,
  p_evidence_ref text,
  p_verified_attempt_fences jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_now timestamptz;
  v_cycle quota.admission_reservations%ROWTYPE;
  v_verified_fences bigint[];
  v_attempt_fences bigint[];
  v_expected_fences bigint[];
  v_rows integer;
  v_project_id text;
  v_environment text;
  v_event_id uuid;
  v_tombstone boolean;
  v_first_admission_ms bigint;
BEGIN
  IF p_cycle_id IS NULL OR p_cycle_id <= 0
    OR p_actor_id IS NULL OR char_length(trim(p_actor_id)) NOT BETWEEN 1 AND 128
    OR p_reason IS NULL OR char_length(trim(p_reason)) NOT BETWEEN 1 AND 256
    OR p_evidence_ref IS NULL OR char_length(trim(p_evidence_ref)) NOT BETWEEN 1 AND 256
    OR p_verified_attempt_fences IS NULL
    OR jsonb_typeof(p_verified_attempt_fences) <> 'array' THEN
    RAISE EXCEPTION 'invalid_release';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_verified_attempt_fences) AS elem(value)
    WHERE jsonb_typeof(elem.value) <> 'number'
      OR (elem.value #>> '{}') !~ '^[1-9][0-9]*$'
  ) THEN
    RAISE EXCEPTION 'invalid_release';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(p_verified_attempt_fences) AS f(fence_text)
    GROUP BY f.fence_text
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'invalid_release';
  END IF;

  SELECT coalesce(array_agg(f.fence_text::bigint ORDER BY f.fence_text::bigint), ARRAY[]::bigint[])
  INTO v_verified_fences
  FROM jsonb_array_elements_text(p_verified_attempt_fences) AS f(fence_text);

  SELECT * INTO v_cycle
  FROM quota.admission_reservations
  WHERE cycle_id = p_cycle_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown_cycle';
  END IF;

  IF v_cycle.state = 'released' THEN
    RETURN jsonb_build_object(
      'status', 'released',
      'cycle_id', p_cycle_id,
      'idempotent', true
    );
  END IF;
  IF v_cycle.state = 'confirmed' THEN
    RAISE EXCEPTION 'cannot_release_confirmed';
  END IF;
  IF v_cycle.state NOT IN ('reserved', 'publishing', 'uncertain') THEN
    RAISE EXCEPTION 'invalid_cycle_state';
  END IF;

  PERFORM 1
  FROM quota.admission_attempts AS a
  WHERE a.cycle_id = p_cycle_id
  ORDER BY a.fence
  FOR UPDATE;

  -- Sample wall time only after both reservation and attempt locks are held.
  v_now := clock_timestamp();

  IF v_cycle.attempt_token IS NOT NULL
    AND v_cycle.lease_expires_at IS NOT NULL
    AND v_cycle.lease_expires_at > v_now THEN
    RAISE EXCEPTION 'lease_still_active';
  END IF;

  IF v_cycle.positive_evidence OR EXISTS (
    SELECT 1
    FROM quota.admission_attempts AS a
    WHERE a.cycle_id = p_cycle_id
      AND a.positive_evidence
  ) THEN
    RAISE EXCEPTION 'positive_evidence_blocks_release';
  END IF;

  SELECT coalesce(array_agg(a.fence ORDER BY a.fence), ARRAY[]::bigint[])
  INTO v_attempt_fences
  FROM quota.admission_attempts AS a
  WHERE a.cycle_id = p_cycle_id;

  SELECT coalesce(array_agg(g::bigint ORDER BY g), ARRAY[]::bigint[])
  INTO v_expected_fences
  FROM generate_series(1::bigint, v_cycle.fence) AS g;

  IF v_attempt_fences IS DISTINCT FROM v_expected_fences THEN
    RAISE EXCEPTION 'incomplete_attempt_history';
  END IF;

  IF v_verified_fences IS DISTINCT FROM v_expected_fences THEN
    RAISE EXCEPTION 'unverified_attempts_remain';
  END IF;

  UPDATE quota.admission_reservations
  SET state = 'released',
      candidate_ms = NULL,
      attempt_token = NULL,
      lease_expires_at = NULL,
      updated_at = v_now
  WHERE cycle_id = p_cycle_id
    AND state IN ('reserved', 'publishing', 'uncertain');
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'release_cas_failed';
  END IF;

  UPDATE quota.project_usage_periods
  SET reserved_events = reserved_events - v_cycle.reserved_events,
      reserved_bytes = reserved_bytes - v_cycle.reserved_bytes,
      updated_at = v_now
  WHERE project_id = v_cycle.project_id
    AND period_start = v_cycle.period_start;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows <> 1 THEN
    RAISE EXCEPTION 'original_usage_period_missing';
  END IF;

  UPDATE quota.event_admission_links
  SET state = 'released'
  WHERE cycle_id = p_cycle_id
    AND state = 'active';

  FOR v_project_id, v_environment, v_event_id IN
    SELECT l.project_id, l.environment, l.event_id
    FROM quota.event_admission_links AS l
    WHERE l.cycle_id = p_cycle_id
    ORDER BY l.event_id
  LOOP
    SELECT i.tombstone, i.first_admission_ms
    INTO v_tombstone, v_first_admission_ms
    FROM quota.event_admission_index AS i
    WHERE i.project_id = v_project_id
      AND i.environment = v_environment
      AND i.event_id = v_event_id
    FOR UPDATE;
    IF NOT FOUND OR v_tombstone OR v_first_admission_ms = 0 THEN
      CONTINUE;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM quota.event_admission_links AS l
      JOIN quota.admission_reservations AS r
        ON r.cycle_id = l.cycle_id
       AND r.project_id = l.project_id
       AND r.environment = l.environment
      WHERE l.project_id = v_project_id
        AND l.environment = v_environment
        AND l.event_id = v_event_id
        AND l.state = 'active'
        AND r.state IN ('reserved', 'publishing', 'uncertain', 'confirmed')
    ) THEN
      UPDATE quota.event_admission_index AS i
      SET state = 'released',
          first_admission_ms = NULL,
          updated_at = v_now
      WHERE i.project_id = v_project_id
        AND i.environment = v_environment
        AND i.event_id = v_event_id
        AND NOT i.tombstone
        AND (i.first_admission_ms IS NULL OR i.first_admission_ms <> 0);
    END IF;
  END LOOP;

  INSERT INTO quota.reconciliation_events (
    cycle_id, action, actor_id, reason, evidence_ref, verified_attempt_fences, created_at
  ) VALUES (
    p_cycle_id, 'operator_release', p_actor_id, p_reason, p_evidence_ref, v_verified_fences, v_now
  );

  RETURN jsonb_build_object(
    'status', 'released',
    'cycle_id', p_cycle_id,
    'idempotent', false
  );
END;
$fn$;

CREATE OR REPLACE FUNCTION quota.resolve_event_admissions(
  p_events jsonb
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_count integer;
  v_records jsonb;
BEGIN
  IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;
  v_count := jsonb_array_length(p_events);
  IF v_count < 1 OR v_count > 100 THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_events) AS e(item)
    WHERE jsonb_typeof(e.item) <> 'object'
      OR jsonb_typeof(e.item -> 'project_id') <> 'string'
      OR jsonb_typeof(e.item -> 'environment') <> 'string'
      OR jsonb_typeof(e.item -> 'event_id') <> 'string'
      OR char_length(trim(e.item ->> 'project_id')) NOT BETWEEN 1 AND 128
      OR char_length(e.item ->> 'project_id') > 128
      OR char_length(trim(e.item ->> 'environment')) NOT BETWEEN 1 AND 64
      OR char_length(e.item ->> 'environment') > 64
      OR (e.item ->> 'event_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) THEN
    RAISE EXCEPTION 'invalid_request';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_events) AS e(item)
    GROUP BY e.item ->> 'project_id', e.item ->> 'environment', (e.item ->> 'event_id')::uuid
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'duplicate_event_id';
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'project_id', i.project_id,
        'environment', i.environment,
        'event_id', i.event_id::text,
        'digest', i.digest,
        'digest_key_version', i.digest_key_version,
        'epoch', i.epoch,
        'first_admission_ms', i.first_admission_ms,
        'state', i.state,
        'tombstone', i.tombstone,
        'tombstone_ms', i.tombstone_ms,
        'has_active_link', EXISTS (
          SELECT 1
          FROM quota.event_admission_links AS l
          JOIN quota.admission_reservations AS r
            ON r.cycle_id = l.cycle_id
           AND r.project_id = l.project_id
           AND r.environment = l.environment
          WHERE l.project_id = i.project_id
            AND l.environment = i.environment
            AND l.event_id = i.event_id
            AND l.epoch = i.epoch
            AND l.state = 'active'
            AND r.state IN ('reserved', 'publishing', 'uncertain', 'confirmed')
        )
      )
      ORDER BY i.project_id, i.environment, i.event_id
    ),
    '[]'::jsonb
  ) INTO v_records
  FROM jsonb_array_elements(p_events) AS req(item)
  JOIN quota.event_admission_index AS i
    ON i.project_id = req.item ->> 'project_id'
   AND i.environment = req.item ->> 'environment'
   AND i.event_id = (req.item ->> 'event_id')::uuid;

  RETURN jsonb_build_object('records', v_records);
END;
$fn$;

REVOKE ALL ON ALL TABLES IN SCHEMA quota FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA quota FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA quota FROM PUBLIC;

GRANT USAGE ON SCHEMA quota TO spectro_quota_reserver;
GRANT EXECUTE ON FUNCTION quota.admit(
  text, text, text, text, bigint, jsonb, jsonb, jsonb
) TO spectro_quota_reserver;
GRANT EXECUTE ON FUNCTION quota.admit(
  text, text, text, text, bigint, jsonb, jsonb, jsonb, integer
) TO spectro_quota_reserver;
GRANT EXECUTE ON FUNCTION quota.finish_attempt(
  bigint, bigint, text, text, text, bigint, boolean
) TO spectro_quota_reserver;

GRANT USAGE ON SCHEMA quota TO spectro_quota_processor;
GRANT EXECUTE ON FUNCTION quota.resolve_event_admissions(jsonb)
  TO spectro_quota_processor;

GRANT USAGE ON SCHEMA quota TO spectro_quota_reconciler;
GRANT EXECUTE ON FUNCTION quota.list_unresolved_reservations(
  integer, bigint, boolean, integer
) TO spectro_quota_reconciler;
GRANT EXECUTE ON FUNCTION quota.unresolved_reservation_metrics()
  TO spectro_quota_reconciler;
GRANT EXECUTE ON FUNCTION quota.reconcile_ack(
  bigint, text, text, text, text, bigint
) TO spectro_quota_reconciler;

-- quota.operator_release remains executable only by spectro_quota_owner.

RESET ROLE;
