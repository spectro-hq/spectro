import { z } from 'zod';

export const CLICKHOUSE_EVENTS_TABLE = 'spectro.events_v1';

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
