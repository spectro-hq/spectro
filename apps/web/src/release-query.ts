import { z } from 'zod';
import { fetchApiJson } from './auth-client.js';

import {
  buildProjectQueryUrl,
  parseBaseSearch,
  type BaseScopedSearch,
  type ProjectRangeQueryInput,
} from './event-query.js';

const releaseHealthSchema = z.object({
  release: z.string().min(1).max(128),
  eventCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  affectedSessionCount: z.number().int().nonnegative(),
  poorPerformanceCount: z.number().int().nonnegative(),
  networkFailureCount: z.number().int().nonnegative(),
  firstSeen: z.number().int().nonnegative(),
  lastSeen: z.number().int().nonnegative(),
  latestEventId: z.string(),
});

const releasePageSchema = z.object({
  data: z.array(releaseHealthSchema),
  nextCursor: z.string().optional(),
});

export type ReleaseHealth = z.infer<typeof releaseHealthSchema>;
export type ReleasePage = z.infer<typeof releasePageSchema>;

export type ReleaseSearch = BaseScopedSearch;

export function parseReleaseSearch(search: Record<string, unknown>): ReleaseSearch {
  return parseBaseSearch(search, '24h');
}

export function buildReleaseQueryUrl(input: ProjectRangeQueryInput): string {
  const { cursor, ...rest } = input;
  return buildProjectQueryUrl('releases', cursor ? { ...rest, cursor } : rest, [], 20);
}

export async function fetchReleasePage(input: {
  readonly query: ProjectRangeQueryInput;
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<ReleasePage> {
  return fetchApiJson({
    url: buildReleaseQueryUrl(input.query),
    schema: releasePageSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Release query failed',
  });
}
