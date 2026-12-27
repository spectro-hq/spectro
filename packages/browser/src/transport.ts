import { MAX_ENVELOPE_BYTES, serializedByteLength, type Envelope } from '@spectro/protocol';
import {
  MAX_KEEPALIVE_ENVELOPE_BYTES,
  type FlushOptions,
  type TransportResult,
} from '@spectro/types';
import {
  SpectroTransportError,
  type Transport,
  type TransportErrorResource,
  type TransportErrorScope,
  type TransportErrorWindow,
} from '@spectro/core';

export interface FetchTransportOptions {
  endpoint: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
}

const MAX_RETRY_AFTER_MS = 32 * 24 * 60 * 60 * 1_000;
const MAX_ERROR_BODY_BYTES = 4_096;
const ERROR_BODY_READ_TIMEOUT_MS = 250;
const PERMANENT_STATUS_CODES = new Set([400, 401, 403, 409, 413]);
const ALLOWED_INGEST_ERROR_CODES: ReadonlySet<string> = new Set([
  'unauthorized',
  'authorization_unavailable',
  'origin_denied',
  'invalid_nesting',
  'envelope_too_large',
  'invalid_envelope',
  'event_too_large',
  'project_scope_mismatch',
  'admission_unavailable',
  'rate_limited',
  'admission_conflict',
  'admission_in_progress',
  'quota_unavailable',
  'capacity_unavailable',
  'duplicate_event_id',
  'invalid_request',
  'permission_denied',
  'key_unavailable',
]);
const DELTA_SECONDS_PATTERN = /^\d{1,12}$/;
const HTTP_DATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const MONTH_INDEX: Readonly<Record<string, number>> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11,
};

interface ParsedErrorMetadata {
  readonly code?: string;
  readonly scope?: TransportErrorScope;
  readonly window?: TransportErrorWindow;
  readonly resource?: TransportErrorResource;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;

  if (DELTA_SECONDS_PATTERN.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
  }

  const match = HTTP_DATE_PATTERN.exec(trimmed);
  if (match === null) return undefined;
  const day = Number(match[1]);
  const monthName = match[2];
  const year = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const month = monthName === undefined ? undefined : MONTH_INDEX[monthName];
  if (
    month === undefined ||
    !Number.isInteger(day) ||
    !Number.isInteger(year) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second)
  ) {
    return undefined;
  }

  const parsedMs = Date.UTC(year, month, day, hour, minute, second);
  const check = new Date(parsedMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return undefined;
  }

  const deltaMs = parsedMs - nowMs;
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return undefined;
  return Math.min(Math.ceil(deltaMs), MAX_RETRY_AFTER_MS);
}

function cancelStreamBestEffort(target: { cancel?: () => Promise<void> } | null | undefined): void {
  if (target === null || target === undefined || typeof target.cancel !== 'function') return;
  try {
    void Promise.resolve(target.cancel()).catch(() => undefined);
  } catch {
    // Stream cancellation is strictly best-effort.
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  timeoutMs = ERROR_BODY_READ_TIMEOUT_MS,
): Promise<string | undefined> {
  try {
    const contentLengthHeader =
      typeof response.headers?.get === 'function' ? response.headers.get('content-length') : null;
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader.trim());
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        cancelStreamBestEffort(response.body);
        return undefined;
      }
    }

    if (response.body === null || typeof response.body.getReader !== 'function') {
      return undefined;
    }

    const reader = response.body.getReader();
    let settled = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

    const readAll = async (): Promise<string | undefined> => {
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        for (;;) {
          if (settled) return undefined;
          // oxlint-disable-next-line no-await-in-loop -- stream chunks arrive sequentially.
          const chunk = await reader.read();
          if (settled || chunk.done) break;
          if (!(chunk.value instanceof Uint8Array)) return undefined;
          totalBytes += chunk.value.byteLength;
          if (totalBytes > maxBytes) {
            cancelStreamBestEffort(reader);
            return undefined;
          }
          chunks.push(chunk.value);
        }
      } catch {
        return undefined;
      }
      if (settled) return undefined;
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(combined);
    };

    const timeout = new Promise<undefined>((resolve) => {
      timer = globalThis.setTimeout(() => {
        settled = true;
        cancelStreamBestEffort(reader);
        resolve(undefined);
      }, timeoutMs);
    });

    try {
      return await Promise.race([readAll(), timeout]);
    } finally {
      settled = true;
      if (timer !== undefined) globalThis.clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

function parseErrorMetadata(text: string | undefined): ParsedErrorMetadata {
  if (text === undefined || text.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainRecord(parsed)) return {};
    const error = parsed.error;
    if (!isPlainRecord(error)) return {};

    const code =
      typeof error.code === 'string' && ALLOWED_INGEST_ERROR_CODES.has(error.code)
        ? error.code
        : undefined;
    const scope: TransportErrorScope | undefined =
      error.scope === 'key' || error.scope === 'project' ? error.scope : undefined;
    const window: TransportErrorWindow | undefined =
      error.window === 'burst' || error.window === 'monthly' ? error.window : undefined;
    const resource: TransportErrorResource | undefined =
      error.resource === 'events' || error.resource === 'bytes' ? error.resource : undefined;

    return {
      ...(code === undefined ? {} : { code }),
      ...(scope === undefined ? {} : { scope }),
      ...(window === undefined ? {} : { window }),
      ...(resource === undefined ? {} : { resource }),
    };
  } catch {
    return {};
  }
}

export class FetchTransport implements Transport {
  readonly #apiKey: string;
  readonly #endpoint: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: FetchTransportOptions) {
    this.#endpoint = options.endpoint.replace(/\/$/, '');
    this.#apiKey = options.apiKey;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async send(envelope: Envelope, options: FlushOptions = {}): Promise<TransportResult> {
    const envelopeBytes = serializedByteLength(envelope);
    if (envelopeBytes > MAX_ENVELOPE_BYTES) {
      throw new SpectroTransportError(`Envelope exceeds the ${MAX_ENVELOPE_BYTES}-byte limit`, {
        code: 'envelope_too_large',
        classification: 'permanent',
      });
    }
    if (options.keepalive && envelopeBytes > MAX_KEEPALIVE_ENVELOPE_BYTES) {
      throw new SpectroTransportError(
        `Keepalive envelope exceeds the ${MAX_KEEPALIVE_ENVELOPE_BYTES}-byte limit`,
        {
          code: 'keepalive_envelope_too_large',
          classification: 'retryable',
        },
      );
    }

    let response: Response;
    try {
      response = await this.#fetch(`${this.#endpoint}/v1/envelope`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-spectro-key': this.#apiKey,
        },
        body: JSON.stringify(envelope),
        ...(options.keepalive ? { keepalive: true } : {}),
      });
    } catch {
      throw new SpectroTransportError('Failed to send Spectro envelope: network error', {
        code: 'network_error',
        classification: 'retryable',
      });
    }

    if (!response.ok) {
      const metadata = parseErrorMetadata(await readBoundedText(response, MAX_ERROR_BODY_BYTES));
      const isPermanent = PERMANENT_STATUS_CODES.has(response.status);
      const retryAfterMs =
        !isPermanent && (response.status === 429 || response.status === 503)
          ? parseRetryAfterMs(
              typeof response.headers?.get === 'function'
                ? response.headers.get('retry-after')
                : null,
            )
          : undefined;
      const classification = isPermanent
        ? 'permanent'
        : retryAfterMs !== undefined
          ? 'retryable_with_delay'
          : 'retryable';
      const message =
        metadata.code === undefined
          ? `Spectro ingestion rejected the envelope with HTTP ${response.status}`
          : `Spectro ingestion rejected the envelope with HTTP ${response.status} (${metadata.code})`;
      throw new SpectroTransportError(message, {
        status: response.status,
        classification,
        ...(metadata.code === undefined ? {} : { code: metadata.code }),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(metadata.scope === undefined ? {} : { scope: metadata.scope }),
        ...(metadata.window === undefined ? {} : { window: metadata.window }),
        ...(metadata.resource === undefined ? {} : { resource: metadata.resource }),
      });
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SpectroTransportError('Spectro ingestion returned an invalid response', {
        status: response.status,
        code: 'invalid_response',
        classification: 'retryable',
      });
    }
    if (
      !isPlainRecord(body) ||
      typeof body.accepted !== 'number' ||
      !Number.isSafeInteger(body.accepted) ||
      body.accepted !== envelope.items.length
    ) {
      throw new SpectroTransportError('Spectro ingestion returned an invalid response', {
        status: response.status,
        code: 'invalid_response',
        classification: 'retryable',
      });
    }

    return { accepted: body.accepted };
  }
}
