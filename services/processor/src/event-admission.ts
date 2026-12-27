import {
  QuotaCustodyUnavailableError,
  encodeEventDigestBytes,
  type QuotaDigestKeyCustody,
} from '@spectro/pipeline';
import type { SpectroEvent } from '@spectro/protocol';
import type { Sql, TransactionSql } from 'postgres';

const MAX_EVENT_ADMISSION_BATCH = 100;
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
 * `quota.resolve_event_admissions`. Construct with the `spectro_quota_processor`
 * role; it never writes to PostgreSQL and never exposes key material or payloads.
 */
export class PostgresEventAdmissionRepository implements EventAdmissionPort {
  readonly #sql: Sql | TransactionSql;
  readonly #custody: QuotaDigestKeyCustody;

  constructor(sql: Sql | TransactionSql, custody: QuotaDigestKeyCustody) {
    this.#sql = sql;
    this.#custody = custody;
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
