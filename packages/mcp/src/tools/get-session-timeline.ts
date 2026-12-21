import type { SpectroEvent } from '@spectro/protocol';

import {
  ItemTruncation,
  TruncationState,
  boundProperties,
  boundText,
  codePointCompare,
  type ProjectionContext,
} from '../bounds.js';
import type { ValidatedEventListItem } from '../client.js';
import { consoleEventLink, consoleSessionLink } from '../deep-links.js';
import type { GetSessionTimelineInput } from '../input.js';
import { assertSafeIdentity, guardOpaqueCursor } from '../credentials.js';
import { baseDocument, finalizeToolOutput } from '../output.js';
import { projectContext, projectProcessingSummary, projectStack } from '../projection.js';
import type { ToolExecutionContext } from './list-issues.js';

function optionalNonEmptyText(
  raw: string | undefined,
  maxBytes: number,
  projection: ProjectionContext,
  item: ItemTruncation,
  path: string,
): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  return boundText(raw, maxBytes, projection, item, path);
}

function projectTimelinePayload(
  entry: ValidatedEventListItem,
  projection: ProjectionContext,
  item: ItemTruncation,
): Record<string, unknown> {
  const event = entry.event;
  switch (event.type) {
    case 'session': {
      const payload = event.payload;
      return {
        action: payload.action,
        ...(payload.duration === undefined ? {} : { duration: payload.duration }),
      };
    }
    case 'page': {
      const payload = event.payload;
      const from = optionalNonEmptyText(payload.from, 384, projection, item, '/payload/from');
      const to = optionalNonEmptyText(payload.to, 384, projection, item, '/payload/to');
      return {
        action: payload.action,
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
      };
    }
    case 'error': {
      const payload = event.payload;
      const output: Record<string, unknown> = {
        mechanism: payload.mechanism,
      };
      const errorName = optionalNonEmptyText(
        payload.name,
        128,
        projection,
        item,
        '/payload/errorName',
      );
      if (errorName !== undefined) output.errorName = errorName;
      output.message = boundText(payload.message, 384, projection, item, '/payload/message');
      output.handled = payload.handled;
      output.stack = projectStack({
        rawFrames: payload.stack,
        symbolicatedFrames: entry.processing.symbolication?.frames,
        maxFrames: 3,
        maxBytes: 1536,
        ctx: projection,
        item,
        path: '/payload/stack',
      });
      return output;
    }
    case 'performance': {
      const payload = event.payload;
      const output: Record<string, unknown> = {
        metric: payload.metric,
        value: payload.value,
        unit: payload.unit,
      };
      if (payload.rating !== undefined) output.rating = payload.rating;
      const navigationType = optionalNonEmptyText(
        payload.navigationType,
        64,
        projection,
        item,
        '/payload/navigationType',
      );
      if (navigationType !== undefined) output.navigationType = navigationType;
      if (payload.attribution !== undefined) {
        output.attribution = boundProperties(
          payload.attribution,
          projection,
          item,
          '/payload/attribution',
        ).properties;
      }
      return output;
    }
    case 'network': {
      const payload = event.payload;
      return {
        request: {
          method: payload.request.method,
          url: boundText(payload.request.url, 512, projection, item, '/payload/request/url'),
        },
        ...(payload.response === undefined
          ? {}
          : { response: { status: payload.response.status } }),
        timing: {
          start: payload.timing.start,
          duration: payload.timing.duration,
        },
        initiator: payload.initiator,
        success: payload.success,
      };
    }
    case 'interaction': {
      const payload = event.payload;
      const output: Record<string, unknown> = {};
      if (payload.target !== undefined) {
        const target: Record<string, unknown> = {};
        const tag = optionalNonEmptyText(
          payload.target.tag,
          64,
          projection,
          item,
          '/payload/target',
        );
        if (tag !== undefined) target.tag = tag;
        const role = optionalNonEmptyText(
          payload.target.role,
          64,
          projection,
          item,
          '/payload/target',
        );
        if (role !== undefined) target.role = role;
        const monitorId = optionalNonEmptyText(
          payload.target.monitorId,
          128,
          projection,
          item,
          '/payload/target',
        );
        if (monitorId !== undefined) target.monitorId = monitorId;
        if (Object.keys(target).length > 0) output.target = target;
      }
      if (payload.coordinates !== undefined) {
        output.coordinates = { x: payload.coordinates.x, y: payload.coordinates.y };
      }
      return output;
    }
    case 'custom': {
      return {
        properties: boundProperties(
          event.payload.properties,
          projection,
          item,
          '/payload/properties',
        ).properties,
      };
    }
  }
}

function projectTimelineEvent(
  entry: ValidatedEventListItem,
  input: GetSessionTimelineInput,
  execution: ToolExecutionContext,
  projection: ProjectionContext,
  truncation: TruncationState,
): Record<string, unknown> {
  const event: SpectroEvent = entry.event;
  assertSafeIdentity(event.id, execution.token);
  assertSafeIdentity(event.name, execution.token);
  const item = new ItemTruncation(truncation);
  const base = {
    consoleOrigin: execution.consoleOrigin,
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
  };
  const output: Record<string, unknown> = {
    eventId: event.id,
    type: event.type,
    name: event.name,
    timestamp: event.timestamp,
    context: projectContext(event.context, projection, item),
    processing: projectProcessingSummary(entry.processing, projection, item, '/processing'),
    payload: projectTimelinePayload(entry, projection, item),
    links: [
      consoleEventLink(base, [
        ['event', event.id],
        ['type', event.type],
        ['name', event.name],
        ['sessionId', input.sessionId],
      ]),
    ],
  };
  const bounds = item.toDocument();
  if (bounds !== undefined) output.truncation = bounds;
  return output;
}

function compareTimelineEvents(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): number {
  const leftTimestamp = left.timestamp;
  const rightTimestamp = right.timestamp;
  if (typeof leftTimestamp !== 'number' || typeof rightTimestamp !== 'number') return 0;
  if (leftTimestamp !== rightTimestamp) return leftTimestamp - rightTimestamp;
  const leftId = typeof left.eventId === 'string' ? left.eventId : '';
  const rightId = typeof right.eventId === 'string' ? right.eventId : '';
  return codePointCompare(leftId, rightId);
}

export async function executeGetSessionTimeline(
  input: GetSessionTimelineInput,
  execution: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  const page = await execution.api.listEvents(
    {
      projectId: input.projectId,
      environment: input.environment,
      from: input.from,
      to: input.to,
      sessionId: input.sessionId,
      type: input.type,
      name: input.name,
      pageId: input.pageId,
      limit: input.limit,
      cursor: input.cursor,
    },
    execution.deadlineAt,
  );
  const truncation = new TruncationState();
  const projection: ProjectionContext = { token: execution.token, truncation };
  const events = page.data
    .map((entry) => projectTimelineEvent(entry, input, execution, projection, truncation))
    // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
    .sort(compareTimelineEvents);
  const base = {
    consoleOrigin: execution.consoleOrigin,
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
  };
  const doc = baseDocument('get_session_timeline', input, [
    consoleSessionLink(base, input.sessionId),
  ]);
  doc.sessionId = input.sessionId;
  doc.order = { direction: 'ascending', sort: ['timestamp', 'eventId'] };
  doc.events = events;
  const nextOlderCursor = guardOpaqueCursor(page.nextCursor, execution.token);
  if (nextOlderCursor !== undefined) doc.nextOlderCursor = nextOlderCursor;

  return finalizeToolOutput('get_session_timeline', doc, truncation, execution.token, () => {
    if (events.length === 0) return false;
    events.shift();
    delete doc.nextOlderCursor;
    truncation.addOmitted('items', 1);
    truncation.mark('budget_limit');
    truncation.setHint('narrow_window');
    return true;
  });
}
