import {
  classifyJetStreamPublishError,
  createQuotaSubmissionIdentity,
  type FencedAdmissionPublisher,
  type QuotaDigestKeyCustody,
} from '@spectro/pipeline';
import type { Envelope } from '@spectro/protocol';

import type { QuotaAdmissionPort, QuotaRejectionDetail } from './quota-admission.js';

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_PUBLISH_TIMEOUT_MS = 15_000;
const DEFAULT_LEASE_SAFETY_MARGIN_MS = 1_000;

export interface FencedQuotaAdmissionRequest {
  readonly writeKeyId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly envelope: Envelope;
}

export type FencedQuotaAdmissionResult =
  | {
      readonly status: 'accepted';
      readonly accepted: number;
      readonly cycleId?: number;
      readonly duplicate: boolean;
      readonly accountingConfirmed: boolean;
      readonly wouldReject?: QuotaRejectionDetail;
    }
  | ({ readonly status: 'rate_limited' } & QuotaRejectionDetail)
  | { readonly status: 'admission_in_progress'; readonly retryAfter: number }
  | { readonly status: 'admission_conflict' }
  | { readonly status: 'permission_denied' }
  | { readonly status: 'duplicate_event_id' }
  | { readonly status: 'invalid_request' }
  | { readonly status: 'key_unavailable' }
  | { readonly status: 'quota_unavailable' }
  | { readonly status: 'admission_unavailable' };

export interface FencedQuotaAdmissionHandler {
  admit(request: FencedQuotaAdmissionRequest): Promise<FencedQuotaAdmissionResult>;
}

export interface QuotaAccountingFailureNotice {
  readonly code:
    | 'ack_confirmation_not_confirmed'
    | 'ack_confirmation_error'
    | 'failure_recording_error';
  readonly cycleId: number;
  readonly fence: number;
}

export interface QuotaWouldRejectNotice extends QuotaRejectionDetail {
  readonly projectId: string;
  readonly environment: string;
}

export interface FencedQuotaAdmissionOptions {
  readonly custody: QuotaDigestKeyCustody;
  readonly quotaAdmission: QuotaAdmissionPort;
  readonly publisher: FencedAdmissionPublisher;
  readonly leaseMs?: number;
  readonly publishTimeoutMs?: number;
  readonly leaseSafetyMarginMs?: number;
  readonly minRemainingLeaseMs?: number;
  readonly monotonicNow?: () => number;
  readonly onAccountingFailure?: (notice: QuotaAccountingFailureNotice) => void;
  readonly onWouldReject?: (notice: QuotaWouldRejectNotice) => void;
}

export class FencedQuotaAdmissionCoordinator implements FencedQuotaAdmissionHandler {
  readonly #custody: QuotaDigestKeyCustody;
  readonly #quotaAdmission: QuotaAdmissionPort;
  readonly #publisher: FencedAdmissionPublisher;
  readonly #leaseMs: number;
  readonly #publishTimeoutMs: number;
  readonly #minRemainingLeaseMs: number;
  readonly #monotonicNow: () => number;
  readonly #onAccountingFailure: ((notice: QuotaAccountingFailureNotice) => void) | undefined;
  readonly #onWouldReject: ((notice: QuotaWouldRejectNotice) => void) | undefined;

  constructor(options: FencedQuotaAdmissionOptions) {
    const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    const publishTimeoutMs = options.publishTimeoutMs ?? DEFAULT_PUBLISH_TIMEOUT_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 50 || leaseMs > 300_000) {
      throw new Error('Quota admission lease duration must be between 50 and 300000 ms.');
    }
    if (
      !Number.isSafeInteger(publishTimeoutMs) ||
      publishTimeoutMs < 1 ||
      publishTimeoutMs >= leaseMs
    ) {
      throw new Error('Publish timeout must be positive and strictly shorter than the lease.');
    }
    const leaseSafetyMarginMs = options.leaseSafetyMarginMs ?? DEFAULT_LEASE_SAFETY_MARGIN_MS;
    if (!Number.isSafeInteger(leaseSafetyMarginMs) || leaseSafetyMarginMs < 1) {
      throw new Error('Lease safety margin must be a positive integer.');
    }
    const minimumAllowedLeaseMs = publishTimeoutMs + leaseSafetyMarginMs;
    if (minimumAllowedLeaseMs >= leaseMs) {
      throw new Error(
        'Publish timeout plus lease safety margin must be strictly shorter than the lease.',
      );
    }
    const minRemainingLeaseMs = options.minRemainingLeaseMs ?? minimumAllowedLeaseMs;
    if (
      !Number.isSafeInteger(minRemainingLeaseMs) ||
      minRemainingLeaseMs < minimumAllowedLeaseMs ||
      minRemainingLeaseMs >= leaseMs
    ) {
      throw new Error(
        'Minimum remaining lease must be at least publish timeout plus safety margin and shorter than the lease.',
      );
    }
    this.#custody = options.custody;
    this.#quotaAdmission = options.quotaAdmission;
    this.#publisher = options.publisher;
    this.#leaseMs = leaseMs;
    this.#publishTimeoutMs = publishTimeoutMs;
    this.#minRemainingLeaseMs = minRemainingLeaseMs;
    this.#monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.#onAccountingFailure = options.onAccountingFailure;
    this.#onWouldReject = options.onWouldReject;
  }

  #notifyAccountingFailure(notice: QuotaAccountingFailureNotice): void {
    try {
      this.#onAccountingFailure?.(notice);
    } catch {
      // Diagnostic hooks must never alter the HTTP admission decision.
    }
  }

  #notifyWouldReject(notice: QuotaWouldRejectNotice): void {
    try {
      this.#onWouldReject?.(notice);
    } catch {
      // Diagnostic hooks must never alter the HTTP admission decision.
    }
  }

  async admit(request: FencedQuotaAdmissionRequest): Promise<FencedQuotaAdmissionResult> {
    let identity: Awaited<ReturnType<typeof createQuotaSubmissionIdentity>>;
    try {
      identity = await createQuotaSubmissionIdentity(this.#custody, {
        projectId: request.projectId,
        environment: request.environment,
        envelope: request.envelope,
      });
    } catch {
      return { status: 'quota_unavailable' };
    }

    const reserveStartedAtMs = this.#monotonicNow();
    let reservation: Awaited<ReturnType<QuotaAdmissionPort['reserve']>>;
    try {
      reservation = await this.#quotaAdmission.reserve({
        writeKeyId: request.writeKeyId,
        ...identity,
        leaseMs: this.#leaseMs,
      });
    } catch {
      return { status: 'quota_unavailable' };
    }

    switch (reservation.status) {
      case 'off':
        try {
          await this.#publisher.publish(request.envelope, {});
          return {
            status: 'accepted',
            accepted: request.envelope.items.length,
            duplicate: false,
            accountingConfirmed: true,
          };
        } catch {
          return { status: 'admission_unavailable' };
        }
      case 'duplicate':
        return {
          status: 'accepted',
          accepted: request.envelope.items.length,
          cycleId: reservation.cycleId,
          duplicate: true,
          accountingConfirmed: true,
        };
      case 'admission_in_progress':
        return {
          status: 'admission_in_progress',
          retryAfter: reservation.retryAfter,
        };
      case 'rate_limited':
        return {
          status: 'rate_limited',
          retryAfter: reservation.retryAfter,
          scope: reservation.scope,
          window: reservation.window,
          resource: reservation.resource,
        };
      case 'admission_conflict':
      case 'permission_denied':
      case 'duplicate_event_id':
      case 'invalid_request':
      case 'key_unavailable':
      case 'quota_unavailable':
        return { status: reservation.status };
      case 'reserved':
        break;
    }

    const wouldReject = reservation.wouldReject;
    if (wouldReject !== undefined) {
      this.#notifyWouldReject({
        projectId: request.projectId,
        environment: request.environment,
        ...wouldReject,
      });
    }

    // Bound remaining lease with local monotonic elapsed time since reserve()
    // started rather than comparing DB and app wall clocks across hosts.
    const grantedLeaseMs =
      reservation.leaseDurationMs === undefined
        ? this.#leaseMs
        : Math.min(this.#leaseMs, reservation.leaseDurationMs);
    const elapsedMs = Math.max(0, this.#monotonicNow() - reserveStartedAtMs);
    const remainingLeaseMs = grantedLeaseMs - elapsedMs;
    if (remainingLeaseMs < this.#minRemainingLeaseMs) {
      const outcome = remainingLeaseMs <= 0 ? 'uncertain' : 'refused';
      try {
        await this.#quotaAdmission.finishAttempt({
          cycleId: reservation.cycleId,
          fence: reservation.fence,
          attemptToken: reservation.attemptToken,
          outcome,
        });
      } catch {
        this.#notifyAccountingFailure({
          code: 'failure_recording_error',
          cycleId: reservation.cycleId,
          fence: reservation.fence,
        });
      }
      return { status: 'admission_unavailable' };
    }

    let receipt: Awaited<ReturnType<FencedAdmissionPublisher['publish']>>;
    try {
      receipt = await this.#publisher.publish(request.envelope, {
        msgId: identity.submissionId,
        submissionId: identity.submissionId,
        admittedAt: reservation.candidateMs,
        timeoutMs: this.#publishTimeoutMs,
      });
    } catch (error) {
      const outcome = classifyJetStreamPublishError(error);
      try {
        await this.#quotaAdmission.finishAttempt({
          cycleId: reservation.cycleId,
          fence: reservation.fence,
          attemptToken: reservation.attemptToken,
          outcome,
        });
      } catch {
        this.#notifyAccountingFailure({
          code: 'failure_recording_error',
          cycleId: reservation.cycleId,
          fence: reservation.fence,
        });
      }
      return { status: 'admission_unavailable' };
    }

    // Known JetStream ACK always yields 202 even if accounting confirmation
    // fails or is stale; reconciliation handles conservative state later.
    let accountingConfirmed = false;
    try {
      const finished = await this.#quotaAdmission.finishAttempt({
        cycleId: reservation.cycleId,
        fence: reservation.fence,
        attemptToken: reservation.attemptToken,
        outcome: 'ack',
        brokerAck: receipt,
      });
      accountingConfirmed = finished.status === 'confirmed';
      if (!accountingConfirmed) {
        this.#notifyAccountingFailure({
          code: 'ack_confirmation_not_confirmed',
          cycleId: reservation.cycleId,
          fence: reservation.fence,
        });
      }
    } catch {
      this.#notifyAccountingFailure({
        code: 'ack_confirmation_error',
        cycleId: reservation.cycleId,
        fence: reservation.fence,
      });
    }

    return {
      status: 'accepted',
      accepted: request.envelope.items.length,
      cycleId: reservation.cycleId,
      duplicate: false,
      accountingConfirmed,
      ...(wouldReject === undefined ? {} : { wouldReject }),
    };
  }
}
