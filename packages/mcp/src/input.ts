import { ToolError } from './errors.js';
import type {
  DimensionQueryParams,
  IssueQueryParams,
  NetworkQueryParams,
  PerformanceQueryParams,
} from './client.js';
import { isRecord } from './bounds.js';
import { maxWindowMsFor, validateToolInput, type ToolName } from './schemas.js';

const ISSUE_STATUSES = ['open', 'resolved', 'ignored'] as const;
const EVENT_TYPES = [
  'session',
  'page',
  'error',
  'performance',
  'network',
  'interaction',
  'custom',
] as const;
const PERFORMANCE_METRICS = [
  'lcp',
  'inp',
  'cls',
  'fcp',
  'ttfb',
  'long_task',
  'navigation',
  'resource_timing',
] as const;
const NETWORK_INITIATORS = ['fetch', 'xhr', 'resource'] as const;
const DEVICE_TYPES = ['desktop', 'mobile', 'tablet', 'unknown'] as const;

type IssueStatus = (typeof ISSUE_STATUSES)[number];
type EventType = (typeof EVENT_TYPES)[number];
type PerformanceMetric = (typeof PERFORMANCE_METRICS)[number];
type NetworkInitiator = (typeof NETWORK_INITIATORS)[number];
type DeviceType = (typeof DEVICE_TYPES)[number];

export interface DimensionFilterInput {
  readonly userId?: string | undefined;
  readonly anonymousId?: string | undefined;
  readonly pagePath?: string | undefined;
  readonly traceId?: string | undefined;
  readonly tagKey?: string | undefined;
  readonly tagValue?: string | undefined;
  readonly browserName?: string | undefined;
  readonly osName?: string | undefined;
  readonly deviceType?: DeviceType | undefined;
}

export interface BaseWindowInput {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
}

export interface ListIssuesInput extends BaseWindowInput, DimensionFilterInput {
  readonly status?: IssueStatus | undefined;
  readonly name?: string | undefined;
  readonly release?: string | undefined;
  readonly query?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface GetIssueEvidenceInput extends BaseWindowInput {
  readonly fingerprint: string;
  readonly release?: string | undefined;
  readonly occurrenceLimit: number;
  readonly frameLimit: number;
  readonly historyLimit: number;
  readonly occurrenceCursor?: string | undefined;
}

export interface GetSessionTimelineInput extends BaseWindowInput {
  readonly sessionId: string;
  readonly type?: EventType | undefined;
  readonly name?: string | undefined;
  readonly pageId?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface GetReleaseHealthInput extends BaseWindowInput {
  readonly releases: readonly string[];
  readonly cursor?: string | undefined;
}

export interface ListPerformanceGroupsInput extends BaseWindowInput, DimensionFilterInput {
  readonly metric?: PerformanceMetric | undefined;
  readonly release?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface ListNetworkGroupsInput extends BaseWindowInput, DimensionFilterInput {
  readonly initiator?: NetworkInitiator | undefined;
  readonly method?: string | undefined;
  readonly success?: boolean | undefined;
  readonly release?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export type ParsedToolInput =
  | { readonly tool: 'list_issues'; readonly input: ListIssuesInput }
  | { readonly tool: 'get_issue_evidence'; readonly input: GetIssueEvidenceInput }
  | { readonly tool: 'get_session_timeline'; readonly input: GetSessionTimelineInput }
  | { readonly tool: 'get_release_health'; readonly input: GetReleaseHealthInput }
  | { readonly tool: 'list_performance_groups'; readonly input: ListPerformanceGroupsInput }
  | { readonly tool: 'list_network_groups'; readonly input: ListNetworkGroupsInput };

function validateAgainst(tool: ToolName, raw: unknown): Record<string, unknown> {
  const issues = validateToolInput(tool, raw);
  if (issues.length > 0) {
    throw new ToolError('invalid_arguments', 'Tool arguments are invalid.', { issues });
  }
  if (!isRecord(raw)) {
    throw new ToolError('invalid_arguments', 'Tool arguments must be an object.');
  }
  return raw;
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string')
    throw new ToolError('internal_error', 'Input normalization failed.');
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string')
    throw new ToolError('internal_error', 'Input normalization failed.');
  return value;
}

function requireInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ToolError('internal_error', 'Input normalization failed.');
  }
  return value;
}

function optionalInteger(
  record: Record<string, unknown>,
  key: string,
  fallback: number | undefined,
): number | undefined {
  const value = record[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ToolError('internal_error', 'Input normalization failed.');
  }
  return value;
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean')
    throw new ToolError('internal_error', 'Input normalization failed.');
  return value;
}

function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  required: boolean,
): T | undefined {
  if (value === undefined) {
    if (required) throw new ToolError('internal_error', 'Input normalization failed.');
    return undefined;
  }
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw new ToolError('internal_error', 'Input normalization failed.');
  return match;
}

function parseWindow(tool: ToolName, record: Record<string, unknown>): BaseWindowInput {
  const projectId = requireString(record, 'projectId');
  const environment = requireString(record, 'environment');
  const from = requireInteger(record, 'from');
  const to = requireInteger(record, 'to');
  if (from > to) {
    throw new ToolError('invalid_window', 'The window start must not be after its end.', {
      issues: [{ path: 'from', message: 'must be less than or equal to to' }],
    });
  }
  if (to - from > maxWindowMsFor(tool)) {
    throw new ToolError('invalid_window', 'The requested window exceeds the tool limit.', {
      issues: [{ path: 'to', message: 'must not exceed the maximum window' }],
    });
  }
  return { projectId, environment, from, to };
}

function parseDimensions(record: Record<string, unknown>): DimensionFilterInput {
  const deviceType = enumValue(record.deviceType, DEVICE_TYPES, false);
  return {
    userId: optionalString(record, 'userId'),
    anonymousId: optionalString(record, 'anonymousId'),
    pagePath: optionalString(record, 'pagePath'),
    traceId: optionalString(record, 'traceId'),
    tagKey: optionalString(record, 'tagKey'),
    tagValue: optionalString(record, 'tagValue'),
    browserName: optionalString(record, 'browserName'),
    osName: optionalString(record, 'osName'),
    ...(deviceType === undefined ? {} : { deviceType }),
  };
}

export function parseToolInput(tool: ToolName, raw: unknown): ParsedToolInput {
  const record = validateAgainst(tool, raw);
  switch (tool) {
    case 'list_issues': {
      const window = parseWindow(tool, record);
      const status = enumValue(record.status, ISSUE_STATUSES, false);
      const input: ListIssuesInput = {
        ...window,
        ...parseDimensions(record),
        ...(status === undefined ? {} : { status }),
        name: optionalString(record, 'name'),
        release: optionalString(record, 'release'),
        query: optionalString(record, 'query'),
        limit: optionalInteger(record, 'limit', 10) ?? 10,
        cursor: optionalString(record, 'cursor'),
      };
      return { tool, input };
    }
    case 'get_issue_evidence': {
      const window = parseWindow(tool, record);
      const input: GetIssueEvidenceInput = {
        ...window,
        fingerprint: requireString(record, 'fingerprint'),
        release: optionalString(record, 'release'),
        occurrenceLimit: optionalInteger(record, 'occurrenceLimit', 2) ?? 2,
        frameLimit: optionalInteger(record, 'frameLimit', 8) ?? 8,
        historyLimit: optionalInteger(record, 'historyLimit', 10) ?? 10,
        occurrenceCursor: optionalString(record, 'occurrenceCursor'),
      };
      return { tool, input };
    }
    case 'get_session_timeline': {
      const window = parseWindow(tool, record);
      const type = enumValue(record.type, EVENT_TYPES, false);
      const input: GetSessionTimelineInput = {
        ...window,
        sessionId: requireString(record, 'sessionId'),
        ...(type === undefined ? {} : { type }),
        name: optionalString(record, 'name'),
        pageId: optionalString(record, 'pageId'),
        limit: optionalInteger(record, 'limit', 10) ?? 10,
        cursor: optionalString(record, 'cursor'),
      };
      return { tool, input };
    }
    case 'get_release_health': {
      const window = parseWindow(tool, record);
      const rawReleases = record.releases;
      if (!Array.isArray(rawReleases)) {
        throw new ToolError('internal_error', 'Input normalization failed.');
      }
      const releases: string[] = [];
      const releaseEntries: readonly unknown[] = rawReleases;
      for (const entry of releaseEntries) {
        if (typeof entry !== 'string') {
          throw new ToolError('internal_error', 'Input normalization failed.');
        }
        releases.push(entry);
      }
      const input: GetReleaseHealthInput = {
        ...window,
        releases,
        cursor: optionalString(record, 'cursor'),
      };
      return { tool, input };
    }
    case 'list_performance_groups': {
      const window = parseWindow(tool, record);
      const metric = enumValue(record.metric, PERFORMANCE_METRICS, false);
      const input: ListPerformanceGroupsInput = {
        ...window,
        ...parseDimensions(record),
        ...(metric === undefined ? {} : { metric }),
        release: optionalString(record, 'release'),
        limit: optionalInteger(record, 'limit', 10) ?? 10,
        cursor: optionalString(record, 'cursor'),
      };
      return { tool, input };
    }
    case 'list_network_groups': {
      const window = parseWindow(tool, record);
      const initiator = enumValue(record.initiator, NETWORK_INITIATORS, false);
      const input: ListNetworkGroupsInput = {
        ...window,
        ...parseDimensions(record),
        ...(initiator === undefined ? {} : { initiator }),
        method: optionalString(record, 'method'),
        success: optionalBoolean(record, 'success'),
        release: optionalString(record, 'release'),
        limit: optionalInteger(record, 'limit', 10) ?? 10,
        cursor: optionalString(record, 'cursor'),
      };
      return { tool, input };
    }
  }
}

export function toIssueQueryParams(input: ListIssuesInput): IssueQueryParams {
  return {
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
    status: input.status,
    name: input.name,
    release: input.release,
    query: input.query,
    userId: input.userId,
    anonymousId: input.anonymousId,
    pagePath: input.pagePath,
    traceId: input.traceId,
    tagKey: input.tagKey,
    tagValue: input.tagValue,
    browserName: input.browserName,
    osName: input.osName,
    deviceType: input.deviceType,
    limit: input.limit,
    cursor: input.cursor,
  };
}

export function toPerformanceQueryParams(
  input: ListPerformanceGroupsInput,
): PerformanceQueryParams {
  return {
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
    metric: input.metric,
    release: input.release,
    userId: input.userId,
    anonymousId: input.anonymousId,
    pagePath: input.pagePath,
    traceId: input.traceId,
    tagKey: input.tagKey,
    tagValue: input.tagValue,
    browserName: input.browserName,
    osName: input.osName,
    deviceType: input.deviceType,
    limit: input.limit,
    cursor: input.cursor,
  };
}

export function toNetworkQueryParams(input: ListNetworkGroupsInput): NetworkQueryParams {
  return {
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
    initiator: input.initiator,
    method: input.method,
    success: input.success,
    release: input.release,
    userId: input.userId,
    anonymousId: input.anonymousId,
    pagePath: input.pagePath,
    traceId: input.traceId,
    tagKey: input.tagKey,
    tagValue: input.tagValue,
    browserName: input.browserName,
    osName: input.osName,
    deviceType: input.deviceType,
    limit: input.limit,
    cursor: input.cursor,
  };
}

export type { IssueQueryParams, PerformanceQueryParams, NetworkQueryParams };
export type DimensionFilters = DimensionQueryParams;
export type { DeviceType, EventType, IssueStatus, NetworkInitiator, PerformanceMetric };
