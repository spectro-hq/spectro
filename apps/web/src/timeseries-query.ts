import type { EventType } from '@spectro/protocol';
import { z } from 'zod';

import { fetchApiJson } from './auth-client.js';

export const TIMESERIES_INTERVALS = ['1m', '5m', '15m', '1h', '1d'] as const;
export type TimeseriesInterval = (typeof TIMESERIES_INTERVALS)[number];

export const TIMESERIES_INTERVAL_MS: Record<TimeseriesInterval, number> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

export const MAX_CUSTOM_RANGE_MS = 31 * 24 * 60 * 60 * 1_000;
export const MAX_TIMESERIES_BUCKETS = 366;
export const TAG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export const deviceTypeSchema = z.enum(['desktop', 'mobile', 'tablet', 'unknown']);
export type DeviceType = z.infer<typeof deviceTypeSchema>;

export interface CustomWindowSearch {
  readonly from?: number | undefined;
  readonly to?: number | undefined;
}

export interface EnrichedFilterSearch {
  readonly userId?: string | undefined;
  readonly anonymousId?: string | undefined;
  readonly pagePath?: string | undefined;
  readonly traceId?: string | undefined;
  readonly tagKey?: string | undefined;
  readonly tagValue?: string | undefined;
  readonly browserName?: string | undefined;
  readonly osName?: string | undefined;
  readonly deviceType?: DeviceType | undefined;
  readonly query?: string | undefined;
}

function boundedNonEmptyString(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    ? value
    : undefined;
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

export function parseCustomWindowSearch(search: Record<string, unknown>): CustomWindowSearch {
  const from = parseEpochMs(search.from);
  const to = parseEpochMs(search.to);
  if (from === undefined || to === undefined || from > to || to - from > MAX_CUSTOM_RANGE_MS) {
    return {};
  }
  return { from, to };
}

export function resolveQueryWindow(input: {
  readonly custom: CustomWindowSearch;
  readonly presetMs: number;
  readonly presetLabel: string;
  readonly anchor: number;
}): {
  readonly from: number;
  readonly to: number;
  readonly isCustom: boolean;
  readonly label: string;
} {
  if (
    input.custom.from !== undefined &&
    input.custom.to !== undefined &&
    input.custom.from <= input.custom.to &&
    input.custom.to - input.custom.from <= MAX_CUSTOM_RANGE_MS
  ) {
    return {
      from: input.custom.from,
      to: input.custom.to,
      isCustom: true,
      label: `${formatUtcShort(input.custom.from)} – ${formatUtcShort(input.custom.to)} UTC`,
    };
  }
  return {
    from: input.anchor - input.presetMs,
    to: input.anchor,
    isCustom: false,
    label: input.presetLabel,
  };
}

export function parseEnrichedFilterSearch(
  search: Record<string, unknown>,
  options: { readonly allowQuery?: boolean; readonly requireErrorOrInteraction?: boolean } = {},
): EnrichedFilterSearch {
  const userId = boundedNonEmptyString(search.userId, 256);
  const anonymousId = boundedNonEmptyString(search.anonymousId, 256);
  const pagePath = boundedNonEmptyString(search.pagePath, 2_048);
  const traceId = boundedNonEmptyString(search.traceId, 64);
  const rawTagKey = boundedNonEmptyString(search.tagKey, 64);
  const tagKey = rawTagKey !== undefined && TAG_KEY_PATTERN.test(rawTagKey) ? rawTagKey : undefined;
  const tagValue =
    tagKey !== undefined && typeof search.tagValue === 'string' && search.tagValue.length <= 2_048
      ? search.tagValue
      : undefined;
  const browserName = boundedNonEmptyString(search.browserName, 128);
  const osName = boundedNonEmptyString(search.osName, 128);
  const deviceResult = deviceTypeSchema.safeParse(search.deviceType);
  const rawQuery =
    options.allowQuery === false ? undefined : boundedNonEmptyString(search.query, 128)?.trim();
  const typeAllowed =
    !options.requireErrorOrInteraction || search.type === 'error' || search.type === 'interaction';
  const query = rawQuery !== undefined && rawQuery.length > 0 && typeAllowed ? rawQuery : undefined;

  return {
    ...(userId === undefined ? {} : { userId }),
    ...(anonymousId === undefined ? {} : { anonymousId }),
    ...(pagePath === undefined ? {} : { pagePath }),
    ...(traceId === undefined ? {} : { traceId }),
    ...(tagKey === undefined || tagValue === undefined ? {} : { tagKey, tagValue }),
    ...(browserName === undefined ? {} : { browserName }),
    ...(osName === undefined ? {} : { osName }),
    ...(deviceResult.success ? { deviceType: deviceResult.data } : {}),
    ...(query === undefined ? {} : { query }),
  };
}

export function pickEnrichedFilterSearch(
  filters: EnrichedFilterSearch,
  options: { readonly includeQuery?: boolean } = {},
): EnrichedFilterSearch {
  const hasTagPair = filters.tagKey !== undefined && filters.tagValue !== undefined;
  return {
    ...(filters.userId === undefined ? {} : { userId: filters.userId }),
    ...(filters.anonymousId === undefined ? {} : { anonymousId: filters.anonymousId }),
    ...(filters.pagePath === undefined ? {} : { pagePath: filters.pagePath }),
    ...(filters.traceId === undefined ? {} : { traceId: filters.traceId }),
    ...(hasTagPair ? { tagKey: filters.tagKey, tagValue: filters.tagValue } : {}),
    ...(filters.browserName === undefined ? {} : { browserName: filters.browserName }),
    ...(filters.osName === undefined ? {} : { osName: filters.osName }),
    ...(filters.deviceType === undefined ? {} : { deviceType: filters.deviceType }),
    ...(options.includeQuery && filters.query !== undefined ? { query: filters.query } : {}),
  };
}

export function enrichedFilterParams(
  filters: EnrichedFilterSearch,
): readonly (readonly [string, string | undefined])[] {
  const hasTagPair = filters.tagKey !== undefined && filters.tagValue !== undefined;
  return [
    ['userId', filters.userId],
    ['anonymousId', filters.anonymousId],
    ['pagePath', filters.pagePath],
    ['traceId', filters.traceId],
    ['tagKey', hasTagPair ? filters.tagKey : undefined],
    ['tagValue', hasTagPair ? filters.tagValue : undefined],
    ['browserName', filters.browserName],
    ['osName', filters.osName],
    ['deviceType', filters.deviceType],
    ['query', filters.query],
  ];
}

export function countActiveEnrichedFilters(filters: EnrichedFilterSearch): number {
  let count = 0;
  if (filters.userId !== undefined) count += 1;
  if (filters.anonymousId !== undefined) count += 1;
  if (filters.pagePath !== undefined) count += 1;
  if (filters.traceId !== undefined) count += 1;
  if (filters.tagKey !== undefined && filters.tagValue !== undefined) count += 1;
  if (filters.browserName !== undefined) count += 1;
  if (filters.osName !== undefined) count += 1;
  if (filters.deviceType !== undefined) count += 1;
  if (filters.query !== undefined) count += 1;
  return count;
}

export const EMPTY_ENRICHED_FILTERS: EnrichedFilterSearch = {
  userId: undefined,
  anonymousId: undefined,
  pagePath: undefined,
  traceId: undefined,
  tagKey: undefined,
  tagValue: undefined,
  browserName: undefined,
  osName: undefined,
  deviceType: undefined,
  query: undefined,
};

export function formatUtcShort(timestampMs: number): string {
  const date = new Date(timestampMs);
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${month}-${day} ${hours}:${minutes}`;
}

export function formatUtcBucketLabel(timestampMs: number, interval: TimeseriesInterval): string {
  const date = new Date(timestampMs);
  if (interval === '1d') {
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    return `${month}-${day}`;
  }
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

export function alignBucketStartUtc(timestampMs: number, interval: TimeseriesInterval): number {
  const intervalMs = TIMESERIES_INTERVAL_MS[interval];
  return Math.floor(timestampMs / intervalMs) * intervalMs;
}

export function selectDefaultInterval(from: number, to: number): TimeseriesInterval {
  for (const interval of TIMESERIES_INTERVALS) {
    const intervalMs = TIMESERIES_INTERVAL_MS[interval];
    const alignedFrom = alignBucketStartUtc(from, interval);
    const alignedTo = alignBucketStartUtc(to, interval);
    const count = Math.floor((alignedTo - alignedFrom) / intervalMs) + 1;
    if (count <= MAX_TIMESERIES_BUCKETS) return interval;
  }
  return '1d';
}

const intervalSchema = z.enum(TIMESERIES_INTERVALS);

const timeseriesEnvelopeShape = {
  interval: intervalSchema,
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  requestedFrom: z.number().int().nonnegative(),
  requestedTo: z.number().int().nonnegative(),
  timezone: z.literal('UTC'),
};

export const eventsTimeseriesBucketSchema = z.object({
  timestamp: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  affectedSessionCount: z.number().int().nonnegative(),
});

export const eventsTimeseriesResponseSchema = z.object({
  ...timeseriesEnvelopeShape,
  units: z.object({
    count: z.literal('events'),
    affectedSessionCount: z.literal('sessions'),
  }),
  buckets: z.array(eventsTimeseriesBucketSchema),
  groupBy: z.enum(['type', 'release']).optional(),
  series: z
    .array(
      z.object({
        key: z.string(),
        totalCount: z.number().int().nonnegative(),
        buckets: z.array(eventsTimeseriesBucketSchema),
      }),
    )
    .optional(),
  truncatedSeriesCount: z.number().int().nonnegative().optional(),
});

export const issuesTimeseriesResponseSchema = z.object({
  ...timeseriesEnvelopeShape,
  units: z.object({
    occurrenceCount: z.literal('errors'),
    issueCount: z.literal('issues'),
    affectedSessionCount: z.literal('sessions'),
  }),
  buckets: z.array(
    z.object({
      timestamp: z.number().int().nonnegative(),
      occurrenceCount: z.number().int().nonnegative(),
      issueCount: z.number().int().nonnegative(),
      affectedSessionCount: z.number().int().nonnegative(),
    }),
  ),
});

export const performanceTimeseriesResponseSchema = z.object({
  ...timeseriesEnvelopeShape,
  metric: z
    .enum(['lcp', 'inp', 'cls', 'fcp', 'ttfb', 'long_task', 'navigation', 'resource_timing'])
    .optional(),
  unit: z.enum(['ms', 'score']).nullable(),
  units: z.object({
    sampleCount: z.literal('samples'),
    goodCount: z.literal('samples'),
    needsImprovementCount: z.literal('samples'),
    poorCount: z.literal('samples'),
    p75: z.enum(['ms', 'score']).optional(),
    p95: z.enum(['ms', 'score']).optional(),
  }),
  buckets: z.array(
    z.object({
      timestamp: z.number().int().nonnegative(),
      sampleCount: z.number().int().nonnegative(),
      p75: z.number().nonnegative().nullable(),
      p95: z.number().nonnegative().nullable(),
      goodCount: z.number().int().nonnegative(),
      needsImprovementCount: z.number().int().nonnegative(),
      poorCount: z.number().int().nonnegative(),
    }),
  ),
});

export const networkTimeseriesResponseSchema = z.object({
  ...timeseriesEnvelopeShape,
  units: z.object({
    requestCount: z.literal('requests'),
    failureCount: z.literal('requests'),
    failureRate: z.literal('ratio'),
    p75Duration: z.literal('ms'),
    p95Duration: z.literal('ms'),
  }),
  buckets: z.array(
    z.object({
      timestamp: z.number().int().nonnegative(),
      requestCount: z.number().int().nonnegative(),
      failureCount: z.number().int().nonnegative(),
      failureRate: z.number().nonnegative().nullable(),
      p75Duration: z.number().nonnegative().nullable(),
      p95Duration: z.number().nonnegative().nullable(),
    }),
  ),
});

export type EventsTimeseriesResponse = z.infer<typeof eventsTimeseriesResponseSchema>;
export type IssuesTimeseriesResponse = z.infer<typeof issuesTimeseriesResponseSchema>;
export type PerformanceTimeseriesResponse = z.infer<typeof performanceTimeseriesResponseSchema>;
export type NetworkTimeseriesResponse = z.infer<typeof networkTimeseriesResponseSchema>;

export interface BaseTimeseriesQueryInput extends EnrichedFilterSearch {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly interval?: TimeseriesInterval;
}

function buildTimeseriesUrl(
  resource: string,
  input: BaseTimeseriesQueryInput,
  extra: readonly (readonly [string, string | undefined])[] = [],
): string {
  const parameters = new URLSearchParams({
    environment: input.environment,
    from: String(input.from),
    to: String(input.to),
  });
  if (input.interval !== undefined) parameters.set('interval', input.interval);
  for (const [key, value] of [...extra, ...enrichedFilterParams(input)]) {
    if (value !== undefined) parameters.set(key, value);
  }
  return `/v1/projects/${encodeURIComponent(input.projectId)}/${resource}/timeseries?${parameters.toString()}`;
}

export function buildEventsTimeseriesUrl(
  input: BaseTimeseriesQueryInput & {
    readonly type?: EventType;
    readonly name?: string;
    readonly release?: string;
    readonly sessionId?: string;
    readonly pageId?: string;
    readonly fingerprint?: string;
    readonly groupBy?: 'type' | 'release';
  },
): string {
  return buildTimeseriesUrl('events', input, [
    ['type', input.type],
    ['name', input.name],
    ['release', input.release],
    ['sessionId', input.sessionId],
    ['pageId', input.pageId],
    ['fingerprint', input.fingerprint],
    ['groupBy', input.groupBy],
  ]);
}

export function buildIssuesTimeseriesUrl(
  input: BaseTimeseriesQueryInput & {
    readonly name?: string;
    readonly release?: string;
    readonly fingerprint?: string;
  },
): string {
  return buildTimeseriesUrl('issues', input, [
    ['name', input.name],
    ['release', input.release],
    ['fingerprint', input.fingerprint],
  ]);
}

export function buildPerformanceTimeseriesUrl(
  input: BaseTimeseriesQueryInput & {
    readonly metric?: string;
    readonly release?: string;
  },
): string {
  return buildTimeseriesUrl('performance', input, [
    ['metric', input.metric],
    ['release', input.release],
  ]);
}

export function buildNetworkTimeseriesUrl(
  input: BaseTimeseriesQueryInput & {
    readonly initiator?: string;
    readonly method?: string;
    readonly success?: boolean;
    readonly release?: string;
  },
): string {
  return buildTimeseriesUrl('network', input, [
    ['initiator', input.initiator],
    ['method', input.method],
    ['success', input.success === undefined ? undefined : String(input.success)],
    ['release', input.release],
  ]);
}

export async function fetchEventsTimeseries(input: {
  readonly query: Parameters<typeof buildEventsTimeseriesUrl>[0];
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<EventsTimeseriesResponse> {
  return fetchApiJson({
    url: buildEventsTimeseriesUrl(input.query),
    schema: eventsTimeseriesResponseSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Event time-series query failed',
  });
}

export async function fetchIssuesTimeseries(input: {
  readonly query: Parameters<typeof buildIssuesTimeseriesUrl>[0];
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<IssuesTimeseriesResponse> {
  return fetchApiJson({
    url: buildIssuesTimeseriesUrl(input.query),
    schema: issuesTimeseriesResponseSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Issue time-series query failed',
  });
}

export async function fetchPerformanceTimeseries(input: {
  readonly query: Parameters<typeof buildPerformanceTimeseriesUrl>[0];
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<PerformanceTimeseriesResponse> {
  return fetchApiJson({
    url: buildPerformanceTimeseriesUrl(input.query),
    schema: performanceTimeseriesResponseSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Performance time-series query failed',
  });
}

export async function fetchNetworkTimeseries(input: {
  readonly query: Parameters<typeof buildNetworkTimeseriesUrl>[0];
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<NetworkTimeseriesResponse> {
  return fetchApiJson({
    url: buildNetworkTimeseriesUrl(input.query),
    schema: networkTimeseriesResponseSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Network time-series query failed',
  });
}
