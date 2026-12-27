import type { JetStreamSubmissionEvidence } from '@spectro/pipeline';
import type { Sql, TransactionSql } from 'postgres';

import { QuotaAdmissionResponseError } from './quota-admission.js';

const SUBMISSION_ID_PATTERN = /^[0-9a-f]{64}$/u;
const DEFAULT_RECONCILE_LIMIT = 100;

export type ReservationAttemptState =
  | 'publishing'
  | 'ack'
  | 'refused'
  | 'uncertain'
  | 'stale_ack'
  | 'stale_refused'
  | 'stale_uncertain';

export type UnresolvedReservationState = 'reserved' | 'publishing' | 'uncertain';

export interface UnresolvedReservationAttempt {
  readonly fence: number;
  readonly outcome: ReservationAttemptState;
  readonly positiveEvidence: boolean;
  readonly brokerStream: string | null;
  readonly brokerSequence: number | null;
  readonly brokerDuplicate: boolean | null;
  readonly updatedAtMs: number;
}

export interface UnresolvedReservation {
  readonly cycleId: number;
  readonly projectId: string;
  readonly environment: string;
  readonly submissionId: string;
  readonly cycleSeq: number;
  readonly periodMs: number;
  readonly candidateMs: number | null;
  readonly reservedEvents: number;
  readonly reservedBytes: number;
  readonly mode: 'shadow' | 'enforce';
  readonly state: UnresolvedReservationState;
  readonly stickyUncertainty: boolean;
  readonly fence: number;
  readonly positiveEvidence: boolean;
  readonly leaseActive: boolean;
  readonly leaseExpiresAtMs: number | null;
  readonly createdAtMs: number;
  readonly ageMs: number;
  readonly hasAttemptPositiveEvidence: boolean;
  readonly attempts: readonly UnresolvedReservationAttempt[];
}

export interface QuotaReconciliationMetrics {
  readonly totalCount: number;
  readonly reservedCount: number;
  readonly publishingCount: number;
  readonly uncertainCount: number;
  readonly expiredLeaseCount: number;
  readonly totalReservedEvents: number;
  readonly totalReservedBytes: number;
  readonly uncertainReservedEvents: number;
  readonly uncertainReservedBytes: number;
  readonly oldestAgeMs: number;
}

export interface UnresolvedReservationsSnapshot {
  readonly metrics: QuotaReconciliationMetrics;
  readonly reservations: readonly UnresolvedReservation[];
  readonly hasMore: boolean;
  readonly nextCursorCycleId: number | null;
}

export interface ListUnresolvedOptions {
  readonly limit?: number;
  readonly afterCycleId?: number | null;
  readonly positiveOnly?: boolean;
}

export interface ReconcileAckRequest {
  readonly cycleId: number;
  readonly actorId: string;
  readonly reason: string;
  readonly evidenceRef: string;
  readonly brokerStream?: string;
  readonly brokerSequence?: number;
}

export type ReconcileAckResult =
  | { readonly status: 'confirmed'; readonly cycleId: number; readonly idempotent: boolean }
  | { readonly status: 'released'; readonly cycleId: number; readonly callbackIgnored: boolean };

export interface OperatorReleaseRequest {
  readonly cycleId: number;
  readonly actorId: string;
  readonly reason: string;
  readonly evidenceRef: string;
  readonly verifiedAttemptFences: readonly number[];
}

export interface OperatorReleaseResult {
  readonly status: 'released';
  readonly cycleId: number;
  readonly idempotent: boolean;
}

export interface QuotaReconciliationPort {
  listUnresolved(options?: number | ListUnresolvedOptions): Promise<UnresolvedReservationsSnapshot>;
  reconcileAck(request: ReconcileAckRequest): Promise<ReconcileAckResult>;
}

export interface QuotaOperatorReleasePort {
  operatorRelease(request: OperatorReleaseRequest): Promise<OperatorReleaseResult>;
}

const VALID_ATTEMPT_OUTCOMES = new Set<string>([
  'publishing',
  'ack',
  'refused',
  'uncertain',
  'stale_ack',
  'stale_refused',
  'stale_uncertain',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonNegativeInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function requirePositiveInteger(record: Record<string, unknown>, key: string): number {
  const value = requireNonNegativeInteger(record, key);
  if (value < 1) {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function requireNullableNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
): number | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function requireNullablePositiveInteger(
  record: Record<string, unknown>,
  key: string,
): number | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length < 1) {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function requireNullableString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'string' || value.length < 1) {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function requireBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function requireNullableBoolean(record: Record<string, unknown>, key: string): boolean | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== 'boolean') {
    throw new QuotaAdmissionResponseError(`Quota reconciliation has an invalid ${key} field.`);
  }
  return value;
}

function parseAttempt(raw: unknown): UnresolvedReservationAttempt {
  if (!isRecord(raw)) {
    throw new QuotaAdmissionResponseError('Quota reconciliation attempt is not an object.');
  }
  const outcome = requireString(raw, 'outcome');
  if (!VALID_ATTEMPT_OUTCOMES.has(outcome)) {
    throw new QuotaAdmissionResponseError('Quota reconciliation attempt has an invalid outcome.');
  }
  return {
    fence: requirePositiveInteger(raw, 'fence'),
    outcome: outcome as ReservationAttemptState,
    positiveEvidence: requireBoolean(raw, 'positive_evidence'),
    brokerStream: requireNullableString(raw, 'broker_stream'),
    brokerSequence: requireNullablePositiveInteger(raw, 'broker_sequence'),
    brokerDuplicate: requireNullableBoolean(raw, 'broker_duplicate'),
    updatedAtMs: requireNonNegativeInteger(raw, 'updated_at_ms'),
  };
}

function parseReservation(raw: unknown): UnresolvedReservation {
  if (!isRecord(raw)) {
    throw new QuotaAdmissionResponseError('Quota reconciliation reservation is not an object.');
  }
  if ('attempt_token' in raw) {
    throw new QuotaAdmissionResponseError('Quota reconciliation must never expose attempt tokens.');
  }
  const submissionId = requireString(raw, 'submission_id');
  if (!SUBMISSION_ID_PATTERN.test(submissionId)) {
    throw new QuotaAdmissionResponseError(
      'Quota reconciliation reservation has an invalid submission_id.',
    );
  }
  const mode = raw.mode;
  if (mode !== 'shadow' && mode !== 'enforce') {
    throw new QuotaAdmissionResponseError('Quota reconciliation reservation has an invalid mode.');
  }
  const state = raw.state;
  if (state !== 'reserved' && state !== 'publishing' && state !== 'uncertain') {
    throw new QuotaAdmissionResponseError('Quota reconciliation reservation has an invalid state.');
  }
  const attemptsRaw = raw.attempts;
  if (!Array.isArray(attemptsRaw)) {
    throw new QuotaAdmissionResponseError('Quota reconciliation reservation has invalid attempts.');
  }
  return {
    cycleId: requirePositiveInteger(raw, 'cycle_id'),
    projectId: requireString(raw, 'project_id'),
    environment: requireString(raw, 'environment'),
    submissionId,
    cycleSeq: requirePositiveInteger(raw, 'cycle_seq'),
    periodMs: requireNonNegativeInteger(raw, 'period_ms'),
    candidateMs: requireNullableNonNegativeInteger(raw, 'candidate_ms'),
    reservedEvents: requirePositiveInteger(raw, 'reserved_events'),
    reservedBytes: requirePositiveInteger(raw, 'reserved_bytes'),
    mode,
    state,
    stickyUncertainty: requireBoolean(raw, 'sticky_uncertainty'),
    fence: requireNonNegativeInteger(raw, 'fence'),
    positiveEvidence: requireBoolean(raw, 'positive_evidence'),
    leaseActive: requireBoolean(raw, 'lease_active'),
    leaseExpiresAtMs: requireNullableNonNegativeInteger(raw, 'lease_expires_at_ms'),
    createdAtMs: requireNonNegativeInteger(raw, 'created_at_ms'),
    ageMs: requireNonNegativeInteger(raw, 'age_ms'),
    hasAttemptPositiveEvidence: requireBoolean(raw, 'has_attempt_positive_evidence'),
    attempts: attemptsRaw.map(parseAttempt),
  };
}

export function parseUnresolvedReservationsSnapshot(raw: unknown): UnresolvedReservationsSnapshot {
  if (!isRecord(raw) || !isRecord(raw.summary) || !Array.isArray(raw.reservations)) {
    throw new QuotaAdmissionResponseError('Quota reconciliation snapshot has an invalid shape.');
  }
  const summary = raw.summary;
  const hasMore = requireBoolean(raw, 'has_more');
  const nextCursorCycleId = requireNullablePositiveInteger(raw, 'next_cursor_cycle_id');
  if (hasMore !== (nextCursorCycleId !== null)) {
    throw new QuotaAdmissionResponseError(
      'Quota reconciliation pagination cursor is inconsistent with has_more.',
    );
  }
  return {
    metrics: {
      totalCount: requireNonNegativeInteger(summary, 'total_count'),
      reservedCount: requireNonNegativeInteger(summary, 'reserved_count'),
      publishingCount: requireNonNegativeInteger(summary, 'publishing_count'),
      uncertainCount: requireNonNegativeInteger(summary, 'uncertain_count'),
      expiredLeaseCount: requireNonNegativeInteger(summary, 'expired_lease_count'),
      totalReservedEvents: requireNonNegativeInteger(summary, 'total_reserved_events'),
      totalReservedBytes: requireNonNegativeInteger(summary, 'total_reserved_bytes'),
      uncertainReservedEvents: requireNonNegativeInteger(summary, 'uncertain_reserved_events'),
      uncertainReservedBytes: requireNonNegativeInteger(summary, 'uncertain_reserved_bytes'),
      oldestAgeMs: requireNonNegativeInteger(summary, 'oldest_age_ms'),
    },
    reservations: raw.reservations.map(parseReservation),
    hasMore,
    nextCursorCycleId,
  };
}

export function parseReconcileAckResult(raw: unknown): ReconcileAckResult {
  if (!isRecord(raw)) {
    throw new QuotaAdmissionResponseError('Quota reconcile_ack returned a non-object result.');
  }
  if (raw.status === 'confirmed') {
    return {
      status: 'confirmed',
      cycleId: requirePositiveInteger(raw, 'cycle_id'),
      idempotent: requireBoolean(raw, 'idempotent'),
    };
  }
  if (raw.status === 'released') {
    return {
      status: 'released',
      cycleId: requirePositiveInteger(raw, 'cycle_id'),
      callbackIgnored: requireBoolean(raw, 'callback_ignored'),
    };
  }
  throw new QuotaAdmissionResponseError('Quota reconcile_ack returned an unknown status.');
}

export function parseOperatorReleaseResult(raw: unknown): OperatorReleaseResult {
  if (!isRecord(raw) || raw.status !== 'released') {
    throw new QuotaAdmissionResponseError('Quota operator_release returned an invalid result.');
  }
  return {
    status: 'released',
    cycleId: requirePositiveInteger(raw, 'cycle_id'),
    idempotent: requireBoolean(raw, 'idempotent'),
  };
}

/**
 * Least-privilege repository for the `spectro_quota_reconciler` role. It calls
 * only `quota.list_unresolved_reservations` and `quota.reconcile_ack` and has
 * no access to `quota.operator_release` or direct table writes.
 */
export class PostgresQuotaReconciliationRepository implements QuotaReconciliationPort {
  readonly #sql: Sql | TransactionSql;

  constructor(sql: Sql | TransactionSql) {
    this.#sql = sql;
  }

  async listUnresolved(
    options: number | ListUnresolvedOptions = DEFAULT_RECONCILE_LIMIT,
  ): Promise<UnresolvedReservationsSnapshot> {
    const resolved = typeof options === 'number' ? { limit: options } : options;
    const limit = resolved.limit ?? DEFAULT_RECONCILE_LIMIT;
    const afterCycleId = resolved.afterCycleId ?? null;
    const positiveOnly = resolved.positiveOnly ?? false;
    const sql = this.#sql;
    const [row] = await sql<{ readonly result: unknown }[]>`
      SELECT quota.list_unresolved_reservations(
        ${limit}::integer,
        ${afterCycleId}::bigint,
        ${positiveOnly}::boolean
      ) AS result
    `;
    return parseUnresolvedReservationsSnapshot(row?.result);
  }

  async reconcileAck(request: ReconcileAckRequest): Promise<ReconcileAckResult> {
    const sql = this.#sql;
    const [row] = await sql<{ readonly result: unknown }[]>`
      SELECT quota.reconcile_ack(
        ${request.cycleId}::bigint,
        ${request.actorId}::text,
        ${request.reason}::text,
        ${request.evidenceRef}::text,
        ${request.brokerStream ?? null}::text,
        ${request.brokerSequence ?? null}::bigint
      ) AS result
    `;
    return parseReconcileAckResult(row?.result);
  }
}

/**
 * Operator-only release repository for the `spectro_quota_owner` role. Never
 * wire this into automated runtime reconciliation workers.
 */
export class PostgresQuotaOperatorReleaseRepository implements QuotaOperatorReleasePort {
  readonly #sql: Sql | TransactionSql;

  constructor(sql: Sql | TransactionSql) {
    this.#sql = sql;
  }

  async operatorRelease(request: OperatorReleaseRequest): Promise<OperatorReleaseResult> {
    const [row] = await this.#sql<{ readonly result: unknown }[]>`
      SELECT quota.operator_release(
        ${request.cycleId}::bigint,
        ${request.actorId}::text,
        ${request.reason}::text,
        ${request.evidenceRef}::text,
        ${this.#sql.json(request.verifiedAttemptFences)}::jsonb
      ) AS result
    `;
    return parseOperatorReleaseResult(row?.result);
  }
}

export interface QuotaReconciliationWorkerOptions {
  readonly reconciliation: QuotaReconciliationPort;
  readonly actorId?: string;
  readonly limit?: number;
  readonly findBrokerEvidence?: (
    submissionId: string,
  ) => Promise<JetStreamSubmissionEvidence | undefined>;
  readonly onMetrics?: (metrics: QuotaReconciliationMetrics) => void;
}

export interface QuotaReconciliationRunResult {
  readonly metrics: QuotaReconciliationMetrics;
  readonly confirmed: number;
  readonly skipped: number;
  readonly errors: number;
  readonly hasMore: boolean;
  readonly nextCursorCycleId: number | null;
}

export interface QuotaReconciliationRunOptions {
  readonly afterCycleId?: number | null;
}

/**
 * Bounded reconciliation worker that emits age/usage metrics, prioritizes
 * reservations that already have positive ACK evidence, and advances a keyset
 * cursor fairly so permanently unresolved rows cannot starve later cycles.
 * Absence from JetStream or ClickHouse never triggers release.
 */
export class QuotaReconciliationWorker {
  readonly #reconciliation: QuotaReconciliationPort;
  readonly #actorId: string;
  readonly #limit: number;
  readonly #findBrokerEvidence:
    | ((submissionId: string) => Promise<JetStreamSubmissionEvidence | undefined>)
    | undefined;
  readonly #onMetrics: ((metrics: QuotaReconciliationMetrics) => void) | undefined;
  #cursorCycleId: number | null = null;

  constructor(options: QuotaReconciliationWorkerOptions) {
    this.#reconciliation = options.reconciliation;
    this.#actorId = options.actorId ?? 'quota-reconciler';
    this.#limit = options.limit ?? DEFAULT_RECONCILE_LIMIT;
    this.#findBrokerEvidence = options.findBrokerEvidence;
    this.#onMetrics = options.onMetrics;
  }

  async #reconcileReservation(
    reservation: UnresolvedReservation,
  ): Promise<'confirmed' | 'skipped'> {
    if (reservation.hasAttemptPositiveEvidence) {
      const result = await this.#reconciliation.reconcileAck({
        cycleId: reservation.cycleId,
        actorId: this.#actorId,
        reason: 'attempt_positive_evidence',
        evidenceRef: `cycle:${String(reservation.cycleId)}:attempt-ack`,
      });
      return result.status === 'confirmed' ? 'confirmed' : 'skipped';
    }

    if (!reservation.leaseActive && this.#findBrokerEvidence !== undefined) {
      const evidence = await this.#findBrokerEvidence(reservation.submissionId);
      if (evidence !== undefined) {
        const result = await this.#reconciliation.reconcileAck({
          cycleId: reservation.cycleId,
          actorId: this.#actorId,
          reason: 'broker_positive_evidence',
          evidenceRef: `stream:${evidence.stream}:seq:${String(evidence.sequence)}`,
          brokerStream: evidence.stream,
          brokerSequence: evidence.sequence,
        });
        return result.status === 'confirmed' ? 'confirmed' : 'skipped';
      }
    }

    // Work-queue or ClickHouse absence is never non-admission evidence.
    return 'skipped';
  }

  async runOnce(
    options: QuotaReconciliationRunOptions = {},
  ): Promise<QuotaReconciliationRunResult> {
    const prioritySnapshot = await this.#reconciliation.listUnresolved({
      limit: this.#limit,
      positiveOnly: true,
    });
    try {
      this.#onMetrics?.(prioritySnapshot.metrics);
    } catch {
      // Metrics hooks must never disrupt reconciliation.
    }

    let confirmed = 0;
    let skipped = 0;
    let errors = 0;
    const priorityConfirmed = new Set<number>();

    for (const reservation of prioritySnapshot.reservations) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- bounded sequential reconciliation keeps DB load predictable.
        const outcome = await this.#reconcileReservation(reservation);
        if (outcome === 'confirmed') {
          confirmed += 1;
          priorityConfirmed.add(reservation.cycleId);
        } else {
          skipped += 1;
        }
      } catch {
        errors += 1;
      }
    }

    const startCursor =
      options.afterCycleId === undefined ? this.#cursorCycleId : options.afterCycleId;
    const page = await this.#reconciliation.listUnresolved({
      limit: this.#limit,
      afterCycleId: startCursor,
      positiveOnly: false,
    });

    for (const reservation of page.reservations) {
      if (priorityConfirmed.has(reservation.cycleId)) {
        continue;
      }
      try {
        // oxlint-disable-next-line no-await-in-loop -- bounded sequential reconciliation keeps DB load predictable.
        const outcome = await this.#reconcileReservation(reservation);
        if (outcome === 'confirmed') {
          confirmed += 1;
        } else {
          skipped += 1;
        }
      } catch {
        errors += 1;
      }
    }

    this.#cursorCycleId = page.hasMore ? page.nextCursorCycleId : null;

    return {
      metrics: prioritySnapshot.metrics,
      confirmed,
      skipped,
      errors,
      hasMore: page.hasMore,
      nextCursorCycleId: this.#cursorCycleId,
    };
  }
}
