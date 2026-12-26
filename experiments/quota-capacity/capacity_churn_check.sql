\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on

WITH churn AS (
  SELECT value FROM capacity.expectations WHERE name = 'churn'
)
SELECT capacity.assert_equal('tombstone row counts match churn plan per project',
  jsonb_build_object(
    'alpha', (SELECT value -> 'alpha' FROM churn),
    'beta', (SELECT value -> 'beta' FROM churn),
    'gamma', (SELECT value -> 'gamma' FROM churn)
  ),
  jsonb_build_object(
    'alpha', (SELECT count(*) FROM quota.event_index WHERE project = 'prj_capacity_alpha' AND tombstone),
    'beta', (SELECT count(*) FROM quota.event_index WHERE project = 'prj_capacity_beta' AND tombstone),
    'gamma', (SELECT count(*) FROM quota.event_index WHERE project = 'prj_capacity_gamma' AND tombstone)
  ));

SELECT capacity.assert_equal('tombstones apply only to confirmed identities with planned timestamp', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) FROM quota.event_index WHERE tombstone) =
      (SELECT (value ->> 'total')::bigint FROM capacity.expectations WHERE name = 'churn')
    AND NOT EXISTS (
      SELECT 1 FROM quota.event_index
      WHERE tombstone AND (
        state <> 'confirmed'
        OR tombstone_ms <> (SELECT (value ->> 'tombstone_ms')::bigint
                            FROM capacity.expectations WHERE name = 'churn')
      )
    )
  ));

SELECT capacity.assert_equal('identity states are unchanged after churn',
  (SELECT value -> 'identities_by_state' FROM capacity.expectations WHERE name = 'totals'),
  (SELECT jsonb_build_object(
     'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
     'pending', count(*) FILTER (WHERE state = 'pending'),
     'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
     'released', count(*) FILTER (WHERE state = 'released')
   ) FROM quota.event_index));

SELECT capacity.assert_equal('link, cycle and attempt states are unchanged after churn',
  jsonb_build_object(
    'links', (SELECT value -> 'links_by_state' FROM capacity.expectations WHERE name = 'totals'),
    'cycles', (SELECT value -> 'cycles_by_state' FROM capacity.expectations WHERE name = 'totals'),
    'attempts', (SELECT value -> 'attempts_by_outcome' FROM capacity.expectations WHERE name = 'totals')
  ),
  jsonb_build_object(
    'links', (SELECT jsonb_build_object(
      'active', count(*) FILTER (WHERE state = 'active'),
      'released', count(*) FILTER (WHERE state = 'released')
    ) FROM quota.event_links),
    'cycles', (SELECT jsonb_build_object(
      'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
      'publishing', count(*) FILTER (WHERE state = 'publishing'),
      'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
      'released', count(*) FILTER (WHERE state = 'released')
    ) FROM quota.cycles),
    'attempts', (SELECT jsonb_build_object(
      'ack', count(*) FILTER (WHERE outcome = 'ack'),
      'refused', count(*) FILTER (WHERE outcome = 'refused'),
      'uncertain', count(*) FILTER (WHERE outcome = 'uncertain'),
      'stale_ack', count(*) FILTER (WHERE outcome = 'stale_ack'),
      'stale_refused', count(*) FILTER (WHERE outcome = 'stale_refused'),
      'stale_uncertain', count(*) FILTER (WHERE outcome = 'stale_uncertain'),
      'publishing', count(*) FILTER (WHERE outcome = 'publishing')
    ) FROM quota.attempts)
  ));

SELECT capacity.assert_equal('quota table row counts unchanged after churn',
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

SELECT capacity.assert_equal('project integrity faults remain empty after churn', '[]'::jsonb,
  (SELECT coalesce(jsonb_agg(DISTINCT fault), '[]'::jsonb)
   FROM unnest(ARRAY[
     'prj_capacity_alpha', 'prj_capacity_beta', 'prj_capacity_gamma'
   ]) AS p(project),
   LATERAL quota.project_integrity_faults(p.project) AS f(fault)
   WHERE fault IS NOT NULL));
