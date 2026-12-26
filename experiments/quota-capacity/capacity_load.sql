\set ON_ERROR_STOP on

\copy capacity.requests (request_id, request_key, tenant, project, environment, key_id, submission_id, batch_digest_v1, batch_digest_v2, canonical_bytes, item_count, lease_ms, category) FROM 'requests.tsv' WITH (FORMAT csv, DELIMITER E'\t', QUOTE '~')
\copy capacity.request_events (request_id, ordinal, event_id, digest_v1, digest_v2, event_role, source_request_id) FROM 'request_events.tsv' WITH (FORMAT csv, DELIMITER E'\t', QUOTE '~')
\copy capacity.operations (client_id, seq, op_kind, request_id, target_request_id, now_ms, expected_status, is_warmup, project, environment) FROM 'operations.tsv' WITH (FORMAT csv, DELIMITER E'\t', QUOTE '~')
\copy capacity.lookup_ops (client_id, seq, source_request_id, is_warmup, project, environment) FROM 'lookups.tsv' WITH (FORMAT csv, DELIMITER E'\t', QUOTE '~')
\copy capacity.expectations (name, value) FROM 'expectations.tsv' WITH (FORMAT csv, DELIMITER E'\t', QUOTE '~')

INSERT INTO capacity.progress(client_id)
SELECT generate_series(
  0,
  (SELECT ((value #>> '{}')::integer) - 1 FROM capacity.expectations WHERE name = 'clients')
);

INSERT INTO capacity.lookup_progress(client_id)
SELECT generate_series(
  0,
  (SELECT ((value #>> '{}')::integer) - 1 FROM capacity.expectations WHERE name = 'clients')
);
