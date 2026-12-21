import { describe, expect, it } from 'vitest';

import { ProductApiClient, resolveRuntimeConfig, validateOrigin } from '../src/client.js';
import { ToolError, toErrorDocument } from '../src/errors.js';
import { validateErrorDocument } from '../src/schemas.js';
import {
  API_ORIGIN,
  CONSOLE_ORIGIN,
  ENV,
  ENVIRONMENT,
  FINGERPRINT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  createMockFetch,
  errorEvent,
  errorResponse,
  eventItem,
  jsonResponse,
  uuidv7,
} from './helpers.js';

const issue = {
  fingerprint: FINGERPRINT,
  name: 'TypeError',
  message: 'boom',
  occurrenceCount: 1,
  affectedSessionCount: 1,
  affectedUserCount: 1,
  firstSeen: WINDOW.from,
  lastSeen: WINDOW.to,
  latestEventId: uuidv7(1),
  latestPagePath: '/checkout',
  latestRelease: '1.4.2',
  status: 'open',
};

function captureError(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('runtime configuration and origin validation', () => {
  it('accepts HTTPS and loopback HTTP origins and normalizes trailing slashes', () => {
    expect(validateOrigin('https://console.example', 'origin')).toBe('https://console.example');
    expect(validateOrigin('https://console.example:8443/', 'origin')).toBe(
      'https://console.example:8443',
    );
    expect(validateOrigin('http://localhost:4400', 'origin')).toBe('http://localhost:4400');
    expect(validateOrigin('http://127.0.0.1:4400/', 'origin')).toBe('http://127.0.0.1:4400');
    expect(validateOrigin('http://[::1]:4400', 'origin')).toBe('http://[::1]:4400');
  });

  it.each([
    '',
    'console.example',
    'http://console.example',
    'ftp://console.example',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@console.example',
    'https://user@console.example',
    'https://console.example/api',
    'https://console.example?x=1',
    'https://console.example#fragment',
    'https://console.example/ trailing',
    'https://console.example/\u0000',
    'https://console.example//',
    `https://${'a'.repeat(520)}.example`,
  ])('rejects invalid origin %j', (origin) => {
    expect(() => validateOrigin(origin, 'origin')).toThrowError(ToolError);
    const error = captureError(() => validateOrigin(origin, 'origin'));
    const document = toErrorDocument(error);
    expect(document.error.code).toBe('configuration_invalid');
    expect(validateErrorDocument(document)).toEqual([]);
  });

  it('resolves env-only credentials and checks origin before token', () => {
    expect(resolveRuntimeConfig(ENV)).toEqual({
      apiOrigin: API_ORIGIN,
      consoleOrigin: CONSOLE_ORIGIN,
      token: TOKEN,
    });
    expect(
      resolveRuntimeConfig({ SPECTRO_API_ORIGIN: API_ORIGIN, SPECTRO_API_TOKEN: TOKEN }),
    ).toEqual({
      apiOrigin: API_ORIGIN,
      consoleOrigin: API_ORIGIN,
      token: TOKEN,
    });
    expect(() => resolveRuntimeConfig({})).toThrowError(/API origin/u);
    expect(() => resolveRuntimeConfig({ SPECTRO_API_TOKEN: TOKEN })).toThrowError(/API origin/u);
    expect(() =>
      resolveRuntimeConfig({
        SPECTRO_API_ORIGIN: 'http://remote.example',
        SPECTRO_API_TOKEN: TOKEN,
      }),
    ).toThrowError(/API origin/u);
    expect(() => resolveRuntimeConfig({ SPECTRO_API_ORIGIN: API_ORIGIN })).toThrowError(
      /SPECTRO_API_TOKEN/u,
    );
    expect(() =>
      resolveRuntimeConfig({ SPECTRO_API_ORIGIN: API_ORIGIN, SPECTRO_API_TOKEN: 'sp_browser_key' }),
    ).toThrowError(/machine token/u);
    expect(() =>
      resolveRuntimeConfig({
        SPECTRO_API_ORIGIN: API_ORIGIN,
        SPECTRO_API_TOKEN: TOKEN,
        SPECTRO_CONSOLE_ORIGIN: 'http://remote.example',
      }),
    ).toThrowError(/Console origin/u);
    expect(
      resolveRuntimeConfig(
        { SPECTRO_API_ORIGIN: API_ORIGIN, SPECTRO_API_TOKEN: TOKEN },
        'http://127.0.0.1:4400',
      ),
    ).toMatchObject({ apiOrigin: 'http://127.0.0.1:4400' });
  });
});

describe('Product API GET client', () => {
  it('sends a fixed read-only GET with bearer auth, accept, user agent, and no credentials/cookies', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [issue] }));
    const client = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: mock.fetchImpl,
    });
    const page = await client.listIssues({
      projectId: PROJECT_ID,
      environment: ENVIRONMENT,
      from: WINDOW.from,
      to: WINDOW.to,
      status: 'open',
      tagKey: 'plan',
      tagValue: 'pro',
      limit: 10,
      cursor: 'opaque+cursor',
    });
    expect(page.data).toHaveLength(1);
    expect(mock.requests).toHaveLength(1);
    const request = mock.requests[0];
    if (request === undefined) throw new Error('missing request');
    expect(request.method).toBe('GET');
    expect(request.url.origin).toBe(API_ORIGIN);
    expect(request.url.pathname).toBe(`/v1/projects/${PROJECT_ID}/issues`);
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      environment: 'production',
      from: String(WINDOW.from),
      to: String(WINDOW.to),
      status: 'open',
      tagKey: 'plan',
      tagValue: 'pro',
      limit: '10',
      cursor: 'opaque+cursor',
    });
    // oxlint-disable-next-line unicorn/no-array-sort -- deterministic header assertion in ES2022 lib.
    expect([...request.headers.keys()].sort()).toEqual(['accept', 'authorization', 'user-agent']);
    expect(request.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(request.headers.get('accept')).toBe('application/json');
    expect(request.headers.get('user-agent')).toMatch(/^@spectro\/mcp\/0\.1\.0-private\.0$/u);
    expect(request.headers.get('cookie')).toBeNull();
    expect(request.url.href).not.toContain(TOKEN);
  });

  it('rejects redirects without following them or replaying authorization', async () => {
    const mock = createMockFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example/steal' },
        }),
    );
    const client = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: mock.fetchImpl,
    });
    await expect(
      client.listIssues({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'redirect_rejected', httpStatus: 302 });
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.url.origin).toBe(API_ORIGIN);
  });

  it('maps upstream statuses and cursor validation to stable safe errors without echoing bodies', async () => {
    const cases: Array<{
      readonly response: Response;
      readonly code: string;
      readonly retryable?: boolean;
      readonly retryAfterSeconds?: number;
      readonly httpStatus?: number;
    }> = [
      { response: errorResponse(400, 'invalid_query'), code: 'invalid_query' },
      {
        response: errorResponse(400, 'invalid_query', {
          issues: [{ path: 'cursor', message: 'must be a valid issue cursor' }],
        }),
        code: 'invalid_cursor',
      },
      { response: errorResponse(401, 'invalid_token'), code: 'invalid_token' },
      { response: errorResponse(403, 'forbidden'), code: 'forbidden' },
      {
        response: errorResponse(429, 'rate_limited', { headers: { 'retry-after': '17' } }),
        code: 'rate_limited',
        retryable: true,
        retryAfterSeconds: 17,
        httpStatus: 429,
      },
      {
        response: errorResponse(503, 'query_unavailable'),
        code: 'api_unavailable',
        retryable: true,
        httpStatus: 503,
      },
      {
        response: errorResponse(500, 'internal'),
        code: 'api_unavailable',
        retryable: true,
        httpStatus: 500,
      },
      { response: errorResponse(404, 'not_found'), code: 'api_unavailable', httpStatus: 404 },
    ];
    for (const testCase of cases) {
      const mock = createMockFetch(() => testCase.response.clone());
      const client = new ProductApiClient({
        config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
        fetchImpl: mock.fetchImpl,
      });
      let caught: unknown;
      try {
        // oxlint-disable-next-line no-await-in-loop -- independent status mapping fixtures.
        await client.listIssues({
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
          limit: 10,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ToolError);
      const document = toErrorDocument(caught, TOKEN);
      expect(validateErrorDocument(document)).toEqual([]);
      expect(document.error).toMatchObject({
        code: testCase.code,
        ...(testCase.retryable === undefined ? {} : { retryable: testCase.retryable }),
        ...(testCase.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: testCase.retryAfterSeconds }),
        ...(testCase.httpStatus === undefined ? {} : { httpStatus: testCase.httpStatus }),
      });
      const serialized = JSON.stringify(document);
      expect(serialized).not.toContain(TOKEN);
      expect(serialized).not.toContain('upstream-private-message-should-not-leak');
      expect(mock.requests).toHaveLength(1);
    }
  });

  it('rejects non-JSON, invalid JSON, malformed DTOs, invalid protocol events, and cross-project events', async () => {
    const responses: Response[] = [
      new Response(JSON.stringify({ data: [] }), {
        headers: { 'content-type': 'text/plain' },
      }),
      new Response('not json', { headers: { 'content-type': 'application/json' } }),
      jsonResponse({ data: [{ fingerprint: 'bad' }] }),
      jsonResponse({ data: [{ ...issue, occurrenceCount: -1 }] }),
      jsonResponse({ data: [{ ...issue, latestEventId: 'evt_not_uuid' }] }),
    ];
    for (const response of responses) {
      const mock = createMockFetch(() => response.clone());
      const client = new ProductApiClient({
        config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
        fetchImpl: mock.fetchImpl,
      });
      // oxlint-disable-next-line no-await-in-loop -- independent DTO failure fixtures.
      await expect(
        client.listIssues({
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
          limit: 10,
        }),
      ).rejects.toMatchObject({ code: 'api_response_invalid' });
    }

    const invalidEvent = {
      ...errorEvent(),
      payload: { mechanism: 'runtime', message: '', handled: false },
    };
    const invalidEventMock = createMockFetch(() =>
      jsonResponse({
        data: [{ event: invalidEvent, processing: eventItem(errorEvent()).processing }],
      }),
    );
    const invalidEventClient = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: invalidEventMock.fetchImpl,
    });
    await expect(
      invalidEventClient.listEvents({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        type: 'error',
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'api_response_invalid' });

    const validEvent = errorEvent();
    const foreignEvent = errorEvent({
      context: { project: { id: 'prj_other' } },
    });
    const crossProjectMock = createMockFetch(() =>
      jsonResponse({ data: [eventItem(foreignEvent)] }),
    );
    const crossProjectClient = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: crossProjectMock.fetchImpl,
    });
    await expect(
      crossProjectClient.listEvents({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        type: 'error',
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'api_response_invalid' });

    const validMock = createMockFetch(() =>
      jsonResponse({ data: [eventItem(validEvent)], nextCursor: 'next-event-page' }),
    );
    const validClient = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: validMock.fetchImpl,
    });
    const page = await validClient.listEvents({
      projectId: PROJECT_ID,
      environment: ENVIRONMENT,
      from: WINDOW.from,
      to: WINDOW.to,
      type: 'error',
      fingerprint: FINGERPRINT,
      limit: 10,
    });
    expect(page.data[0]?.event.id).toBe(validEvent.id);
    expect(page.nextCursor).toBe('next-event-page');
  });

  it('rejects history records for another fingerprint', async () => {
    const mock = createMockFetch(() =>
      jsonResponse({
        data: [
          {
            id: '1',
            fingerprint: 'f'.repeat(32),
            status: 'open',
            changedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      }),
    );
    const client = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: mock.fetchImpl,
    });
    await expect(
      client.listIssueHistory({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        fingerprint: FINGERPRINT,
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'api_response_invalid' });
  });

  it('rejects oversized responses by header or stream before parsing', async () => {
    const headerMock = createMockFetch(
      () =>
        new Response('{}', {
          headers: {
            'content-type': 'application/json',
            'content-length': String(5 * 1024 * 1024),
          },
        }),
    );
    const headerClient = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: headerMock.fetchImpl,
    });
    await expect(
      headerClient.listIssues({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'api_response_too_large' });

    const chunk = new Uint8Array(1024 * 1024);
    let chunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        if (chunks > 5) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
    });
    const streamMock = createMockFetch(
      () => new Response(stream, { headers: { 'content-type': 'application/json' } }),
    );
    const streamClient = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: streamMock.fetchImpl,
    });
    await expect(
      streamClient.listIssues({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'api_response_too_large' });
  });

  it('maps timeouts, aborts, and network failures without retrying', async () => {
    const timeoutMock = createMockFetch(
      (request) =>
        new Promise<Response>((_, reject) => {
          request.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    );
    const timeoutClient = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: timeoutMock.fetchImpl,
      requestTimeoutMs: 10,
    });
    await expect(
      timeoutClient.listIssues({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'api_timeout', retryable: true });
    expect(timeoutMock.requests).toHaveLength(1);

    const networkMock = createMockFetch(() => Promise.reject(new TypeError('fetch failed')));
    const networkClient = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: networkMock.fetchImpl,
    });
    await expect(
      networkClient.listIssues({
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: 'api_unreachable', retryable: true });
    expect(networkMock.requests).toHaveLength(1);
  });

  it('enforces the per-tool deadline before issuing another request', async () => {
    let now = 1_000;
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    const client = new ProductApiClient({
      config: { apiOrigin: API_ORIGIN, consoleOrigin: CONSOLE_ORIGIN, token: TOKEN },
      fetchImpl: mock.fetchImpl,
      now: () => now,
    });
    now = 2_000;
    await expect(
      client.listReleases(
        {
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
          limit: 50,
        },
        1_999,
      ),
    ).rejects.toMatchObject({ code: 'api_timeout' });
    expect(mock.requests).toHaveLength(0);
  });
});
