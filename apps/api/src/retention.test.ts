import { createHash } from 'node:crypto';

import {
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
  RetentionPolicyError,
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

const activeState: ActiveRetentionState = {
  mode: 'logical',
  switchMode: 'logical',
  stateMode: 'logical',
  policyRevision: 2,
  retentionIntervalMs: INTERVAL,
  legacyCutoverMs: CUTOVER,
  recoveryFloorMs: CUTOVER + 50_000,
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
  updatedAtMs: CUTOVER,
};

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
  it('defaults SPECTRO_RETENTION_MODE strictly to off and validates enabled config', () => {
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
    expect(
      resolveApiRetentionConfig({
        SPECTRO_RETENTION_MODE: 'enabled',
        SPECTRO_POSTGRES_URL: 'postgres://spectro_api:pw@127.0.0.1:5432/spectro',
      }),
    ).toEqual({
      enabled: true,
      postgresUrl: 'postgres://spectro_api:pw@127.0.0.1:5432/spectro',
    });
  });

  it('reads quota.get_retention_state(), enforces custody floor, and verifies startup privilege', async () => {
    const rawActive = {
      status: 'ok',
      policy_revision: 2,
      switch_mode: 'logical',
      state_mode: 'logical',
      mode: 'logical',
      retention_interval_ms: INTERVAL,
      legacy_cutover_ms: CUTOVER,
      recovery_floor_ms: CUTOVER + 50_000,
      updated_at_ms: CUTOVER,
    };
    const sql = (async () => [{ state: rawActive }]) as unknown as Sql;
    const repo = new PostgresRetentionPolicyRepository(sql);
    await expect(repo.getRetentionState()).resolves.toEqual(activeState);

    const staleRepo = new PostgresRetentionPolicyRepository(sql, {
      policyProtection: {
        target: 'aws-kms+object-lock-s3',
        readMinimumTrustedPolicyRevision: async () => 5,
        readCheckpointDigest: async () => undefined,
      },
    });
    await expect(staleRepo.getRetentionState()).rejects.toMatchObject({
      code: 'stale_retention_policy_floor',
    });

    const outageSql = (async () => {
      throw new Error('db password leaked');
    }) as unknown as Sql;
    await expect(
      new PostgresRetentionPolicyRepository(outageSql).getRetentionState(),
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
          encodeRaw({ lastSeen: from, metric: 'lcp', pagePath: '/', ...extra }),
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
        cursor: encodeRaw({ lastSeen: from, metric: 'lcp', pagePath: '/', recoveryFloorMs: 0 }),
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
  });

  it('applies exact parameterized predicate with a fresh trusted clock on every call and all timeseries CTE queries', async () => {
    let now = CUTOVER + 10_000;
    const getRetentionState = vi.fn<RetentionPolicyPort['getRetentionState']>(
      async () => activeState,
    );
    const opts = { retentionPolicy: { getRetentionState }, clock: () => now };
    const { client, calls } = captureClient();

    await new ClickHouseEventQueryStore(client, {}, opts).list(base);
    await new ClickHouseIssueQueryStore(client, {}, opts).list(base);
    await new ClickHousePerformanceQueryStore(client, {}, opts).list(base);
    await new ClickHouseNetworkQueryStore(client, {}, opts).list(base);
    await new ClickHouseReleaseQueryStore(client, opts).list(base);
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
