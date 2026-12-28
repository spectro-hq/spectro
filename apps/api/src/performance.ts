import { z } from 'zod';

import {
  enrichedDimensionFilterPartials,
  enrichedDimensionFilterShape,
  validateTagFilterPair,
  type EnrichedDimensionFilters,
} from './query-filters.js';
import {
  decodeBase64UrlCursor,
  encodeBase64UrlCursor,
  integerInputSchema,
  validateQueryTimeRange,
} from './query-shared.js';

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

export const performanceListQuerySchema = z
  .object({
    environment: z.string().min(1).max(64),
    from: integerInputSchema,
    to: integerInputSchema,
    metric: performanceMetricSchema,
    release: z.string().min(1).max(128),
    ...enrichedDimensionFilterShape,
    limit: integerInputSchema.pipe(z.number().min(1).max(100)).default(50),
    cursor: z.string().min(1).max(4_096),
  })
  .partial({
    metric: true,
    release: true,
    ...enrichedDimensionFilterPartials,
    cursor: true,
  })
  .strict()
  .superRefine((value, context) => {
    validateQueryTimeRange(value, context);
    validateTagFilterPair(value, context);
  });

const performanceUnitSchema = z.enum(['ms', 'score']);

const performanceCursorSchema = z
  .object({
    lastSeen: z.number().int().nonnegative().safe(),
    metric: performanceMetricSchema,
    unit: performanceUnitSchema,
    pagePath: z.string().max(2_048),
  })
  .strict();

export type PerformanceMetric = z.infer<typeof performanceMetricSchema>;

export interface PerformanceCursor {
  readonly lastSeen: number;
  readonly metric: PerformanceMetric;
  readonly unit: 'ms' | 'score';
  readonly pagePath: string;
}

export interface PerformanceListQuery extends EnrichedDimensionFilters {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly metric?: PerformanceMetric;
  readonly release?: string;
  readonly limit: number;
  readonly cursor?: PerformanceCursor;
}

export interface PerformanceGroup {
  readonly metric: PerformanceMetric;
  readonly unit: 'ms' | 'score';
  readonly pagePath?: string;
  readonly sampleCount: number;
  readonly affectedSessionCount: number;
  readonly average: number;
  readonly p75: number;
  readonly p95: number;
  readonly goodCount: number;
  readonly needsImprovementCount: number;
  readonly poorCount: number;
  readonly firstSeen: number;
  readonly lastSeen: number;
  readonly latestEventId: string;
  readonly latestRelease?: string;
}

export interface PerformanceListPage {
  readonly data: readonly PerformanceGroup[];
  readonly nextCursor?: string;
}

export interface PerformanceQueryStore {
  list(query: PerformanceListQuery): Promise<PerformanceListPage>;
}

export class InvalidPerformanceCursorError extends Error {
  constructor() {
    super('Invalid performance query cursor');
    this.name = 'InvalidPerformanceCursorError';
  }
}

export function encodePerformanceCursor(cursor: PerformanceCursor): string {
  return encodeBase64UrlCursor(cursor);
}

export function decodePerformanceCursor(value: string): PerformanceCursor {
  return decodeBase64UrlCursor(
    value,
    performanceCursorSchema,
    () => new InvalidPerformanceCursorError(),
  );
}
