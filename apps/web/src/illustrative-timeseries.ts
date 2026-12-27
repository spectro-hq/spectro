import type { EventListItem } from './event-query.js';
import type { ErrorIssue } from './issue-query.js';
import type { NetworkGroup } from './network-query.js';
import type { PerformanceGroup, PerformanceMetric } from './performance-query.js';
import type { ReleaseHealth } from './release-query.js';
import {
  alignBucketStartUtc,
  selectDefaultInterval,
  TIMESERIES_INTERVAL_MS,
  type EventsTimeseriesResponse,
  type IssuesTimeseriesResponse,
  type NetworkTimeseriesResponse,
  type PerformanceTimeseriesResponse,
  type TimeseriesInterval,
} from './timeseries-query.js';

function bucketTimeline(from: number, to: number, interval?: TimeseriesInterval) {
  const resolved = interval ?? selectDefaultInterval(from, to);
  const intervalMs = TIMESERIES_INTERVAL_MS[resolved];
  const alignedFrom = alignBucketStartUtc(from, resolved);
  const alignedTo = alignBucketStartUtc(to, resolved);
  const starts: number[] = [];
  for (let current = alignedFrom; current <= alignedTo; current += intervalMs) {
    starts.push(current);
  }
  return { interval: resolved, alignedFrom, alignedTo, intervalMs, starts };
}

export function createIllustrativeEventsTimeseries(input: {
  readonly from: number;
  readonly to: number;
  readonly events: readonly EventListItem[];
  readonly groupBy?: 'type' | 'release';
}): EventsTimeseriesResponse {
  const timeline = bucketTimeline(input.from, input.to);
  const bucketEvents = new Map<number, { count: number; sessions: Set<string> }>();
  for (const start of timeline.starts) bucketEvents.set(start, { count: 0, sessions: new Set() });

  const grouped = new Map<string, Map<number, { count: number; sessions: Set<string> }>>();
  for (const item of input.events) {
    if (item.event.timestamp < input.from || item.event.timestamp > input.to) continue;
    const bucketStart = alignBucketStartUtc(item.event.timestamp, timeline.interval);
    const entry = bucketEvents.get(bucketStart);
    const sessionId = item.event.context.session?.id;
    if (entry) {
      entry.count += 1;
      if (sessionId) entry.sessions.add(sessionId);
    }
    if (input.groupBy) {
      const key =
        input.groupBy === 'type' ? item.event.type : (item.event.context.release?.version ?? '');
      if (key.length > 0) {
        let seriesMap = grouped.get(key);
        if (!seriesMap) {
          seriesMap = new Map();
          grouped.set(key, seriesMap);
        }
        const seriesEntry = seriesMap.get(bucketStart) ?? { count: 0, sessions: new Set() };
        seriesEntry.count += 1;
        if (sessionId) seriesEntry.sessions.add(sessionId);
        seriesMap.set(bucketStart, seriesEntry);
      }
    }
  }

  return {
    interval: timeline.interval,
    from: timeline.alignedFrom,
    to: timeline.alignedTo,
    requestedFrom: input.from,
    requestedTo: input.to,
    timezone: 'UTC',
    units: { count: 'events', affectedSessionCount: 'sessions' },
    buckets: timeline.starts.map((timestamp) => {
      const entry = bucketEvents.get(timestamp);
      return {
        timestamp,
        count: entry?.count ?? 0,
        affectedSessionCount: entry?.sessions.size ?? 0,
      };
    }),
    ...(input.groupBy
      ? {
          groupBy: input.groupBy,
          series: Array.from(grouped.entries()).map(([key, bucketMap]) => ({
            key,
            totalCount: Array.from(bucketMap.values()).reduce((sum, entry) => sum + entry.count, 0),
            buckets: timeline.starts.map((timestamp) => {
              const entry = bucketMap.get(timestamp);
              return {
                timestamp,
                count: entry?.count ?? 0,
                affectedSessionCount: entry?.sessions.size ?? 0,
              };
            }),
          })),
          truncatedSeriesCount: 0,
        }
      : {}),
  };
}

export function createIllustrativeIssuesTimeseries(input: {
  readonly from: number;
  readonly to: number;
  readonly issues: readonly ErrorIssue[];
}): IssuesTimeseriesResponse {
  const timeline = bucketTimeline(input.from, input.to);
  const sampleStarts = timeline.starts.slice(-Math.min(18, timeline.starts.length));
  const totalOccurrences = input.issues.reduce((sum, issue) => sum + issue.occurrenceCount, 0);
  const weights: number[] = sampleStarts.map((_, index) =>
    index % 5 === 2 ? 0 : index % 4 === 0 ? 1.5 : index % 3 === 0 ? 0.6 : 1,
  );
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const occurrenceCounts = weights.map(() => 0);
  if (totalOccurrences > 0 && totalWeight > 0) {
    const exact = weights.map((w) => (totalOccurrences * w) / totalWeight);
    let assigned = 0;
    for (let i = 0; i < exact.length; i += 1) {
      const floorVal = Math.floor(exact[i] ?? 0);
      occurrenceCounts[i] = floorVal;
      assigned += floorVal;
    }
    const remainders = exact.map((val, idx) =>
      (weights[idx] ?? 0) > 0 ? val - Math.floor(val) : -1,
    );
    let remaining = totalOccurrences - assigned;
    while (remaining > 0) {
      let bestIdx = -1;
      let bestRem = -1;
      for (let i = 0; i < remainders.length; i += 1) {
        const rem = remainders[i] ?? -1;
        if (rem > bestRem) {
          bestRem = rem;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      occurrenceCounts[bestIdx] = (occurrenceCounts[bestIdx] ?? 0) + 1;
      remainders[bestIdx] = -1;
      remaining -= 1;
    }
  }
  const buckets = sampleStarts.map((timestamp, index) => {
    const occurrenceCount = occurrenceCounts[index] ?? 0;
    const issueCount =
      occurrenceCount === 0 ? 0 : Math.min(input.issues.length, occurrenceCount, (index % 3) + 1);
    const affectedSessionCount =
      occurrenceCount === 0
        ? 0
        : Math.min(occurrenceCount, Math.max(1, Math.round(occurrenceCount * 0.72)));
    return { timestamp, occurrenceCount, issueCount, affectedSessionCount };
  });
  const byBucket = new Map(buckets.map((bucket) => [bucket.timestamp, bucket]));
  return {
    interval: timeline.interval,
    from: timeline.alignedFrom,
    to: timeline.alignedTo,
    requestedFrom: input.from,
    requestedTo: input.to,
    timezone: 'UTC',
    units: {
      occurrenceCount: 'errors',
      issueCount: 'issues',
      affectedSessionCount: 'sessions',
    },
    buckets: timeline.starts.map(
      (timestamp) =>
        byBucket.get(timestamp) ?? {
          timestamp,
          occurrenceCount: 0,
          issueCount: 0,
          affectedSessionCount: 0,
        },
    ),
  };
}

export function createIllustrativePerformanceTimeseries(input: {
  readonly from: number;
  readonly to: number;
  readonly metric?: PerformanceMetric;
  readonly groups: readonly PerformanceGroup[];
}): PerformanceTimeseriesResponse {
  const timeline = bucketTimeline(input.from, input.to);
  const unit: 'ms' | 'score' | null =
    input.metric === undefined ? null : input.metric === 'cls' ? 'score' : 'ms';
  const base = input.groups[0];
  const sampleStarts = timeline.starts.slice(-Math.min(18, timeline.starts.length));
  const byBucket = new Map<number, PerformanceTimeseriesResponse['buckets'][number]>(
    sampleStarts.map((timestamp, index) => {
      const empty = input.groups.length === 0 || index % 6 === 3;
      if (empty || !base) {
        return [
          timestamp,
          {
            timestamp,
            sampleCount: 0,
            p75: null,
            p95: null,
            goodCount: 0,
            needsImprovementCount: 0,
            poorCount: 0,
          },
        ] as const;
      }
      const factor = 0.88 + ((index * 7) % 10) * 0.03;
      const sampleCount = Math.max(4, Math.round((base.sampleCount / 14) * factor));
      const goodCount = Math.round(sampleCount * 0.58);
      const poorCount = Math.max(0, Math.round(sampleCount * 0.14));
      const needsImprovementCount = Math.max(0, sampleCount - goodCount - poorCount);
      return [
        timestamp,
        {
          timestamp,
          sampleCount,
          p75: unit === null ? null : Number((base.p75 * factor).toFixed(unit === 'score' ? 3 : 0)),
          p95: unit === null ? null : Number((base.p95 * factor).toFixed(unit === 'score' ? 3 : 0)),
          goodCount,
          needsImprovementCount,
          poorCount,
        },
      ] as const;
    }),
  );

  return {
    interval: timeline.interval,
    from: timeline.alignedFrom,
    to: timeline.alignedTo,
    requestedFrom: input.from,
    requestedTo: input.to,
    timezone: 'UTC',
    ...(input.metric === undefined ? {} : { metric: input.metric }),
    unit,
    units: {
      sampleCount: 'samples',
      goodCount: 'samples',
      needsImprovementCount: 'samples',
      poorCount: 'samples',
      ...(unit === null ? {} : { p75: unit, p95: unit }),
    },
    buckets: timeline.starts.map(
      (timestamp) =>
        byBucket.get(timestamp) ?? {
          timestamp,
          sampleCount: 0,
          p75: null,
          p95: null,
          goodCount: 0,
          needsImprovementCount: 0,
          poorCount: 0,
        },
    ),
  };
}

export function createIllustrativeNetworkTimeseries(input: {
  readonly from: number;
  readonly to: number;
  readonly groups: readonly NetworkGroup[];
}): NetworkTimeseriesResponse {
  const timeline = bucketTimeline(input.from, input.to);
  const sampleStarts = timeline.starts.slice(-Math.min(18, timeline.starts.length));
  const totalRequests = input.groups.reduce((sum, group) => sum + group.requestCount, 0);
  const baseP75 = input.groups[0]?.p75Duration ?? 320;
  const baseP95 = input.groups[0]?.p95Duration ?? 760;
  const byBucket = new Map<number, NetworkTimeseriesResponse['buckets'][number]>(
    sampleStarts.map((timestamp, index) => {
      const empty = totalRequests === 0 || index % 6 === 4;
      if (empty) {
        return [
          timestamp,
          {
            timestamp,
            requestCount: 0,
            failureCount: 0,
            failureRate: null,
            p75Duration: null,
            p95Duration: null,
          },
        ] as const;
      }
      const factor = 0.85 + ((index * 5) % 9) * 0.04;
      const requestCount = Math.max(5, Math.round((totalRequests / 16) * factor));
      const failureCount = index % 4 === 1 ? Math.max(1, Math.round(requestCount * 0.14)) : 1;
      return [
        timestamp,
        {
          timestamp,
          requestCount,
          failureCount: Math.min(requestCount, failureCount),
          failureRate: Math.min(1, failureCount / requestCount),
          p75Duration: Math.round(baseP75 * factor),
          p95Duration: Math.round(baseP95 * factor),
        },
      ] as const;
    }),
  );

  return {
    interval: timeline.interval,
    from: timeline.alignedFrom,
    to: timeline.alignedTo,
    requestedFrom: input.from,
    requestedTo: input.to,
    timezone: 'UTC',
    units: {
      requestCount: 'requests',
      failureCount: 'requests',
      failureRate: 'ratio',
      p75Duration: 'ms',
      p95Duration: 'ms',
    },
    buckets: timeline.starts.map(
      (timestamp) =>
        byBucket.get(timestamp) ?? {
          timestamp,
          requestCount: 0,
          failureCount: 0,
          failureRate: null,
          p75Duration: null,
          p95Duration: null,
        },
    ),
  };
}

export function createIllustrativeReleaseComparisonTimeseries(input: {
  readonly from: number;
  readonly to: number;
  readonly releases: readonly ReleaseHealth[];
}): EventsTimeseriesResponse {
  const timeline = bucketTimeline(input.from, input.to);
  const sampleStarts = timeline.starts.slice(-Math.min(16, timeline.starts.length));
  const series = input.releases.map((release, releaseIndex) => {
    const map = new Map<number, { count: number; sessions: number }>();
    sampleStarts.forEach((timestamp, index) => {
      const wave = 0.7 + (((index + releaseIndex * 2) * 3) % 7) * 0.1;
      const count = Math.max(
        0,
        Math.round((release.errorCount / Math.max(sampleStarts.length, 1)) * wave),
      );
      map.set(timestamp, { count, sessions: Math.round(count * 0.68) });
    });
    const buckets = timeline.starts.map((timestamp) => {
      const entry = map.get(timestamp);
      return {
        timestamp,
        count: entry?.count ?? 0,
        affectedSessionCount: entry?.sessions ?? 0,
      };
    });
    return {
      key: release.release,
      totalCount: buckets.reduce((sum, bucket) => sum + bucket.count, 0),
      buckets,
    };
  });
  return {
    interval: timeline.interval,
    from: timeline.alignedFrom,
    to: timeline.alignedTo,
    requestedFrom: input.from,
    requestedTo: input.to,
    timezone: 'UTC',
    units: { count: 'events', affectedSessionCount: 'sessions' },
    buckets: timeline.starts.map((timestamp, index) => ({
      timestamp,
      count: series.reduce((sum, item) => sum + (item.buckets[index]?.count ?? 0), 0),
      affectedSessionCount: series.reduce(
        (sum, item) => sum + (item.buckets[index]?.affectedSessionCount ?? 0),
        0,
      ),
    })),
    groupBy: 'release',
    series,
    truncatedSeriesCount: 0,
  };
}
