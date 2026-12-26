\set ON_ERROR_STOP on

-- Regression controls for independent QA at baseline
-- caf573b8024352e8a7359f93a96440e56ad0a991.
--
-- 1. Protocol-valid single envelopes may repeat one event UUID. The prototype
--    must reject repeated IDs deterministically before charging or writing any
--    reservation state.
-- 2. Monthly retry_after must compute the next UTC month boundary independently
--    of the session TimeZone (including DST transitions and month boundaries).

CREATE TEMP VIEW quota_duplicate_state AS
SELECT jsonb_build_object(
  'project_usage', (
    SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY u.period_start), '[]'::jsonb)
    FROM quota.project_usage u WHERE u.project = 'prj_shared'
  ),
  'rate_buckets', (
    SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.scope_type, b.scope_id, b.resource), '[]'::jsonb)
    FROM quota.rate_buckets b
    WHERE (b.scope_type = 'project' AND b.scope_id = 'prj_shared')
       OR (b.scope_type = 'key' AND b.scope_id IN ('key_shared_prod', 'key_shared_test'))
  ),
  'submissions', (
    SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.environment, s.submission_id), '[]'::jsonb)
    FROM quota.submissions s WHERE s.project = 'prj_shared'
  ),
  'cycles', (
    SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.cycle_id), '[]'::jsonb)
    FROM quota.cycles c WHERE c.project = 'prj_shared'
  ),
  'attempts', (
    SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.cycle_id, a.fence), '[]'::jsonb)
    FROM quota.attempts a JOIN quota.cycles c USING (cycle_id)
    WHERE c.project = 'prj_shared'
  ),
  'event_index', (
    SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.environment, i.event_id), '[]'::jsonb)
    FROM quota.event_index i WHERE i.project = 'prj_shared'
  ),
  'event_links', (
    SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.environment, l.event_id, l.epoch, l.cycle_id), '[]'::jsonb)
    FROM quota.event_links l WHERE l.project = 'prj_shared'
  ),
  'event_store', (
    SELECT coalesce(jsonb_agg(to_jsonb(st) ORDER BY st.environment, st.event_id), '[]'::jsonb)
    FROM quota.event_store st WHERE st.project = 'prj_shared'
  )
) AS state;

CREATE TEMP TABLE quota_duplicate_snapshots(label text PRIMARY KEY, state jsonb);
INSERT INTO quota_duplicate_snapshots SELECT 'before', state FROM quota_duplicate_state;

SELECT quota.assert_equal('duplicate_identical fixture has two protocol-validated items', '2'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.fixtures f, jsonb_array_elements(f.events) e
   WHERE f.name = 'duplicate_identical'));
SELECT quota.assert_equal('duplicate_identical fixture repeats one UUID', '1'::jsonb,
  (SELECT to_jsonb(count(DISTINCT e ->> 'id')) FROM quota.fixtures f, jsonb_array_elements(f.events) e
   WHERE f.name = 'duplicate_identical'));
SELECT quota.assert_equal('duplicate_identical fixture repeats identical envelope items', '1'::jsonb,
  (SELECT to_jsonb(count(DISTINCT item::text))
   FROM quota.fixtures f, jsonb_array_elements(f.envelope -> 'items') item
   WHERE f.name = 'duplicate_identical'));
SELECT quota.assert_equal('duplicate_conflict fixture repeats one UUID with differing items', '1'::jsonb,
  (SELECT to_jsonb(count(DISTINCT e ->> 'id')) FROM quota.fixtures f, jsonb_array_elements(f.events) e
   WHERE f.name = 'duplicate_conflict'));

SELECT quota.assert_equal('identical repeated UUID in one envelope rejects deterministically',
  '"duplicate_event_id"'::jsonb,
  quota.admit_fixture('duplicate_identical', 'key_shared_prod', '2026-03-15 00:00:00+00') -> 'status');
SELECT quota.assert_equal('identical repeated UUID rejection is deterministic on retry',
  '"duplicate_event_id"'::jsonb,
  quota.admit_fixture('duplicate_identical', 'key_shared_prod', '2026-03-15 00:00:00+00') -> 'status');
SELECT quota.assert_equal('repeated UUID with differing content rejects deterministically',
  '"duplicate_event_id"'::jsonb,
  quota.admit_fixture('duplicate_conflict', 'key_shared_test', '2026-03-15 00:00:00+00') -> 'status');

BEGIN;
SET LOCAL ROLE quota_caller;
SELECT quota.assert_equal('executable caller receives deterministic duplicate rejection',
  '"duplicate_event_id"'::jsonb,
  quota.admit_fixture('duplicate_identical', 'key_shared_prod', '2026-03-15 00:00:00+00') -> 'status');
RESET ROLE;
SELECT quota.assert_equal('caller duplicate rejection leaves all admission state unchanged before rollback',
  (SELECT state FROM quota_duplicate_snapshots WHERE label = 'before'),
  (SELECT state FROM quota_duplicate_state));
ROLLBACK;

INSERT INTO quota_duplicate_snapshots SELECT 'after', state FROM quota_duplicate_state;
SELECT quota.assert_equal('duplicate rejections leave all admission state unchanged without partial charge',
  (SELECT state FROM quota_duplicate_snapshots WHERE label = 'before'),
  (SELECT state FROM quota_duplicate_snapshots WHERE label = 'after'));
SELECT quota.assert_equal('duplicate rejections leave only the prior shared-project rows',
  '{"cycles": 2, "identities": 2, "links": 2, "submissions": 2, "attempts": 2, "store": 0}'::jsonb,
  jsonb_build_object(
    'cycles', (SELECT count(*) FROM quota.cycles WHERE project = 'prj_shared'),
    'identities', (SELECT count(*) FROM quota.event_index WHERE project = 'prj_shared'),
    'links', (SELECT count(*) FROM quota.event_links WHERE project = 'prj_shared'),
    'submissions', (SELECT count(*) FROM quota.submissions WHERE project = 'prj_shared'),
    'attempts', (SELECT count(*) FROM quota.attempts a JOIN quota.cycles c USING (cycle_id)
                 WHERE c.project = 'prj_shared'),
    'store', (SELECT count(*) FROM quota.event_store WHERE project = 'prj_shared')
  ));

CREATE TEMP VIEW quota_limits_state AS
SELECT jsonb_build_object(
  'project_usage', (
    SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY u.period_start), '[]'::jsonb)
    FROM quota.project_usage u WHERE u.project = 'prj_limits'
  ),
  'rate_buckets', (
    SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.scope_type, b.scope_id, b.resource), '[]'::jsonb)
    FROM quota.rate_buckets b
    WHERE (b.scope_type = 'project' AND b.scope_id = 'prj_limits')
       OR (b.scope_type = 'key' AND b.scope_id = 'key_limits')
  ),
  'submissions', (
    SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.environment, s.submission_id), '[]'::jsonb)
    FROM quota.submissions s WHERE s.project = 'prj_limits'
  ),
  'cycles', (
    SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.cycle_id), '[]'::jsonb)
    FROM quota.cycles c WHERE c.project = 'prj_limits'
  ),
  'attempts', (
    SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY a.cycle_id, a.fence), '[]'::jsonb)
    FROM quota.attempts a JOIN quota.cycles c USING (cycle_id)
    WHERE c.project = 'prj_limits'
  ),
  'event_index', (
    SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.environment, i.event_id), '[]'::jsonb)
    FROM quota.event_index i WHERE i.project = 'prj_limits'
  ),
  'event_links', (
    SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.environment, l.event_id, l.epoch, l.cycle_id), '[]'::jsonb)
    FROM quota.event_links l WHERE l.project = 'prj_limits'
  ),
  'event_store', (
    SELECT coalesce(jsonb_agg(to_jsonb(st) ORDER BY st.environment, st.event_id), '[]'::jsonb)
    FROM quota.event_store st WHERE st.project = 'prj_limits'
  )
) AS state;

CREATE TEMP TABLE quota_limits_snapshots(label text PRIMARY KEY, state jsonb);
INSERT INTO quota_limits_snapshots SELECT 'before', state FROM quota_limits_state;

BEGIN;
SET LOCAL TIME ZONE 'UTC';
SELECT quota.assert_equal('period_for keeps the UTC month start in UTC',
  'true'::jsonb,
  to_jsonb(quota.period_for('2026-03-15 00:00:00+00'::timestamptz)
    = '2026-03-01 00:00:00+00'::timestamptz));
SELECT quota.assert_equal('UTC 2026-03-15 monthly retry_after ends at UTC month boundary',
  '{"status":"rate_limited","retry_after":1468800,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-03-15 00:00:00+00'));

SET LOCAL TIME ZONE 'America/New_York';
SELECT quota.assert_equal('period_for keeps the UTC month start in America/New_York',
  'true'::jsonb,
  to_jsonb(quota.period_for('2026-03-15 00:00:00+00'::timestamptz)
    = '2026-03-01 00:00:00+00'::timestamptz));
SELECT quota.assert_equal('America/New_York 2026-03-15 monthly retry_after matches UTC month boundary',
  '{"status":"rate_limited","retry_after":1468800,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-03-15 00:00:00+00'));
SELECT quota.assert_equal('America/New_York 2026-11-15 monthly retry_after matches UTC month boundary',
  '{"status":"rate_limited","retry_after":1382400,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-11-15 00:00:00+00'));
SELECT quota.assert_equal('America/New_York mid-month-end monthly retry_after is exact UTC delta',
  '{"status":"rate_limited","retry_after":43200,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-03-31 12:00:00+00'));
SELECT quota.assert_equal('America/New_York final millisecond of March clamps retry_after to one second',
  '{"status":"rate_limited","retry_after":1,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-03-31 23:59:59.999+00'));
SELECT quota.assert_equal('America/New_York first millisecond of July reports 31-day month',
  '{"status":"rate_limited","retry_after":2678400,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-07-01 00:00:00+00'));
SELECT quota.assert_equal('America/New_York final millisecond of January clamps retry_after to one second',
  '{"status":"rate_limited","retry_after":1,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-01-31 23:59:59.999+00'));
SELECT quota.assert_equal('America/New_York first millisecond of February reports 28-day month',
  '{"status":"rate_limited","retry_after":2419200,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-02-01 00:00:00+00'));

SET LOCAL TIME ZONE 'Europe/Berlin';
SELECT quota.assert_equal('Europe/Berlin 2026-03-15 monthly retry_after matches UTC month boundary',
  '{"status":"rate_limited","retry_after":1468800,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-03-15 00:00:00+00'));
SELECT quota.assert_equal('Europe/Berlin first millisecond of April reports 30-day month',
  '{"status":"rate_limited","retry_after":2592000,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-04-01 00:00:00+00'));
SELECT quota.assert_equal('Europe/Berlin final millisecond of March clamps retry_after to one second',
  '{"status":"rate_limited","retry_after":1,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-03-31 23:59:59.999+00'));

SET LOCAL TIME ZONE 'Asia/Tokyo';
SELECT quota.assert_equal('Asia/Tokyo 2026-03-15 monthly retry_after matches UTC month boundary',
  '{"status":"rate_limited","retry_after":1468800,"scope":"project","window":"monthly","resource":"events"}'::jsonb,
  quota.admit_fixture('atomic_two', 'key_limits', '2026-03-15 00:00:00+00'));

-- Assert full state while still inside the transaction opened for the timezone
-- requests. Nothing may roll back residual writes before these checks.
SET LOCAL TIME ZONE 'UTC';
SELECT quota.assert_equal('monthly timezone rejections leave all admission state unchanged before outer rollback',
  (SELECT state FROM quota_limits_snapshots WHERE label = 'before'),
  (SELECT state FROM quota_limits_state));
SELECT quota.assert_equal('monthly timezone rejections create no cycles, identities, links, usage or buckets before outer rollback',
  '{"project_usage": 0, "rate_buckets": 0, "submissions": 0, "cycles": 0, "attempts": 0, "event_index": 0, "event_links": 0, "event_store": 0}'::jsonb,
  jsonb_build_object(
    'project_usage', (SELECT count(*) FROM quota.project_usage WHERE project = 'prj_limits'),
    'rate_buckets', (SELECT count(*) FROM quota.rate_buckets
                     WHERE (scope_type = 'project' AND scope_id = 'prj_limits')
                        OR (scope_type = 'key' AND scope_id = 'key_limits')),
    'submissions', (SELECT count(*) FROM quota.submissions WHERE project = 'prj_limits'),
    'cycles', (SELECT count(*) FROM quota.cycles WHERE project = 'prj_limits'),
    'attempts', (SELECT count(*) FROM quota.attempts a JOIN quota.cycles c USING (cycle_id)
                 WHERE c.project = 'prj_limits'),
    'event_index', (SELECT count(*) FROM quota.event_index WHERE project = 'prj_limits'),
    'event_links', (SELECT count(*) FROM quota.event_links WHERE project = 'prj_limits'),
    'event_store', (SELECT count(*) FROM quota.event_store WHERE project = 'prj_limits')
  ));
ROLLBACK;

-- Negative control: prove the snapshot assertion observes uncommitted residual
-- writes inside an open transaction. Inject the project-usage and rate-bucket
-- rows a leaking rejection path could leave, assert detection, then roll back
-- so the fixture database stays unchanged.
BEGIN;
INSERT INTO quota.project_usage(project, period_start)
VALUES ('prj_limits', '2026-03-01 00:00:00+00');
INSERT INTO quota.rate_buckets(scope_type, scope_id, resource, tokens, refilled_at)
VALUES ('key', 'key_limits', 'events', 0, '2026-03-15 00:00:00+00');
SELECT quota.assert_equal('negative control: snapshot detects in-transaction residual rows',
  'true'::jsonb,
  to_jsonb((SELECT state FROM quota_limits_state)
    IS DISTINCT FROM (SELECT state FROM quota_limits_snapshots WHERE label = 'before')));
SELECT quota.assert_equal('negative control: residual rows are visible before rollback',
  '{"project_usage": 1, "rate_buckets": 1, "submissions": 0, "cycles": 0, "attempts": 0, "event_index": 0, "event_links": 0, "event_store": 0}'::jsonb,
  jsonb_build_object(
    'project_usage', (SELECT count(*) FROM quota.project_usage WHERE project = 'prj_limits'),
    'rate_buckets', (SELECT count(*) FROM quota.rate_buckets
                     WHERE (scope_type = 'project' AND scope_id = 'prj_limits')
                        OR (scope_type = 'key' AND scope_id = 'key_limits')),
    'submissions', (SELECT count(*) FROM quota.submissions WHERE project = 'prj_limits'),
    'cycles', (SELECT count(*) FROM quota.cycles WHERE project = 'prj_limits'),
    'attempts', (SELECT count(*) FROM quota.attempts a JOIN quota.cycles c USING (cycle_id)
                 WHERE c.project = 'prj_limits'),
    'event_index', (SELECT count(*) FROM quota.event_index WHERE project = 'prj_limits'),
    'event_links', (SELECT count(*) FROM quota.event_links WHERE project = 'prj_limits'),
    'event_store', (SELECT count(*) FROM quota.event_store WHERE project = 'prj_limits')
  ));
ROLLBACK;
SELECT quota.assert_equal('negative control rollback restores unchanged timezone state',
  (SELECT state FROM quota_limits_snapshots WHERE label = 'before'),
  (SELECT state FROM quota_limits_state));
