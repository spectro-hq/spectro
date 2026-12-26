SET TIME ZONE 'UTC';
SET datestyle = 'ISO, YMD';

COPY (
  SELECT line FROM (
    SELECT 'write_key|' || row_to_json(r)::text AS line
    FROM (SELECT * FROM quota.write_keys ORDER BY key_id) r
    UNION ALL
    SELECT 'policy|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.policies ORDER BY project) r
    UNION ALL
    SELECT 'usage|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.project_usage ORDER BY project, period_start) r
    UNION ALL
    SELECT 'bucket|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.rate_buckets ORDER BY scope_type, scope_id, resource) r
    UNION ALL
    SELECT 'submission|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.submissions ORDER BY project, environment, submission_id) r
    UNION ALL
    SELECT 'cycle|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.cycles ORDER BY cycle_id) r
    UNION ALL
    SELECT 'attempt|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.attempts ORDER BY cycle_id, fence) r
    UNION ALL
    SELECT 'identity|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.event_index ORDER BY project, environment, event_id) r
    UNION ALL
    SELECT 'link|' || row_to_json(r)::text
    FROM (
      SELECT * FROM quota.event_links
      ORDER BY project, environment, event_id, epoch, cycle_id
    ) r
    UNION ALL
    SELECT 'store|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.event_store ORDER BY project, environment, event_id) r
    UNION ALL
    SELECT 'retired|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.retired_scopes ORDER BY project, environment) r
    UNION ALL
    SELECT 'scope|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.scope_recovery ORDER BY project, environment) r
    UNION ALL
    SELECT 'retention|' || row_to_json(r)::text
    FROM (SELECT * FROM quota.retention_state ORDER BY singleton) r
  ) rows
  ORDER BY line
) TO STDOUT;
