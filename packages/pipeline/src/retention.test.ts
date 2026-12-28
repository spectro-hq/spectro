import { describe, expect, it, vi } from 'vitest';

import {
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
  DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS,
  RETENTION_POLICY_CUSTODY_SCOPE,
  RetentionPolicyError,
  buildClickHouseLogicalExpiryClause,
  createRetentionPolicyPort,
  effectiveTrustedNowMs,
  isLogicallyExpired,
  parseRetentionStateRow,
  resolveClickHouseLogicalExpiryClause,
  resolveTrustedProcessorNowMs,
  retentionAnchorMs,
  retentionDeadlineMs,
  type ActiveRetentionState,
  type InactiveRetentionState,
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
