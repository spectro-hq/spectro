import { describe, expect, it, vi } from 'vitest';

import {
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
  CLICKHOUSE_MAX_DATETIME_MS,
  CLICKHOUSE_MAX_DATETIME_SECONDS,
  DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS,
  RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION,
  RETENTION_POLICY_CUSTODY_SCOPE,
  RetentionPolicyError,
  assertRetentionCheckpointReadyForRecovery,
  buildClickHouseLogicalExpiryClause,
  buildClickHouseModifyTtlSql,
  buildClickHousePhysicalTtlExpression,
  buildClickHouseRemoveTtlSql,
  buildRetentionCheckpointManifest,
  createRetentionPolicyPort,
  effectiveTrustedNowMs,
  isLogicallyExpired,
  parseRetentionCheckpointManifest,
  parseRetentionStateRow,
  resolveClickHouseLogicalExpiryClause,
  resolveTrustedProcessorNowMs,
  retentionAnchorMs,
  retentionDeadlineMs,
  validateRetentionCheckpointManifest,
  type ActiveRetentionPolicy,
  type ActiveRetentionState,
  type InactiveRetentionState,
  type RetentionCheckpointManifest,
  type RetentionCheckpointManifestInput,
} from './retention.js';

const CUTOVER = 1_790_000_000_000;
const INTERVAL = 30 * 24 * 60 * 60 * 1_000;

const activeState: ActiveRetentionState = {
  mode: 'logical',
  switchMode: 'logical',
  stateMode: 'logical',
  policyRevision: 2,
  retentionIntervalMs: INTERVAL,
  legacyCutoverMs: CUTOVER,
  recoveryFloorMs: CUTOVER + 10_000,
  coverageVerified: true,
  serverNowMs: CUTOVER + 5_000,
  updatedAtMs: CUTOVER + 5_000,
};

const offState: InactiveRetentionState = {
  mode: 'off',
  switchMode: 'off',
  stateMode: 'off',
  policyRevision: 1,
  retentionIntervalMs: null,
  legacyCutoverMs: null,
  recoveryFloorMs: 0,
  coverageVerified: false,
  serverNowMs: CUTOVER,
  updatedAtMs: CUTOVER,
};

function evalClickHousePredicate(
  admittedAtMs: bigint,
  params: {
    readonly retentionLegacyCutoverMs: string;
    readonly retentionIntervalMs: string;
    readonly retentionTrustedNowMs: string;
  },
): boolean {
  const trusted = BigInt(params.retentionTrustedNowMs);
  const interval = BigInt(params.retentionIntervalMs);
  const cutover = BigInt(params.retentionLegacyCutoverMs);
  const anchor = admittedAtMs > 0n ? admittedAtMs : cutover;
  return trusted < interval || anchor > trusted - interval;
}

describe('retention pure expiry contract', () => {
  it('anchors strictly to positive admittedAtMs or fixed legacyCutoverMs without mutating zero', () => {
    expect(retentionAnchorMs(0, CUTOVER)).toBe(CUTOVER);
    expect(retentionAnchorMs(CUTOVER + 500, CUTOVER)).toBe(CUTOVER + 500);
    expect(retentionAnchorMs(CUTOVER - 9_999, CUTOVER)).toBe(CUTOVER - 9_999);
    expect(retentionAnchorMs(1, CUTOVER)).toBe(1);
  });

  it('evaluates exact boundaries (deadline - 1, deadline, deadline + 1) for positive and legacy zero', () => {
    const policy = { retentionIntervalMs: INTERVAL, legacyCutoverMs: CUTOVER };

    const positiveAdmitted = CUTOVER + 123_456;
    const positiveDeadline = positiveAdmitted + INTERVAL;
    expect(retentionDeadlineMs(positiveAdmitted, policy)).toBe(positiveDeadline);
    expect(isLogicallyExpired(positiveAdmitted, policy, positiveDeadline - 1)).toBe(false);
    expect(isLogicallyExpired(positiveAdmitted, policy, positiveDeadline)).toBe(true);
    expect(isLogicallyExpired(positiveAdmitted, policy, positiveDeadline + 1)).toBe(true);

    const legacyDeadline = CUTOVER + INTERVAL;
    expect(retentionDeadlineMs(0, policy)).toBe(legacyDeadline);
    expect(isLogicallyExpired(0, policy, legacyDeadline - 1)).toBe(false);
    expect(isLogicallyExpired(0, policy, legacyDeadline)).toBe(true);
    expect(isLogicallyExpired(0, policy, legacyDeadline + 1)).toBe(true);
  });

  it('uses overflow-free subtraction near MAX_SAFE_INTEGER and when trustedNow < interval', () => {
    const policy = {
      retentionIntervalMs: 1_000,
      legacyCutoverMs: Number.MAX_SAFE_INTEGER - 5,
    };
    expect(isLogicallyExpired(Number.MAX_SAFE_INTEGER - 1, policy, Number.MAX_SAFE_INTEGER)).toBe(
      false,
    );
    expect(
      isLogicallyExpired(Number.MAX_SAFE_INTEGER - 1_000, policy, Number.MAX_SAFE_INTEGER),
    ).toBe(true);
    expect(isLogicallyExpired(0, policy, Number.MAX_SAFE_INTEGER)).toBe(false);
    // trustedNow < interval never expires anything.
    expect(isLogicallyExpired(1, { retentionIntervalMs: 1_000, legacyCutoverMs: 1 }, 999)).toBe(
      false,
    );
    expect(isLogicallyExpired(1, { retentionIntervalMs: 1_000, legacyCutoverMs: 1 }, 1_000)).toBe(
      false,
    );
    expect(isLogicallyExpired(1, { retentionIntervalMs: 1_000, legacyCutoverMs: 1 }, 1_001)).toBe(
      true,
    );

    const highClause = buildClickHouseLogicalExpiryClause(
      {
        ...activeState,
        retentionIntervalMs: 1_000,
        legacyCutoverMs: Number.MAX_SAFE_INTEGER - 5,
        recoveryFloorMs: 0,
      },
      Number.MAX_SAFE_INTEGER,
    );
    expect(highClause?.sql).toBe(CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE);
    for (const admitted of [
      0,
      Number.MAX_SAFE_INTEGER - 1_001,
      Number.MAX_SAFE_INTEGER - 1_000,
      Number.MAX_SAFE_INTEGER - 999,
      Number.MAX_SAFE_INTEGER - 1,
    ]) {
      expect(evalClickHousePredicate(BigInt(admitted), highClause!.parameters)).toBe(
        !isLogicallyExpired(admitted, policy, highClause!.trustedNowMs),
      );
    }
  });

  it('computes monotonic trusted now and validates host clock skew against database time', () => {
    expect(effectiveTrustedNowMs(1_000, 2_000)).toBe(2_000);
    expect(effectiveTrustedNowMs(3_000, 2_000)).toBe(3_000);
    expect(effectiveTrustedNowMs(2_000, 2_000)).toBe(2_000);

    expect(DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS).toBe(5_000);
    expect(
      resolveTrustedProcessorNowMs({
        hostNowMs: CUTOVER + 5_000,
        trustedDbNowMs: CUTOVER,
        recoveryFloorMs: 0,
      }),
    ).toBe(CUTOVER + 5_000);
    expect(() =>
      resolveTrustedProcessorNowMs({
        hostNowMs: CUTOVER + 5_001,
        trustedDbNowMs: CUTOVER,
        recoveryFloorMs: 0,
      }),
    ).toThrow(RetentionPolicyError);
    expect(() =>
      resolveTrustedProcessorNowMs({
        hostNowMs: CUTOVER + 5_001,
        trustedDbNowMs: CUTOVER,
        recoveryFloorMs: 0,
      }),
    ).toThrow(/ahead of trusted database time/u);
    // Host clock behind DB or recovery floor safely clamps up.
    expect(
      resolveTrustedProcessorNowMs({
        hostNowMs: CUTOVER - 10_000,
        trustedDbNowMs: CUTOVER,
        recoveryFloorMs: CUTOVER + 2_000,
      }),
    ).toBe(CUTOVER + 2_000);
  });

  it('fails closed on invalid timestamps, policies, or safe-integer deadline overflow', () => {
    expect(() => retentionAnchorMs(-1, CUTOVER)).toThrow(RetentionPolicyError);
    expect(() => retentionAnchorMs(Number.NaN, CUTOVER)).toThrow(RetentionPolicyError);
    expect(() => retentionAnchorMs(1.5, CUTOVER)).toThrow(RetentionPolicyError);
    expect(() => retentionAnchorMs(0, 0)).toThrow(RetentionPolicyError);
    expect(() =>
      retentionDeadlineMs(Number.MAX_SAFE_INTEGER, {
        retentionIntervalMs: 1,
        legacyCutoverMs: CUTOVER,
      }),
    ).toThrow(RetentionPolicyError);
    expect(() => effectiveTrustedNowMs(-5, 0)).toThrow(RetentionPolicyError);
    expect(() => effectiveTrustedNowMs(0, -1)).toThrow(RetentionPolicyError);
  });

  it('builds parameterized ClickHouse expiry predicate matching isLogicallyExpired exactly', async () => {
    expect(buildClickHouseLogicalExpiryClause(offState, CUTOVER + INTERVAL * 2)).toBeUndefined();
    expect(await resolveClickHouseLogicalExpiryClause(undefined, CUTOVER)).toBeUndefined();

    const serverBehindFloor = CUTOVER - 500;
    const clause = buildClickHouseLogicalExpiryClause(activeState, serverBehindFloor);
    expect(clause).toEqual({
      sql: CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
      parameters: {
        retentionLegacyCutoverMs: String(CUTOVER),
        retentionIntervalMs: String(INTERVAL),
        retentionTrustedNowMs: String(activeState.recoveryFloorMs),
      },
      trustedNowMs: activeState.recoveryFloorMs,
    });

    const samples = [
      0,
      1,
      CUTOVER - 1,
      CUTOVER,
      CUTOVER + 1,
      activeState.recoveryFloorMs - INTERVAL - 1,
      activeState.recoveryFloorMs - INTERVAL,
      activeState.recoveryFloorMs - INTERVAL + 1,
    ];
    for (const admitted of samples) {
      expect(evalClickHousePredicate(BigInt(admitted), clause!.parameters)).toBe(
        !isLogicallyExpired(admitted, activeState, clause!.trustedNowMs),
      );
    }
  });

  it('parses valid retention rows and fails closed on unverified coverage, misconfiguration, or malformed payloads', () => {
    expect(
      parseRetentionStateRow({
        status: 'ok',
        policy_revision: 1,
        switch_mode: 'off',
        state_mode: 'off',
        mode: 'off',
        retention_interval_ms: null,
        legacy_cutover_ms: null,
        recovery_floor_ms: 0,
        coverage_verified: false,
        server_now_ms: CUTOVER,
        updated_at_ms: CUTOVER,
      }),
    ).toEqual(offState);

    expect(
      parseRetentionStateRow({
        status: 'ok',
        policy_revision: 2,
        switch_mode: 'logical',
        state_mode: 'logical',
        mode: 'logical',
        retention_interval_ms: INTERVAL,
        legacy_cutover_ms: CUTOVER,
        recovery_floor_ms: CUTOVER + 10_000,
        coverage_verified: true,
        server_now_ms: CUTOVER + 5_000,
        updated_at_ms: CUTOVER + 5_000,
      }),
    ).toEqual(activeState);

    expect(() =>
      parseRetentionStateRow({
        status: 'ok',
        policy_revision: 2,
        switch_mode: 'logical',
        state_mode: 'logical',
        mode: 'logical',
        retention_interval_ms: INTERVAL,
        legacy_cutover_ms: CUTOVER,
        recovery_floor_ms: 0,
        coverage_verified: false,
        server_now_ms: CUTOVER,
        updated_at_ms: CUTOVER,
      }),
    ).toThrow(/not verified/u);

    for (const bad of [
      null,
      [],
      { status: 'retention_unavailable' },
      { status: 'unknown' },
      {
        status: 'ok',
        policy_revision: 1,
        switch_mode: 'logical',
        state_mode: 'off',
        mode: 'off',
        retention_interval_ms: null,
        legacy_cutover_ms: null,
        recovery_floor_ms: 0,
        coverage_verified: true,
        server_now_ms: CUTOVER,
        updated_at_ms: CUTOVER,
      },
      {
        status: 'ok',
        policy_revision: 1,
        switch_mode: 'logical',
        state_mode: 'logical',
        mode: 'logical',
        retention_interval_ms: null,
        legacy_cutover_ms: CUTOVER,
        recovery_floor_ms: 0,
        coverage_verified: true,
        server_now_ms: CUTOVER,
        updated_at_ms: CUTOVER,
      },
      {
        status: 'ok',
        policy_revision: 0,
        switch_mode: 'off',
        state_mode: 'off',
        mode: 'off',
        retention_interval_ms: null,
        legacy_cutover_ms: null,
        recovery_floor_ms: 0,
        coverage_verified: false,
        server_now_ms: CUTOVER,
        updated_at_ms: CUTOVER,
      },
      {
        status: 'ok',
        policy_revision: 1,
        switch_mode: 'off',
        state_mode: 'off',
        mode: 'off',
        retention_interval_ms: null,
        legacy_cutover_ms: null,
        recovery_floor_ms: 0,
        coverage_verified: 'yes',
        server_now_ms: CUTOVER,
        updated_at_ms: CUTOVER,
      },
      {
        status: 'ok',
        policy_revision: 1,
        switch_mode: 'off',
        state_mode: 'off',
        mode: 'off',
        retention_interval_ms: null,
        legacy_cutover_ms: null,
        recovery_floor_ms: 0,
        coverage_verified: false,
        updated_at_ms: CUTOVER,
      },
    ]) {
      expect(() => parseRetentionStateRow(bad)).toThrow(RetentionPolicyError);
    }
  });

  it('sanitizes lookup errors and enforces external custody policy revision floor even when mode is off', async () => {
    const outagePort = createRetentionPolicyPort(
      vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('secret-db-password')),
    );
    await expect(outagePort.getRetentionState()).rejects.toMatchObject({
      code: 'retention_unavailable',
    });

    const staleOffRaw = {
      status: 'ok',
      policy_revision: 1,
      switch_mode: 'off',
      state_mode: 'off',
      mode: 'off',
      retention_interval_ms: null,
      legacy_cutover_ms: null,
      recovery_floor_ms: 0,
      coverage_verified: false,
      server_now_ms: CUTOVER,
      updated_at_ms: CUTOVER,
    };
    const readFloor = vi.fn<() => Promise<number>>().mockResolvedValue(3);
    const stalePort = createRetentionPolicyPort(async () => staleOffRaw, {
      policyProtection: {
        target: 'aws-kms+object-lock-s3',
        readMinimumTrustedPolicyRevision: readFloor,
        readCheckpointDigest: async () => undefined,
      },
    });
    await expect(stalePort.getRetentionState()).rejects.toMatchObject({
      code: 'stale_retention_policy_floor',
    });
    expect(readFloor).toHaveBeenCalledWith(RETENTION_POLICY_CUSTODY_SCOPE);

    readFloor.mockRejectedValueOnce(new Error('s3 timeout'));
    await expect(stalePort.getRetentionState()).rejects.toMatchObject({
      code: 'retention_unavailable',
    });

    readFloor.mockResolvedValueOnce(1);
    await expect(stalePort.getRetentionState()).resolves.toMatchObject(offState);
  });

  it('captures host clock before external S3/KMS latency so maxClockSkewMs=0 succeeds (P2)', async () => {
    const dbNowMs = CUTOVER + 50_000;
    let hostClockMs = dbNowMs;
    const rawActive = {
      status: 'ok',
      policy_revision: 2,
      switch_mode: 'logical',
      state_mode: 'logical',
      mode: 'logical',
      retention_interval_ms: INTERVAL,
      legacy_cutover_ms: CUTOVER,
      recovery_floor_ms: 0,
      coverage_verified: true,
      server_now_ms: dbNowMs,
      updated_at_ms: CUTOVER,
    };
    const port = createRetentionPolicyPort(async () => rawActive, {
      clock: () => hostClockMs,
      policyProtection: {
        target: 'aws-kms+object-lock-s3',
        readMinimumTrustedPolicyRevision: async () => {
          // Simulate 250ms of external S3/KMS latency before returning the floor.
          await new Promise<void>((resolvePromise) => {
            setTimeout(resolvePromise, 5);
          });
          hostClockMs += 250;
          return 2;
        },
        readCheckpointDigest: async () => undefined,
      },
    });
    const state = await port.getRetentionState();
    expect(state.observedHostNowMs).toBe(dbNowMs);
    expect(
      resolveTrustedProcessorNowMs({
        hostNowMs: state.observedHostNowMs!,
        trustedDbNowMs: state.serverNowMs,
        recoveryFloorMs: state.recoveryFloorMs,
        maxClockSkewMs: 0,
      }),
    ).toBe(dbNowMs);
  });
});
/**
 * BigInt mirror of the ClickHouse TTL deadline: the immutable anchor plus the
 * retention interval, computed without JS safe-integer limits.
 */
function physicalTtlDeadlineBigInt(admittedAtMs: number, policy: ActiveRetentionPolicy): bigint {
  const anchor = BigInt(admittedAtMs > 0 ? admittedAtMs : policy.legacyCutoverMs);
  return anchor + BigInt(policy.retentionIntervalMs);
}

const CLICKHOUSE_MAX_DATETIME_MS_BIGINT = BigInt(CLICKHOUSE_MAX_DATETIME_MS);

/**
 * JavaScript mirror of the ClickHouse TTL clause: ceiling whole seconds of
 * `anchor + R` via overflow-free BigInt arithmetic, clamped to the maximum
 * representable DateTime second, and excluded entirely (conditional
 * `DELETE WHERE` guard) when the deadline lies beyond the DateTime horizon.
 */
function physicalTtlCeilSeconds(
  admittedAtMs: number,
  policy: ActiveRetentionPolicy,
  clockSkewBufferMs = 0,
): number {
  const numerator =
    physicalTtlDeadlineBigInt(admittedAtMs, policy) + BigInt(clockSkewBufferMs) + 999n;
  const ceil = numerator / 1000n;
  const clamped = ceil > 4294967295n ? 4294967295n : ceil;
  return Number(clamped);
}

/**
 * ClickHouse compares its own wall clock (`chNowMs`) in whole DateTime
 * seconds against the buffered TTL.
 */
function isPhysicallyEligible(
  admittedAtMs: number,
  policy: ActiveRetentionPolicy,
  chNowMs: number,
  clockSkewBufferMs = 0,
): boolean {
  if (
    physicalTtlDeadlineBigInt(admittedAtMs, policy) + BigInt(clockSkewBufferMs) >
    CLICKHOUSE_MAX_DATETIME_MS_BIGINT
  ) {
    return false;
  }
  return (
    Math.floor(chNowMs / 1000) >= physicalTtlCeilSeconds(admittedAtMs, policy, clockSkewBufferMs)
  );
}

function makeManifestInput(
  overrides: Partial<RetentionCheckpointManifestInput> = {},
): RetentionCheckpointManifestInput {
  return {
    createdAtMs: CUTOVER,
    sourceRevision: 'feat/pr8-manifest-fixture',
    imageVersions: { api: 'sha256:aaa', processor: 'sha256:bbb' },
    migrationVersions: { postgres: 16, clickHouse: 7 },
    quota: {
      policyRevision: 3,
      reservationsByStateAndPeriod: [
        { periodStart: '2026-09-22T00:00:00.000Z', state: 'confirmed', count: 2 },
        { periodStart: '2026-09-22T00:00:00.000Z', state: 'uncertain', count: 1 },
      ],
    },
    retention: {
      mode: 'logical',
      policyRevision: 4,
      retentionIntervalMs: INTERVAL,
      legacyCutoverMs: CUTOVER,
      coverageVerified: true,
    },
    backupCutoffMs: CUTOVER + INTERVAL,
    recoveryFloorMs: CUTOVER + INTERVAL + 1,
    minimumTrustedPolicyRevision: 3,
    jetstream: {
      stream: 'SPECTRO_ADMITTED',
      consumer: 'spectro-processor',
      streamStoredMessages: 7,
      streamBytes: 12_345,
      streamLastSequence: 7,
      consumerPending: 1,
      consumerAckPending: 1,
      consumerDeliveredSequence: 7,
      consumerAcknowledgedSequence: 6,
      lostBytes: 0,
    },
    clickhouse: { logicalFinalCount: 5, physicalRawCount: 6, activePartCount: 2 },
    eventIndex: {
      totalIdentities: 5,
      totalLinks: 5,
      highWatermarkAdmittedAtMs: CUTOVER + 500,
      replaySourcesCovered: ['jetstream:SPECTRO_ADMITTED', 'clickhouse:spectro.events_v1'],
      coverageAttested: true,
    },
    custody: {
      digestKeyVersions: [1, 2],
      knownAnswerRefs: {
        1: 's3://spectro-custody/kats/kat-v1.json',
        2: 's3://spectro-custody/kats/kat-v2.json',
      },
      externalFloorRef: 's3://spectro-custody/retention/policy-floor-v4.json',
    },
    protectedRefs: {
      artifactLedgerRef: 'pg://spectro/error_symbolication_decisions',
      alertLedgerRef: 'pg://spectro/alert_deliveries',
    },
    ...overrides,
  };
}

describe('ClickHouse physical TTL expression and DDL builders', () => {
  it('emits the exact guarded ceiling clause over the logical-expiry anchor', () => {
    expect(
      buildClickHousePhysicalTtlExpression({
        retentionIntervalMs: 1_000,
        legacyCutoverMs: CUTOVER,
      }),
    ).toBe(
      `toDateTime(toUInt32(least(intDiv(toUInt128(if(admitted_at_ms > 0, admitted_at_ms, ${CUTOVER})) + toUInt128(1000) + toUInt128(0) + toUInt128(999), toUInt128(1000)), toUInt128(4294967295))), 'UTC') DELETE WHERE (toUInt128(if(admitted_at_ms > 0, admitted_at_ms, ${CUTOVER})) + toUInt128(1000) + toUInt128(0)) <= toUInt128(4294967295000)`,
    );
  });

  it('never deletes before logical expiry at anchor + R = 1000ms (ceil 1s)', () => {
    const policy = { retentionIntervalMs: 500, legacyCutoverMs: CUTOVER };
    // anchor = 500 (positive admitted_at_ms), deadline = 1000, ceil = 1s.
    expect(physicalTtlCeilSeconds(500, policy)).toBe(1);
    expect(isPhysicallyEligible(500, policy, 999)).toBe(false);
    expect(isLogicallyExpired(500, policy, 999)).toBe(false);
    expect(isPhysicallyEligible(500, policy, 1_000)).toBe(true);
    expect(isLogicallyExpired(500, policy, 1_000)).toBe(true);

    // Legacy zero: anchor = legacyCutoverMs = 500, identical boundaries.
    const legacyPolicy = { retentionIntervalMs: 500, legacyCutoverMs: 500 };
    expect(physicalTtlCeilSeconds(0, legacyPolicy)).toBe(1);
    expect(isPhysicallyEligible(0, legacyPolicy, 999)).toBe(false);
    expect(isLogicallyExpired(0, legacyPolicy, 999)).toBe(false);
    expect(isPhysicallyEligible(0, legacyPolicy, 1_000)).toBe(true);
    expect(isLogicallyExpired(0, legacyPolicy, 1_000)).toBe(true);
  });

  it('lags logical expiry at anchor + R = 1001ms (ceil 2s) and catches up at 2000ms', () => {
    const policy = { retentionIntervalMs: 501, legacyCutoverMs: CUTOVER };
    // anchor = 500, deadline = 1001, ceil = 2s.
    expect(physicalTtlCeilSeconds(500, policy)).toBe(2);
    expect(isPhysicallyEligible(500, policy, 1_001)).toBe(false);
    expect(isLogicallyExpired(500, policy, 1_001)).toBe(true);
    expect(isPhysicallyEligible(500, policy, 2_000)).toBe(true);
    expect(isLogicallyExpired(500, policy, 2_000)).toBe(true);
  });

  it('buffers permitted ClickHouse clock skew so physical deletion never precedes logical expiry', () => {
    // Exact integer-second deadline at 1000ms; the ClickHouse clock runs
    // 3000ms ahead of the trusted PostgreSQL clock (within a 5000ms skew).
    const policy = { retentionIntervalMs: 500, legacyCutoverMs: CUTOVER }; // anchor 500, D = 1000
    const skew = 5_000;
    // One millisecond before the deadline (pgNow = 999): without a buffer
    // ClickHouse would already be eligible at chNow = 3999 (floor(3) >= ceil(1))
    // — a premature deletion, because the trusted clock is NOT expired.
    expect(isPhysicallyEligible(500, policy, 3_999)).toBe(true);
    expect(isLogicallyExpired(500, policy, 3_999 - 3_000)).toBe(false);
    // With the buffer, ClickHouse is NOT eligible until pgNow >= D.
    expect(isPhysicallyEligible(500, policy, 3_999, skew)).toBe(false);
    // At pgNow = 6000 (chNow = 9000): logically expired AND physically eligible.
    expect(isLogicallyExpired(500, policy, 6_000)).toBe(true);
    expect(isPhysicallyEligible(500, policy, 9_000, skew)).toBe(true);

    // Universal implication across the permitted skew window: eligibility at
    // the ClickHouse clock implies logical expiry at the trusted clock.
    const policies: readonly ActiveRetentionPolicy[] = [
      { retentionIntervalMs: 1, legacyCutoverMs: CUTOVER },
      { retentionIntervalMs: 500, legacyCutoverMs: CUTOVER },
      { retentionIntervalMs: INTERVAL, legacyCutoverMs: CUTOVER },
      { retentionIntervalMs: 501, legacyCutoverMs: 500 },
    ];
    for (const gridPolicy of policies) {
      for (const admitted of [0, 1, 500, CUTOVER, CUTOVER + 500]) {
        for (const pgNow of [0, 500, 1_000, CUTOVER, CUTOVER + INTERVAL]) {
          const chNow = pgNow + 3_000;
          const eligible = isPhysicallyEligible(admitted, gridPolicy, chNow, skew);
          const expired = isLogicallyExpired(admitted, gridPolicy, pgNow);
          expect(!eligible || expired).toBe(true);
        }
      }
    }

    // The buffered guard excludes rows whose buffered deadline exceeds the
    // DateTime horizon, and the emitted SQL carries the buffer in both the
    // ceiling and the guard.
    const extreme = { retentionIntervalMs: 1, legacyCutoverMs: CUTOVER };
    expect(
      isPhysicallyEligible(CLICKHOUSE_MAX_DATETIME_MS, extreme, CLICKHOUSE_MAX_DATETIME_MS, 1),
    ).toBe(false);
    const sql = buildClickHousePhysicalTtlExpression(policy, { clockSkewBufferMs: skew });
    expect(sql).toContain('+ toUInt128(5000) + toUInt128(999)');
    expect(sql).toContain('+ toUInt128(500) + toUInt128(5000)) <= toUInt128(4294967295000)');

    // Invalid buffers are rejected.
    expect(() => buildClickHousePhysicalTtlExpression(policy, { clockSkewBufferMs: -1 })).toThrow(
      RetentionPolicyError,
    );
    expect(() =>
      buildClickHousePhysicalTtlExpression(policy, { clockSkewBufferMs: 60_001 }),
    ).toThrow(RetentionPolicyError);
    expect(() => buildClickHousePhysicalTtlExpression(policy, { clockSkewBufferMs: 1.5 })).toThrow(
      RetentionPolicyError,
    );
  });

  it('maintains physicalEligible => isLogicallyExpired across boundary grids', () => {
    const policies: readonly ActiveRetentionPolicy[] = [
      { retentionIntervalMs: 1, legacyCutoverMs: CUTOVER },
      { retentionIntervalMs: 500, legacyCutoverMs: CUTOVER },
      { retentionIntervalMs: 1_000, legacyCutoverMs: CUTOVER },
      { retentionIntervalMs: INTERVAL, legacyCutoverMs: CUTOVER },
      { retentionIntervalMs: 501, legacyCutoverMs: 500 },
    ];
    const admittedValues = [0, 1, 500, 1_001, CUTOVER - 1, CUTOVER, CUTOVER + 500];
    for (const policy of policies) {
      for (const admitted of admittedValues) {
        const deadline = retentionDeadlineMs(admitted, policy);
        for (const delta of [-2, -1, 0, 1, 2, 999, 1_000, 1_001]) {
          const nowMs = deadline + delta;
          if (nowMs < 0) continue;
          // Physical eligibility implies logical expiry (never delete early).
          const physicallyEligible = isPhysicallyEligible(admitted, policy, nowMs);
          const logicallyExpired = isLogicallyExpired(admitted, policy, nowMs);
          expect(!physicallyEligible || logicallyExpired).toBe(true);
        }
        // At the exact second boundary `ceil * 1000` the two predicates agree
        // whenever the deadline is representable; beyond the DateTime horizon
        // the guard keeps the row physically present while logical expiry
        // still applies after the deadline.
        const ceilMs = physicalTtlCeilSeconds(admitted, policy) * 1_000;
        const withinHorizon =
          physicalTtlDeadlineBigInt(admitted, policy) <= CLICKHOUSE_MAX_DATETIME_MS_BIGINT;
        expect(isPhysicallyEligible(admitted, policy, ceilMs)).toBe(
          withinHorizon ? isLogicallyExpired(admitted, policy, ceilMs) : false,
        );
      }
    }
  });

  it('guards unrepresentable deadlines instead of clamping them into deletion', () => {
    expect(CLICKHOUSE_MAX_DATETIME_SECONDS).toBe(4_294_967_295);
    expect(CLICKHOUSE_MAX_DATETIME_MS).toBe(4_294_967_295_000);
    const policy = { retentionIntervalMs: 1, legacyCutoverMs: CUTOVER };

    // Number.MAX_SAFE_INTEGER ms is ~9e12 seconds: beyond the DateTime ceiling.
    expect(physicalTtlDeadlineBigInt(Number.MAX_SAFE_INTEGER, policy)).toBe(9_007_199_254_740_992n);
    expect(physicalTtlDeadlineBigInt(Number.MAX_SAFE_INTEGER, policy)).toBeGreaterThan(
      CLICKHOUSE_MAX_DATETIME_MS_BIGINT,
    );
    // The guard never deletes such rows, at any representable time.
    expect(isPhysicallyEligible(Number.MAX_SAFE_INTEGER, policy, 1)).toBe(false);
    expect(isPhysicallyEligible(Number.MAX_SAFE_INTEGER, policy, CLICKHOUSE_MAX_DATETIME_MS)).toBe(
      false,
    );

    // Exact reviewer probe: deadline = 4294967295000 + 1 is unrepresentable.
    const probePolicy = { retentionIntervalMs: 1, legacyCutoverMs: CUTOVER };
    expect(physicalTtlDeadlineBigInt(4_294_967_295_000, probePolicy)).toBe(4_294_967_295_001n);
    expect(isPhysicallyEligible(4_294_967_295_000, probePolicy, 4_294_967_295_000)).toBe(false);
    expect(isLogicallyExpired(4_294_967_295_000, probePolicy, 4_294_967_295_000)).toBe(false);
    // At the final DateTime second the row is logically expired but the guard
    // still holds it physically: physical lag, never physical lead.
    expect(isPhysicallyEligible(4_294_967_295_000, probePolicy, 4_294_967_295_000)).toBe(false);

    // One millisecond inside the horizon is still representable and deletes
    // exactly at the ceiling second.
    const edgePolicy = { retentionIntervalMs: 1, legacyCutoverMs: CUTOVER };
    expect(physicalTtlDeadlineBigInt(4_294_967_294_999, edgePolicy)).toBe(4_294_967_295_000n);
    expect(isPhysicallyEligible(4_294_967_294_999, edgePolicy, 4_294_967_295_000)).toBe(true);
    expect(isLogicallyExpired(4_294_967_294_999, edgePolicy, 4_294_967_295_000)).toBe(true);

    // UInt64-max extremes (BigInt-only: beyond JS safe integers): the guard
    // excludes the row while logical expiry cannot have occurred.
    const uint64Max = 18_446_744_073_709_551_615n;
    const extremeDeadline = uint64Max + 1n; // 2^64, representable in UInt128
    expect(extremeDeadline).toBeGreaterThan(CLICKHOUSE_MAX_DATETIME_MS_BIGINT);
    const anchorUInt64Max = uint64Max;
    expect(anchorUInt64Max <= uint64Max - 1n).toBe(false); // not logically expired at max now

    const sql = buildClickHousePhysicalTtlExpression({
      retentionIntervalMs: 1,
      legacyCutoverMs: Number.MAX_SAFE_INTEGER,
    });
    expect(sql).toContain('DELETE WHERE (toUInt128(if(admitted_at_ms > 0, admitted_at_ms, ');
    expect(sql).toContain(') + toUInt128(1) + toUInt128(0)) <= toUInt128(4294967295000)');
    expect(sql).toContain('least(');
    expect(sql).toContain('toUInt128(4294967295)');
  });

  it('fails closed on invalid policy values for the physical TTL expression', () => {
    expect(() =>
      buildClickHousePhysicalTtlExpression({ retentionIntervalMs: 0, legacyCutoverMs: CUTOVER }),
    ).toThrow(RetentionPolicyError);
    expect(() =>
      buildClickHousePhysicalTtlExpression({ retentionIntervalMs: -1, legacyCutoverMs: CUTOVER }),
    ).toThrow(RetentionPolicyError);
    expect(() =>
      buildClickHousePhysicalTtlExpression({ retentionIntervalMs: 1.5, legacyCutoverMs: CUTOVER }),
    ).toThrow(RetentionPolicyError);
    expect(() =>
      buildClickHousePhysicalTtlExpression({ retentionIntervalMs: 1_000, legacyCutoverMs: 0 }),
    ).toThrow(RetentionPolicyError);
    expect(() =>
      buildClickHousePhysicalTtlExpression({ retentionIntervalMs: 1_000, legacyCutoverMs: -5 }),
    ).toThrow(RetentionPolicyError);
  });

  it('builds exact MODIFY TTL and REMOVE TTL statements without forced merges', () => {
    const policy = { retentionIntervalMs: 1_000, legacyCutoverMs: CUTOVER };
    expect(buildClickHouseModifyTtlSql({ policy })).toBe(
      `ALTER TABLE spectro.events_v1 MODIFY TTL ${buildClickHousePhysicalTtlExpression(policy)} SETTINGS materialize_ttl_after_modify = 0`,
    );
    expect(
      buildClickHouseModifyTtlSql({
        database: 'analytics',
        table: 'events_pr8',
        policy: { retentionIntervalMs: INTERVAL, legacyCutoverMs: CUTOVER },
      }),
    ).toBe(
      `ALTER TABLE analytics.events_pr8 MODIFY TTL ${buildClickHousePhysicalTtlExpression({ retentionIntervalMs: INTERVAL, legacyCutoverMs: CUTOVER })} SETTINGS materialize_ttl_after_modify = 0`,
    );
    expect(buildClickHouseRemoveTtlSql()).toBe('ALTER TABLE spectro.events_v1 REMOVE TTL');
    expect(buildClickHouseRemoveTtlSql({ database: 'analytics', table: 'events_pr8' })).toBe(
      'ALTER TABLE analytics.events_pr8 REMOVE TTL',
    );
    expect(buildClickHouseModifyTtlSql({ policy, clockSkewBufferMs: 5_000 })).toBe(
      `ALTER TABLE spectro.events_v1 MODIFY TTL ${buildClickHousePhysicalTtlExpression(policy, { clockSkewBufferMs: 5_000 })} SETTINGS materialize_ttl_after_modify = 0`,
    );
    for (const sql of [
      buildClickHouseModifyTtlSql({ policy }),
      buildClickHouseModifyTtlSql({ table: 'events_pr8', policy }),
      buildClickHouseRemoveTtlSql(),
    ]) {
      expect(sql).not.toMatch(/MATERIALIZE/u);
      expect(sql).not.toMatch(/OPTIMIZE/u);
    }
    expect(buildClickHouseModifyTtlSql({ policy })).toContain(
      'SETTINGS materialize_ttl_after_modify = 0',
    );
  });

  it('rejects injected or malformed ClickHouse identifiers', () => {
    const policy = { retentionIntervalMs: 1_000, legacyCutoverMs: CUTOVER };
    for (const database of [
      'spectro; DROP TABLE events_v1',
      'spectro`',
      'spect-ro',
      'spectro db',
      '9spectro',
      '',
      's'.repeat(65),
    ]) {
      expect(() => buildClickHouseModifyTtlSql({ database, policy })).toThrow(RetentionPolicyError);
      expect(() => buildClickHouseRemoveTtlSql({ database })).toThrow(RetentionPolicyError);
    }
    for (const table of [
      'events_v1; DROP TABLE other',
      'events_v1"',
      'events-v1',
      '1events',
      '',
      'e'.repeat(65),
    ]) {
      expect(() => buildClickHouseModifyTtlSql({ table, policy })).toThrow(RetentionPolicyError);
      expect(() => buildClickHouseRemoveTtlSql({ table })).toThrow(RetentionPolicyError);
    }
  });
});

describe('retention checkpoint manifest (Section 11.2)', () => {
  it('builds a version-1 manifest and round-trips strict validation', () => {
    const built = buildRetentionCheckpointManifest(makeManifestInput());
    expect(built.schemaVersion).toBe(RETENTION_CHECKPOINT_MANIFEST_SCHEMA_VERSION);
    expect(built.createdAtMs).toBe(CUTOVER);
    expect(built.quota.policyRevision).toBe(3);
    expect(built.retention.mode).toBe('logical');
    expect(built.jetstream.streamStoredMessages).toBe(7);
    expect(built.jetstream.streamLastSequence).toBe(7);
    expect(validateRetentionCheckpointManifest(built)).toEqual(built);
  });

  it('applies defaults for optional checkpoint metadata at the descriptive parse level', () => {
    const input = makeManifestInput();
    const built = buildRetentionCheckpointManifest({
      quota: input.quota,
      retention: input.retention,
      backupCutoffMs: input.backupCutoffMs,
      recoveryFloorMs: input.recoveryFloorMs,
      minimumTrustedPolicyRevision: input.minimumTrustedPolicyRevision,
      jetstream: input.jetstream,
      clickhouse: input.clickhouse,
      eventIndex: input.eventIndex,
      custody: input.custody,
    });
    expect(built.sourceRevision).toBe('');
    expect(built.imageVersions).toEqual({});
    expect(built.migrationVersions).toEqual({ postgres: 0, clickHouse: 0 });
    expect(built.protectedRefs).toEqual({ artifactLedgerRef: '', alertLedgerRef: '' });
    expect(Number.isSafeInteger(built.createdAtMs) && built.createdAtMs > 0).toBe(true);
    // Descriptive parsing accepts the incomplete snapshot...
    expect(parseRetentionCheckpointManifest(built)).toEqual(built);
    // ...while recovery-readiness validation rejects it.
    expect(() => validateRetentionCheckpointManifest(built)).toThrow(RetentionPolicyError);
    expect(() => assertRetentionCheckpointReadyForRecovery(built)).toThrow(/sourceRevision/u);
  });

  it('rejects unknown keys and prototype-pollution keys at any nesting depth', () => {
    const valid = buildRetentionCheckpointManifest(makeManifestInput());
    expect(() => parseRetentionCheckpointManifest({ ...valid, extraTopLevel: 1 })).toThrow(
      /unknown key/u,
    );
    expect(() =>
      parseRetentionCheckpointManifest({ ...valid, quota: { ...valid.quota, extra: 1 } }),
    ).toThrow(/unknown key/u);
    expect(() =>
      parseRetentionCheckpointManifest({ ...valid, jetstream: { ...valid.jetstream, extra: 1 } }),
    ).toThrow(/unknown key/u);
    expect(() =>
      parseRetentionCheckpointManifest({ ...valid, jetstream: { ...valid.jetstream } }),
    ).not.toThrow();
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        jetstream: {
          ...valid.jetstream,
          ...(JSON.parse(`{"streamLastSequence": 9, "extra": 1}`) as object),
        },
      }),
    ).toThrow(/unknown key/u);
    for (const polluted of [
      JSON.parse(`{"__proto__": {"polluted": true}}`),
      JSON.parse(`{"constructor": {"prototype": true}}`),
      JSON.parse(`{"prototype": true}`),
    ]) {
      expect(() => parseRetentionCheckpointManifest({ ...valid, ...(polluted as object) })).toThrow(
        /forbidden key/u,
      );
    }
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          ...(JSON.parse(`{"__proto__": {"polluted": true}}`) as object),
        },
      }),
    ).toThrow(/forbidden key/u);
  });

  it('rejects secret-like key names and raw secret material in values', () => {
    const valid = buildRetentionCheckpointManifest(makeManifestInput());
    expect(() => parseRetentionCheckpointManifest({ ...valid, password: 'hunter2' })).toThrow(
      /secret-like key/u,
    );
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: { ...valid.custody, awsSecretAccessKey: 'x' },
      }),
    ).toThrow(/secret-like key/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        imageVersions: { ...valid.imageVersions, apiKey: 'sha256:x' },
      }),
    ).toThrow(/invalid key name/u);
    // Benign names are allowed by the segment matcher.
    expect(
      parseRetentionCheckpointManifest({
        ...valid,
        imageVersions: { ...valid.imageVersions, tokenizer: 'sha256:ok' },
      }),
    ).toMatchObject({ imageVersions: { tokenizer: 'sha256:ok' } });
    // Dynamic keys (service names) are scanned for embedded secret material.
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        imageVersions: { ...valid.imageVersions, spk_pr8leak00000000000000000000: 'sha256:x' },
      }),
    ).toThrow(/invalid key name/u);
    // Secret-carrying query parameters are rejected case-insensitively.
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          externalFloorRef: 'https://example.test/floor.json?access_token=example',
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          externalFloorRef: 'https://example.test/floor.json?X-Amz-Signature=example',
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          externalFloorRef: 'https://example.test/floor.json?x-amz-credential=example',
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: { ...valid.custody, externalFloorRef: 'spk_pr8rawkey0000000000000000000' },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          externalFloorRef: 'archive:prefix-spk_pr8rawkey0000000000000000000-embedded',
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          knownAnswerRefs: {
            ...valid.custody.knownAnswerRefs,
            2: '-----BEGIN RSA PRIVATE KEY-----',
          },
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        protectedRefs: {
          ...valid.protectedRefs,
          artifactLedgerRef: 'bucket/AKIAIOSFODNN7EXAMPLE',
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        protectedRefs: {
          ...valid.protectedRefs,
          artifactLedgerRef: 'bucket/prefix_AKIAIOSFODNN7EXAMPLE',
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        imageVersions: {
          ...valid.imageVersions,
          prefix_AKIAIOSFODNN7EXAMPLE: 'sha256:x',
        },
      }),
    ).toThrow(/invalid key name/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          externalFloorRef: 'https://operator:secretpw@example.test/floor.json',
        },
      }),
    ).toThrow(/forbidden secret material/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: {
          ...valid.custody,
          externalFloorRef: 'https://example.test/floor.json?token=abc123',
        },
      }),
    ).toThrow(/forbidden secret material/u);
  });

  it('rejects inconsistent recovery floor below backup cutoff and invalid retention shapes', () => {
    const valid = buildRetentionCheckpointManifest(makeManifestInput());
    expect(() =>
      parseRetentionCheckpointManifest({ ...valid, recoveryFloorMs: valid.backupCutoffMs - 1 }),
    ).toThrow(/recoveryFloorMs/u);
    expect(() =>
      buildRetentionCheckpointManifest(
        makeManifestInput({
          recoveryFloorMs: CUTOVER + INTERVAL,
          backupCutoffMs: CUTOVER + INTERVAL + 1,
        }),
      ),
    ).toThrow(RetentionPolicyError);
    expect(() =>
      buildRetentionCheckpointManifest(
        makeManifestInput({
          retention: { ...makeManifestInput().retention, retentionIntervalMs: null },
        }),
      ),
    ).toThrow(/retentionIntervalMs/u);
    expect(() =>
      buildRetentionCheckpointManifest(
        makeManifestInput({
          retention: {
            ...makeManifestInput().retention,
            mode: 'off',
            retentionIntervalMs: INTERVAL,
          },
        }),
      ),
    ).toThrow(/while mode is off/u);
    expect(
      buildRetentionCheckpointManifest(
        makeManifestInput({
          retention: {
            mode: 'off',
            policyRevision: 1,
            retentionIntervalMs: null,
            legacyCutoverMs: null,
            coverageVerified: false,
          },
        }),
      ),
    ).toEqual(
      expect.objectContaining({
        retention: expect.objectContaining({
          mode: 'off',
          retentionIntervalMs: null,
          legacyCutoverMs: null,
        }),
      }),
    );
  });

  it('rejects malformed counters, unbounded arrays, and invalid custody versions', () => {
    const input = makeManifestInput();
    const valid = buildRetentionCheckpointManifest(input);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        quota: {
          ...valid.quota,
          reservationsByStateAndPeriod: [
            { periodStart: '2026-09-22T00:00:00.000Z', state: 'dangling', count: 1 },
          ],
        },
      }),
    ).toThrow(/must be one of/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        quota: {
          ...valid.quota,
          reservationsByStateAndPeriod: [
            { periodStart: '2026-09-22 00:00:00', state: 'confirmed', count: 1 },
          ],
        },
      }),
    ).toThrow(/real ISO 8601 UTC calendar date/u);
    // Syntactically valid but nonexistent calendar dates are rejected too.
    for (const badPeriod of ['2026-13-01T00:00:00.000Z', '2026-02-30T00:00:00.000Z']) {
      expect(() =>
        parseRetentionCheckpointManifest({
          ...valid,
          quota: {
            ...valid.quota,
            reservationsByStateAndPeriod: [
              { periodStart: badPeriod, state: 'confirmed', count: 1 },
            ],
          },
        }),
      ).toThrow(/real ISO 8601 UTC calendar date/u);
    }
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        quota: {
          ...valid.quota,
          reservationsByStateAndPeriod: [
            { periodStart: '2026-02-28T00:00:00.000Z', state: 'confirmed', count: 1 },
          ],
        },
      }),
    ).not.toThrow();
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        jetstream: { ...valid.jetstream, lostBytes: -1 },
      }),
    ).toThrow(/lostBytes/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: { ...valid.custody, digestKeyVersions: [] },
      }),
    ).toThrow(/digestKeyVersions/u);
    expect(() =>
      parseRetentionCheckpointManifest({
        ...valid,
        custody: { ...valid.custody, digestKeyVersions: [1, 0] },
      }),
    ).toThrow(/positive/u);
    expect(() =>
      buildRetentionCheckpointManifest(
        makeManifestInput({
          quota: {
            policyRevision: 3,
            reservationsByStateAndPeriod: Array.from({ length: 10_001 }, (_, index) => ({
              periodStart: '2026-09-22T00:00:00.000Z',
              state: 'confirmed' as const,
              count: 1 + (index % 3),
            })),
          },
        }),
      ),
    ).toThrow(/at most/u);
  });

  it('separates descriptive parsing from recovery-readiness validation', () => {
    const input = makeManifestInput();
    const ready = buildRetentionCheckpointManifest(input);
    expect(assertRetentionCheckpointReadyForRecovery(ready)).toBeUndefined();
    expect(validateRetentionCheckpointManifest(ready)).toEqual(ready);

    // Readiness is per-evidence: each gap fails independently.
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({ ...ready, sourceRevision: '' }),
    ).toThrow(/sourceRevision/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({ ...ready, imageVersions: {} }),
    ).toThrow(/image version/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        migrationVersions: { postgres: 0, clickHouse: 7 },
      }),
    ).toThrow(/migration versions/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        protectedRefs: { artifactLedgerRef: '', alertLedgerRef: '' },
      }),
    ).toThrow(/protected artifact and alert ledger/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        custody: {
          ...ready.custody,
          knownAnswerRefs: { 1: 's3://spectro-custody/kats/kat-v1.json' },
        },
      }),
    ).toThrow(/digest key version 2/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        retention: { ...ready.retention, coverageVerified: false },
      }),
    ).toThrow(/verified coverage/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        eventIndex: { ...ready.eventIndex, replaySourcesCovered: [] },
      }),
    ).toThrow(/attested replay source/u);
    // coverageAttested = false fails recovery readiness unconditionally, even
    // when retention is off.
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        eventIndex: { ...ready.eventIndex, coverageAttested: false, replaySourcesCovered: [] },
      }),
    ).toThrow(/attested event-index/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        retention: { ...ready.retention, mode: 'off' },
        eventIndex: { ...ready.eventIndex, coverageAttested: false, replaySourcesCovered: [] },
      }),
    ).toThrow(/attested event-index/u);
    expect(() =>
      assertRetentionCheckpointReadyForRecovery({
        ...ready,
        retention: { ...ready.retention, policyRevision: 2 },
      }),
    ).toThrow(/minimum trusted revision/u);

    // Descriptive parsing accepts the same gaps as a snapshot.
    expect(parseRetentionCheckpointManifest({ ...ready, sourceRevision: '' })).toMatchObject({
      sourceRevision: '',
    });
  });

  it('validates a fully populated manifest type through build + validate', () => {
    const manifest: RetentionCheckpointManifest =
      buildRetentionCheckpointManifest(makeManifestInput());
    const typed: RetentionCheckpointManifest = validateRetentionCheckpointManifest(manifest);
    expect(typed).toEqual(manifest);
    expect(typed.custody.digestKeyVersions).toEqual([1, 2]);
    expect(typed.custody.knownAnswerRefs).toEqual({
      1: 's3://spectro-custody/kats/kat-v1.json',
      2: 's3://spectro-custody/kats/kat-v2.json',
    });
    expect(typed.eventIndex.replaySourcesCovered).toHaveLength(2);
    expect(typed.imageVersions).toEqual({ api: 'sha256:aaa', processor: 'sha256:bbb' });
    expect(typed.quota.reservationsByStateAndPeriod).toHaveLength(2);
    expect(typed.quota.reservationsByStateAndPeriod[0]?.periodStart).toBe(
      '2026-09-22T00:00:00.000Z',
    );
  });
});
