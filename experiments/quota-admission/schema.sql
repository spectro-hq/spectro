\set ON_ERROR_STOP on
CREATE EXTENSION pgcrypto;
CREATE SCHEMA quota;

CREATE TABLE quota.write_keys (
  key_id text PRIMARY KEY,
  project text NOT NULL,
  environment text NOT NULL,
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE quota.policies (
  project text PRIMARY KEY,
  monthly_events bigint NOT NULL CHECK (monthly_events >= 0),
  monthly_bytes bigint NOT NULL CHECK (monthly_bytes >= 0),
  key_event_capacity numeric NOT NULL CHECK (key_event_capacity > 0),
  key_event_refill numeric NOT NULL CHECK (key_event_refill > 0),
  project_event_capacity numeric NOT NULL CHECK (project_event_capacity > 0),
  project_event_refill numeric NOT NULL CHECK (project_event_refill > 0),
  key_byte_capacity numeric NOT NULL CHECK (key_byte_capacity > 0),
  key_byte_refill numeric NOT NULL CHECK (key_byte_refill > 0),
  project_byte_capacity numeric NOT NULL CHECK (project_byte_capacity > 0),
  project_byte_refill numeric NOT NULL CHECK (project_byte_refill > 0),
  current_digest_version integer NOT NULL CHECK (current_digest_version > 0)
);

CREATE TABLE quota.project_usage (
  project text NOT NULL,
  period_start timestamptz NOT NULL,
  reserved_events bigint NOT NULL DEFAULT 0 CHECK (reserved_events >= 0),
  reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
  PRIMARY KEY (project, period_start)
);

CREATE TABLE quota.rate_buckets (
  scope_type text NOT NULL CHECK (scope_type IN ('key', 'project')),
  scope_id text NOT NULL,
  resource text NOT NULL CHECK (resource IN ('events', 'bytes')),
  tokens numeric NOT NULL CHECK (tokens >= 0),
  refilled_at timestamptz NOT NULL,
  PRIMARY KEY (scope_type, scope_id, resource)
);

CREATE TABLE quota.submissions (
  project text NOT NULL,
  environment text NOT NULL,
  submission_id text NOT NULL CHECK (submission_id ~ '^[0-9a-f]{64}$'),
  batch_digest text NOT NULL CHECK (batch_digest ~ '^[0-9a-f]{64}$'),
  digest_key_version integer NOT NULL,
  latest_cycle bigint,
  cycle_seq bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (project, environment, submission_id)
);

CREATE TABLE quota.cycles (
  cycle_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project text NOT NULL,
  environment text NOT NULL,
  submission_id text NOT NULL,
  cycle_seq bigint NOT NULL,
  period_start timestamptz NOT NULL,
  candidate_ms bigint NOT NULL,
  reserved_events bigint NOT NULL CHECK (reserved_events > 0),
  reserved_bytes bigint NOT NULL CHECK (reserved_bytes > 0),
  state text NOT NULL CHECK (state IN ('publishing', 'uncertain', 'confirmed', 'released')),
  sticky_uncertainty boolean NOT NULL DEFAULT false,
  fence bigint NOT NULL DEFAULT 0,
  attempt_token text,
  lease_expires_at timestamptz,
  positive_evidence boolean NOT NULL DEFAULT false,
  FOREIGN KEY (project, environment, submission_id)
    REFERENCES quota.submissions ON DELETE RESTRICT,
  UNIQUE (project, environment, submission_id, cycle_seq)
);

CREATE TABLE quota.attempts (
  cycle_id bigint NOT NULL REFERENCES quota.cycles ON DELETE RESTRICT,
  fence bigint NOT NULL,
  attempt_token text NOT NULL UNIQUE,
  outcome text NOT NULL CHECK (outcome IN (
    'publishing', 'ack', 'refused', 'uncertain', 'stale_ack', 'stale_refused', 'stale_uncertain'
  )),
  positive_evidence boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (cycle_id, fence)
);

CREATE TABLE quota.event_index (
  project text NOT NULL,
  environment text NOT NULL,
  event_id uuid NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  digest_key_version integer NOT NULL,
  epoch bigint NOT NULL,
  first_ms bigint,
  state text NOT NULL CHECK (state IN ('pending', 'uncertain', 'confirmed', 'released')),
  tombstone boolean NOT NULL DEFAULT false,
  tombstone_ms bigint,
  PRIMARY KEY (project, environment, event_id)
);

CREATE TABLE quota.event_links (
  project text NOT NULL,
  environment text NOT NULL,
  event_id uuid NOT NULL,
  epoch bigint NOT NULL,
  cycle_id bigint NOT NULL REFERENCES quota.cycles ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released')),
  PRIMARY KEY (project, environment, event_id, epoch, cycle_id),
  FOREIGN KEY (project, environment, event_id)
    REFERENCES quota.event_index ON DELETE RESTRICT
);

CREATE TABLE quota.event_store (
  project text NOT NULL,
  environment text NOT NULL,
  event_id uuid NOT NULL,
  payload jsonb NOT NULL,
  admitted_at_ms bigint NOT NULL,
  processed_at_ms bigint NOT NULL,
  PRIMARY KEY (project, environment, event_id)
);

CREATE TABLE quota.retired_scopes (
  project text NOT NULL,
  environment text NOT NULL,
  barrier_revision bigint NOT NULL,
  reason text NOT NULL CHECK (reason IN ('scope_retirement', 'erasure_simulation')),
  PRIMARY KEY (project, environment)
);

CREATE TABLE quota.scope_recovery (
  project text NOT NULL,
  environment text NOT NULL,
  is_open boolean NOT NULL DEFAULT false,
  required_key_versions integer[] NOT NULL,
  PRIMARY KEY (project, environment)
);

CREATE TABLE quota.retention_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  candidate_interval_ms bigint NOT NULL DEFAULT 2592000000 CHECK (candidate_interval_ms = 2592000000),
  legacy_cutover_ms bigint NOT NULL,
  recovery_floor_ms bigint NOT NULL DEFAULT 0,
  recovery_policy_revision bigint,
  recovery_policy_minimum bigint,
  CHECK (recovery_policy_revision IS NULL OR recovery_policy_revision > 0),
  CHECK (recovery_policy_minimum IS NULL OR recovery_policy_minimum > 0)
);

CREATE OR REPLACE FUNCTION quota.add_policy(
  p_project text,
  p_monthly_events bigint,
  p_monthly_bytes bigint,
  p_current_digest_version integer DEFAULT 1,
  p_profile text DEFAULT 'A'
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_profile <> 'A' THEN
    RAISE EXCEPTION 'only synthetic candidate A is encoded';
  END IF;
  INSERT INTO quota.policies (
    project, monthly_events, monthly_bytes,
    key_event_capacity, key_event_refill, project_event_capacity, project_event_refill,
    key_byte_capacity, key_byte_refill, project_byte_capacity, project_byte_refill,
    current_digest_version
  ) VALUES (
    p_project, p_monthly_events, p_monthly_bytes,
    100, 20, 500, 100,
    1048576, 262144, 4194304, 1048576,
    p_current_digest_version
  );
END;
$$;

CREATE OR REPLACE FUNCTION quota.add_key(
  p_key_id text,
  p_project text,
  p_environment text
) RETURNS void
LANGUAGE sql
AS $$
  INSERT INTO quota.write_keys(key_id, project, environment)
  VALUES (p_key_id, p_project, p_environment);
  INSERT INTO quota.scope_recovery(project, environment, required_key_versions)
  VALUES (p_project, p_environment, ARRAY[1, 2])
  ON CONFLICT (project, environment) DO NOTHING;
$$;

CREATE OR REPLACE FUNCTION quota.assert_equal(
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

CREATE OR REPLACE FUNCTION quota.period_for(p_now timestamptz)
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT date_trunc('month', p_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
$$;
