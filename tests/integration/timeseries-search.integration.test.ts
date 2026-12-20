import { createClient } from '@clickhouse/client';
import {
  ClickHouseEventQueryStore,
  ClickHouseTimeseriesQueryStore,
  createApiApp,
  StaticProjectAuthorizer,
} from '@spectro/api';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, describe, expect, it } from 'vitest';

const describeIntegration = process.env.SPECTRO_INTEGRATION === '1' ? describe : describe.skip;

const clickhouseUrl = process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123';
const clickhouseUser = process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro';
const clickhousePassword = process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local';
const clickhouseDatabase = process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro';

function makeRow(input: {
  readonly id: string;
  readonly projectId: string;
  readonly environment: string;
  readonly type: 'error' | 'interaction' | 'performance' | 'network' | 'custom';
  readonly name: string;
  readonly timestamp: number;
  readonly sessionId?: string;
  readonly userId?: string;
  readonly anonymousId?: string;
  readonly pagePath?: string;
  readonly release?: string;
  readonly traceId?: string;
  readonly tags?: Record<string, string>;
  readonly browserName?: string;
  readonly osName?: string;
  readonly deviceType?: 'desktop' | 'mobile' | 'tablet' | 'unknown';
  readonly fingerprint?: string;
  readonly payload: Record<string, unknown>;
}): Record<string, unknown> {
  const context = {
    sdk: { name: '@spectro/integration', version: '0.1.0' },
    project: { id: input.projectId },
    environment: input.environment,
    ...(input.sessionId ? { session: { id: input.sessionId } } : {}),
    ...(input.anonymousId
      ? {
          user: {
            anonymousId: input.anonymousId,
            ...(input.userId ? { id: input.userId } : {}),
          },
        }
      : {}),
    ...(input.pagePath
      ? {
          page: {
            id: `page_${input.pagePath.replaceAll('/', '_')}`,
            url: `https://shop.example${input.pagePath}`,
            path: input.pagePath,
          },
        }
      : {}),
    ...(input.release ? { release: { version: input.release } } : {}),
    ...(input.traceId ? { trace: { traceId: input.traceId } } : {}),
    ...(input.tags ? { tags: input.tags } : {}),
    ...(input.browserName ? { browser: { name: input.browserName } } : {}),
    ...(input.osName ? { os: { name: input.osName } } : {}),
    ...(input.deviceType ? { device: { type: input.deviceType } } : {}),
  };

  return {
    event_id: input.id,
    event_version: 1,
    event_type: input.type,
    event_name: input.name,
    timestamp_ms: String(input.timestamp),
    envelope_sent_at_ms: String(input.timestamp + 1),
    processed_at_ms: String(input.timestamp + 2),
    processing_version: 1,
    project_id: input.projectId,
    environment: input.environment,
    sdk_name: '@spectro/integration',
    sdk_version: '0.1.0',
    session_id: input.sessionId ?? '',
    user_id: input.userId ?? '',
    anonymous_id: input.anonymousId ?? '',
    page_id: input.pagePath ? `page_${input.pagePath.replaceAll('/', '_')}` : '',
    page_url: input.pagePath ? `https://shop.example${input.pagePath}` : '',
    page_path: input.pagePath ?? '',
    release_version: input.release ?? '',
    trace_id: input.traceId ?? '',
    tags: input.tags ?? {},
    error_fingerprint: input.fingerprint ?? '',
    context_json: JSON.stringify(context),
    payload_json: JSON.stringify(input.payload),
  };
}

describeIntegration('ADR-061 time-series and enriched search with real ClickHouse', () => {
  const client = createClient({
    url: clickhouseUrl,
    username: clickhouseUser,
    password: clickhousePassword,
    database: clickhouseDatabase,
  });

  afterAll(async () => {
    await client.close();
  });

  it('materializes environment columns, preserves table invariant, filters accurately, serves all 4 timeseries endpoints, and fails closed on guard overflow', async () => {
    const migrationPath = fileURLToPath(
      new URL(
        '../../infra/docker/clickhouse/migrations/002_events_v1_environment_dimensions.sql',
        import.meta.url,
      ),
    );
    const migrationSql = await readFile(migrationPath, 'utf8');
    for (const statement of migrationSql
      .split(';')
      .map((part) =>
        part
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('--'))
          .join('\n')
          .trim(),
      )
      .filter(Boolean)) {
      // oxlint-disable-next-line no-await-in-loop -- ALTER TABLE statements on the same table must execute in order.
      await client.command({ query: statement });
    }

    const tablesRes = await client.query({
      query:
        "SELECT arrayStringConcat(arraySort(groupArray(name)), ',') AS tables FROM system.tables WHERE database = 'spectro'",
      format: 'JSONEachRow',
    });
    const tables = await tablesRes.json<{ tables: string }>();
    expect(tables[0]?.tables).toBe('events_v1');

    const projectId = `prj_ts_${uuidv7().replaceAll('-', '')}`;
    const otherProjectId = `prj_ts_other_${uuidv7().replaceAll('-', '')}`;
    const env = 'ts_integration';
    const bucket0 = Date.UTC(2026, 11, 10, 10, 0, 0);
    const bucket2 = bucket0 + 10 * 60_000;
    const fpA = '11111111111111111111111111111111';
    const fpB = '22222222222222222222222222222222';

    await client.insert({
      table: 'spectro.events_v1',
      format: 'JSONEachRow',
      values: [
        makeRow({
          id: uuidv7(),
          projectId,
          environment: env,
          type: 'error',
          name: 'runtime_error',
          timestamp: bucket0 + 10_000,
          sessionId: 'ses_a',
          userId: 'usr_target',
          anonymousId: 'anon_target',
          pagePath: '/checkout',
          release: 'web@2.0.0',
          traceId: 'trace_target',
          tags: { empty_tag: '', region: 'us-west' },
          browserName: 'Chrome',
          osName: 'macOS',
          deviceType: 'desktop',
          fingerprint: fpA,
          payload: { mechanism: 'runtime', message: 'Payment Gateway Timeout', handled: false },
        }),
        makeRow({
          id: uuidv7(),
          projectId,
          environment: env,
          type: 'error',
          name: 'runtime_error',
          timestamp: bucket2 + 10_000,
          sessionId: 'ses_b',
          userId: 'usr_other',
          anonymousId: 'anon_other',
          pagePath: '/cart',
          release: 'web@2.0.1',
          tags: { region: 'eu-west' },
          browserName: 'Safari',
          osName: 'iOS',
          deviceType: 'mobile',
          fingerprint: fpB,
          payload: { mechanism: 'runtime', message: 'Cart sync failure', handled: false },
        }),
        makeRow({
          id: uuidv7(),
          projectId,
          environment: env,
          type: 'interaction',
          name: 'element_click',
          timestamp: bucket0 + 20_000,
          sessionId: 'ses_a',
          browserName: 'Chrome',
          osName: 'macOS',
          deviceType: 'desktop',
          payload: { target: { tag: 'button', monitorId: 'checkout-pay-button' } },
        }),
        makeRow({
          id: uuidv7(),
          projectId,
          environment: env,
          type: 'performance',
          name: 'web_vital_lcp',
          timestamp: bucket0 + 30_000,
          sessionId: 'ses_a',
          pagePath: '/checkout',
          release: 'web@2.0.0',
          browserName: 'Chrome',
          osName: 'macOS',
          deviceType: 'desktop',
          payload: { metric: 'lcp', value: 2400, unit: 'ms', rating: 'good' },
        }),
        makeRow({
          id: uuidv7(),
          projectId,
          environment: env,
          type: 'network',
          name: 'fetch_request',
          timestamp: bucket0 + 40_000,
          sessionId: 'ses_a',
          pagePath: '/checkout',
          release: 'web@2.0.0',
          payload: {
            initiator: 'fetch',
            request: { method: 'POST', url: 'https://api.example/pay' },
            response: { status: 503 },
            timing: { start: 100, duration: 420 },
            success: false,
          },
        }),
        makeRow({
          id: uuidv7(),
          projectId: otherProjectId,
          environment: env,
          type: 'error',
          name: 'runtime_error',
          timestamp: bucket0 + 15_000,
          fingerprint: fpA,
          payload: { mechanism: 'runtime', message: 'Payment Gateway Timeout', handled: false },
        }),
      ],
    });

    await client.command({
      query:
        "ALTER TABLE spectro.events_v1 MATERIALIZE COLUMN browser_name IN PARTITION '202612', MATERIALIZE COLUMN os_name IN PARTITION '202612', MATERIALIZE COLUMN device_type IN PARTITION '202612' SETTINGS mutations_sync = 1",
    });

    const parityRes = await client.query({
      query: `
        SELECT count() AS mismatches
        FROM spectro.events_v1 FINAL
        WHERE project_id = {projectId:String}
          AND (
            browser_name != JSONExtractString(context_json, 'browser', 'name')
            OR os_name != JSONExtractString(context_json, 'os', 'name')
            OR device_type != JSONExtractString(context_json, 'device', 'type')
          )
      `,
      query_params: { projectId },
      format: 'JSONEachRow',
    });
    const parity = await parityRes.json<{ mismatches: string }>();
    expect(Number(parity[0]?.mismatches)).toBe(0);

    const app = createApiApp({
      authorizer: new StaticProjectAuthorizer({ projectId, token: 'ts-secret' }),
      eventStore: new ClickHouseEventQueryStore(client),
      timeseriesStore: new ClickHouseTimeseriesQueryStore(client),
    });
    const headers = { authorization: 'Bearer ts-secret' };

    try {
      const filteredEvents = await app.inject({
        url: `/v1/projects/${projectId}/events?environment=${env}&from=${bucket0}&to=${bucket2 + 60_000}&type=error&userId=usr_target&anonymousId=anon_target&pagePath=%2Fcheckout&traceId=trace_target&tagKey=empty_tag&tagValue=&browserName=Chrome&osName=macOS&deviceType=desktop&query=gateway`,
        headers,
      });
      expect(filteredEvents.statusCode).toBe(200);
      expect(filteredEvents.json().data).toHaveLength(1);

      const missingTagRes = await app.inject({
        url: `/v1/projects/${projectId}/events?environment=${env}&from=${bucket0}&to=${bucket2 + 60_000}&tagKey=does_not_exist&tagValue=`,
        headers,
      });
      expect(missingTagRes.statusCode).toBe(200);
      expect(missingTagRes.json().data).toHaveLength(0);

      const interactionRes = await app.inject({
        url: `/v1/projects/${projectId}/events?environment=${env}&from=${bucket0}&to=${bucket2 + 60_000}&type=interaction&query=PAY-BUTTON`,
        headers,
      });
      expect(interactionRes.statusCode).toBe(200);
      expect(interactionRes.json().data).toHaveLength(1);

      const eventsTs = await app.inject({
        url: `/v1/projects/${projectId}/events/timeseries?environment=${env}&from=${bucket0}&to=${bucket2 + 5 * 60_000 - 1}&interval=5m&groupBy=release`,
        headers,
      });
      expect(eventsTs.statusCode).toBe(200);
      const eventsTsBody = eventsTs.json();
      expect(eventsTsBody.buckets.map((b: { count: number }) => b.count)).toEqual([4, 0, 1]);
      expect(eventsTsBody.series.length).toBe(2);

      // Drill-down count parity between /events/timeseries and /events
      const allBucketEvents = await app.inject({
        url: `/v1/projects/${projectId}/events?environment=${env}&from=${bucket0}&to=${bucket2 + 5 * 60_000 - 1}&limit=50`,
        headers,
      });
      expect(allBucketEvents.statusCode).toBe(200);
      const tsTotal = eventsTsBody.buckets.reduce(
        (sum: number, b: { count: number }) => sum + b.count,
        0,
      );
      expect(allBucketEvents.json().data).toHaveLength(tsTotal);

      // Cross-project denial
      const crossProject = await app.inject({
        url: `/v1/projects/${otherProjectId}/events/timeseries?environment=${env}&from=${bucket0}&to=${bucket2}&interval=5m`,
        headers,
      });
      expect(crossProject.statusCode).toBe(403);

      // 366-bucket cap, 31-day cap, and query domain restriction
      const tooManyBuckets = await app.inject({
        url: `/v1/projects/${projectId}/events/timeseries?environment=${env}&from=${bucket0}&to=${bucket0 + 366 * 60_000}&interval=1m`,
        headers,
      });
      expect(tooManyBuckets.statusCode).toBe(400);
      expect(tooManyBuckets.json().error.code).toBe('invalid_query');

      const tooLongRange = await app.inject({
        url: `/v1/projects/${projectId}/events/timeseries?environment=${env}&from=${bucket0}&to=${bucket0 + 32 * 24 * 60 * 60_000}&interval=1d`,
        headers,
      });
      expect(tooLongRange.statusCode).toBe(400);
      expect(tooLongRange.json().error.code).toBe('invalid_query');

      const badQueryDomain = await app.inject({
        url: `/v1/projects/${projectId}/events/timeseries?environment=${env}&from=${bucket0}&to=${bucket2}&type=custom&query=pay`,
        headers,
      });
      expect(badQueryDomain.statusCode).toBe(400);
      expect(badQueryDomain.json().error.code).toBe('invalid_query');

      const issuesTs = await app.inject({
        url: `/v1/projects/${projectId}/issues/timeseries?environment=${env}&from=${bucket0}&to=${bucket2 + 5 * 60_000 - 1}&interval=5m`,
        headers,
      });
      expect(issuesTs.statusCode).toBe(200);
      expect(
        issuesTs.json().buckets.map((b: { occurrenceCount: number }) => b.occurrenceCount),
      ).toEqual([1, 0, 1]);

      const perfTs = await app.inject({
        url: `/v1/projects/${projectId}/performance/timeseries?environment=${env}&from=${bucket0}&to=${bucket2}&interval=5m&metric=lcp`,
        headers,
      });
      expect(perfTs.statusCode).toBe(200);
      expect(perfTs.json().unit).toBe('ms');
      expect(perfTs.json().buckets[0].p75).toBe(2400);
      expect(perfTs.json().buckets[1].p75).toBeNull();

      const netTs = await app.inject({
        url: `/v1/projects/${projectId}/network/timeseries?environment=${env}&from=${bucket0}&to=${bucket2}&interval=5m`,
        headers,
      });
      expect(netTs.statusCode).toBe(200);
      expect(netTs.json().buckets[0].failureRate).toBe(1);
      expect(netTs.json().buckets[1].failureRate).toBeNull();
    } finally {
      await app.close();
    }

    const guardedApp = createApiApp({
      authorizer: new StaticProjectAuthorizer({ projectId, token: 'guard-secret' }),
      eventStore: new ClickHouseEventQueryStore(client, {
        maxRowsToRead: 1,
        maxBytesToRead: 1,
      }),
      timeseriesStore: new ClickHouseTimeseriesQueryStore(client, {
        maxRowsToRead: 1,
        maxBytesToRead: 1,
      }),
    });
    try {
      const guardFailure = await guardedApp.inject({
        url: `/v1/projects/${projectId}/events/timeseries?environment=${env}&from=${bucket0}&to=${bucket2}&interval=5m`,
        headers: { authorization: 'Bearer guard-secret' },
      });
      expect(guardFailure.statusCode).toBe(503);
      expect(guardFailure.json().error.code).toBe('query_unavailable');
      expect(guardFailure.body).not.toContain('max_rows_to_read');

      const eventListGuardFailure = await guardedApp.inject({
        url: `/v1/projects/${projectId}/events?environment=${env}&from=${bucket0}&to=${bucket2}&browserName=Chrome`,
        headers: { authorization: 'Bearer guard-secret' },
      });
      expect(eventListGuardFailure.statusCode).toBe(503);
      expect(eventListGuardFailure.json().error.code).toBe('query_unavailable');
      expect(eventListGuardFailure.body).not.toContain('max_rows_to_read');
    } finally {
      await guardedApp.close();
    }
  });

  it('upgrades a pre-002 events_v1 table in an isolated temp database and preserves spectro table invariant', async () => {
    const upgradeDb = `spectro_upgrade_${uuidv7().replaceAll('-', '')}`;
    const migrationPath = fileURLToPath(
      new URL(
        '../../infra/docker/clickhouse/migrations/002_events_v1_environment_dimensions.sql',
        import.meta.url,
      ),
    );
    const migrationSql = (await readFile(migrationPath, 'utf8')).replaceAll(
      'spectro.events_v1',
      `${upgradeDb}.events_v1`,
    );

    await client.command({ query: `CREATE DATABASE IF NOT EXISTS ${upgradeDb}` });
    try {
      await client.command({
        query: `
          CREATE TABLE ${upgradeDb}.events_v1
          (
            event_id UUID,
            event_version UInt16,
            event_type LowCardinality(String),
            event_name LowCardinality(String),
            timestamp_ms UInt64,
            event_time DateTime64(3, 'UTC') MATERIALIZED fromUnixTimestamp64Milli(timestamp_ms),
            envelope_sent_at_ms UInt64,
            processed_at_ms UInt64,
            processed_at DateTime64(3, 'UTC') MATERIALIZED fromUnixTimestamp64Milli(processed_at_ms),
            processing_version UInt16,
            project_id String,
            environment LowCardinality(String),
            sdk_name LowCardinality(String),
            sdk_version String,
            session_id String,
            user_id String,
            anonymous_id String,
            page_id String,
            page_url String,
            page_path String,
            release_version String,
            trace_id String,
            tags Map(String, String),
            error_fingerprint String,
            context_json String CODEC(ZSTD(3)),
            payload_json String CODEC(ZSTD(3))
          )
          ENGINE = ReplacingMergeTree(processed_at_ms)
          PARTITION BY toYYYYMM(event_time)
          ORDER BY (project_id, environment, toDate(event_time), event_type, event_name, event_id)
        `,
      });

      const ts = Date.UTC(2026, 11, 10, 12, 0, 0);
      await client.insert({
        table: `${upgradeDb}.events_v1`,
        format: 'JSONEachRow',
        values: [
          makeRow({
            id: uuidv7(),
            projectId: 'prj_upgrade',
            environment: 'staging',
            type: 'custom',
            name: 'pre_migration_event',
            timestamp: ts,
            browserName: 'Firefox',
            osName: 'Linux',
            deviceType: 'desktop',
            payload: { properties: { ok: true } },
          }),
        ],
      });

      for (const statement of migrationSql
        .split(';')
        .map((part) =>
          part
            .split('\n')
            .filter((line) => !line.trimStart().startsWith('--'))
            .join('\n')
            .trim(),
        )
        .filter(Boolean)) {
        // oxlint-disable-next-line no-await-in-loop -- ALTER TABLE statements on the same table must execute in order.
        await client.command({ query: statement });
      }

      // Pre-backfill: ClickHouse evaluates MATERIALIZED expressions at read time for old parts,
      // so logical filtering returns 1 immediately even though no physical column file exists yet.
      const beforeRes = await client.query({
        query: `SELECT count() AS total FROM ${upgradeDb}.events_v1 FINAL WHERE browser_name = 'Firefox'`,
        format: 'JSONEachRow',
      });
      const beforeRows = await beforeRes.json<{ total: string }>();
      expect(Number(beforeRows[0]?.total)).toBe(1);

      const beforePartColsRes = await client.query({
        query:
          'SELECT count() AS part_col_count FROM system.parts_columns WHERE database = {db:String} AND table = {table:String} AND column = {column:String} AND active = 1',
        query_params: { db: upgradeDb, table: 'events_v1', column: 'browser_name' },
        format: 'JSONEachRow',
      });
      const beforePartCols = await beforePartColsRes.json<{ part_col_count: string }>();
      expect(Number(beforePartCols[0]?.part_col_count)).toBe(0);

      await client.command({
        query: `ALTER TABLE ${upgradeDb}.events_v1 MATERIALIZE COLUMN browser_name IN PARTITION '202612', MATERIALIZE COLUMN os_name IN PARTITION '202612', MATERIALIZE COLUMN device_type IN PARTITION '202612' SETTINGS mutations_sync = 2`,
      });

      const afterRes = await client.query({
        query: `SELECT count() AS total FROM ${upgradeDb}.events_v1 FINAL WHERE browser_name = 'Firefox' AND os_name = 'Linux' AND device_type = 'desktop'`,
        format: 'JSONEachRow',
      });
      const afterRows = await afterRes.json<{ total: string }>();
      expect(Number(afterRows[0]?.total)).toBe(1);

      const afterPartColsRes = await client.query({
        query:
          'SELECT count() AS part_col_count FROM system.parts_columns WHERE database = {db:String} AND table = {table:String} AND column = {column:String} AND active = 1',
        query_params: { db: upgradeDb, table: 'events_v1', column: 'browser_name' },
        format: 'JSONEachRow',
      });
      const afterPartCols = await afterPartColsRes.json<{ part_col_count: string }>();
      expect(Number(afterPartCols[0]?.part_col_count)).toBeGreaterThanOrEqual(1);

      const spectroTablesRes = await client.query({
        query:
          "SELECT arrayStringConcat(arraySort(groupArray(name)), ',') AS tables FROM system.tables WHERE database = 'spectro'",
        format: 'JSONEachRow',
      });
      const spectroTables = await spectroTablesRes.json<{ tables: string }>();
      expect(spectroTables[0]?.tables).toBe('events_v1');
    } finally {
      await client.command({ query: `DROP DATABASE IF EXISTS ${upgradeDb}` });
    }
  });
});
