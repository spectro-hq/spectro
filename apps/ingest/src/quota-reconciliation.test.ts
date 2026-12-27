import { describe, expect, it, vi } from 'vitest';

import { QuotaAdmissionResponseError } from './quota-admission.js';
import {
  QuotaReconciliationWorker,
  parseOperatorReleaseResult,
  parseReconcileAckResult,
  parseUnresolvedReservationsSnapshot,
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
  it('parses unresolved snapshots and rejects exposed attempt tokens', () => {
    const snapshot = parseUnresolvedReservationsSnapshot({
      summary: {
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
      },
      reservations: [rawReservation()],
    });
    expect(snapshot.metrics.uncertainCount).toBe(1);
    expect(snapshot.reservations[0]?.submissionId).toBe(SUBMISSION_A);

    expect(() =>
      parseUnresolvedReservationsSnapshot({
        summary: {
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
        },
        reservations: [rawReservation({ attempt_token: 'secret' })],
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
  it('confirms from attempt or broker positive evidence and never releases on absence', async () => {
    const metricsSeen: QuotaReconciliationMetrics[] = [];
    const reconcileAck = vi.fn<QuotaReconciliationPort['reconcileAck']>(async ({ cycleId }) => ({
      status: 'confirmed',
      cycleId,
      idempotent: false,
    }));
    const listUnresolved = vi.fn<QuotaReconciliationPort['listUnresolved']>(async () =>
      parseUnresolvedReservationsSnapshot({
        summary: {
          total_count: 3,
          reserved_count: 0,
          publishing_count: 0,
          uncertain_count: 3,
          expired_lease_count: 3,
          total_reserved_events: 6,
          total_reserved_bytes: 1_536,
          uncertain_reserved_events: 6,
          uncertain_reserved_bytes: 1_536,
          oldest_age_ms: 10_000,
        },
        reservations: [
          rawReservation({
            cycle_id: 1,
            submission_id: SUBMISSION_A,
            has_attempt_positive_evidence: true,
          }),
          rawReservation({
            cycle_id: 2,
            submission_id: SUBMISSION_B,
            has_attempt_positive_evidence: false,
          }),
          rawReservation({
            cycle_id: 3,
            submission_id: SUBMISSION_C,
            has_attempt_positive_evidence: false,
          }),
        ],
      }),
    );
    const findBrokerEvidence = vi.fn<
      (submissionId: string) => Promise<{ stream: string; sequence: number } | undefined>
    >(async (submissionId) =>
      submissionId === SUBMISSION_B ? { stream: 'SPECTRO_ADMITTED', sequence: 88 } : undefined,
    );

    const worker = new QuotaReconciliationWorker({
      reconciliation: { listUnresolved, reconcileAck },
      findBrokerEvidence,
      onMetrics: (metrics) => metricsSeen.push(metrics),
    });

    await expect(worker.runOnce()).resolves.toMatchObject({
      confirmed: 2,
      skipped: 1,
      errors: 0,
    });
    expect(metricsSeen).toHaveLength(1);
    expect(reconcileAck).toHaveBeenCalledTimes(2);
    expect(reconcileAck).toHaveBeenNthCalledWith(1, {
      cycleId: 1,
      actorId: 'quota-reconciler',
      reason: 'attempt_positive_evidence',
      evidenceRef: 'cycle:1:attempt-ack',
    });
    expect(reconcileAck).toHaveBeenNthCalledWith(2, {
      cycleId: 2,
      actorId: 'quota-reconciler',
      reason: 'broker_positive_evidence',
      evidenceRef: 'stream:SPECTRO_ADMITTED:seq:88',
      brokerStream: 'SPECTRO_ADMITTED',
      brokerSequence: 88,
    });
  });
});
