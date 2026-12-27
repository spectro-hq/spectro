-- ADR-067 bounded default-off PR 2: additive quota schema, roles, and the
-- narrow reservation function. All activation switches default to `off`.
-- This migration adds no logical expiry, physical deletion, retention TTL,
-- self-serve, or production wiring. No DELETE/TRUNCATE/DROP statements exist
-- in the runtime quota functions.
--
-- Lock order inside quota.admit (deterministic per scope):
--   1. shared write-key serialization (transaction advisory lock keyed by key ID)
--   2. policy row (FOR SHARE)
--   3. submission row (ON CONFLICT insert + FOR UPDATE)
--   4. project monthly usage period (FOR UPDATE)
--   5. project event bucket, project byte bucket
--   6. key event bucket, key byte bucket
--   7. event admission index rows in ascending UUID order
--
-- Existing-submission duplicates keep the same order for submission,
-- reservation, and event index rows, validate every event identity and its
-- recorded digest version, and never touch usage or bucket counters.
--
-- Any rejection raises out of the block and rolls back every write, including
-- bucket refill and submission/usage rows, leaving zero partial deduction.

DO $role_setup$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_owner') THEN
    CREATE ROLE spectro_quota_owner
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_reserver') THEN
    CREATE ROLE spectro_quota_reserver
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_processor') THEN
    CREATE ROLE spectro_quota_processor
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spectro_quota_reader') THEN
    CREATE ROLE spectro_quota_reader
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname IN (
      'spectro_quota_owner', 'spectro_quota_reserver',
      'spectro_quota_processor', 'spectro_quota_reader'
    )
      AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Unexpected privileges on a quota role';
  END IF;
END
$role_setup$;

-- The migration account creates the quota schema for the dedicated owner so
-- the quota owner never needs CREATE privilege on the database.
CREATE SCHEMA IF NOT EXISTS quota AUTHORIZATION spectro_quota_owner;

-- The quota owner only reads the four non-secret write-key identity/scope
-- columns needed to revalidate an active key. It has no Console table access.
GRANT USAGE ON SCHEMA public TO spectro_quota_owner;
GRANT SELECT (id, project_id, environment, revoked_at)
  ON public.project_write_keys TO spectro_quota_owner;

SET ROLE spectro_quota_owner;

REVOKE ALL ON SCHEMA quota FROM PUBLIC;

CREATE TABLE quota.service_switches (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  quota_mode text NOT NULL DEFAULT 'off'
    CHECK (quota_mode IN ('off', 'shadow', 'enforce')),
  retention_mode text NOT NULL DEFAULT 'off'
    CHECK (retention_mode IN ('off', 'logical', 'physical')),
  self_serve_mode text NOT NULL DEFAULT 'off'
    CHECK (self_serve_mode IN ('off', 'waitlist', 'oidc')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO quota.service_switches (singleton) VALUES (true);

CREATE TABLE quota.project_admission_policies (
  project_id varchar(128) PRIMARY KEY
    CHECK (char_length(trim(project_id)) > 0),
  revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
  mode text NOT NULL DEFAULT 'off'
    CHECK (mode IN ('off', 'shadow', 'enforce')),
  monthly_events bigint NOT NULL CHECK (monthly_events >= 0),
  monthly_bytes bigint NOT NULL CHECK (monthly_bytes >= 0),
  -- Every burst profile must hold the protocol maximum 100-item / 1 MiB envelope.
  key_event_capacity numeric NOT NULL CHECK (key_event_capacity >= 100),
  key_event_refill numeric NOT NULL CHECK (key_event_refill > 0),
  project_event_capacity numeric NOT NULL CHECK (project_event_capacity >= 100),
  project_event_refill numeric NOT NULL CHECK (project_event_refill > 0),
  key_byte_capacity numeric NOT NULL CHECK (key_byte_capacity >= 1048576),
  key_byte_refill numeric NOT NULL CHECK (key_byte_refill > 0),
  project_byte_capacity numeric NOT NULL CHECK (project_byte_capacity >= 1048576),
  project_byte_refill numeric NOT NULL CHECK (project_byte_refill > 0),
  current_digest_version integer NOT NULL DEFAULT 1
    CHECK (current_digest_version > 0),
  effective_at timestamptz NOT NULL DEFAULT now(),
  operator_audit_ref varchar(256) NOT NULL
    CHECK (char_length(trim(operator_audit_ref)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE quota.admission_rate_buckets (
  scope_type text NOT NULL CHECK (scope_type IN ('key', 'project')),
  scope_id text NOT NULL CHECK (char_length(scope_id) BETWEEN 1 AND 128),
  resource text NOT NULL CHECK (resource IN ('events', 'bytes')),
  tokens numeric NOT NULL CHECK (tokens >= 0),
  refilled_at timestamptz NOT NULL,
  PRIMARY KEY (scope_type, scope_id, resource)
);

CREATE TABLE quota.project_usage_periods (
  project_id varchar(128) NOT NULL,
  period_start timestamptz NOT NULL,
  reserved_events bigint NOT NULL DEFAULT 0 CHECK (reserved_events >= 0),
  reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, period_start)
);

CREATE TABLE quota.admission_submissions (
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  submission_id varchar(64) NOT NULL
    CHECK (submission_id ~ '^[0-9a-f]{64}$'),
  batch_digest varchar(64) NOT NULL
    CHECK (batch_digest ~ '^[0-9a-f]{64}$'),
  digest_key_version integer NOT NULL CHECK (digest_key_version > 0),
  latest_cycle_id bigint,
  cycle_seq bigint NOT NULL DEFAULT 0 CHECK (cycle_seq >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, environment, submission_id)
);

CREATE TABLE quota.admission_reservations (
  cycle_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  submission_id varchar(64) NOT NULL
    CHECK (submission_id ~ '^[0-9a-f]{64}$'),
  cycle_seq bigint NOT NULL CHECK (cycle_seq > 0),
  period_start timestamptz NOT NULL,
  candidate_ms bigint NOT NULL CHECK (candidate_ms >= 0),
  reserved_events bigint NOT NULL CHECK (reserved_events BETWEEN 1 AND 100),
  reserved_bytes bigint NOT NULL CHECK (reserved_bytes BETWEEN 1 AND 1048576),
  mode text NOT NULL CHECK (mode IN ('shadow', 'enforce')),
  state text NOT NULL DEFAULT 'reserved'
    CHECK (state IN ('reserved', 'publishing', 'uncertain', 'confirmed', 'released')),
  sticky_uncertainty boolean NOT NULL DEFAULT false,
  fence bigint NOT NULL DEFAULT 0 CHECK (fence >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, environment, submission_id)
    REFERENCES quota.admission_submissions (project_id, environment, submission_id)
    ON DELETE RESTRICT,
  UNIQUE (project_id, environment, submission_id, cycle_seq),
  UNIQUE (cycle_id, project_id, environment),
  UNIQUE (project_id, environment, submission_id, cycle_id)
);

ALTER TABLE quota.admission_submissions
  ADD CONSTRAINT admission_submissions_latest_cycle_fk
  FOREIGN KEY (project_id, environment, submission_id, latest_cycle_id)
  REFERENCES quota.admission_reservations (project_id, environment, submission_id, cycle_id)
  ON DELETE RESTRICT;

CREATE TABLE quota.event_admission_index (
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  event_id uuid NOT NULL,
  digest varchar(64) NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  digest_key_version integer NOT NULL CHECK (digest_key_version > 0),
  epoch bigint NOT NULL CHECK (epoch > 0),
  first_admission_ms bigint CHECK (first_admission_ms IS NULL OR first_admission_ms >= 0),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'uncertain', 'confirmed', 'released')),
  tombstone boolean NOT NULL DEFAULT false,
  tombstone_ms bigint CHECK (tombstone_ms IS NULL OR tombstone_ms >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, environment, event_id),
  CHECK (
    (tombstone AND tombstone_ms IS NOT NULL)
    OR (NOT tombstone AND tombstone_ms IS NULL)
  ),
  FOREIGN KEY (epoch, project_id, environment)
    REFERENCES quota.admission_reservations (cycle_id, project_id, environment)
    ON DELETE RESTRICT
);

CREATE TABLE quota.event_admission_links (
  project_id varchar(128) NOT NULL,
  environment varchar(64) NOT NULL,
  event_id uuid NOT NULL,
  epoch bigint NOT NULL,
  cycle_id bigint NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, environment, event_id, epoch, cycle_id),
  FOREIGN KEY (project_id, environment, event_id)
    REFERENCES quota.event_admission_index (project_id, environment, event_id)
    ON DELETE RESTRICT,
  FOREIGN KEY (cycle_id, project_id, environment)
    REFERENCES quota.admission_reservations (cycle_id, project_id, environment)
    ON DELETE RESTRICT
);

CREATE INDEX event_admission_links_cycle_idx
  ON quota.event_admission_links (cycle_id);

CREATE OR REPLACE FUNCTION quota.period_for(p_now timestamptz)
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $fn$
  SELECT date_trunc('month', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
$fn$;

CREATE OR REPLACE FUNCTION quota.refill_bucket(
  p_scope_type text,
  p_scope_id text,
  p_resource text,
  p_capacity numeric,
  p_refill numeric,
  p_now timestamptz
) RETURNS numeric
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $fn$
DECLARE
  v_tokens numeric;
  v_refilled_at timestamptz;
  v_elapsed numeric;
BEGIN
  INSERT INTO quota.admission_rate_buckets (scope_type, scope_id, resource, tokens, refilled_at)
  VALUES (p_scope_type, p_scope_id, p_resource, p_capacity, p_now)
  ON CONFLICT (scope_type, scope_id, resource) DO NOTHING;

  SELECT tokens, refilled_at INTO v_tokens, v_refilled_at
  FROM quota.admission_rate_buckets
  WHERE scope_type = p_scope_type
    AND scope_id = p_scope_id
    AND resource = p_resource
  FOR UPDATE;

  v_elapsed := greatest(
    0::numeric,
    extract(epoch FROM (p_now - v_refilled_at))::numeric
  );
  v_tokens := least(p_capacity, v_tokens + v_elapsed * p_refill);

  UPDATE quota.admission_rate_buckets
  SET tokens = v_tokens,
      refilled_at = greatest(v_refilled_at, p_now)
  WHERE scope_type = p_scope_type
    AND scope_id = p_scope_id
    AND resource = p_resource;

  RETURN v_tokens;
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
  v_event_count integer;
  v_submission quota.admission_submissions%ROWTYPE;
  v_new_version integer;
  v_batch_digest_new text;
  v_batch_digest text;
  v_existing_reservation quota.admission_reservations%ROWTYPE;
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
      -- Duplicate retries still verify every referenced event identity and
      -- its recorded digest version in deterministic UUID lock order. Missing
      -- key material, identity evidence, or links fail closed before any
      -- duplicate success is reported; no quota is deducted here.
      FOR v_event_id IN
        SELECT ids.event_id::uuid
        FROM jsonb_array_elements_text(p_event_ids) AS ids(event_id)
        ORDER BY ids.event_id::uuid
      LOOP
        SELECT * INTO v_index
        FROM quota.event_admission_index
        WHERE project_id = p_project_id
          AND environment = p_environment
          AND event_id = v_event_id
        FOR SHARE;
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

      RETURN jsonb_build_object(
        'status', 'duplicate',
        'cycle_id', v_existing_reservation.cycle_id,
        'candidate_ms', v_existing_reservation.candidate_ms,
        'period_ms', floor(extract(epoch FROM v_existing_reservation.period_start) * 1000)::bigint,
        'mode', v_existing_reservation.mode
      );
    END IF;
  END IF;

  v_now := clock_timestamp();
  v_period := quota.period_for(v_now);
  v_candidate_ms := floor(extract(epoch FROM v_now) * 1000)::bigint;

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

  -- Compute the next UTC month boundary without session-timezone conversion;
  -- timestamptz + interval '1 month' would shift with the session TimeZone/DST.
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

  INSERT INTO quota.admission_reservations (
    project_id, environment, submission_id, cycle_seq, period_start, candidate_ms,
    reserved_events, reserved_bytes, mode, state
  ) VALUES (
    p_project_id, p_environment, p_submission_id, v_submission.cycle_seq + 1,
    v_period, v_candidate_ms, v_event_count, p_canonical_bytes, v_effective_mode, 'reserved'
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
      first_admission_ms, state, tombstone, tombstone_ms
    ) VALUES (
      p_project_id, p_environment, v_event_id, v_digest_new, v_new_version,
      v_cycle_id, v_candidate_ms, 'pending', false, NULL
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

  IF v_would_reject IS NULL THEN
    RETURN jsonb_build_object(
      'status', 'reserved',
      'cycle_id', v_cycle_id,
      'candidate_ms', v_candidate_ms,
      'period_ms', floor(extract(epoch FROM v_period) * 1000)::bigint,
      'mode', v_effective_mode
    );
  END IF;
  RETURN jsonb_build_object(
    'status', 'reserved',
    'cycle_id', v_cycle_id,
    'candidate_ms', v_candidate_ms,
    'period_ms', floor(extract(epoch FROM v_period) * 1000)::bigint,
    'mode', v_effective_mode,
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

REVOKE ALL ON SCHEMA quota FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA quota FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA quota FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA quota FROM PUBLIC;

GRANT USAGE ON SCHEMA quota TO spectro_quota_reserver;
GRANT EXECUTE ON FUNCTION quota.admit(
  text, text, text, text, bigint, jsonb, jsonb, jsonb
) TO spectro_quota_reserver;

ALTER DEFAULT PRIVILEGES FOR ROLE spectro_quota_owner IN SCHEMA quota
  REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE spectro_quota_owner IN SCHEMA quota
  REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE spectro_quota_owner IN SCHEMA quota
  REVOKE ALL ON FUNCTIONS FROM PUBLIC;

RESET ROLE;

-- Serialize key revocation and scope changes with quota admission without
-- granting the quota owner write access to project_write_keys. Both the API
-- UPDATE and quota.admit take the same transaction-scoped advisory lock.
CREATE OR REPLACE FUNCTION public.quota_serialize_write_key_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_advisory_xact_lock(
      hashtextextended('spectro-write-key:' || OLD.id, 0)
    );
    RETURN OLD;
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('spectro-write-key:' || NEW.id, 0)
  );
  RETURN NEW;
END;
$fn$;

REVOKE ALL ON FUNCTION public.quota_serialize_write_key_update() FROM PUBLIC;

CREATE TRIGGER quota_serialize_write_key_update
  BEFORE UPDATE OR DELETE ON public.project_write_keys
  FOR EACH ROW
  EXECUTE FUNCTION public.quota_serialize_write_key_update();
