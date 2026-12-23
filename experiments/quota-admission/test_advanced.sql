\set ON_ERROR_STOP on

SELECT quota.assert_equal('same-submission race created one cycle', '1'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.cycles WHERE project = 'prj_race'));
SELECT quota.assert_equal('same-submission race charged one event', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_race'));
SELECT quota.complete_fixture('same_race', 'ack', '2026-01-10 00:00:02+00') -> 'status';
SELECT quota.assert_equal('confirmed retry is duplicate success',
  '"duplicate_success"'::jsonb,
  quota.admit_fixture('same_race', 'key_race', '2026-01-10 00:00:03+00') -> 'status');
SELECT quota.assert_equal('same-ID different-content submission conflicts atomically',
  '"admission_conflict"'::jsonb,
  quota.admit_fixture('same_conflict', 'key_race', '2026-01-10 00:00:04+00') -> 'status');
SELECT quota.assert_equal('conflict does not add usage', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_race'));
SELECT quota.assert_equal('processor rejects same-ID different content',
  '"admission_conflict"'::jsonb,
  quota.processor_fixture('same_conflict', 1767225600000) -> 'status');

SELECT quota.assert_equal('eight distinct concurrent submissions admit exactly four',
  '4'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.cycles WHERE project = 'prj_atomic'));
SELECT quota.assert_equal('concurrent monthly event counter cannot overshoot', '4'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_atomic'));
SELECT quota.assert_equal('concurrent byte counter equals four complete envelopes',
  (SELECT to_jsonb((4 * canonical_bytes)) FROM quota.fixtures WHERE name = 'atomic_0'),
  (SELECT to_jsonb(reserved_bytes) FROM quota.project_usage WHERE project = 'prj_atomic'));
SELECT quota.assert_equal('rejected concurrent submissions create no identities', '4'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_index WHERE project = 'prj_atomic'));

DO $$
DECLARE
  a jsonb;
  b jsonb;
  c jsonb;
  stale jsonb;
  refused jsonb;
BEGIN
  a := quota.admit_fixture('fence', 'key_fence', '2026-01-10 00:00:00+00', 1000);
  b := quota.admit_fixture('fence', 'key_fence', '2026-01-10 00:00:02+00', 1000);
  PERFORM quota.assert_equal('lease takeover increments fence', '2'::jsonb, b -> 'fence');
  stale := quota.finish_attempt(
    (a ->> 'cycle')::bigint, (a ->> 'fence')::bigint, a ->> 'token', 'ack',
    '2026-01-10 00:00:03+00'
  );
  PERFORM quota.assert_equal('stale ACK is evidence only', '"stale_recorded"'::jsonb, stale -> 'status');
  refused := quota.finish_attempt(
    (b ->> 'cycle')::bigint, (b ->> 'fence')::bigint, b ->> 'token', 'refused',
    '2026-01-10 00:00:04+00'
  );
  PERFORM quota.assert_equal('refusal after lost ACK remains uncertain', '"uncertain"'::jsonb, refused -> 'status');
  c := quota.admit_fixture('fence', 'key_fence', '2026-02-01 00:00:00+00', 1000);
  PERFORM quota.assert_equal('cross-month uncertain retry acquires fence three', '3'::jsonb, c -> 'fence');
  PERFORM quota.assert_equal('cross-month uncertain retry preserves candidate', a -> 'candidate_ms', c -> 'candidate_ms');
  stale := quota.finish_attempt(
    (b ->> 'cycle')::bigint, (b ->> 'fence')::bigint, b ->> 'token', 'refused',
    '2026-02-01 00:00:01+00'
  );
  PERFORM quota.assert_equal('replayed fence-two refusal is an immutable no-op', '"callback_ignored"'::jsonb, stale -> 'status');
  refused := quota.finish_attempt(
    (c ->> 'cycle')::bigint, (c ->> 'fence')::bigint, c ->> 'token', 'refused',
    '2026-02-01 00:00:02+00'
  );
  PERFORM quota.assert_equal('latest refusal retains sticky uncertainty', '"uncertain"'::jsonb, refused -> 'status');
END;
$$;
SELECT quota.assert_equal('uncertain cycle keeps original January charge', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_fence' AND period_start = '2026-01-01 00:00:00+00'));
SELECT quota.assert_equal('uncertain cross-month retry does not charge February', '0'::jsonb,
  (SELECT to_jsonb(coalesce(sum(reserved_events), 0)) FROM quota.project_usage
   WHERE project = 'prj_fence' AND period_start = '2026-02-01 00:00:00+00'));
SELECT quota.assert_equal('A-lost-ACK/B-refusal/C-refusal records all attempts', '3'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.attempts a JOIN quota.cycles c USING(cycle_id)
   WHERE c.project = 'prj_fence'));
SELECT quota.assert_equal('stale positive evidence survives without confirming shared state',
  '"uncertain"'::jsonb,
  (SELECT to_jsonb(state) FROM quota.cycles WHERE project = 'prj_fence'));

DO $$
DECLARE
  a jsonb;
  b jsonb;
BEGIN
  a := quota.admit_fixture('reconcile', 'key_reconcile', '2026-01-10 00:00:00+00', 1000);
  b := quota.admit_fixture('reconcile', 'key_reconcile', '2026-01-10 00:00:02+00', 1000);
  PERFORM quota.finish_attempt(
    (a ->> 'cycle')::bigint, (a ->> 'fence')::bigint, a ->> 'token', 'ack',
    '2026-01-10 00:00:03+00'
  );
  PERFORM quota.finish_attempt(
    (b ->> 'cycle')::bigint, (b ->> 'fence')::bigint, b ->> 'token', 'refused',
    '2026-01-10 00:00:04+00'
  );
  PERFORM quota.assert_equal('positive durable evidence reconciles once',
    '"confirmed"'::jsonb,
    quota.reconcile_ack((a ->> 'cycle')::bigint, '2026-01-10 00:00:05+00') -> 'status');
  PERFORM quota.assert_equal('second reconciliation is idempotent',
    '"confirmed"'::jsonb,
    quota.reconcile_ack((a ->> 'cycle')::bigint, '2026-01-10 00:00:06+00') -> 'status');
END;
$$;
SELECT quota.assert_equal('reconciliation does not double charge', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_reconcile'));

DO $$
DECLARE
  a jsonb;
  b jsonb;
BEGIN
  a := quota.admit_fixture('release', 'key_release', '2026-01-31 23:00:00+00');
  PERFORM quota.assert_equal('definitive first refusal releases cycle',
    '"released"'::jsonb,
    quota.finish_attempt((a ->> 'cycle')::bigint, 1, a ->> 'token', 'refused',
      '2026-01-31 23:00:01+00') -> 'status');
  PERFORM quota.assert_equal('released event has no accepted time', 'true'::jsonb,
    (SELECT to_jsonb(first_ms IS NULL) FROM quota.event_index WHERE project = 'prj_release'));
  b := quota.admit_fixture('release', 'key_release', '2026-02-01 00:00:00+00');
  PERFORM quota.assert_equal('released retry creates a new cycle', 'true'::jsonb,
    to_jsonb((b ->> 'cycle')::bigint > (a ->> 'cycle')::bigint));
  PERFORM quota.assert_equal('released retry gets fresh candidate', 'true'::jsonb,
    to_jsonb((b ->> 'candidate_ms')::bigint > (a ->> 'candidate_ms')::bigint));
  PERFORM quota.complete_fixture('release', 'ack', '2026-02-01 00:00:01+00');
END;
$$;
SELECT quota.assert_equal('release refunds only original January monthly usage', '0'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_release' AND period_start = '2026-01-01 00:00:00+00'));
SELECT quota.assert_equal('released retry charges current February month', '1'::jsonb,
  (SELECT to_jsonb(reserved_events) FROM quota.project_usage
   WHERE project = 'prj_release' AND period_start = '2026-02-01 00:00:00+00'));
SELECT quota.assert_equal('released retry keeps released and active link evidence', '2'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_links WHERE project = 'prj_release'));

SELECT quota.admit_fixture('history_old', 'key_history', '2026-01-01 00:00:00+00') -> 'status';
SELECT quota.complete_fixture('history_old', 'ack', '2026-01-01 00:00:01+00') -> 'status';
SELECT quota.assert_equal('unexpired old event is initially processed', '1'::jsonb,
  quota.processor_fixture('history_old', 1767225601000) -> 'processed');
SELECT quota.assert_equal('unexpired old event is initially visible', '1'::jsonb,
  to_jsonb(quota.visible_count('prj_history', 'production', 1767225601000)));
UPDATE quota.policies SET current_digest_version = 2 WHERE project = 'prj_history';
SELECT quota.admit_fixture('history_mixed', 'key_history', '2026-01-31 00:00:00+00') -> 'status';
SELECT quota.complete_fixture('history_mixed', 'ack', '2026-01-31 00:00:01+00') -> 'status';
SELECT quota.assert_equal('old event in mixed batch keeps original first admission', '1767225600000'::jsonb,
  (SELECT to_jsonb(first_ms) FROM quota.event_index
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('history_old')));
SELECT quota.assert_equal('genuinely new mixed event receives current first admission', '1769817600000'::jsonb,
  (SELECT to_jsonb(first_ms) FROM quota.event_index
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('history_mixed', 1)));
SELECT quota.assert_equal('rotation verifies old digest with version one', '1'::jsonb,
  (SELECT to_jsonb(digest_key_version) FROM quota.event_index
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('history_old')));
SELECT quota.assert_equal('rotation signs new identity with version two', '2'::jsonb,
  (SELECT to_jsonb(digest_key_version) FROM quota.event_index
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('history_mixed', 1)));
SELECT quota.mark_tombstone('prj_history', 'production', quota.fixture_event_id('history_old'), 1769817600000);
SELECT quota.assert_equal('expired tombstone plus new event processes only new event',
  '{"processed": 1, "skipped": 1}'::jsonb,
  quota.processor_fixture('history_mixed', 1769817601000));
SELECT quota.assert_equal('simulated physical removal retains backing fixture without deletion', '2'::jsonb,
  (SELECT to_jsonb(count(*)) FROM quota.event_store WHERE project = 'prj_history'));
SELECT quota.assert_equal('logical projection exposes only new control event at deadline', '1'::jsonb,
  to_jsonb(quota.visible_count('prj_history', 'production', 1769817601000)));
SELECT quota.assert_equal('rebatch does not renew old admitted time', '1767225600000'::jsonb,
  (SELECT to_jsonb(admitted_at_ms) FROM quota.event_store
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('history_old')));

SELECT quota.admit_fixture('history_reordered', 'key_history', '2026-01-31 00:00:02+00') -> 'status';
SELECT quota.complete_fixture('history_reordered', 'ack', '2026-01-31 00:00:03+00') -> 'status';
SELECT quota.assert_equal('reordered overlapping batch keeps both original times', '2'::jsonb,
  (SELECT to_jsonb(count(DISTINCT first_ms)) FROM quota.event_index
   WHERE project = 'prj_history' AND event_id IN (
     quota.fixture_event_id('history_old'), quota.fixture_event_id('history_mixed', 1)
   ) AND first_ms IN (1767225600000, 1769817600000)));
SELECT quota.assert_equal('reordered expired/new replay again processes only new event',
  '{"processed": 1, "skipped": 1}'::jsonb,
  quota.processor_fixture('history_reordered', 1769817604000));

INSERT INTO quota.event_index(
  project, environment, event_id, digest, digest_key_version, epoch, first_ms, state
)
SELECT project, environment, quota.fixture_event_id('legacy'),
  events -> 0 -> 'digests' ->> '1', 1, 0, 0, 'confirmed'
FROM quota.fixtures WHERE name = 'legacy';
SELECT quota.assert_equal('legacy zero remains zero through processor replay', '1'::jsonb,
  quota.processor_fixture('legacy', 1769817599999) -> 'processed');
SELECT quota.assert_equal('legacy zero is not backfilled with cutover', '0'::jsonb,
  (SELECT to_jsonb(admitted_at_ms) FROM quota.event_store
   WHERE project = 'prj_history' AND event_id = quota.fixture_event_id('legacy')));
SELECT quota.assert_equal('old, new and legacy are visible immediately before common deadline', '3'::jsonb,
  to_jsonb(quota.visible_count('prj_history', 'production', 1769817599999)));
SELECT quota.assert_equal('legacy zero expires at cutover plus candidate interval', '1'::jsonb,
  to_jsonb(quota.visible_count('prj_history', 'production', 1769817600000)));

SELECT quota.admit_fixture('retire', 'key_retire', '2026-01-30 23:59:50+00') -> 'status';
SELECT quota.complete_fixture('retire', 'ack', '2026-01-30 23:59:51+00') -> 'status';
SELECT quota.processor_fixture('retire', 1769817590000) -> 'processed';
SELECT quota.assert_equal('retirement control is live before barrier', '1'::jsonb,
  to_jsonb(quota.visible_count('prj_retire', 'production', 1769817590000)));
SELECT quota.admit_fixture('v2', 'key_v2', '2026-01-30 23:59:50+00') -> 'status';
SELECT quota.complete_fixture('v2', 'ack', '2026-01-30 23:59:51+00') -> 'status';
SELECT quota.processor_fixture('v2', 1769817590000) -> 'processed';
SELECT quota.assert_equal('version-two recovery control is live', '1'::jsonb,
  to_jsonb(quota.visible_count('prj_v2', 'production', 1769817590000)));
