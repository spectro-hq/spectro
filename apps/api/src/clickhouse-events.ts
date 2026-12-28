import { MAX_ORIGINAL_FILENAME_LENGTH, MAX_ORIGINAL_FUNCTION_LENGTH } from '@spectro/artifacts';
import type { SpectroEvent } from '@spectro/protocol';
import { validateEvent } from '@spectro/protocol';
import { z } from 'zod';

import {
  encodeEventCursor,
  type EventListItem,
  type EventListPage,
  type EventListQuery,
  type EventQueryStore,
  type EventSymbolicationMetadata,
  type SymbolicatedStackFrame,
} from './events.js';
import {
  appendClickHouseLogicalExpiryClause,
  appendDimensionFilterClauses,
  appendSubstringSearchClause,
  baseClickHouseParams,
  CLICKHOUSE_EVENTS_TABLE,
  clickHouseExecutionSettingsClause,
  paginateClickHouseRows,
  resolveClickHouseExecutionGuards,
  type ClickHouseExecutionGuards,
  type ClickHouseJsonEachRowClient,
  type ClickHouseRetentionOptions,
} from './clickhouse-shared.js';

const symbolicationStatusSchema = z.enum([
  'symbolicated',
  'partial',
  'missing_artifact',
  'not_applicable',
]);

const symbolicatedStackFrameSchema = z
  .object({
    originalFilename: z.string().min(1).max(MAX_ORIGINAL_FILENAME_LENGTH).optional(),
    originalFunction: z.string().min(1).max(MAX_ORIGINAL_FUNCTION_LENGTH).optional(),
    originalLineno: z.number().int().nonnegative().optional(),
    originalColno: z.number().int().nonnegative().optional(),
    inApp: z.boolean().optional(),
    mapped: z.boolean(),
  })
  .strict();

const symbolicatedFramesSchema = z.array(symbolicatedStackFrameSchema).max(50);

const clickHouseEventQueryRowSchema = z
  .object({
    event_id: z.string(),
    event_version: z.number().int().nonnegative(),
    event_type: z.string(),
    event_name: z.string(),
    timestamp_ms: z.union([z.string(), z.number()]),
    envelope_sent_at_ms: z.union([z.string(), z.number()]),
    admitted_at_ms: z.union([z.string(), z.number()]).optional(),
    processed_at_ms: z.union([z.string(), z.number()]),
    processing_version: z.number().int().nonnegative(),
    project_id: z.string(),
    environment: z.string(),
    error_fingerprint: z.string().max(256),
    fingerprint_version: z.number().int().min(1).max(2).optional(),
    symbolication_status: z.string().max(32).optional(),
    selected_artifact_id: z.string().max(128).optional(),
    symbolicated_frames_json: z.string().optional(),
    context_json: z.string(),
    payload_json: z.string(),
  })
  .strict();

type ClickHouseEventQueryRow = z.infer<typeof clickHouseEventQueryRowSchema>;

export type ClickHouseQueryClient = ClickHouseJsonEachRowClient;

export class StoredEventValidationError extends Error {
  constructor() {
    super('Stored event failed protocol validation');
    this.name = 'StoredEventValidationError';
  }
}

function safeInteger(value: string | number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new StoredEventValidationError();
  }
  return parsed;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new StoredEventValidationError();
  }
}

function parseSymbolication(row: ClickHouseEventQueryRow): EventSymbolicationMetadata | undefined {
  const rawStatus = row.symbolication_status;
  if (rawStatus === undefined || rawStatus.length === 0) return undefined;
  const statusParsed = symbolicationStatusSchema.safeParse(rawStatus);
  if (!statusParsed.success) throw new StoredEventValidationError();

  const artifactId =
    row.selected_artifact_id !== undefined && row.selected_artifact_id.length > 0
      ? row.selected_artifact_id
      : undefined;

  let frames: readonly SymbolicatedStackFrame[] | undefined;
  if (row.symbolicated_frames_json !== undefined && row.symbolicated_frames_json.length > 0) {
    const parsedFrames = symbolicatedFramesSchema.safeParse(
      parseJson(row.symbolicated_frames_json),
    );
    if (!parsedFrames.success) throw new StoredEventValidationError();
    frames = parsedFrames.data.map((frame) => ({
      mapped: frame.mapped,
      ...(frame.originalFilename === undefined ? {} : { originalFilename: frame.originalFilename }),
      ...(frame.originalFunction === undefined ? {} : { originalFunction: frame.originalFunction }),
      ...(frame.originalLineno === undefined ? {} : { originalLineno: frame.originalLineno }),
      ...(frame.originalColno === undefined ? {} : { originalColno: frame.originalColno }),
      ...(frame.inApp === undefined ? {} : { inApp: frame.inApp }),
    }));
  }

  return {
    status: statusParsed.data,
    ...(artifactId === undefined ? {} : { artifactId }),
    ...(frames === undefined ? {} : { frames }),
  };
}

function toEvent(row: ClickHouseEventQueryRow): SpectroEvent {
  const context = parseJson(row.context_json);
  const payload = parseJson(row.payload_json);
  const candidate = {
    id: row.event_id,
    version: row.event_version,
    type: row.event_type,
    name: row.event_name,
    timestamp: safeInteger(row.timestamp_ms),
    context,
    payload,
  };
  const validation = validateEvent(candidate);

  if (
    !validation.success ||
    validation.data.context.project.id !== row.project_id ||
    validation.data.context.environment !== row.environment
  ) {
    throw new StoredEventValidationError();
  }

  return validation.data;
}

function toListItem(row: ClickHouseEventQueryRow): EventListItem {
  const fingerprint = row.error_fingerprint;
  const admittedAt = row.admitted_at_ms === undefined ? 0 : safeInteger(row.admitted_at_ms);
  const symbolication = parseSymbolication(row);
  const fingerprintVersion: 1 | 2 | undefined =
    fingerprint.length > 0 && row.fingerprint_version !== undefined
      ? row.fingerprint_version === 2
        ? 2
        : 1
      : undefined;

  return {
    event: toEvent(row),
    processing: {
      version: safeInteger(row.processing_version),
      envelopeSentAt: safeInteger(row.envelope_sent_at_ms),
      ...(admittedAt > 0 ? { admittedAt } : {}),
      processedAt: safeInteger(row.processed_at_ms),
      ...(fingerprint.length > 0 ? { errorFingerprint: fingerprint } : {}),
      ...(fingerprintVersion === undefined ? {} : { fingerprintVersion }),
      ...(symbolication === undefined ? {} : { symbolication }),
    },
  };
}

export function parseStoredEventItems(value: unknown): EventListItem[] {
  return z.array(clickHouseEventQueryRowSchema).parse(value).map(toListItem);
}

function filterClause(query: EventListQuery): {
  readonly conditions: string[];
  readonly parameters: Record<string, unknown>;
} {
  const conditions = [
    'project_id = {projectId:String}',
    'environment = {environment:String}',
    'timestamp_ms >= {fromMs:UInt64}',
    'timestamp_ms <= {toMs:UInt64}',
  ];
  const parameters = baseClickHouseParams(query);

  if (query.type !== undefined) {
    conditions.push('event_type = {eventType:String}');
    parameters.eventType = query.type;
  }
  if (query.name !== undefined) {
    conditions.push('event_name = {eventName:String}');
    parameters.eventName = query.name;
  }
  if (query.release !== undefined) {
    conditions.push('release_version = {releaseVersion:String}');
    parameters.releaseVersion = query.release;
  }
  if (query.sessionId !== undefined) {
    conditions.push('session_id = {sessionId:String}');
    parameters.sessionId = query.sessionId;
  }
  if (query.pageId !== undefined) {
    conditions.push('page_id = {pageId:String}');
    parameters.pageId = query.pageId;
  }
  if (query.fingerprint !== undefined) {
    conditions.push('error_fingerprint = {errorFingerprint:String}');
    parameters.errorFingerprint = query.fingerprint;
  }
  appendDimensionFilterClauses(conditions, parameters, query);
  if (query.query !== undefined) {
    if (query.type !== 'error' && query.type !== 'interaction') {
      throw new Error('Substring search is only permitted for error or interaction events');
    }
    appendSubstringSearchClause(conditions, parameters, query.type, query.query);
  }
  if (query.cursor !== undefined) {
    conditions.push(
      '(timestamp_ms < {cursorTimestamp:UInt64} OR (timestamp_ms = {cursorTimestamp:UInt64} AND event_id < {cursorEventId:UUID}))',
    );
    parameters.cursorTimestamp = String(query.cursor.timestamp);
    parameters.cursorEventId = query.cursor.eventId;
  }

  return { conditions, parameters };
}

export class ClickHouseEventQueryStore implements EventQueryStore {
  readonly #client: ClickHouseQueryClient;
  readonly #guards: ClickHouseExecutionGuards;
  readonly #retention: ClickHouseRetentionOptions | undefined;

  constructor(
    client: ClickHouseQueryClient,
    guards: Partial<ClickHouseExecutionGuards> = {},
    retention?: ClickHouseRetentionOptions,
  ) {
    this.#client = client;
    this.#guards = resolveClickHouseExecutionGuards(guards);
    this.#retention = retention;
  }

  async list(query: EventListQuery): Promise<EventListPage> {
    const filter = filterClause(query);
    await appendClickHouseLogicalExpiryClause(
      filter.conditions,
      filter.parameters,
      this.#retention,
    );
    const result = await this.#client.query({
      query: `
        SELECT
          event_id,
          event_version,
          event_type,
          event_name,
          timestamp_ms,
          envelope_sent_at_ms,
          admitted_at_ms,
          processed_at_ms,
          processing_version,
          project_id,
          environment,
          error_fingerprint,
          fingerprint_version,
          symbolication_status,
          selected_artifact_id,
          symbolicated_frames_json,
          context_json,
          payload_json
        FROM ${CLICKHOUSE_EVENTS_TABLE} FINAL
        WHERE ${filter.conditions.join('\n          AND ')}
        ORDER BY timestamp_ms DESC, event_id DESC
        LIMIT {rowLimit:UInt16}
        ${clickHouseExecutionSettingsClause(this.#guards)}
      `,
      query_params: filter.parameters,
      format: 'JSONEachRow',
    });
    const rows = z.array(clickHouseEventQueryRowSchema).parse(await result.json());
    return paginateClickHouseRows(rows, query.limit, toListItem, (last) =>
      encodeEventCursor({ timestamp: last.event.timestamp, eventId: last.event.id }),
    );
  }
}
