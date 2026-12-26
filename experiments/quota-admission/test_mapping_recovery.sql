\set ON_ERROR_STOP on

-- Helpers for the disposable mapping/recovery database. Every corruption case
-- runs inside a transaction that rolls back, so each case starts from the same
-- clean four-scope fixture and leaves only its assertion output behind.
CREATE OR REPLACE FUNCTION quota.mapping_snapshot()
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'usage', (
      SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY project, period_start), '[]'::jsonb)
      FROM quota.project_usage u
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    ),
    'buckets', (
      SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY scope_type, scope_id, resource), '[]'::jsonb)
      FROM quota.rate_buckets b
    ),
    'write_keys', (
      SELECT coalesce(jsonb_agg(to_jsonb(k) ORDER BY key_id), '[]'::jsonb)
      FROM quota.write_keys k
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    ),
    'policies', (
      SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY project), '[]'::jsonb)
      FROM quota.policies p
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    ),
    'submissions', (
      SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY project, environment, submission_id), '[]'::jsonb)
      FROM quota.submissions s
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    ),
    'cycles', (
      SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY cycle_id), '[]'::jsonb)
      FROM quota.cycles c
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    ),
    'attempts', (
      SELECT coalesce(jsonb_agg(to_jsonb(a) ORDER BY cycle_id, fence), '[]'::jsonb)
      FROM (
        SELECT a.* FROM quota.attempts a
        JOIN quota.cycles c USING (cycle_id)
        WHERE c.project IN ('prj_mapping_alpha', 'prj_mapping_beta')
      ) a
    ),
    'identities', (
      SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY project, environment, event_id), '[]'::jsonb)
      FROM quota.event_index i
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    ),
    'links', (
      SELECT coalesce(
        jsonb_agg(to_jsonb(l) ORDER BY project, environment, event_id, epoch, cycle_id),
        '[]'::jsonb
      )
      FROM quota.event_links l
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    ),
    'store', (
      SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY project, environment, event_id), '[]'::jsonb)
      FROM quota.event_store s
      WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta')
    )
  );
$$;

CREATE OR REPLACE FUNCTION quota.mapping_faults(p_project text, p_environment text)
RETURNS text[]
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(array_agg(fault ORDER BY fault), ARRAY[]::text[])
  FROM quota.scope_integrity_faults(p_project, p_environment) AS f(fault);
$$;

CREATE OR REPLACE FUNCTION quota.project_faults(p_project text)
RETURNS text[]
LANGUAGE sql
STABLE
AS $$
  SELECT coalesce(array_agg(fault ORDER BY fault), ARRAY[]::text[])
  FROM quota.project_integrity_faults(p_project) AS f(fault);
$$;

CREATE OR REPLACE FUNCTION quota.assert_scope_fault(
  p_label text,
  p_project text,
  p_environment text,
  p_fault text
) RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_fault = ANY(quota.mapping_faults(p_project, p_environment)) THEN
    RETURN 'ok - ' || p_label;
  END IF;
  RAISE EXCEPTION 'assertion % failed: diagnostic % missing from %',
    p_label, p_fault, quota.mapping_faults(p_project, p_environment);
END;
$$;

CREATE OR REPLACE FUNCTION quota.assert_project_fault(
  p_label text,
  p_project text,
  p_fault text
) RETURNS text
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_fault = ANY(quota.project_faults(p_project)) THEN
    RETURN 'ok - ' || p_label;
  END IF;
  RAISE EXCEPTION 'assertion % failed: diagnostic % missing from %',
    p_label, p_fault, quota.project_faults(p_project);
END;
$$;

CREATE OR REPLACE FUNCTION quota.assert_scope_quarantined(
  p_label text,
  p_project text,
  p_environment text,
  p_expected_manifest text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  before jsonb := quota.mapping_snapshot();
  v_result text;
BEGIN
  v_result := quota.open_restored_scope(
    p_project, p_environment, ARRAY[1, 2], true, p_expected_manifest
  );
  PERFORM quota.assert_equal(p_label || ' quarantined', '"quarantined"'::jsonb, to_jsonb(v_result));
  PERFORM quota.assert_equal(p_label || ' stays closed', 'true'::jsonb,
    to_jsonb(coalesce((
      SELECT bool_and(NOT is_open) FROM quota.scope_recovery
      WHERE project = p_project AND environment = p_environment
    ), true)));
  PERFORM quota.assert_equal(p_label || ' changes no mapping rows',
    before, quota.mapping_snapshot());
  RETURN 'ok - ' || p_label || ' remained closed and quarantined';
END;
$$;

CREATE OR REPLACE FUNCTION quota.assert_scope_open_clean(
  p_label text,
  p_project text,
  p_environment text
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  before jsonb := quota.mapping_snapshot();
  v_result text;
BEGIN
  v_result := quota.open_restored_scope(p_project, p_environment, ARRAY[1, 2], true);
  PERFORM quota.assert_equal(p_label || ' remains eligible', '"open"'::jsonb, to_jsonb(v_result));
  PERFORM quota.assert_equal(p_label || ' is open', 'true'::jsonb,
    to_jsonb(coalesce((
      SELECT bool_and(is_open) FROM quota.scope_recovery
      WHERE project = p_project AND environment = p_environment
    ), false)));
  PERFORM quota.assert_equal(p_label || ' still exposes two own events', '2'::jsonb,
    to_jsonb(quota.visible_count(p_project, p_environment, 1769817605000)));
  PERFORM quota.assert_equal(p_label || ' changes no mapping rows',
    before, quota.mapping_snapshot());
  RETURN 'ok - ' || p_label || ' opened with two own events';
END;
$$;

CREATE OR REPLACE FUNCTION quota.assert_scope_denied(
  p_label text,
  p_project text,
  p_environment text,
  p_fixture text,
  p_key text,
  p_admission_status text DEFAULT 'recovery_closed'
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  before jsonb := quota.mapping_snapshot();
BEGIN
  PERFORM quota.assert_equal(p_label || ' denies admission',
    to_jsonb(p_admission_status),
    quota.admit_fixture(p_fixture, p_key, '2026-01-10 01:00:00+00') -> 'status');
  PERFORM quota.assert_equal(p_label || ' denies processing/replay', '"recovery_closed"'::jsonb,
    quota.processor_fixture(p_fixture, 1769817605000) -> 'status');
  PERFORM quota.assert_equal(p_label || ' exposes no events', '0'::jsonb,
    to_jsonb(quota.visible_count(p_project, p_environment, 1769817605000)));
  PERFORM quota.assert_equal(p_label || ' causes no cross-tenant charge or mapping change',
    before, quota.mapping_snapshot());
  RETURN 'ok - ' || p_label || ' denied admission, replay and visibility without side effects';
END;
$$;

-- Caller-supplied per-scope checkpoint digests captured before any corruption.
-- These are synthetic external expectations, not authenticated custody or
-- trusted external material in this prototype.
CREATE TEMP TABLE mapping_expected AS
SELECT project, environment, quota.scope_checkpoint_digest(project, environment) AS manifest
FROM quota.scope_recovery
WHERE project IN ('prj_mapping_alpha', 'prj_mapping_beta');

CREATE TEMP TABLE mapping_manifest_expected AS
SELECT md5(string_agg(line, E'\n' ORDER BY line)) AS manifest
FROM quota.manifest_rows('complete') line;

\echo --- clean scopes and legitimate shared UUID across tenants
BEGIN;
DO $$
DECLARE
  r record;
  before jsonb := quota.mapping_snapshot();
BEGIN
  FOR r IN SELECT * FROM mapping_expected ORDER BY project, environment LOOP
    PERFORM quota.assert_equal('clean ' || r.project || '/' || r.environment || ' has no scope faults',
      '[]'::jsonb, to_jsonb(quota.mapping_faults(r.project, r.environment)));
    PERFORM quota.assert_equal('clean ' || r.project || ' has no project faults',
      '[]'::jsonb, to_jsonb(quota.project_faults(r.project)));
    PERFORM quota.assert_equal('clean ' || r.project || '/' || r.environment || ' opens with matching checkpoint',
      '"open"'::jsonb,
      to_jsonb(quota.open_restored_scope(r.project, r.environment, ARRAY[1, 2], true, r.manifest)));
    PERFORM quota.assert_equal('clean ' || r.project || '/' || r.environment || ' exposes two events',
      '2'::jsonb, to_jsonb(quota.visible_count(r.project, r.environment, 1769817605000)));
  END LOOP;
  PERFORM quota.assert_equal('clean shared UUID across four scopes is not a duplicate fault',
    '4'::jsonb,
    (SELECT to_jsonb(count(*)) FROM quota.event_index
     WHERE event_id = quota.fixture_event_id('mapping_alpha_prod', 0)));
  PERFORM quota.assert_equal('clean scope checks change no mapping rows',
    before, quota.mapping_snapshot());
END;
$$;
SELECT quota.assert_scope_quarantined(
  'clean scope rejects malformed expected checkpoint',
  'prj_mapping_alpha', 'production', 'not-a-64-hex-digest'
);
SELECT quota.assert_scope_quarantined(
  'clean scope rejects wrong expected checkpoint',
  'prj_mapping_alpha', 'production', repeat('0', 64)
);
ROLLBACK;

\echo --- missing_identity
BEGIN;
SET LOCAL session_replication_role = replica;
DELETE FROM quota.event_index
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('missing identity reports orphan link',
  'prj_mapping_alpha', 'production', 'link_without_identity');
SELECT quota.assert_scope_quarantined('missing identity', 'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('missing identity', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('missing identity alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('missing identity beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing identity beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- missing_link
BEGIN;
DELETE FROM quota.event_links
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SELECT quota.assert_scope_fault('missing link reports cycle count mismatch',
  'prj_mapping_alpha', 'production', 'cycle_link_count_mismatch');
SELECT quota.assert_scope_quarantined('missing link', 'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('missing link', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('missing link alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('missing link beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing link beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- missing_cycle
BEGIN;
SET LOCAL session_replication_role = replica;
DELETE FROM quota.cycles
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('missing cycle reports submission latest-cycle gap',
  'prj_mapping_alpha', 'production', 'submission_latest_cycle_missing');
SELECT quota.assert_scope_fault('missing cycle reports orphan link cycle',
  'prj_mapping_alpha', 'production', 'link_cycle_missing');
SELECT quota.assert_project_fault('missing cycle changes project usage expectation',
  'prj_mapping_alpha', 'project_usage_mismatch');
SELECT quota.assert_scope_quarantined('missing cycle alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('missing cycle alpha test shares project usage',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_denied('missing cycle alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('missing cycle alpha test',
  'prj_mapping_alpha', 'test', 'mapping_alpha_test', 'key_map_alpha_test');
SELECT quota.assert_scope_open_clean('missing cycle beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing cycle beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- missing_scope
BEGIN;
DELETE FROM quota.scope_recovery
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SELECT quota.assert_scope_fault('missing scope reports missing metadata',
  'prj_mapping_alpha', 'production', 'missing_scope');
SELECT quota.assert_scope_quarantined('missing scope', 'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('missing scope', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('missing scope alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('missing scope beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing scope beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- missing_submission
BEGIN;
SET LOCAL session_replication_role = replica;
DELETE FROM quota.submissions
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('missing submission reports cycle without submission',
  'prj_mapping_alpha', 'production', 'cycle_submission_missing');
SELECT quota.assert_scope_quarantined('missing submission', 'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('missing submission', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('missing submission alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('missing submission beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing submission beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- duplicate_identity
BEGIN;
ALTER TABLE quota.event_index DROP CONSTRAINT event_index_pkey CASCADE;
INSERT INTO quota.event_index(
  project, environment, event_id, digest, digest_key_version,
  epoch, first_ms, state, tombstone, tombstone_ms
)
SELECT project, environment, event_id, digest, digest_key_version,
  epoch, first_ms + 1, state, tombstone, tombstone_ms
FROM quota.event_index
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SELECT quota.assert_scope_fault('duplicate identity reports duplicated scope-event mapping',
  'prj_mapping_alpha', 'production', 'duplicate_identity');
SELECT quota.assert_scope_quarantined('duplicate identity', 'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('duplicate identity', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('duplicate identity alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('duplicate identity beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('duplicate identity beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- duplicate_link
BEGIN;
ALTER TABLE quota.event_links DROP CONSTRAINT event_links_pkey;
INSERT INTO quota.event_links(project, environment, event_id, epoch, cycle_id, state)
SELECT project, environment, event_id, epoch, cycle_id, state
FROM quota.event_links
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SELECT quota.assert_scope_fault('duplicate link reports duplicated event-cycle mapping',
  'prj_mapping_alpha', 'production', 'duplicate_link');
SELECT quota.assert_scope_quarantined('duplicate link', 'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('duplicate link', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('duplicate link alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('duplicate link beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('duplicate link beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- duplicate_scope
BEGIN;
ALTER TABLE quota.scope_recovery DROP CONSTRAINT scope_recovery_pkey;
INSERT INTO quota.scope_recovery(project, environment, is_open, required_key_versions)
SELECT project, environment, is_open, required_key_versions
FROM quota.scope_recovery
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SELECT quota.assert_scope_fault('duplicate scope reports duplicated scope row',
  'prj_mapping_alpha', 'production', 'duplicate_scope');
SELECT quota.assert_scope_quarantined('duplicate scope', 'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('duplicate scope', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('duplicate scope alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('duplicate scope beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('duplicate scope beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- duplicate_scope_mixed_state
BEGIN;
ALTER TABLE quota.scope_recovery DROP CONSTRAINT scope_recovery_pkey;
INSERT INTO quota.scope_recovery(project, environment, is_open, required_key_versions)
SELECT project, environment, true, required_key_versions
FROM quota.scope_recovery
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SELECT quota.assert_scope_fault('mixed-state duplicate scope reports duplicated scope row',
  'prj_mapping_alpha', 'production', 'duplicate_scope');
-- Probe admission, processing and visibility before open_restored_scope
-- normalizes the duplicate rows, so visibility itself must count every row.
SELECT quota.assert_scope_denied('mixed-state duplicate scope', 'prj_mapping_alpha', 'production',
  'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_quarantined('mixed-state duplicate scope',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_open_clean('mixed-state duplicate scope alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('mixed-state duplicate scope beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('mixed-state duplicate scope beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- cross_tenant_link_cycle
BEGIN;
INSERT INTO quota.event_links(project, environment, event_id, epoch, cycle_id, state)
SELECT 'prj_mapping_alpha', 'production', l.event_id, l.epoch,
  (SELECT cycle_id FROM quota.cycles
   WHERE project = 'prj_mapping_beta' AND environment = 'production'),
  'active'
FROM quota.event_links l
WHERE l.project = 'prj_mapping_alpha' AND l.environment = 'production'
  AND l.event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SELECT quota.assert_scope_fault('cross-tenant link cycle reports foreign cycle in alpha',
  'prj_mapping_alpha', 'production', 'link_cycle_cross_scope');
SELECT quota.assert_scope_fault('cross-tenant link cycle reports foreign link in beta',
  'prj_mapping_beta', 'production', 'foreign_link_references_cycle');
SELECT quota.assert_scope_quarantined('cross-tenant link cycle alpha',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('cross-tenant link cycle beta',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('cross-tenant link cycle alpha',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('cross-tenant link cycle beta',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('cross-tenant link cycle alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('cross-tenant link cycle beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- cross_tenant_link_identity
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO quota.event_links(project, environment, event_id, epoch, cycle_id, state)
SELECT 'prj_mapping_beta', 'production', i.event_id, i.epoch,
  (SELECT cycle_id FROM quota.cycles
   WHERE project = 'prj_mapping_alpha' AND environment = 'production'),
  'active'
FROM quota.event_index i
WHERE i.project = 'prj_mapping_alpha' AND i.environment = 'production'
  AND i.event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('cross-tenant link identity reports orphan link in beta',
  'prj_mapping_beta', 'production', 'link_without_identity');
SELECT quota.assert_scope_fault('cross-tenant link identity reports foreign link in alpha',
  'prj_mapping_alpha', 'production', 'foreign_link_references_identity');
SELECT quota.assert_scope_quarantined('cross-tenant link identity alpha',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('cross-tenant link identity beta',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('cross-tenant link identity alpha',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('cross-tenant link identity beta',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('cross-tenant link identity alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('cross-tenant link identity beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- remap_identity_scope
BEGIN;
SET LOCAL session_replication_role = replica;
UPDATE quota.event_index SET project = 'prj_mapping_beta', environment = 'production'
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('remapped identity leaves orphan link in alpha',
  'prj_mapping_alpha', 'production', 'link_without_identity');
SELECT quota.assert_scope_fault('remapped identity points epoch across scopes in beta',
  'prj_mapping_beta', 'production', 'identity_epoch_cross_scope');
SELECT quota.assert_scope_fault('remapped identity is referenced by foreign cycle in alpha',
  'prj_mapping_alpha', 'production', 'foreign_identity_references_cycle');
SELECT quota.assert_scope_quarantined('remapped identity alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('remapped identity beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('remapped identity alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('remapped identity beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('remapped identity alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('remapped identity beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- remap_link_scope
BEGIN;
SET LOCAL session_replication_role = replica;
UPDATE quota.event_links SET project = 'prj_mapping_beta', environment = 'production'
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('remapped link leaves cycle short in alpha',
  'prj_mapping_alpha', 'production', 'cycle_link_count_mismatch');
SELECT quota.assert_scope_fault('remapped link references foreign identity in beta',
  'prj_mapping_beta', 'production', 'link_without_identity');
SELECT quota.assert_scope_fault('remapped link references foreign cycle in beta',
  'prj_mapping_beta', 'production', 'link_cycle_cross_scope');
SELECT quota.assert_scope_quarantined('remapped link alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('remapped link beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('remapped link alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('remapped link beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('remapped link alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('remapped link beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- remap_cycle_scope
BEGIN;
SET LOCAL session_replication_role = replica;
UPDATE quota.cycles SET project = 'prj_mapping_beta', environment = 'production'
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('remapped cycle leaves submission latest-cycle cross-scope in alpha',
  'prj_mapping_alpha', 'production', 'submission_latest_cycle_cross_scope');
SELECT quota.assert_scope_fault('remapped cycle leaves link cycle cross-scope in alpha',
  'prj_mapping_alpha', 'production', 'link_cycle_cross_scope');
SELECT quota.assert_scope_fault('remapped cycle references foreign submission in beta',
  'prj_mapping_beta', 'production', 'cycle_submission_cross_scope');
SELECT quota.assert_project_fault('remapped cycle breaks alpha project usage', 'prj_mapping_alpha', 'project_usage_mismatch');
SELECT quota.assert_project_fault('remapped cycle breaks beta project usage', 'prj_mapping_beta', 'project_usage_mismatch');
SELECT quota.assert_scope_quarantined('remapped cycle alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('remapped cycle alpha test',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_quarantined('remapped cycle beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_quarantined('remapped cycle beta test',
  'prj_mapping_beta', 'test');
SELECT quota.assert_scope_denied('remapped cycle alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('remapped cycle beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_denied('remapped cycle alpha test',
  'prj_mapping_alpha', 'test', 'mapping_alpha_test', 'key_map_alpha_test');
SELECT quota.assert_scope_denied('remapped cycle beta test',
  'prj_mapping_beta', 'test', 'mapping_beta_test', 'key_map_beta_test');
ROLLBACK;

\echo --- remap_submission_scope
BEGIN;
SET LOCAL session_replication_role = replica;
UPDATE quota.submissions SET project = 'prj_mapping_beta', environment = 'production'
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('remapped submission leaves cycle cross-scope in alpha',
  'prj_mapping_alpha', 'production', 'cycle_submission_cross_scope');
SELECT quota.assert_scope_fault('remapped submission is referenced by foreign cycle in beta',
  'prj_mapping_beta', 'production', 'foreign_cycle_references_submission');
SELECT quota.assert_scope_fault('remapped submission latest-cycle cross-scope in beta',
  'prj_mapping_beta', 'production', 'submission_latest_cycle_cross_scope');
SELECT quota.assert_scope_quarantined('remapped submission alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('remapped submission beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('remapped submission alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('remapped submission beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('remapped submission alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('remapped submission beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- identity_epoch_cross_tenant
BEGIN;
UPDATE quota.event_index
SET epoch = (SELECT cycle_id FROM quota.cycles
             WHERE project = 'prj_mapping_beta' AND environment = 'production')
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
UPDATE quota.event_links
SET epoch = (SELECT cycle_id FROM quota.cycles
             WHERE project = 'prj_mapping_beta' AND environment = 'production')
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SELECT quota.assert_scope_fault('cross-tenant epoch reports identity epoch cross-scope in alpha',
  'prj_mapping_alpha', 'production', 'identity_epoch_cross_scope');
SELECT quota.assert_scope_fault('cross-tenant epoch reports foreign identity in beta',
  'prj_mapping_beta', 'production', 'foreign_identity_references_cycle');
SELECT quota.assert_scope_quarantined('cross-tenant epoch alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('cross-tenant epoch beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('cross-tenant epoch alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('cross-tenant epoch beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('cross-tenant epoch alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('cross-tenant epoch beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- submission_latest_cycle_cross_tenant
BEGIN;
UPDATE quota.submissions
SET latest_cycle = (SELECT cycle_id FROM quota.cycles
                    WHERE project = 'prj_mapping_beta' AND environment = 'production')
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SELECT quota.assert_scope_fault('cross-tenant latest-cycle reports alpha cross-scope',
  'prj_mapping_alpha', 'production', 'submission_latest_cycle_cross_scope');
SELECT quota.assert_scope_fault('cross-tenant latest-cycle reports foreign submission in beta',
  'prj_mapping_beta', 'production', 'foreign_submission_references_cycle');
SELECT quota.assert_scope_quarantined('cross-tenant latest-cycle alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('cross-tenant latest-cycle beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('cross-tenant latest-cycle alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('cross-tenant latest-cycle beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('cross-tenant latest-cycle alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('cross-tenant latest-cycle beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- cycle_submission_cross_tenant
BEGIN;
SET LOCAL session_replication_role = replica;
UPDATE quota.cycles
SET submission_id = (SELECT submission_id FROM quota.submissions
                     WHERE project = 'prj_mapping_beta' AND environment = 'production')
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SET LOCAL session_replication_role = origin;
SELECT quota.assert_scope_fault('cross-tenant cycle submission reports alpha cross-scope',
  'prj_mapping_alpha', 'production', 'cycle_submission_cross_scope');
SELECT quota.assert_scope_fault('cross-tenant cycle submission reports alpha latest-cycle mismatch',
  'prj_mapping_alpha', 'production', 'submission_latest_cycle_mismatch');
SELECT quota.assert_scope_fault('cross-tenant cycle submission reports foreign cycle in beta',
  'prj_mapping_beta', 'production', 'foreign_cycle_references_submission');
SELECT quota.assert_scope_quarantined('cross-tenant cycle submission alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('cross-tenant cycle submission beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('cross-tenant cycle submission alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('cross-tenant cycle submission beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('cross-tenant cycle submission alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('cross-tenant cycle submission beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- identity_digest_remap
BEGIN;
UPDATE quota.event_index
SET digest = (
  SELECT digest FROM quota.event_index
  WHERE project = 'prj_mapping_alpha' AND environment = 'production'
    AND event_id = quota.fixture_event_id('mapping_alpha_prod', 0)
)
WHERE project = 'prj_mapping_beta' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_beta_prod', 0);
SELECT quota.assert_equal('digest substitution changes beta checkpoint digest', 'true'::jsonb,
  to_jsonb((
    SELECT quota.scope_checkpoint_digest('prj_mapping_beta', 'production') <> manifest
    FROM mapping_expected
    WHERE project = 'prj_mapping_beta' AND environment = 'production'
  )));
SELECT quota.assert_scope_quarantined(
  'identity digest remap beta production',
  'prj_mapping_beta', 'production',
  (SELECT manifest FROM mapping_expected
   WHERE project = 'prj_mapping_beta' AND environment = 'production')
);
SELECT quota.assert_scope_denied('identity digest remap beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('identity digest remap alpha production unaffected',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_open_clean('identity digest remap alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('identity digest remap beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- store_admitted_time_mismatch
BEGIN;
UPDATE quota.event_store
SET admitted_at_ms = admitted_at_ms + 1
WHERE project = 'prj_mapping_beta' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_beta_prod', 1);
SELECT quota.assert_scope_fault('store time mismatch reports admitted-time mismatch',
  'prj_mapping_beta', 'production', 'store_admitted_time_mismatch');
SELECT quota.assert_scope_quarantined('store time mismatch beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('store time mismatch beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('store time mismatch alpha production unaffected',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_open_clean('store time mismatch alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('store time mismatch beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- store_cross_tenant_row
BEGIN;
INSERT INTO quota.event_store(
  project, environment, event_id, payload, admitted_at_ms, processed_at_ms
)
SELECT 'prj_mapping_beta', 'production', event_id, payload, admitted_at_ms, processed_at_ms
FROM quota.event_store
WHERE project = 'prj_mapping_alpha' AND environment = 'production'
  AND event_id = quota.fixture_event_id('mapping_alpha_prod', 1);
SELECT quota.assert_scope_fault('cross-tenant store row reports orphan store row in beta',
  'prj_mapping_beta', 'production', 'store_without_identity');
SELECT quota.assert_scope_fault('cross-tenant store row reports foreign store reference in alpha',
  'prj_mapping_alpha', 'production', 'foreign_store_references_identity');
SELECT quota.assert_scope_quarantined('cross-tenant store row alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('cross-tenant store row beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_denied('cross-tenant store row alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('cross-tenant store row beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('cross-tenant store row alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('cross-tenant store row beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- usage_tamper
BEGIN;
UPDATE quota.project_usage SET reserved_events = reserved_events + 1
WHERE project = 'prj_mapping_beta';
SELECT quota.assert_project_fault('tampered usage reports beta project mismatch',
  'prj_mapping_beta', 'project_usage_mismatch');
SELECT quota.assert_scope_quarantined('tampered usage beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_quarantined('tampered usage beta test',
  'prj_mapping_beta', 'test');
SELECT quota.assert_scope_denied('tampered usage beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_denied('tampered usage beta test',
  'prj_mapping_beta', 'test', 'mapping_beta_test', 'key_map_beta_test');
SELECT quota.assert_scope_open_clean('tampered usage alpha production unaffected',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_open_clean('tampered usage alpha test unaffected',
  'prj_mapping_alpha', 'test');
ROLLBACK;

\echo --- usage_cross_tenant_remap
BEGIN;
DELETE FROM quota.project_usage WHERE project = 'prj_mapping_beta';
UPDATE quota.project_usage SET project = 'prj_mapping_beta' WHERE project = 'prj_mapping_alpha';
SELECT quota.assert_project_fault('remapped usage reports alpha mismatch',
  'prj_mapping_alpha', 'project_usage_mismatch');
SELECT quota.assert_project_fault('remapped usage reports beta mismatch',
  'prj_mapping_beta', 'project_usage_mismatch');
SELECT quota.assert_scope_quarantined('remapped usage alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('remapped usage alpha test',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_quarantined('remapped usage beta production',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_quarantined('remapped usage beta test',
  'prj_mapping_beta', 'test');
SELECT quota.assert_scope_denied('remapped usage alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_denied('remapped usage alpha test',
  'prj_mapping_alpha', 'test', 'mapping_alpha_test', 'key_map_alpha_test');
SELECT quota.assert_scope_denied('remapped usage beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_denied('remapped usage beta test',
  'prj_mapping_beta', 'test', 'mapping_beta_test', 'key_map_beta_test');
ROLLBACK;

\echo --- missing_write_key
BEGIN;
DELETE FROM quota.write_keys
WHERE key_id = 'key_map_alpha_prod';
SELECT quota.assert_scope_fault('missing write key reports empty key scope',
  'prj_mapping_alpha', 'production', 'scope_write_key_missing');
SELECT quota.assert_equal('missing write key changes alpha checkpoint digest', 'true'::jsonb,
  to_jsonb((SELECT quota.scope_checkpoint_digest('prj_mapping_alpha', 'production') <> manifest
            FROM mapping_expected
            WHERE project = 'prj_mapping_alpha' AND environment = 'production')));
SELECT quota.assert_equal('missing write key changes global manifest', 'true'::jsonb,
  to_jsonb((
    SELECT md5(string_agg(line, E'\n' ORDER BY line))
    FROM quota.manifest_rows('complete') line
  ) <> (SELECT manifest FROM mapping_manifest_expected)));
SELECT quota.assert_scope_quarantined('missing write key alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('missing write key alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod',
  'permission_denied');
SELECT quota.assert_scope_open_clean('missing write key alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('missing write key beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing write key beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- cross_project_write_key_remap
BEGIN;
UPDATE quota.write_keys
SET project = 'prj_mapping_beta', environment = 'production'
WHERE key_id = 'key_map_alpha_prod';
SELECT quota.assert_scope_fault('cross-project write key remap leaves alpha production without a key',
  'prj_mapping_alpha', 'production', 'scope_write_key_missing');
SELECT quota.assert_equal('cross-project write key remap changes alpha checkpoint digest', 'true'::jsonb,
  to_jsonb((SELECT quota.scope_checkpoint_digest('prj_mapping_alpha', 'production') <> manifest
            FROM mapping_expected
            WHERE project = 'prj_mapping_alpha' AND environment = 'production')));
SELECT quota.assert_equal('cross-project write key remap changes beta checkpoint digest', 'true'::jsonb,
  to_jsonb((SELECT quota.scope_checkpoint_digest('prj_mapping_beta', 'production') <> manifest
            FROM mapping_expected
            WHERE project = 'prj_mapping_beta' AND environment = 'production')));
SELECT quota.assert_equal('cross-project write key remap changes global manifest', 'true'::jsonb,
  to_jsonb((
    SELECT md5(string_agg(line, E'\n' ORDER BY line))
    FROM quota.manifest_rows('complete') line
  ) <> (SELECT manifest FROM mapping_manifest_expected)));
-- Source scope has an observable missing-key fault and quarantines without a
-- supplied expected manifest. Destination scope retains a valid-looking extra
-- key; only a supplied expected checkpoint digest detects that remap here.
SELECT quota.assert_scope_quarantined('cross-project write key remap alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('cross-project write key remap beta production with expected manifest',
  'prj_mapping_beta', 'production',
  (SELECT manifest FROM mapping_expected
   WHERE project = 'prj_mapping_beta' AND environment = 'production'));
SELECT quota.assert_scope_denied('cross-project write key remap alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod',
  'permission_denied');
SELECT quota.assert_scope_denied('cross-project write key remap beta production',
  'prj_mapping_beta', 'production', 'mapping_beta_prod', 'key_map_beta_prod');
SELECT quota.assert_scope_open_clean('cross-project write key remap alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('cross-project write key remap beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- missing_policy
BEGIN;
DELETE FROM quota.policies WHERE project = 'prj_mapping_alpha';
SELECT quota.assert_scope_fault('missing policy reports scope policy gap',
  'prj_mapping_alpha', 'production', 'scope_policy_missing');
SELECT quota.assert_scope_fault('missing policy reports key policy gap',
  'prj_mapping_alpha', 'production', 'write_key_policy_missing');
SELECT quota.assert_project_fault('missing policy reports project policy gap',
  'prj_mapping_alpha', 'missing_project_policy');
SELECT quota.assert_equal('missing policy changes alpha production checkpoint digest', 'true'::jsonb,
  to_jsonb((SELECT quota.scope_checkpoint_digest('prj_mapping_alpha', 'production') <> manifest
            FROM mapping_expected
            WHERE project = 'prj_mapping_alpha' AND environment = 'production')));
SELECT quota.assert_equal('missing policy changes global manifest', 'true'::jsonb,
  to_jsonb((
    SELECT md5(string_agg(line, E'\n' ORDER BY line))
    FROM quota.manifest_rows('complete') line
  ) <> (SELECT manifest FROM mapping_manifest_expected)));
SELECT quota.assert_scope_quarantined('missing policy alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_quarantined('missing policy alpha test shares project policy gap',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_denied('missing policy alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod',
  'permission_denied');
SELECT quota.assert_scope_denied('missing policy alpha test',
  'prj_mapping_alpha', 'test', 'mapping_alpha_test', 'key_map_alpha_test',
  'permission_denied');
SELECT quota.assert_scope_open_clean('missing policy beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing policy beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- missing_attempt
BEGIN;
DELETE FROM quota.attempts a USING quota.cycles c
WHERE a.cycle_id = c.cycle_id
  AND c.project = 'prj_mapping_alpha' AND c.environment = 'production';
SELECT quota.assert_scope_fault('missing attempt reports missing latest attempt',
  'prj_mapping_alpha', 'production', 'cycle_attempt_missing');
SELECT quota.assert_scope_fault('missing attempt reports attempt history mismatch',
  'prj_mapping_alpha', 'production', 'cycle_attempt_history_mismatch');
SELECT quota.assert_equal('missing attempt changes alpha checkpoint digest', 'true'::jsonb,
  to_jsonb((SELECT quota.scope_checkpoint_digest('prj_mapping_alpha', 'production') <> manifest
            FROM mapping_expected
            WHERE project = 'prj_mapping_alpha' AND environment = 'production')));
SELECT quota.assert_equal('missing attempt changes global manifest', 'true'::jsonb,
  to_jsonb((
    SELECT md5(string_agg(line, E'\n' ORDER BY line))
    FROM quota.manifest_rows('complete') line
  ) <> (SELECT manifest FROM mapping_manifest_expected)));
SELECT quota.assert_scope_quarantined('missing attempt alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('missing attempt alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('missing attempt alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('missing attempt beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('missing attempt beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- duplicate_attempt_fence_set
BEGIN;
-- QA regression: dropping attempts_pkey allows {1,1,3} with cycles.fence = 3;
-- count(*) = 3 and every fence is in 1..3, so a count/range-only check missed
-- the missing fence 2 and duplicate fence 1. The structural checks must catch
-- duplicate and non-contiguous history without requiring an expected digest.
ALTER TABLE quota.attempts DROP CONSTRAINT attempts_pkey;
UPDATE quota.cycles SET fence = 3
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
INSERT INTO quota.attempts(cycle_id, fence, attempt_token, outcome, positive_evidence, updated_at)
SELECT cycle_id, 1, repeat('1', 32), 'ack', true, now()
FROM quota.cycles
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
INSERT INTO quota.attempts(cycle_id, fence, attempt_token, outcome, positive_evidence, updated_at)
SELECT cycle_id, 3, repeat('3', 32), 'ack', true, now()
FROM quota.cycles
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SELECT quota.assert_scope_fault('duplicate fence set reports duplicate attempts',
  'prj_mapping_alpha', 'production', 'cycle_attempt_duplicate');
SELECT quota.assert_scope_fault('duplicate fence set reports non-contiguous attempts',
  'prj_mapping_alpha', 'production', 'cycle_attempt_gap');
SELECT quota.assert_scope_fault('duplicate fence set reports attempt history mismatch',
  'prj_mapping_alpha', 'production', 'cycle_attempt_history_mismatch');
SELECT quota.assert_equal('duplicate fence set has latest fence 3 so latest-missing alone would miss it',
  'false'::jsonb,
  to_jsonb('cycle_attempt_missing' = ANY(quota.mapping_faults('prj_mapping_alpha', 'production'))));
SELECT quota.assert_equal('duplicate fence set changes alpha checkpoint digest', 'true'::jsonb,
  to_jsonb((SELECT quota.scope_checkpoint_digest('prj_mapping_alpha', 'production') <> manifest
            FROM mapping_expected
            WHERE project = 'prj_mapping_alpha' AND environment = 'production')));
SELECT quota.assert_equal('duplicate fence set changes global manifest', 'true'::jsonb,
  to_jsonb((
    SELECT md5(string_agg(line, E'\n' ORDER BY line))
    FROM quota.manifest_rows('complete') line
  ) <> (SELECT manifest FROM mapping_manifest_expected)));
SELECT quota.assert_scope_quarantined('duplicate attempt fence set alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('duplicate attempt fence set alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('duplicate attempt fence set alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('duplicate attempt fence set beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('duplicate attempt fence set beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;

\echo --- noncontiguous_attempt_fence_set
BEGIN;
UPDATE quota.cycles SET fence = 3
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
INSERT INTO quota.attempts(cycle_id, fence, attempt_token, outcome, positive_evidence, updated_at)
SELECT cycle_id, 3, repeat('3', 32), 'ack', true, now()
FROM quota.cycles
WHERE project = 'prj_mapping_alpha' AND environment = 'production';
SELECT quota.assert_scope_fault('non-contiguous fence set reports a gap',
  'prj_mapping_alpha', 'production', 'cycle_attempt_gap');
SELECT quota.assert_scope_fault('non-contiguous fence set reports history mismatch',
  'prj_mapping_alpha', 'production', 'cycle_attempt_history_mismatch');
SELECT quota.assert_equal('non-contiguous fence set has no duplicate fences',
  'false'::jsonb,
  to_jsonb('cycle_attempt_duplicate' = ANY(quota.mapping_faults('prj_mapping_alpha', 'production'))));
SELECT quota.assert_equal('non-contiguous fence set has latest fence 3',
  'false'::jsonb,
  to_jsonb('cycle_attempt_missing' = ANY(quota.mapping_faults('prj_mapping_alpha', 'production'))));
SELECT quota.assert_equal('non-contiguous fence set changes alpha checkpoint digest', 'true'::jsonb,
  to_jsonb((SELECT quota.scope_checkpoint_digest('prj_mapping_alpha', 'production') <> manifest
            FROM mapping_expected
            WHERE project = 'prj_mapping_alpha' AND environment = 'production')));
SELECT quota.assert_equal('non-contiguous fence set changes global manifest', 'true'::jsonb,
  to_jsonb((
    SELECT md5(string_agg(line, E'\n' ORDER BY line))
    FROM quota.manifest_rows('complete') line
  ) <> (SELECT manifest FROM mapping_manifest_expected)));
SELECT quota.assert_scope_quarantined('non-contiguous attempt fence set alpha production',
  'prj_mapping_alpha', 'production');
SELECT quota.assert_scope_denied('non-contiguous attempt fence set alpha production',
  'prj_mapping_alpha', 'production', 'mapping_alpha_prod', 'key_map_alpha_prod');
SELECT quota.assert_scope_open_clean('non-contiguous attempt fence set alpha test unaffected',
  'prj_mapping_alpha', 'test');
SELECT quota.assert_scope_open_clean('non-contiguous attempt fence set beta production unaffected',
  'prj_mapping_beta', 'production');
SELECT quota.assert_scope_open_clean('non-contiguous attempt fence set beta test unaffected',
  'prj_mapping_beta', 'test');
ROLLBACK;
