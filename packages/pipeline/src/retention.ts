import type { QuotaExternalPolicyCustody } from './quota-custody.js';

export const RETENTION_MODES = ['off', 'logical', 'physical'] as const;
export type RetentionMode = (typeof RETENTION_MODES)[number];

export const DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS = 5_000;

export const RETENTION_POLICY_CUSTODY_SCOPE = Object.freeze({
  projectId: '__spectro_retention__',
  environment: '__global__',
} as const);

/**
 * Single authoritative overflow-free ClickHouse logical-expiry predicate shared
 * by Product API queries, alert threshold queries, and future PR 8 physical TTL
 * parity checks. Anchors strictly to immutable `admitted_at_ms` (or the fixed
 * cutover constant when legacy `admitted_at_ms = 0`), never client `timestamp`,
 * `sentAt`, or mutable `processed_at_ms`.
 *
 * Uses `toUInt128` subtraction (`toUInt128(trustedNow) - toUInt128(interval)`,
 * yielding signed `Int128`) rather than `anchor + interval` or raw
 * `UInt64 - UInt64` (which ClickHouse promotes to signed `Int64`) so extreme
 * `UInt64` values can neither wrap nor sign-flip.
 */
export const CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE =
  '({retentionTrustedNowMs:UInt64} < {retentionIntervalMs:UInt64} OR if(admitted_at_ms > 0, admitted_at_ms, {retentionLegacyCutoverMs:UInt64}) > (toUInt128({retentionTrustedNowMs:UInt64}) - toUInt128({retentionIntervalMs:UInt64})))' as const;

export interface ActiveRetentionPolicy {
  readonly retentionIntervalMs: number;
  readonly legacyCutoverMs: number;
}

export interface InactiveRetentionState {
  readonly mode: 'off';
  readonly switchMode: RetentionMode;
  readonly stateMode: RetentionMode;
  readonly policyRevision: number;
  readonly retentionIntervalMs: number | null;
  readonly legacyCutoverMs: number | null;
  readonly recoveryFloorMs: number;
  readonly coverageVerified: boolean;
  readonly serverNowMs: number;
  readonly observedHostNowMs?: number;
  readonly updatedAtMs: number;
}

export interface ActiveRetentionState extends ActiveRetentionPolicy {
  readonly mode: 'logical' | 'physical';
  readonly switchMode: 'logical' | 'physical';
  readonly stateMode: 'logical' | 'physical';
  readonly policyRevision: number;
  readonly recoveryFloorMs: number;
  readonly coverageVerified: true;
  readonly serverNowMs: number;
  readonly observedHostNowMs?: number;
  readonly updatedAtMs: number;
}

export type RetentionState = InactiveRetentionState | ActiveRetentionState;

export type RetentionPolicyErrorCode =
  | 'invalid_policy'
  | 'invalid_timestamp'
  | 'invalid_manifest'
  | 'retention_unavailable'
  | 'stale_retention_policy_floor'
  | 'missing_admission_metadata'
  | 'coverage_unverified'
  | 'clock_skew_exceeded';

export class RetentionPolicyError extends Error {
  readonly code: RetentionPolicyErrorCode;

  constructor(code: RetentionPolicyErrorCode, message: string) {
    super(message);
    this.name = 'RetentionPolicyError';
    this.code = code;
  }
}

export interface RetentionPolicyReadOptions {
  readonly clock?: () => number;
}

export interface RetentionPolicyPort {
  getRetentionState(options?: RetentionPolicyReadOptions): Promise<RetentionState>;
}

export interface ClickHouseLogicalExpiryClause {
  readonly sql: typeof CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE;
  readonly parameters: {
    readonly retentionLegacyCutoverMs: string;
    readonly retentionIntervalMs: string;
    readonly retentionTrustedNowMs: string;
  };
  readonly trustedNowMs: number;
}

export interface CreateRetentionPolicyPortOptions {
  readonly policyProtection?: QuotaExternalPolicyCustody;
  readonly clock?: () => number;
}

export interface TrustedClockCheckInput {
  readonly hostNowMs: number;
  readonly trustedDbNowMs: number;
  readonly recoveryFloorMs: number;
  readonly maxClockSkewMs?: number;
}

const RETENTION_MODE_SET = new Set<string>(RETENTION_MODES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RetentionPolicyError(
      'invalid_timestamp',
      `${label} must be a non-negative safe integer.`,
    );
  }
}

function assertPositiveSafeInteger(
  value: number,
  label: string,
  code: RetentionPolicyErrorCode = 'invalid_policy',
): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RetentionPolicyError(code, `${label} must be a positive safe integer.`);
  }
}

function parseMode(value: unknown, field: string): RetentionMode {
  if (typeof value !== 'string' || !RETENTION_MODE_SET.has(value)) {
    throw new RetentionPolicyError(
      'retention_unavailable',
      `Retention state has an invalid ${field} field.`,
    );
  }
  return value as RetentionMode;
}

function requireNonNegativeIntegerField(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RetentionPolicyError(
      'retention_unavailable',
      `Retention state has an invalid ${field} field.`,
    );
  }
  return value;
}

function requirePositiveIntegerField(record: Record<string, unknown>, field: string): number {
  const value = requireNonNegativeIntegerField(record, field);
  if (value <= 0) {
    throw new RetentionPolicyError(
      'retention_unavailable',
      `Retention state has an invalid ${field} field.`,
    );
  }
  return value;
}

function parseOptionalPositiveIntegerField(
  record: Record<string, unknown>,
  field: string,
): number | null {
  const value = record[field];
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RetentionPolicyError(
      'retention_unavailable',
      `Retention state has an invalid ${field} field.`,
    );
  }
  return value;
}

function requireBooleanField(record: Record<string, unknown>, field: string): boolean {
  const value = record[field];
  if (typeof value !== 'boolean') {
    throw new RetentionPolicyError(
      'retention_unavailable',
      `Retention state has an invalid ${field} field.`,
    );
  }
  return value;
}

/**
 * Resolves the immutable retention anchor for an event without mutating stored
 * `admitted_at_ms = 0`. Never accepts client `timestamp`, `sentAt`, or mutable
 * `processed_at_ms`.
 */
export function retentionAnchorMs(admittedAtMs: number, legacyCutoverMs: number): number {
  assertNonNegativeSafeInteger(admittedAtMs, 'admittedAtMs');
  assertPositiveSafeInteger(legacyCutoverMs, 'legacyCutoverMs');
  return admittedAtMs > 0 ? admittedAtMs : legacyCutoverMs;
}

/**
 * Computes `anchor + retentionIntervalMs`, failing closed on safe-integer
 * overflow or invalid inputs.
 */
export function retentionDeadlineMs(admittedAtMs: number, policy: ActiveRetentionPolicy): number {
  assertPositiveSafeInteger(policy.retentionIntervalMs, 'retentionIntervalMs');
  assertPositiveSafeInteger(policy.legacyCutoverMs, 'legacyCutoverMs');
  const anchor = retentionAnchorMs(admittedAtMs, policy.legacyCutoverMs);
  const deadline = anchor + policy.retentionIntervalMs;
  if (!Number.isSafeInteger(deadline)) {
    throw new RetentionPolicyError('invalid_policy', 'Retention deadline overflows safe integer.');
  }
  return deadline;
}

/**
 * Computes the effective monotonic trusted clock from synchronized server time
 * and the persisted PostgreSQL recovery floor.
 */
export function effectiveTrustedNowMs(serverNowMs: number, recoveryFloorMs: number): number {
  assertNonNegativeSafeInteger(serverNowMs, 'serverNowMs');
  assertNonNegativeSafeInteger(recoveryFloorMs, 'recoveryFloorMs');
  return Math.max(serverNowMs, recoveryFloorMs);
}

/**
 * Validates that the processor host clock is not ahead of trusted database time
 * beyond `maxClockSkewMs` (so a fast host clock cannot prematurely expire and
 * ACK live events), and returns `max(hostNowMs, trustedDbNowMs, recoveryFloorMs)`.
 */
export function resolveTrustedProcessorNowMs(input: TrustedClockCheckInput): number {
  const maxClockSkewMs = input.maxClockSkewMs ?? DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS;
  assertNonNegativeSafeInteger(input.hostNowMs, 'hostNowMs');
  assertNonNegativeSafeInteger(input.trustedDbNowMs, 'trustedDbNowMs');
  assertNonNegativeSafeInteger(input.recoveryFloorMs, 'recoveryFloorMs');
  assertNonNegativeSafeInteger(maxClockSkewMs, 'maxClockSkewMs');
  if (input.hostNowMs - input.trustedDbNowMs > maxClockSkewMs) {
    throw new RetentionPolicyError(
      'clock_skew_exceeded',
      'Processor host clock is ahead of trusted database time beyond the allowed skew.',
    );
  }
  return Math.max(input.hostNowMs, input.trustedDbNowMs, input.recoveryFloorMs);
}

/**
 * Returns `true` when an event's retention deadline has been reached or
 * passed using overflow-free subtraction (`trustedNowMs >= interval && anchor <= trustedNowMs - interval`).
 * Mirrors `CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE` identically across extreme values.
 */
export function isLogicallyExpired(
  admittedAtMs: number,
  policy: ActiveRetentionPolicy,
  trustedNowMs: number,
): boolean {
  assertNonNegativeSafeInteger(trustedNowMs, 'trustedNowMs');
  assertPositiveSafeInteger(policy.retentionIntervalMs, 'retentionIntervalMs');
  assertPositiveSafeInteger(policy.legacyCutoverMs, 'legacyCutoverMs');
  const anchor = retentionAnchorMs(admittedAtMs, policy.legacyCutoverMs);
  if (trustedNowMs < policy.retentionIntervalMs) {
    return false;
  }
  return anchor <= trustedNowMs - policy.retentionIntervalMs;
}

/**
 * Builds the parameterized ClickHouse logical-expiry predicate for a fetched
 * retention state and server clock, or returns `undefined` when `mode === 'off'`.
 */
export function buildClickHouseLogicalExpiryClause(
  state: RetentionState,
  serverNowMs: number,
): ClickHouseLogicalExpiryClause | undefined {
  assertNonNegativeSafeInteger(serverNowMs, 'serverNowMs');
  if (state.mode === 'off') {
    return undefined;
  }
  assertPositiveSafeInteger(state.legacyCutoverMs, 'legacyCutoverMs');
  assertPositiveSafeInteger(state.retentionIntervalMs, 'retentionIntervalMs');
  assertNonNegativeSafeInteger(state.recoveryFloorMs, 'recoveryFloorMs');
  const trustedNowMs = effectiveTrustedNowMs(serverNowMs, state.recoveryFloorMs);
  return {
    sql: CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
    parameters: {
      retentionLegacyCutoverMs: String(state.legacyCutoverMs),
      retentionIntervalMs: String(state.retentionIntervalMs),
      retentionTrustedNowMs: String(trustedNowMs),
    },
    trustedNowMs,
  };
}

/**
 * Fetches fresh retention state from the port and builds the ClickHouse expiry
 * clause using the current server time. Returns `undefined` only when the port
 * is absent or `mode === 'off'`.
 */
export async function resolveClickHouseLogicalExpiryClause(
  port: RetentionPolicyPort | undefined,
  serverNowMs: number,
): Promise<ClickHouseLogicalExpiryClause | undefined> {
  if (port === undefined) {
    return undefined;
  }
  const state = await port.getRetentionState();
  return buildClickHouseLogicalExpiryClause(state, serverNowMs);
}

/**
 * Strictly parses the JSON payload returned by `quota.get_retention_state()`.
 * Fails closed on unavailable status, missing active fields, inconsistent modes,
 * missing `server_now_ms`, or unverified coverage while active.
 */
export function parseRetentionStateRow(raw: unknown): RetentionState {
  if (!isRecord(raw)) {
    throw new RetentionPolicyError(
      'retention_unavailable',
      'Retention state lookup returned a non-object result.',
    );
  }
  if (raw.status === 'retention_unavailable') {
    throw new RetentionPolicyError(
      'retention_unavailable',
      'Retention policy state is unavailable or misconfigured.',
    );
  }
  if (raw.status !== 'ok') {
    throw new RetentionPolicyError(
      'retention_unavailable',
      'Retention state lookup returned an unknown status.',
    );
  }

  const mode = parseMode(raw.mode, 'mode');
  const switchMode = parseMode(raw.switch_mode, 'switch_mode');
  const stateMode = parseMode(raw.state_mode, 'state_mode');
  const policyRevision = requirePositiveIntegerField(raw, 'policy_revision');
  const recoveryFloorMs = requireNonNegativeIntegerField(raw, 'recovery_floor_ms');
  const coverageVerified = requireBooleanField(raw, 'coverage_verified');
  const serverNowMs = requireNonNegativeIntegerField(raw, 'server_now_ms');
  const updatedAtMs = requireNonNegativeIntegerField(raw, 'updated_at_ms');

  if (mode === 'off') {
    if (switchMode !== 'off') {
      throw new RetentionPolicyError(
        'retention_unavailable',
        'Retention policy state is inconsistent with the active service switch.',
      );
    }
    return {
      mode: 'off',
      switchMode,
      stateMode,
      policyRevision,
      retentionIntervalMs: parseOptionalPositiveIntegerField(raw, 'retention_interval_ms'),
      legacyCutoverMs: parseOptionalPositiveIntegerField(raw, 'legacy_cutover_ms'),
      recoveryFloorMs,
      coverageVerified,
      serverNowMs,
      updatedAtMs,
    };
  }

  if (switchMode === 'off' || stateMode === 'off') {
    throw new RetentionPolicyError(
      'retention_unavailable',
      'Retention policy state is misconfigured while active.',
    );
  }
  if (!coverageVerified) {
    throw new RetentionPolicyError(
      'coverage_unverified',
      'Retention event-index and replay coverage is not verified.',
    );
  }
  const retentionIntervalMs = requirePositiveIntegerField(raw, 'retention_interval_ms');
  const legacyCutoverMs = requirePositiveIntegerField(raw, 'legacy_cutover_ms');

  return {
    mode,
    switchMode,
    stateMode,
    policyRevision,
    retentionIntervalMs,
    legacyCutoverMs,
    recoveryFloorMs,
    coverageVerified: true,
    serverNowMs,
    updatedAtMs,
  };
}

/**
 * Wraps a raw `quota.get_retention_state()` reader with strict parsing, error
 * sanitization, and optional external policy-revision floor verification so a
 * rolled-back backup cannot silently lower `policy_revision`, disable expiry,
 * or lower `recovery_floor_ms`.
 */
export function createRetentionPolicyPort(
  readRaw: () => Promise<unknown>,
  options: CreateRetentionPolicyPortOptions = {},
): RetentionPolicyPort {
  const policyProtection = options.policyProtection;
  const defaultClock = options.clock ?? Date.now;
  return {
    async getRetentionState(readOptions?: RetentionPolicyReadOptions): Promise<RetentionState> {
      const clock = readOptions?.clock ?? defaultClock;
      let raw: unknown;
      try {
        raw = await readRaw();
      } catch {
        throw new RetentionPolicyError(
          'retention_unavailable',
          'Retention policy state is temporarily unavailable.',
        );
      }
      // Capture host time immediately after reading DB `server_now_ms` so
      // external S3/KMS latency is never counted as host-vs-DB clock skew.
      const observedHostNowMs = clock();
      assertNonNegativeSafeInteger(observedHostNowMs, 'observedHostNowMs');
      const state = parseRetentionStateRow(raw);
      if (policyProtection !== undefined) {
        let floor: number;
        try {
          floor = await policyProtection.readMinimumTrustedPolicyRevision(
            RETENTION_POLICY_CUSTODY_SCOPE,
          );
        } catch {
          throw new RetentionPolicyError(
            'retention_unavailable',
            'Externally protected retention policy floor is unavailable.',
          );
        }
        if (!Number.isSafeInteger(floor) || floor < 0) {
          throw new RetentionPolicyError(
            'retention_unavailable',
            'Externally protected retention policy floor is invalid.',
          );
        }
        if (floor > 0 && state.policyRevision < floor) {
          throw new RetentionPolicyError(
            'stale_retention_policy_floor',
            'Retention policy revision is below the externally protected trusted floor.',
          );
        }
      }
      return { ...state, observedHostNowMs };
    },
  };
}

const CLICKHOUSE_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u;

/**
 * Maximum representable ClickHouse `DateTime` second (2106-02-07 06:28:15 UTC).
 * The physical TTL ceiling clamps to this value so extreme `UInt64` millisecond
 * deadlines can never wrap `toUInt32` back toward 1970 and delete early.
 */
export const CLICKHOUSE_MAX_DATETIME_SECONDS = 4_294_967_295;

function assertClickHouseIdentifier(value: string, label: string): void {
  if (!CLICKHOUSE_IDENTIFIER_PATTERN.test(value)) {
    throw new RetentionPolicyError(
      'invalid_policy',
      `${label} must match ^[a-zA-Z_][a-zA-Z0-9_]{0,63}$.`,
    );
  }
}

/**
 * Builds the ClickHouse row-TTL expression for physical deletion.
 *
 * ClickHouse `TTL ... DELETE` requires a second-precision `DateTime`
 * expression, so the immutable millisecond deadline
 * (`admitted_at_ms > 0 ? admitted_at_ms : legacyCutoverMs` + interval) is
 * rounded up to the next whole second with overflow-free `UInt128` arithmetic
 * and clamped to `CLICKHOUSE_MAX_DATETIME_SECONDS`. Rounding up plus clamping
 * guarantees the physical deletion instant can never precede the
 * `CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE` deadline: at any second where the row
 * is eligible for physical deletion, `isLogicallyExpired` is already true.
 * UInt64 millisecond values cannot overflow UInt128 addition.
 */
export function buildClickHousePhysicalTtlExpression(policy: ActiveRetentionPolicy): string {
  assertPositiveSafeInteger(policy.retentionIntervalMs, 'retentionIntervalMs');
  assertPositiveSafeInteger(policy.legacyCutoverMs, 'legacyCutoverMs');
  return [
    'toDateTime(toUInt32(least(',
    'intDiv(',
    'toUInt128(if(admitted_at_ms > 0, admitted_at_ms, ',
    String(policy.legacyCutoverMs),
    ')) + toUInt128(',
    String(policy.retentionIntervalMs),
    ') + toUInt128(999), toUInt128(1000)',
    '), toUInt128(4294967295))), ',
    "'UTC')",
  ].join('');
}

export interface ClickHouseTtlTableTarget {
  readonly database?: string;
  readonly table?: string;
}

/**
 * Builds the exact `ALTER TABLE <db>.<table> MODIFY TTL <expr> DELETE`
 * statement for a reviewed active retention policy. Identifiers are strictly
 * validated, and the emitted statement never includes forced materialization
 * or final-merge optimization: physical deletion happens only during normal
 * ClickHouse merges.
 */
export function buildClickHouseModifyTtlSql(input: {
  readonly database?: string;
  readonly table?: string;
  readonly policy: ActiveRetentionPolicy;
}): string {
  const database = input.database ?? 'spectro';
  const table = input.table ?? 'events_v1';
  assertClickHouseIdentifier(database, 'database');
  assertClickHouseIdentifier(table, 'table');
  return `ALTER TABLE ${database}.${table} MODIFY TTL ${buildClickHousePhysicalTtlExpression(input.policy)} DELETE`;
}

/**
 * Builds the exact `ALTER TABLE <db>.<table> REMOVE TTL` statement that stops
 * future physical TTL deletion. Rows already reclaimed by TTL merges cannot be
 * restored by removing the TTL clause.
 */
export function buildClickHouseRemoveTtlSql(input?: ClickHouseTtlTableTarget): string {
  const database = input?.database ?? 'spectro';
  const table = input?.table ?? 'events_v1';
  assertClickHouseIdentifier(database, 'database');
  assertClickHouseIdentifier(table, 'table');
  return `ALTER TABLE ${database}.${table} REMOVE TTL`;
}

export const RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION = 1 as const;

export interface RetentionCheckpointReservationCount {
  readonly periodStart: number;
  readonly state: string;
  readonly count: number;
}

export interface RetentionCheckpointManifest {
  readonly schemaVersion: typeof RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION;
  readonly createdAtMs: number;
  readonly sourceRevision: string;
  readonly imageVersions: Readonly<Record<string, string>>;
  readonly migrationVersions: {
    readonly postgres: number;
    readonly clickHouse: number;
  };
  readonly quota: {
    readonly policyRevision: number;
    readonly reservationsByStateAndPeriod: readonly RetentionCheckpointReservationCount[];
  };
  readonly retention: {
    readonly mode: RetentionMode;
    readonly policyRevision: number;
    readonly retentionIntervalMs: number | null;
    readonly legacyCutoverMs: number | null;
    readonly coverageVerified: boolean;
  };
  readonly backupCutoffMs: number;
  readonly recoveryFloorMs: number;
  readonly minimumTrustedPolicyRevision: number;
  readonly jetstream: {
    readonly stream: string;
    readonly consumer: string;
    readonly streamStoredMessages: number;
    readonly streamBytes: number;
    readonly consumerPending: number;
    readonly consumerAckPending: number;
    readonly consumerDeliveredSequence: number;
    readonly consumerAcknowledgedSequence: number;
    readonly lostBytes: number;
  };
  readonly clickhouse: {
    readonly logicalFinalCount: number;
    readonly physicalRawCount: number;
    readonly activePartCount: number;
  };
  readonly eventIndex: {
    readonly totalIdentities: number;
    readonly totalLinks: number;
    readonly highWatermarkAdmittedAtMs: number;
    readonly replaySourcesCovered: readonly string[];
    readonly coverageAttested: boolean;
  };
  readonly custody: {
    readonly digestKeyVersions: readonly number[];
    readonly knownAnswerRefs: readonly string[];
    readonly externalFloorRef: string;
  };
  readonly protectedRefs: {
    readonly artifactLedgerRef: string;
    readonly alertLedgerRef: string;
  };
}

export interface RetentionCheckpointManifestInput {
  readonly createdAtMs?: number;
  readonly sourceRevision?: string;
  readonly imageVersions?: Readonly<Record<string, string>>;
  readonly migrationVersions?: {
    readonly postgres?: number;
    readonly clickHouse?: number;
  };
  readonly quota: {
    readonly policyRevision: number;
    readonly reservationsByStateAndPeriod: readonly RetentionCheckpointReservationCount[];
  };
  readonly retention: {
    readonly mode: RetentionMode;
    readonly policyRevision: number;
    readonly retentionIntervalMs: number | null;
    readonly legacyCutoverMs: number | null;
    readonly coverageVerified: boolean;
  };
  readonly backupCutoffMs: number;
  readonly recoveryFloorMs: number;
  readonly minimumTrustedPolicyRevision: number;
  readonly jetstream: {
    readonly stream: string;
    readonly consumer: string;
    readonly streamStoredMessages: number;
    readonly streamBytes: number;
    readonly consumerPending: number;
    readonly consumerAckPending: number;
    readonly consumerDeliveredSequence: number;
    readonly consumerAcknowledgedSequence: number;
    readonly lostBytes: number;
  };
  readonly clickhouse: {
    readonly logicalFinalCount: number;
    readonly physicalRawCount: number;
    readonly activePartCount: number;
  };
  readonly eventIndex: {
    readonly totalIdentities: number;
    readonly totalLinks: number;
    readonly highWatermarkAdmittedAtMs: number;
    readonly replaySourcesCovered: readonly string[];
    readonly coverageAttested: boolean;
  };
  readonly custody: {
    readonly digestKeyVersions: readonly number[];
    readonly knownAnswerRefs: readonly string[];
    readonly externalFloorRef: string;
  };
  readonly protectedRefs?: {
    readonly artifactLedgerRef?: string;
    readonly alertLedgerRef?: string;
  };
}

const MAX_MANIFEST_RESERVATION_ROWS = 10_000;
const MAX_MANIFEST_REFERENCE_LENGTH = 1_024;
const MAX_MANIFEST_IDENTIFIER_LENGTH = 256;
const MAX_MANIFEST_IMAGE_VERSIONS = 100;
const MAX_MANIFEST_REPLAY_SOURCES = 1_000;
const MAX_MANIFEST_DIGEST_KEY_VERSIONS = 64;
const MAX_MANIFEST_KNOWN_ANSWER_REFS = 64;

// Key names that would carry secret material. The manifest records
// references and versions only; these names are rejected at any nesting
// depth so a raw credential can never ride along in a checkpoint.
const FORBIDDEN_MANIFEST_KEY_PATTERN =
  /(password|passwd|secret|credential|token|private[_ -]?key|api[_ -]?key|access[_ -]?key|authorization|cookie)/iu;

// Value patterns that would leak raw SDK keys, PEM private keys, or AWS
// access key IDs even under a benign field name.
const FORBIDDEN_MANIFEST_VALUE_PATTERN =
  /^spk_[A-Za-z0-9_-]{8,}$|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b/u;

function manifestError(message: string): RetentionPolicyError {
  return new RetentionPolicyError('invalid_manifest', message);
}

function assertManifestObjectKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw manifestError(`${path} contains the forbidden key "${key}".`);
    }
    if (FORBIDDEN_MANIFEST_KEY_PATTERN.test(key)) {
      throw manifestError(`${path} contains a secret-like key name.`);
    }
    if (!allowed.has(key)) {
      throw manifestError(`${path} contains the unknown key "${key}".`);
    }
  }
}

function assertManifestReference(
  value: unknown,
  path: string,
  maxLength: number,
  allowEmpty = false,
): string {
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    (value.length === 0 && !allowEmpty)
  ) {
    throw manifestError(
      `${path} must be a ${allowEmpty ? '' : 'non-empty '}string of at most ${maxLength} characters.`,
    );
  }
  if (FORBIDDEN_MANIFEST_VALUE_PATTERN.test(value)) {
    throw manifestError(`${path} contains forbidden secret material.`);
  }
  return value;
}

function manifestNonNegativeInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw manifestError(`${path} must be a non-negative safe integer.`);
  }
  return value;
}

function manifestPositiveInt(value: unknown, path: string): number {
  const parsed = manifestNonNegativeInt(value, path);
  if (parsed === 0) {
    throw manifestError(`${path} must be a positive safe integer.`);
  }
  return parsed;
}

function manifestOptionalPositiveInt(value: unknown, path: string): number | null {
  if (value === null) return null;
  return manifestPositiveInt(value, path);
}

function manifestBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw manifestError(`${path} must be a boolean.`);
  }
  return value;
}

function parseManifestReservationRows(
  raw: unknown,
  path: string,
): RetentionCheckpointReservationCount[] {
  if (!Array.isArray(raw) || raw.length > MAX_MANIFEST_RESERVATION_ROWS) {
    throw manifestError(
      `${path} must be an array with at most ${MAX_MANIFEST_RESERVATION_ROWS} entries.`,
    );
  }
  return raw.map((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      throw manifestError(`${entryPath} must be an object.`);
    }
    assertManifestObjectKeys(entry, new Set(['periodStart', 'state', 'count']), entryPath);
    const state = assertManifestReference(entry.state, `${entryPath}.state`, 64);
    return {
      periodStart: manifestNonNegativeInt(entry.periodStart, `${entryPath}.periodStart`),
      state,
      count: manifestNonNegativeInt(entry.count, `${entryPath}.count`),
    };
  });
}

function parseManifestStringArray(
  raw: unknown,
  path: string,
  maxEntries: number,
  maxLength: number,
): string[] {
  if (!Array.isArray(raw) || raw.length > maxEntries) {
    throw manifestError(`${path} must be an array with at most ${maxEntries} entries.`);
  }
  return raw.map((entry, index) => assertManifestReference(entry, `${path}[${index}]`, maxLength));
}

function parseManifestImageVersions(raw: unknown, path: string): Record<string, string> {
  if (!isRecord(raw) || Object.keys(raw).length > MAX_MANIFEST_IMAGE_VERSIONS) {
    throw manifestError(
      `${path} must be an object with at most ${MAX_MANIFEST_IMAGE_VERSIONS} entries.`,
    );
  }
  const result: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw manifestError(`${path} contains the forbidden key "${key}".`);
    }
    if (FORBIDDEN_MANIFEST_KEY_PATTERN.test(key) || key.length > 128) {
      throw manifestError(`${path} contains an invalid key name.`);
    }
    result[key] = assertManifestReference(raw[key], `${path}.${key}`, 512);
  }
  return result;
}

function parseManifestSection<T>(
  raw: unknown,
  allowed: ReadonlySet<string>,
  path: string,
  parse: (record: Record<string, unknown>, sectionPath: string) => T,
): T {
  if (!isRecord(raw)) {
    throw manifestError(`${path} must be an object.`);
  }
  assertManifestObjectKeys(raw, allowed, path);
  return parse(raw, path);
}

function parseManifestRetentionSection(
  raw: unknown,
  path: string,
): RetentionCheckpointManifest['retention'] {
  return parseManifestSection(
    raw,
    new Set([
      'mode',
      'policyRevision',
      'retentionIntervalMs',
      'legacyCutoverMs',
      'coverageVerified',
    ]),
    path,
    (record, sectionPath) => {
      const mode = record.mode;
      if (typeof mode !== 'string' || !RETENTION_MODE_SET.has(mode)) {
        throw manifestError(`${sectionPath}.mode must be one of off, logical, physical.`);
      }
      const parsedMode = mode as RetentionMode;
      const retentionIntervalMs = manifestOptionalPositiveInt(
        record.retentionIntervalMs,
        `${sectionPath}.retentionIntervalMs`,
      );
      const legacyCutoverMs = manifestOptionalPositiveInt(
        record.legacyCutoverMs,
        `${sectionPath}.legacyCutoverMs`,
      );
      if (parsedMode === 'off') {
        if (retentionIntervalMs !== null || legacyCutoverMs !== null) {
          throw manifestError(
            `${sectionPath} must not carry interval or cutover while mode is off.`,
          );
        }
      } else if (retentionIntervalMs === null || legacyCutoverMs === null) {
        throw manifestError(
          `${sectionPath} requires retentionIntervalMs and legacyCutoverMs while active.`,
        );
      }
      return {
        mode: parsedMode,
        policyRevision: manifestPositiveInt(record.policyRevision, `${sectionPath}.policyRevision`),
        retentionIntervalMs,
        legacyCutoverMs,
        coverageVerified: manifestBoolean(
          record.coverageVerified,
          `${sectionPath}.coverageVerified`,
        ),
      };
    },
  );
}

/**
 * Builds a version-1 retention checkpoint manifest (plan Section 11.2) from
 * typed inputs, applying defaults for optional metadata, then strictly
 * validates the assembled record. Records only versions, counts, and
 * references — never raw keys, payloads, secrets, or expanded environment
 * files.
 */
export function buildRetentionCheckpointManifest(
  input: RetentionCheckpointManifestInput,
): RetentionCheckpointManifest {
  const raw: Record<string, unknown> = {
    schemaVersion: RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION,
    createdAtMs: input.createdAtMs ?? Date.now(),
    sourceRevision: input.sourceRevision ?? '',
    imageVersions: input.imageVersions ?? {},
    migrationVersions: {
      postgres: input.migrationVersions?.postgres ?? 0,
      clickHouse: input.migrationVersions?.clickHouse ?? 0,
    },
    quota: input.quota,
    retention: input.retention,
    backupCutoffMs: input.backupCutoffMs,
    recoveryFloorMs: input.recoveryFloorMs,
    minimumTrustedPolicyRevision: input.minimumTrustedPolicyRevision,
    jetstream: input.jetstream,
    clickhouse: input.clickhouse,
    eventIndex: input.eventIndex,
    custody: input.custody,
    protectedRefs: {
      artifactLedgerRef: input.protectedRefs?.artifactLedgerRef ?? '',
      alertLedgerRef: input.protectedRefs?.alertLedgerRef ?? '',
    },
  };
  return validateRetentionCheckpointManifest(raw);
}

/**
 * Strictly parses and validates a retention checkpoint manifest. Rejects
 * unknown keys at every nesting level, prototype-pollution keys, secret-like
 * key names, raw `spk_` tokens / PEM headers / AWS key IDs in strings,
 * inconsistent retention metadata, and a recovery floor below the recorded
 * backup cutoff.
 */
export function validateRetentionCheckpointManifest(raw: unknown): RetentionCheckpointManifest {
  if (!isRecord(raw)) {
    throw manifestError('Manifest must be an object.');
  }
  assertManifestObjectKeys(
    raw,
    new Set([
      'schemaVersion',
      'createdAtMs',
      'sourceRevision',
      'imageVersions',
      'migrationVersions',
      'quota',
      'retention',
      'backupCutoffMs',
      'recoveryFloorMs',
      'minimumTrustedPolicyRevision',
      'jetstream',
      'clickhouse',
      'eventIndex',
      'custody',
      'protectedRefs',
    ]),
    'manifest',
  );

  if (raw.schemaVersion !== RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION) {
    throw manifestError(
      `manifest.schemaVersion must be ${RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION}.`,
    );
  }
  const createdAtMs = manifestNonNegativeInt(raw.createdAtMs, 'manifest.createdAtMs');
  const sourceRevision = assertManifestReference(
    raw.sourceRevision,
    'manifest.sourceRevision',
    128,
    true,
  );
  const imageVersions = parseManifestImageVersions(raw.imageVersions, 'manifest.imageVersions');

  const migrationVersions = parseManifestSection(
    raw.migrationVersions,
    new Set(['postgres', 'clickHouse']),
    'manifest.migrationVersions',
    (record, sectionPath) => ({
      postgres: manifestNonNegativeInt(record.postgres, `${sectionPath}.postgres`),
      clickHouse: manifestNonNegativeInt(record.clickHouse, `${sectionPath}.clickHouse`),
    }),
  );

  const quota = parseManifestSection(
    raw.quota,
    new Set(['policyRevision', 'reservationsByStateAndPeriod']),
    'manifest.quota',
    (record, sectionPath) => ({
      policyRevision: manifestPositiveInt(record.policyRevision, `${sectionPath}.policyRevision`),
      reservationsByStateAndPeriod: parseManifestReservationRows(
        record.reservationsByStateAndPeriod,
        `${sectionPath}.reservationsByStateAndPeriod`,
      ),
    }),
  );

  const retention = parseManifestRetentionSection(raw.retention, 'manifest.retention');

  const backupCutoffMs = manifestNonNegativeInt(raw.backupCutoffMs, 'manifest.backupCutoffMs');
  const recoveryFloorMs = manifestNonNegativeInt(raw.recoveryFloorMs, 'manifest.recoveryFloorMs');
  if (recoveryFloorMs < backupCutoffMs) {
    throw manifestError('manifest.recoveryFloorMs must not be below manifest.backupCutoffMs.');
  }
  const minimumTrustedPolicyRevision = manifestPositiveInt(
    raw.minimumTrustedPolicyRevision,
    'manifest.minimumTrustedPolicyRevision',
  );

  const jetstream = parseManifestSection(
    raw.jetstream,
    new Set([
      'stream',
      'consumer',
      'streamStoredMessages',
      'streamBytes',
      'consumerPending',
      'consumerAckPending',
      'consumerDeliveredSequence',
      'consumerAcknowledgedSequence',
      'lostBytes',
    ]),
    'manifest.jetstream',
    (record, sectionPath) => ({
      stream: assertManifestReference(
        record.stream,
        `${sectionPath}.stream`,
        MAX_MANIFEST_IDENTIFIER_LENGTH,
      ),
      consumer: assertManifestReference(
        record.consumer,
        `${sectionPath}.consumer`,
        MAX_MANIFEST_IDENTIFIER_LENGTH,
      ),
      streamStoredMessages: manifestNonNegativeInt(
        record.streamStoredMessages,
        `${sectionPath}.streamStoredMessages`,
      ),
      streamBytes: manifestNonNegativeInt(record.streamBytes, `${sectionPath}.streamBytes`),
      consumerPending: manifestNonNegativeInt(
        record.consumerPending,
        `${sectionPath}.consumerPending`,
      ),
      consumerAckPending: manifestNonNegativeInt(
        record.consumerAckPending,
        `${sectionPath}.consumerAckPending`,
      ),
      consumerDeliveredSequence: manifestNonNegativeInt(
        record.consumerDeliveredSequence,
        `${sectionPath}.consumerDeliveredSequence`,
      ),
      consumerAcknowledgedSequence: manifestNonNegativeInt(
        record.consumerAcknowledgedSequence,
        `${sectionPath}.consumerAcknowledgedSequence`,
      ),
      lostBytes: manifestNonNegativeInt(record.lostBytes, `${sectionPath}.lostBytes`),
    }),
  );

  const clickhouse = parseManifestSection(
    raw.clickhouse,
    new Set(['logicalFinalCount', 'physicalRawCount', 'activePartCount']),
    'manifest.clickhouse',
    (record, sectionPath) => ({
      logicalFinalCount: manifestNonNegativeInt(
        record.logicalFinalCount,
        `${sectionPath}.logicalFinalCount`,
      ),
      physicalRawCount: manifestNonNegativeInt(
        record.physicalRawCount,
        `${sectionPath}.physicalRawCount`,
      ),
      activePartCount: manifestNonNegativeInt(
        record.activePartCount,
        `${sectionPath}.activePartCount`,
      ),
    }),
  );

  const eventIndex = parseManifestSection(
    raw.eventIndex,
    new Set([
      'totalIdentities',
      'totalLinks',
      'highWatermarkAdmittedAtMs',
      'replaySourcesCovered',
      'coverageAttested',
    ]),
    'manifest.eventIndex',
    (record, sectionPath) => ({
      totalIdentities: manifestNonNegativeInt(
        record.totalIdentities,
        `${sectionPath}.totalIdentities`,
      ),
      totalLinks: manifestNonNegativeInt(record.totalLinks, `${sectionPath}.totalLinks`),
      highWatermarkAdmittedAtMs: manifestNonNegativeInt(
        record.highWatermarkAdmittedAtMs,
        `${sectionPath}.highWatermarkAdmittedAtMs`,
      ),
      replaySourcesCovered: parseManifestStringArray(
        record.replaySourcesCovered,
        `${sectionPath}.replaySourcesCovered`,
        MAX_MANIFEST_REPLAY_SOURCES,
        MAX_MANIFEST_IDENTIFIER_LENGTH,
      ),
      coverageAttested: manifestBoolean(record.coverageAttested, `${sectionPath}.coverageAttested`),
    }),
  );

  const custody = parseManifestSection(
    raw.custody,
    new Set(['digestKeyVersions', 'knownAnswerRefs', 'externalFloorRef']),
    'manifest.custody',
    (record, sectionPath) => {
      if (
        !Array.isArray(record.digestKeyVersions) ||
        record.digestKeyVersions.length < 1 ||
        record.digestKeyVersions.length > MAX_MANIFEST_DIGEST_KEY_VERSIONS
      ) {
        throw manifestError(
          `${sectionPath}.digestKeyVersions must contain between 1 and ${MAX_MANIFEST_DIGEST_KEY_VERSIONS} versions.`,
        );
      }
      return {
        digestKeyVersions: record.digestKeyVersions.map((version, index) =>
          manifestPositiveInt(version, `${sectionPath}.digestKeyVersions[${index}]`),
        ),
        knownAnswerRefs: parseManifestStringArray(
          record.knownAnswerRefs,
          `${sectionPath}.knownAnswerRefs`,
          MAX_MANIFEST_KNOWN_ANSWER_REFS,
          MAX_MANIFEST_REFERENCE_LENGTH,
        ),
        externalFloorRef: assertManifestReference(
          record.externalFloorRef,
          `${sectionPath}.externalFloorRef`,
          MAX_MANIFEST_REFERENCE_LENGTH,
        ),
      };
    },
  );

  const protectedRefs = parseManifestSection(
    raw.protectedRefs,
    new Set(['artifactLedgerRef', 'alertLedgerRef']),
    'manifest.protectedRefs',
    (record, sectionPath) => ({
      artifactLedgerRef: assertManifestReference(
        record.artifactLedgerRef,
        `${sectionPath}.artifactLedgerRef`,
        MAX_MANIFEST_REFERENCE_LENGTH,
        true,
      ),
      alertLedgerRef: assertManifestReference(
        record.alertLedgerRef,
        `${sectionPath}.alertLedgerRef`,
        MAX_MANIFEST_REFERENCE_LENGTH,
        true,
      ),
    }),
  );

  return {
    schemaVersion: RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION,
    createdAtMs,
    sourceRevision,
    imageVersions,
    migrationVersions,
    quota,
    retention,
    backupCutoffMs,
    recoveryFloorMs,
    minimumTrustedPolicyRevision,
    jetstream,
    clickhouse,
    eventIndex,
    custody,
    protectedRefs,
  };
}
