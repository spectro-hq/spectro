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
 * Maximum millisecond deadline that a ClickHouse `DateTime` TTL can represent
 * exactly (`CLICKHOUSE_MAX_DATETIME_SECONDS * 1000`). Deadlines beyond it are
 * excluded from physical deletion entirely by the conditional TTL guard so a
 * clamped ceiling can never delete a still-unexpired row.
 */
export const CLICKHOUSE_MAX_DATETIME_MS = 4_294_967_295_000;

/** Matches the processor/operator clock-skew bound (0..60000 ms). */
export const MAX_PHYSICAL_TTL_CLOCK_SKEW_BUFFER_MS = 60_000;

export interface PhysicalTtlExpressionOptions {
  /**
   * Extra millisecond buffer added to the physical TTL deadline to absorb the
   * permitted ClickHouse-vs-PostgreSQL clock skew. With `skew = maxClockSkewMs`,
   * ClickHouse eligibility (`floor(chNow/1000) >= ceil((anchor + R + skew)/1000)`)
   * implies `chNow >= anchor + R + skew`, so the trusted PostgreSQL clock
   * satisfies `pgNow >= chNow - skew >= anchor + R` — i.e. logical expiry at the
   * trusted clock — across the ENTIRE permitted skew window. Defaults to `0`
   * for pure-parity callers.
   */
  readonly clockSkewBufferMs?: number;
}

/**
 * Builds the complete ClickHouse row-TTL clause for physical deletion:
 * `<expr> DELETE WHERE <deadline guard>`.
 *
 * ClickHouse `TTL ... DELETE` requires a second-precision `DateTime`
 * expression, so the buffered millisecond deadline
 * (`admitted_at_ms > 0 ? admitted_at_ms : legacyCutoverMs` + interval +
 * clockSkewBufferMs) is rounded up to the next whole second with overflow-free
 * `UInt128` arithmetic and clamped to `CLICKHOUSE_MAX_DATETIME_SECONDS`.
 *
 * The conditional `DELETE WHERE` guard additionally excludes every row whose
 * buffered deadline exceeds `CLICKHOUSE_MAX_DATETIME_MS` (the last
 * representable DateTime second): such rows can never become logically
 * expired at any time ClickHouse can express, so the clamped ceiling must
 * never be allowed to delete them early. Together with rounding up and the
 * skew buffer, physical eligibility always implies `isLogicallyExpired` at
 * the trusted clock — even for extreme UInt64 millisecond values, which
 * cannot overflow UInt128 addition.
 */
export function buildClickHousePhysicalTtlExpression(
  policy: ActiveRetentionPolicy,
  options: PhysicalTtlExpressionOptions = {},
): string {
  assertPositiveSafeInteger(policy.retentionIntervalMs, 'retentionIntervalMs');
  assertPositiveSafeInteger(policy.legacyCutoverMs, 'legacyCutoverMs');
  const clockSkewBufferMs = options.clockSkewBufferMs ?? 0;
  if (
    !Number.isSafeInteger(clockSkewBufferMs) ||
    clockSkewBufferMs < 0 ||
    clockSkewBufferMs > MAX_PHYSICAL_TTL_CLOCK_SKEW_BUFFER_MS
  ) {
    throw new RetentionPolicyError(
      'invalid_policy',
      `clockSkewBufferMs must be an integer between 0 and ${MAX_PHYSICAL_TTL_CLOCK_SKEW_BUFFER_MS}.`,
    );
  }
  const anchorMs = `if(admitted_at_ms > 0, admitted_at_ms, ${String(policy.legacyCutoverMs)})`;
  const intervalMs = String(policy.retentionIntervalMs);
  const skewMs = String(clockSkewBufferMs);
  const ceilSeconds = [
    'toDateTime(toUInt32(least(',
    'intDiv(',
    `toUInt128(${anchorMs}) + toUInt128(${intervalMs}) + toUInt128(${skewMs}) + toUInt128(999), toUInt128(1000)`,
    '), toUInt128(4294967295))), ',
    "'UTC')",
  ].join('');
  return `${ceilSeconds} DELETE WHERE (toUInt128(${anchorMs}) + toUInt128(${intervalMs}) + toUInt128(${skewMs})) <= toUInt128(4294967295000)`;
}

export interface ClickHouseTtlTableTarget {
  readonly database?: string;
  readonly table?: string;
}

/**
 * Builds the exact
 * `ALTER TABLE <db>.<table> MODIFY TTL <expr> DELETE WHERE <guard> SETTINGS materialize_ttl_after_modify = 0`
 * statement for a reviewed active retention policy. Identifiers are strictly
 * validated. The trailing setting disables ClickHouse's implicit
 * TTL-materialization mutation on MODIFY (on by default in 26.3.33.24), and
 * the emitted statement never includes forced materialization or final-merge
 * optimization: physical deletion happens only during normal ClickHouse
 * merges.
 */
export function buildClickHouseModifyTtlSql(input: {
  readonly database?: string;
  readonly table?: string;
  readonly policy: ActiveRetentionPolicy;
  readonly clockSkewBufferMs?: number;
}): string {
  const database = input.database ?? 'spectro';
  const table = input.table ?? 'events_v1';
  assertClickHouseIdentifier(database, 'database');
  assertClickHouseIdentifier(table, 'table');
  const expressionOptions =
    input.clockSkewBufferMs === undefined ? {} : { clockSkewBufferMs: input.clockSkewBufferMs };
  return `ALTER TABLE ${database}.${table} MODIFY TTL ${buildClickHousePhysicalTtlExpression(input.policy, expressionOptions)} SETTINGS materialize_ttl_after_modify = 0`;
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

export const RESERVATION_STATES = [
  'reserved',
  'publishing',
  'uncertain',
  'confirmed',
  'released',
] as const;
export type ReservationState = (typeof RESERVATION_STATES)[number];

const RESERVATION_STATE_SET = new Set<string>(RESERVATION_STATES);

/** UTC period start in ISO 8601 millisecond form, e.g. `2026-12-29T07:00:00.000Z`. */
const MANIFEST_PERIOD_START_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

/**
 * Rejects syntactically valid but nonexistent calendar dates (2026-13-01,
 * 2026-02-30) by round-tripping through `Date.UTC` and comparing every
 * component — not just the regex format.
 */
function isValidUtcPeriodStart(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/u.exec(value);
  if (match === null) return false;
  const [, year, month, day, hour, minute, second, millisecond] = match;
  const parsed = new Date(
    Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      Number(millisecond),
    ),
  );
  return (
    parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() === Number(month) - 1 &&
    parsed.getUTCDate() === Number(day) &&
    parsed.getUTCHours() === Number(hour) &&
    parsed.getUTCMinutes() === Number(minute) &&
    parsed.getUTCSeconds() === Number(second) &&
    parsed.getUTCMilliseconds() === Number(millisecond)
  );
}

export interface RetentionCheckpointReservationCount {
  readonly periodStart: string;
  readonly state: ReservationState;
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
    readonly streamLastSequence: number;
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
    /** Version-keyed known-answer references (one per digest key version). */
    readonly knownAnswerRefs: Readonly<Record<string, string>>;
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
    readonly streamLastSequence: number;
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
    /** Version-keyed known-answer references (one per digest key version). */
    readonly knownAnswerRefs: Readonly<Record<string, string>>;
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

// Key-name screening uses bounded word-segment matching instead of naive
// substrings so benign names like `tokenizer` pass while `apiKey`,
// `access_token`, `secret`, `password`, `authorization`, `cookie`,
// `private_key`, `payload`, and `traits` are rejected at any nesting depth.
const FORBIDDEN_MANIFEST_KEY_SEGMENTS = new Set([
  'password',
  'passwd',
  'secret',
  'secrets',
  'token',
  'tokens',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'cookies',
  'payload',
  'payloads',
  'trait',
  'traits',
]);

const FORBIDDEN_MANIFEST_KEY_COMPOUND =
  /privatekey|apikey|accesskey|accesstoken|secretkey|secretaccess|sessiontoken|authtoken/u;

function isForbiddenManifestKeyName(key: string): boolean {
  const segments = key
    .split(/[_\-. ]+/u)
    .flatMap((part) =>
      part
        .replaceAll(/([a-z0-9])([A-Z])/gu, '$1 $2')
        .toLowerCase()
        .split(' '),
    )
    .filter((segment) => segment.length > 0);
  if (segments.some((segment) => FORBIDDEN_MANIFEST_KEY_SEGMENTS.has(segment))) {
    return true;
  }
  const normalized = key.toLowerCase().replaceAll(/[_\-. ]+/gu, '');
  return FORBIDDEN_MANIFEST_KEY_COMPOUND.test(normalized);
}

// Value patterns that would leak raw SDK keys (embedded or standalone),
// PEM private keys, AWS access key IDs, credential-bearing URLs, or
// secret-carrying query parameters (case-insensitive) even under a benign
// field name.
const FORBIDDEN_MANIFEST_VALUE_PATTERN =
  /spk_[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:AKIA|ASIA)[0-9A-Z]{16}|\/\/[^/\s:@]+:[^/\s@]+@|[?&](password|passwd|secret|token|access_token|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|authorization|cookie)=[^&\s]+/iu;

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
    if (isForbiddenManifestKeyName(key)) {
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
    const state = entry.state;
    if (typeof state !== 'string' || !RESERVATION_STATE_SET.has(state)) {
      throw manifestError(`${entryPath}.state must be one of ${RESERVATION_STATES.join(', ')}.`);
    }
    const periodStart = entry.periodStart;
    if (
      typeof periodStart !== 'string' ||
      !MANIFEST_PERIOD_START_PATTERN.test(periodStart) ||
      !isValidUtcPeriodStart(periodStart)
    ) {
      throw manifestError(
        `${entryPath}.periodStart must be a real ISO 8601 UTC calendar date like 2026-12-29T07:00:00.000Z.`,
      );
    }
    return {
      periodStart,
      state: state as ReservationState,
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
    // Dynamic keys (service names) are scanned for embedded secret material
    // exactly like string values.
    if (
      isForbiddenManifestKeyName(key) ||
      FORBIDDEN_MANIFEST_VALUE_PATTERN.test(key) ||
      key.length > 128
    ) {
      throw manifestError(`${path} contains an invalid key name.`);
    }
    result[key] = assertManifestReference(raw[key], `${path}.${key}`, 512);
  }
  return result;
}

function parseManifestReferenceMap(
  raw: unknown,
  path: string,
  maxEntries: number,
): Record<string, string> {
  if (!isRecord(raw) || Object.keys(raw).length > maxEntries) {
    throw manifestError(`${path} must be an object with at most ${maxEntries} entries.`);
  }
  const result: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw manifestError(`${path} contains the forbidden key "${key}".`);
    }
    if (isForbiddenManifestKeyName(key) || !/^\d+$/u.test(key)) {
      throw manifestError(`${path} keys must be decimal digest key versions.`);
    }
    result[key] = assertManifestReference(
      raw[key],
      `${path}.${key}`,
      MAX_MANIFEST_REFERENCE_LENGTH,
    );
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
 * typed inputs, applying defaults for optional metadata, then strictly parses
 * the assembled record. Records only versions, counts, and references —
 * never raw keys, payloads, secrets, or expanded environment files. Recovery
 * readiness is asserted separately by
 * `assertRetentionCheckpointReadyForRecovery` / `validateRetentionCheckpointManifest`.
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
  return parseRetentionCheckpointManifest(raw);
}

/**
 * Strictly parses a retention checkpoint manifest as a descriptive snapshot.
 * Rejects unknown keys at every nesting level, prototype-pollution keys,
 * secret-like key names, raw `spk_` tokens / PEM headers / AWS key IDs /
 * credential-bearing URLs in strings, inconsistent retention metadata,
 * reservation states outside the strict allowlist, and a recovery floor
 * below the recorded backup cutoff.
 */
export function parseRetentionCheckpointManifest(raw: unknown): RetentionCheckpointManifest {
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
      'streamLastSequence',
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
      streamLastSequence: manifestNonNegativeInt(
        record.streamLastSequence,
        `${sectionPath}.streamLastSequence`,
      ),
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
        knownAnswerRefs: parseManifestReferenceMap(
          record.knownAnswerRefs,
          `${sectionPath}.knownAnswerRefs`,
          MAX_MANIFEST_KNOWN_ANSWER_REFS,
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

/**
 * Asserts that a parsed checkpoint manifest carries complete recovery
 * evidence (plan Sections 11.2/11.3): source/image and migration provenance,
 * protected ledger references, version-specific known-answer references for
 * every digest key version, verified coverage while retention is active,
 * attested replay sources, a retention policy revision at or above the
 * minimum trusted revision, and JetStream admission high-watermarks.
 */
export function assertRetentionCheckpointReadyForRecovery(
  manifest: RetentionCheckpointManifest,
): void {
  if (manifest.sourceRevision.length === 0) {
    throw manifestError('Recovery requires a non-empty sourceRevision.');
  }
  if (Object.keys(manifest.imageVersions).length === 0) {
    throw manifestError('Recovery requires at least one recorded image version.');
  }
  if (manifest.migrationVersions.postgres === 0 || manifest.migrationVersions.clickHouse === 0) {
    throw manifestError('Recovery requires recorded PostgreSQL and ClickHouse migration versions.');
  }
  if (
    manifest.protectedRefs.artifactLedgerRef.length === 0 ||
    manifest.protectedRefs.alertLedgerRef.length === 0
  ) {
    throw manifestError('Recovery requires protected artifact and alert ledger references.');
  }
  if (manifest.retention.policyRevision < manifest.minimumTrustedPolicyRevision) {
    throw manifestError(
      'Recovery requires a retention policy revision at or above the minimum trusted revision.',
    );
  }
  if (manifest.retention.mode !== 'off' && !manifest.retention.coverageVerified) {
    throw manifestError('Recovery requires verified coverage while retention is active.');
  }
  // Coverage attestation is required for recovery readiness regardless of
  // mode: an unattested checkpoint cannot establish the replay-source floor.
  if (!manifest.eventIndex.coverageAttested) {
    throw manifestError('Recovery requires attested event-index and replay coverage.');
  }
  if (manifest.eventIndex.replaySourcesCovered.length === 0) {
    throw manifestError('Recovery requires at least one attested replay source.');
  }
  for (const version of manifest.custody.digestKeyVersions) {
    if (manifest.custody.knownAnswerRefs[String(version)] === undefined) {
      throw manifestError(
        `Recovery requires a known-answer reference for digest key version ${version}.`,
      );
    }
  }
}

/**
 * Strictly parses a retention checkpoint manifest and asserts it carries
 * complete recovery evidence. Use `parseRetentionCheckpointManifest` for
 * descriptive snapshot parsing and `buildRetentionCheckpointManifest` for
 * typed assembly without readiness requirements.
 */
export function validateRetentionCheckpointManifest(raw: unknown): RetentionCheckpointManifest {
  const manifest = parseRetentionCheckpointManifest(raw);
  assertRetentionCheckpointReadyForRecovery(manifest);
  return manifest;
}
