SELECT jsonb_build_object(
  'identities', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'state', state,
      'rows', row_count,
      'tuple_bytes_sum', tuple_bytes_sum
    ) ORDER BY state), '[]'::jsonb)
    FROM (
      SELECT state, count(*) AS row_count,
        coalesce(sum(pg_column_size(i)), 0)::bigint AS tuple_bytes_sum
      FROM quota.event_index i
      GROUP BY state
    ) states
  ),
  'links', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'state', state,
      'rows', row_count,
      'tuple_bytes_sum', tuple_bytes_sum
    ) ORDER BY state), '[]'::jsonb)
    FROM (
      SELECT state, count(*) AS row_count,
        coalesce(sum(pg_column_size(l)), 0)::bigint AS tuple_bytes_sum
      FROM quota.event_links l
      GROUP BY state
    ) states
  ),
  'cycles', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'state', state,
      'rows', row_count,
      'tuple_bytes_sum', tuple_bytes_sum
    ) ORDER BY state), '[]'::jsonb)
    FROM (
      SELECT state, count(*) AS row_count,
        coalesce(sum(pg_column_size(c)), 0)::bigint AS tuple_bytes_sum
      FROM quota.cycles c
      GROUP BY state
    ) states
  ),
  'attempts', (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'outcome', outcome,
      'rows', row_count,
      'tuple_bytes_sum', tuple_bytes_sum
    ) ORDER BY outcome), '[]'::jsonb)
    FROM (
      SELECT outcome, count(*) AS row_count,
        coalesce(sum(pg_column_size(a)), 0)::bigint AS tuple_bytes_sum
      FROM quota.attempts a
      GROUP BY outcome
    ) outcomes
  ),
  'note',
    'Tuple-size sums are pg_column_size row sizes only; full table/index page bytes include alignment, page headers, free space and indexes.'
);
