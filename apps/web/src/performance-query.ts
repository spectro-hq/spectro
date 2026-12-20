import { z } from 'zod';
import { fetchApiJson } from './auth-client.js';

import {
  boundedString,
  buildProjectQueryUrl,
  parseBaseSearch,
  type BaseScopedSearch,
  type ProjectRangeQueryInput,
} from './event-query.js';
import {
  enrichedFilterParams,
  parseEnrichedFilterSearch,
  type EnrichedFilterSearch,
} from './timeseries-query.js';

export const performanceMetricSchema = z.enum([
  'lcp',
  'inp',
  'cls',
  'fcp',
  'ttfb',
  'long_task',
  'navigation',
  'resource_timing',
]);

const performanceGroupSchema = z.object({
  metric: performanceMetricSchema,
  unit: z.enum(['ms', 'score']),
  pagePath: z.string().optional(),
  sampleCount: z.number().int().nonnegative(),
  affectedSessionCount: z.number().int().nonnegative(),
  average: z.number().nonnegative(),
  p75: z.number().nonnegative(),
  p95: z.number().nonnegative(),
  goodCount: z.number().int().nonnegative(),
  needsImprovementCount: z.number().int().nonnegative(),
  poorCount: z.number().int().nonnegative(),
  firstSeen: z.number().int().nonnegative(),
  lastSeen: z.number().int().nonnegative(),
  latestEventId: z.string(),
  latestRelease: z.string().optional(),
});

const performancePageSchema = z.object({
  data: z.array(performanceGroupSchema),
  nextCursor: z.string().optional(),
});

export type PerformanceMetric = z.infer<typeof performanceMetricSchema>;
export type PerformanceGroup = z.infer<typeof performanceGroupSchema>;
export type PerformancePage = z.infer<typeof performancePageSchema>;

export interface PerformanceSearch extends BaseScopedSearch, Omit<EnrichedFilterSearch, 'query'> {
  readonly metric?: PerformanceMetric | undefined;
  readonly release?: string | undefined;
}

export function parsePerformanceSearch(search: Record<string, unknown>): PerformanceSearch {
  const metric = performanceMetricSchema.safeParse(search.metric);
  const release = boundedString(search.release, 128);
  return {
    ...parseBaseSearch(search, '24h'),
    ...(metric.success ? { metric: metric.data } : {}),
    ...(release ? { release } : {}),
    ...parseEnrichedFilterSearch(search, { allowQuery: false }),
  };
}

export interface PerformanceQueryInput
  extends ProjectRangeQueryInput, Omit<EnrichedFilterSearch, 'query'> {
  readonly metric?: PerformanceMetric;
  readonly release?: string;
}

export function buildPerformanceQueryUrl(input: PerformanceQueryInput): string {
  const { pagePath, ...rest } = input;
  return buildProjectQueryUrl('performance', input, [
    ['metric', input.metric],
    ['pagePath', pagePath],
    ['release', input.release],
    ...enrichedFilterParams(rest),
  ]);
}

export async function fetchPerformancePage(input: {
  readonly query: PerformanceQueryInput;
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<PerformancePage> {
  return fetchApiJson({
    url: buildPerformanceQueryUrl(input.query),
    schema: performancePageSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Performance query failed',
  });
}
