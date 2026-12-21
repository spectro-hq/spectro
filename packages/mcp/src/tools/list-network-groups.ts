import { ItemTruncation, TruncationState, boundText, type ProjectionContext } from '../bounds.js';
import {
  consoleEventLink,
  consoleNetworkLink,
  networkEventName,
  type QueryValue,
} from '../deep-links.js';
import { toNetworkQueryParams, type ListNetworkGroupsInput } from '../input.js';
import { assertSafeIdentity, exactLinkFilterValue, guardOpaqueCursor } from '../credentials.js';
import { baseDocument, finalizeToolOutput } from '../output.js';
import type { ToolExecutionContext } from './list-issues.js';

function dimensionEntries(input: ListNetworkGroupsInput): [string, QueryValue][] {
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

export async function executeListNetworkGroups(
  input: ListNetworkGroupsInput,
  execution: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const page = await execution.api.listNetwork(toNetworkQueryParams(input), execution.deadlineAt);
  const truncation = new TruncationState();
  const projection: ProjectionContext = { token: execution.token, truncation };
  const base = {
    consoleOrigin: execution.consoleOrigin,
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
  };
  const topLink = consoleNetworkLink(base, [
    ['initiator', input.initiator],
    ['method', input.method],
    ['success', input.success],
    ['release', input.release],
    ...dimensionEntries(input),
  ]);
  const groups: Record<string, unknown>[] = page.data.map((group) => {
    assertSafeIdentity(group.latestEventId, execution.token);
    const item = new ItemTruncation(truncation);
    const urlText = boundText(group.url, 512, projection, item, '/url');
    const output: Record<string, unknown> = {
      initiator: group.initiator,
      method: group.method,
      url: urlText,
    };
    let pagePathFilter: string | undefined;
    if (group.pagePath !== undefined && group.pagePath.length > 0) {
      output.pagePath = boundText(group.pagePath, 512, projection, item, '/pagePath');
      pagePathFilter = exactLinkFilterValue(group.pagePath, execution.token);
    }
    output.requestCount = group.requestCount;
    output.failureCount = group.failureCount;
    output.affectedSessionCount = group.affectedSessionCount;
    output.averageDuration = group.averageDuration;
    output.p75Duration = group.p75Duration;
    output.p95Duration = group.p95Duration;
    output.status2xxCount = group.status2xxCount;
    output.status3xxCount = group.status3xxCount;
    output.status4xxCount = group.status4xxCount;
    output.status5xxCount = group.status5xxCount;
    output.transportFailureCount = group.transportFailureCount;
    output.firstSeen = group.firstSeen;
    output.lastSeen = group.lastSeen;
    output.latestEventId = group.latestEventId;
    if (group.latestStatus !== undefined) output.latestStatus = group.latestStatus;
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
      consoleNetworkLink(base, [
        ['initiator', group.initiator],
        ['method', group.method],
        ['success', input.success],
        ['release', groupRelease],
        ...dimensionEntries({ ...input, pagePath: groupPagePath }),
      ]),
      consoleEventLink(
        base,
        [
          ['event', group.latestEventId],
          ['type', 'network'],
          ['name', networkEventName(group.initiator)],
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

  const doc = baseDocument('list_network_groups', input, [topLink]);
  doc.durationUnit = 'ms';
  doc.groups = groups;
  const nextCursor = guardOpaqueCursor(page.nextCursor, execution.token);
  if (nextCursor !== undefined) doc.nextCursor = nextCursor;

  return finalizeToolOutput('list_network_groups', doc, truncation, execution.token, () => {
    if (groups.length === 0) return false;
    groups.pop();
    delete doc.nextCursor;
    truncation.addOmitted('items', 1);
    truncation.mark('budget_limit');
    truncation.setHint('reduce_limit');
    return true;
  });
}
