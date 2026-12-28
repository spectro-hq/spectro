import { createHmac } from 'node:crypto';

import {
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  RETENTION_POLICY_CUSTODY_SCOPE,
  RetentionPolicyError,
  createManagedQuotaCustody,
  encodeQuotaPolicyProtectionPayload,
  knownAnswerInputForVersion,
  prepareKmsMacMessage,
  type ActiveRetentionState,
  type InactiveRetentionState,
  type RetentionPolicyPort,
} from '@spectro/pipeline';
import type { Sql } from 'postgres';
import { describe, expect, it, vi } from 'vitest';

import { AlertDeliveryWorker, type AlertMetricsClient } from './alert-worker.js';
import {
  PostgresProcessorRetentionPolicyRepository,
  verifyProcessorRetentionClockSkew,
  verifyProcessorRetentionPrivileges,
} from './retention.js';

const CUTOVER = 1_790_000_000_000;
const INTERVAL = 30 * 24 * 60 * 60 * 1_000;
const MOCK_KMS_KEY_ID =
  'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111';
const MOCK_KMS_SECRET = Buffer.from('processor-retention-mock-kms-key-v1-0123456789');
const MOCK_KAT_HEX = createHmac('sha256', MOCK_KMS_SECRET)
  .update(prepareKmsMacMessage(knownAnswerInputForVersion(1)))
  .digest('hex');

const activeState: ActiveRetentionState = {
  mode: 'logical',
  switchMode: 'logical',
  stateMode: 'logical',
  policyRevision: 2,
  retentionIntervalMs: INTERVAL,
  legacyCutoverMs: CUTOVER,
  recoveryFloorMs: CUTOVER + 120_000,
  coverageVerified: true,
  serverNowMs: CUTOVER + 110_000,
  updatedAtMs: CUTOVER,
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

function createMockCustodyFetch(floorProvider: () => number | 'outage') {
  return vi.fn<typeof fetch>(async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const headers = new Headers(init?.headers);
    const kmsTarget = headers.get('x-amz-target');
    const bodyText =
      init?.body instanceof Uint8Array
        ? Buffer.from(init.body).toString('utf8')
        : typeof init?.body === 'string'
          ? init.body
          : '';

    if (kmsTarget !== null) {
      const payload = JSON.parse(bodyText) as { Message?: string; Mac?: string; KeyId?: string };
      const message = Buffer.from(payload.Message ?? '', 'base64');
      const expected = createHmac('sha256', MOCK_KMS_SECRET).update(message).digest();
      if (kmsTarget === 'TrentService.GenerateMac') {
        return new Response(
          JSON.stringify({
            KeyId: payload.KeyId,
            Mac: expected.toString('base64'),
            MacAlgorithm: 'HMAC_SHA_256',
          }),
          { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
        );
      }
      const provided = Buffer.from(payload.Mac ?? '', 'base64');
      if (provided.byteLength !== expected.byteLength || !provided.equals(expected)) {
        return new Response(JSON.stringify({ __type: 'KMSInvalidMacException' }), {
          status: 400,
          headers: { 'x-amzn-errortype': 'KMSInvalidMacException' },
        });
      }
      return new Response(
        JSON.stringify({ KeyId: payload.KeyId, MacAlgorithm: 'HMAC_SHA_256', MacValid: true }),
        { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
      );
    }

    const floor = floorProvider();
    if (floor === 'outage') {
      return new Response('s3 unavailable', { status: 503 });
    }
    if (url.searchParams.has('object-lock')) {
      return new Response(
        '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>',
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }
    if (url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      return new Response(
        `<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>${prefix}</Key><VersionId>ver_1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }
    const payload = encodeQuotaPolicyProtectionPayload({
      schemaVersion: 1,
      projectId: RETENTION_POLICY_CUSTODY_SCOPE.projectId,
      environment: RETENTION_POLICY_CUSTODY_SCOPE.environment,
      minimumTrustedPolicyRevision: floor,
    });
    const mac = createHmac('sha256', MOCK_KMS_SECRET)
      .update(prepareKmsMacMessage(payload))
      .digest('hex');
    return new Response(
      JSON.stringify({
        schemaVersion: 1,
        projectId: RETENTION_POLICY_CUSTODY_SCOPE.projectId,
        environment: RETENTION_POLICY_CUSTODY_SCOPE.environment,
        minimumTrustedPolicyRevision: floor,
        digestKeyVersion: 1,
        mac,
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-amz-version-id': 'ver_1',
          'x-amz-object-lock-mode': 'COMPLIANCE',
          'x-amz-object-lock-retain-until-date': '2028-01-01T00:00:00.000Z',
        },
      },
    );
  });
}

function makeRule(metric: 'error_count' | 'http_5xx_failure_rate' | 'web_vital_poor_ratio') {
  return {
    id: `rule_${metric}`,
    organization_id: 'org_test',
    project_id: 'prj_test',
    environment: 'production',
    revision: 1,
    config_json: {
      metric,
      ...(metric === 'web_vital_poor_ratio' ? { webVital: 'lcp' } : {}),
      comparison: 'gt',
      threshold: 0.5,
      minimumSamples: 1,
      windowSeconds: 300,
      cadenceSeconds: 60,
      cooldownSeconds: 300,
    },
    cooldown_last_triggered_at: null,
    last_evaluated_window_end: null,
  };
}

function makeFakeAlertSql(rules: readonly ReturnType<typeof makeRule>[]) {
  const updates: string[] = [];
  const fn = async (strings: TemplateStringsArray) => {
    const query = strings.join(' ');
    if (query.includes('FROM alert_rules AS rule')) {
      return rules;
    }
    if (query.includes('UPDATE alert_rules SET updated_at = now()')) {
      updates.push('rotate');
      return [];
    }
    if (query.includes('UPDATE alert_rules SET last_evaluated_window_end')) {
      updates.push('advance_watermark');
      return [];
    }
    if (query.includes('FOR UPDATE')) {
      return rules.slice(0, 1);
    }
    return [];
  };
  const sql = Object.assign(fn, {
    begin: async (cb: (tx: Sql) => Promise<unknown>) => cb(sql as unknown as Sql),
    json: (v: unknown) => v,
  }) as unknown as Sql;
  return { sql, updates };
}

describe('PostgresProcessorRetentionPolicyRepository', () => {
  it('reads quota.get_retention_state(), enforces managed S3 policy floor and coverage_verified, checks clock skew, and verifies startup privilege', async () => {
    const raw = {
      status: 'ok',
      policy_revision: 2,
      switch_mode: 'logical',
      state_mode: 'logical',
      mode: 'logical',
      retention_interval_ms: INTERVAL,
      legacy_cutover_ms: CUTOVER,
      recovery_floor_ms: CUTOVER + 120_000,
      coverage_verified: true,
      server_now_ms: CUTOVER + 110_000,
      updated_at_ms: CUTOVER,
    };
    const sql = (async () => [{ state: raw }]) as unknown as Sql;
    const repo = new PostgresProcessorRetentionPolicyRepository(sql, {
      clock: () => CUTOVER + 110_000,
    });
    await expect(repo.getRetentionState()).resolves.toEqual({
      ...activeState,
      observedHostNowMs: CUTOVER + 110_000,
    });

    const unverifiedSql = (async () => [
      { state: { ...raw, coverage_verified: false } },
    ]) as unknown as Sql;
    await expect(
      new PostgresProcessorRetentionPolicyRepository(unverifiedSql).getRetentionState(),
    ).rejects.toMatchObject({ code: 'coverage_unverified' });

    // Clock skew startup gate: ahead beyond skew blocked; behind safe.
    await expect(
      verifyProcessorRetentionClockSkew(repo, {
        maxClockSkewMs: 5_000,
        clock: () => raw.server_now_ms + 5_001,
      }),
    ).rejects.toMatchObject({ code: 'clock_skew_exceeded' });
    await expect(
      verifyProcessorRetentionClockSkew(repo, {
        maxClockSkewMs: 5_000,
        clock: () => raw.server_now_ms - 60_000,
      }),
    ).resolves.toBeUndefined();

    // Real AwsManagedQuotaCustody with mock fetch: stale DB revision and S3 outage fail closed.
    let floorMode: number | 'outage' = 3;
    const managedCustody = createManagedQuotaCustody({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIAFAKEKEY', secretAccessKey: 'FAKESECRET' },
      currentVersion: 1,
      keyVersions: [{ version: 1, kmsKeyId: MOCK_KMS_KEY_ID, knownAnswerMacHex: MOCK_KAT_HEX }],
      s3: { bucket: 'spectro-quota-custody-proc-test' },
      now: () => new Date('2026-12-28T03:00:00.000Z'),
      fetchImpl: createMockCustodyFetch(() => floorMode),
    });
    await expect(managedCustody.verifyStartup()).resolves.toBeUndefined();

    const guardedRepo = new PostgresProcessorRetentionPolicyRepository(sql, {
      policyProtection: managedCustody.policyProtection,
    });
    await expect(guardedRepo.getRetentionState()).rejects.toMatchObject({
      code: 'stale_retention_policy_floor',
    });

    floorMode = 'outage';
    await expect(guardedRepo.getRetentionState()).rejects.toMatchObject({
      code: 'retention_unavailable',
    });

    const rolledBackOffSql = (async () => [
      {
        state: {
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
        },
      },
    ]) as unknown as Sql;
    // Keep S3 floor constant (monotonic custody rejects lowering an observed floor);
    // verify DB rolled back to mode = 'off' at revision 1 fails closed.
    floorMode = 3;
    await expect(
      new PostgresProcessorRetentionPolicyRepository(rolledBackOffSql, {
        policyProtection: managedCustody.policyProtection,
      }).getRetentionState(),
    ).rejects.toMatchObject({ code: 'stale_retention_policy_floor' });

    const okPrivSql = (async () => [{ can_read_retention: true }]) as unknown as Sql;
    await expect(verifyProcessorRetentionPrivileges(okPrivSql)).resolves.toBeUndefined();

    const deniedPrivSql = (async () => [{ can_read_retention: false }]) as unknown as Sql;
    await expect(verifyProcessorRetentionPrivileges(deniedPrivSql)).rejects.toThrow(
      /quota\.get_retention_state/u,
    );
  });
});

describe('AlertDeliveryWorker logical expiry', () => {
  const gateway = new NotificationDeliveryGateway({ publicOrigin: 'https://console.example.test' });
  const secrets = new NotificationSecretBox('a'.repeat(64));

  it('leaves threshold queries unchanged when mode is off', async () => {
    const rules = [
      makeRule('error_count'),
      makeRule('http_5xx_failure_rate'),
      makeRule('web_vital_poor_ratio'),
    ];
    const { sql } = makeFakeAlertSql(rules);
    const queries: string[] = [];
    const clickhouse: AlertMetricsClient = {
      query: async (input) => {
        queries.push(input.query);
        return { json: async <T>() => [{ samples: 0, value: 0 }] as T[] };
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway,
      secrets,
      clock: () => CUTOVER + 60_000,
      retentionPolicy: { getRetentionState: async () => offState },
    });
    await worker.evaluateThresholds();
    expect(queries).toHaveLength(3);
    for (const q of queries) {
      expect(q).not.toContain('retentionTrustedNowMs');
    }
  });

  it('injects parameterized logical expiry on all 3 threshold metrics with monotonic trusted clock', async () => {
    const rules = [
      makeRule('error_count'),
      makeRule('http_5xx_failure_rate'),
      makeRule('web_vital_poor_ratio'),
    ];
    const { sql } = makeFakeAlertSql(rules);
    const captured: Array<{ query: string; params: Record<string, string | number> }> = [];
    const clickhouse: AlertMetricsClient = {
      query: async (input) => {
        captured.push({ query: input.query, params: input.query_params });
        return { json: async <T>() => [{ samples: 0, value: 0 }] as T[] };
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway,
      secrets,
      // Server clock behind recovery floor -> clamps to recoveryFloorMs.
      clock: () => CUTOVER + 10_000,
      retentionPolicy: { getRetentionState: async () => activeState },
    });
    const result = await worker.evaluateThresholds();
    expect(result).toEqual({ evaluated: 3, evaluationErrors: 0 });
    expect(captured).toHaveLength(3);
    for (const call of captured) {
      expect(call.query).toContain(CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE);
      expect(call.params).toMatchObject({
        retentionLegacyCutoverMs: String(CUTOVER),
        retentionIntervalMs: String(INTERVAL),
        retentionTrustedNowMs: String(activeState.recoveryFloorMs),
      });
    }
  });

  it('fails closed without querying ClickHouse or advancing watermark on retention lookup failure', async () => {
    const { sql, updates } = makeFakeAlertSql([makeRule('error_count')]);
    const clickhouseQuery = vi.fn<AlertMetricsClient['query']>();
    const failingPort: RetentionPolicyPort = {
      getRetentionState: async () => {
        throw new RetentionPolicyError('retention_unavailable', 'down');
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse: { query: clickhouseQuery },
      gateway,
      secrets,
      clock: () => CUTOVER + 60_000,
      retentionPolicy: failingPort,
    });
    const result = await worker.evaluateThresholds();
    expect(result).toEqual({ evaluated: 0, evaluationErrors: 1 });
    expect(clickhouseQuery).not.toHaveBeenCalled();
    expect(updates).not.toContain('advance_watermark');
  });

  it('gates runOnce() before claiming/sending pending outbound deliveries when coverage is unverified, lookup fails, or clock is ahead', async () => {
    const emailSend = vi.fn<() => Promise<void>>();
    const gatedGateway = new NotificationDeliveryGateway({
      publicOrigin: 'https://console.example.test',
      email: { send: emailSend },
    });
    const sqlCalls: string[] = [];
    const fn = async (strings: TemplateStringsArray) => {
      const query = strings.join(' ');
      sqlCalls.push(query);
      if (query.includes('FROM alert_rules AS rule')) {
        return [makeRule('error_count')];
      }
      return [];
    };
    const gatedSql = Object.assign(fn, {
      begin: async (cb: (tx: Sql) => Promise<unknown>) => cb(gatedSql as unknown as Sql),
      json: (v: unknown) => v,
    }) as unknown as Sql;
    const clickhouseQuery = vi.fn<AlertMetricsClient['query']>();

    // coverage_verified = false
    const unverifiedWorker = new AlertDeliveryWorker({
      sql: gatedSql,
      clickhouse: { query: clickhouseQuery },
      gateway: gatedGateway,
      secrets,
      clock: () => activeState.serverNowMs,
      retentionPolicy: {
        getRetentionState: async () => {
          throw new RetentionPolicyError('coverage_unverified', 'unverified');
        },
      },
    });
    await expect(unverifiedWorker.runOnce()).rejects.toMatchObject({
      code: 'coverage_unverified',
    });
    expect(sqlCalls).toHaveLength(0);
    expect(emailSend).not.toHaveBeenCalled();
    expect(clickhouseQuery).not.toHaveBeenCalled();

    // Retention outage
    const outageWorker = new AlertDeliveryWorker({
      sql: gatedSql,
      clickhouse: { query: clickhouseQuery },
      gateway: gatedGateway,
      secrets,
      clock: () => activeState.serverNowMs,
      retentionPolicy: {
        getRetentionState: async () => {
          throw new RetentionPolicyError('retention_unavailable', 'down');
        },
      },
    });
    await expect(outageWorker.runOnce()).rejects.toMatchObject({
      code: 'retention_unavailable',
    });
    expect(sqlCalls).toHaveLength(0);
    expect(emailSend).not.toHaveBeenCalled();
    expect(clickhouseQuery).not.toHaveBeenCalled();

    // Clock ahead beyond maxClockSkewMs
    const { sql: evalSql, updates: evalUpdates } = makeFakeAlertSql([makeRule('error_count')]);
    const skewedWorker = new AlertDeliveryWorker({
      sql: evalSql,
      clickhouse: { query: clickhouseQuery },
      gateway: gatedGateway,
      secrets,
      clock: () => activeState.serverNowMs + 5_001,
      retentionPolicy: { getRetentionState: async () => activeState },
      maxClockSkewMs: 5_000,
    });
    await expect(skewedWorker.runOnce()).rejects.toMatchObject({
      code: 'clock_skew_exceeded',
    });
    expect(emailSend).not.toHaveBeenCalled();
    expect(clickhouseQuery).not.toHaveBeenCalled();
    await expect(skewedWorker.evaluateThresholds()).resolves.toEqual({
      evaluated: 0,
      evaluationErrors: 1,
    });
    expect(clickhouseQuery).not.toHaveBeenCalled();
    expect(evalUpdates).not.toContain('advance_watermark');

    // Delayed S3/KMS floor check with maxClockSkewMs = 0 succeeds cleanly.
    let hostClockMs = activeState.serverNowMs;
    const rawActive = {
      status: 'ok',
      policy_revision: 2,
      switch_mode: 'logical',
      state_mode: 'logical',
      mode: 'logical',
      retention_interval_ms: INTERVAL,
      legacy_cutover_ms: CUTOVER,
      recovery_floor_ms: activeState.recoveryFloorMs,
      coverage_verified: true,
      server_now_ms: activeState.serverNowMs,
      updated_at_ms: CUTOVER,
    };
    const delayedSql = (async () => [
      { state: { ...rawActive, server_now_ms: hostClockMs } },
    ]) as unknown as Sql;
    const delayedPolicy = new PostgresProcessorRetentionPolicyRepository(delayedSql, {
      policyProtection: {
        target: 'aws-kms+object-lock-s3',
        readMinimumTrustedPolicyRevision: async () => {
          await new Promise<void>((resolvePromise) => {
            setTimeout(resolvePromise, 5);
          });
          hostClockMs += 250;
          return 2;
        },
        readCheckpointDigest: async () => undefined,
      },
    });
    const okWorker = new AlertDeliveryWorker({
      sql: evalSql,
      clickhouse: {
        query: async () => ({ json: async <T>() => [{ samples: 0, value: 0 }] as T[] }),
      },
      gateway: gatedGateway,
      secrets,
      clock: () => hostClockMs,
      retentionPolicy: delayedPolicy,
      maxClockSkewMs: 0,
    });
    await expect(okWorker.runOnce()).resolves.toMatchObject({
      claimed: 0,
      evaluated: 1,
      evaluationErrors: 0,
    });
  });
});
