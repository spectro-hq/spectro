import { ItemTruncation, TruncationState, boundText, type ProjectionContext } from '../bounds.js';
import type { ProductApiClient } from '../client.js';
import { consoleIssuesLink, consoleIssuesListLink, type QueryValue } from '../deep-links.js';
import { toIssueQueryParams, type ListIssuesInput } from '../input.js';
import { assertSafeIdentity, guardOpaqueCursor } from '../credentials.js';
import { baseDocument, finalizeToolOutput } from '../output.js';

export interface ToolExecutionContext {
  readonly api: ProductApiClient;
  readonly consoleOrigin: string;
  readonly token: string;
  readonly deadlineAt: number;
}

function dimensionEntries(input: ListIssuesInput): [string, QueryValue][] {
  return [
    ['userId', input.userId],
    ['anonymousId', input.anonymousId],
    ['pagePath', input.pagePath],
    ['traceId', input.traceId],
    ['tagKey', input.tagKey],
    ['tagValue', input.tagValue],
    ['browserName', input.browserName],
    ['osName', input.osName],
    ['deviceType', input.deviceType],
  ];
}

function issueFilterEntries(input: ListIssuesInput): [string, QueryValue][] {
  return [
    ['status', input.status],
    ['name', input.name],
    ['release', input.release],
    ['query', input.query],
    ...dimensionEntries(input),
  ];
}

export async function executeListIssues(
  input: ListIssuesInput,
  execution: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const page = await execution.api.listIssues(toIssueQueryParams(input), execution.deadlineAt);
  const truncation = new TruncationState();
  const projection: ProjectionContext = { token: execution.token, truncation };
  const base = {
    consoleOrigin: execution.consoleOrigin,
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
  };
  const filters = issueFilterEntries(input);
  const issues: Record<string, unknown>[] = page.data.map((issue) => {
    assertSafeIdentity(issue.fingerprint, execution.token);
    assertSafeIdentity(issue.latestEventId, execution.token);
    const item = new ItemTruncation(truncation);
    const output: Record<string, unknown> = {
      fingerprint: issue.fingerprint,
    };
    if (issue.name !== undefined && issue.name.length > 0) {
      output.name = boundText(issue.name, 128, projection, item, '/name');
    }
    output.message = boundText(issue.message, 384, projection, item, '/message');
    output.occurrenceCount = issue.occurrenceCount;
    output.affectedSessionCount = issue.affectedSessionCount;
    output.affectedUserCount = issue.affectedUserCount;
    output.firstSeen = issue.firstSeen;
    output.lastSeen = issue.lastSeen;
    output.latestEventId = issue.latestEventId;
    if (issue.latestPagePath !== undefined && issue.latestPagePath.length > 0) {
      output.latestPagePath = boundText(
        issue.latestPagePath,
        512,
        projection,
        item,
        '/latestPagePath',
      );
    }
    if (issue.latestRelease !== undefined && issue.latestRelease.length > 0) {
      output.latestRelease = boundText(
        issue.latestRelease,
        128,
        projection,
        item,
        '/latestRelease',
      );
    }
    output.status = issue.status;
    if (issue.statusUpdatedAt !== undefined && issue.statusUpdatedAt.length > 0) {
      output.statusUpdatedAt = boundText(
        issue.statusUpdatedAt,
        40,
        projection,
        item,
        '/statusUpdatedAt',
      );
    }
    output.links = [consoleIssuesLink(base, filters, [['issue', issue.fingerprint]])];
    const bounds = item.toDocument();
    if (bounds !== undefined) output.truncation = bounds;
    return output;
  });

  const doc = baseDocument('list_issues', input, [consoleIssuesListLink(base, filters)]);
  doc.issues = issues;
  const nextCursor = guardOpaqueCursor(page.nextCursor, execution.token);
  if (nextCursor !== undefined) doc.nextCursor = nextCursor;

  return finalizeToolOutput('list_issues', doc, truncation, execution.token, () => {
    if (issues.length === 0) return false;
    issues.pop();
    delete doc.nextCursor;
    truncation.addOmitted('items', 1);
    truncation.mark('budget_limit');
    truncation.setHint('reduce_limit');
    return true;
  });
}
