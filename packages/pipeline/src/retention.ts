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
