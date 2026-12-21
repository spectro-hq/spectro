import { describe, expect, it, vi } from 'vitest';

import { createApiApp } from './app.js';
import { StaticProjectAuthorizer } from './auth.js';
import { ClickHouseEventQueryStore } from './clickhouse-events.js';
import { ClickHouseIssueQueryStore } from './clickhouse-issues.js';
import { ClickHouseNetworkQueryStore } from './clickhouse-network.js';
import { ClickHousePerformanceQueryStore } from './clickhouse-performance.js';
import { ClickHouseTimeseriesQueryStore } from './clickhouse-timeseries.js';
import { eventListQuerySchema } from './events.js';
import { issueListQuerySchema } from './issues.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import {
  alignBucketStartUtc,
  countBucketsForRange,
  eventsTimeseriesQuerySchema,
  issuesTimeseriesQuerySchema,
  networkTimeseriesQuerySchema,
  performanceTimeseriesQuerySchema,
  resolveTimeseriesWindow,
  selectDefaultTimeseriesInterval,
  type TimeseriesQueryStore,
} from './timeseries.js';

const baseFrom = Date.UTC(2026, 11, 1, 12, 0, 15);
const baseTo = baseFrom + 60 * 60_000;

describe('enriched search & dimension filter validation', () => {
  it('accepts valid dimension filters and paired empty-string tag values', () => {
    const parsed = eventListQuerySchema.parse({
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      userId: 'usr_123',
      anonymousId: 'anon_456',
      pagePath: '/checkout',
      traceId: '0123456789abcdef0123456789abcdef',
      tagKey: 'feature.flag_1-a',
      tagValue: '',
      browserName: 'Chrome',
      osName: 'macOS',
      deviceType: 'desktop',
    });
    expect(parsed.tagKey).toBe('feature.flag_1-a');
    expect(parsed.tagValue).toBe('');
    expect(parsed.deviceType).toBe('desktop');
  });

  it('rejects unpaired tagKey/tagValue and invalid tag keys', () => {
    expect(
      eventListQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        tagKey: 'region',
      }).success,
    ).toBe(false);
    expect(
      eventListQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        tagValue: 'us-west',
      }).success,
    ).toBe(false);
    expect(
      eventListQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        tagKey: '1invalid',
        tagValue: 'x',
      }).success,
    ).toBe(false);
  });

  it('restricts query substring search strictly to error or interaction on events', () => {
    for (const type of ['error', 'interaction'] as const) {
      expect(
        eventListQuerySchema.safeParse({
          environment: 'production',
          from: baseFrom,
          to: baseTo,
          type,
          query: 'timeout',
        }).success,
      ).toBe(true);
      expect(
        eventsTimeseriesQuerySchema.safeParse({
          environment: 'production',
          from: baseFrom,
          to: baseTo,
          type,
          query: 'timeout',
        }).success,
      ).toBe(true);
    }

    expect(
      eventListQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        query: 'timeout',
      }).success,
    ).toBe(false);

    for (const type of ['session', 'page', 'performance', 'network', 'custom'] as const) {
      expect(
        eventListQuerySchema.safeParse({
          environment: 'production',
          from: baseFrom,
          to: baseTo,
          type,
          query: 'timeout',
        }).success,
      ).toBe(false);
      expect(
        eventsTimeseriesQuerySchema.safeParse({
          environment: 'production',
          from: baseFrom,
          to: baseTo,
          type,
          query: 'timeout',
        }).success,
      ).toBe(false);
    }

    expect(
      eventListQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        type: 'error',
        query: 'x'.repeat(129),
      }).success,
    ).toBe(false);

    expect(
      issueListQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        query: 'payment',
      }).success,
    ).toBe(true);
    expect(
      issuesTimeseriesQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        query: 'payment',
      }).success,
    ).toBe(true);
  });

  it('parameterizes ClickHouse dimension and substring filters without interpolating caller values', async () => {
    const calls: { query: string; query_params: Record<string, unknown> }[] = [];
    const client = {
      query: async (request: {
        readonly query: string;
        readonly query_params: Record<string, unknown>;
        readonly format: 'JSONEachRow';
      }) => {
        calls.push(request);
        return { json: async () => [] };
      },
    };
    const evil = "x' OR 1=1 --";
    await new ClickHouseEventQueryStore(client).list({
      projectId: 'prj_checkout',
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      limit: 10,
      type: 'error',
      userId: evil,
      anonymousId: 'anon_1',
      pagePath: '/checkout',
      traceId: 'trace_1',
      tagKey: 'env.tier',
      tagValue: evil,
      browserName: 'Chrome',
      osName: 'macOS',
      deviceType: 'desktop',
      query: evil,
    });
    expect(calls[0]?.query).toContain('mapContains(tags, {tagKey:String})');
    expect(calls[0]?.query).toContain('tags[{tagKey:String}] = {tagValue:String}');
    expect(calls[0]?.query).toContain(
      "positionCaseInsensitiveUTF8(JSONExtractString(payload_json, 'message'), {searchQuery:String}) > 0",
    );
    expect(calls[0]?.query).toContain('browser_name = {browserName:String}');
    expect(calls[0]?.query).toContain('os_name = {osName:String}');
    expect(calls[0]?.query).toContain('device_type = {deviceType:String}');
    expect(calls[0]?.query).toContain('SETTINGS max_execution_time = 2');
    expect(calls[0]?.query).not.toContain(evil);
    expect(calls[0]?.query_params.searchQuery).toBe(evil);

    await new ClickHouseEventQueryStore(client).list({
      projectId: 'prj_checkout',
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      limit: 10,
      type: 'interaction',
      query: 'submit-order',
    });
    expect(calls[1]?.query).toContain(
      "positionCaseInsensitiveUTF8(JSONExtractString(payload_json, 'target', 'monitorId'), {searchQuery:String}) > 0",
    );

    await new ClickHouseIssueQueryStore(client).list({
      projectId: 'prj_checkout',
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      limit: 10,
      query: 'payment',
    });
    expect(calls[2]?.query).toContain('SETTINGS max_execution_time = 2');
  });

  it('applies ClickHouse execution guards unconditionally across all list stores without query', async () => {
    const calls: string[] = [];
    const client = {
      query: async (request: {
        readonly query: string;
        readonly query_params: Record<string, unknown>;
        readonly format: 'JSONEachRow';
      }) => {
        calls.push(request.query);
        return { json: async () => [] };
      },
    };
    const guards = { maxExecutionTimeSeconds: 3, maxRowsToRead: 1234, maxBytesToRead: 5678 };

    await new ClickHouseEventQueryStore(client, guards).list({
      projectId: 'prj_checkout',
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      limit: 10,
      tagKey: 'region',
      tagValue: 'us-west',
    });
    await new ClickHouseIssueQueryStore(client, guards).list({
      projectId: 'prj_checkout',
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      limit: 10,
      browserName: 'Chrome',
    });
    await new ClickHousePerformanceQueryStore(client, guards).list({
      projectId: 'prj_checkout',
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      limit: 10,
      userId: 'usr_1',
    });
    await new ClickHouseNetworkQueryStore(client, guards).list({
      projectId: 'prj_checkout',
      environment: 'production',
      from: baseFrom,
      to: baseTo,
      limit: 10,
      deviceType: 'mobile',
    });

    expect(calls).toHaveLength(4);
    for (const sql of calls) {
      expect(sql).toContain(
        "SETTINGS max_execution_time = 3, max_rows_to_read = 1234, max_bytes_to_read = 5678, read_overflow_mode = 'throw'",
      );
    }
  });
});

describe('time-series windowing and validation', () => {
  it('aligns buckets to UTC epoch boundaries and enforces the 366-bucket ceiling', () => {
    expect(alignBucketStartUtc(Date.UTC(2026, 11, 1, 12, 34, 56), '15m')).toBe(
      Date.UTC(2026, 11, 1, 12, 30, 0),
    );
    expect(alignBucketStartUtc(Date.UTC(2026, 11, 1, 12, 34, 56), '1d')).toBe(
      Date.UTC(2026, 11, 1, 0, 0, 0),
    );
    expect(countBucketsForRange(baseFrom, baseFrom + 365 * 60_000, '1m')).toBe(366);
    expect(selectDefaultTimeseriesInterval(baseFrom, baseFrom + 6 * 60 * 60_000)).toBe('1m');
    expect(selectDefaultTimeseriesInterval(baseFrom, baseFrom + 31 * 24 * 60 * 60_000)).toBe('1d');

    expect(
      performanceTimeseriesQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseFrom + 366 * 60_000,
        interval: '1m',
      }).success,
    ).toBe(false);
    expect(
      networkTimeseriesQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseFrom + 32 * 24 * 60 * 60_000,
        interval: '1d',
      }).success,
    ).toBe(false);
    expect(
      eventsTimeseriesQuerySchema.safeParse({
        environment: 'production',
        from: baseFrom,
        to: baseTo,
        interval: '2m',
      }).success,
    ).toBe(false);

    const resolved = resolveTimeseriesWindow(
      Date.UTC(2026, 11, 1, 10, 2, 0),
      Date.UTC(2026, 11, 1, 10, 12, 0),
      '5m',
    );
    expect(resolved.bucketStarts).toEqual([
      Date.UTC(2026, 11, 1, 10, 0, 0),
      Date.UTC(2026, 11, 1, 10, 5, 0),
      Date.UTC(2026, 11, 1, 10, 10, 0),
    ]);
  });

  it('zero-fills counts while returning null percentiles and failure rates for empty buckets', async () => {
    const start = Date.UTC(2026, 11, 1, 10, 0, 0);
    const end = Date.UTC(2026, 11, 1, 10, 10, 0);
    const store = new ClickHouseTimeseriesQueryStore(
      {
        query: async ({ query }) => {
          if (query.includes('p75_value')) {
            return {
              json: async () => [
                {
                  bucket_ms: String(start + 5 * 60_000),
                  sample_count: '4',
                  p75_value: 2100,
                  p95_value: 3400,
                  good_count: '2',
                  needs_improvement_count: '1',
                  poor_count: '1',
                },
              ],
            };
          }
          if (query.includes('p75_duration')) {
            return {
              json: async () => [
                {
                  bucket_ms: String(start),
                  request_count: '10',
                  failure_count: '2',
                  p75_duration: 180,
                  p95_duration: 420,
                },
              ],
            };
          }
          if (query.includes('series_count')) {
            return { json: async () => [{ series_count: '10' }] };
          }
          if (query.includes('top_series')) {
            return {
              json: async () =>
                Array.from({ length: 9 }, (_, index) => ({
                  series_key: `web@1.0.${index}`,
                  bucket_ms: String(start),
                  event_count: String(100 - index),
                  affected_session_count: '5',
                })),
            };
          }
          return { json: async () => [] };
        },
      },
      { maxExecutionTimeSeconds: 5, maxRowsToRead: 500, maxBytesToRead: 1024 },
    );

    const perf = await store.performance({
      projectId: 'prj_checkout',
      environment: 'production',
      from: start,
      to: end,
      interval: '5m',
      metric: 'lcp',
    });
    expect(perf.unit).toBe('ms');
    expect(perf.buckets[0]).toEqual({
      timestamp: start,
      sampleCount: 0,
      p75: null,
      p95: null,
      goodCount: 0,
      needsImprovementCount: 0,
      poorCount: 0,
    });
    expect(perf.buckets[1]?.p75).toBe(2100);

    const perfMixed = await store.performance({
      projectId: 'prj_checkout',
      environment: 'production',
      from: start,
      to: end,
      interval: '5m',
    });
    expect(perfMixed.unit).toBeNull();
    expect(perfMixed.buckets[1]?.p75).toBeNull();
    expect(perfMixed.buckets[1]?.p95).toBeNull();

    const perfCls = await store.performance({
      projectId: 'prj_checkout',
      environment: 'production',
      from: start,
      to: end,
      interval: '5m',
      metric: 'cls',
    });
    expect(perfCls.unit).toBe('score');

    const net = await store.network({
      projectId: 'prj_checkout',
      environment: 'production',
      from: start,
      to: end,
      interval: '5m',
    });
    expect(net.buckets[0]?.failureRate).toBe(0.2);
    expect(net.buckets[1]).toEqual({
      timestamp: start + 5 * 60_000,
      requestCount: 0,
      failureCount: 0,
      failureRate: null,
      p75Duration: null,
      p95Duration: null,
    });

    const grouped = await store.events({
      projectId: 'prj_checkout',
      environment: 'production',
      from: start,
      to: end,
      interval: '5m',
      groupBy: 'release',
    });
    expect(grouped.series).toHaveLength(8);
    expect(grouped.truncatedSeriesCount).toBe(2);
  });
});

describe('time-series HTTP routes, auth, and sanitized failures', () => {
  it('supports telemetry:read machine tokens, rejects cross-project access, and sanitizes 503 errors', async () => {
    const emptyTimeseries: TimeseriesQueryStore = {
      events: async () => {
        throw new Error('SELECT secret_sql FROM spectro.events_v1 password=supersecret');
      },
      issues: async () => ({
        interval: '5m',
        from: baseFrom,
        to: baseTo,
        requestedFrom: baseFrom,
        requestedTo: baseTo,
        timezone: 'UTC',
        units: {
          occurrenceCount: 'errors',
          issueCount: 'issues',
          affectedSessionCount: 'sessions',
        },
        buckets: [],
      }),
      performance: async () => ({
        interval: '5m',
        from: baseFrom,
        to: baseTo,
        requestedFrom: baseFrom,
        requestedTo: baseTo,
        timezone: 'UTC',
        unit: null,
        units: {
          sampleCount: 'samples',
          goodCount: 'samples',
          needsImprovementCount: 'samples',
          poorCount: 'samples',
        },
        buckets: [],
      }),
      network: async () => ({
        interval: '5m',
        from: baseFrom,
        to: baseTo,
        requestedFrom: baseFrom,
        requestedTo: baseTo,
        timezone: 'UTC',
        units: {
          requestCount: 'requests',
          failureCount: 'requests',
          failureRate: 'ratio',
          p75Duration: 'ms',
          p95Duration: 'ms',
        },
        buckets: [],
      }),
    };

    const hostedAuth: HostedAuthOptions = {
      publicOrigin: 'https://console.example.com',
      csrfSecret: 'test-secret-material-at-least-32-bytes-long',
      oidc: {
        authorizationUrl: vi.fn<HostedAuthOptions['oidc']['authorizationUrl']>(),
        exchange: vi.fn<HostedAuthOptions['oidc']['exchange']>(),
      },
      controlPlane: {
        createLoginAttempt: vi.fn<HostedAuthOptions['controlPlane']['createLoginAttempt']>(),
        consumeLoginAttempt: vi.fn<HostedAuthOptions['controlPlane']['consumeLoginAttempt']>(),
        findOrCreateUser: vi.fn<HostedAuthOptions['controlPlane']['findOrCreateUser']>(),
        createSession: vi.fn<HostedAuthOptions['controlPlane']['createSession']>(),
        resolveSession: vi.fn<HostedAuthOptions['controlPlane']['resolveSession']>(
          async () => undefined,
        ),
        revokeSession: vi.fn<HostedAuthOptions['controlPlane']['revokeSession']>(),
        authorizeProject: vi.fn<HostedAuthOptions['controlPlane']['authorizeProject']>(
          async () => undefined,
        ),
      },
    };

    const app = createApiApp({
      hostedAuth,
      machineTokenAuthorizer: {
        authorize: async ({ projectId, scope }) => {
          if (scope !== 'telemetry:read') return { status: 'forbidden' };
          if (projectId !== 'prj_allowed') return { status: 'forbidden' };
          return {
            status: 'authorized',
            tokenId: 'tok_1',
            lastUsedAt: new Date(),
          };
        },
        touchLastUsed: async () => undefined,
      },
      timeseriesStore: emptyTimeseries,
    });

    const validMachineHeader = { authorization: `Bearer spk_${'a'.repeat(43)}` };

    try {
      const ok = await app.inject({
        method: 'GET',
        url: `/v1/projects/prj_allowed/issues/timeseries?environment=production&from=${baseFrom}&to=${baseTo}&interval=5m`,
        headers: validMachineHeader,
      });
      expect(ok.statusCode).toBe(200);

      const denied = await app.inject({
        method: 'GET',
        url: `/v1/projects/prj_other/issues/timeseries?environment=production&from=${baseFrom}&to=${baseTo}&interval=5m`,
        headers: validMachineHeader,
      });
      expect(denied.statusCode).toBe(403);

      const invalidQuery = await app.inject({
        method: 'GET',
        url: `/v1/projects/prj_allowed/events/timeseries?environment=production&from=${baseFrom}&to=${baseTo}&query=oops`,
        headers: validMachineHeader,
      });
      expect(invalidQuery.statusCode).toBe(400);
      expect(invalidQuery.json().error.code).toBe('invalid_query');

      const failure = await app.inject({
        method: 'GET',
        url: `/v1/projects/prj_allowed/events/timeseries?environment=production&from=${baseFrom}&to=${baseTo}&interval=5m`,
        headers: validMachineHeader,
      });
      expect(failure.statusCode).toBe(503);
      expect(failure.json().error.code).toBe('query_unavailable');
      expect(failure.body).not.toContain('supersecret');
      expect(failure.body).not.toContain('SELECT');
    } finally {
      await app.close();
    }

    const localApp = createApiApp({
      authorizer: new StaticProjectAuthorizer({ projectId: 'prj_local', token: 'local-token' }),
      timeseriesStore: emptyTimeseries,
    });
    try {
      const res = await localApp.inject({
        method: 'GET',
        url: `/v1/projects/prj_local/network/timeseries?environment=production&from=${baseFrom}&to=${baseTo}`,
        headers: { authorization: 'Bearer local-token' },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await localApp.close();
    }
  });
});
