import {
  QUOTA_CUSTODY_TARGETS,
  QuotaCustodyUnavailableError,
  encodeEventDigestBytes,
  quotaScopeKey,
  type QuotaCustodyPort,
  type QuotaDigestKeyCustody,
  type QuotaExternalPolicyCustody,
} from '@spectro/pipeline';
import type { SpectroEvent } from '@spectro/protocol';
import type { Sql, TransactionSql } from 'postgres';

const MAX_EVENT_ADMISSION_BATCH = 100;
const DEFAULT_POLICY_FLOOR_CACHE_TTL_MS = 0;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/u;

export type EventAdmissionState = 'pending' | 'uncertain' | 'confirmed' | 'released';

export type EventAdmissionVerificationErrorCode =
  | 'missing_record'
  | 'released_record'
  | 'missing_link'
  | 'digest_mismatch'
  | 'key_unavailable'
  | 'invalid_response'
  | 'scope_mismatch'
  | 'stale_policy_floor'
  | 'policy_floor_unavailable'
  | 'verification_unavailable';

export class EventAdmissionVerificationError extends Error {
  readonly code: EventAdmissionVerificationErrorCode;

  constructor(code: EventAdmissionVerificationErrorCode, message: string) {
    super(message);
    this.name = 'EventAdmissionVerificationError';
    this.code = code;
  }
}

export class EventAdmissionLookupUnavailableError extends Error {
  constructor(message: string = 'Event admission lookup is temporarily unavailable.') {
    super(message);
    this.name = 'EventAdmissionLookupUnavailableError';
  }
}

export interface EventAdmissionRecord {
  readonly projectId: string;
  readonly environment: string;
  readonly eventId: string;
  readonly digest: string;
  readonly digestKeyVersion: number;
  readonly epoch: number;
  readonly firstAdmissionMs: number | null;
  readonly state: EventAdmissionState;
  readonly tombstone: boolean;
  readonly tombstoneMs: number | null;
  readonly hasActiveLink: boolean;
}

export interface VerifiedEventAdmission {
  readonly projectId: string;
  readonly environment: string;
  readonly eventId: string;
  readonly firstAdmissionMs: number;
  readonly epoch: number;
  readonly digestKeyVersion: number;
  readonly state: Exclude<EventAdmissionState, 'released'>;
  readonly tombstone: boolean;
  readonly tombstoneMs: number | null;
  readonly hasActiveLink: boolean;
}

export interface EventAdmissionPort {
  resolveAndVerify(events: readonly SpectroEvent[]): Promise<readonly VerifiedEventAdmission[]>;
  verifyPolicyFloor?(events: readonly SpectroEvent[]): Promise<void>;
}

export interface PostgresEventAdmissionRepositoryOptions {
  readonly policyProtection?: QuotaExternalPolicyCustody;
  readonly policyFloorCacheTtlMs?: number;
  readonly monotonicNow?: () => number;
}

interface CachedFloorEntry {
  readonly floor: number;
  readonly expiresAtMs: number;
}

function isQuotaCustodyPort(
  custody: QuotaDigestKeyCustody | QuotaCustodyPort,
): custody is QuotaCustodyPort {
  return 'digestKeys' in custody && 'policyProtection' in custody;
}

interface PolicyMetadataRow {
  readonly status: 'ok' | 'off' | 'quota_unavailable';
  readonly policyRevision: number | null;
}

function parsePolicyMetadataRow(raw: unknown): PolicyMetadataRow {
  if (!isRecord(raw)) {
    throw new EventAdmissionVerificationError(
      'invalid_response',
      'Policy metadata lookup returned a non-object result.',
    );
  }
  if (raw.status === 'quota_unavailable') {
    return { status: 'quota_unavailable', policyRevision: null };
  }
  if (raw.status === 'off') {
    return { status: 'off', policyRevision: null };
  }
  if (raw.status === 'ok') {
    return {
      status: 'ok',
      policyRevision: requirePositiveInteger(raw, 'policy_revision'),
    };
  }
  throw new EventAdmissionVerificationError(
    'invalid_response',
    'Policy metadata lookup returned an unknown status.',
  );
}

/**
 * Verifies at startup that the connected PostgreSQL session actually holds
 * only the least-privilege `spectro_quota_processor` execution surface (never
 * superuser, `spectro_quota_owner` membership, schema CREATE, any forbidden
 * `quota.*` mutation/reconciliation/operator function, or direct writes on
 * any table in schema `quota`).
 */
export async function verifyEventAdmissionProcessorPrivileges(sql: Sql): Promise<void> {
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
    throw new Error('Could not verify event-admission processor database privileges.');
  }
  if (roleRow.is_super || roleRow.owner_member || roleRow.owner_usage || roleRow.owner_set) {
    throw new Error(
      'Event-admission processor database role must not be a superuser or hold spectro_quota_owner membership.',
    );
  }
  if (!roleRow.has_quota_usage) {
    throw new Error(
      'Event-admission processor database role is missing required EXECUTE privileges on read-only admission functions.',
    );
  }

  const [row] = await sql<
    {
      readonly can_resolve: boolean;
      readonly can_metadata: boolean;
      readonly can_admit_8: boolean;
      readonly can_admit_9: boolean;
      readonly can_admit_checked: boolean;
      readonly can_finish_attempt: boolean;
      readonly can_reconcile_ack: boolean;
      readonly can_operator_release: boolean;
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
        'quota.resolve_event_admissions(jsonb)',
        'EXECUTE'
      ) AS can_resolve,
      has_function_privilege(
        current_user,
        'quota.get_policy_metadata(text)',
        'EXECUTE'
      ) AS can_metadata,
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
      ) AS can_finish_attempt,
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
    throw new Error('Could not verify event-admission processor database privileges.');
  }
  if (!row.can_resolve || !row.can_metadata) {
    throw new Error(
      'Event-admission processor database role is missing required EXECUTE privileges on read-only admission functions.',
    );
  }
  if (
    row.can_admit_8 ||
    row.can_admit_9 ||
    row.can_admit_checked ||
    row.can_finish_attempt ||
    row.can_reconcile_ack ||
    row.can_operator_release ||
    row.can_list_unresolved ||
    row.can_unresolved_metrics ||
    row.can_get_project_usage ||
    row.has_quota_create ||
    row.can_write_any_quota_table
  ) {
    throw new Error(
      'Event-admission processor database role holds forbidden quota function, schema CREATE, or direct table write privileges.',
    );
  }
}

const VALID_STATES = new Set<string>(['pending', 'uncertain', 'confirmed', 'released']);

function eventLookupKey(projectId: string, environment: string, eventId: string): string {
  return JSON.stringify([projectId, environment, eventId]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(
  record: Record<string, unknown>,
  key: string,
  maxLength: number,
): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length < 1 || value.length > maxLength) {
    throw new EventAdmissionVerificationError(
      'invalid_response',
      `Event admission record has an invalid ${key} field.`,
    );
  }
  return value;
}

function requireNonNegativeInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new EventAdmissionVerificationError(
      'invalid_response',
      `Event admission record has an invalid ${key} field.`,
    );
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
    throw new EventAdmissionVerificationError(
      'invalid_response',
      `Event admission record has an invalid ${key} field.`,
    );
  }
  return value;
}

function requirePositiveInteger(record: Record<string, unknown>, key: string): number {
  const value = requireNonNegativeInteger(record, key);
  if (value < 1) {
    throw new EventAdmissionVerificationError(
      'invalid_response',
      `Event admission record has an invalid ${key} field.`,
    );
  }
  return value;
}

function requireBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') {
    throw new EventAdmissionVerificationError(
      'invalid_response',
      `Event admission record has an invalid ${key} field.`,
    );
  }
  return value;
}

export function parseEventAdmissionResolutionResult(raw: unknown): readonly EventAdmissionRecord[] {
  if (!isRecord(raw) || !Array.isArray(raw.records)) {
    throw new EventAdmissionVerificationError(
      'invalid_response',
      'Event admission lookup returned an invalid response shape.',
    );
  }

  const seen = new Set<string>();
  const records: EventAdmissionRecord[] = [];
  for (const entry of raw.records) {
    if (!isRecord(entry)) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission lookup returned a non-object record.',
      );
    }
    const projectId = requireNonEmptyString(entry, 'project_id', 128);
    const environment = requireNonEmptyString(entry, 'environment', 64);
    const eventId = requireNonEmptyString(entry, 'event_id', 36);
    if (!UUID_PATTERN.test(eventId)) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission record has an invalid event_id field.',
      );
    }
    const key = eventLookupKey(projectId, environment, eventId);
    if (seen.has(key)) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission lookup returned duplicate event keys.',
      );
    }
    seen.add(key);

    const digest = requireNonEmptyString(entry, 'digest', 64);
    if (!DIGEST_HEX_PATTERN.test(digest)) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission record has an invalid digest field.',
      );
    }
    const stateRaw = requireNonEmptyString(entry, 'state', 32);
    if (!VALID_STATES.has(stateRaw)) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission record has an invalid state field.',
      );
    }
    const tombstone = requireBoolean(entry, 'tombstone');
    const tombstoneMs = requireNullableNonNegativeInteger(entry, 'tombstone_ms');
    if (tombstone !== (tombstoneMs !== null)) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission tombstone metadata is inconsistent.',
      );
    }

    records.push({
      projectId,
      environment,
      eventId,
      digest,
      digestKeyVersion: requirePositiveInteger(entry, 'digest_key_version'),
      epoch: requireNonNegativeInteger(entry, 'epoch'),
      firstAdmissionMs: requireNullableNonNegativeInteger(entry, 'first_admission_ms'),
      state: stateRaw as EventAdmissionState,
      tombstone,
      tombstoneMs,
      hasActiveLink: requireBoolean(entry, 'has_active_link'),
    });
  }
  return records;
}

/**
 * Least-privilege read-only processor repository for
 * `quota.resolve_event_admissions` and `quota.get_policy_metadata`. Construct
 * it with a dedicated `LOGIN` user inheriting `spectro_quota_processor`; it
 * never writes to PostgreSQL and never exposes key material or payloads.
 */
export class PostgresEventAdmissionRepository implements EventAdmissionPort {
  readonly #sql: Sql | TransactionSql;
  readonly #custody: QuotaDigestKeyCustody;
  readonly #policyProtection: QuotaExternalPolicyCustody | undefined;
  readonly #policyFloorCacheTtlMs: number;
  readonly #monotonicNow: () => number;
  readonly #policyFloorCache = new Map<string, CachedFloorEntry>();

  constructor(
    sql: Sql | TransactionSql,
    custody: QuotaDigestKeyCustody | QuotaCustodyPort,
    options: PostgresEventAdmissionRepositoryOptions = {},
  ) {
    const digestKeys = isQuotaCustodyPort(custody) ? custody.digestKeys : custody;
    const policyProtection =
      options.policyProtection ??
      (isQuotaCustodyPort(custody) ? custody.policyProtection : undefined);
    if (custody.target === QUOTA_CUSTODY_TARGETS.managed && policyProtection === undefined) {
      throw new Error('Managed quota custody requires external policyProtection verification.');
    }
    const cacheTtlMs = options.policyFloorCacheTtlMs ?? DEFAULT_POLICY_FLOOR_CACHE_TTL_MS;
    if (!Number.isSafeInteger(cacheTtlMs) || cacheTtlMs < 0 || cacheTtlMs > 60_000) {
      throw new Error('Policy floor cache TTL must be between 0 and 60000 ms.');
    }
    this.#sql = sql;
    this.#custody = digestKeys;
    this.#policyProtection = policyProtection;
    this.#policyFloorCacheTtlMs = cacheTtlMs;
    this.#monotonicNow = options.monotonicNow ?? (() => performance.now());
  }

  async #readExternalPolicyFloor(
    projectId: string,
    environment: string,
    forceRefresh: boolean,
  ): Promise<number> {
    if (this.#policyProtection === undefined) return 0;
    const cacheKey = quotaScopeKey({ projectId, environment });
    const nowMs = this.#monotonicNow();
    if (!forceRefresh && this.#policyFloorCacheTtlMs > 0) {
      const cached = this.#policyFloorCache.get(cacheKey);
      if (cached !== undefined && cached.expiresAtMs > nowMs) {
        return cached.floor;
      }
    }
    const floor = await this.#policyProtection.readMinimumTrustedPolicyRevision({
      projectId,
      environment,
    });
    if (!Number.isSafeInteger(floor) || floor < 0) {
      throw new EventAdmissionVerificationError(
        'policy_floor_unavailable',
        'Trusted policy revision floor is invalid.',
      );
    }
    if (this.#policyFloorCacheTtlMs > 0) {
      this.#policyFloorCache.set(cacheKey, {
        floor,
        expiresAtMs: nowMs + this.#policyFloorCacheTtlMs,
      });
    }
    return floor;
  }

  async verifyPolicyFloor(events: readonly SpectroEvent[]): Promise<void> {
    if (this.#policyProtection === undefined || events.length === 0) {
      return;
    }
    const seenScopes = new Map<
      string,
      { readonly projectId: string; readonly environment: string }
    >();
    for (const event of events) {
      const projectId = event.context.project.id;
      const environment = event.context.environment;
      const key = quotaScopeKey({ projectId, environment });
      if (!seenScopes.has(key)) {
        seenScopes.set(key, { projectId, environment });
      }
    }

    for (const scope of seenScopes.values()) {
      let rawMetadata: unknown;
      try {
        // oxlint-disable-next-line no-await-in-loop -- validate each distinct scope sequentially and fail fast.
        const [row] = await this.#sql<{ readonly result: unknown }[]>`
          SELECT quota.get_policy_metadata(${scope.projectId}::text) AS result
        `;
        rawMetadata = row?.result;
      } catch {
        throw new EventAdmissionLookupUnavailableError(
          'Event admission policy metadata lookup is temporarily unavailable.',
        );
      }
      const metadata = parsePolicyMetadataRow(rawMetadata);
      if (metadata.status === 'quota_unavailable') {
        throw new EventAdmissionVerificationError(
          'policy_floor_unavailable',
          'Project admission policy metadata is unavailable.',
        );
      }

      let floor: number;
      try {
        // oxlint-disable-next-line no-await-in-loop -- check external S3 Object Lock floor per distinct scope.
        floor = await this.#readExternalPolicyFloor(
          scope.projectId,
          scope.environment,
          metadata.policyRevision === null,
        );
        if (metadata.policyRevision !== null && metadata.policyRevision < floor) {
          // oxlint-disable-next-line no-await-in-loop -- revalidate fresh against external custody on stale mismatch.
          floor = await this.#readExternalPolicyFloor(scope.projectId, scope.environment, true);
        }
      } catch (error) {
        if (error instanceof EventAdmissionVerificationError) {
          throw error;
        }
        throw new EventAdmissionVerificationError(
          'policy_floor_unavailable',
          'Externally protected policy revision floor is unavailable.',
        );
      }

      if (floor > 0 && (metadata.policyRevision === null || metadata.policyRevision < floor)) {
        throw new EventAdmissionVerificationError(
          'stale_policy_floor',
          'Project admission policy revision is below the externally protected trusted floor.',
        );
      }
    }
  }

  async resolveAndVerify(
    events: readonly SpectroEvent[],
  ): Promise<readonly VerifiedEventAdmission[]> {
    if (events.length === 0) {
      return [];
    }
    if (events.length > MAX_EVENT_ADMISSION_BATCH) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission verification batch exceeds the protocol bound.',
      );
    }
    await this.verifyPolicyFloor(events);

    const keys: { project_id: string; environment: string; event_id: string }[] = [];
    const requestedKeys = new Set<string>();
    for (const event of events) {
      const key = eventLookupKey(event.context.project.id, event.context.environment, event.id);
      if (requestedKeys.has(key)) {
        throw new EventAdmissionVerificationError(
          'scope_mismatch',
          'Batch contains duplicate event identities.',
        );
      }
      requestedKeys.add(key);
      keys.push({
        project_id: event.context.project.id,
        environment: event.context.environment,
        event_id: event.id,
      });
    }

    let rawResult: unknown;
    try {
      const [row] = await this.#sql<{ readonly result: unknown }[]>`
        SELECT quota.resolve_event_admissions(${this.#sql.json(keys)}::jsonb) AS result
      `;
      rawResult = row?.result;
    } catch {
      throw new EventAdmissionLookupUnavailableError();
    }

    const records = parseEventAdmissionResolutionResult(rawResult);
    const byKey = new Map<string, EventAdmissionRecord>();
    for (const record of records) {
      byKey.set(eventLookupKey(record.projectId, record.environment, record.eventId), record);
    }

    const verified: VerifiedEventAdmission[] = [];
    for (const event of events) {
      const key = eventLookupKey(event.context.project.id, event.context.environment, event.id);
      const record = byKey.get(key);
      if (record === undefined) {
        throw new EventAdmissionVerificationError(
          'missing_record',
          'Event admission index record is missing.',
        );
      }
      if (record.state === 'released' || record.firstAdmissionMs === null) {
        throw new EventAdmissionVerificationError(
          'released_record',
          'Event admission index record has no accepted admission time.',
        );
      }
      if (!record.tombstone && record.firstAdmissionMs > 0 && !record.hasActiveLink) {
        throw new EventAdmissionVerificationError(
          'missing_link',
          'Event admission index record has no active reservation link.',
        );
      }

      let matches: boolean;
      try {
        // oxlint-disable-next-line no-await-in-loop -- verify each event against its stored key version before writing anything.
        matches = await this.#custody.verifyMac(
          record.digestKeyVersion,
          encodeEventDigestBytes(event),
          record.digest,
        );
      } catch (error) {
        if (error instanceof QuotaCustodyUnavailableError) {
          throw new EventAdmissionVerificationError(
            'key_unavailable',
            'Required digest key version is unavailable for event verification.',
          );
        }
        throw new EventAdmissionVerificationError(
          'key_unavailable',
          'Digest key verification failed closed.',
        );
      }

      if (!matches) {
        throw new EventAdmissionVerificationError(
          'digest_mismatch',
          'Event content digest does not match its admission index record.',
        );
      }

      verified.push({
        projectId: record.projectId,
        environment: record.environment,
        eventId: record.eventId,
        firstAdmissionMs: record.firstAdmissionMs,
        epoch: record.epoch,
        digestKeyVersion: record.digestKeyVersion,
        state: record.state,
        tombstone: record.tombstone,
        tombstoneMs: record.tombstoneMs,
        hasActiveLink: record.hasActiveLink,
      });
    }

    return verified;
  }
}
