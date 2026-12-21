import { validateEvent, type SpectroEvent } from '@spectro/protocol';
import type { z } from 'zod';

import {
  eventPageSchema,
  issueHistorySchema,
  issuePageSchema,
  networkPageSchema,
  performancePageSchema,
  releasePageSchema,
  type EventProcessingDto,
  type IssuePageDto,
  type IssueLifecycleHistoryRecordDto,
  type NetworkGroupDto,
  type PerformanceGroupDto,
  type ReleaseHealthDto,
} from './api-dto.js';
import { ToolError } from './errors.js';

const TOKEN_PATTERN = /^spk_[A-Za-z0-9_-]{43}$/;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_ORIGIN_LENGTH = 512;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// oxlint-disable-next-line no-control-regex -- origins reject whitespace and control characters.
const CONTROL_OR_WHITESPACE = /[\s\u0000-\u001f\u007f]/u;

export const PACKAGE_VERSION = '0.1.0-private.0';

export interface McpRuntimeConfig {
  readonly apiOrigin: string;
  readonly consoleOrigin: string;
  readonly token: string;
}

export interface DimensionQueryParams {
  readonly userId?: string | undefined;
  readonly anonymousId?: string | undefined;
  readonly pagePath?: string | undefined;
  readonly traceId?: string | undefined;
  readonly tagKey?: string | undefined;
  readonly tagValue?: string | undefined;
  readonly browserName?: string | undefined;
  readonly osName?: string | undefined;
  readonly deviceType?: 'desktop' | 'mobile' | 'tablet' | 'unknown' | undefined;
}

export interface IssueQueryParams extends DimensionQueryParams {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly status?: 'open' | 'resolved' | 'ignored' | undefined;
  readonly name?: string | undefined;
  readonly release?: string | undefined;
  readonly query?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface EventQueryParams {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly type?:
    | 'session'
    | 'page'
    | 'error'
    | 'performance'
    | 'network'
    | 'interaction'
    | 'custom'
    | undefined;
  readonly name?: string | undefined;
  readonly release?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly pageId?: string | undefined;
  readonly fingerprint?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface IssueHistoryQueryParams {
  readonly projectId: string;
  readonly environment: string;
  readonly fingerprint: string;
  readonly limit: number;
}

export interface ReleaseQueryParams {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface PerformanceQueryParams extends DimensionQueryParams {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly metric?:
    | 'lcp'
    | 'inp'
    | 'cls'
    | 'fcp'
    | 'ttfb'
    | 'long_task'
    | 'navigation'
    | 'resource_timing'
    | undefined;
  readonly release?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface NetworkQueryParams extends DimensionQueryParams {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
  readonly initiator?: 'fetch' | 'xhr' | 'resource' | undefined;
  readonly method?: string | undefined;
  readonly success?: boolean | undefined;
  readonly release?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface ValidatedEventListItem {
  readonly event: SpectroEvent;
  readonly processing: EventProcessingDto;
}

export interface ValidatedEventPage {
  readonly data: readonly ValidatedEventListItem[];
  readonly nextCursor?: string;
}

export interface IssueHistoryResult {
  readonly data: readonly IssueLifecycleHistoryRecordDto[];
}

export function validateOrigin(raw: string, label: string): string {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_ORIGIN_LENGTH ||
    CONTROL_OR_WHITESPACE.test(raw)
  ) {
    throw new ToolError('configuration_invalid', `The ${label} is invalid.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ToolError('configuration_invalid', `The ${label} is invalid.`);
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new ToolError('configuration_invalid', `The ${label} is invalid.`);
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new ToolError('configuration_invalid', `The ${label} is invalid.`);
  }
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
  ) {
    throw new ToolError('configuration_invalid', `The ${label} is invalid.`);
  }
  if (parsed.origin === 'null') {
    throw new ToolError('configuration_invalid', `The ${label} is invalid.`);
  }
  return parsed.origin;
}

export function resolveRuntimeConfig(
  env: NodeJS.ProcessEnv,
  apiOriginFlag?: string,
): McpRuntimeConfig {
  const rawApiOrigin = apiOriginFlag ?? env.SPECTRO_API_ORIGIN;
  if (rawApiOrigin === undefined || rawApiOrigin === '') {
    throw new ToolError('configuration_invalid', 'The API origin is not configured.');
  }
  const apiOrigin = validateOrigin(rawApiOrigin, 'API origin');
  const rawConsoleOrigin = env.SPECTRO_CONSOLE_ORIGIN;
  const consoleOrigin =
    rawConsoleOrigin === undefined || rawConsoleOrigin === ''
      ? apiOrigin
      : validateOrigin(rawConsoleOrigin, 'Console origin');
  const token = env.SPECTRO_API_TOKEN;
  if (token === undefined || token === '') {
    throw new ToolError('missing_token', 'The SPECTRO_API_TOKEN environment variable is required.');
  }
  if (!TOKEN_PATTERN.test(token)) {
    throw new ToolError('invalid_token', 'The machine token is invalid.');
  }
  return { apiOrigin, consoleOrigin, token };
}

function parseDto<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ToolError('api_response_invalid', 'The Product API returned an invalid response.');
  }
  return parsed.data;
}

function append(
  params: URLSearchParams,
  key: string,
  value: string | number | boolean | undefined,
): void {
  if (value === undefined) return;
  params.set(key, typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value));
}

function appendDimensions(params: URLSearchParams, input: DimensionQueryParams): void {
  append(params, 'userId', input.userId);
  append(params, 'anonymousId', input.anonymousId);
  append(params, 'pagePath', input.pagePath);
  append(params, 'traceId', input.traceId);
  append(params, 'tagKey', input.tagKey);
  append(params, 'tagValue', input.tagValue);
  append(params, 'browserName', input.browserName);
  append(params, 'osName', input.osName);
  append(params, 'deviceType', input.deviceType);
}

function parseErrorBody(body: Uint8Array | undefined): { hasCursorIssue: boolean } {
  if (body === undefined) return { hasCursorIssue: false };
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { hasCursorIssue: false };
    }
    const error = (parsed as { error?: unknown }).error;
    if (error === null || typeof error !== 'object' || Array.isArray(error)) {
      return { hasCursorIssue: false };
    }
    const issues = (error as { issues?: unknown }).issues;
    if (!Array.isArray(issues)) return { hasCursorIssue: false };
    return {
      hasCursorIssue: issues.some(
        (issue) =>
          issue !== null &&
          typeof issue === 'object' &&
          typeof (issue as { path?: unknown }).path === 'string' &&
          ((issue as { path: string }).path === 'cursor' ||
            (issue as { path: string }).path.endsWith('.cursor')),
      ),
    };
  } catch {
    return { hasCursorIssue: false };
  }
}

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || !/^\d+$/.test(header)) return undefined;
  const parsed = Number(header);
  if (!Number.isSafeInteger(parsed)) return undefined;
  return Math.min(3600, Math.max(1, parsed));
}

function apiTimeoutError(): ToolError {
  return new ToolError('api_timeout', 'The Product API request timed out.', { retryable: true });
}

const ABORTED = Symbol('aborted');

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof ABORTED> {
  if (signal.aborted) return ABORTED;
  return await new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = (): void => {
      resolve(ABORTED);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface ProductApiClientOptions {
  readonly config: McpRuntimeConfig;
  readonly fetchImpl?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
}

export class ProductApiClient {
  readonly #config: McpRuntimeConfig;
  readonly #fetch: typeof fetch;
  readonly #requestTimeoutMs: number;
  readonly #now: () => number;

  constructor(options: ProductApiClientOptions) {
    this.#config = options.config;
    this.#fetch = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
  }

  get config(): McpRuntimeConfig {
    return this.#config;
  }

  async #readBounded(
    response: Response,
    limit: number,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'ok'; readonly bytes: Uint8Array }
    | { readonly kind: 'too_large' }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'timeout' }
  > {
    if (signal.aborted) return { kind: 'timeout' };
    const declared = response.headers.get('content-length');
    if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
      void response.body?.cancel().catch(() => undefined);
      return { kind: 'too_large' };
    }
    if (response.body === null) {
      try {
        const buffered = await awaitWithAbort(response.arrayBuffer(), signal);
        if (buffered === ABORTED || signal.aborted) return { kind: 'timeout' };
        const bytes = new Uint8Array(buffered);
        if (bytes.byteLength > limit) return { kind: 'too_large' };
        return { kind: 'ok', bytes };
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return { kind: 'timeout' };
        return { kind: 'invalid' };
      }
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        // oxlint-disable-next-line no-await-in-loop -- stream chunks must be read sequentially under the byte ceiling and deadline.
        const read = await awaitWithAbort(reader.read(), signal);
        if (read === ABORTED || signal.aborted) {
          void reader.cancel().catch(() => undefined);
          return { kind: 'timeout' };
        }
        if (read.done) break;
        total += read.value.byteLength;
        if (total > limit) {
          void reader.cancel().catch(() => undefined);
          return { kind: 'too_large' };
        }
        chunks.push(read.value);
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        void reader.cancel().catch(() => undefined);
        return { kind: 'timeout' };
      }
      return { kind: 'invalid' };
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { kind: 'ok', bytes };
  }

  async #request(
    path: string,
    params: URLSearchParams,
    deadlineAt: number | undefined,
  ): Promise<unknown> {
    const remaining =
      deadlineAt === undefined
        ? this.#requestTimeoutMs
        : Math.min(this.#requestTimeoutMs, deadlineAt - this.#now());
    if (remaining <= 0) throw apiTimeoutError();
    const query = params.toString();
    const url = `${this.#config.apiOrigin}${path}${query === '' ? '' : `?${query}`}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, Math.floor(remaining)));
    timer.unref?.();
    try {
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${this.#config.token}`,
            accept: 'application/json',
            'user-agent': `@spectro/mcp/${PACKAGE_VERSION}`,
          },
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) throw apiTimeoutError();
        throw new ToolError('api_unreachable', 'The Product API could not be reached.', {
          retryable: true,
        });
      }
      if (controller.signal.aborted) throw apiTimeoutError();

      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        throw new ToolError('redirect_rejected', 'The Product API redirect was rejected.', {
          httpStatus: response.status,
        });
      }

      if (!response.ok) {
        const errorBody = await this.#readBounded(
          response,
          MAX_ERROR_BODY_BYTES,
          controller.signal,
        );
        if (errorBody.kind === 'timeout' || controller.signal.aborted) throw apiTimeoutError();
        const body = errorBody.kind === 'ok' ? parseErrorBody(errorBody.bytes) : undefined;
        if (response.status === 400) {
          if (body?.hasCursorIssue === true) {
            throw new ToolError('invalid_cursor', 'The cursor is invalid.', {
              issues: [{ path: 'cursor', message: 'must be a valid cursor' }],
            });
          }
          throw new ToolError('invalid_query', 'The Product API rejected the query.');
        }
        if (response.status === 401) {
          throw new ToolError(
            'invalid_token',
            'The machine token is invalid, expired, or revoked.',
          );
        }
        if (response.status === 403) {
          throw new ToolError('forbidden', 'Access to this project or environment is denied.');
        }
        if (response.status === 429) {
          const retryAfterSeconds = parseRetryAfter(response.headers.get('retry-after'));
          throw new ToolError('rate_limited', 'The machine token rate limit was exceeded.', {
            retryable: true,
            httpStatus: 429,
            ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
          });
        }
        if (response.status >= 500) {
          throw new ToolError('api_unavailable', 'The Product API is temporarily unavailable.', {
            retryable: true,
            httpStatus: response.status,
          });
        }
        throw new ToolError('api_unavailable', 'The Product API could not complete the request.', {
          httpStatus: response.status,
        });
      }

      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (contentType !== 'application/json') {
        void response.body?.cancel().catch(() => undefined);
        throw new ToolError(
          'api_response_invalid',
          'The Product API returned an invalid response.',
        );
      }
      const body = await this.#readBounded(response, MAX_RESPONSE_BYTES, controller.signal);
      if (body.kind === 'timeout' || controller.signal.aborted) throw apiTimeoutError();
      if (body.kind === 'too_large') {
        throw new ToolError(
          'api_response_too_large',
          'The Product API response exceeded the size limit.',
        );
      }
      if (body.kind === 'invalid') {
        throw new ToolError(
          'api_response_invalid',
          'The Product API returned an invalid response.',
        );
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(body.bytes);
      } catch {
        throw new ToolError(
          'api_response_invalid',
          'The Product API returned an invalid response.',
        );
      }
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new ToolError(
          'api_response_invalid',
          'The Product API returned an invalid response.',
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async listIssues(params: IssueQueryParams, deadlineAt?: number): Promise<IssuePageDto> {
    const query = new URLSearchParams();
    append(query, 'environment', params.environment);
    append(query, 'from', params.from);
    append(query, 'to', params.to);
    append(query, 'name', params.name);
    append(query, 'release', params.release);
    append(query, 'status', params.status);
    appendDimensions(query, params);
    append(query, 'query', params.query);
    append(query, 'limit', params.limit);
    append(query, 'cursor', params.cursor);
    const raw = await this.#request(
      `/v1/projects/${encodeURIComponent(params.projectId)}/issues`,
      query,
      deadlineAt,
    );
    return parseDto(issuePageSchema, raw);
  }

  async listEvents(params: EventQueryParams, deadlineAt?: number): Promise<ValidatedEventPage> {
    const query = new URLSearchParams();
    append(query, 'environment', params.environment);
    append(query, 'from', params.from);
    append(query, 'to', params.to);
    append(query, 'type', params.type);
    append(query, 'name', params.name);
    append(query, 'release', params.release);
    append(query, 'sessionId', params.sessionId);
    append(query, 'pageId', params.pageId);
    append(query, 'fingerprint', params.fingerprint);
    append(query, 'limit', params.limit);
    append(query, 'cursor', params.cursor);
    const raw = await this.#request(
      `/v1/projects/${encodeURIComponent(params.projectId)}/events`,
      query,
      deadlineAt,
    );
    const page = parseDto(eventPageSchema, raw);
    const data: ValidatedEventListItem[] = [];
    for (const item of page.data) {
      const validation = validateEvent(item.event);
      if (!validation.success) {
        throw new ToolError(
          'api_response_invalid',
          'The Product API returned an invalid response.',
        );
      }
      const event = validation.data;
      if (
        event.context.project.id !== params.projectId ||
        event.context.environment !== params.environment
      ) {
        throw new ToolError(
          'api_response_invalid',
          'The Product API returned an invalid response.',
        );
      }
      data.push({ event, processing: item.processing });
    }
    return {
      data,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    };
  }

  async listIssueHistory(
    params: IssueHistoryQueryParams,
    deadlineAt?: number,
  ): Promise<IssueHistoryResult> {
    const query = new URLSearchParams();
    append(query, 'environment', params.environment);
    append(query, 'limit', params.limit);
    const raw = await this.#request(
      `/v1/projects/${encodeURIComponent(params.projectId)}/issues/${params.fingerprint}/history`,
      query,
      deadlineAt,
    );
    const parsed = parseDto(issueHistorySchema, raw);
    if (parsed.data.some((record) => record.fingerprint !== params.fingerprint)) {
      throw new ToolError('api_response_invalid', 'The Product API returned an invalid response.');
    }
    return parsed;
  }

  async listReleases(
    params: ReleaseQueryParams,
    deadlineAt?: number,
  ): Promise<{
    readonly data: readonly ReleaseHealthDto[];
    readonly nextCursor?: string | undefined;
  }> {
    const query = new URLSearchParams();
    append(query, 'environment', params.environment);
    append(query, 'from', params.from);
    append(query, 'to', params.to);
    append(query, 'limit', params.limit);
    append(query, 'cursor', params.cursor);
    const raw = await this.#request(
      `/v1/projects/${encodeURIComponent(params.projectId)}/releases`,
      query,
      deadlineAt,
    );
    return parseDto(releasePageSchema, raw);
  }

  async listPerformance(
    params: PerformanceQueryParams,
    deadlineAt?: number,
  ): Promise<{
    readonly data: readonly PerformanceGroupDto[];
    readonly nextCursor?: string | undefined;
  }> {
    const query = new URLSearchParams();
    append(query, 'environment', params.environment);
    append(query, 'from', params.from);
    append(query, 'to', params.to);
    append(query, 'metric', params.metric);
    append(query, 'release', params.release);
    appendDimensions(query, params);
    append(query, 'limit', params.limit);
    append(query, 'cursor', params.cursor);
    const raw = await this.#request(
      `/v1/projects/${encodeURIComponent(params.projectId)}/performance`,
      query,
      deadlineAt,
    );
    return parseDto(performancePageSchema, raw);
  }

  async listNetwork(
    params: NetworkQueryParams,
    deadlineAt?: number,
  ): Promise<{
    readonly data: readonly NetworkGroupDto[];
    readonly nextCursor?: string | undefined;
  }> {
    const query = new URLSearchParams();
    append(query, 'environment', params.environment);
    append(query, 'from', params.from);
    append(query, 'to', params.to);
    append(query, 'initiator', params.initiator);
    append(query, 'method', params.method);
    append(query, 'success', params.success);
    append(query, 'release', params.release);
    appendDimensions(query, params);
    append(query, 'limit', params.limit);
    append(query, 'cursor', params.cursor);
    const raw = await this.#request(
      `/v1/projects/${encodeURIComponent(params.projectId)}/network`,
      query,
      deadlineAt,
    );
    return parseDto(networkPageSchema, raw);
  }
}
