WITH snapshot AS (
  SELECT
    statement_timestamp() AS sampled_at,
    coalesce(application_name, '') AS application_name,
    coalesce(state, '') AS state,
    coalesce(wait_event_type, '') AS wait_event_type,
    coalesce(wait_event, '') AS wait_event
  FROM pg_stat_activity
  WHERE datname = 'capacity_source'
    AND backend_type = 'client backend'
    AND application_name <> 'quota_capacity_sampler'
)
SELECT concat_ws(
  E'\t',
  sampled_at::text,
  application_name,
  state,
  wait_event_type,
  wait_event,
  count(*)::text
)
FROM snapshot
GROUP BY sampled_at, application_name, state, wait_event_type, wait_event
ORDER BY sampled_at, application_name, state, wait_event_type, wait_event;
