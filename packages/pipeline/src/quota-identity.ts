import { createHash } from 'node:crypto';

import type { Envelope, SpectroEvent } from '@spectro/protocol';

import { QuotaCustodyUnavailableError, type QuotaDigestKeyCustody } from './quota-custody.js';

export const MAX_QUOTA_EVENT_ITEMS = 100;
export const MAX_QUOTA_CANONICAL_BYTES = 1024 * 1024;
export const DEFAULT_QUOTA_DIGEST_CONCURRENCY = 8;
const MAX_QUOTA_DIGEST_CONCURRENCY = 64;
const MAX_CANONICAL_DEPTH = 64;
const MAX_DIGEST_VERSIONS = 64;

const SUBMISSION_DOMAIN = 'spectro-submission-v1\0';
const EVENT_DIGEST_DOMAIN = 'spectro-event-digest-v1\0';
const BATCH_DIGEST_DOMAIN = 'spectro-batch-digest-v1\0';
const PROJECT_ID_PATTERN = /^prj_[A-Za-z0-9_-]{1,120}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/u;

export class InvalidQuotaIdentityInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQuotaIdentityInputError';
  }
}

export type QuotaDigestMap = Readonly<Record<string, string>>;

export interface QuotaSubmissionIdentity {
  readonly projectId: string;
  readonly environment: string;
  readonly submissionId: string;
  readonly canonicalBytes: number;
  readonly eventIds: readonly string[];
  readonly batchDigests: QuotaDigestMap;
  readonly eventDigests: Readonly<Record<string, QuotaDigestMap>>;
}

export interface CreateQuotaSubmissionIdentityInput {
  readonly projectId: string;
  readonly environment: string;
  readonly envelope: Envelope;
}

export interface EncodeSubmissionIdentityInput {
  readonly projectId: string;
  readonly environment: string;
  readonly eventIds: readonly string[];
}

function lengthPrefix(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new InvalidQuotaIdentityInputError('Quota identity length prefix is out of range.');
  }
  const prefix = Buffer.allocUnsafe(4);
  prefix.writeUInt32BE(value);
  return prefix;
}

function assertProjectAndEnvironment(projectId: string, environment: string): void {
  if (typeof projectId !== 'string' || !PROJECT_ID_PATTERN.test(projectId)) {
    throw new InvalidQuotaIdentityInputError('Quota project ID is invalid.');
  }
  if (
    typeof environment !== 'string' ||
    environment.length < 1 ||
    environment.length > 64 ||
    environment.trim().length < 1
  ) {
    throw new InvalidQuotaIdentityInputError('Quota environment is invalid.');
  }
}

export function assertCanonicalUuid(value: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new InvalidQuotaIdentityInputError('Quota event ID must be a canonical lowercase UUID.');
  }
  return value;
}

/**
 * RFC 8785-compatible canonical JSON for protocol-validated JSON values.
 * Object property names are ordered by UTF-16 code units and numbers use the
 * ECMAScript JSON serialization mandated by JCS.
 */
export function canonicalizeQuotaJson(value: unknown, depth = 0): string {
  if (depth > MAX_CANONICAL_DEPTH) {
    throw new InvalidQuotaIdentityInputError('Quota JSON exceeds the canonical depth bound.');
  }
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) {
        throw new InvalidQuotaIdentityInputError('Quota JSON numbers must be finite.');
      }
      const encoded = JSON.stringify(value);
      if (encoded === undefined) {
        throw new InvalidQuotaIdentityInputError('Quota JSON number could not be canonicalized.');
      }
      return encoded;
    }
    case 'string': {
      const encoded = JSON.stringify(value);
      if (encoded === undefined) {
        throw new InvalidQuotaIdentityInputError('Quota JSON string could not be canonicalized.');
      }
      return encoded;
    }
    case 'object': {
      if (Array.isArray(value)) {
        const items: string[] = [];
        for (let index = 0; index < value.length; index += 1) {
          if (!Object.hasOwn(value, index)) {
            throw new InvalidQuotaIdentityInputError('Quota JSON arrays cannot contain holes.');
          }
          items.push(canonicalizeQuotaJson(value[index], depth + 1));
        }
        return `[${items.join(',')}]`;
      }
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new InvalidQuotaIdentityInputError('Quota JSON values must be plain JSON objects.');
      }
      if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new InvalidQuotaIdentityInputError('Quota JSON objects cannot contain symbol keys.');
      }
      const record = value as Record<string, unknown>;
      // oxlint-disable-next-line unicorn/no-array-sort -- UTF-16 code-unit key order is the RFC 8785 ordering.
      const keys = Object.keys(record).sort();
      const entries: string[] = [];
      for (const key of keys) {
        const child = record[key];
        if (child === undefined) {
          throw new InvalidQuotaIdentityInputError('Quota JSON objects cannot contain undefined.');
        }
        const encodedKey = JSON.stringify(key);
        if (encodedKey === undefined) {
          throw new InvalidQuotaIdentityInputError('Quota JSON key could not be canonicalized.');
        }
        entries.push(`${encodedKey}:${canonicalizeQuotaJson(child, depth + 1)}`);
      }
      return `{${entries.join(',')}}`;
    }
    default:
      throw new InvalidQuotaIdentityInputError('Quota JSON contains a non-JSON value.');
  }
}

export function canonicalEnvelopeBytes(envelope: Envelope): Uint8Array {
  return new TextEncoder().encode(canonicalizeQuotaJson(envelope));
}

export function canonicalEnvelopeByteLength(envelope: Envelope): number {
  return canonicalEnvelopeBytes(envelope).byteLength;
}

export function canonicalEventBytes(event: SpectroEvent): Uint8Array {
  return new TextEncoder().encode(canonicalizeQuotaJson(event));
}

/**
 * Unambiguous versioned binary encoding:
 *   domain || u32be(len(projectUtf8)) || projectUtf8 ||
 *   u32be(len(environmentUtf8)) || environmentUtf8 ||
 *   u32be(itemCount) || itemCount * 16-byte ordered UUIDs
 *
 * Never concatenates delimited strings, so delimiter characters, key ordering,
 * and adjacent field boundaries cannot produce ambiguous inputs.
 */
export function encodeSubmissionIdentity(input: EncodeSubmissionIdentityInput): Uint8Array {
  const { projectId, environment, eventIds } = input;
  assertProjectAndEnvironment(projectId, environment);
  if (!Array.isArray(eventIds) || eventIds.length < 1 || eventIds.length > MAX_QUOTA_EVENT_ITEMS) {
    throw new InvalidQuotaIdentityInputError('Quota submission item count is invalid.');
  }
  const projectBytes = Buffer.from(projectId, 'utf8');
  const environmentBytes = Buffer.from(environment, 'utf8');
  const chunks: Buffer[] = [
    Buffer.from(SUBMISSION_DOMAIN, 'utf8'),
    lengthPrefix(projectBytes.byteLength),
    projectBytes,
    lengthPrefix(environmentBytes.byteLength),
    environmentBytes,
    lengthPrefix(eventIds.length),
  ];
  for (const eventId of eventIds) {
    const canonical = assertCanonicalUuid(eventId);
    chunks.push(Buffer.from(canonical.replaceAll('-', ''), 'hex'));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export function createSubmissionId(input: EncodeSubmissionIdentityInput): string {
  return createHash('sha256').update(encodeSubmissionIdentity(input)).digest('hex');
}

export function encodeEventDigestBytes(event: SpectroEvent): Uint8Array {
  const canonical = canonicalEventBytes(event);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(EVENT_DIGEST_DOMAIN, 'utf8'),
      lengthPrefix(canonical.byteLength),
      canonical,
    ]),
  );
}

export function encodeBatchDigestBytes(events: readonly SpectroEvent[]): Uint8Array {
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_QUOTA_EVENT_ITEMS) {
    throw new InvalidQuotaIdentityInputError('Quota batch item count is invalid.');
  }
  const chunks: Uint8Array[] = [
    Buffer.from(BATCH_DIGEST_DOMAIN, 'utf8'),
    lengthPrefix(events.length),
  ];
  for (const event of events) {
    const canonical = canonicalEventBytes(event);
    chunks.push(lengthPrefix(canonical.byteLength), canonical);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function validateDigest(digest: string, label: string): string {
  if (typeof digest !== 'string' || !DIGEST_HEX_PATTERN.test(digest)) {
    throw new QuotaCustodyUnavailableError(`Quota custody returned an invalid ${label} digest.`);
  }
  return digest;
}

export interface CreateQuotaSubmissionIdentityOptions {
  readonly maxConcurrency?: number;
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = Array.from({ length: items.length });
  let nextIndex = 0;
  let hasFailed = false;
  let firstError: unknown;
  const workerCount = Math.min(items.length, concurrency);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      if (hasFailed) return;
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex += 1;
      try {
        // oxlint-disable-next-line no-await-in-loop -- bounded worker pool limits concurrent KMS digest calls.
        results[current] = await mapper(items[current]!, current);
      } catch (error) {
        if (!hasFailed) {
          hasFailed = true;
          firstError = error;
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (hasFailed) {
    throw firstError;
  }
  return results;
}

export async function createQuotaSubmissionIdentity(
  custody: QuotaDigestKeyCustody,
  input: CreateQuotaSubmissionIdentityInput,
  options: CreateQuotaSubmissionIdentityOptions = {},
): Promise<QuotaSubmissionIdentity> {
  const maxConcurrency = options.maxConcurrency ?? DEFAULT_QUOTA_DIGEST_CONCURRENCY;
  if (
    !Number.isSafeInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > MAX_QUOTA_DIGEST_CONCURRENCY
  ) {
    throw new InvalidQuotaIdentityInputError('Quota digest concurrency bound is invalid.');
  }
  const { projectId, environment, envelope } = input;
  assertProjectAndEnvironment(projectId, environment);
  if (
    envelope === null ||
    typeof envelope !== 'object' ||
    !Array.isArray(envelope.items) ||
    envelope.items.length < 1 ||
    envelope.items.length > MAX_QUOTA_EVENT_ITEMS
  ) {
    throw new InvalidQuotaIdentityInputError('Quota envelope item count is invalid.');
  }

  const events: SpectroEvent[] = [];
  const eventIds: string[] = [];
  for (const item of envelope.items) {
    if (item.type !== 'event') {
      throw new InvalidQuotaIdentityInputError('Quota envelopes support event items only.');
    }
    const event = item.payload;
    if (event.context.project.id !== projectId || event.context.environment !== environment) {
      throw new InvalidQuotaIdentityInputError('Every event must match the quota scope.');
    }
    eventIds.push(assertCanonicalUuid(event.id));
    events.push(event);
  }

  const canonicalBytes = canonicalEnvelopeByteLength(envelope);
  if (canonicalBytes < 1 || canonicalBytes > MAX_QUOTA_CANONICAL_BYTES) {
    throw new InvalidQuotaIdentityInputError(
      'Quota envelope canonical bytes exceed the admitted bound.',
    );
  }

  // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
  const versions = [...(await custody.availableVersions())].sort((left, right) => left - right);
  if (versions.length < 1 || versions.length > MAX_DIGEST_VERSIONS) {
    throw new QuotaCustodyUnavailableError('Quota custody returned no usable digest versions.');
  }
  for (const version of versions) {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new QuotaCustodyUnavailableError('Quota custody returned an invalid digest version.');
    }
  }

  const batchBytes = encodeBatchDigestBytes(events);
  const batchDigests = Object.fromEntries(
    await mapBounded(
      versions,
      maxConcurrency,
      async (version) =>
        [
          String(version),
          validateDigest(await custody.computeMac(version, batchBytes), 'batch'),
        ] as const,
    ),
  );

  const eventVersionTasks: {
    readonly eventIndex: number;
    readonly version: number;
    readonly digestBytes: Uint8Array;
  }[] = [];
  for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
    const digestBytes = encodeEventDigestBytes(events[eventIndex]!);
    for (const version of versions) {
      eventVersionTasks.push({ eventIndex, version, digestBytes });
    }
  }
  const computedEventDigests = await mapBounded(eventVersionTasks, maxConcurrency, async (task) =>
    validateDigest(await custody.computeMac(task.version, task.digestBytes), 'event'),
  );
  const eventDigestMaps: Record<string, string>[] = Array.from(
    { length: events.length },
    () => ({}),
  );
  for (let taskIndex = 0; taskIndex < eventVersionTasks.length; taskIndex += 1) {
    const task = eventVersionTasks[taskIndex]!;
    eventDigestMaps[task.eventIndex]![String(task.version)] = computedEventDigests[taskIndex]!;
  }
  const eventDigests = Object.fromEntries(
    eventIds.map((eventId, index) => [eventId, eventDigestMaps[index]!] as const),
  );

  return {
    projectId,
    environment,
    submissionId: createSubmissionId({ projectId, environment, eventIds }),
    canonicalBytes,
    eventIds,
    batchDigests,
    eventDigests,
  };
}
