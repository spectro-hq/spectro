import { z } from 'zod';

import {
  encodeIssueCursor,
  type ErrorIssueSummary,
  type IssueListPage,
  type IssueListQuery,
  type IssueQueryStore,
} from './issues.js';
import {
  appendClickHouseLogicalExpiryClause,
  appendDimensionFilterClauses,
  appendSubstringSearchClause,
  baseClickHouseParams,
  CLICKHOUSE_EVENTS_TABLE,
  clickHouseExecutionSettingsClause,
  nonNegativeSafeIntegerSchema,
  paginateClickHouseRows,
  resolveClickHouseExecutionGuards,
  type ClickHouseExecutionGuards,
  type ClickHouseJsonEachRowClient,
  type ClickHouseRetentionOptions,
} from './clickhouse-shared.js';

const issueRowSchema = z
  .object({
    error_fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
    error_name: z.string().max(256),
    error_message: z.string().min(1).max(2_048),
    occurrence_count: nonNegativeSafeIntegerSchema,
    affected_session_count: nonNegativeSafeIntegerSchema,
    affected_user_count: nonNegativeSafeIntegerSchema,
    first_seen_ms: nonNegativeSafeIntegerSchema,
    last_seen_ms: nonNegativeSafeIntegerSchema,
    latest_event_id: z.string(),
    latest_page_path: z.string().max(2_048),
    latest_release: z.string().max(128),
  })
  .strict();

export type ClickHouseIssueQueryClient = ClickHouseJsonEachRowClient;

function toIssue(row: z.infer<typeof issueRowSchema>): ErrorIssueSummary {
  return {
    fingerprint: row.error_fingerprint,
    ...(row.error_name.length > 0 ? { name: row.error_name } : {}),
    message: row.error_message,
    occurrenceCount: row.occurrence_count,
    affectedSessionCount: row.affected_session_count,
    affectedUserCount: row.affected_user_count,
    firstSeen: row.first_seen_ms,
    lastSeen: row.last_seen_ms,
    latestEventId: row.latest_event_id,
    ...(row.latest_page_path.length > 0 ? { latestPagePath: row.latest_page_path } : {}),
    ...(row.latest_release.length > 0 ? { latestRelease: row.latest_release } : {}),
  };
}

export class ClickHouseIssueQueryStore implements IssueQueryStore {
  readonly #client: ClickHouseIssueQueryClient;
  readonly #guards: ClickHouseExecutionGuards;
  readonly #retention: ClickHouseRetentionOptions | undefined;

  constructor(
    client: ClickHouseIssueQueryClient,
    guards: Partial<ClickHouseExecutionGuards> = {},
    retention?: ClickHouseRetentionOptions,
  ) {
    this.#client = client;
    this.#guards = resolveClickHouseExecutionGuards(guards);
    this.#retention = retention;
  }

  async list(query: IssueListQuery): Promise<IssueListPage> {
    const conditions = [
      'project_id = {projectId:String}',
      'environment = {environment:String}',
      "event_type = 'error'",
      "error_fingerprint != ''",
      'timestamp_ms >= {fromMs:UInt64}',
      'timestamp_ms <= {toMs:UInt64}',
    ];
    const parameters = baseClickHouseParams(query);

    if (query.name !== undefined) {
      conditions.push('event_name = {eventName:String}');
      parameters.eventName = query.name;
    }
    if (query.release !== undefined) {
      conditions.push('release_version = {releaseVersion:String}');
      parameters.releaseVersion = query.release;
    }
    appendDimensionFilterClauses(conditions, parameters, query);
    if (query.query !== undefined) {
      appendSubstringSearchClause(conditions, parameters, 'error', query.query);
    }
    const expiryActive = await appendClickHouseLogicalExpiryClause(
      conditions,
      parameters,
      this.#retention,
    );

    const cursorClause =
      query.cursor === undefined
        ? ''
        : expiryActive
          ? 'HAVING error_fingerprint < {cursorFingerprint:String}'
          : `HAVING last_seen_ms < {cursorLastSeen:UInt64}
          OR (last_seen_ms = {cursorLastSeen:UInt64} AND error_fingerprint < {cursorFingerprint:String})`;
    if (query.cursor !== undefined) {
      if (!expiryActive) {
        parameters.cursorLastSeen = String(query.cursor.lastSeen);
      }
      parameters.cursorFingerprint = query.cursor.fingerprint;
    }
    const orderByClause = expiryActive
      ? 'ORDER BY error_fingerprint DESC'
      : 'ORDER BY last_seen_ms DESC, error_fingerprint DESC';
    const result = await this.#client.query({
      query: `
        SELECT
          error_fingerprint,
          argMax(JSONExtractString(payload_json, 'name'), tuple(timestamp_ms, event_id)) AS error_name,
          argMax(JSONExtractString(payload_json, 'message'), tuple(timestamp_ms, event_id)) AS error_message,
          count() AS occurrence_count,
          uniqExactIf(session_id, session_id != '') AS affected_session_count,
          uniqExactIf(if(user_id != '', concat('user:', user_id), concat('anonymous:', anonymous_id)), user_id != '' OR anonymous_id != '') AS affected_user_count,
          min(timestamp_ms) AS first_seen_ms,
          max(timestamp_ms) AS last_seen_ms,
          argMax(toString(event_id), tuple(timestamp_ms, event_id)) AS latest_event_id,
          argMax(page_path, tuple(timestamp_ms, event_id)) AS latest_page_path,
          argMax(release_version, tuple(timestamp_ms, event_id)) AS latest_release
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${conditions.join('\n          AND ')}
        GROUP BY error_fingerprint
        ${cursorClause}
        ${orderByClause}
        LIMIT {rowLimit:UInt16}
        ${clickHouseExecutionSettingsClause(this.#guards)}
      `,
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(issueRowSchema).parse(await result.json());
    return paginateClickHouseRows(rows, query.limit, toIssue, (last) =>
      encodeIssueCursor({ lastSeen: last.lastSeen, fingerprint: last.fingerprint }),
    );
  }
}
