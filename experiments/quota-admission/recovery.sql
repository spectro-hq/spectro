\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION quota.check_known_answer(
  p_version integer,
  p_input text,
  p_expected text,
  p_supplied_key text
) RETURNS boolean
LANGUAGE sql
AS $$
  SELECT p_supplied_key IS NOT NULL
    AND encode(public.hmac(p_input, p_supplied_key, 'sha256'), 'hex') = p_expected;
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
  v_retired jsonb;
BEGIN
  IF encode(public.hmac(p_policy_text, p_policy_key, 'sha256'), 'hex') <> p_signature THEN
    RAISE EXCEPTION 'policy_authentication_failed';
  END IF;
  v_policy := p_policy_text::jsonb;
  v_revision := (v_policy ->> 'revision')::bigint;
  IF v_revision < p_minimum_revision THEN
    RAISE EXCEPTION 'stale_policy';
  END IF;
  UPDATE quota.retention_state
  SET recovery_floor_ms = greatest(recovery_floor_ms, (v_policy ->> 'recoveryFloorMs')::bigint);
  FOR v_retired IN SELECT jsonb_array_elements(v_policy -> 'retired')
  LOOP
    INSERT INTO quota.retired_scopes(project, environment, barrier_revision, reason)
    VALUES (v_retired ->> 0, v_retired ->> 1, v_revision, 'scope_retirement')
    ON CONFLICT (project, environment) DO UPDATE
    SET barrier_revision = greatest(quota.retired_scopes.barrier_revision, excluded.barrier_revision);
  END LOOP;
  UPDATE quota.scope_recovery
  SET is_open = false, required_key_versions = ARRAY(
    SELECT jsonb_array_elements_text(v_policy -> 'requiredKeyVersions')::integer
  );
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
  v_required integer[];
BEGIN
  IF EXISTS (
    SELECT 1 FROM quota.retired_scopes
    WHERE project = p_project AND environment = p_environment
  ) THEN
    UPDATE quota.scope_recovery SET is_open = false
    WHERE project = p_project AND environment = p_environment;
    RETURN 'retired';
  END IF;
  SELECT array_agg(DISTINCT digest_key_version) INTO v_required
  FROM quota.event_index WHERE project = p_project AND environment = p_environment;
  IF NOT p_manifest_matches OR EXISTS (
    SELECT 1 FROM unnest(coalesce(v_required, ARRAY[]::integer[])) version
    WHERE NOT version = ANY(coalesce(p_available_versions, ARRAY[]::integer[]))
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
