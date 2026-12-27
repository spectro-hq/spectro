import { describe, expect, it, vi } from 'vitest';

import { QuotaAdmissionResponseError } from './quota-admission.js';
import {
  QuotaReconciliationWorker,
  parseOperatorReleaseResult,
  parseQuotaReconciliationMetrics,
  parseReconcileAckResult,
  parseUnresolvedReservationsPage,
  type QuotaReconciliationMetrics,
  type QuotaReconciliationPort,
} from './quota-reconciliation.js';

const SUBMISSION_A = 'a'.repeat(64);
const SUBMISSION_B = 'b'.repeat(64);
const SUBMISSION_C = 'c'.repeat(64);

function rawReservation(overrides: Record<string, unknown> = {}) {
  return {
    cycle_id: 1,
    project_id: 'prj_checkout',
    environment: 'production',
    submission_id: SUBMISSION_A,
    cycle_seq: 1,
    period_ms: 1_767_225_600_000,
    candidate_ms: 1_767_225_601_000,
    reserved_events: 2,
    reserved_bytes: 512,
    mode: 'enforce',
    state: 'uncertain',
    sticky_uncertainty: true,
    fence: 1,
    positive_evidence: false,
    lease_active: false,
    lease_expires_at_ms: null,
    created_at_ms: 1_767_225_601_000,
    age_ms: 5_000,
    has_attempt_positive_evidence: false,
    attempts_truncated: false,
    attempts: [
      {
        fence: 1,
        outcome: 'uncertain',
        positive_evidence: false,
        broker_stream: null,
        broker_sequence: null,
        broker_duplicate: null,
        updated_at_ms: 1_767_225_602_000,
      },
    ],
    ...overrides,
  };
}

describe('quota reconciliation parsing', () => {
  it('parses bounded unresolved pages and separate metrics and rejects exposed attempt tokens', () => {
    const page = parseUnresolvedReservationsPage({
      reservations: [rawReservation({ attempts_truncated: true })],
      has_more: false,
      next_cursor_cycle_id: null,
    });
    expect(page.reservations[0]?.submissionId).toBe(SUBMISSION_A);
    expect(page.reservations[0]?.attemptsTruncated).toBe(true);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursorCycleId).toBeNull();

    const metrics = parseQuotaReconciliationMetrics({
      total_count: 1,
      reserved_count: 0,
      publishing_count: 0,
      uncertain_count: 1,
      expired_lease_count: 1,
      total_reserved_events: 2,
      total_reserved_bytes: 512,
      uncertain_reserved_events: 2,
      uncertain_reserved_bytes: 512,
      oldest_age_ms: 5_000,
    });
    expect(metrics.uncertainCount).toBe(1);

    expect(() =>
      parseUnresolvedReservationsPage({
        reservations: [rawReservation()],
        has_more: true,
        next_cursor_cycle_id: null,
      }),
    ).toThrow(QuotaAdmissionResponseError);

    expect(() =>
      parseUnresolvedReservationsPage({
        reservations: [rawReservation({ attempt_token: 'secret' })],
        has_more: false,
        next_cursor_cycle_id: null,
      }),
    ).toThrow(QuotaAdmissionResponseError);

    expect(() =>
      parseUnresolvedReservationsPage({
        reservations: [rawReservation({ attempts_truncated: 'yes' })],
        has_more: false,
        next_cursor_cycle_id: null,
      }),
    ).toThrow(QuotaAdmissionResponseError);
  });

  it('parses reconcile_ack and operator_release responses strictly', () => {
    expect(
      parseReconcileAckResult({ status: 'confirmed', cycle_id: 1, idempotent: false }),
    ).toEqual({ status: 'confirmed', cycleId: 1, idempotent: false });
    expect(
      parseReconcileAckResult({ status: 'released', cycle_id: 2, callback_ignored: true }),
    ).toEqual({ status: 'released', cycleId: 2, callbackIgnored: true });
    expect(
      parseOperatorReleaseResult({ status: 'released', cycle_id: 3, idempotent: false }),
    ).toEqual({ status: 'released', cycleId: 3, idempotent: false });
    expect(() => parseOperatorReleaseResult({ status: 'confirmed', cycle_id: 3 })).toThrow(
      QuotaAdmissionResponseError,
    );
  });
});

describe('QuotaReconciliationWorker', () => {
  it('prioritizes attempt-positive rows, advances cursor fairly, and reads metrics only when requested', async () => {
    const metricsSeen: QuotaReconciliationMetrics[] = [];
    const unresolved = [
      rawReservation({ cycle_id: 1, submission_id: SUBMISSION_A }),
      rawReservation({ cycle_id: 2, submission_id: SUBMISSION_B }),
      rawReservation({
        cycle_id: 3,
        submission_id: SUBMISSION_C,
        has_attempt_positive_evidence: true,
      }),
      rawReservation({
        cycle_id: 4,
        submission_id: 'd'.repeat(64),
        has_attempt_positive_evidence: false,
      }),
    ];
    const confirmedIds = new Set<number>();
    const reconcileAck = vi.fn<QuotaReconciliationPort['reconcileAck']>(async ({ cycleId }) => {
      confirmedIds.add(cycleId);
      return { status: 'confirmed', cycleId, idempotent: false };
    });
    const readMetrics = vi.fn<NonNullable<QuotaReconciliationPort['readMetrics']>>(async () => {
      const open = unresolved.filter((row) => !confirmedIds.has(Number(row.cycle_id)));
      return parseQuotaReconciliationMetrics({
        total_count: open.length,
        reserved_count: 0,
        publishing_count: 0,
        uncertain_count: open.length,
        expired_lease_count: open.length,
        total_reserved_events: open.length * 2,
        total_reserved_bytes: open.length * 512,
        uncertain_reserved_events: open.length * 2,
        uncertain_reserved_bytes: open.length * 512,
        oldest_age_ms: 10_000,
      });
    });
    const listUnresolved = vi.fn<QuotaReconciliationPort['listUnresolved']>(async (options) => {
      const resolved = typeof options === 'number' ? { limit: options } : (options ?? {});
      const limit = resolved.limit ?? 100;
      const afterCycleId = resolved.afterCycleId ?? null;
      const positiveOnly = resolved.positiveOnly ?? false;
      const open = unresolved.filter((row) => !confirmedIds.has(Number(row.cycle_id)));
      const filtered = open.filter(
        (row) =>
          (afterCycleId === null || Number(row.cycle_id) > afterCycleId) &&
          (!positiveOnly || row.has_attempt_positive_evidence === true),
      );
      const page = filtered.slice(0, limit);
      const hasMore = filtered.length > limit;
      return parseUnresolvedReservationsPage({
        reservations: page,
        has_more: hasMore,
        next_cursor_cycle_id: hasMore ? Number(page.at(-1)?.cycle_id) : null,
      });
    });
    const findBrokerEvidence = vi.fn<
      (submissionId: string) => Promise<{ stream: string; sequence: number } | undefined>
    >(async (submissionId) =>
      submissionId === 'd'.repeat(64) ? { stream: 'SPECTRO_ADMITTED', sequence: 88 } : undefined,
    );

    // Without onMetrics, readMetrics must NOT be called at all.
    const quietWorker = new QuotaReconciliationWorker({
      reconciliation: { listUnresolved, readMetrics, reconcileAck },
      limit: 2,
      attemptLimit: 4,
      findBrokerEvidence,
    });
    await expect(quietWorker.runOnce()).resolves.toMatchObject({
      confirmed: 1,
      skipped: 2,
      errors: 0,
      hasMore: true,
      nextCursorCycleId: 2,
    });
    expect(readMetrics).not.toHaveBeenCalled();
    expect(listUnresolved).toHaveBeenCalledWith({
      limit: 2,
      afterCycleId: null,
      positiveOnly: true,
      attemptLimit: 4,
    });

    // With onMetrics, readMetrics runs once and cursor resumes fairly after 2.
    const observedWorker = new QuotaReconciliationWorker({
      reconciliation: { listUnresolved, readMetrics, reconcileAck },
      limit: 2,
      attemptLimit: 4,
      findBrokerEvidence,
      onMetrics: (metrics) => metricsSeen.push(metrics),
    });
    await expect(observedWorker.runOnce({ afterCycleId: 2 })).resolves.toMatchObject({
      confirmed: 1,
      skipped: 0,
      errors: 0,
      hasMore: false,
      nextCursorCycleId: null,
    });
    expect(readMetrics).toHaveBeenCalledTimes(1);
    expect(metricsSeen).toHaveLength(1);
    expect(reconcileAck).toHaveBeenCalledWith({
      cycleId: 3,
      actorId: 'quota-reconciler',
      reason: 'attempt_positive_evidence',
      evidenceRef: 'cycle:3:attempt-ack',
    });
    expect(reconcileAck).toHaveBeenLastCalledWith({
      cycleId: 4,
      actorId: 'quota-reconciler',
      reason: 'broker_positive_evidence',
      evidenceRef: 'stream:SPECTRO_ADMITTED:seq:88',
      brokerStream: 'SPECTRO_ADMITTED',
      brokerSequence: 88,
    });
  });

  it('advances priority cursor across multiple pages of unresolved positive reservations', async () => {
    const positiveRows = [
      rawReservation({ cycle_id: 10, has_attempt_positive_evidence: true }),
      rawReservation({ cycle_id: 20, has_attempt_positive_evidence: true }),
      rawReservation({ cycle_id: 30, has_attempt_positive_evidence: true }),
    ];
    const listUnresolved = vi.fn<QuotaReconciliationPort['listUnresolved']>(async (options) => {
      const resolved = typeof options === 'number' ? { limit: options } : (options ?? {});
      const limit = resolved.limit ?? 100;
      const afterCycleId = resolved.afterCycleId ?? null;
      const filtered = positiveRows.filter(
        (row) => afterCycleId === null || Number(row.cycle_id) > afterCycleId,
      );
      const page = filtered.slice(0, limit);
      const hasMore = filtered.length > limit;
      return parseUnresolvedReservationsPage({
        reservations: page,
        has_more: hasMore,
        next_cursor_cycle_id: hasMore ? Number(page.at(-1)?.cycle_id) : null,
      });
    });
    const reconcileAck = vi.fn<QuotaReconciliationPort['reconcileAck']>(async ({ cycleId }) => ({
      status: 'released',
      cycleId,
      callbackIgnored: true,
    }));

    const worker = new QuotaReconciliationWorker({
      reconciliation: { listUnresolved, reconcileAck },
      limit: 2,
    });

    await worker.runOnce();
    expect(listUnresolved).toHaveBeenNthCalledWith(1, {
      limit: 2,
      afterCycleId: null,
      positiveOnly: true,
      attemptLimit: 16,
    });

    await worker.runOnce();
    expect(listUnresolved).toHaveBeenNthCalledWith(3, {
      limit: 2,
      afterCycleId: 20,
      positiveOnly: true,
      attemptLimit: 16,
    });

    await worker.runOnce();
    expect(listUnresolved).toHaveBeenNthCalledWith(5, {
      limit: 2,
      afterCycleId: null,
      positiveOnly: true,
      attemptLimit: 16,
    });
  });
});
