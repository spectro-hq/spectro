import { z } from 'zod';

import {
  encodeReleaseCursor,
  type ReleaseHealth,
  type ReleaseListPage,
  type ReleaseListQuery,
  type ReleaseQueryStore,
} from './releases.js';
import {
  appendClickHouseLogicalExpiryClause,
  baseClickHouseParams,
  CLICKHOUSE_EVENTS_TABLE,
  nonNegativeSafeIntegerSchema,
  paginateClickHouseRows,
  type ClickHouseJsonEachRowClient,
  type ClickHouseRetentionOptions,
} from './clickhouse-shared.js';

const rowSchema = z.object({
  release_version: z.string().min(1).max(128),
  event_count: nonNegativeSafeIntegerSchema,
  error_count: nonNegativeSafeIntegerSchema,
  affected_session_count: nonNegativeSafeIntegerSchema,
  poor_performance_count: nonNegativeSafeIntegerSchema,
  network_failure_count: nonNegativeSafeIntegerSchema,
  first_seen_ms: nonNegativeSafeIntegerSchema,
  last_seen_ms: nonNegativeSafeIntegerSchema,
  latest_event_id: z.string(),
});

export type ClickHouseReleaseQueryClient = ClickHouseJsonEachRowClient;

function toRelease(row: z.infer<typeof rowSchema>): ReleaseHealth {
  return {
    release: row.release_version,
    eventCount: row.event_count,
    errorCount: row.error_count,
    affectedSessionCount: row.affected_session_count,
    poorPerformanceCount: row.poor_performance_count,
    networkFailureCount: row.network_failure_count,
    firstSeen: row.first_seen_ms,
    lastSeen: row.last_seen_ms,
    latestEventId: row.latest_event_id,
  };
}

export class ClickHouseReleaseQueryStore implements ReleaseQueryStore {
  readonly #client: ClickHouseReleaseQueryClient;
  readonly #retention: ClickHouseRetentionOptions | undefined;

  constructor(client: ClickHouseReleaseQueryClient, retention?: ClickHouseRetentionOptions) {
    this.#client = client;
    this.#retention = retention;
  }

  async list(query: ReleaseListQuery): Promise<ReleaseListPage> {
    const conditions = [
      'project_id = {projectId:String}',
      'environment = {environment:String}',
      'timestamp_ms >= {fromMs:UInt64}',
      'timestamp_ms <= {toMs:UInt64}',
      "release_version != ''",
    ];
    const parameters = baseClickHouseParams(query);
    const expiryActive = await appendClickHouseLogicalExpiryClause(
      conditions,
      parameters,
      this.#retention,
    );
    const cursorClause = query.cursor
      ? expiryActive
        ? 'HAVING release_version < {cursorRelease:String}'
        : `HAVING last_seen_ms < {cursorLastSeen:UInt64}
          OR (last_seen_ms = {cursorLastSeen:UInt64} AND release_version < {cursorRelease:String})`
      : '';
    if (query.cursor) {
      if (!expiryActive) {
        parameters.cursorLastSeen = String(query.cursor.lastSeen);
      }
      parameters.cursorRelease = query.cursor.release;
    }
    const orderByClause = expiryActive
      ? 'ORDER BY release_version DESC'
      : 'ORDER BY last_seen_ms DESC, release_version DESC';
    const result = await this.#client.query({
      query: `
        SELECT
          release_version,
          count() AS event_count,
          countIf(event_type = 'error') AS error_count,
          uniqExactIf(session_id, session_id != '') AS affected_session_count,
          countIf(event_type = 'performance' AND JSONExtractString(payload_json, 'rating') = 'poor') AS poor_performance_count,
          countIf(event_type = 'network' AND JSONExtractBool(payload_json, 'success') = false) AS network_failure_count,
          min(timestamp_ms) AS first_seen_ms,
          max(timestamp_ms) AS last_seen_ms,
          argMax(toString(event_id), tuple(timestamp_ms, event_id)) AS latest_event_id
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${conditions.join('\n          AND ')}
        GROUP BY release_version
        ${cursorClause}
        ${orderByClause}
        LIMIT {rowLimit:UInt16}
      `,
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(rowSchema).parse(await result.json());
    return paginateClickHouseRows(rows, query.limit, toRelease, (last) =>
      encodeReleaseCursor({ lastSeen: last.lastSeen, release: last.release }),
    );
  }
}
