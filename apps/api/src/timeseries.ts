import type { EventType } from '@spectro/protocol';
import { z } from 'zod';

import { networkInitiatorSchema, type NetworkInitiator } from './network.js';
import { performanceMetricSchema, type PerformanceMetric } from './performance.js';
import {
  enrichedDimensionFilterPartials,
  enrichedDimensionFilterShape,
  searchQuerySchema,
  validateQuerySearchRestriction,
  validateTagFilterPair,
  type EnrichedDimensionFilters,
} from './query-filters.js';
import { integerInputSchema, validateQueryTimeRange } from './query-shared.js';

export const TIMESERIES_INTERVALS = ['1m', '5m', '15m', '1h', '1d'] as const;
export type TimeseriesInterval = (typeof TIMESERIES_INTERVALS)[number];

export const TIMESERIES_INTERVAL_MS: Record<TimeseriesInterval, number> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

export const MAX_TIMESERIES_BUCKETS = 366;
export const MAX_TIMESERIES_SERIES = 8;

export const timeseriesIntervalSchema = z.enum(TIMESERIES_INTERVALS);
export const eventsTimeseriesGroupBySchema = z.enum(['type', 'release']);
export type EventsTimeseriesGroupBy = z.infer<typeof eventsTimeseriesGroupBySchema>;

export type PerformanceUnit = 'ms' | 'score';

export function performanceMetricUnit(metric: PerformanceMetric): PerformanceUnit {
  return metric === 'cls' ? 'score' : 'ms';
}

export function alignBucketStartUtc(timestampMs: number, interval: TimeseriesInterval): number {
  const intervalMs = TIMESERIES_INTERVAL_MS[interval];
  return Math.floor(timestampMs / intervalMs) * intervalMs;
}

export function countBucketsForRange(
  from: number,
  to: number,
  interval: TimeseriesInterval,
): number {
  const intervalMs = TIMESERIES_INTERVAL_MS[interval];
  const alignedFrom = alignBucketStartUtc(from, interval);
  const alignedTo = alignBucketStartUtc(to, interval);
  return Math.floor((alignedTo - alignedFrom) / intervalMs) + 1;
}

export function selectDefaultTimeseriesInterval(from: number, to: number): TimeseriesInterval {
  for (const interval of TIMESERIES_INTERVALS) {
    if (countBucketsForRange(from, to, interval) <= MAX_TIMESERIES_BUCKETS) {
      return interval;
    }
  }
  return '1d';
}

export function resolveTimeseriesWindow(
  from: number,
  to: number,
  explicitInterval?: TimeseriesInterval,
): {
  readonly interval: TimeseriesInterval;
  readonly alignedFrom: number;
  readonly alignedTo: number;
  readonly bucketStarts: readonly number[];
} {
  const interval = explicitInterval ?? selectDefaultTimeseriesInterval(from, to);
  const intervalMs = TIMESERIES_INTERVAL_MS[interval];
  const alignedFrom = alignBucketStartUtc(from, interval);
  const alignedTo = alignBucketStartUtc(to, interval);
  const bucketCount = Math.floor((alignedTo - alignedFrom) / intervalMs) + 1;
  if (bucketCount > MAX_TIMESERIES_BUCKETS) {
    throw new Error(
      `Time-series range produces ${bucketCount} buckets, exceeding maximum of ${MAX_TIMESERIES_BUCKETS}`,
    );
  }
  const bucketStarts: number[] = [];
  for (let current = alignedFrom; current <= alignedTo; current += intervalMs) {
    bucketStarts.push(current);
  }
  return { interval, alignedFrom, alignedTo, bucketStarts };
}

function validateBucketLimit(
  value: {
    readonly from: number;
    readonly to: number;
    readonly interval?: TimeseriesInterval | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (value.from > value.to || value.interval === undefined) return;
  const bucketCount = countBucketsForRange(value.from, value.to, value.interval);
  if (bucketCount > MAX_TIMESERIES_BUCKETS) {
    context.addIssue({
      code: 'custom',
      path: ['interval'],
      message: `must produce at most ${MAX_TIMESERIES_BUCKETS} UTC buckets (got ${bucketCount})`,
    });
  }
}

const booleanInputSchema = z
  .union([z.boolean(), z.literal('true'), z.literal('false')])
  .transform((value) => value === true || value === 'true');

const baseTimeseriesShape = {
  environment: z.string().min(1).max(64),
  from: integerInputSchema,
  to: integerInputSchema,
  interval: timeseriesIntervalSchema,
  ...enrichedDimensionFilterShape,
} as const;

const baseTimeseriesPartials = {
  interval: true,
  ...enrichedDimensionFilterPartials,
} as const;

export const eventsTimeseriesQuerySchema = z
  .object({
    ...baseTimeseriesShape,
    type: z.enum(['session', 'page', 'error', 'performance', 'network', 'interaction', 'custom']),
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    release: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    pageId: z.string().min(1).max(128),
    fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
    groupBy: eventsTimeseriesGroupBySchema,
    query: searchQuerySchema,
  })
  .partial({
    ...baseTimeseriesPartials,
    type: true,
    name: true,
    release: true,
    sessionId: true,
    pageId: true,
    fingerprint: true,
    groupBy: true,
    query: true,
  })
  .strict()
  .superRefine((value, context) => {
    validateQueryTimeRange(value, context);
    validateBucketLimit(value, context);
    validateTagFilterPair(value, context);
    validateQuerySearchRestriction(value, context);
  });

export const issuesTimeseriesQuerySchema = z
  .object({
    ...baseTimeseriesShape,
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    release: z.string().min(1).max(128),
    fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
    query: searchQuerySchema,
  })
  .partial({
    ...baseTimeseriesPartials,
    name: true,
    release: true,
    fingerprint: true,
    query: true,
  })
  .strict()
  .superRefine((value, context) => {
    validateQueryTimeRange(value, context);
    validateBucketLimit(value, context);
    validateTagFilterPair(value, context);
  });

export const performanceTimeseriesQuerySchema = z
  .object({
    ...baseTimeseriesShape,
    metric: performanceMetricSchema,
    release: z.string().min(1).max(128),
  })
  .partial({
    ...baseTimeseriesPartials,
    metric: true,
    release: true,
  })
  .strict()
  .superRefine((value, context) => {
    validateQueryTimeRange(value, context);
    validateBucketLimit(value, context);
    validateTagFilterPair(value, context);
  });

export const networkTimeseriesQuerySchema = z
  .object({
    ...baseTimeseriesShape,
    initiator: networkInitiatorSchema,
    method: z.string().regex(/^[A-Z]{1,16}$/, 'must be an uppercase HTTP method'),
    success: booleanInputSchema,
    release: z.string().min(1).max(128),
  })
  .partial({
    ...baseTimeseriesPartials,
    initiator: true,
    method: true,
    success: true,
    release: true,
  })
  .strict()
  .superRefine((value, context) => {
    validateQueryTimeRange(value, context);
    validateBucketLimit(value, context);
    validateTagFilterPair(value, context);
  });

export interface BaseTimeseriesQuery extends EnrichedDimensionFilters {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly interval?: TimeseriesInterval;
}

export interface EventsTimeseriesQuery extends BaseTimeseriesQuery {
  readonly type?: EventType;
  readonly name?: string;
  readonly release?: string;
  readonly sessionId?: string;
  readonly pageId?: string;
  readonly fingerprint?: string;
  readonly groupBy?: EventsTimeseriesGroupBy;
  readonly query?: string;
}

export interface IssuesTimeseriesQuery extends BaseTimeseriesQuery {
  readonly name?: string;
  readonly release?: string;
  readonly fingerprint?: string;
  readonly query?: string;
}

export interface PerformanceTimeseriesQuery extends BaseTimeseriesQuery {
  readonly metric?: PerformanceMetric;
  readonly release?: string;
}

export interface NetworkTimeseriesQuery extends BaseTimeseriesQuery {
  readonly initiator?: NetworkInitiator;
  readonly method?: string;
  readonly success?: boolean;
  readonly release?: string;
}

export interface TimeseriesEnvelope {
  readonly interval: TimeseriesInterval;
  readonly from: number;
  readonly to: number;
  readonly requestedFrom: number;
  readonly requestedTo: number;
  readonly timezone: 'UTC';
}

export interface EventsTimeseriesBucket {
  readonly timestamp: number;
  readonly count: number;
  readonly affectedSessionCount: number;
}

export interface EventsTimeseriesSeries {
  readonly key: string;
  readonly totalCount: number;
  readonly buckets: readonly EventsTimeseriesBucket[];
}

export interface EventsTimeseriesResponse extends TimeseriesEnvelope {
  readonly units: {
    readonly count: 'events';
    readonly affectedSessionCount: 'sessions';
  };
  readonly buckets: readonly EventsTimeseriesBucket[];
  readonly groupBy?: EventsTimeseriesGroupBy;
  readonly series?: readonly EventsTimeseriesSeries[];
  readonly truncatedSeriesCount?: number;
}

export interface IssuesTimeseriesBucket {
  readonly timestamp: number;
  readonly occurrenceCount: number;
  readonly issueCount: number;
  readonly affectedSessionCount: number;
}

export interface IssuesTimeseriesResponse extends TimeseriesEnvelope {
  readonly units: {
    readonly occurrenceCount: 'errors';
    readonly issueCount: 'issues';
    readonly affectedSessionCount: 'sessions';
  };
  readonly buckets: readonly IssuesTimeseriesBucket[];
}

export interface PerformanceTimeseriesBucket {
  readonly timestamp: number;
  readonly sampleCount: number;
  readonly p75: number | null;
  readonly p95: number | null;
  readonly goodCount: number;
  readonly needsImprovementCount: number;
  readonly poorCount: number;
}

export interface PerformanceTimeseriesResponse extends TimeseriesEnvelope {
  readonly metric?: PerformanceMetric;
  readonly unit: PerformanceUnit | null;
  readonly units: {
    readonly sampleCount: 'samples';
    readonly goodCount: 'samples';
    readonly needsImprovementCount: 'samples';
    readonly poorCount: 'samples';
    readonly p75?: PerformanceUnit;
    readonly p95?: PerformanceUnit;
  };
  readonly buckets: readonly PerformanceTimeseriesBucket[];
}

export interface NetworkTimeseriesBucket {
  readonly timestamp: number;
  readonly requestCount: number;
  readonly failureCount: number;
  readonly failureRate: number | null;
  readonly p75Duration: number | null;
  readonly p95Duration: number | null;
}

export interface NetworkTimeseriesResponse extends TimeseriesEnvelope {
  readonly units: {
    readonly requestCount: 'requests';
    readonly failureCount: 'requests';
    readonly failureRate: 'ratio';
    readonly p75Duration: 'ms';
    readonly p95Duration: 'ms';
  };
  readonly buckets: readonly NetworkTimeseriesBucket[];
}

export interface TimeseriesQueryStore {
  events(query: EventsTimeseriesQuery): Promise<EventsTimeseriesResponse>;
  issues(query: IssuesTimeseriesQuery): Promise<IssuesTimeseriesResponse>;
  performance(query: PerformanceTimeseriesQuery): Promise<PerformanceTimeseriesResponse>;
  network(query: NetworkTimeseriesQuery): Promise<NetworkTimeseriesResponse>;
}
