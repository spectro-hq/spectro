\set ON_ERROR_STOP on

CREATE OR REPLACE FUNCTION quota.callback_snapshot(p_project text)
RETURNS jsonb
LANGUAGE sql
AS $$
  SELECT jsonb_build_object(
    'usage', coalesce((
      SELECT jsonb_agg(to_jsonb(u) ORDER BY period_start) FROM (
        SELECT * FROM quota.project_usage WHERE project = p_project
      ) u
    ), '[]'::jsonb),
    'cycles', coalesce((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY cycle_id) FROM (
        SELECT * FROM quota.cycles WHERE project = p_project
      ) c
    ), '[]'::jsonb),
    'attempts', coalesce((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY cycle_id, fence) FROM (
        SELECT a.* FROM quota.attempts a JOIN quota.cycles c USING (cycle_id)
        WHERE c.project = p_project
      ) a
    ), '[]'::jsonb),
    'identities', coalesce((
      SELECT jsonb_agg(to_jsonb(i) ORDER BY environment, event_id) FROM (
        SELECT * FROM quota.event_index WHERE project = p_project
      ) i
    ), '[]'::jsonb),
    'links', coalesce((
      SELECT jsonb_agg(to_jsonb(l) ORDER BY environment, event_id, epoch, cycle_id) FROM (
        SELECT * FROM quota.event_links WHERE project = p_project
      ) l
    ), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION quota.assert_callback_error(
  p_label text,
  p_cycle_id bigint,
  p_fence bigint,
  p_token text,
  p_outcome text,
  p_now timestamptz
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  failed boolean := false;
BEGIN
  BEGIN
    PERFORM quota.finish_attempt(p_cycle_id, p_fence, p_token, p_outcome, p_now);
  EXCEPTION WHEN OTHERS THEN
    failed := true;
  END;
  IF NOT failed THEN
    RAISE EXCEPTION 'assertion % failed: invalid callback was accepted', p_label;
  END IF;
  RETURN 'ok - ' || p_label;
END;
$$;

DO $$
DECLARE
  cycle_id bigint;
  fence bigint;
  token text;
  before jsonb;
  result jsonb;
BEGIN
  SELECT c.cycle_id, a.fence, a.attempt_token INTO cycle_id, fence, token
  FROM quota.cycles c JOIN quota.attempts a USING (cycle_id)
  WHERE c.project = 'prj_race';
  before := quota.callback_snapshot('prj_race');

  result := quota.finish_attempt(cycle_id, fence, token, 'ack', '2026-01-10 00:00:05+00');
  PERFORM quota.assert_equal('confirmed ACK replay remains confirmed', '"confirmed"'::jsonb, result -> 'status');
  result := quota.finish_attempt(cycle_id, fence, token, 'refused', '2026-01-10 00:00:06+00');
  PERFORM quota.assert_equal('confirmed refusal replay cannot release', '"confirmed"'::jsonb, result -> 'status');
  PERFORM quota.assert_equal('confirmed contradiction is ignored', 'true'::jsonb, result -> 'callback_ignored');
  result := quota.finish_attempt(cycle_id, fence, token, 'uncertain', '2026-01-10 00:00:07+00');
  PERFORM quota.assert_equal('confirmed uncertainty replay cannot reopen', '"confirmed"'::jsonb, result -> 'status');

  PERFORM quota.assert_callback_error('confirmed cycle rejects an invalid token',
    cycle_id, fence, repeat('0', 32), 'refused', '2026-01-10 00:00:08+00');
  PERFORM quota.assert_callback_error('NULL attempt token is rejected',
    cycle_id, fence, NULL, 'refused', '2026-01-10 00:00:09+00');
  PERFORM quota.assert_callback_error('NULL outcome is rejected',
    cycle_id, fence, token, NULL, '2026-01-10 00:00:10+00');
  PERFORM quota.assert_callback_error('NULL cycle is rejected',
    NULL, fence, token, 'ack', '2026-01-10 00:00:11+00');
  PERFORM quota.assert_callback_error('NULL fence is rejected',
    cycle_id, NULL, token, 'ack', '2026-01-10 00:00:12+00');
  PERFORM quota.assert_callback_error('NULL callback clock is rejected',
    cycle_id, fence, token, 'ack', NULL);
  PERFORM quota.assert_equal('confirmed replay and invalid callbacks have zero shared side effects',
    before, quota.callback_snapshot('prj_race'));
END;
$$;

DO $$
DECLARE
  cycle_id bigint;
  fence bigint;
  token text;
  before jsonb;
  result jsonb;
BEGIN
  SELECT c.cycle_id, a.fence, a.attempt_token INTO cycle_id, fence, token
  FROM quota.cycles c JOIN quota.attempts a USING (cycle_id)
  WHERE c.project = 'prj_release' AND c.cycle_seq = 1;
  before := quota.callback_snapshot('prj_release');

  result := quota.finish_attempt(cycle_id, fence, token, 'refused', '2026-02-01 00:00:02+00');
  PERFORM quota.assert_equal('released refusal replay remains released', '"released"'::jsonb, result -> 'status');
  result := quota.finish_attempt(cycle_id, fence, token, 'ack', '2026-02-01 00:00:03+00');
  PERFORM quota.assert_equal('released late ACK cannot confirm without charge', '"released"'::jsonb, result -> 'status');
  result := quota.reconcile_ack(cycle_id, '2026-02-01 00:00:04+00');
  PERFORM quota.assert_equal('released reconciliation remains released', '"released"'::jsonb, result -> 'status');
  PERFORM quota.assert_callback_error('released cycle rejects invalid tokens',
    cycle_id, fence, repeat('0', 32), 'ack', '2026-02-01 00:00:05+00');
  PERFORM quota.assert_equal('released replay and reconciliation preserve every shared row',
    before, quota.callback_snapshot('prj_release'));
END;
$$;

BEGIN;
DO $$
DECLARE
  released_cycle_id bigint;
  before jsonb;
BEGIN
  SELECT c.cycle_id INTO released_cycle_id FROM quota.cycles c
  WHERE c.project = 'prj_release' AND c.cycle_seq = 1;
  UPDATE quota.attempts SET positive_evidence = true
  WHERE quota.attempts.cycle_id = released_cycle_id;
  before := quota.callback_snapshot('prj_release');
  PERFORM quota.assert_equal('even injected positive evidence cannot reopen a released cycle',
    '"released"'::jsonb, quota.reconcile_ack(released_cycle_id, '2026-02-01 00:00:06+00') -> 'status');
  PERFORM quota.assert_equal('released positive-evidence control preserves accounting and identity',
    before, quota.callback_snapshot('prj_release'));
END;
$$;
ROLLBACK;

DO $$
DECLARE
  cycle_id bigint;
  fence bigint;
  token text;
  before jsonb;
BEGIN
  SELECT c.cycle_id, a.fence, a.attempt_token INTO cycle_id, fence, token
  FROM quota.cycles c JOIN quota.attempts a USING (cycle_id)
  WHERE c.project = 'prj_fence' AND a.fence = 1;
  before := quota.callback_snapshot('prj_fence');

  PERFORM quota.assert_equal('replayed stale ACK does not rewrite final attempt evidence',
    '"callback_ignored"'::jsonb,
    quota.finish_attempt(cycle_id, fence, token, 'ack', '2026-02-01 00:00:03+00') -> 'status');
  PERFORM quota.assert_equal('contradictory stale refusal is a no-op',
    '"callback_ignored"'::jsonb,
    quota.finish_attempt(cycle_id, fence, token, 'refused', '2026-02-01 00:00:04+00') -> 'status');
  PERFORM quota.assert_callback_error('uncertain cycle rejects invalid token',
    cycle_id, fence, repeat('0', 32), 'refused', '2026-02-01 00:00:05+00');
  PERFORM quota.assert_equal('uncertain contradictory callbacks preserve all accounting and links',
    before, quota.callback_snapshot('prj_fence'));
END;
$$;

-- Exercise an expired current owner without persisting the intentional transition.
BEGIN;
DO $$
DECLARE
  expired_cycle_id bigint;
  expired_fence bigint;
  expired_token text;
  usage_before bigint;
  first_before bigint;
BEGIN
  SELECT c.cycle_id, c.fence, c.attempt_token, i.first_ms
  INTO expired_cycle_id, expired_fence, expired_token, first_before
  FROM quota.cycles c
  JOIN quota.event_links l ON l.cycle_id = c.cycle_id AND l.state = 'active'
  JOIN quota.event_index i ON i.project = l.project AND i.environment = l.environment AND i.event_id = l.event_id
  WHERE c.project = 'prj_atomic' AND c.state = 'publishing'
  ORDER BY c.cycle_id LIMIT 1;
  SELECT reserved_events INTO usage_before FROM quota.project_usage WHERE project = 'prj_atomic';
  PERFORM quota.assert_equal('expired current ACK becomes conservative uncertainty',
    '"uncertain"'::jsonb,
    quota.finish_attempt(expired_cycle_id, expired_fence, expired_token, 'ack', '2026-02-01 00:00:00+00') -> 'status');
  PERFORM quota.assert_equal('expired current ACK does not confirm cycle', '"uncertain"'::jsonb,
    (SELECT to_jsonb(state) FROM quota.cycles c WHERE c.cycle_id = expired_cycle_id));
  PERFORM quota.assert_equal('expired current ACK neither releases nor double charges',
    to_jsonb(usage_before),
    (SELECT to_jsonb(reserved_events) FROM quota.project_usage WHERE project = 'prj_atomic'));
  PERFORM quota.assert_equal('expired current ACK preserves first admission', to_jsonb(first_before),
    (SELECT to_jsonb(i.first_ms) FROM quota.event_index i
     JOIN quota.event_links l ON l.project = i.project AND l.environment = i.environment AND l.event_id = i.event_id
     WHERE l.cycle_id = expired_cycle_id));
END;
$$;
ROLLBACK;
