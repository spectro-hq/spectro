import { createHash, createHmac } from 'node:crypto';

import {
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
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

import { createApiApp } from './app.js';
import { ClickHouseEventQueryStore } from './clickhouse-events.js';
import { ClickHouseIssueQueryStore } from './clickhouse-issues.js';
import { ClickHouseLiveEventStore } from './clickhouse-live.js';
import { ClickHouseNetworkQueryStore } from './clickhouse-network.js';
import { ClickHousePerformanceQueryStore } from './clickhouse-performance.js';
import { ClickHouseReleaseQueryStore } from './clickhouse-releases.js';
import type { ClickHouseJsonEachRowClient } from './clickhouse-shared.js';
import { ClickHouseTimeseriesQueryStore } from './clickhouse-timeseries.js';
import { decodeEventCursor } from './events.js';
import { decodeIssueCursor } from './issues.js';
import { resolveLiveQuery } from './live-events.js';
import { decodeNetworkCursor } from './network.js';
import { decodePerformanceCursor } from './performance.js';
import { decodeReleaseCursor } from './releases.js';
import {
  PostgresRetentionPolicyRepository,
  resolveApiRetentionConfig,
  verifyApiRetentionPrivileges,
} from './retention.js';

const CUTOVER = 1_790_000_000_000;
const INTERVAL = 30 * 24 * 60 * 60 * 1_000;
const MOCK_KMS_KEY_ID =
  'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111';
const MOCK_KMS_SECRET = Buffer.from('api-retention-mock-kms-key-v1-0123456789');
const MOCK_KAT_HEX = createHmac('sha256', MOCK_KMS_SECRET)
  .update(prepareKmsMacMessage(knownAnswerInputForVersion(1)))
  .digest('hex');

const VALID_MANAGED_CUSTODY_ENV = {
  SPECTRO_QUOTA_CUSTODY_PROVIDER: 'aws-kms+object-lock-s3',
  SPECTRO_QUOTA_KMS_REGION: 'us-east-1',
  SPECTRO_QUOTA_KMS_CURRENT_VERSION: '1',
  SPECTRO_QUOTA_KMS_KEYS_JSON: JSON.stringify({
    1: { kmsKeyId: MOCK_KMS_KEY_ID, knownAnswerMacHex: MOCK_KAT_HEX },
  }),
  SPECTRO_QUOTA_S3_BUCKET: 'spectro-quota-custody-api-test',
  SPECTRO_QUOTA_AWS_ACCESS_KEY_ID: 'AKIAFAKEKEY',
  SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY: 'FAKESECRET',
};

const activeState: ActiveRetentionState = {
  mode: 'logical',
  switchMode: 'logical',
  stateMode: 'logical',
  policyRevision: 2,
  retentionIntervalMs: INTERVAL,
  legacyCutoverMs: CUTOVER,
  recoveryFloorMs: CUTOVER + 50_000,
  coverageVerified: true,
  serverNowMs: CUTOVER + 60_000,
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

function encodeRaw(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function captureClient(): {
  readonly client: ClickHouseJsonEachRowClient;
  readonly calls: Array<{ readonly query: string; readonly query_params: Record<string, unknown> }>;
} {
  const calls: Array<{ readonly query: string; readonly query_params: Record<string, unknown> }> =
    [];
  return {
    calls,
    client: {
      query: async (request) => {
        calls.push({ query: request.query, query_params: request.query_params });
        return { json: async () => [] };
      },
    },
  };
}

describe('API retention config and repository', () => {
  it('defaults SPECTRO_RETENTION_MODE strictly to off with zero custody config and requires managed custody when enabled', () => {
    expect(resolveApiRetentionConfig({})).toEqual({ enabled: false });
    expect(resolveApiRetentionConfig({ SPECTRO_RETENTION_MODE: 'off' })).toEqual({
      enabled: false,
    });
    expect(() => resolveApiRetentionConfig({ SPECTRO_RETENTION_MODE: 'logical' })).toThrow(
      /off or enabled/u,
    );
    expect(() => resolveApiRetentionConfig({ SPECTRO_RETENTION_MODE: 'enabled' })).toThrow(
      /SPECTRO_POSTGRES_URL/u,
    );
    expect(() =>
      resolveApiRetentionConfig({
        SPECTRO_RETENTION_MODE: 'enabled',
        SPECTRO_POSTGRES_URL: 'postgres://spectro_api:pw@127.0.0.1:5432/spectro',
      }),
    ).toThrow(/SPECTRO_QUOTA_CUSTODY_PROVIDER|SPECTRO_QUOTA_KMS_REGION/u);
    expect(() =>
      resolveApiRetentionConfig({
        SPECTRO_RETENTION_MODE: 'enabled',
        SPECTRO_POSTGRES_URL: 'postgres://spectro_api:pw@127.0.0.1:5432/spectro',
        SPECTRO_QUOTA_CUSTODY_PROVIDER: 'local-test',
      }),
    ).toThrow(/aws-kms\+object-lock-s3/u);
    const resolved = resolveApiRetentionConfig({
      SPECTRO_RETENTION_MODE: 'enabled',
      SPECTRO_POSTGRES_URL: 'postgres://spectro_api:pw@127.0.0.1:5432/spectro',
      ...VALID_MANAGED_CUSTODY_ENV,
    });
    expect(resolved.enabled).toBe(true);
    if (!resolved.enabled) throw new Error('expected enabled config');
    expect(resolved.postgresUrl).toBe('postgres://spectro_api:pw@127.0.0.1:5432/spectro');
    expect(resolved.custodyConfig.s3.bucket).toBe('spectro-quota-custody-api-test');
  });

  it('reads quota.get_retention_state(), enforces managed S3 policy floor and coverage_verified, and verifies startup privilege', async () => {
    const rawActive = {
      status: 'ok',
      policy_revision: 2,
      switch_mode: 'logical',
      state_mode: 'logical',
      mode: 'logical',
      retention_interval_ms: INTERVAL,
      legacy_cutover_ms: CUTOVER,
      recovery_floor_ms: CUTOVER + 50_000,
      coverage_verified: true,
      server_now_ms: CUTOVER + 60_000,
      updated_at_ms: CUTOVER,
    };
    const sql = (async () => [{ state: rawActive }]) as unknown as Sql;
    const repo = new PostgresRetentionPolicyRepository(sql, {
      clock: () => CUTOVER + 60_000,
    });
    await expect(repo.getRetentionState()).resolves.toEqual({
      ...activeState,
      observedHostNowMs: CUTOVER + 60_000,
    });

    const unverifiedSql = (async () => [
      { state: { ...rawActive, coverage_verified: false } },
    ]) as unknown as Sql;
    await expect(
      new PostgresRetentionPolicyRepository(unverifiedSql).getRetentionState(),
    ).rejects.toMatchObject({ code: 'coverage_unverified' });

    // Real AwsManagedQuotaCustody with mock fetch: stale DB revision, S3 outage, and DB rolled back to off below S3 floor.
    let floorMode: number | 'outage' = 5;
    const mockFetch = createMockCustodyFetch(() => floorMode);
    const managedCustody = createManagedQuotaCustody({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIAFAKEKEY', secretAccessKey: 'FAKESECRET' },
      currentVersion: 1,
      keyVersions: [{ version: 1, kmsKeyId: MOCK_KMS_KEY_ID, knownAnswerMacHex: MOCK_KAT_HEX }],
      s3: { bucket: 'spectro-quota-custody-api-test' },
      now: () => new Date('2026-12-28T03:00:00.000Z'),
      fetchImpl: mockFetch,
    });
    await expect(managedCustody.verifyStartup()).resolves.toBeUndefined();

    const guardedRepo = new PostgresRetentionPolicyRepository(sql, {
      policyProtection: managedCustody.policyProtection,
    });
    const { client, calls } = captureClient();
    const app = createApiApp({
      authorizer: { authorize: async () => true },
      clock: () => CUTOVER + 60_000,
      eventStore: new ClickHouseEventQueryStore(client, {}, { retentionPolicy: guardedRepo }),
    });
    const staleRes = await app.inject({
      method: 'GET',
      url: `/v1/projects/prj_test/events?environment=production&from=${String(CUTOVER)}&to=${String(CUTOVER + 1_000)}`,
      headers: { authorization: 'Bearer local' },
    });
    expect(staleRes.statusCode).toBe(503);
    expect(staleRes.json()).toMatchObject({ error: { code: 'query_unavailable' } });

    floorMode = 'outage';
    const outageRes = await app.inject({
      method: 'GET',
      url: `/v1/projects/prj_test/events?environment=production&from=${String(CUTOVER)}&to=${String(CUTOVER + 1_000)}`,
      headers: { authorization: 'Bearer local' },
    });
    expect(outageRes.statusCode).toBe(503);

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
    // Keep S3 floor monotonic while Postgres rolls back to mode = 'off', revision 1.
    floorMode = 5;
    const rolledBackRepo = new PostgresRetentionPolicyRepository(rolledBackOffSql, {
      policyProtection: managedCustody.policyProtection,
    });
    await expect(rolledBackRepo.getRetentionState()).rejects.toMatchObject({
      code: 'stale_retention_policy_floor',
    });
    expect(calls).toHaveLength(0);
    await app.close();

    const dbOutageSql = (async () => {
      throw new Error('db password leaked');
    }) as unknown as Sql;
    await expect(
      new PostgresRetentionPolicyRepository(dbOutageSql).getRetentionState(),
    ).rejects.toBeInstanceOf(RetentionPolicyError);

    const okPrivSql = (async () => [{ can_read_retention: true }]) as unknown as Sql;
    await expect(verifyApiRetentionPrivileges(okPrivSql)).resolves.toBeUndefined();

    const deniedPrivSql = (async () => [{ can_read_retention: false }]) as unknown as Sql;
    await expect(verifyApiRetentionPrivileges(deniedPrivSql)).rejects.toThrow(
      /quota\.get_retention_state/u,
    );
  });
});

describe('cursor anti-forgery', () => {
  const validEventId = '01994f36-017a-78db-82af-8d463d754f1e';
  const validFingerprint = 'a'.repeat(32);
  const from = 1_790_000_000_000;
  const to = from + 60_000;
  const liveScope = createHash('sha256')
    .update(JSON.stringify(['prj_test', 'production', from, to, null, null, null]))
    .digest('hex');

  const forgedFields = [
    { asOf: from },
    { trustedNowMs: 0 },
    { recoveryFloorMs: 0 },
    { retentionIntervalMs: Number.MAX_SAFE_INTEGER },
    { legacyCutoverMs: to + 10_000 },
    { retentionMode: 'off' },
    { policyRevision: 1 },
    { expiryMs: to + 10_000 },
  ];

  it('rejects forged expiry metadata, __proto__, and non-canonical base64url on all 6 cursor decoders', () => {
    for (const extra of forgedFields) {
      expect(() =>
        decodeEventCursor(encodeRaw({ timestamp: from, eventId: validEventId, ...extra })),
      ).toThrow(/Invalid event query cursor/u);
      expect(() =>
        decodeIssueCursor(encodeRaw({ lastSeen: from, fingerprint: validFingerprint, ...extra })),
      ).toThrow(/Invalid issue query cursor/u);
      expect(() =>
        decodePerformanceCursor(
          encodeRaw({ lastSeen: from, metric: 'lcp', unit: 'ms', pagePath: '/', ...extra }),
        ),
      ).toThrow(/Invalid performance query cursor/u);
      expect(() =>
        decodeNetworkCursor(
          encodeRaw({
            lastSeen: from,
            initiator: 'fetch',
            method: 'GET',
            url: 'https://example.test',
            pagePath: '/',
            ...extra,
          }),
        ),
      ).toThrow(/Invalid network query cursor/u);
      expect(() =>
        decodeReleaseCursor(encodeRaw({ lastSeen: from, release: '1.0.0', ...extra })),
      ).toThrow(/Invalid release query cursor/u);
      expect(() =>
        resolveLiveQuery(
          'prj_test',
          {
            environment: 'production',
            from,
            to,
            cursor: encodeRaw({
              version: 1,
              scope: liveScope,
              processedAt: from + 1,
              eventId: validEventId,
              ...extra,
            }),
          },
          to,
        ),
      ).toThrow(/Invalid live cursor/u);
    }

    const protoPayload = Buffer.from(
      `{"timestamp":${String(from)},"eventId":"${validEventId}","__proto__":{"asOf":0}}`,
      'utf8',
    ).toString('base64url');
    expect(() => decodeEventCursor(protoPayload)).toThrow(/Invalid event query cursor/u);

    const padded = `${encodeRaw({ timestamp: from, eventId: validEventId })}=`;
    expect(() => decodeEventCursor(padded)).toThrow(/Invalid event query cursor/u);
  });

  it('returns HTTP 400 invalid_query on forged cursors across all cursor-paginated routes', async () => {
    const app = createApiApp({
      authorizer: { authorize: async () => true },
      clock: () => to,
    });
    const routes = [
      {
        url: '/v1/projects/prj_test/events',
        cursor: encodeRaw({ timestamp: from, eventId: validEventId, asOf: 0 }),
      },
      {
        url: '/v1/projects/prj_test/issues',
        cursor: encodeRaw({ lastSeen: from, fingerprint: validFingerprint, trustedNowMs: 0 }),
      },
      {
        url: '/v1/projects/prj_test/performance',
        cursor: encodeRaw({
          lastSeen: from,
          metric: 'lcp',
          unit: 'ms',
          pagePath: '/',
          recoveryFloorMs: 0,
        }),
      },
      {
        url: '/v1/projects/prj_test/network',
        cursor: encodeRaw({
          lastSeen: from,
          initiator: 'fetch',
          method: 'GET',
          url: 'https://example.test',
          pagePath: '/',
          retentionMode: 'off',
        }),
      },
      {
        url: '/v1/projects/prj_test/releases',
        cursor: encodeRaw({ lastSeen: from, release: '1.0.0', legacyCutoverMs: to }),
      },
      {
        url: '/v1/projects/prj_test/live',
        cursor: encodeRaw({
          version: 1,
          scope: liveScope,
          processedAt: from + 1,
          eventId: validEventId,
          asOf: 0,
        }),
      },
    ];

    for (const route of routes) {
      const qs = new URLSearchParams({
        environment: 'production',
        from: String(from),
        to: String(to),
        cursor: route.cursor,
      });
      // oxlint-disable-next-line no-await-in-loop -- isolate each route assertion sequentially.
      const res = await app.inject({
        method: 'GET',
        url: `${route.url}?${qs.toString()}`,
        headers: { authorization: 'Bearer local' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: 'invalid_query' } });
    }
    await app.close();
  });
});

describe('centralized ClickHouse logical expiry across all 7 query stores', () => {
  const base = {
    projectId: 'prj_test',
    environment: 'production',
    from: CUTOVER,
    to: CUTOVER + 60_000,
    limit: 10,
  };

  it('adds no expiry predicate when mode is off', async () => {
    const offPort: RetentionPolicyPort = { getRetentionState: async () => offState };
    const { client, calls } = captureClient();
    const opts = { retentionPolicy: offPort, clock: () => CUTOVER + 100_000 };

    await new ClickHouseEventQueryStore(client, {}, opts).list(base);
    await new ClickHouseIssueQueryStore(client, {}, opts).list(base);
    await new ClickHousePerformanceQueryStore(client, {}, opts).list(base);
    await new ClickHouseNetworkQueryStore(client, {}, opts).list(base);
    await new ClickHouseReleaseQueryStore(client, opts).list(base);
    await new ClickHouseLiveEventStore(client, opts).list(base);
    const ts = new ClickHouseTimeseriesQueryStore(client, {}, opts);
    await ts.events({ ...base, groupBy: 'type' });
    await ts.issues(base);
    await ts.performance(base);
    await ts.network(base);

    expect(calls.length).toBeGreaterThanOrEqual(12);
    for (const call of calls) {
      expect(call.query).not.toContain('retentionTrustedNowMs');
    }
    // Off mode preserves last_seen_ms DESC ordering on all 4 aggregate list stores.
    expect(calls[1]?.query).toContain('ORDER BY last_seen_ms DESC, error_fingerprint DESC');
    expect(calls[2]?.query).toContain(
      'ORDER BY last_seen_ms DESC, metric DESC, unit DESC, page_path DESC',
    );
    expect(calls[3]?.query).toContain(
      'ORDER BY last_seen_ms DESC, initiator DESC, method DESC, request_url DESC, page_path DESC',
    );
    expect(calls[4]?.query).toContain('ORDER BY last_seen_ms DESC, release_version DESC');
  });

  it('applies exact parameterized predicate, switches aggregate pagination to invariant group keys, and recomputes fresh clock on every call', async () => {
    let now = CUTOVER + 10_000;
    const getRetentionState = vi.fn<RetentionPolicyPort['getRetentionState']>(
      async () => activeState,
    );
    const opts = { retentionPolicy: { getRetentionState }, clock: () => now };
    const { client, calls } = captureClient();

    await new ClickHouseEventQueryStore(client, {}, opts).list(base);
    await new ClickHouseIssueQueryStore(client, {}, opts).list({
      ...base,
      cursor: { lastSeen: CUTOVER, fingerprint: 'a'.repeat(32) },
    });
    await new ClickHousePerformanceQueryStore(client, {}, opts).list({
      ...base,
      cursor: { lastSeen: CUTOVER, metric: 'lcp', unit: 'ms', pagePath: '/' },
    });
    await new ClickHouseNetworkQueryStore(client, {}, opts).list({
      ...base,
      cursor: {
        lastSeen: CUTOVER,
        initiator: 'fetch',
        method: 'GET',
        url: 'https://example.test',
        pagePath: '/',
      },
    });
    await new ClickHouseReleaseQueryStore(client, opts).list({
      ...base,
      cursor: { lastSeen: CUTOVER, release: '1.0.0' },
    });
    await new ClickHouseLiveEventStore(client, opts).list(base);

    const ts = new ClickHouseTimeseriesQueryStore(client, {}, opts);
    await ts.events({ ...base, groupBy: 'release' });
    await ts.issues(base);
    await ts.performance(base);
    await ts.network(base);

    // Every single call while server clock < recoveryFloorMs clamps to recoveryFloorMs.
    for (const call of calls) {
      expect(call.query).toContain(CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE);
      expect(call.query_params).toMatchObject({
        retentionLegacyCutoverMs: String(CUTOVER),
        retentionIntervalMs: String(INTERVAL),
        retentionTrustedNowMs: String(activeState.recoveryFloorMs),
      });
    }
    // Active retention uses expiry-invariant group-key HAVING/ORDER BY so expiring a
    // group's newest event between pages cannot duplicate that group on page 2 (P2-6).
    expect(calls[1]?.query).toContain('HAVING error_fingerprint < {cursorFingerprint:String}');
    expect(calls[1]?.query).toContain('ORDER BY error_fingerprint DESC');
    expect(calls[1]?.query_params).not.toHaveProperty('cursorLastSeen');
    expect(calls[2]?.query).toContain(
      'HAVING tuple(metric, unit, page_path) < tuple({cursorMetric:String}, {cursorUnit:String}, {cursorPagePath:String})',
    );
    expect(calls[2]?.query).toContain('ORDER BY metric DESC, unit DESC, page_path DESC');
    expect(calls[2]?.query_params).not.toHaveProperty('cursorLastSeen');
    expect(calls[2]?.query_params).toMatchObject({ cursorUnit: 'ms' });
    expect(calls[3]?.query).toContain(
      'HAVING tuple(initiator, method, request_url, page_path) < tuple({cursorInitiator:String}, {cursorMethod:String}, {cursorUrl:String}, {cursorPagePath:String})',
    );
    expect(calls[3]?.query).toContain(
      'ORDER BY initiator DESC, method DESC, request_url DESC, page_path DESC',
    );
    expect(calls[3]?.query_params).not.toHaveProperty('cursorLastSeen');
    expect(calls[4]?.query).toContain('HAVING release_version < {cursorRelease:String}');
    expect(calls[4]?.query).toContain('ORDER BY release_version DESC');
    expect(calls[4]?.query_params).not.toHaveProperty('cursorLastSeen');

    const eventsTimeseriesTotals = calls[6]!;
    const eventsTimeseriesSeries = calls[7]!;
    const eventsTimeseriesDistinct = calls[8]!;
    expect(eventsTimeseriesTotals.query.split(CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE)).toHaveLength(2);
    // groupBy query embeds whereSql in both top_series CTE and outer SELECT.
    expect(eventsTimeseriesSeries.query.split(CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE)).toHaveLength(3);
    expect(eventsTimeseriesDistinct.query.split(CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE)).toHaveLength(
      2,
    );

    // Advance clock past recovery floor and confirm next call recomputes fresh clock.
    now = activeState.recoveryFloorMs + 123_456;
    await new ClickHouseEventQueryStore(client, {}, opts).list(base);
    expect(calls.at(-1)?.query_params.retentionTrustedNowMs).toBe(String(now));
  });

  it('fails closed with 503 before touching ClickHouse when retention state lookup fails', async () => {
    const failingPort: RetentionPolicyPort = {
      getRetentionState: async () => {
        throw new RetentionPolicyError('retention_unavailable', 'down');
      },
    };
    const { client, calls } = captureClient();
    const opts = { retentionPolicy: failingPort, clock: () => CUTOVER };
    const app = createApiApp({
      authorizer: { authorize: async () => true },
      clock: () => CUTOVER,
      eventStore: new ClickHouseEventQueryStore(client, {}, opts),
      issueStore: new ClickHouseIssueQueryStore(client, {}, opts),
      performanceStore: new ClickHousePerformanceQueryStore(client, {}, opts),
      networkStore: new ClickHouseNetworkQueryStore(client, {}, opts),
      releaseStore: new ClickHouseReleaseQueryStore(client, opts),
      liveStore: new ClickHouseLiveEventStore(client, opts),
      timeseriesStore: new ClickHouseTimeseriesQueryStore(client, {}, opts),
    });

    const paths = [
      '/v1/projects/prj_test/events',
      '/v1/projects/prj_test/issues',
      '/v1/projects/prj_test/performance',
      '/v1/projects/prj_test/network',
      '/v1/projects/prj_test/releases',
      '/v1/projects/prj_test/live',
      '/v1/projects/prj_test/events/timeseries',
      '/v1/projects/prj_test/issues/timeseries',
      '/v1/projects/prj_test/performance/timeseries',
      '/v1/projects/prj_test/network/timeseries',
    ];
    for (const path of paths) {
      // oxlint-disable-next-line no-await-in-loop -- check each endpoint sequentially.
      const res = await app.inject({
        method: 'GET',
        url: `${path}?environment=production&from=${String(CUTOVER)}&to=${String(CUTOVER + 1_000)}`,
        headers: { authorization: 'Bearer local' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ error: { code: 'query_unavailable' } });
    }
    expect(calls).toHaveLength(0);
    await app.close();
  });
});
