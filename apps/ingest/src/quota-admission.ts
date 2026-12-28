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

export type QuotaPolicyMode = 'off' | 'shadow' | 'enforce';

export type QuotaPolicyMetadataResult =
  | {
      readonly status: 'ok';
      readonly projectId: string;
      readonly switchMode: QuotaPolicyMode;
      readonly policyMode: QuotaPolicyMode;
      readonly effectiveMode: QuotaPolicyMode;
      readonly policyRevision: number;
      readonly currentDigestVersion: number;
    }
  | {
      readonly status: 'off';
      readonly switchMode: 'off';
      readonly policyMode: null;
      readonly effectiveMode: 'off';
      readonly policyRevision: null;
      readonly currentDigestVersion: null;
    }
  | { readonly status: 'quota_unavailable' };

export interface QuotaCheckedReservationRequest {
  /** Stable `project_write_keys.id`; never a raw key or verifier. */
  readonly writeKeyId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly expectedEffectiveMode: QuotaPolicyMode;
  readonly expectedPolicyRevision: number | null;
  readonly expectedDigestVersion: number | null;
  readonly submissionId?: string;
  readonly canonicalBytes?: number;
  readonly eventIds?: readonly string[];
  readonly batchDigests?: Readonly<Record<string, string>>;
  readonly eventDigests?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Optional PostgreSQL publish lease duration in milliseconds (50..300000). */
  readonly leaseMs?: number;
}

export interface QuotaAdmissionPort {
  reserve(request: QuotaReservationRequest): Promise<QuotaReservationResult>;
  reserveChecked?(request: QuotaCheckedReservationRequest): Promise<QuotaReservationResult>;
  finishAttempt(request: QuotaFinishAttemptRequest): Promise<QuotaFinishAttemptResult>;
  getPolicyMetadata?(projectId: string): Promise<QuotaPolicyMetadataResult>;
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

function requirePolicyMode(record: Record<string, unknown>, key: string): QuotaPolicyMode {
  const mode = record[key];
  if (mode !== 'off' && mode !== 'shadow' && mode !== 'enforce') {
    throw new QuotaAdmissionResponseError(`Quota policy metadata has an invalid ${key} field.`);
  }
  return mode;
}

export function parseQuotaPolicyMetadataResult(raw: unknown): QuotaPolicyMetadataResult {
  if (!isRecord(raw)) {
    throw new QuotaAdmissionResponseError('Quota policy metadata returned a non-object result.');
  }
  switch (raw.status) {
    case 'quota_unavailable':
      return { status: 'quota_unavailable' };
    case 'off':
      if (
        raw.switch_mode !== 'off' ||
        raw.policy_mode !== null ||
        raw.effective_mode !== 'off' ||
        raw.policy_revision !== null ||
        raw.current_digest_version !== null
      ) {
        throw new QuotaAdmissionResponseError('Quota policy metadata off shape is invalid.');
      }
      return {
        status: 'off',
        switchMode: 'off',
        policyMode: null,
        effectiveMode: 'off',
        policyRevision: null,
        currentDigestVersion: null,
      };
    case 'ok': {
      const projectId = raw.project_id;
      if (typeof projectId !== 'string' || projectId.trim().length < 1 || projectId.length > 128) {
        throw new QuotaAdmissionResponseError(
          'Quota policy metadata has an invalid project_id field.',
        );
      }
      return {
        status: 'ok',
        projectId,
        switchMode: requirePolicyMode(raw, 'switch_mode'),
        policyMode: requirePolicyMode(raw, 'policy_mode'),
        effectiveMode: requirePolicyMode(raw, 'effective_mode'),
        policyRevision: requirePositiveInteger(raw, 'policy_revision'),
        currentDigestVersion: requirePositiveInteger(raw, 'current_digest_version'),
      };
    }
    default:
      throw new QuotaAdmissionResponseError('Quota policy metadata returned an unknown status.');
  }
}

/**
 * Verifies at startup that the connected PostgreSQL session actually holds
 * only the least-privilege `spectro_quota_reserver` execution surface (never
 * superuser, `spectro_quota_owner` membership, schema CREATE, forbidden
 * `quota.*` functions such as `reconcile_ack`/`operator_release`/
 * `resolve_event_admissions`, or direct writes on any table in schema `quota`).
 */
export async function verifyQuotaReserverPrivileges(sql: Sql): Promise<void> {
  const [roleRow] = await sql<
    {
      readonly is_super: boolean;
      readonly owner_member: boolean;
      readonly owner_usage: boolean;
      readonly owner_set: boolean;
      readonly has_quota_usage: boolean;
    }[]
  >`
    SELECT
      r.rolsuper AS is_super,
      pg_has_role(current_user, 'spectro_quota_owner', 'MEMBER') AS owner_member,
      pg_has_role(current_user, 'spectro_quota_owner', 'USAGE') AS owner_usage,
      pg_has_role(current_user, 'spectro_quota_owner', 'SET') AS owner_set,
      has_schema_privilege(current_user, 'quota', 'USAGE') AS has_quota_usage
    FROM pg_roles AS r
    WHERE r.rolname = current_user
  `;
  if (roleRow === undefined) {
    throw new Error('Could not verify quota reserver database privileges.');
  }
  if (roleRow.is_super || roleRow.owner_member || roleRow.owner_usage || roleRow.owner_set) {
    throw new Error(
      'Quota reserver database role must not be a superuser or hold spectro_quota_owner membership.',
    );
  }
  if (!roleRow.has_quota_usage) {
    throw new Error(
      'Quota reserver database role is missing required EXECUTE privileges on quota admission functions.',
    );
  }

  const [row] = await sql<
    {
      readonly can_admit_8: boolean;
      readonly can_admit_9: boolean;
      readonly can_admit_checked: boolean;
      readonly can_finish: boolean;
      readonly can_metadata: boolean;
      readonly can_reconcile_ack: boolean;
      readonly can_operator_release: boolean;
      readonly can_resolve_admissions: boolean;
      readonly can_list_unresolved: boolean;
      readonly can_unresolved_metrics: boolean;
      readonly can_get_project_usage: boolean;
      readonly has_quota_create: boolean;
      readonly quota_table_count: number;
      readonly can_write_any_quota_table: boolean;
    }[]
  >`
    SELECT
      has_function_privilege(
        current_user,
        'quota.admit(text, text, text, text, bigint, jsonb, jsonb, jsonb)',
        'EXECUTE'
      ) AS can_admit_8,
      has_function_privilege(
        current_user,
        'quota.admit(text, text, text, text, bigint, jsonb, jsonb, jsonb, integer)',
        'EXECUTE'
      ) AS can_admit_9,
      has_function_privilege(
        current_user,
        'quota.admit_checked(text, text, text, text, bigint, jsonb, jsonb, jsonb, integer, text, bigint, integer)',
        'EXECUTE'
      ) AS can_admit_checked,
      has_function_privilege(
        current_user,
        'quota.finish_attempt(bigint, bigint, text, text, text, bigint, boolean)',
        'EXECUTE'
      ) AS can_finish,
      has_function_privilege(
        current_user,
        'quota.get_policy_metadata(text)',
        'EXECUTE'
      ) AS can_metadata,
      has_function_privilege(
        current_user,
        'quota.reconcile_ack(bigint, text, text, text, text, bigint)',
        'EXECUTE'
      ) AS can_reconcile_ack,
      has_function_privilege(
        current_user,
        'quota.operator_release(bigint, text, text, text, jsonb)',
        'EXECUTE'
      ) AS can_operator_release,
      has_function_privilege(
        current_user,
        'quota.resolve_event_admissions(jsonb)',
        'EXECUTE'
      ) AS can_resolve_admissions,
      has_function_privilege(
        current_user,
        'quota.list_unresolved_reservations(integer, bigint, boolean, integer)',
        'EXECUTE'
      ) AS can_list_unresolved,
      has_function_privilege(
        current_user,
        'quota.unresolved_reservation_metrics()',
        'EXECUTE'
      ) AS can_unresolved_metrics,
      has_function_privilege(
        current_user,
        'quota.get_project_usage(text)',
        'EXECUTE'
      ) AS can_get_project_usage,
      has_schema_privilege(current_user, 'quota', 'CREATE') AS has_quota_create,
      (
        SELECT count(*)::int
        FROM pg_catalog.pg_class AS c
        JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = 'quota'
          AND c.relkind IN ('r', 'p')
      ) AS quota_table_count,
      EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class AS c
        JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = 'quota'
          AND c.relkind IN ('r', 'p')
          AND (
            has_table_privilege(current_user, c.oid, 'INSERT')
            OR has_table_privilege(current_user, c.oid, 'UPDATE')
            OR has_table_privilege(current_user, c.oid, 'DELETE')
            OR has_table_privilege(current_user, c.oid, 'TRUNCATE')
          )
      ) AS can_write_any_quota_table
  `;
  if (row === undefined || row.quota_table_count < 1) {
    throw new Error('Could not verify quota reserver database privileges.');
  }
  if (
    !row.can_admit_8 ||
    !row.can_admit_9 ||
    !row.can_admit_checked ||
    !row.can_finish ||
    !row.can_metadata
  ) {
    throw new Error(
      'Quota reserver database role is missing required EXECUTE privileges on quota admission functions.',
    );
  }
  if (
    row.can_reconcile_ack ||
    row.can_operator_release ||
    row.can_resolve_admissions ||
    row.can_list_unresolved ||
    row.can_unresolved_metrics ||
    row.can_get_project_usage ||
    row.has_quota_create ||
    row.can_write_any_quota_table
  ) {
    throw new Error(
      'Quota reserver database role holds forbidden quota function, schema CREATE, or direct table write privileges.',
    );
  }
}

/**
 * PostgreSQL-backed quota reservation repository for the narrow `quota.admit`,
 * `quota.finish_attempt`, and `quota.get_policy_metadata` functions. Construct
 * it with a dedicated `LOGIN` user inheriting `spectro_quota_reserver`.
 */
export class PostgresQuotaAdmissionRepository implements QuotaAdmissionPort {
  readonly #sql: Sql | TransactionSql;

  constructor(sql: Sql | TransactionSql) {
    this.#sql = sql;
  }

  async getPolicyMetadata(projectId: string): Promise<QuotaPolicyMetadataResult> {
    const [row] = await this.#sql<{ readonly result: unknown }[]>`
      SELECT quota.get_policy_metadata(${projectId}::text) AS result
    `;
    return parseQuotaPolicyMetadataResult(row?.result);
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

  async reserveChecked(request: QuotaCheckedReservationRequest): Promise<QuotaReservationResult> {
    const leaseMs =
      request.leaseMs ?? (request.submissionId === undefined ? null : DEFAULT_LEASE_MS);
    const [row] = await this.#sql<{ readonly result: unknown }[]>`
      SELECT quota.admit_checked(
        ${request.writeKeyId}::text,
        ${request.projectId}::text,
        ${request.environment}::text,
        ${request.submissionId ?? null}::text,
        ${request.canonicalBytes ?? null}::bigint,
        ${request.eventIds === undefined ? null : this.#sql.json(request.eventIds)}::jsonb,
        ${request.batchDigests === undefined ? null : this.#sql.json(request.batchDigests)}::jsonb,
        ${request.eventDigests === undefined ? null : this.#sql.json(request.eventDigests)}::jsonb,
        ${leaseMs}::integer,
        ${request.expectedEffectiveMode}::text,
        ${request.expectedPolicyRevision}::bigint,
        ${request.expectedDigestVersion}::integer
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
