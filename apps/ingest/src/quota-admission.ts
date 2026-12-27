import type { QuotaSubmissionIdentity } from '@spectro/pipeline';
import type { Sql } from 'postgres';

export interface QuotaReservationRequest extends QuotaSubmissionIdentity {
  /** Stable `project_write_keys.id`; never a raw key or verifier. */
  readonly writeKeyId: string;
}

export type QuotaScope = 'key' | 'project';
export type QuotaWindow = 'burst' | 'monthly';
export type QuotaResource = 'events' | 'bytes';
export type QuotaAdmissionMode = 'shadow' | 'enforce';

export interface QuotaRejectionDetail {
  readonly retryAfter: number;
  readonly scope: QuotaScope;
  readonly window: QuotaWindow;
  readonly resource: QuotaResource;
}

export type QuotaReservationResult =
  | { readonly status: 'off' }
  | {
      readonly status: 'reserved';
      readonly cycleId: number;
      readonly candidateMs: number;
      readonly periodMs: number;
      readonly mode: QuotaAdmissionMode;
      readonly wouldReject?: QuotaRejectionDetail;
    }
  | {
      readonly status: 'duplicate';
      readonly cycleId: number;
      readonly candidateMs: number;
      readonly periodMs: number;
      readonly mode: QuotaAdmissionMode;
    }
  | ({ readonly status: 'rate_limited' } & QuotaRejectionDetail)
  | { readonly status: 'permission_denied' }
  | { readonly status: 'admission_conflict' }
  | { readonly status: 'key_unavailable' }
  | { readonly status: 'duplicate_event_id' }
  | { readonly status: 'invalid_request' }
  | { readonly status: 'quota_unavailable' };

export interface QuotaAdmissionPort {
  reserve(request: QuotaReservationRequest): Promise<QuotaReservationResult>;
}

export class QuotaAdmissionResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaAdmissionResponseError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonNegativeInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new QuotaAdmissionResponseError(`Quota admission result has an invalid ${key} field.`);
  }
  return value;
}

function requireMode(record: Record<string, unknown>): QuotaAdmissionMode {
  const mode = record.mode;
  if (mode !== 'shadow' && mode !== 'enforce') {
    throw new QuotaAdmissionResponseError('Quota admission result has an invalid mode field.');
  }
  return mode;
}

function parseRejectionDetail(record: Record<string, unknown>): QuotaRejectionDetail {
  const retryAfter = requireNonNegativeInteger(record, 'retry_after');
  if (retryAfter < 1) {
    throw new QuotaAdmissionResponseError('Quota admission retry_after must be at least one.');
  }
  const scope = record.scope;
  const window = record.window;
  const resource = record.resource;
  if (scope !== 'key' && scope !== 'project') {
    throw new QuotaAdmissionResponseError('Quota admission result has an invalid scope field.');
  }
  if (window !== 'burst' && window !== 'monthly') {
    throw new QuotaAdmissionResponseError('Quota admission result has an invalid window field.');
  }
  if (resource !== 'events' && resource !== 'bytes') {
    throw new QuotaAdmissionResponseError('Quota admission result has an invalid resource field.');
  }
  return { retryAfter, scope, window, resource };
}

export function parseQuotaReservationResult(raw: unknown): QuotaReservationResult {
  if (!isRecord(raw)) {
    throw new QuotaAdmissionResponseError('Quota admission returned a non-object result.');
  }
  const status = raw.status;
  switch (status) {
    case 'off':
      return { status: 'off' };
    case 'permission_denied':
      return { status: 'permission_denied' };
    case 'admission_conflict':
      return { status: 'admission_conflict' };
    case 'key_unavailable':
      return { status: 'key_unavailable' };
    case 'duplicate_event_id':
      return { status: 'duplicate_event_id' };
    case 'invalid_request':
      return { status: 'invalid_request' };
    case 'quota_unavailable':
      return { status: 'quota_unavailable' };
    case 'rate_limited':
      return { status: 'rate_limited', ...parseRejectionDetail(raw) };
    case 'reserved': {
      const base = {
        status: 'reserved' as const,
        cycleId: requireNonNegativeInteger(raw, 'cycle_id'),
        candidateMs: requireNonNegativeInteger(raw, 'candidate_ms'),
        periodMs: requireNonNegativeInteger(raw, 'period_ms'),
        mode: requireMode(raw),
      };
      const wouldReject = raw.would_reject;
      if (wouldReject === undefined || wouldReject === null) return base;
      if (!isRecord(wouldReject)) {
        throw new QuotaAdmissionResponseError(
          'Quota admission result has an invalid would_reject field.',
        );
      }
      return { ...base, wouldReject: parseRejectionDetail(wouldReject) };
    }
    case 'duplicate':
      return {
        status: 'duplicate',
        cycleId: requireNonNegativeInteger(raw, 'cycle_id'),
        candidateMs: requireNonNegativeInteger(raw, 'candidate_ms'),
        periodMs: requireNonNegativeInteger(raw, 'period_ms'),
        mode: requireMode(raw),
      };
    default:
      throw new QuotaAdmissionResponseError('Quota admission returned an unknown status.');
  }
}

/**
 * PostgreSQL-backed quota reservation repository for the narrow `quota.admit`
 * function. Construct it with the dedicated least-privilege
 * `spectro_quota_reserver` role. PR 2 intentionally does not wire this
 * repository into ingestion; all switches remain `off` by default.
 */
export class PostgresQuotaAdmissionRepository implements QuotaAdmissionPort {
  readonly #sql: Sql;

  constructor(sql: Sql) {
    this.#sql = sql;
  }

  async reserve(request: QuotaReservationRequest): Promise<QuotaReservationResult> {
    const [row] = await this.#sql<{ readonly result: unknown }[]>`
      SELECT quota.admit(
        ${request.writeKeyId}::text,
        ${request.projectId}::text,
        ${request.environment}::text,
        ${request.submissionId}::text,
        ${request.canonicalBytes}::bigint,
        ${this.#sql.json(request.eventIds)}::jsonb,
        ${this.#sql.json(request.batchDigests)}::jsonb,
        ${this.#sql.json(request.eventDigests)}::jsonb
      ) AS result
    `;
    return parseQuotaReservationResult(row?.result);
  }
}
