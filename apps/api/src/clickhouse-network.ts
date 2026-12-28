import { z } from 'zod';

import {
  encodeNetworkCursor,
  networkInitiatorSchema,
  type NetworkGroup,
  type NetworkListPage,
  type NetworkListQuery,
  type NetworkQueryStore,
} from './network.js';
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
  initiator: networkInitiatorSchema,
  method: z.string().regex(/^[A-Z]{1,16}$/),
  request_url: z.string().min(1).max(2_048),
  page_path: z.string().max(2_048),
  request_count: nonNegativeSafeIntegerSchema,
  failure_count: nonNegativeSafeIntegerSchema,
  affected_session_count: nonNegativeSafeIntegerSchema,
  average_duration: nonNegativeFiniteNumberSchema,
  p75_duration: nonNegativeFiniteNumberSchema,
  p95_duration: nonNegativeFiniteNumberSchema,
  status_2xx_count: nonNegativeSafeIntegerSchema,
  status_3xx_count: nonNegativeSafeIntegerSchema,
  status_4xx_count: nonNegativeSafeIntegerSchema,
  status_5xx_count: nonNegativeSafeIntegerSchema,
  transport_failure_count: nonNegativeSafeIntegerSchema,
  first_seen_ms: nonNegativeSafeIntegerSchema,
  last_seen_ms: nonNegativeSafeIntegerSchema,
  latest_event_id: z.string(),
  latest_status: nonNegativeSafeIntegerSchema,
  latest_release: z.string().max(128),
});

export type ClickHouseNetworkQueryClient = ClickHouseJsonEachRowClient;

function toGroup(row: z.infer<typeof rowSchema>): NetworkGroup {
  return {
    initiator: row.initiator,
    method: row.method,
    url: row.request_url,
    ...(row.page_path ? { pagePath: row.page_path } : {}),
    requestCount: row.request_count,
    failureCount: row.failure_count,
    affectedSessionCount: row.affected_session_count,
    averageDuration: row.average_duration,
    p75Duration: row.p75_duration,
    p95Duration: row.p95_duration,
    status2xxCount: row.status_2xx_count,
    status3xxCount: row.status_3xx_count,
    status4xxCount: row.status_4xx_count,
    status5xxCount: row.status_5xx_count,
    transportFailureCount: row.transport_failure_count,
    firstSeen: row.first_seen_ms,
    lastSeen: row.last_seen_ms,
    latestEventId: row.latest_event_id,
    ...(row.latest_status > 0 ? { latestStatus: row.latest_status } : {}),
    ...(row.latest_release ? { latestRelease: row.latest_release } : {}),
  };
}

export class ClickHouseNetworkQueryStore implements NetworkQueryStore {
  readonly #client: ClickHouseNetworkQueryClient;
  readonly #guards: ClickHouseExecutionGuards;
  readonly #retention: ClickHouseRetentionOptions | undefined;

  constructor(
    client: ClickHouseNetworkQueryClient,
    guards: Partial<ClickHouseExecutionGuards> = {},
    retention?: ClickHouseRetentionOptions,
  ) {
    this.#client = client;
    this.#guards = resolveClickHouseExecutionGuards(guards);
    this.#retention = retention;
  }

  async list(query: NetworkListQuery): Promise<NetworkListPage> {
    const conditions = [
      'project_id = {projectId:String}',
      'environment = {environment:String}',
      "event_type = 'network'",
      'timestamp_ms >= {fromMs:UInt64}',
      'timestamp_ms <= {toMs:UInt64}',
      "JSONExtractString(payload_json, 'initiator') IN ('fetch', 'xhr', 'resource')",
      "JSONExtractString(payload_json, 'request', 'method') != ''",
      "JSONExtractString(payload_json, 'request', 'url') != ''",
      "JSONExtractFloat(payload_json, 'timing', 'duration') >= 0",
    ];
    const parameters = baseClickHouseParams(query);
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
    const expiryActive = await appendClickHouseLogicalExpiryClause(
      conditions,
      parameters,
      this.#retention,
    );
    const cursorClause = query.cursor
      ? expiryActive
        ? 'HAVING tuple(initiator, method, request_url, page_path) < tuple({cursorInitiator:String}, {cursorMethod:String}, {cursorUrl:String}, {cursorPagePath:String})'
        : `HAVING tuple(last_seen_ms, initiator, method, request_url, page_path)
          < tuple({cursorLastSeen:UInt64}, {cursorInitiator:String}, {cursorMethod:String}, {cursorUrl:String}, {cursorPagePath:String})`
      : '';
    if (query.cursor) {
      if (!expiryActive) {
        parameters.cursorLastSeen = String(query.cursor.lastSeen);
      }
      parameters.cursorInitiator = query.cursor.initiator;
      parameters.cursorMethod = query.cursor.method;
      parameters.cursorUrl = query.cursor.url;
      parameters.cursorPagePath = query.cursor.pagePath;
    }
    const orderByClause = expiryActive
      ? 'ORDER BY initiator DESC, method DESC, request_url DESC, page_path DESC'
      : 'ORDER BY last_seen_ms DESC, initiator DESC, method DESC, request_url DESC, page_path DESC';
    const result = await this.#client.query({
      query: `
        SELECT
          JSONExtractString(payload_json, 'initiator') AS initiator,
          JSONExtractString(payload_json, 'request', 'method') AS method,
          JSONExtractString(payload_json, 'request', 'url') AS request_url,
          page_path,
          count() AS request_count,
          countIf(NOT JSONExtractBool(payload_json, 'success')) AS failure_count,
          uniqExactIf(session_id, session_id != '') AS affected_session_count,
          avg(JSONExtractFloat(payload_json, 'timing', 'duration')) AS average_duration,
          quantileExact(0.75)(JSONExtractFloat(payload_json, 'timing', 'duration')) AS p75_duration,
          quantileExact(0.95)(JSONExtractFloat(payload_json, 'timing', 'duration')) AS p95_duration,
          countIf(JSONExtractUInt(payload_json, 'response', 'status') BETWEEN 200 AND 299) AS status_2xx_count,
          countIf(JSONExtractUInt(payload_json, 'response', 'status') BETWEEN 300 AND 399) AS status_3xx_count,
          countIf(JSONExtractUInt(payload_json, 'response', 'status') BETWEEN 400 AND 499) AS status_4xx_count,
          countIf(JSONExtractUInt(payload_json, 'response', 'status') BETWEEN 500 AND 599) AS status_5xx_count,
          countIf(NOT JSONExtractBool(payload_json, 'success') AND JSONExtractUInt(payload_json, 'response', 'status') = 0) AS transport_failure_count,
          min(timestamp_ms) AS first_seen_ms,
          max(timestamp_ms) AS last_seen_ms,
          argMax(toString(event_id), tuple(timestamp_ms, event_id)) AS latest_event_id,
          argMax(JSONExtractUInt(payload_json, 'response', 'status'), tuple(timestamp_ms, event_id)) AS latest_status,
          argMax(release_version, tuple(timestamp_ms, event_id)) AS latest_release
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${conditions.join('\n          AND ')}
        GROUP BY initiator, method, request_url, page_path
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
      encodeNetworkCursor({
        lastSeen: last.lastSeen,
        initiator: last.initiator,
        method: last.method,
        url: last.url,
        pagePath: last.pagePath ?? '',
      }),
    );
  }
}
