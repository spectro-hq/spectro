import { ItemTruncation, TruncationState, boundText, type ProjectionContext } from '../bounds.js';
import {
  consoleEventLink,
  consolePerformanceLink,
  metricEventName,
  type QueryValue,
} from '../deep-links.js';
import { toPerformanceQueryParams, type ListPerformanceGroupsInput } from '../input.js';
import { assertSafeIdentity, exactLinkFilterValue, guardOpaqueCursor } from '../credentials.js';
import { baseDocument, finalizeToolOutput } from '../output.js';
import type { ToolExecutionContext } from './list-issues.js';

function dimensionEntries(input: ListPerformanceGroupsInput): [string, QueryValue][] {
  return [
    ['pagePath', input.pagePath],
    ['userId', input.userId],
    ['anonymousId', input.anonymousId],
    ['traceId', input.traceId],
    ['tagKey', input.tagKey],
    ['tagValue', input.tagValue],
    ['browserName', input.browserName],
    ['osName', input.osName],
    ['deviceType', input.deviceType],
  ];
}

export async function executeListPerformanceGroups(
  input: ListPerformanceGroupsInput,
  execution: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const page = await execution.api.listPerformance(
    toPerformanceQueryParams(input),
    execution.deadlineAt,
  );
  const truncation = new TruncationState();
  const projection: ProjectionContext = { token: execution.token, truncation };
  const base = {
    consoleOrigin: execution.consoleOrigin,
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
  };
  const topLink = consolePerformanceLink(base, [
    ['metric', input.metric],
    ['release', input.release],
    ...dimensionEntries(input),
  ]);
  const groups: Record<string, unknown>[] = page.data.map((group) => {
    assertSafeIdentity(group.latestEventId, execution.token);
    const item = new ItemTruncation(truncation);
    const output: Record<string, unknown> = {
      metric: group.metric,
      unit: group.unit,
    };
    let pagePathFilter: string | undefined;
    if (group.pagePath !== undefined && group.pagePath.length > 0) {
      output.pagePath = boundText(group.pagePath, 512, projection, item, '/pagePath');
      pagePathFilter = exactLinkFilterValue(group.pagePath, execution.token);
    }
    output.sampleCount = group.sampleCount;
    output.affectedSessionCount = group.affectedSessionCount;
    output.average = group.average;
    output.p75 = group.p75;
    output.p95 = group.p95;
    output.goodCount = group.goodCount;
    output.needsImprovementCount = group.needsImprovementCount;
    output.poorCount = group.poorCount;
    output.firstSeen = group.firstSeen;
    output.lastSeen = group.lastSeen;
    output.latestEventId = group.latestEventId;
    let releaseFilter: string | undefined;
    if (group.latestRelease !== undefined && group.latestRelease.length > 0) {
      output.latestRelease = boundText(
        group.latestRelease,
        128,
        projection,
        item,
        '/latestRelease',
      );
      releaseFilter = exactLinkFilterValue(group.latestRelease, execution.token);
    }
    const groupPagePath = pagePathFilter ?? input.pagePath;
    const groupRelease = input.release ?? releaseFilter;
    output.links = [
      consolePerformanceLink(base, [
        ['metric', group.metric],
        ['release', groupRelease],
        ...dimensionEntries({ ...input, pagePath: groupPagePath }),
      ]),
      consoleEventLink(
        base,
        [
          ['event', group.latestEventId],
          ['type', 'performance'],
          ['name', metricEventName(group.metric)],
        ],
        [
          ['pagePath', groupPagePath],
          ['release', groupRelease],
        ],
      ),
    ];
    const bounds = item.toDocument();
    if (bounds !== undefined) output.truncation = bounds;
    return output;
  });

  const doc = baseDocument('list_performance_groups', input, [topLink]);
  doc.groups = groups;
  const nextCursor = guardOpaqueCursor(page.nextCursor, execution.token);
  if (nextCursor !== undefined) doc.nextCursor = nextCursor;

  return finalizeToolOutput('list_performance_groups', doc, truncation, execution.token, () => {
    if (groups.length === 0) return false;
    groups.pop();
    delete doc.nextCursor;
    truncation.addOmitted('items', 1);
    truncation.mark('budget_limit');
    truncation.setHint('reduce_limit');
    return true;
  });
}
