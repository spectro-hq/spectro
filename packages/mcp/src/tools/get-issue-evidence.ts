import {
  ItemTruncation,
  TruncationState,
  boundText,
  codePointCompare,
  sanitizeWithToken,
  truncateEncodedString,
  type ProjectionContext,
} from '../bounds.js';
import {
  consoleEventLink,
  consoleEventsLink,
  consoleIssuesLink,
  consoleSessionLink,
} from '../deep-links.js';
import { assertSafeIdentity, guardOpaqueCursor } from '../credentials.js';
import { ToolError } from '../errors.js';
import type { GetIssueEvidenceInput } from '../input.js';
import { baseDocument, finalizeToolOutput } from '../output.js';
import { projectContext, projectProcessingSummary, projectStack } from '../projection.js';
import type { ToolExecutionContext } from './list-issues.js';

export async function executeGetIssueEvidence(
  input: GetIssueEvidenceInput,
  execution: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const eventsPage = await execution.api.listEvents(
    {
      projectId: input.projectId,
      environment: input.environment,
      from: input.from,
      to: input.to,
      type: 'error',
      fingerprint: input.fingerprint,
      release: input.release,
      limit: input.occurrenceLimit,
      cursor: input.occurrenceCursor,
    },
    execution.deadlineAt,
  );
  const nextOccurrenceCursor = guardOpaqueCursor(eventsPage.nextCursor, execution.token);
  const history = await execution.api.listIssueHistory(
    {
      projectId: input.projectId,
      environment: input.environment,
      fingerprint: input.fingerprint,
      limit: input.historyLimit,
    },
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

  const occurrences: Record<string, unknown>[] = [];
  const occurrenceReleases: (string | undefined)[] = [];
  for (const entry of eventsPage.data) {
    const event = entry.event;
    if (event.type !== 'error') {
      throw new ToolError('api_response_invalid', 'The Product API returned an invalid response.');
    }
    assertSafeIdentity(event.id, execution.token);
    assertSafeIdentity(event.name, execution.token);
    const item = new ItemTruncation(truncation);
    const payload = event.payload;
    const occurrence: Record<string, unknown> = {
      eventId: event.id,
      timestamp: event.timestamp,
      name: event.name,
    };
    if (payload.name !== undefined && payload.name.length > 0) {
      occurrence.errorName = boundText(payload.name, 128, projection, item, '/errorName');
    }
    occurrence.message = boundText(payload.message, 512, projection, item, '/message');
    occurrence.mechanism = payload.mechanism;
    occurrence.handled = payload.handled;
    if (payload.source !== undefined) {
      const source: Record<string, unknown> = {};
      if (payload.source.url !== undefined) {
        source.url = boundText(payload.source.url, 512, projection, item, '/source/url');
      }
      if (
        payload.source.line !== undefined &&
        Number.isSafeInteger(payload.source.line) &&
        payload.source.line >= 0
      ) {
        source.line = payload.source.line;
      }
      if (
        payload.source.column !== undefined &&
        Number.isSafeInteger(payload.source.column) &&
        payload.source.column >= 0
      ) {
        source.column = payload.source.column;
      }
      occurrence.source = source;
    }
    occurrence.processing = projectProcessingSummary(
      entry.processing,
      projection,
      item,
      '/processing',
    );
    occurrence.context = projectContext(event.context, projection, item);
    occurrence.stack = projectStack({
      rawFrames: payload.stack,
      symbolicatedFrames: entry.processing.symbolication?.frames,
      maxFrames: input.frameLimit,
      maxBytes: 8192,
      ctx: projection,
      item,
      path: '/stack',
    });
    const links = [
      consoleEventLink(base, [
        ['event', event.id],
        ['type', 'error'],
        ['fingerprint', input.fingerprint],
      ]),
    ];
    if (event.context.session?.id !== undefined) {
      links.push(consoleSessionLink(base, event.context.session.id, [], [['event', event.id]]));
    }
    occurrence.links = links;
    const bounds = item.toDocument();
    if (bounds !== undefined) occurrence.truncation = bounds;
    occurrences.push(occurrence);
    occurrenceReleases.push(event.context.release?.version);
  }

  const lifecycleHistory: Record<string, unknown>[] = history.data.map((record) => {
    assertSafeIdentity(record.id, execution.token);
    assertSafeIdentity(record.fingerprint, execution.token);
    assertSafeIdentity(record.actorId, execution.token);
    assertSafeIdentity(record.sourceEventId, execution.token);
    const item = new ItemTruncation(truncation);
    const output: Record<string, unknown> = {
      id: boundText(record.id, 64, projection, item, '/id'),
      fingerprint: record.fingerprint,
    };
    if (record.previousStatus !== undefined) output.previousStatus = record.previousStatus;
    output.status = record.status;
    if (record.actorId !== undefined) {
      output.actorId = boundText(record.actorId, 128, projection, item, '/actorId');
    }
    if (record.action !== undefined) output.action = record.action;
    if (record.sourceEventId !== undefined) output.sourceEventId = record.sourceEventId;
    if (record.sourceAdmittedAt !== undefined) output.sourceAdmittedAt = record.sourceAdmittedAt;
    if (record.sourceReleaseVersion !== undefined) {
      output.sourceReleaseVersion = boundText(
        record.sourceReleaseVersion,
        128,
        projection,
        item,
        '/sourceReleaseVersion',
      );
    }
    output.changedAt = boundText(record.changedAt, 40, projection, item, '/changedAt');
    const bounds = item.toDocument();
    if (bounds !== undefined) output.truncation = bounds;
    return output;
  });

  let lifecycleHistoryComplete = history.data.length < input.historyLimit;
  if (!lifecycleHistoryComplete) {
    truncation.mark('history_limit');
    if (input.historyLimit < 20) truncation.setHint('increase_limit');
  }

  const collectReleases = (): string[] => {
    const set = new Set<string>();
    for (const raw of occurrenceReleases) {
      if (raw === undefined || raw.length === 0) continue;
      const bounded = truncateEncodedString(sanitizeWithToken(raw, execution.token), 128);
      if (bounded.truncated) truncation.mark('text_limit');
      set.add(bounded.text);
    }
    // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
    return [...set].sort(codePointCompare).slice(0, 10);
  };

  const originalLatestHistory = lifecycleHistory[0];
  const preservedLifecycleStatus = originalLatestHistory?.status;
  const preservedLifecycleUpdatedAt =
    typeof originalLatestHistory?.changedAt === 'string'
      ? originalLatestHistory.changedAt
      : undefined;
  const evidenceFound = occurrences.length > 0 || lifecycleHistory.length > 0;
  const deriveLifecycle = (): Record<string, unknown> | undefined => {
    if (occurrences.length === 0 && lifecycleHistory.length === 0) return undefined;
    if (preservedLifecycleStatus !== undefined) {
      return {
        status: preservedLifecycleStatus,
        ...(preservedLifecycleUpdatedAt === undefined
          ? {}
          : { updatedAt: preservedLifecycleUpdatedAt }),
      };
    }
    if (occurrences.length > 0) return { status: 'open' };
    return undefined;
  };

  const doc = baseDocument('get_issue_evidence', input, [
    consoleIssuesLink(base, [['release', input.release]], [['issue', input.fingerprint]]),
    consoleEventsLink(base, [
      ['type', 'error'],
      ['fingerprint', input.fingerprint],
      ['release', input.release],
    ]),
  ]);
  doc.fingerprint = input.fingerprint;
  doc.evidenceFound = evidenceFound;
  if (evidenceFound) {
    const lifecycle = deriveLifecycle();
    if (lifecycle !== undefined) doc.lifecycle = lifecycle;
  }
  doc.lifecycleHistoryComplete = lifecycleHistoryComplete;
  doc.lifecycleHistory = lifecycleHistory;
  doc.observedReleases = collectReleases();
  doc.occurrences = occurrences;
  if (nextOccurrenceCursor !== undefined) doc.nextOccurrenceCursor = nextOccurrenceCursor;

  return finalizeToolOutput('get_issue_evidence', doc, truncation, execution.token, () => {
    if (lifecycleHistory.length > 0) {
      lifecycleHistory.pop();
      lifecycleHistoryComplete = false;
      doc.lifecycleHistoryComplete = false;
      truncation.addOmitted('historyRecords', 1);
      truncation.mark('budget_limit');
      truncation.mark('history_limit');
      truncation.setHint('reduce_limit');
      const stillFound = occurrences.length > 0 || lifecycleHistory.length > 0;
      doc.evidenceFound = stillFound;
      if (stillFound) {
        const lifecycle = deriveLifecycle();
        if (lifecycle === undefined) delete doc.lifecycle;
        else doc.lifecycle = lifecycle;
      } else {
        delete doc.lifecycle;
      }
      return true;
    }
    if (occurrences.length > 0) {
      occurrences.pop();
      occurrenceReleases.pop();
      delete doc.nextOccurrenceCursor;
      truncation.addOmitted('items', 1);
      truncation.mark('budget_limit');
      truncation.setHint('reduce_limit');
      doc.observedReleases = collectReleases();
      const stillFound = occurrences.length > 0 || lifecycleHistory.length > 0;
      doc.evidenceFound = stillFound;
      if (stillFound) {
        const lifecycle = deriveLifecycle();
        if (lifecycle === undefined) delete doc.lifecycle;
        else doc.lifecycle = lifecycle;
      } else {
        delete doc.lifecycle;
      }
      return true;
    }
    return false;
  });
}
