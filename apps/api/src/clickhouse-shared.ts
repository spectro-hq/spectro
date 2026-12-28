import { resolveClickHouseLogicalExpiryClause, type RetentionPolicyPort } from '@spectro/pipeline';
import { z } from 'zod';

import type { EnrichedDimensionFilters } from './query-filters.js';

export const CLICKHOUSE_EVENTS_TABLE = 'spectro.events_v1';

export interface ClickHouseRetentionOptions {
  readonly retentionPolicy?: RetentionPolicyPort;
  readonly clock?: () => number;
}

export async function appendClickHouseLogicalExpiryClause(
  conditions: string[],
  parameters: Record<string, unknown>,
  options?: ClickHouseRetentionOptions,
): Promise<boolean> {
  const clause = await resolveClickHouseLogicalExpiryClause(
    options?.retentionPolicy,
    (options?.clock ?? Date.now)(),
  );
  if (clause === undefined) {
    return false;
  }
  conditions.push(clause.sql);
  Object.assign(parameters, clause.parameters);
  return true;
}

export interface ClickHouseExecutionGuards {
  readonly maxExecutionTimeSeconds: number;
  readonly maxRowsToRead: number;
  readonly maxBytesToRead: number;
}

export const DEFAULT_CLICKHOUSE_EXECUTION_GUARDS: ClickHouseExecutionGuards = {
  maxExecutionTimeSeconds: 2,
  maxRowsToRead: 2_000_000,
  maxBytesToRead: 268_435_456,
};

const positiveGuardIntegerSchema = z.number().int().positive().safe();

export function resolveClickHouseExecutionGuards(
  overrides: Partial<ClickHouseExecutionGuards> = {},
): ClickHouseExecutionGuards {
  const maxExecutionTimeSeconds = positiveGuardIntegerSchema.parse(
    overrides.maxExecutionTimeSeconds ??
      DEFAULT_CLICKHOUSE_EXECUTION_GUARDS.maxExecutionTimeSeconds,
  );
  const maxRowsToRead = positiveGuardIntegerSchema.parse(
    overrides.maxRowsToRead ?? DEFAULT_CLICKHOUSE_EXECUTION_GUARDS.maxRowsToRead,
  );
  const maxBytesToRead = positiveGuardIntegerSchema.parse(
    overrides.maxBytesToRead ?? DEFAULT_CLICKHOUSE_EXECUTION_GUARDS.maxBytesToRead,
  );
  return { maxExecutionTimeSeconds, maxRowsToRead, maxBytesToRead };
}

export function clickHouseExecutionSettingsClause(guards: ClickHouseExecutionGuards): string {
  return `SETTINGS max_execution_time = ${guards.maxExecutionTimeSeconds}, max_rows_to_read = ${guards.maxRowsToRead}, max_bytes_to_read = ${guards.maxBytesToRead}, read_overflow_mode = 'throw'`;
}

export function appendDimensionFilterClauses(
  conditions: string[],
  parameters: Record<string, unknown>,
  filter: EnrichedDimensionFilters,
): void {
  if (filter.userId !== undefined) {
    conditions.push('user_id = {userId:String}');
    parameters.userId = filter.userId;
  }
  if (filter.anonymousId !== undefined) {
    conditions.push('anonymous_id = {anonymousId:String}');
    parameters.anonymousId = filter.anonymousId;
  }
  if (filter.pagePath !== undefined) {
    conditions.push('page_path = {pagePath:String}');
    parameters.pagePath = filter.pagePath;
  }
  if (filter.traceId !== undefined) {
    conditions.push('trace_id = {traceId:String}');
    parameters.traceId = filter.traceId;
  }
  if (filter.tagKey !== undefined && filter.tagValue !== undefined) {
    conditions.push(
      'mapContains(tags, {tagKey:String}) AND tags[{tagKey:String}] = {tagValue:String}',
    );
    parameters.tagKey = filter.tagKey;
    parameters.tagValue = filter.tagValue;
  }
  if (filter.browserName !== undefined) {
    conditions.push('browser_name = {browserName:String}');
    parameters.browserName = filter.browserName;
  }
  if (filter.osName !== undefined) {
    conditions.push('os_name = {osName:String}');
    parameters.osName = filter.osName;
  }
  if (filter.deviceType !== undefined) {
    conditions.push('device_type = {deviceType:String}');
    parameters.deviceType = filter.deviceType;
  }
}

export function appendSubstringSearchClause(
  conditions: string[],
  parameters: Record<string, unknown>,
  domain: 'error' | 'interaction',
  query: string,
): void {
  if (domain === 'error') {
    conditions.push(
      "positionCaseInsensitiveUTF8(JSONExtractString(payload_json, 'message'), {searchQuery:String}) > 0",
    );
  } else {
    conditions.push(
      "positionCaseInsensitiveUTF8(JSONExtractString(payload_json, 'target', 'monitorId'), {searchQuery:String}) > 0",
    );
  }
  parameters.searchQuery = query;
}

export interface ClickHouseJsonEachRowClient {
  query(request: {
    readonly query: string;
    readonly query_params: Record<string, unknown>;
    readonly format: 'JSONEachRow';
  }): Promise<{ json(): Promise<unknown> }>;
}

export const nonNegativeSafeIntegerSchema = z
  .union([z.string(), z.number()])
  .transform((value, context) => {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      context.addIssue({ code: 'custom', message: 'must be a safe unsigned integer' });
      return z.NEVER;
    }
    return parsed;
  });

export const nonNegativeFiniteNumberSchema = z
  .union([z.string(), z.number()])
  .transform((value, context) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      context.addIssue({ code: 'custom', message: 'must be a non-negative finite number' });
      return z.NEVER;
    }
    return parsed;
  });

export function baseClickHouseParams(query: {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): Record<string, unknown> {
  return {
    projectId: query.projectId,
    environment: query.environment,
    fromMs: String(query.from),
    toMs: String(query.to),
    rowLimit: query.limit + 1,
  };
}

export function paginateClickHouseRows<Row, Item>(
  rows: readonly Row[],
  limit: number,
  mapRow: (row: Row) => Item,
  encodeCursor: (lastItem: Item) => string,
): { readonly data: readonly Item[]; readonly nextCursor?: string } {
  const data = rows.slice(0, limit).map(mapRow);
  const last = data.at(-1);
  const nextCursor = rows.length > limit && last !== undefined ? encodeCursor(last) : undefined;
  return { data, ...(nextCursor === undefined ? {} : { nextCursor }) };
}
