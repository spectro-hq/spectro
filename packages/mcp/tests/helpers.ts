import type { Envelope, EventContext, SpectroEvent } from '@spectro/protocol';
import { validateEvent } from '@spectro/protocol';

export const PROJECT_ID = 'prj_checkout';
export const ENVIRONMENT = 'production';
export const TOKEN = `spk_${'A'.repeat(43)}`;
export const API_ORIGIN = 'https://api.spectro.test';
export const CONSOLE_ORIGIN = 'https://console.spectro.test';
export const FINGERPRINT = '0123456789abcdef0123456789abcdef';
export const WINDOW = { from: 1_700_000_000_000, to: 1_700_003_600_000 } as const;
export const ENV: NodeJS.ProcessEnv = {
  SPECTRO_API_TOKEN: TOKEN,
  SPECTRO_API_ORIGIN: API_ORIGIN,
  SPECTRO_CONSOLE_ORIGIN: CONSOLE_ORIGIN,
};

export function uuidv7(index: number): string {
  const suffix = index.toString(16).padStart(12, '0');
  return `0190f5b0-0000-7000-8000-${suffix}`;
}

export function baseContext(overrides: Partial<EventContext> = {}): EventContext {
  return {
    sdk: { name: '@spectro/browser', version: '0.1.0' },
    project: { id: PROJECT_ID },
    environment: ENVIRONMENT,
    ...overrides,
  };
}

export function assertValidEvent(event: SpectroEvent): SpectroEvent {
  const result = validateEvent(event);
  if (!result.success) {
    throw new Error(`Invalid fixture event: ${JSON.stringify(result.issues)}`);
  }
  return result.data;
}

export function errorEvent(
  input: {
    readonly id?: string;
    readonly timestamp?: number;
    readonly sessionId?: string;
    readonly release?: string;
    readonly message?: string;
    readonly name?: string;
    readonly pagePath?: string;
    readonly stack?: Array<{
      filename?: string;
      function?: string;
      line?: number;
      column?: number;
      inApp?: boolean;
    }>;
    readonly context?: Partial<EventContext>;
  } = {},
): SpectroEvent {
  const event: SpectroEvent<'error'> = {
    id: input.id ?? uuidv7(1),
    type: 'error',
    name: 'runtime_error',
    version: 1,
    timestamp: input.timestamp ?? WINDOW.from + 3_500_000,
    context: baseContext({
      ...(input.sessionId === undefined ? {} : { session: { id: input.sessionId } }),
      ...(input.release === undefined ? {} : { release: { version: input.release } }),
      ...(input.pagePath === undefined
        ? {}
        : {
            page: {
              id: 'page_1',
              url: `https://shop.example${input.pagePath}`,
              path: input.pagePath,
            },
          }),
      ...input.context,
    }),
    payload: {
      mechanism: 'runtime',
      name: input.name ?? 'TypeError',
      message: input.message ?? 'Cannot read properties of undefined',
      handled: false,
      ...(input.stack === undefined
        ? {}
        : {
            stack: input.stack,
          }),
    },
  };
  return assertValidEvent(event);
}

export function pageEvent(
  input: {
    readonly id?: string;
    readonly timestamp?: number;
    readonly sessionId?: string;
    readonly action?: 'view' | 'route_change' | 'leave';
    readonly from?: string;
    readonly to?: string;
  } = {},
): SpectroEvent {
  const event: SpectroEvent<'page'> = {
    id: input.id ?? uuidv7(2),
    type: 'page',
    name: input.action === 'route_change' ? 'page_route_change' : 'page_view',
    version: 1,
    timestamp: input.timestamp ?? WINDOW.from + 1_100_000,
    context: baseContext({
      session: { id: input.sessionId ?? 'ses_timeline' },
      page: {
        id: 'page_2',
        url: 'https://shop.example/checkout',
        path: '/checkout',
      },
    }),
    payload: {
      action: input.action ?? 'route_change',
      ...(input.from === undefined ? {} : { from: input.from }),
      ...(input.to === undefined ? {} : { to: input.to }),
    },
  };
  return assertValidEvent(event);
}

export function interactionEvent(
  input: {
    readonly id?: string;
    readonly timestamp?: number;
    readonly sessionId?: string;
  } = {},
): SpectroEvent {
  const event: SpectroEvent<'interaction'> = {
    id: input.id ?? uuidv7(3),
    type: 'interaction',
    name: 'element_click',
    version: 1,
    timestamp: input.timestamp ?? WINDOW.from + 1_200_000,
    context: baseContext({
      session: { id: input.sessionId ?? 'ses_timeline' },
      page: {
        id: 'page_2',
        url: 'https://shop.example/checkout',
        path: '/checkout',
      },
    }),
    payload: {
      target: {
        tag: 'button',
        role: 'button',
        monitorId: 'checkout-submit',
        selector: '#private-selector',
        id: 'private-element-id',
      },
    },
  };
  return assertValidEvent(event);
}

export function networkEvent(
  input: {
    readonly id?: string;
    readonly timestamp?: number;
    readonly sessionId?: string;
    readonly release?: string;
    readonly pagePath?: string;
    readonly status?: number;
    readonly success?: boolean;
    readonly url?: string;
  } = {},
): SpectroEvent {
  const pagePath = input.pagePath ?? '/checkout';
  const event: SpectroEvent<'network'> = {
    id: input.id ?? uuidv7(4),
    type: 'network',
    name: 'fetch_request',
    version: 1,
    timestamp: input.timestamp ?? WINDOW.from + 1_300_000,
    context: baseContext({
      session: { id: input.sessionId ?? 'ses_timeline' },
      page: { id: 'page_2', url: `https://shop.example${pagePath}`, path: pagePath },
      ...(input.release === undefined ? {} : { release: { version: input.release } }),
    }),
    payload: {
      request: {
        method: 'POST',
        url: input.url ?? 'https://api.example/checkout',
      },
      ...(input.status === undefined ? {} : { response: { status: input.status } }),
      timing: { start: 1200, duration: 840 },
      initiator: 'fetch',
      success: input.success ?? false,
    },
  };
  return assertValidEvent(event);
}

export function performanceEvent(
  input: {
    readonly id?: string;
    readonly timestamp?: number;
    readonly sessionId?: string;
    readonly metric?: 'lcp' | 'cls';
    readonly value?: number;
    readonly unit?: 'ms' | 'score';
  } = {},
): SpectroEvent {
  const metric = input.metric ?? 'lcp';
  const event: SpectroEvent<'performance'> = {
    id: input.id ?? uuidv7(5),
    type: 'performance',
    name: metric === 'cls' ? 'web_vital_cls' : 'web_vital_lcp',
    version: 1,
    timestamp: input.timestamp ?? WINDOW.from + 1_400_000,
    context: baseContext({
      session: { id: input.sessionId ?? 'ses_timeline' },
      page: { id: 'page_2', url: 'https://shop.example/checkout', path: '/checkout' },
    }),
    payload: {
      metric,
      value: input.value ?? 2800,
      unit: input.unit ?? (metric === 'cls' ? 'score' : 'ms'),
      rating: 'needs_improvement',
      attribution: { element: 'h1', nested: { dropped: true } },
    },
  };
  return assertValidEvent(event);
}

export function customEvent(
  input: {
    readonly id?: string;
    readonly timestamp?: number;
    readonly sessionId?: string;
    readonly name?: string;
    readonly properties?: Record<string, string | number | boolean | null>;
  } = {},
): SpectroEvent {
  const event: SpectroEvent<'custom'> = {
    id: input.id ?? uuidv7(6),
    type: 'custom',
    name: input.name ?? 'checkout_started',
    version: 1,
    timestamp: input.timestamp ?? WINDOW.from + 1_500_000,
    context: baseContext({
      session: { id: input.sessionId ?? 'ses_timeline' },
      page: { id: 'page_2', url: 'https://shop.example/checkout', path: '/checkout' },
    }),
    payload: {
      properties: input.properties ?? { step: 'payment', cart_items: 2, trial: false },
    },
  };
  return assertValidEvent(event);
}

export function sessionEvent(
  input: {
    readonly id?: string;
    readonly timestamp?: number;
    readonly sessionId?: string;
    readonly action?: 'start' | 'end';
    readonly duration?: number;
  } = {},
): SpectroEvent {
  const event: SpectroEvent<'session'> = {
    id: input.id ?? uuidv7(7),
    type: 'session',
    name: input.action === 'end' ? 'session_end' : 'session_start',
    version: 1,
    timestamp: input.timestamp ?? WINDOW.from + 1_000_000,
    context: baseContext({
      session: {
        id: input.sessionId ?? 'ses_timeline',
        startedAt: WINDOW.from + 1_000_000,
      },
    }),
    payload: {
      action: input.action ?? 'start',
      ...(input.duration === undefined ? {} : { duration: input.duration }),
    },
  };
  return assertValidEvent(event);
}

export function eventItem(
  event: SpectroEvent,
  processing: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    event,
    processing: {
      version: 2,
      envelopeSentAt: event.timestamp + 10,
      admittedAt: event.timestamp + 20,
      processedAt: event.timestamp + 100,
      ...processing,
    },
  };
}

export interface RecordedRequest {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly signal: AbortSignal | null | undefined;
}

export function createMockFetch(
  handler: (request: RecordedRequest, index: number) => Response | Promise<Response>,
): { readonly fetchImpl: typeof fetch; readonly requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : typeof input === 'string'
            ? input
            : String(input);
    const request: RecordedRequest = {
      url: new URL(url),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      signal: init?.signal,
    };
    requests.push(request);
    return handler(request, requests.length - 1);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

export function jsonResponse(
  body: unknown,
  init: { readonly status?: number; readonly headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  });
}

export function errorResponse(
  status: number,
  code: string,
  options: { readonly issues?: unknown[]; readonly headers?: Record<string, string> } = {},
): Response {
  return jsonResponse(
    {
      error: {
        code,
        message: 'upstream-private-message-should-not-leak',
        ...(options.issues === undefined ? {} : { issues: options.issues }),
      },
    },
    { status, ...(options.headers === undefined ? {} : { headers: options.headers }) },
  );
}

export function emptyEnvelope(): Envelope {
  return { version: 1, sentAt: WINDOW.from, items: [] };
}
