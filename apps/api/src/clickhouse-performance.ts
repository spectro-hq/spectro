import { z } from 'zod';

import {
  encodePerformanceCursor,
  performanceMetricSchema,
  type PerformanceGroup,
  type PerformanceListPage,
  type PerformanceListQuery,
  type PerformanceQueryStore,
} from './performance.js';
import {
  appendClickHouseLogicalExpiryClause,
  appendDimensionFilterClauses,
  baseClickHouseParams,
  CLICKHOUSE_EVENTS_TABLE,
  clickHouseExecutionSettingsClause,
  nonNegativeFiniteNumberSchema,
  nonNegativeSafeIntegerSchema,
  paginateClickHouseRows,
  resolveClickHouseExecutionGuards,
  type ClickHouseExecutionGuards,
  type ClickHouseJsonEachRowClient,
  type ClickHouseRetentionOptions,
} from './clickhouse-shared.js';

const rowSchema = z.object({
  metric: performanceMetricSchema,
  unit: z.enum(['ms', 'score']),
  page_path: z.string().max(2_048),
  sample_count: nonNegativeSafeIntegerSchema,
  affected_session_count: nonNegativeSafeIntegerSchema,
  average_value: nonNegativeFiniteNumberSchema,
  p75_value: nonNegativeFiniteNumberSchema,
  p95_value: nonNegativeFiniteNumberSchema,
  good_count: nonNegativeSafeIntegerSchema,
  needs_improvement_count: nonNegativeSafeIntegerSchema,
  poor_count: nonNegativeSafeIntegerSchema,
  first_seen_ms: nonNegativeSafeIntegerSchema,
  last_seen_ms: nonNegativeSafeIntegerSchema,
  latest_event_id: z.string(),
  latest_release: z.string().max(128),
});

export type ClickHousePerformanceQueryClient = ClickHouseJsonEachRowClient;

function toGroup(row: z.infer<typeof rowSchema>): PerformanceGroup {
  return {
    metric: row.metric,
    unit: row.unit,
    ...(row.page_path.length > 0 ? { pagePath: row.page_path } : {}),
    sampleCount: row.sample_count,
    affectedSessionCount: row.affected_session_count,
    average: row.average_value,
    p75: row.p75_value,
    p95: row.p95_value,
    goodCount: row.good_count,
    needsImprovementCount: row.needs_improvement_count,
    poorCount: row.poor_count,
    firstSeen: row.first_seen_ms,
    lastSeen: row.last_seen_ms,
    latestEventId: row.latest_event_id,
    ...(row.latest_release.length > 0 ? { latestRelease: row.latest_release } : {}),
  };
}

export class ClickHousePerformanceQueryStore implements PerformanceQueryStore {
  readonly #client: ClickHousePerformanceQueryClient;
  readonly #guards: ClickHouseExecutionGuards;
  readonly #retention: ClickHouseRetentionOptions | undefined;

  constructor(
    client: ClickHousePerformanceQueryClient,
    guards: Partial<ClickHouseExecutionGuards> = {},
    retention?: ClickHouseRetentionOptions,
  ) {
    this.#client = client;
    this.#guards = resolveClickHouseExecutionGuards(guards);
    this.#retention = retention;
  }

  async list(query: PerformanceListQuery): Promise<PerformanceListPage> {
    const conditions = [
      'project_id = {projectId:String}',
      'environment = {environment:String}',
      "event_type = 'performance'",
      'timestamp_ms >= {fromMs:UInt64}',
      'timestamp_ms <= {toMs:UInt64}',
      "JSONExtractString(payload_json, 'metric') IN ('lcp', 'inp', 'cls', 'fcp', 'ttfb', 'long_task', 'navigation', 'resource_timing')",
      "JSONExtractString(payload_json, 'unit') IN ('ms', 'score')",
      "JSONExtractFloat(payload_json, 'value') >= 0",
    ];
    const parameters = baseClickHouseParams(query);
    if (query.metric !== undefined) {
      conditions.push("JSONExtractString(payload_json, 'metric') = {metric:String}");
      parameters.metric = query.metric;
    }
    if (query.release !== undefined) {
      conditions.push('release_version = {releaseVersion:String}');
      parameters.releaseVersion = query.release;
    }
    appendDimensionFilterClauses(conditions, parameters, query);
    const expiryActive = await appendClickHouseLogicalExpiryClause(
      conditions,
      parameters,
      this.#retention,
    );
    const cursorClause = query.cursor
      ? expiryActive
        ? 'HAVING tuple(metric, unit, page_path) < tuple({cursorMetric:String}, {cursorUnit:String}, {cursorPagePath:String})'
        : 'HAVING tuple(last_seen_ms, metric, unit, page_path) < tuple({cursorLastSeen:UInt64}, {cursorMetric:String}, {cursorUnit:String}, {cursorPagePath:String})'
      : '';
    if (query.cursor) {
      if (!expiryActive) {
        parameters.cursorLastSeen = String(query.cursor.lastSeen);
      }
      parameters.cursorMetric = query.cursor.metric;
      parameters.cursorUnit = query.cursor.unit;
      parameters.cursorPagePath = query.cursor.pagePath;
    }
    const orderByClause = expiryActive
      ? 'ORDER BY metric DESC, unit DESC, page_path DESC'
      : 'ORDER BY last_seen_ms DESC, metric DESC, unit DESC, page_path DESC';
    const result = await this.#client.query({
      query: `
        SELECT
          JSONExtractString(payload_json, 'metric') AS metric,
          JSONExtractString(payload_json, 'unit') AS unit,
          page_path,
          count() AS sample_count,
          uniqExactIf(session_id, session_id != '') AS affected_session_count,
          avg(JSONExtractFloat(payload_json, 'value')) AS average_value,
          quantileExact(0.75)(JSONExtractFloat(payload_json, 'value')) AS p75_value,
          quantileExact(0.95)(JSONExtractFloat(payload_json, 'value')) AS p95_value,
          countIf(JSONExtractString(payload_json, 'rating') = 'good') AS good_count,
          countIf(JSONExtractString(payload_json, 'rating') = 'needs_improvement') AS needs_improvement_count,
          countIf(JSONExtractString(payload_json, 'rating') = 'poor') AS poor_count,
          min(timestamp_ms) AS first_seen_ms,
          max(timestamp_ms) AS last_seen_ms,
          argMax(toString(event_id), tuple(timestamp_ms, event_id)) AS latest_event_id,
          argMax(release_version, tuple(timestamp_ms, event_id)) AS latest_release
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${conditions.join('\n          AND ')}
        GROUP BY metric, unit, page_path
        ${cursorClause}
        ${orderByClause}
        LIMIT {rowLimit:UInt16}
        ${clickHouseExecutionSettingsClause(this.#guards)}
      `,
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(rowSchema).parse(await result.json());
    return paginateClickHouseRows(rows, query.limit, toGroup, (last) =>
      encodePerformanceCursor({
        lastSeen: last.lastSeen,
        metric: last.metric,
        unit: last.unit,
        pagePath: last.pagePath ?? '',
      }),
    );
  }
}
