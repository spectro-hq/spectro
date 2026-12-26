\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on

WITH bounds AS (
  SELECT
    (value ->> 'alpha')::bigint AS alpha,
    (value ->> 'beta')::bigint AS beta,
    (value ->> 'gamma')::bigint AS gamma,
    (value ->> 'tombstone_ms')::bigint AS tombstone_ms
  FROM capacity.expectations
  WHERE name = 'churn'
),
ranked AS (
  SELECT
    i.project,
    i.environment,
    i.event_id,
    row_number() OVER (PARTITION BY i.project ORDER BY i.event_id) AS rn
  FROM quota.event_index i
  WHERE i.state = 'confirmed' AND NOT i.tombstone
),
updated AS (
  UPDATE quota.event_index i
  SET tombstone = true,
           tombstone_ms = b.tombstone_ms
  FROM ranked r, bounds b
  WHERE i.project = r.project
    AND i.environment = r.environment
    AND i.event_id = r.event_id
    AND (
      (r.project = 'prj_capacity_alpha' AND r.rn <= b.alpha)
      OR (r.project = 'prj_capacity_beta' AND r.rn <= b.beta)
      OR (r.project = 'prj_capacity_gamma' AND r.rn <= b.gamma)
    )
  RETURNING i.project
)
SELECT capacity.assert_equal('churn tombstone updates match plan',
  (SELECT value -> 'total' FROM capacity.expectations WHERE name = 'churn'),
  to_jsonb((SELECT count(*) FROM updated)));
