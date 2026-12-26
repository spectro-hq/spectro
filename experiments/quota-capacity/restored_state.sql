SELECT jsonb_build_object(
  'row_counts', jsonb_build_object(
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
  ),
  'cycles_by_state', (
    SELECT jsonb_build_object(
      'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
      'publishing', count(*) FILTER (WHERE state = 'publishing'),
      'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
      'released', count(*) FILTER (WHERE state = 'released')
    ) FROM quota.cycles
  ),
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
  'identities_by_state', (
    SELECT jsonb_build_object(
      'confirmed', count(*) FILTER (WHERE state = 'confirmed'),
      'pending', count(*) FILTER (WHERE state = 'pending'),
      'uncertain', count(*) FILTER (WHERE state = 'uncertain'),
      'released', count(*) FILTER (WHERE state = 'released')
    ) FROM quota.event_index
  ),
  'links_by_state', (
    SELECT jsonb_build_object(
      'active', count(*) FILTER (WHERE state = 'active'),
      'released', count(*) FILTER (WHERE state = 'released')
    ) FROM quota.event_links
  ),
  'tombstones', (SELECT count(*) FROM quota.event_index WHERE tombstone),
  'open_scopes', (SELECT count(*) FROM quota.scope_recovery WHERE is_open),
  'retention_state', (SELECT to_jsonb(r) FROM quota.retention_state r),
  'scope_digests', (
    SELECT jsonb_object_agg(
      project || '/' || environment,
      quota.scope_checkpoint_digest(project, environment)
      ORDER BY project, environment
    )
    FROM quota.scope_recovery
  )
);
