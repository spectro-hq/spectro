\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION quota.check_known_answer(
  p_version integer,
  p_input text,
  p_expected text,
  p_supplied_key text
) RETURNS boolean
LANGUAGE sql
AS $$
  SELECT CASE
    WHEN p_version IS NULL OR p_version <= 0
      OR p_input IS NULL OR p_input = ''
      OR p_expected IS NULL OR p_expected !~ '^[0-9a-f]{64}$'
      OR p_supplied_key IS NULL OR p_supplied_key = '' THEN false
    ELSE coalesce(encode(public.hmac(p_input, p_supplied_key, 'sha256'), 'hex') = p_expected, false)
  END;
$$;

CREATE OR REPLACE FUNCTION quota.apply_recovery_policy(
  p_policy_text text,
  p_signature text,
  p_policy_key text,
  p_minimum_revision bigint
) RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_policy jsonb;
  v_revision bigint;
  v_floor bigint;
  v_key_versions integer[];
  v_retired jsonb;
BEGIN
  IF p_policy_text IS NULL OR btrim(p_policy_text) = ''
    OR p_signature IS NULL OR p_signature !~ '^[0-9a-f]{64}$'
    OR p_policy_key IS NULL OR p_policy_key = ''
    OR p_minimum_revision IS NULL OR p_minimum_revision <= 0 THEN
    RAISE EXCEPTION 'invalid_recovery_policy';
  END IF;
  IF encode(public.hmac(p_policy_text, p_policy_key, 'sha256'), 'hex') IS DISTINCT FROM p_signature THEN
    RAISE EXCEPTION 'policy_authentication_failed';
  END IF;
  v_policy := p_policy_text::jsonb;
  IF jsonb_typeof(v_policy) IS DISTINCT FROM 'object'
    OR v_policy ->> 'revision' IS NULL
    OR v_policy ->> 'recoveryFloorMs' IS NULL
    OR jsonb_typeof(v_policy -> 'requiredKeyVersions') IS DISTINCT FROM 'array'
    OR jsonb_array_length(v_policy -> 'requiredKeyVersions') = 0
    OR jsonb_typeof(v_policy -> 'retired') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid_recovery_policy';
  END IF;
  v_revision := (v_policy ->> 'revision')::bigint;
  v_floor := (v_policy ->> 'recoveryFloorMs')::bigint;
  SELECT array_agg(value::integer) INTO v_key_versions
  FROM jsonb_array_elements_text(v_policy -> 'requiredKeyVersions') AS value;
  IF v_revision IS NULL OR v_revision <= 0 OR v_floor IS NULL OR v_floor < 0
    OR v_key_versions IS NULL OR cardinality(v_key_versions) = 0
    OR EXISTS (
      SELECT 1 FROM unnest(v_key_versions) AS version(value)
      WHERE value IS NULL OR value <= 0
    )
    OR (SELECT count(*) FROM unnest(v_key_versions)) <> (SELECT count(DISTINCT value) FROM unnest(v_key_versions) AS version(value)) THEN
    RAISE EXCEPTION 'invalid_recovery_policy';
  END IF;
  IF v_revision < p_minimum_revision THEN
    RAISE EXCEPTION 'stale_policy';
  END IF;
  FOR v_retired IN SELECT jsonb_array_elements(v_policy -> 'retired')
  LOOP
    IF jsonb_typeof(v_retired) IS DISTINCT FROM 'array' OR jsonb_array_length(v_retired) <> 2
      OR nullif(btrim(v_retired ->> 0), '') IS NULL
      OR nullif(btrim(v_retired ->> 1), '') IS NULL THEN
      RAISE EXCEPTION 'invalid_recovery_policy';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM quota.retention_state WHERE singleton) THEN
    RAISE EXCEPTION 'retention state missing';
  END IF;

  UPDATE quota.retention_state
  SET recovery_floor_ms = greatest(recovery_floor_ms, v_floor),
      recovery_policy_revision = v_revision,
      recovery_policy_minimum = p_minimum_revision
  WHERE singleton;
  FOR v_retired IN SELECT jsonb_array_elements(v_policy -> 'retired')
  LOOP
    INSERT INTO quota.retired_scopes(project, environment, barrier_revision, reason)
    VALUES (v_retired ->> 0, v_retired ->> 1, v_revision, 'scope_retirement')
    ON CONFLICT (project, environment) DO UPDATE
    SET barrier_revision = greatest(quota.retired_scopes.barrier_revision, excluded.barrier_revision);
  END LOOP;
  UPDATE quota.scope_recovery
  SET is_open = false, required_key_versions = v_key_versions;
  RETURN v_revision;
END;
$$;

CREATE OR REPLACE FUNCTION quota.open_restored_scope(
  p_project text,
  p_environment text,
  p_available_versions integer[],
  p_manifest_matches boolean
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_scope quota.scope_recovery%ROWTYPE;
  v_required integer[];
  v_policy_revision bigint;
  v_policy_minimum bigint;
BEGIN
  IF nullif(btrim(p_project), '') IS NULL OR nullif(btrim(p_environment), '') IS NULL THEN
    RETURN 'quarantined';
  END IF;
  SELECT * INTO v_scope FROM quota.scope_recovery
  WHERE project = p_project AND environment = p_environment FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'quarantined';
  END IF;
  IF EXISTS (
    SELECT 1 FROM quota.retired_scopes
    WHERE project = p_project AND environment = p_environment
  ) THEN
    UPDATE quota.scope_recovery SET is_open = false
    WHERE project = p_project AND environment = p_environment;
    RETURN 'retired';
  END IF;

  SELECT recovery_policy_revision, recovery_policy_minimum
  INTO v_policy_revision, v_policy_minimum FROM quota.retention_state WHERE singleton;
  SELECT array_agg(DISTINCT digest_key_version) INTO v_required
  FROM (
    SELECT digest_key_version FROM quota.event_index
    WHERE project = p_project AND environment = p_environment
    UNION
    SELECT digest_key_version FROM quota.submissions
    WHERE project = p_project AND environment = p_environment
  ) dependencies;

  IF p_manifest_matches IS NOT TRUE
    OR v_policy_revision IS NULL OR v_policy_minimum IS NULL OR v_policy_revision < v_policy_minimum
    OR p_available_versions IS NULL OR cardinality(p_available_versions) = 0
    OR EXISTS (
      SELECT 1 FROM unnest(p_available_versions) AS version(value)
      WHERE value IS NULL OR value <= 0
    )
    OR (SELECT count(*) FROM unnest(p_available_versions)) <>
       (SELECT count(DISTINCT value) FROM unnest(p_available_versions) AS version(value))
    OR v_scope.required_key_versions IS NULL OR cardinality(v_scope.required_key_versions) = 0
    OR EXISTS (
      SELECT 1 FROM unnest(v_scope.required_key_versions) AS version(value)
      WHERE value IS NULL OR value <= 0
    )
    OR v_required IS NULL OR cardinality(v_required) = 0
    OR EXISTS (
      SELECT 1 FROM unnest(v_required) AS version(value)
      WHERE value IS NULL OR value <= 0
        OR NOT (value = ANY(p_available_versions))
        OR NOT (value = ANY(v_scope.required_key_versions))
    )
    OR EXISTS (
      SELECT 1 FROM unnest(p_available_versions) AS version(value)
      WHERE NOT (value = ANY(v_scope.required_key_versions))
    )
    OR EXISTS (
      SELECT 1 FROM quota.submissions s
      WHERE s.project = p_project AND s.environment = p_environment
        AND (s.latest_cycle IS NULL OR NOT EXISTS (
          SELECT 1 FROM quota.cycles c WHERE c.cycle_id = s.latest_cycle
        ))
    )
    OR EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND (SELECT count(*) FROM quota.event_links l WHERE l.cycle_id = c.cycle_id) <> c.reserved_events
    )
    OR EXISTS (
      SELECT 1 FROM quota.event_index i
      WHERE i.project = p_project AND i.environment = p_environment
        AND ((i.state = 'released' AND i.first_ms IS NOT NULL)
          OR (i.state <> 'released' AND i.first_ms IS NULL))
    )
    OR EXISTS (
      SELECT 1 FROM quota.event_links l
      JOIN quota.event_index i ON i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
      WHERE l.project = p_project AND l.environment = p_environment
        AND l.state = 'active' AND l.epoch <> i.epoch
    ) THEN
    UPDATE quota.scope_recovery SET is_open = false
    WHERE project = p_project AND environment = p_environment;
    RETURN 'quarantined';
  END IF;

  UPDATE quota.scope_recovery SET is_open = true
  WHERE project = p_project AND environment = p_environment;
  RETURN 'open';
END;
$$;

CREATE OR REPLACE FUNCTION quota.visible_count(
  p_project text,
  p_environment text,
  p_now_ms bigint
) RETURNS bigint
LANGUAGE sql
AS $$
  SELECT count(*)::bigint
  FROM quota.event_store s
  JOIN quota.event_index i USING (project, environment, event_id)
  CROSS JOIN quota.retention_state r
  JOIN quota.scope_recovery recovery USING (project, environment)
  WHERE s.project = p_project AND s.environment = p_environment
    AND recovery.is_open
    AND NOT EXISTS (
      SELECT 1 FROM quota.retired_scopes retired
      WHERE retired.project = s.project AND retired.environment = s.environment
    )
    AND i.first_ms IS NOT NULL AND i.first_ms = s.admitted_at_ms
    AND (CASE WHEN s.admitted_at_ms > 0 THEN s.admitted_at_ms ELSE r.legacy_cutover_ms END)
        + r.candidate_interval_ms > greatest(p_now_ms, r.recovery_floor_ms)
    AND NOT (i.tombstone AND coalesce(i.tombstone_ms, 0) <= greatest(p_now_ms, r.recovery_floor_ms));
$$;

CREATE OR REPLACE FUNCTION quota.processor_apply(
  p_project text,
  p_environment text,
  p_event_ids uuid[],
  p_event_digests jsonb[],
  p_payloads jsonb[],
  p_now_ms bigint
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  v_index quota.event_index%ROWTYPE;
  v_digest text;
  v_anchor bigint;
  v_cutover bigint;
  v_interval bigint;
  v_floor bigint;
  v_effective_now bigint;
  v_processed integer := 0;
  v_skipped integer := 0;
  i integer;
BEGIN
  IF coalesce(array_length(p_event_ids, 1), 0) < 1
    OR coalesce(array_length(p_event_digests, 1), 0) <> array_length(p_event_ids, 1)
    OR coalesce(array_length(p_payloads, 1), 0) <> array_length(p_event_ids, 1) THEN
    RAISE EXCEPTION 'invalid processor fixture';
  END IF;
  IF EXISTS (
    SELECT 1 FROM quota.retired_scopes
    WHERE project = p_project AND environment = p_environment
  ) THEN
    RAISE EXCEPTION 'scope_retired';
  END IF;
  IF NOT coalesce((
    SELECT is_open FROM quota.scope_recovery
    WHERE project = p_project AND environment = p_environment
  ), false) THEN
    RAISE EXCEPTION 'recovery_closed';
  END IF;
  SELECT legacy_cutover_ms, candidate_interval_ms, recovery_floor_ms
  INTO v_cutover, v_interval, v_floor FROM quota.retention_state;
  v_effective_now := greatest(p_now_ms, v_floor);

  FOR i IN 1..array_length(p_event_ids, 1) LOOP
    SELECT * INTO v_index FROM quota.event_index
    WHERE project = p_project AND environment = p_environment AND event_id = p_event_ids[i];
    IF NOT FOUND THEN
      RAISE EXCEPTION 'index_unavailable';
    END IF;
    v_digest := p_event_digests[i] ->> v_index.digest_key_version::text;
    IF v_digest IS NULL THEN
      RAISE EXCEPTION 'key_unavailable';
    END IF;
    IF v_digest <> v_index.digest OR v_index.first_ms IS NULL THEN
      RAISE EXCEPTION 'admission_conflict';
    END IF;
    v_anchor := CASE WHEN v_index.first_ms > 0 THEN v_index.first_ms ELSE v_cutover END;
    IF v_anchor + v_interval <= v_effective_now
      OR (v_index.tombstone AND coalesce(v_index.tombstone_ms, 0) <= v_effective_now) THEN
      v_skipped := v_skipped + 1;
      CONTINUE;
    END IF;
    INSERT INTO quota.event_store(project, environment, event_id, payload, admitted_at_ms, processed_at_ms)
    VALUES (
      p_project, p_environment, p_event_ids[i], p_payloads[i], v_index.first_ms, p_now_ms
    )
    ON CONFLICT (project, environment, event_id) DO UPDATE
    SET payload = excluded.payload, processed_at_ms = excluded.processed_at_ms;
    IF coalesce(v_index.first_ms, 0) = 0 THEN
      UPDATE quota.event_store SET admitted_at_ms = 0
      WHERE project = p_project AND environment = p_environment AND event_id = p_event_ids[i];
    END IF;
    v_processed := v_processed + 1;
  END LOOP;
  RETURN jsonb_build_object('processed', v_processed, 'skipped', v_skipped);
END;
$$;

CREATE OR REPLACE FUNCTION quota.manifest_rows(p_fault text DEFAULT 'complete')
RETURNS SETOF text
LANGUAGE sql
AS $$
  SELECT 'usage|' || row_to_json(u)::text FROM (
    SELECT * FROM quota.project_usage ORDER BY project, period_start
  ) u
  UNION ALL
  SELECT 'bucket|' || row_to_json(b)::text FROM (
    SELECT * FROM quota.rate_buckets ORDER BY scope_type, scope_id, resource
  ) b
  UNION ALL
  SELECT 'submission|' || row_to_json(s)::text FROM (
    SELECT * FROM quota.submissions ORDER BY project, environment, submission_id
  ) s
  UNION ALL
  SELECT 'cycle|' || row_to_json(c)::text FROM (
    SELECT cycle_id, project, environment, submission_id, cycle_seq, period_start,
      candidate_ms, reserved_events, reserved_bytes,
      CASE WHEN p_fault = 'lost_uncertainty' AND project = 'prj_fence' AND state = 'uncertain'
        THEN 'confirmed' ELSE state END AS state,
      sticky_uncertainty, fence, attempt_token IS NOT NULL AS has_lease,
      lease_expires_at, positive_evidence
    FROM quota.cycles ORDER BY cycle_id
  ) c
  UNION ALL
  SELECT 'attempt|' || row_to_json(a)::text FROM (
    SELECT cycle_id, fence, outcome, positive_evidence, updated_at
    FROM quota.attempts ORDER BY cycle_id, fence
  ) a
  UNION ALL
  SELECT 'identity|' || row_to_json(i)::text FROM (
    SELECT project, environment, event_id, digest, digest_key_version, epoch,
      CASE WHEN p_fault = 'renewed_anchor' AND project = 'prj_history' AND first_ms > 0
        THEN first_ms + 1 ELSE first_ms END AS first_ms,
      state, tombstone, tombstone_ms
    FROM quota.event_index
    WHERE NOT (
      p_fault = 'missing_identity'
      AND (project, environment, event_id) = (
        SELECT project, environment, event_id FROM quota.event_index ORDER BY project, environment, event_id LIMIT 1
      )
    )
    ORDER BY project, environment, event_id
  ) i
  UNION ALL
  SELECT 'link|' || row_to_json(l)::text FROM (
    SELECT project, environment, event_id, epoch, cycle_id, state FROM quota.event_links
    WHERE NOT (
      p_fault = 'missing_link'
      AND (project, environment, event_id, epoch, cycle_id) = (
        SELECT project, environment, event_id, epoch, cycle_id
        FROM quota.event_links ORDER BY project, environment, event_id, epoch, cycle_id LIMIT 1
      )
    )
    ORDER BY project, environment, event_id, epoch, cycle_id
  ) l
  UNION ALL
  SELECT 'store|' || row_to_json(s)::text FROM (
    SELECT project, environment, event_id, md5(payload::text) AS payload_digest,
      admitted_at_ms, processed_at_ms
    FROM quota.event_store ORDER BY project, environment, event_id
  ) s;
$$;
