import type { AdmissionPublishReceipt, QuotaSubmissionIdentity } from '@spectro/pipeline';
import type { Sql, TransactionSql } from 'postgres';

const ATTEMPT_TOKEN_PATTERN = /^[0-9a-f]{32}$/u;
const DEFAULT_LEASE_MS = 60_000;

export interface QuotaReservationRequest extends QuotaSubmissionIdentity {
  /** Stable `project_write_keys.id`; never a raw key or verifier. */
  readonly writeKeyId: string;
  /** Optional PostgreSQL publish lease duration in milliseconds (50..300000). */
  readonly leaseMs?: number;
}

export type QuotaScope = 'key' | 'project';
export type QuotaWindow = 'burst' | 'monthly';
export type QuotaResource = 'events' | 'bytes';
export type QuotaAdmissionMode = 'shadow' | 'enforce';
export type QuotaAttemptOutcome = 'ack' | 'refused' | 'uncertain';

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
      readonly fence: number;
      readonly attemptToken: string;
      readonly leaseExpiresAtMs: number;
      readonly leaseDurationMs?: number;
      readonly candidateMs: number;
      readonly periodMs: number;
      readonly mode: QuotaAdmissionMode;
      readonly takeover: boolean;
      readonly wouldReject?: QuotaRejectionDetail;
    }
  | {
      readonly status: 'duplicate';
      readonly cycleId: number;
      readonly candidateMs: number;
      readonly periodMs: number;
      readonly mode: QuotaAdmissionMode;
    }
  | {
      readonly status: 'admission_in_progress';
      readonly cycleId: number;
      readonly fence: number;
      readonly retryAfter: number;
    }
  | ({ readonly status: 'rate_limited' } & QuotaRejectionDetail)
  | { readonly status: 'permission_denied' }
  | { readonly status: 'admission_conflict' }
  | { readonly status: 'key_unavailable' }
  | { readonly status: 'duplicate_event_id' }
  | { readonly status: 'invalid_request' }
  | { readonly status: 'quota_unavailable' };

export interface QuotaFinishAttemptRequest {
  readonly cycleId: number;
  readonly fence: number;
  readonly attemptToken: string;
  readonly outcome: QuotaAttemptOutcome;
  readonly brokerAck?: AdmissionPublishReceipt;
}

export type QuotaFinishAttemptResult =
  | {
      readonly status: 'confirmed';
      readonly cycleId: number;
      readonly fence?: number;
      readonly callbackIgnored?: boolean;
    }
  | {
      readonly status: 'released';
      readonly cycleId: number;
      readonly fence?: number;
      readonly callbackIgnored?: boolean;
    }
  | {
      readonly status: 'uncertain';
      readonly cycleId: number;
      readonly fence: number;
      readonly leaseExpired?: boolean;
      readonly positiveEvidence?: boolean;
    }
  | {
      readonly status: 'stale_recorded';
      readonly cycleId: number;
      readonly fence: number;
      readonly positiveEvidence: boolean;
    }
  | {
      readonly status: 'callback_ignored';
      readonly cycleId: number;
      readonly fence: number;
    };

export interface QuotaAdmissionPort {
  reserve(request: QuotaReservationRequest): Promise<QuotaReservationResult>;
  finishAttempt(request: QuotaFinishAttemptRequest): Promise<QuotaFinishAttemptResult>;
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

function requirePositiveInteger(record: Record<string, unknown>, key: string): number {
  const value = requireNonNegativeInteger(record, key);
  if (value < 1) {
    throw new QuotaAdmissionResponseError(`Quota admission result has an invalid ${key} field.`);
  }
  return value;
}

function requireBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new QuotaAdmissionResponseError(`Quota admission result has an invalid ${key} field.`);
  }
  return value;
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new QuotaAdmissionResponseError(`Quota admission result has an invalid ${key} field.`);
  }
  return value;
}

function optionalPositiveInteger(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new QuotaAdmissionResponseError(`Quota admission result has an invalid ${key} field.`);
  }
  return value;
}

function requireAttemptToken(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || !ATTEMPT_TOKEN_PATTERN.test(value)) {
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
  const retryAfter = requirePositiveInteger(record, 'retry_after');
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
    case 'admission_in_progress':
      return {
        status: 'admission_in_progress',
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        fence: requirePositiveInteger(raw, 'fence'),
        retryAfter: requirePositiveInteger(raw, 'retry_after'),
      };
    case 'reserved': {
      const base = {
        status: 'reserved' as const,
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        fence: requirePositiveInteger(raw, 'fence'),
        attemptToken: requireAttemptToken(raw, 'attempt_token'),
        leaseExpiresAtMs: requireNonNegativeInteger(raw, 'lease_expires_at_ms'),
        leaseDurationMs: requirePositiveInteger(raw, 'lease_duration_ms'),
        candidateMs: requireNonNegativeInteger(raw, 'candidate_ms'),
        periodMs: requireNonNegativeInteger(raw, 'period_ms'),
        mode: requireMode(raw),
        takeover: requireBoolean(raw, 'takeover'),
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
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        candidateMs: requireNonNegativeInteger(raw, 'candidate_ms'),
        periodMs: requireNonNegativeInteger(raw, 'period_ms'),
        mode: requireMode(raw),
      };
    default:
      throw new QuotaAdmissionResponseError('Quota admission returned an unknown status.');
  }
}

export function parseQuotaFinishAttemptResult(raw: unknown): QuotaFinishAttemptResult {
  if (!isRecord(raw)) {
    throw new QuotaAdmissionResponseError('Quota finish attempt returned a non-object result.');
  }
  const status = raw.status;
  switch (status) {
    case 'confirmed': {
      const fence = optionalPositiveInteger(raw, 'fence');
      const callbackIgnored = optionalBoolean(raw, 'callback_ignored');
      return {
        status: 'confirmed',
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        ...(fence === undefined ? {} : { fence }),
        ...(callbackIgnored === undefined ? {} : { callbackIgnored }),
      };
    }
    case 'released': {
      const fence = optionalPositiveInteger(raw, 'fence');
      const callbackIgnored = optionalBoolean(raw, 'callback_ignored');
      return {
        status: 'released',
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        ...(fence === undefined ? {} : { fence }),
        ...(callbackIgnored === undefined ? {} : { callbackIgnored }),
      };
    }
    case 'uncertain': {
      const leaseExpired = optionalBoolean(raw, 'lease_expired');
      const positiveEvidence = optionalBoolean(raw, 'positive_evidence');
      return {
        status: 'uncertain',
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        fence: requirePositiveInteger(raw, 'fence'),
        ...(leaseExpired === undefined ? {} : { leaseExpired }),
        ...(positiveEvidence === undefined ? {} : { positiveEvidence }),
      };
    }
    case 'stale_recorded':
      return {
        status: 'stale_recorded',
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        fence: requirePositiveInteger(raw, 'fence'),
        positiveEvidence: requireBoolean(raw, 'positive_evidence'),
      };
    case 'callback_ignored':
      return {
        status: 'callback_ignored',
        cycleId: requirePositiveInteger(raw, 'cycle_id'),
        fence: requirePositiveInteger(raw, 'fence'),
      };
    default:
      throw new QuotaAdmissionResponseError('Quota finish attempt returned an unknown status.');
  }
}

/**
 * PostgreSQL-backed quota reservation repository for the narrow `quota.admit`
 * and `quota.finish_attempt` functions. Construct it with the dedicated
 * least-privilege `spectro_quota_reserver` role. PR 3 intentionally keeps
 * production ingestion default-off (`apps/ingest/src/server.ts` does not wire
 * this repository).
 */
export class PostgresQuotaAdmissionRepository implements QuotaAdmissionPort {
  readonly #sql: Sql | TransactionSql;

  constructor(sql: Sql | TransactionSql) {
    this.#sql = sql;
  }

  async reserve(request: QuotaReservationRequest): Promise<QuotaReservationResult> {
    const leaseMs = request.leaseMs ?? DEFAULT_LEASE_MS;
    const [row] = await this.#sql<{ readonly result: unknown }[]>`
      SELECT quota.admit(
        ${request.writeKeyId}::text,
        ${request.projectId}::text,
        ${request.environment}::text,
        ${request.submissionId}::text,
        ${request.canonicalBytes}::bigint,
        ${this.#sql.json(request.eventIds)}::jsonb,
        ${this.#sql.json(request.batchDigests)}::jsonb,
        ${this.#sql.json(request.eventDigests)}::jsonb,
        ${leaseMs}::integer
      ) AS result
    `;
    return parseQuotaReservationResult(row?.result);
  }

  async finishAttempt(request: QuotaFinishAttemptRequest): Promise<QuotaFinishAttemptResult> {
    const brokerAck = request.brokerAck;
    const [row] = await this.#sql<{ readonly result: unknown }[]>`
      SELECT quota.finish_attempt(
        ${request.cycleId}::bigint,
        ${request.fence}::bigint,
        ${request.attemptToken}::text,
        ${request.outcome}::text,
        ${brokerAck?.stream ?? null}::text,
        ${brokerAck?.sequence ?? null}::bigint,
        ${brokerAck?.duplicate ?? null}::boolean
      ) AS result
    `;
    return parseQuotaFinishAttemptResult(row?.result);
  }
}
