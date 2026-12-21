import type { EventType } from '@spectro/protocol';
import { z } from 'zod';
import { fetchApiJson } from './auth-client.js';
import {
  enrichedFilterParams,
  parseCustomWindowSearch,
  parseEnrichedFilterSearch,
  type CustomWindowSearch,
  type EnrichedFilterSearch,
} from './timeseries-query.js';

const eventTypeSchema = z.enum([
  'session',
  'page',
  'error',
  'performance',
  'network',
  'interaction',
  'custom',
]);

const contextSchema = z
  .object({
    sdk: z.object({ name: z.string(), version: z.string() }),
    project: z.object({ id: z.string() }),
    environment: z.string(),
    session: z.object({ id: z.string(), startedAt: z.number().optional() }).optional(),
    user: z
      .object({
        id: z.string().optional(),
        anonymousId: z.string(),
        traits: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
    page: z
      .object({
        id: z.string(),
        url: z.string(),
        path: z.string(),
        title: z.string().optional(),
        referrer: z.string().optional(),
      })
      .optional(),
    release: z.object({ version: z.string() }).optional(),
    trace: z
      .object({
        traceId: z.string().optional(),
        spanId: z.string().optional(),
        parentSpanId: z.string().optional(),
      })
      .optional(),
    tags: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const symbolicatedFrameSchema = z.object({
  originalFilename: z.string().optional(),
  originalFunction: z.string().optional(),
  originalLineno: z.number().int().nonnegative().optional(),
  originalColno: z.number().int().nonnegative().optional(),
  inApp: z.boolean().optional(),
  mapped: z.boolean(),
});

const eventSymbolicationSchema = z.object({
  status: z.enum(['symbolicated', 'partial', 'missing_artifact', 'not_applicable']),
  artifactId: z.string().optional(),
  frames: z.array(symbolicatedFrameSchema).optional(),
});

const eventListItemSchema = z.object({
  event: z.object({
    id: z.string(),
    type: eventTypeSchema,
    name: z.string(),
    version: z.number(),
    timestamp: z.number(),
    context: contextSchema,
    payload: z.record(z.string(), z.unknown()),
  }),
  processing: z.object({
    version: z.number(),
    envelopeSentAt: z.number(),
    admittedAt: z.number().optional(),
    processedAt: z.number(),
    errorFingerprint: z.string().optional(),
    fingerprintVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    symbolication: eventSymbolicationSchema.optional(),
  }),
});

export const eventListPageSchema = z.object({
  data: z.array(eventListItemSchema),
  nextCursor: z.string().optional(),
});

export type EventListItem = z.infer<typeof eventListItemSchema>;
export type EventListPage = z.infer<typeof eventListPageSchema>;

export const TIME_RANGES = {
  '15m': { label: 'Last 15 minutes', milliseconds: 15 * 60 * 1_000 },
  '30m': { label: 'Last 30 minutes', milliseconds: 30 * 60 * 1_000 },
  '1h': { label: 'Last hour', milliseconds: 60 * 60 * 1_000 },
  '6h': { label: 'Last 6 hours', milliseconds: 6 * 60 * 60 * 1_000 },
  '24h': { label: 'Last 24 hours', milliseconds: 24 * 60 * 60 * 1_000 },
  '7d': { label: 'Last 7 days', milliseconds: 7 * 24 * 60 * 60 * 1_000 },
} as const;

export type TimeRange = keyof typeof TIME_RANGES;
export type DataSource = 'illustrative' | 'live';

export interface BaseScopedSearch extends CustomWindowSearch {
  readonly organization?: string | undefined;
  readonly project: string;
  readonly environment: string;
  readonly range: TimeRange;
  readonly source: DataSource;
}

export interface ExplorerSearch extends BaseScopedSearch, EnrichedFilterSearch {
  readonly type?: EventType | undefined;
  readonly name?: string | undefined;
  readonly release?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly pageId?: string | undefined;
  readonly event?: string | undefined;
  readonly fingerprint?: string | undefined;
}

export function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    ? value
    : undefined;
}

export function isProjectId(value: string): boolean {
  return /^prj_[A-Za-z0-9_-]{1,120}$/.test(value);
}

export function parseBaseSearch(
  search: Record<string, unknown>,
  defaultRange: TimeRange = '24h',
): BaseScopedSearch {
  const organization =
    typeof search.organization === 'string' &&
    /^org_[A-Za-z0-9_-]{1,120}$/.test(search.organization)
      ? search.organization
      : undefined;
  const project =
    typeof search.project === 'string' && isProjectId(search.project)
      ? search.project
      : 'prj_checkout';
  const environment = boundedString(search.environment, 64) ?? 'production';
  const range =
    typeof search.range === 'string' && isTimeRange(search.range) ? search.range : defaultRange;
  return {
    ...(organization === undefined ? {} : { organization }),
    project,
    environment,
    range,
    source: search.source === 'live' ? 'live' : 'illustrative',
    ...parseCustomWindowSearch(search),
  };
}

export function pickBaseSearch(search: BaseScopedSearch): BaseScopedSearch {
  return {
    ...(search.organization === undefined ? {} : { organization: search.organization }),
    project: search.project,
    environment: search.environment,
    range: search.range,
    source: search.source,
    ...(search.from === undefined || search.to === undefined
      ? {}
      : { from: search.from, to: search.to }),
  };
}

export function parseExplorerSearch(search: Record<string, unknown>): ExplorerSearch {
  const base = parseBaseSearch(search, '30m');
  const typeResult = eventTypeSchema.safeParse(search.type);
  const name = boundedString(search.name, 64);
  const release = boundedString(search.release, 128);
  const sessionId = boundedString(search.sessionId, 128);
  const pageId = boundedString(search.pageId, 128);
  const event = boundedString(search.event, 64);
  const fingerprint = boundedString(search.fingerprint, 32);

  return {
    ...base,
    ...(typeResult.success ? { type: typeResult.data } : {}),
    ...(name !== undefined && isEventName(name) ? { name } : {}),
    ...(release === undefined ? {} : { release }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(pageId === undefined ? {} : { pageId }),
    ...(event === undefined ? {} : { event }),
    ...(fingerprint !== undefined && /^[0-9a-f]{32}$/.test(fingerprint) ? { fingerprint } : {}),
    ...parseEnrichedFilterSearch(search, { requireErrorOrInteraction: true }),
  };
}

export interface ProjectRangeQueryInput {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly cursor?: string;
  readonly limit?: number;
}

export function buildProjectQueryUrl(
  resource: string,
  input: ProjectRangeQueryInput,
  extra: readonly (readonly [string, string | undefined])[] = [],
  defaultLimit = 50,
): string {
  const parameters = new URLSearchParams({
    environment: input.environment,
    from: String(input.from),
    to: String(input.to),
    limit: String(input.limit ?? defaultLimit),
  });
  for (const [key, value] of [...extra, ['cursor', input.cursor] as const]) {
    if (value !== undefined) parameters.set(key, value);
  }
  return `/v1/projects/${encodeURIComponent(input.projectId)}/${resource}?${parameters.toString()}`;
}

export interface EventQueryInput extends ProjectRangeQueryInput, EnrichedFilterSearch {
  readonly type?: EventType;
  readonly name?: string;
  readonly release?: string;
  readonly sessionId?: string;
  readonly pageId?: string;
  readonly fingerprint?: string;
}

export function buildEventQueryUrl(input: EventQueryInput): string {
  return buildProjectQueryUrl('events', input, [
    ['type', input.type],
    ['name', input.name],
    ['release', input.release],
    ['sessionId', input.sessionId],
    ['pageId', input.pageId],
    ['fingerprint', input.fingerprint],
    ...enrichedFilterParams(input),
  ]);
}

export class EventQueryError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'EventQueryError';
    this.status = status;
  }
}

export async function fetchEventPage(input: {
  readonly query: EventQueryInput;
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<EventListPage> {
  return fetchApiJson({
    url: buildEventQueryUrl(input.query),
    schema: eventListPageSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Event query failed',
    createError: (message, status) => new EventQueryError(message, status),
  });
}

export function isEventType(value: string): value is EventType {
  return eventTypeSchema.safeParse(value).success;
}

export function isTimeRange(value: string): value is TimeRange {
  return value in TIME_RANGES;
}

export function isEventName(value: string): boolean {
  return /^[a-z][a-z0-9_]{0,63}$/.test(value);
}
