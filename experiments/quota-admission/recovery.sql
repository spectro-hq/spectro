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

CREATE OR REPLACE FUNCTION quota.scope_integrity_faults(
  p_project text,
  p_environment text
) RETURNS SETOF text
LANGUAGE sql
STABLE
AS $$
  SELECT DISTINCT fault
  FROM (
    SELECT 'missing_scope' AS fault
    WHERE NOT EXISTS (
      SELECT 1 FROM quota.scope_recovery
      WHERE project = p_project AND environment = p_environment
    )
    UNION ALL
    SELECT 'duplicate_scope'
    WHERE (
      SELECT count(*) FROM quota.scope_recovery
      WHERE project = p_project AND environment = p_environment
    ) > 1
    UNION ALL
    SELECT 'write_key_scope_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.write_keys k
      WHERE k.project = p_project AND k.environment = p_environment
        AND NOT EXISTS (
          SELECT 1 FROM quota.scope_recovery s
          WHERE s.project = k.project AND s.environment = k.environment
        )
    )
    UNION ALL
    SELECT 'scope_write_key_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.scope_recovery s
      WHERE s.project = p_project AND s.environment = p_environment
    )
    AND NOT EXISTS (
      SELECT 1 FROM quota.write_keys k
      WHERE k.project = p_project AND k.environment = p_environment
    )
    UNION ALL
    SELECT 'write_key_policy_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.write_keys k
      WHERE k.project = p_project AND k.environment = p_environment
        AND NOT EXISTS (
          SELECT 1 FROM quota.policies p
          WHERE p.project = k.project
        )
    )
    UNION ALL
    SELECT 'scope_policy_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.scope_recovery s
      WHERE s.project = p_project AND s.environment = p_environment
    )
    AND NOT EXISTS (
      SELECT 1 FROM quota.policies p
      WHERE p.project = p_project
    )
    UNION ALL
    SELECT 'duplicate_submission'
    WHERE EXISTS (
      SELECT 1 FROM quota.submissions
      WHERE project = p_project AND environment = p_environment
      GROUP BY project, environment, submission_id HAVING count(*) > 1
    )
    UNION ALL
    SELECT 'duplicate_cycle'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles
      WHERE project = p_project AND environment = p_environment
      GROUP BY project, environment, submission_id, cycle_seq HAVING count(*) > 1
    )
    UNION ALL
    SELECT 'duplicate_identity'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_index
      WHERE project = p_project AND environment = p_environment
      GROUP BY project, environment, event_id HAVING count(*) > 1
    )
    UNION ALL
    SELECT 'duplicate_link'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_links
      WHERE project = p_project AND environment = p_environment
      GROUP BY project, environment, event_id, cycle_id HAVING count(*) > 1
    )
    UNION ALL
    SELECT 'duplicate_store'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_store
      WHERE project = p_project AND environment = p_environment
      GROUP BY project, environment, event_id HAVING count(*) > 1
    )
    UNION ALL
    SELECT 'identity_state_time_mismatch'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_index
      WHERE project = p_project AND environment = p_environment
        AND ((state = 'released' AND first_ms IS NOT NULL)
          OR (state <> 'released' AND first_ms IS NULL))
    )
    UNION ALL
    SELECT 'identity_invalid_epoch'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_index
      WHERE project = p_project AND environment = p_environment
        AND (epoch < 0
          OR (epoch = 0 AND (first_ms IS DISTINCT FROM 0 OR state = 'released')))
    )
    UNION ALL
    SELECT 'identity_epoch_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_index i
      WHERE i.project = p_project AND i.environment = p_environment AND i.epoch > 0
        AND NOT EXISTS (SELECT 1 FROM quota.cycles c WHERE c.cycle_id = i.epoch)
    )
    UNION ALL
    SELECT 'identity_epoch_cross_scope'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_index i
      JOIN quota.cycles c ON c.cycle_id = i.epoch
      WHERE i.project = p_project AND i.environment = p_environment AND i.epoch > 0
        AND (c.project <> i.project OR c.environment <> i.environment)
    )
    UNION ALL
    SELECT 'foreign_identity_references_cycle'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      JOIN quota.event_index i ON i.epoch = c.cycle_id
      WHERE c.project = p_project AND c.environment = p_environment AND i.epoch > 0
        AND (i.project <> c.project OR i.environment <> c.environment)
    )
    UNION ALL
    SELECT 'link_cycle_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_links l
      WHERE l.project = p_project AND l.environment = p_environment
        AND NOT EXISTS (SELECT 1 FROM quota.cycles c WHERE c.cycle_id = l.cycle_id)
    )
    UNION ALL
    SELECT 'link_cycle_cross_scope'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_links l
      JOIN quota.cycles c ON c.cycle_id = l.cycle_id
      WHERE l.project = p_project AND l.environment = p_environment
        AND (c.project <> l.project OR c.environment <> l.environment)
    )
    UNION ALL
    SELECT 'link_without_identity'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_links l
      WHERE l.project = p_project AND l.environment = p_environment
        AND NOT EXISTS (
          SELECT 1 FROM quota.event_index i
          WHERE i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
        )
    )
    UNION ALL
    SELECT 'active_link_epoch_mismatch'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_links l
      JOIN quota.event_index i
        ON i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
      WHERE l.project = p_project AND l.environment = p_environment
        AND l.state = 'active' AND l.epoch <> i.epoch
    )
    UNION ALL
    SELECT 'cycle_link_count_mismatch'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND (SELECT count(*) FROM quota.event_links l
             WHERE l.cycle_id = c.cycle_id
               AND l.project = c.project AND l.environment = c.environment) <> c.reserved_events
    )
    UNION ALL
    SELECT 'foreign_link_references_cycle'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_links l
      JOIN quota.cycles c ON c.cycle_id = l.cycle_id
      WHERE c.project = p_project AND c.environment = p_environment
        AND (l.project <> c.project OR l.environment <> c.environment)
    )
    UNION ALL
    SELECT 'foreign_link_references_identity'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_links l
      JOIN quota.event_index i
        ON i.event_id = l.event_id AND i.project = p_project AND i.environment = p_environment
      WHERE (l.project <> i.project OR l.environment <> i.environment)
        AND (
          NOT EXISTS (
            SELECT 1 FROM quota.event_index own
            WHERE own.project = l.project AND own.environment = l.environment
              AND own.event_id = l.event_id
          )
          OR (i.epoch > 0 AND l.epoch = i.epoch)
        )
    )
    UNION ALL
    SELECT 'submission_latest_cycle_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.submissions s
      WHERE s.project = p_project AND s.environment = p_environment
        AND (s.latest_cycle IS NULL OR NOT EXISTS (
          SELECT 1 FROM quota.cycles c WHERE c.cycle_id = s.latest_cycle
        ))
    )
    UNION ALL
    SELECT 'submission_latest_cycle_cross_scope'
    WHERE EXISTS (
      SELECT 1 FROM quota.submissions s
      JOIN quota.cycles c ON c.cycle_id = s.latest_cycle
      WHERE s.project = p_project AND s.environment = p_environment
        AND (c.project <> s.project OR c.environment <> s.environment)
    )
    UNION ALL
    SELECT 'submission_latest_cycle_mismatch'
    WHERE EXISTS (
      SELECT 1 FROM quota.submissions s
      JOIN quota.cycles c ON c.cycle_id = s.latest_cycle
      WHERE s.project = p_project AND s.environment = p_environment
        AND c.project = s.project AND c.environment = s.environment
        AND (c.submission_id <> s.submission_id OR c.cycle_seq <> s.cycle_seq)
    )
    UNION ALL
    SELECT 'foreign_submission_references_cycle'
    WHERE EXISTS (
      SELECT 1 FROM quota.submissions s
      JOIN quota.cycles c ON c.cycle_id = s.latest_cycle
      WHERE c.project = p_project AND c.environment = p_environment
        AND (s.project <> c.project OR s.environment <> c.environment)
    )
    UNION ALL
    SELECT 'cycle_submission_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND NOT EXISTS (
          SELECT 1 FROM quota.submissions s
          WHERE s.project = c.project AND s.environment = c.environment
            AND s.submission_id = c.submission_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM quota.submissions s
          WHERE s.submission_id = c.submission_id
            AND (s.project <> c.project OR s.environment <> c.environment)
        )
    )
    UNION ALL
    SELECT 'cycle_submission_cross_scope'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND NOT EXISTS (
          SELECT 1 FROM quota.submissions s
          WHERE s.project = c.project AND s.environment = c.environment
            AND s.submission_id = c.submission_id
        )
        AND EXISTS (
          SELECT 1 FROM quota.submissions s
          WHERE s.submission_id = c.submission_id
            AND (s.project <> c.project OR s.environment <> c.environment)
        )
    )
    UNION ALL
    SELECT 'foreign_cycle_references_submission'
    WHERE EXISTS (
      SELECT 1 FROM quota.submissions s
      JOIN quota.cycles c ON c.submission_id = s.submission_id
      WHERE s.project = p_project AND s.environment = p_environment
        AND (c.project <> s.project OR c.environment <> s.environment)
    )
    UNION ALL
    SELECT 'cycle_attempt_missing'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND (
          c.fence < 1
          OR NOT EXISTS (
            SELECT 1 FROM quota.attempts a
            WHERE a.cycle_id = c.cycle_id AND a.fence = c.fence
          )
        )
    )
    UNION ALL
    -- quota.attempts has no project/environment column. Orphan attempts whose
    -- cycle_id is missing (possible only via FK bypass) cannot be attributed to
    -- a scope here; the global manifest_rows covers every attempt row, while
    -- scope digests/faults join attempts through quota.cycles.
    SELECT 'cycle_attempt_duplicate'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND (
          SELECT count(*) FROM quota.attempts a WHERE a.cycle_id = c.cycle_id
        ) <> (
          SELECT count(DISTINCT a.fence) FROM quota.attempts a WHERE a.cycle_id = c.cycle_id
        )
    )
    UNION ALL
    SELECT 'cycle_attempt_gap'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND (
          (SELECT count(DISTINCT a.fence) FROM quota.attempts a WHERE a.cycle_id = c.cycle_id) <> c.fence
          OR EXISTS (
            SELECT 1 FROM quota.attempts a
            WHERE a.cycle_id = c.cycle_id AND (a.fence < 1 OR a.fence > c.fence)
          )
        )
    )
    UNION ALL
    SELECT 'cycle_attempt_history_mismatch'
    WHERE EXISTS (
      SELECT 1 FROM quota.cycles c
      WHERE c.project = p_project AND c.environment = p_environment
        AND (
          (SELECT count(*) FROM quota.attempts a WHERE a.cycle_id = c.cycle_id) <> c.fence
          OR (SELECT count(DISTINCT a.fence) FROM quota.attempts a WHERE a.cycle_id = c.cycle_id) <> c.fence
          OR EXISTS (
            SELECT 1 FROM quota.attempts a
            WHERE a.cycle_id = c.cycle_id AND (a.fence < 1 OR a.fence > c.fence)
          )
        )
    )
    UNION ALL
    SELECT 'store_without_identity'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_store s
      WHERE s.project = p_project AND s.environment = p_environment
        AND NOT EXISTS (
          SELECT 1 FROM quota.event_index i
          WHERE i.project = s.project AND i.environment = s.environment AND i.event_id = s.event_id
        )
    )
    UNION ALL
    SELECT 'store_admitted_time_mismatch'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_store s
      JOIN quota.event_index i
        ON i.project = s.project AND i.environment = s.environment AND i.event_id = s.event_id
      WHERE s.project = p_project AND s.environment = p_environment
        AND i.first_ms IS DISTINCT FROM s.admitted_at_ms
    )
    UNION ALL
    SELECT 'foreign_store_references_identity'
    WHERE EXISTS (
      SELECT 1 FROM quota.event_store s
      JOIN quota.event_index i
        ON i.event_id = s.event_id AND i.project = p_project AND i.environment = p_environment
      WHERE (s.project <> i.project OR s.environment <> i.environment)
        AND NOT EXISTS (
          SELECT 1 FROM quota.event_index own
          WHERE own.project = s.project AND own.environment = s.environment
            AND own.event_id = s.event_id
        )
    )
  ) faults
  ORDER BY fault;
$$;

CREATE OR REPLACE FUNCTION quota.project_integrity_faults(
  p_project text
) RETURNS SETOF text
LANGUAGE sql
STABLE
AS $$
  SELECT DISTINCT fault
  FROM (
    SELECT 'duplicate_project_usage' AS fault
    WHERE EXISTS (
      SELECT 1 FROM quota.project_usage
      WHERE project = p_project
      GROUP BY project, period_start HAVING count(*) > 1
    )
    UNION ALL
    SELECT 'missing_project_policy'
    WHERE EXISTS (
      SELECT 1 FROM quota.scope_recovery s WHERE s.project = p_project
    )
    AND NOT EXISTS (
      SELECT 1 FROM quota.policies p WHERE p.project = p_project
    )
    UNION ALL
    SELECT 'project_usage_mismatch'
    WHERE EXISTS (
      SELECT 1
      FROM (
        SELECT period_start FROM quota.project_usage WHERE project = p_project
        UNION
        SELECT period_start FROM quota.cycles WHERE project = p_project
      ) periods
      LEFT JOIN (
        SELECT period_start,
          sum(reserved_events)::bigint AS events,
          sum(reserved_bytes)::bigint AS bytes
        FROM quota.cycles
        WHERE project = p_project AND state IN ('publishing', 'uncertain', 'confirmed')
        GROUP BY period_start
      ) expected USING (period_start)
      LEFT JOIN (
        SELECT period_start,
          coalesce(sum(reserved_events), 0)::bigint AS events,
          coalesce(sum(reserved_bytes), 0)::bigint AS bytes
        FROM quota.project_usage
        WHERE project = p_project
        GROUP BY period_start
      ) actual USING (period_start)
      WHERE coalesce(expected.events, 0) <> coalesce(actual.events, 0)
        OR coalesce(expected.bytes, 0) <> coalesce(actual.bytes, 0)
    )
  ) faults
  ORDER BY fault;
$$;

CREATE OR REPLACE FUNCTION quota.scope_checkpoint_digest(
  p_project text,
  p_environment text
) RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT encode(sha256(convert_to(coalesce(string_agg(line, E'\n' ORDER BY line), ''), 'UTF8')), 'hex')
  FROM (
    SELECT 'scope|' || to_jsonb(r)::text AS line
    FROM (
      SELECT project, environment, required_key_versions
      FROM quota.scope_recovery
      WHERE project = p_project AND environment = p_environment
    ) r
    UNION ALL
    SELECT 'write_key|' || to_jsonb(k)::text
    FROM (
      SELECT key_id, project, environment, active
      FROM quota.write_keys
      WHERE project = p_project AND environment = p_environment
    ) k
    UNION ALL
    SELECT 'policy|' || to_jsonb(pol)::text
    FROM (
      SELECT project, monthly_events, monthly_bytes,
        key_event_capacity, key_event_refill,
        project_event_capacity, project_event_refill,
        key_byte_capacity, key_byte_refill,
        project_byte_capacity, project_byte_refill,
        current_digest_version
      FROM quota.policies
      WHERE project = p_project
    ) pol
    UNION ALL
    SELECT 'submission|' || to_jsonb(s)::text
    FROM (
      SELECT project, environment, submission_id, batch_digest, digest_key_version,
        latest_cycle, cycle_seq
      FROM quota.submissions
      WHERE project = p_project AND environment = p_environment
    ) s
    UNION ALL
    SELECT 'cycle|' || to_jsonb(c)::text
    FROM (
      SELECT cycle_id, project, environment, submission_id, cycle_seq, period_start,
        candidate_ms, reserved_events, reserved_bytes, state, sticky_uncertainty,
        fence, attempt_token, lease_expires_at, positive_evidence
      FROM quota.cycles
      WHERE project = p_project AND environment = p_environment
    ) c
    UNION ALL
    SELECT 'attempt|' || to_jsonb(a)::text
    FROM (
      SELECT c.project, c.environment, a.cycle_id, a.fence, a.attempt_token,
        a.outcome, a.positive_evidence, a.updated_at
      FROM quota.attempts a
      JOIN quota.cycles c ON c.cycle_id = a.cycle_id
      WHERE c.project = p_project AND c.environment = p_environment
    ) a
    UNION ALL
    SELECT 'identity|' || to_jsonb(i)::text
    FROM (
      SELECT project, environment, event_id, digest, digest_key_version, epoch,
        first_ms, state, tombstone, tombstone_ms
      FROM quota.event_index
      WHERE project = p_project AND environment = p_environment
    ) i
    UNION ALL
    SELECT 'link|' || to_jsonb(l)::text
    FROM (
      SELECT project, environment, event_id, epoch, cycle_id, state
      FROM quota.event_links
      WHERE project = p_project AND environment = p_environment
    ) l
    UNION ALL
    SELECT 'store|' || to_jsonb(s)::text
    FROM (
      SELECT project, environment, event_id, payload, admitted_at_ms, processed_at_ms
      FROM quota.event_store
      WHERE project = p_project AND environment = p_environment
    ) s
    UNION ALL
    SELECT 'usage|' || to_jsonb(u)::text
    FROM (
      SELECT project, period_start, reserved_events, reserved_bytes
      FROM quota.project_usage
      WHERE project = p_project
    ) u
  ) lines;
$$;

CREATE OR REPLACE FUNCTION quota.open_restored_scope(
  p_project text,
  p_environment text,
  p_available_versions integer[],
  p_manifest_matches boolean,
  p_expected_manifest text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_scope quota.scope_recovery%ROWTYPE;
  v_required integer[];
  v_policy_revision bigint;
  v_policy_minimum bigint;
  v_scope_rows integer;
BEGIN
  IF nullif(btrim(p_project), '') IS NULL OR nullif(btrim(p_environment), '') IS NULL THEN
    RETURN 'quarantined';
  END IF;
  SELECT count(*) INTO v_scope_rows FROM quota.scope_recovery
  WHERE project = p_project AND environment = p_environment;
  IF v_scope_rows <> 1 THEN
    UPDATE quota.scope_recovery SET is_open = false
    WHERE project = p_project AND environment = p_environment;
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

  IF p_expected_manifest IS NOT NULL THEN
    IF p_expected_manifest !~ '^[0-9a-f]{64}$'
      OR quota.scope_checkpoint_digest(p_project, p_environment) IS DISTINCT FROM p_expected_manifest THEN
      UPDATE quota.scope_recovery SET is_open = false
      WHERE project = p_project AND environment = p_environment;
      RETURN 'quarantined';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM quota.scope_integrity_faults(p_project, p_environment))
    OR EXISTS (SELECT 1 FROM quota.project_integrity_faults(p_project)) THEN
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
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT count(*)::bigint
  FROM quota.event_store s
  JOIN quota.event_index i USING (project, environment, event_id)
  CROSS JOIN quota.retention_state r
  JOIN (
    SELECT project, environment
    FROM quota.scope_recovery
    GROUP BY project, environment
    HAVING count(*) = 1 AND bool_and(is_open)
  ) recovery USING (project, environment)
  WHERE s.project = p_project AND s.environment = p_environment
    AND NOT EXISTS (
      SELECT 1 FROM quota.retired_scopes retired
      WHERE retired.project = s.project AND retired.environment = s.environment
    )
    AND i.first_ms IS NOT NULL AND i.first_ms = s.admitted_at_ms
    AND (CASE WHEN s.admitted_at_ms > 0 THEN s.admitted_at_ms ELSE r.legacy_cutover_ms END)
        + r.candidate_interval_ms > greatest(p_now_ms, r.recovery_floor_ms)
    AND NOT (i.tombstone AND coalesce(i.tombstone_ms, 0) <= greatest(p_now_ms, r.recovery_floor_ms));
$$;
REVOKE ALL ON FUNCTION quota.visible_count(text, text, bigint) FROM PUBLIC;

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
  IF NOT (
    SELECT count(*) = 1 AND bool_and(is_open)
    FROM quota.scope_recovery
    WHERE project = p_project AND environment = p_environment
  ) THEN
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

REVOKE ALL ON FUNCTION quota.processor_apply(text, text, uuid[], jsonb[], jsonb[], bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION quota.manifest_rows(p_fault text DEFAULT 'complete')
RETURNS SETOF text
LANGUAGE sql
AS $$
  SELECT 'scope|' || row_to_json(s)::text FROM (
    SELECT project, environment, is_open, required_key_versions
    FROM quota.scope_recovery ORDER BY project, environment
  ) s
  UNION ALL
  SELECT 'policy|' || row_to_json(p)::text FROM (
    SELECT * FROM quota.policies ORDER BY project
  ) p
  UNION ALL
  SELECT 'write_key|' || row_to_json(k)::text FROM (
    SELECT * FROM quota.write_keys ORDER BY key_id
  ) k
  UNION ALL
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
