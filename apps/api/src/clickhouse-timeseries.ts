import { z } from 'zod';

import {
  appendClickHouseLogicalExpiryClause,
  appendDimensionFilterClauses,
  appendSubstringSearchClause,
  CLICKHOUSE_EVENTS_TABLE,
  clickHouseExecutionSettingsClause,
  nonNegativeSafeIntegerSchema,
  resolveClickHouseExecutionGuards,
  type ClickHouseExecutionGuards,
  type ClickHouseJsonEachRowClient,
  type ClickHouseRetentionOptions,
} from './clickhouse-shared.js';
import {
  MAX_TIMESERIES_SERIES,
  performanceMetricUnit,
  resolveTimeseriesWindow,
  TIMESERIES_INTERVAL_MS,
  type EventsTimeseriesBucket,
  type EventsTimeseriesQuery,
  type EventsTimeseriesResponse,
  type EventsTimeseriesSeries,
  type IssuesTimeseriesBucket,
  type IssuesTimeseriesQuery,
  type IssuesTimeseriesResponse,
  type NetworkTimeseriesBucket,
  type NetworkTimeseriesQuery,
  type NetworkTimeseriesResponse,
  type PerformanceTimeseriesBucket,
  type PerformanceTimeseriesQuery,
  type PerformanceTimeseriesResponse,
  type TimeseriesQueryStore,
} from './timeseries.js';

const nullableFiniteNonNegativeNumberSchema = z
  .union([z.string(), z.number(), z.null()])
  .transform((value) => {
    if (value === null) return null;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    return parsed;
  });

const eventsBucketRowSchema = z.object({
  bucket_ms: nonNegativeSafeIntegerSchema,
  event_count: nonNegativeSafeIntegerSchema,
  affected_session_count: nonNegativeSafeIntegerSchema,
});

const eventsSeriesRowSchema = z.object({
  series_key: z.string().max(128),
  bucket_ms: nonNegativeSafeIntegerSchema,
  event_count: nonNegativeSafeIntegerSchema,
  affected_session_count: nonNegativeSafeIntegerSchema,
});

const distinctSeriesCountRowSchema = z.object({
  series_count: nonNegativeSafeIntegerSchema,
});

const issuesBucketRowSchema = z.object({
  bucket_ms: nonNegativeSafeIntegerSchema,
  occurrence_count: nonNegativeSafeIntegerSchema,
  issue_count: nonNegativeSafeIntegerSchema,
  affected_session_count: nonNegativeSafeIntegerSchema,
});

const performanceBucketRowSchema = z.object({
  bucket_ms: nonNegativeSafeIntegerSchema,
  sample_count: nonNegativeSafeIntegerSchema,
  p75_value: nullableFiniteNonNegativeNumberSchema,
  p95_value: nullableFiniteNonNegativeNumberSchema,
  good_count: nonNegativeSafeIntegerSchema,
  needs_improvement_count: nonNegativeSafeIntegerSchema,
  poor_count: nonNegativeSafeIntegerSchema,
});

const networkBucketRowSchema = z.object({
  bucket_ms: nonNegativeSafeIntegerSchema,
  request_count: nonNegativeSafeIntegerSchema,
  failure_count: nonNegativeSafeIntegerSchema,
  p75_duration: nullableFiniteNonNegativeNumberSchema,
  p95_duration: nullableFiniteNonNegativeNumberSchema,
});

function baseTimeseriesConditions(
  query: {
    readonly projectId: string;
    readonly environment: string;
    readonly from: number;
    readonly to: number;
  },
  intervalMs: number,
): { readonly conditions: string[]; readonly parameters: Record<string, unknown> } {
  return {
    conditions: [
      'project_id = {projectId:String}',
      'environment = {environment:String}',
      'timestamp_ms >= {fromMs:UInt64}',
      'timestamp_ms <= {toMs:UInt64}',
    ],
    parameters: {
      projectId: query.projectId,
      environment: query.environment,
      fromMs: String(query.from),
      toMs: String(query.to),
      intervalMs: String(intervalMs),
    },
  };
}

export class ClickHouseTimeseriesQueryStore implements TimeseriesQueryStore {
  readonly #client: ClickHouseJsonEachRowClient;
  readonly #guards: ClickHouseExecutionGuards;
  readonly #retention: ClickHouseRetentionOptions | undefined;

  constructor(
    client: ClickHouseJsonEachRowClient,
    guards: Partial<ClickHouseExecutionGuards> = {},
    retention?: ClickHouseRetentionOptions,
  ) {
    this.#client = client;
    this.#guards = resolveClickHouseExecutionGuards(guards);
    this.#retention = retention;
  }

  async events(query: EventsTimeseriesQuery): Promise<EventsTimeseriesResponse> {
    const window = resolveTimeseriesWindow(query.from, query.to, query.interval);
    const intervalMs = TIMESERIES_INTERVAL_MS[window.interval];
    const { conditions, parameters } = baseTimeseriesConditions(query, intervalMs);
    if (query.type !== undefined) {
      conditions.push('event_type = {eventType:String}');
      parameters.eventType = query.type;
    }
    if (query.name !== undefined) {
      conditions.push('event_name = {eventName:String}');
      parameters.eventName = query.name;
    }
    if (query.release !== undefined) {
      conditions.push('release_version = {releaseVersion:String}');
      parameters.releaseVersion = query.release;
    }
    if (query.sessionId !== undefined) {
      conditions.push('session_id = {sessionId:String}');
      parameters.sessionId = query.sessionId;
    }
    if (query.pageId !== undefined) {
      conditions.push('page_id = {pageId:String}');
      parameters.pageId = query.pageId;
    }
    if (query.fingerprint !== undefined) {
      conditions.push('error_fingerprint = {errorFingerprint:String}');
      parameters.errorFingerprint = query.fingerprint;
    }
    appendDimensionFilterClauses(conditions, parameters, query);
    if (query.query !== undefined) {
      if (query.type !== 'error' && query.type !== 'interaction') {
        throw new Error('Substring search is only permitted for error or interaction events');
      }
      appendSubstringSearchClause(conditions, parameters, query.type, query.query);
    }
    await appendClickHouseLogicalExpiryClause(conditions, parameters, this.#retention);

    const whereSql = conditions.join('\n          AND ');
    const settings = clickHouseExecutionSettingsClause(this.#guards);
    const totalsResult = await this.#client.query({
      query: `
        SELECT
          intDiv(timestamp_ms, {intervalMs:UInt64}) * {intervalMs:UInt64} AS bucket_ms,
          count() AS event_count,
          uniqExactIf(session_id, session_id != '') AS affected_session_count
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${whereSql}
        GROUP BY bucket_ms
        ORDER BY bucket_ms ASC
        ${settings}
      `,
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(eventsBucketRowSchema).parse(await totalsResult.json());
    const byBucket = new Map(rows.map((row) => [row.bucket_ms, row]));
    const buckets: EventsTimeseriesBucket[] = window.bucketStarts.map((timestamp) => {
      const row = byBucket.get(timestamp);
      return {
        timestamp,
        count: row?.event_count ?? 0,
        affectedSessionCount: row?.affected_session_count ?? 0,
      };
    });

    const baseResponse: EventsTimeseriesResponse = {
      interval: window.interval,
      from: window.alignedFrom,
      to: window.alignedTo,
      requestedFrom: query.from,
      requestedTo: query.to,
      timezone: 'UTC',
      units: {
        count: 'events',
        affectedSessionCount: 'sessions',
      },
      buckets,
    };

    if (query.groupBy === undefined) return baseResponse;

    const groupExpression = query.groupBy === 'type' ? 'event_type' : 'release_version';
    const seriesWhereSql =
      query.groupBy === 'release' ? `${whereSql}\n          AND release_version != ''` : whereSql;
    const seriesParameters = {
      ...parameters,
      maxSeries: MAX_TIMESERIES_SERIES,
    };

    const [seriesResult, seriesCountResult] = await Promise.all([
      this.#client.query({
        query: `
          WITH top_series AS (
            SELECT ${groupExpression} AS series_key
            FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
            WHERE ${seriesWhereSql}
            GROUP BY series_key
            ORDER BY count() DESC, series_key ASC
            LIMIT {maxSeries:UInt16}
          )
          SELECT
            ${groupExpression} AS series_key,
            intDiv(timestamp_ms, {intervalMs:UInt64}) * {intervalMs:UInt64} AS bucket_ms,
            count() AS event_count,
            uniqExactIf(session_id, session_id != '') AS affected_session_count
          FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
          WHERE ${seriesWhereSql}
            AND ${groupExpression} IN (SELECT series_key FROM top_series)
          GROUP BY series_key, bucket_ms
          ORDER BY series_key ASC, bucket_ms ASC
          ${settings}
        `,
        query_params: seriesParameters,
        format: 'JSONEachRow',
      }),
      this.#client.query({
        query: `
          SELECT uniqExact(${groupExpression}) AS series_count
          FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
          WHERE ${seriesWhereSql}
          ${settings}
        `,
        query_params: parameters,
        format: 'JSONEachRow',
      }),
    ]);

    const seriesRows = z.array(eventsSeriesRowSchema).parse(await seriesResult.json());
    const countRows = z.array(distinctSeriesCountRowSchema).parse(await seriesCountResult.json());
    const distinctSeriesCount = countRows[0]?.series_count ?? 0;

    const grouped = new Map<string, Map<number, { count: number; affectedSessionCount: number }>>();
    const totals = new Map<string, number>();
    for (const row of seriesRows) {
      let bucketMap = grouped.get(row.series_key);
      if (bucketMap === undefined) {
        bucketMap = new Map();
        grouped.set(row.series_key, bucketMap);
      }
      bucketMap.set(row.bucket_ms, {
        count: row.event_count,
        affectedSessionCount: row.affected_session_count,
      });
      totals.set(row.series_key, (totals.get(row.series_key) ?? 0) + row.event_count);
    }

    const sortedKeys = Array.from(grouped.keys())
      // oxlint-disable-next-line unicorn/no-array-sort -- Fresh array from Map keys; tsconfig targets ES2022 without toSorted.
      .sort(
        (left, right) =>
          (totals.get(right) ?? 0) - (totals.get(left) ?? 0) || left.localeCompare(right),
      )
      .slice(0, MAX_TIMESERIES_SERIES);
    const series: EventsTimeseriesSeries[] = sortedKeys.map((key) => {
      const bucketMap = grouped.get(key);
      return {
        key,
        totalCount: totals.get(key) ?? 0,
        buckets: window.bucketStarts.map((timestamp) => {
          const entry = bucketMap?.get(timestamp);
          return {
            timestamp,
            count: entry?.count ?? 0,
            affectedSessionCount: entry?.affectedSessionCount ?? 0,
          };
        }),
      };
    });

    return {
      ...baseResponse,
      groupBy: query.groupBy,
      series,
      truncatedSeriesCount: Math.max(0, distinctSeriesCount - series.length),
    };
  }

  async issues(query: IssuesTimeseriesQuery): Promise<IssuesTimeseriesResponse> {
    const window = resolveTimeseriesWindow(query.from, query.to, query.interval);
    const intervalMs = TIMESERIES_INTERVAL_MS[window.interval];
    const { conditions, parameters } = baseTimeseriesConditions(query, intervalMs);
    conditions.push("event_type = 'error'", "error_fingerprint != ''");
    if (query.name !== undefined) {
      conditions.push('event_name = {eventName:String}');
      parameters.eventName = query.name;
    }
    if (query.release !== undefined) {
      conditions.push('release_version = {releaseVersion:String}');
      parameters.releaseVersion = query.release;
    }
    if (query.fingerprint !== undefined) {
      conditions.push('error_fingerprint = {errorFingerprint:String}');
      parameters.errorFingerprint = query.fingerprint;
    }
    appendDimensionFilterClauses(conditions, parameters, query);
    if (query.query !== undefined) {
      appendSubstringSearchClause(conditions, parameters, 'error', query.query);
    }
    await appendClickHouseLogicalExpiryClause(conditions, parameters, this.#retention);

    const result = await this.#client.query({
      query: `
        SELECT
          intDiv(timestamp_ms, {intervalMs:UInt64}) * {intervalMs:UInt64} AS bucket_ms,
          count() AS occurrence_count,
          uniqExact(error_fingerprint) AS issue_count,
          uniqExactIf(session_id, session_id != '') AS affected_session_count
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${conditions.join('\n          AND ')}
        GROUP BY bucket_ms
        ORDER BY bucket_ms ASC
        ${clickHouseExecutionSettingsClause(this.#guards)}
      `,
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(issuesBucketRowSchema).parse(await result.json());
    const byBucket = new Map(rows.map((row) => [row.bucket_ms, row]));
    const buckets: IssuesTimeseriesBucket[] = window.bucketStarts.map((timestamp) => {
      const row = byBucket.get(timestamp);
      return {
        timestamp,
        occurrenceCount: row?.occurrence_count ?? 0,
        issueCount: row?.issue_count ?? 0,
        affectedSessionCount: row?.affected_session_count ?? 0,
      };
    });

    return {
      interval: window.interval,
      from: window.alignedFrom,
      to: window.alignedTo,
      requestedFrom: query.from,
      requestedTo: query.to,
      timezone: 'UTC',
      units: {
        occurrenceCount: 'errors',
        issueCount: 'issues',
        affectedSessionCount: 'sessions',
      },
      buckets,
    };
  }

  async performance(query: PerformanceTimeseriesQuery): Promise<PerformanceTimeseriesResponse> {
    const window = resolveTimeseriesWindow(query.from, query.to, query.interval);
    const intervalMs = TIMESERIES_INTERVAL_MS[window.interval];
    const { conditions, parameters } = baseTimeseriesConditions(query, intervalMs);
    conditions.push(
      "event_type = 'performance'",
      "JSONExtractString(payload_json, 'metric') IN ('lcp', 'inp', 'cls', 'fcp', 'ttfb', 'long_task', 'navigation', 'resource_timing')",
      "JSONExtractString(payload_json, 'unit') IN ('ms', 'score')",
      "JSONExtractFloat(payload_json, 'value') >= 0",
    );
    if (query.metric !== undefined) {
      conditions.push("JSONExtractString(payload_json, 'metric') = {metric:String}");
      parameters.metric = query.metric;
    }
    if (query.release !== undefined) {
      conditions.push('release_version = {releaseVersion:String}');
      parameters.releaseVersion = query.release;
    }
    appendDimensionFilterClauses(conditions, parameters, query);
    await appendClickHouseLogicalExpiryClause(conditions, parameters, this.#retention);

    const unit = query.metric === undefined ? null : performanceMetricUnit(query.metric);
    const percentileSelect =
      unit === null
        ? 'NULL AS p75_value,\n          NULL AS p95_value,'
        : `quantileExact(0.75)(JSONExtractFloat(payload_json, 'value')) AS p75_value,
          quantileExact(0.95)(JSONExtractFloat(payload_json, 'value')) AS p95_value,`;

    const result = await this.#client.query({
      query: `
        SELECT
          intDiv(timestamp_ms, {intervalMs:UInt64}) * {intervalMs:UInt64} AS bucket_ms,
          count() AS sample_count,
          ${percentileSelect}
          countIf(JSONExtractString(payload_json, 'rating') = 'good') AS good_count,
          countIf(JSONExtractString(payload_json, 'rating') = 'needs_improvement') AS needs_improvement_count,
          countIf(JSONExtractString(payload_json, 'rating') = 'poor') AS poor_count
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${conditions.join('\n          AND ')}
        GROUP BY bucket_ms
        ORDER BY bucket_ms ASC
        ${clickHouseExecutionSettingsClause(this.#guards)}
      `,
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(performanceBucketRowSchema).parse(await result.json());
    const byBucket = new Map(rows.map((row) => [row.bucket_ms, row]));
    const buckets: PerformanceTimeseriesBucket[] = window.bucketStarts.map((timestamp) => {
      const row = byBucket.get(timestamp);
      if (row === undefined || row.sample_count === 0) {
        return {
          timestamp,
          sampleCount: 0,
          p75: null,
          p95: null,
          goodCount: 0,
          needsImprovementCount: 0,
          poorCount: 0,
        };
      }
      return {
        timestamp,
        sampleCount: row.sample_count,
        p75: unit === null ? null : row.p75_value,
        p95: unit === null ? null : row.p95_value,
        goodCount: row.good_count,
        needsImprovementCount: row.needs_improvement_count,
        poorCount: row.poor_count,
      };
    });

    return {
      interval: window.interval,
      from: window.alignedFrom,
      to: window.alignedTo,
      requestedFrom: query.from,
      requestedTo: query.to,
      timezone: 'UTC',
      ...(query.metric === undefined ? {} : { metric: query.metric }),
      unit,
      units: {
        sampleCount: 'samples',
        goodCount: 'samples',
        needsImprovementCount: 'samples',
        poorCount: 'samples',
        ...(unit === null ? {} : { p75: unit, p95: unit }),
      },
      buckets,
    };
  }

  async network(query: NetworkTimeseriesQuery): Promise<NetworkTimeseriesResponse> {
    const window = resolveTimeseriesWindow(query.from, query.to, query.interval);
    const intervalMs = TIMESERIES_INTERVAL_MS[window.interval];
    const { conditions, parameters } = baseTimeseriesConditions(query, intervalMs);
    conditions.push(
      "event_type = 'network'",
      "JSONExtractString(payload_json, 'initiator') IN ('fetch', 'xhr', 'resource')",
      "JSONExtractString(payload_json, 'request', 'method') != ''",
      "JSONExtractString(payload_json, 'request', 'url') != ''",
      "JSONExtractFloat(payload_json, 'timing', 'duration') >= 0",
    );
    if (query.initiator !== undefined) {
      conditions.push("JSONExtractString(payload_json, 'initiator') = {initiator:String}");
      parameters.initiator = query.initiator;
    }
    if (query.method !== undefined) {
      conditions.push("JSONExtractString(payload_json, 'request', 'method') = {method:String}");
      parameters.method = query.method;
    }
    if (query.success !== undefined) {
      conditions.push("JSONExtractBool(payload_json, 'success') = {success:Bool}");
      parameters.success = query.success;
    }
    if (query.release !== undefined) {
      conditions.push('release_version = {releaseVersion:String}');
      parameters.releaseVersion = query.release;
    }
    appendDimensionFilterClauses(conditions, parameters, query);
    await appendClickHouseLogicalExpiryClause(conditions, parameters, this.#retention);

    const result = await this.#client.query({
      query: `
        SELECT
          intDiv(timestamp_ms, {intervalMs:UInt64}) * {intervalMs:UInt64} AS bucket_ms,
          count() AS request_count,
          countIf(NOT JSONExtractBool(payload_json, 'success')) AS failure_count,
          quantileExact(0.75)(JSONExtractFloat(payload_json, 'timing', 'duration')) AS p75_duration,
          quantileExact(0.95)(JSONExtractFloat(payload_json, 'timing', 'duration')) AS p95_duration
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${conditions.join('\n          AND ')}
        GROUP BY bucket_ms
        ORDER BY bucket_ms ASC
        ${clickHouseExecutionSettingsClause(this.#guards)}
      `,
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(networkBucketRowSchema).parse(await result.json());
    const byBucket = new Map(rows.map((row) => [row.bucket_ms, row]));
    const buckets: NetworkTimeseriesBucket[] = window.bucketStarts.map((timestamp) => {
      const row = byBucket.get(timestamp);
      if (row === undefined || row.request_count === 0) {
        return {
          timestamp,
          requestCount: 0,
          failureCount: 0,
          failureRate: null,
          p75Duration: null,
          p95Duration: null,
        };
      }
      return {
        timestamp,
        requestCount: row.request_count,
        failureCount: row.failure_count,
        failureRate: row.failure_count / row.request_count,
        p75Duration: row.p75_duration,
        p95Duration: row.p95_duration,
      };
    });

    return {
      interval: window.interval,
      from: window.alignedFrom,
      to: window.alignedTo,
      requestedFrom: query.from,
      requestedTo: query.to,
      timezone: 'UTC',
      units: {
        requestCount: 'requests',
        failureCount: 'requests',
        failureRate: 'ratio',
        p75Duration: 'ms',
        p95Duration: 'ms',
      },
      buckets,
    };
  }
}
