\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on

-- Measurement completion and outcome consistency ---------------------------
SELECT capacity.assert_equal('all admission operations completed', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) FROM capacity.outcomes) =
      (SELECT (value ->> 'total_ops')::bigint
       FROM capacity.expectations WHERE name = 'admission')
    AND NOT EXISTS (
      SELECT client_id
      FROM capacity.progress
      WHERE next_seq <> (SELECT (value ->> 'ops_per_client')::integer
                         FROM capacity.expectations WHERE name = 'admission')
    )
    AND NOT EXISTS (
      SELECT 1 FROM capacity.outcomes o
      WHERE o.expected_status <> o.actual_status
    )
  ));

SELECT capacity.assert_equal('admission outcomes match planned status counts',
  (SELECT value -> 'status_counts' FROM capacity.expectations WHERE name = 'admission'),
  (SELECT jsonb_object_agg(actual_status, n) FROM (
    SELECT actual_status, count(*) AS n FROM capacity.outcomes GROUP BY actual_status
  ) counts));

SELECT capacity.assert_equal('admission outcomes match planned kind/status counts',
  (SELECT value -> 'kind_status_counts' FROM capacity.expectations WHERE name = 'admission'),
  (SELECT jsonb_object_agg(kind_status, n) FROM (
    SELECT op_kind || '/' || actual_status AS kind_status, count(*) AS n
    FROM capacity.outcomes GROUP BY op_kind, actual_status
  ) counts));

SELECT capacity.assert_equal('all lookup operations completed', 'true'::jsonb,
  to_jsonb(
    NOT EXISTS (
      SELECT client_id
      FROM capacity.lookup_progress
      WHERE next_seq <> (SELECT (value ->> 'ops_per_client')::integer
                         FROM capacity.expectations WHERE name = 'lookup')
    )
  ));

-- Quota table counts and per-project / total states ------------------------
SELECT capacity.assert_equal('quota table row counts match plan',
  (SELECT value FROM capacity.expectations WHERE name = 'counts'),
  jsonb_build_object(
    'write_keys', (SELECT count(*) FROM quota.write_keys),
    'policies', (SELECT count(*) FROM quota.policies),
    'project_usage', (SELECT count(*) FROM quota.project_usage),
    'rate_buckets', (SELECT count(*) FROM quota.rate_buckets),
    'submissions', (SELECT count(*) FROM quota.submissions),
    'cycles', (SELECT count(*) FROM quota.cycles),
    'attempts', (SELECT count(*) FROM quota.attempts),
    'event_index', (SELECT count(*) FROM quota.event_index),
    'event_links', (SELECT count(*) FROM quota.event_links),
    'event_store', (SELECT count(*) FROM quota.event_store),
    'retired_scopes', (SELECT count(*) FROM quota.retired_scopes),
    'scope_recovery', (SELECT count(*) FROM quota.scope_recovery),
    'retention_state', (SELECT count(*) FROM quota.retention_state)
  ));

WITH projects AS (
  SELECT jsonb_object_keys(value) AS project
  FROM capacity.expectations WHERE name = 'projects'
),
actual AS (
  SELECT p.project,
    jsonb_build_object(
      'submissions', (SELECT count(*) FROM quota.submissions s WHERE s.project = p.project),
      'cycles_total', (SELECT count(*) FROM quota.cycles c WHERE c.project = p.project),
      'cycles_by_state', (
        SELECT jsonb_build_object(
          'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
          'publishing', count(*) FILTER (WHERE state = 'publishing'),
          'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
          'released', count(*) FILTER (WHERE state = 'released')
        ) FROM quota.cycles c WHERE c.project = p.project
      ),
      'cycles_positive_evidence', (
        SELECT count(*) FROM quota.cycles c WHERE c.project = p.project AND positive_evidence
      ),
      'cycles_sticky_uncertainty', (
        SELECT count(*) FROM quota.cycles c WHERE c.project = p.project AND sticky_uncertainty
      ),
      'attempts_total', (
        SELECT count(*) FROM quota.attempts a
        JOIN quota.cycles c ON c.cycle_id = a.cycle_id
        WHERE c.project = p.project
      ),
      'attempts_by_outcome', (
        SELECT jsonb_build_object(
          'ack', count(*) FILTER (WHERE a.outcome = 'ack'),
          'refused', count(*) FILTER (WHERE a.outcome = 'refused'),
          'uncertain', count(*) FILTER (WHERE a.outcome = 'uncertain'),
          'stale_ack', count(*) FILTER (WHERE a.outcome = 'stale_ack'),
          'stale_refused', count(*) FILTER (WHERE a.outcome = 'stale_refused'),
          'stale_uncertain', count(*) FILTER (WHERE a.outcome = 'stale_uncertain'),
          'publishing', count(*) FILTER (WHERE a.outcome = 'publishing')
        )
        FROM quota.attempts a
        JOIN quota.cycles c ON c.cycle_id = a.cycle_id
        WHERE c.project = p.project
      ),
      'attempts_positive_evidence', (
        SELECT count(*) FROM quota.attempts a
        JOIN quota.cycles c ON c.cycle_id = a.cycle_id
        WHERE c.project = p.project AND a.positive_evidence
      ),
      'identities_total', (
        SELECT count(*) FROM quota.event_index i WHERE i.project = p.project
      ),
      'identities_by_state', (
        SELECT jsonb_build_object(
          'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
          'pending', count(*) FILTER (WHERE state = 'pending'),
          'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
          'released', count(*) FILTER (WHERE state = 'released')
        ) FROM quota.event_index i WHERE i.project = p.project
      ),
      'identities_tombstone', (
        SELECT count(*) FROM quota.event_index i WHERE i.project = p.project AND i.tombstone
      ),
      'links_total', (
        SELECT count(*) FROM quota.event_links l WHERE l.project = p.project
      ),
      'links_by_state', (
        SELECT jsonb_build_object(
          'active', count(*) FILTER (WHERE state = 'active'),
          'released', count(*) FILTER (WHERE state = 'released')
        ) FROM quota.event_links l WHERE l.project = p.project
      ),
      'submissions_latest_state', (
        SELECT jsonb_build_object(
          'confirmed', count(*) FILTER (WHERE c.state = 'confirmed'),
          'publishing', count(*) FILTER (WHERE c.state = 'publishing'),
          'uncertain', count(*) FILTER (WHERE c.state = 'uncertain'),
          'released', count(*) FILTER (WHERE c.state = 'released')
        )
        FROM quota.submissions s
        JOIN quota.cycles c ON c.cycle_id = s.latest_cycle
        WHERE s.project = p.project
      ),
      'usage_events', (
        SELECT coalesce(sum(reserved_events), 0) FROM quota.project_usage u WHERE u.project = p.project
      ),
      'usage_bytes', (
        SELECT coalesce(sum(reserved_bytes), 0) FROM quota.project_usage u WHERE u.project = p.project
      ),
      'usage_rows', (
        SELECT count(*) FROM quota.project_usage u WHERE u.project = p.project
      )
    ) AS value
  FROM projects p
)
SELECT capacity.assert_equal('project state matches plan: ' || a.project,
  (SELECT e.value -> a.project FROM capacity.expectations e WHERE e.name = 'projects'),
  a.value)
FROM actual a
ORDER BY a.project;

WITH actual AS (
  SELECT jsonb_build_object(
    'submissions', (SELECT count(*) FROM quota.submissions),
    'cycles_total', (SELECT count(*) FROM quota.cycles),
    'cycles_by_state', (
      SELECT jsonb_build_object(
        'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
        'publishing', count(*) FILTER (WHERE state = 'publishing'),
        'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
        'released', count(*) FILTER (WHERE state = 'released')
      ) FROM quota.cycles
    ),
    'cycles_positive_evidence', (
      SELECT count(*) FROM quota.cycles WHERE positive_evidence
    ),
    'cycles_sticky_uncertainty', (
      SELECT count(*) FROM quota.cycles WHERE sticky_uncertainty
    ),
    'attempts_total', (SELECT count(*) FROM quota.attempts),
    'attempts_by_outcome', (
      SELECT jsonb_build_object(
        'ack', count(*) FILTER (WHERE outcome = 'ack'),
        'refused', count(*) FILTER (WHERE outcome = 'refused'),
        'uncertain', count(*) FILTER (WHERE outcome = 'uncertain'),
        'stale_ack', count(*) FILTER (WHERE outcome = 'stale_ack'),
        'stale_refused', count(*) FILTER (WHERE outcome = 'stale_refused'),
        'stale_uncertain', count(*) FILTER (WHERE outcome = 'stale_uncertain'),
        'publishing', count(*) FILTER (WHERE outcome = 'publishing')
      ) FROM quota.attempts
    ),
    'attempts_positive_evidence', (
      SELECT count(*) FROM quota.attempts WHERE positive_evidence
    ),
    'identities_total', (SELECT count(*) FROM quota.event_index),
    'identities_by_state', (
      SELECT jsonb_build_object(
        'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
        'pending', count(*) FILTER (WHERE state = 'pending'),
        'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
        'released', count(*) FILTER (WHERE state = 'released')
      ) FROM quota.event_index
    ),
    'identities_tombstone', (
      SELECT count(*) FROM quota.event_index WHERE tombstone
    ),
    'links_total', (SELECT count(*) FROM quota.event_links),
    'links_by_state', (
      SELECT jsonb_build_object(
        'active', count(*) FILTER (WHERE state = 'active'),
        'released', count(*) FILTER (WHERE state = 'released')
      ) FROM quota.event_links
    ),
    'submissions_latest_state', (
      SELECT jsonb_build_object(
        'confirmed', count(*) FILTER (WHERE c.state = 'confirmed'),
        'publishing', count(*) FILTER (WHERE c.state = 'publishing'),
        'uncertain', count(*) FILTER (WHERE c.state = 'uncertain'),
        'released', count(*) FILTER (WHERE c.state = 'released')
      )
      FROM quota.submissions s JOIN quota.cycles c ON c.cycle_id = s.latest_cycle
    ),
    'usage_events', (SELECT coalesce(sum(reserved_events), 0) FROM quota.project_usage),
    'usage_bytes', (SELECT coalesce(sum(reserved_bytes), 0) FROM quota.project_usage),
    'usage_rows', (SELECT count(*) FROM quota.project_usage)
  ) AS value
),
expected AS (
  SELECT value || jsonb_build_object('usage_rows', 3) AS value
  FROM capacity.expectations WHERE name = 'totals'
)
SELECT capacity.assert_equal('total ledger state matches plan', expected.value, actual.value)
FROM actual, expected;

-- Prototype integrity and recovery state ------------------------------------
SELECT capacity.assert_equal('project integrity faults are empty: ' || p.project, '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(f), '[]'::jsonb)
   FROM quota.project_integrity_faults(p.project) f))
FROM (
  SELECT jsonb_object_keys(value) AS project
  FROM capacity.expectations WHERE name = 'projects'
) p
ORDER BY p.project;

SELECT capacity.assert_equal('scope integrity faults are empty: ' || s.project || '/' || s.environment,
  '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(f), '[]'::jsonb)
   FROM quota.scope_integrity_faults(s.project, s.environment) f))
FROM quota.scope_recovery s
ORDER BY s.project, s.environment;

SELECT capacity.assert_equal('all three synthetic scopes are open', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) = 3 AND bool_and(is_open) FROM quota.scope_recovery)
    AND (SELECT count(*) = 0 FROM quota.retired_scopes)
    AND (SELECT legacy_cutover_ms = 1767225600000 AND recovery_floor_ms = 0
         FROM quota.retention_state)
  ));

SELECT capacity.assert_equal('project usage equals active cycle reservations', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM (
    SELECT u.project, u.period_start,
      u.reserved_events, u.reserved_bytes,
      coalesce(c.events, 0) AS expected_events,
      coalesce(c.bytes, 0) AS expected_bytes
    FROM quota.project_usage u
    LEFT JOIN (
      SELECT project, period_start,
        sum(reserved_events)::bigint AS events,
        sum(reserved_bytes)::bigint AS bytes
      FROM quota.cycles
      WHERE state IN ('publishing', 'uncertain', 'confirmed')
      GROUP BY project, period_start
    ) c ON c.project = u.project AND c.period_start = u.period_start
    WHERE u.reserved_events <> coalesce(c.events, 0)
       OR u.reserved_bytes <> coalesce(c.bytes, 0)
  ) mismatches));

-- Cross-tenant isolation and shared-UUID independence -----------------------
WITH shared AS (
  SELECT (value ->> 'event_id')::uuid AS event_id,
         (value ->> 'identity_rows')::bigint AS identity_rows,
         (value ->> 'linked_rows')::bigint AS linked_rows,
         (value ->> 'distinct_digests')::bigint AS distinct_digests,
         (value ->> 'scopes')::bigint AS scopes
  FROM capacity.expectations WHERE name = 'shared'
)
SELECT capacity.assert_equal('shared UUID has independent identities across three tenants',
  jsonb_build_object(
    'rows', shared.identity_rows,
    'digests', shared.distinct_digests,
    'scopes', shared.scopes,
    'linked', shared.linked_rows
  ),
  jsonb_build_object(
    'rows', (SELECT count(*) FROM quota.event_index WHERE event_id = shared.event_id),
    'digests', (SELECT count(DISTINCT digest) FROM quota.event_index WHERE event_id = shared.event_id),
    'scopes', (SELECT count(DISTINCT project || '/' || environment)
               FROM quota.event_index WHERE event_id = shared.event_id),
    'linked', (SELECT count(*) FROM quota.event_links l
               JOIN quota.event_index i
                 ON i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
               WHERE i.event_id = shared.event_id AND l.state = 'active')
  ))
FROM shared;

SELECT capacity.assert_equal('no cross-tenant link or cycle references', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_links l
   JOIN quota.cycles c ON c.cycle_id = l.cycle_id
   WHERE l.project <> c.project OR l.environment <> c.environment));

SELECT capacity.assert_equal('own-scope lookup matches all request events', 'true'::jsonb,
  to_jsonb(
    capacity.lookup_check(
      (SELECT project FROM capacity.requests WHERE request_key = 'alpha_base_0000'),
      (SELECT environment FROM capacity.requests WHERE request_key = 'alpha_base_0000'),
      (SELECT request_id FROM capacity.requests WHERE request_key = 'alpha_base_0000')
    ) = (SELECT item_count FROM capacity.requests WHERE request_key = 'alpha_base_0000')
  ));

SELECT capacity.assert_equal('cross-tenant lookup returns zero matches', '0'::jsonb,
  to_jsonb(
    capacity.lookup_check(
      (SELECT project FROM capacity.requests WHERE request_key = 'alpha_base_0000'),
      (SELECT environment FROM capacity.requests WHERE request_key = 'alpha_base_0000'),
      (SELECT request_id FROM capacity.requests WHERE request_key = 'beta_base_0000')
    )
  ));

SELECT capacity.assert_equal('cross-environment lookup returns zero matches', '0'::jsonb,
  to_jsonb(
    capacity.lookup_check(
      (SELECT project FROM capacity.requests WHERE request_key = 'gamma_base_0000'),
      'test',
      (SELECT request_id FROM capacity.requests WHERE request_key = 'gamma_base_0000')
    )
  ));

-- Overlapping batches, duplicate success, release/retry, pending/uncertain --
WITH overlap_actual AS (
  SELECT
    (SELECT count(*) FROM capacity.requests WHERE category = 'overlap') AS requests,
    (SELECT count(*) FROM capacity.request_events e
     JOIN capacity.requests r ON r.request_id = e.request_id
     WHERE r.category = 'overlap' AND e.event_role = 'old') AS old_events,
    (SELECT count(*) FROM capacity.request_events e
     JOIN capacity.requests r ON r.request_id = e.request_id
     WHERE r.category = 'overlap' AND e.event_role = 'new') AS new_events
)
SELECT capacity.assert_equal('overlap request shape matches plan',
  (SELECT jsonb_build_object(
     'requests', value -> 'requests',
     'old_events', value -> 'old_events',
     'new_events', value -> 'new_events')
   FROM capacity.expectations WHERE name = 'overlap'),
  to_jsonb(oa))
FROM overlap_actual oa;

SELECT capacity.assert_equal('overlap old events preserve first admission and have two active links',
  (SELECT value -> 'old_events' FROM capacity.expectations WHERE name = 'overlap'),
  to_jsonb((
    SELECT count(*)
    FROM capacity.request_events re
    JOIN capacity.requests r ON r.request_id = re.request_id AND r.category = 'overlap'
    JOIN quota.event_index i
      ON i.project = r.project AND i.environment = r.environment AND i.event_id = re.event_id
    JOIN capacity.requests sr ON sr.request_id = re.source_request_id
    JOIN quota.submissions ss
      ON ss.project = sr.project AND ss.environment = sr.environment
     AND ss.submission_id = sr.submission_id
    JOIN quota.cycles sc ON sc.cycle_id = ss.latest_cycle
    WHERE re.event_role = 'old'
      AND i.state = 'confirmed'
      AND i.first_ms = sc.candidate_ms
      AND (SELECT count(*) FROM quota.event_links l
           JOIN quota.cycles c ON c.cycle_id = l.cycle_id
           WHERE l.project = i.project AND l.environment = i.environment
             AND l.event_id = i.event_id AND l.state = 'active'
             AND c.state = 'confirmed') = 2
  )));

SELECT capacity.assert_equal('overlap new events receive overlap time and one active link',
  (SELECT value -> 'new_events' FROM capacity.expectations WHERE name = 'overlap'),
  to_jsonb((
    SELECT count(*)
    FROM capacity.request_events re
    JOIN capacity.requests r ON r.request_id = re.request_id AND r.category = 'overlap'
    JOIN quota.event_index i
      ON i.project = r.project AND i.environment = r.environment AND i.event_id = re.event_id
    JOIN quota.submissions os
      ON os.project = r.project AND os.environment = r.environment
     AND os.submission_id = r.submission_id
    JOIN quota.cycles oc ON oc.cycle_id = os.latest_cycle
    WHERE re.event_role = 'new'
      AND i.state = 'confirmed'
      AND i.first_ms = oc.candidate_ms
      AND (SELECT count(*) FROM quota.event_links l
           JOIN quota.cycles c ON c.cycle_id = l.cycle_id
           WHERE l.project = i.project AND l.environment = i.environment
             AND l.event_id = i.event_id AND l.state = 'active'
             AND c.state = 'confirmed') = 1
  )));

SELECT capacity.assert_equal('duplicate-success outcomes match plan and target confirmed cycles',
  (SELECT value -> 'duplicate_success_ops' FROM capacity.expectations WHERE name = 'duplicates'),
  to_jsonb((
    SELECT count(*)
    FROM capacity.outcomes o
    JOIN capacity.requests r ON r.request_id = o.request_id
    JOIN quota.submissions s
      ON s.project = r.project AND s.environment = r.environment
     AND s.submission_id = r.submission_id
    JOIN quota.cycles c ON c.cycle_id = s.latest_cycle
    WHERE o.actual_status = 'duplicate_success' AND c.state = 'confirmed'
  )));

WITH rr AS (
  SELECT r.*, s.latest_cycle
  FROM capacity.requests r
  JOIN quota.submissions s
    ON s.project = r.project AND s.environment = r.environment
   AND s.submission_id = r.submission_id
  WHERE r.category = 'release_retry'
),
release_events AS (
  SELECT DISTINCT r.project, r.environment, e.event_id
  FROM capacity.request_events e
  JOIN capacity.requests r ON r.request_id = e.request_id
  WHERE r.category = 'release_retry'
)
SELECT capacity.assert_equal('release/retry links and cycles match plan',
  (SELECT value FROM capacity.expectations WHERE name = 'release_retry'),
  jsonb_build_object(
    'requests', (SELECT count(*) FROM rr),
    'events', (SELECT coalesce(sum(item_count), 0) FROM rr),
    'released_links', (
      SELECT count(*) FROM quota.event_links l
      JOIN release_events ev
        ON ev.project = l.project AND ev.environment = l.environment AND ev.event_id = l.event_id
      JOIN quota.cycles c ON c.cycle_id = l.cycle_id
      WHERE l.state = 'released' AND c.state = 'released'
    ),
    'retry_active_links', (
      SELECT count(*) FROM rr
      JOIN capacity.request_events e ON e.request_id = rr.request_id
      JOIN quota.event_links l
        ON l.project = rr.project AND l.environment = rr.environment
       AND l.event_id = e.event_id AND l.cycle_id = rr.latest_cycle
      WHERE l.state = 'active'
    ),
    'released_cycles', (
      SELECT count(*) FROM quota.cycles c
      WHERE c.state = 'released'
        AND EXISTS (
          SELECT 1 FROM rr
          WHERE rr.project = c.project AND rr.environment = c.environment
            AND rr.submission_id = c.submission_id
        )
    ),
    'retry_cycles', (
      SELECT count(*) FROM quota.cycles c
      JOIN rr ON rr.latest_cycle = c.cycle_id
      WHERE c.state = 'confirmed'
    )
  ));

SELECT capacity.assert_equal('release/retry identities keep the retry anchor and two links',
  (SELECT to_jsonb((value ->> 'events')::bigint)
   FROM capacity.expectations WHERE name = 'release_retry'),
  to_jsonb((
    SELECT count(*)
    FROM capacity.request_events re
    JOIN capacity.requests r ON r.request_id = re.request_id AND r.category = 'release_retry'
    JOIN quota.event_index i
      ON i.project = r.project AND i.environment = r.environment AND i.event_id = re.event_id
    JOIN quota.submissions s
      ON s.project = r.project AND s.environment = r.environment
     AND s.submission_id = r.submission_id
    JOIN quota.cycles latest ON latest.cycle_id = s.latest_cycle AND latest.state = 'confirmed'
    WHERE i.state = 'confirmed'
      AND i.epoch = latest.cycle_id
      AND i.first_ms = latest.candidate_ms
      AND (SELECT count(*) FROM quota.event_links l
           WHERE l.project = i.project AND l.environment = i.environment
             AND l.event_id = i.event_id) = 2
      AND (SELECT count(*) FROM quota.event_links l
           JOIN quota.cycles c ON c.cycle_id = l.cycle_id
           WHERE l.project = i.project AND l.environment = i.environment
             AND l.event_id = i.event_id AND l.state = 'active'
             AND c.state = 'confirmed') = 1
      AND (SELECT count(*) FROM quota.event_links l
           JOIN quota.cycles c ON c.cycle_id = l.cycle_id
           WHERE l.project = i.project AND l.environment = i.environment
             AND l.event_id = i.event_id AND l.state = 'released'
             AND c.state = 'released') = 1
  )));

SELECT capacity.assert_equal('pending cycles hold active leases and pending identities', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) FROM quota.cycles WHERE state = 'publishing') =
      (SELECT (value -> 'cycles_by_state' ->> 'publishing')::bigint
       FROM capacity.expectations WHERE name = 'totals')
    AND NOT EXISTS (
      SELECT 1 FROM quota.cycles
      WHERE state = 'publishing'
        AND (attempt_token IS NULL OR lease_expires_at IS NULL OR positive_evidence)
    )
    AND (SELECT count(*) FROM quota.event_index WHERE state = 'pending') =
      (SELECT (value -> 'identities_by_state' ->> 'pending')::bigint
       FROM capacity.expectations WHERE name = 'totals')
  ));

SELECT capacity.assert_equal('uncertain cycles are sticky, leased-clear, and unconfirmed', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) FROM quota.cycles WHERE state = 'uncertain') =
      (SELECT (value -> 'cycles_by_state' ->> 'uncertain')::bigint
       FROM capacity.expectations WHERE name = 'totals')
    AND NOT EXISTS (
      SELECT 1 FROM quota.cycles
      WHERE state = 'uncertain'
        AND (NOT sticky_uncertainty OR positive_evidence
             OR attempt_token IS NOT NULL OR lease_expires_at IS NOT NULL)
    )
    AND (SELECT count(*) FROM quota.event_index WHERE state = 'uncertain') =
      (SELECT (value -> 'identities_by_state' ->> 'uncertain')::bigint
       FROM capacity.expectations WHERE name = 'totals')
  ));

SELECT 'PASS - all isolated synthetic quota capacity state checks passed';
