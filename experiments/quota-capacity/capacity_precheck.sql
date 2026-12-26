\set ON_ERROR_STOP on
\pset format unaligned
\pset tuples_only on

SELECT capacity.assert_equal('expectations seed matches workload', 'true'::jsonb,
  to_jsonb((SELECT (value #>> '{}')::bigint FROM capacity.expectations WHERE name = 'seed') > 0));

SELECT capacity.assert_equal('every request has exactly item_count event rows', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM (
    SELECT r.request_id
    FROM capacity.requests r
    LEFT JOIN capacity.request_events e ON e.request_id = r.request_id
    GROUP BY r.request_id, r.item_count
    HAVING count(e.ordinal) <> r.item_count
  ) bad));

SELECT capacity.assert_equal('request event IDs are unique within each envelope', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM (
    SELECT request_id
    FROM capacity.request_events
    GROUP BY request_id, event_id
    HAVING count(*) > 1
  ) bad));

SELECT capacity.assert_equal('request protocol bounds match envelope limits', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM capacity.requests
   WHERE item_count < 1 OR item_count > 100
      OR canonical_bytes < 1 OR canonical_bytes > 1048576
      OR submission_id !~ '^[0-9a-f]{64}$'
      OR batch_digest_v1 !~ '^[0-9a-f]{64}$'
      OR batch_digest_v2 !~ '^[0-9a-f]{64}$'));

SELECT capacity.assert_equal('requests bind to active matching prototype keys', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM capacity.requests r
   LEFT JOIN quota.write_keys k ON k.key_id = r.key_id
   WHERE k.key_id IS NULL OR NOT k.active OR k.project <> r.project
      OR k.environment <> r.environment));

SELECT capacity.assert_equal('project usage and key policies match synthetic measurement profile', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) = 3 FROM quota.policies
     WHERE project IN ('prj_capacity_alpha', 'prj_capacity_beta', 'prj_capacity_gamma')
       AND monthly_events = 100000 AND monthly_bytes = 262144000
       AND key_event_capacity = 1000000 AND key_event_refill = 1000000
       AND project_event_capacity = 1000000 AND project_event_refill = 1000000
       AND key_byte_capacity = 1073741824 AND key_byte_refill = 1073741824
       AND project_byte_capacity = 1073741824 AND project_byte_refill = 1073741824)
    AND (SELECT count(*) = 3 FROM quota.write_keys
         WHERE key_id IN ('key_cap_alpha', 'key_cap_beta', 'key_cap_gamma') AND active)
    AND (SELECT count(*) = 3 FROM quota.scope_recovery WHERE is_open)
  ));

SELECT capacity.assert_equal('overlap old events reference a source request', '0'::jsonb,
  (SELECT to_jsonb(count(*)) FROM capacity.request_events
   WHERE (event_role = 'old' AND source_request_id = 0)
      OR (event_role = 'new' AND source_request_id <> 0)));

SELECT capacity.assert_equal('admission operations are balanced across clients', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) = (SELECT (value #>> '{}')::integer FROM capacity.expectations WHERE name = 'clients')
     FROM capacity.progress)
    AND NOT EXISTS (
      SELECT client_id
      FROM capacity.operations
      GROUP BY client_id
      HAVING count(*) <> (SELECT (value ->> 'ops_per_client')::integer
                          FROM capacity.expectations WHERE name = 'admission')
         OR min(seq) <> 0
         OR max(seq) <> count(*) - 1
         OR count(*) FILTER (WHERE is_warmup) <>
            (SELECT (value ->> 'warmup_ops_per_client')::integer
             FROM capacity.expectations WHERE name = 'admission')
    )
  ));

SELECT capacity.assert_equal('admission operation kind counts match plan',
  (SELECT value -> 'kind_counts' FROM capacity.expectations WHERE name = 'admission'),
  (SELECT jsonb_object_agg(op_kind, n) FROM (
    SELECT op_kind, count(*) AS n FROM capacity.operations GROUP BY op_kind
  ) counts));

SELECT capacity.assert_equal('admission operation expected status counts match plan',
  (SELECT value -> 'status_counts' FROM capacity.expectations WHERE name = 'admission'),
  (SELECT jsonb_object_agg(expected_status, n) FROM (
    SELECT expected_status, count(*) AS n FROM capacity.operations GROUP BY expected_status
  ) counts));

SELECT capacity.assert_equal('lookup operations are balanced across clients', 'true'::jsonb,
  to_jsonb(
    (SELECT count(*) = (SELECT (value #>> '{}')::integer FROM capacity.expectations WHERE name = 'clients')
     FROM capacity.lookup_progress)
    AND NOT EXISTS (
      SELECT client_id
      FROM capacity.lookup_ops
      GROUP BY client_id
      HAVING count(*) <> (SELECT (value ->> 'ops_per_client')::integer
                          FROM capacity.expectations WHERE name = 'lookup')
         OR min(seq) <> 0
         OR max(seq) <> count(*) - 1
         OR count(*) FILTER (WHERE is_warmup) <>
            (SELECT (value ->> 'warmup_ops_per_client')::integer
             FROM capacity.expectations WHERE name = 'lookup')
    )
  ));

SELECT capacity.assert_equal('initial progress cursors are zero',
  '{"admission":0,"lookup":0}'::jsonb,
  jsonb_build_object(
    'admission', (SELECT coalesce(max(next_seq), 0) FROM capacity.progress),
    'lookup', (SELECT coalesce(max(next_seq), 0) FROM capacity.lookup_progress)
  ));

SELECT capacity.assert_equal('executable capacity role cannot read quota base tables', 'true'::jsonb,
  to_jsonb(
    NOT has_table_privilege('capacity_runner', 'quota.event_index', 'SELECT')
    AND NOT has_table_privilege('capacity_runner', 'quota.event_links', 'SELECT')
    AND NOT has_table_privilege('capacity_runner', 'quota.cycles', 'SELECT')
    AND NOT has_table_privilege('capacity_runner', 'quota.attempts', 'SELECT')
    AND NOT has_table_privilege('capacity_runner', 'quota.project_usage', 'SELECT')
    AND has_schema_privilege('capacity_runner', 'quota', 'USAGE')
    AND has_function_privilege('capacity_runner',
      'quota.admit(text, text, text, text, jsonb, uuid[], jsonb[], bigint, timestamptz, integer, integer)',
      'EXECUTE')
    AND has_function_privilege('capacity_runner',
      'quota.finish_attempt(bigint, bigint, text, text, timestamptz)', 'EXECUTE')
    AND NOT has_table_privilege('capacity_runner', 'capacity.outcomes', 'SELECT')
    AND has_table_privilege('capacity_runner', 'capacity.progress', 'UPDATE')
  ));
