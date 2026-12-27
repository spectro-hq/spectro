import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';

import { SpectroTransportError } from '@spectro/core';
import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  validateEnvelope,
  type Envelope,
} from '@spectro/protocol';

import { destroy, FetchTransport, init, parseRetryAfterMs } from '../src/index.js';
import { IndexedDbEventOutbox } from '../src/outbox.js';

afterEach(() => {
  destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function installFakeTimersWithRealImmediate(startMs = Date.UTC(2026, 11, 27, 12, 0, 0)): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  vi.setSystemTime(startMs);
}

function installBrowserEnvironment(): {
  windowEvents: EventTarget;
  documentEvents: EventTarget;
  setOnline: (value: boolean) => void;
  setVisibility: (value: 'visible' | 'hidden') => void;
} {
  const windowEvents = new EventTarget();
  const documentEvents = new EventTarget();
  let online = true;
  let visibility: 'visible' | 'hidden' = 'visible';

  vi.stubGlobal('window', {
    location: { href: 'https://app.example/checkout' },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
  });
  vi.stubGlobal('document', {
    get visibilityState() {
      return visibility;
    },
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
  });
  vi.stubGlobal('navigator', {
    get onLine() {
      return online;
    },
  });

  return {
    windowEvents,
    documentEvents,
    setOnline(value) {
      online = value;
    },
    setVisibility(value) {
      visibility = value;
    },
  };
}

function parseSentEnvelope(body: BodyInit | null | undefined): Envelope | undefined {
  if (typeof body !== 'string') return undefined;
  const parsed: unknown = JSON.parse(body);
  const result = validateEnvelope(parsed);
  return result.success ? result.data : undefined;
}

const sampleEnvelope: Envelope = {
  version: ENVELOPE_VERSION,
  sentAt: 1_789_368_123_456,
  items: [
    {
      type: 'event',
      payload: {
        id: '01994f34-b106-79a3-9865-d835ac0347a9',
        type: 'custom',
        name: 'checkout_started',
        version: EVENT_VERSION,
        timestamp: 1_789_368_123_456,
        context: {
          sdk: { name: '@spectro/browser', version: '0.1.0-alpha.1' },
          project: { id: 'prj_checkout' },
          environment: 'production',
        },
        payload: { properties: {} },
      },
    },
  ],
};

function dispatchRuntimeError(windowEvents: EventTarget, message: string): void {
  const runtimeError = new Event('error');
  Object.defineProperties(runtimeError, {
    message: { value: message },
    error: { value: new Error(message) },
  });
  windowEvents.dispatchEvent(runtimeError);
}

describe('parseRetryAfterMs', () => {
  const now = Date.UTC(2026, 11, 27, 12, 0, 0);

  it('parses valid delta-seconds and clamps to 32 days', () => {
    expect(parseRetryAfterMs('17', now)).toBe(17_000);
    expect(parseRetryAfterMs(' 120 ', now)).toBe(120_000);
    expect(parseRetryAfterMs('2592000', now)).toBe(2_592_000_000);
    expect(parseRetryAfterMs('999999999', now)).toBe(32 * 24 * 60 * 60 * 1_000);
  });

  it('rejects zero, negative, fractional, scientific, oversized, and malformed delta values', () => {
    for (const invalid of [
      null,
      undefined,
      '',
      '   ',
      '0',
      '-5',
      '1.5',
      '1e3',
      'abc',
      '1234567890123',
      'x'.repeat(65),
    ]) {
      expect(parseRetryAfterMs(invalid, now)).toBeUndefined();
    }
  });

  it('parses valid future IMF-fixdate headers and rejects past or impossible calendar dates', () => {
    expect(parseRetryAfterMs('Sun, 27 Dec 2026 12:00:19 GMT', now)).toBe(19_000);
    expect(parseRetryAfterMs('Sun, 27 Dec 2026 12:00:00 GMT', now)).toBeUndefined();
    expect(parseRetryAfterMs('Sun, 27 Dec 2026 11:59:00 GMT', now)).toBeUndefined();
    expect(parseRetryAfterMs('Sun, 31 Feb 2026 12:05:00 GMT', now)).toBeUndefined();
    expect(parseRetryAfterMs('Sun, 27 Dec 2026 25:00:00 GMT', now)).toBeUndefined();
    expect(parseRetryAfterMs('Sun, 27 Dec 2027 12:00:00 GMT', now)).toBe(32 * 24 * 60 * 60 * 1_000);
  });
});

describe('FetchTransport failure classification', () => {
  it('classifies 429 rate_limited with bounded metadata and Retry-After without leaking messages', async () => {
    const transport = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_super_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 'rate_limited',
              message: 'SECRET_SERVER_DETAIL spk_super_secret',
              scope: 'project',
              window: 'monthly',
              resource: 'bytes',
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '17',
            },
          },
        ),
      ),
    });

    await expect(transport.send(sampleEnvelope)).rejects.toMatchObject({
      name: 'SpectroTransportError',
      status: 429,
      code: 'rate_limited',
      retryAfterMs: 17_000,
      classification: 'retryable_with_delay',
      scope: 'project',
      window: 'monthly',
      resource: 'bytes',
      message: 'Spectro ingestion rejected the envelope with HTTP 429 (rate_limited)',
    });
  });

  it('classifies 503 with Retry-After as retryable_with_delay and without Retry-After as retryable', async () => {
    const withHeader = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'capacity_unavailable' } }), {
          status: 503,
          headers: { 'retry-after': '60' },
        }),
      ),
    });
    await expect(withHeader.send(sampleEnvelope)).rejects.toMatchObject({
      status: 503,
      code: 'capacity_unavailable',
      retryAfterMs: 60_000,
      classification: 'retryable_with_delay',
    });

    const withoutHeader = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'admission_unavailable' } }), {
          status: 503,
        }),
      ),
    });
    await expect(withoutHeader.send(sampleEnvelope)).rejects.toMatchObject({
      status: 503,
      code: 'admission_unavailable',
      retryAfterMs: undefined,
      classification: 'retryable',
    });
  });

  it.each([400, 401, 403, 409, 413])(
    'classifies HTTP %i as permanent and ignores Retry-After',
    async (status) => {
      const transport = new FetchTransport({
        endpoint: 'https://ingest.example',
        apiKey: 'spk_secret',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: 'invalid_envelope', message: 'PRIVATE_DETAIL' } }),
            {
              status,
              headers: { 'retry-after': '120' },
            },
          ),
        ),
      });

      let caught: unknown;
      try {
        await transport.send(sampleEnvelope);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SpectroTransportError);
      const err = caught as SpectroTransportError;
      expect(err.status).toBe(status);
      expect(err.classification).toBe('permanent');
      expect(err.retryAfterMs).toBeUndefined();
      expect(err.message).not.toContain('PRIVATE_DETAIL');
      expect(err.message).not.toContain('spk_secret');
    },
  );

  it.each([408, 500, 502, 504])('classifies HTTP %i as retryable', async (status) => {
    const transport = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status })),
    });
    await expect(transport.send(sampleEnvelope)).rejects.toMatchObject({
      status,
      classification: 'retryable',
      retryAfterMs: undefined,
    });
  });

  it('sanitizes network errors and invalid 2xx responses without leaking secrets', async () => {
    const network = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi
        .fn<typeof fetch>()
        .mockRejectedValue(new TypeError('failed with spk_secret and cookie=abc')),
    });
    await expect(network.send(sampleEnvelope)).rejects.toMatchObject({
      code: 'network_error',
      classification: 'retryable',
      message: 'Failed to send Spectro envelope: network error',
    });

    const badJson = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(new Response('not-json', { status: 202 })),
    });
    await expect(badJson.send(sampleEnvelope)).rejects.toMatchObject({
      status: 202,
      code: 'invalid_response',
      classification: 'retryable',
    });

    const badShape = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(JSON.stringify({ accepted: -1 }), { status: 202 })),
    });
    await expect(badShape.send(sampleEnvelope)).rejects.toMatchObject({
      status: 202,
      code: 'invalid_response',
      classification: 'retryable',
    });
  });

  it('bounds error body reading by content-length and stream cancellation and drops invalid codes', async () => {
    const cancelSpy = vi.fn<() => Promise<void>>(async () => undefined);
    const largeByHeader = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":{"code":"rate_limited"}}'));
          controller.close();
        },
        cancel: cancelSpy,
      }),
      { status: 429, headers: { 'content-length': '8192', 'retry-after': '5' } },
    );
    const headerTransport = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(largeByHeader),
    });
    await expect(headerTransport.send(sampleEnvelope)).rejects.toMatchObject({
      status: 429,
      code: undefined,
      retryAfterMs: 5_000,
      classification: 'retryable_with_delay',
    });
    expect(cancelSpy).toHaveBeenCalledOnce();

    const streamCancelSpy = vi.fn<() => Promise<void>>(async () => undefined);
    let pulledChunks = 0;
    const largeStream = new Response(
      new ReadableStream({
        pull(controller) {
          pulledChunks += 1;
          controller.enqueue(new Uint8Array(2_500));
          if (pulledChunks >= 3) controller.close();
        },
        cancel: streamCancelSpy,
      }),
      { status: 429, headers: { 'retry-after': '3' } },
    );
    const streamTransport = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(largeStream),
    });
    await expect(streamTransport.send(sampleEnvelope)).rejects.toMatchObject({
      status: 429,
      code: undefined,
      retryAfterMs: 3_000,
    });
    expect(streamCancelSpy).toHaveBeenCalledOnce();

    const unknownCodes = ['INVALID CODE WITH SPACES', 'spk_super_secret', 'custom_unlisted_code'];
    for (const unknownCode of unknownCodes) {
      const badCodeTransport = new FetchTransport({
        endpoint: 'https://ingest.example',
        apiKey: 'spk_secret',
        fetch: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(JSON.stringify({ error: { code: unknownCode } }), {
            status: 429,
          }),
        ),
      });
      // oxlint-disable-next-line no-await-in-loop -- exercise each unlisted error code sequentially.
      await expect(badCodeTransport.send(sampleEnvelope)).rejects.toMatchObject({
        status: 429,
        code: undefined,
        classification: 'retryable',
        message: 'Spectro ingestion rejected the envelope with HTTP 429',
      });
    }
  });

  it('rejects malformed 202 accepted counts (zero, fractional, partial, excessive) as retryable invalid_response', async () => {
    const firstItem = sampleEnvelope.items[0];
    if (firstItem === undefined) throw new Error('Missing sample event');
    const twoItemEnvelope: Envelope = {
      ...sampleEnvelope,
      items: [
        firstItem,
        {
          type: 'event',
          payload: {
            ...firstItem.payload,
            id: '01994f34-b106-79a3-9865-d835ac0347aa',
          },
        },
      ],
    };

    for (const accepted of [0, 0.5, 1, 3]) {
      const transport = new FetchTransport({
        endpoint: 'https://ingest.example',
        apiKey: 'spk_secret',
        fetch: vi
          .fn<typeof fetch>()
          .mockResolvedValue(new Response(JSON.stringify({ accepted }), { status: 202 })),
      });
      // oxlint-disable-next-line no-await-in-loop -- test each malformed count independently.
      await expect(transport.send(twoItemEnvelope)).rejects.toMatchObject({
        status: 202,
        code: 'invalid_response',
        classification: 'retryable',
      });
    }
  });

  it('times out stalled error streams without awaiting cancel and skips non-streaming response.text()', async () => {
    installFakeTimersWithRealImmediate();
    const cancelSpy = vi.fn<() => Promise<void>>(() => new Promise(() => undefined));
    const stalledStream = new ReadableStream({
      pull() {
        return new Promise(() => undefined);
      },
      cancel: cancelSpy,
    });
    const stalledTransport = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(stalledStream, {
          status: 429,
          headers: { 'retry-after': '12' },
        }),
      ),
    });

    const caughtPromise = stalledTransport.send(sampleEnvelope).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(250);
    await expect(caughtPromise).resolves.toMatchObject({
      status: 429,
      code: undefined,
      retryAfterMs: 12_000,
      classification: 'retryable_with_delay',
    });
    expect(cancelSpy).toHaveBeenCalledOnce();

    const textSpy = vi.fn<() => Promise<string>>(async () => '{"error":{"code":"rate_limited"}}');
    const nonStreamingResponse = {
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': '9' }),
      body: null,
      text: textSpy,
    } as unknown as Response;
    const nonStreamingTransport = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(nonStreamingResponse),
    });
    await expect(nonStreamingTransport.send(sampleEnvelope)).rejects.toMatchObject({
      status: 503,
      code: undefined,
      retryAfterMs: 9_000,
      classification: 'retryable_with_delay',
    });
    expect(textSpy).not.toHaveBeenCalled();
  });

  it('type-checks SpectroTransportError legacy and cause overloads under strict TS7', () => {
    const cause = new Error('root');
    const errors = [
      new SpectroTransportError(),
      new SpectroTransportError('msg'),
      new SpectroTransportError('msg', { cause }),
      new SpectroTransportError('msg', {
        cause,
        status: 429,
        code: 'rate_limited',
        retryAfterMs: 2_000,
        classification: 'retryable_with_delay',
      }),
    ];
    expect(errors.map((error) => error.name)).toEqual([
      'SpectroTransportError',
      'SpectroTransportError',
      'SpectroTransportError',
      'SpectroTransportError',
    ]);
  });
});

describe('BrowserClient retry scheduling and failure classes', () => {
  it('honors 429 rate_limited Retry-After across all send lanes and adds strictly positive jitter', async () => {
    installFakeTimersWithRealImmediate();
    const { windowEvents, documentEvents, setVisibility } = installBrowserEnvironment();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    const calls: { at: number; envelope: Envelope }[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
      const parsed = parseSentEnvelope(initOptions?.body);
      if (parsed !== undefined) calls.push({ at: Date.now(), envelope: parsed });
      if (calls.length === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'rate_limited',
              scope: 'project',
              window: 'burst',
              resource: 'events',
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'retry-after': '17',
            },
          },
        );
      }
      return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = init({
      projectId: 'prj_test',
      environment: 'production',
      endpoint: 'https://ingest.example',
      apiKey: 'spk_test',
      fetch: fetchMock,
      lifecycle: false,
      errors: false,
      interactions: false,
      network: false,
      performance: false,
    });
    expect(client).toBeDefined();

    client?.track('rate_limited_event', { amount: 42, password: 'secret-value' });
    const firstResult = await client?.flush();
    expect(firstResult).toEqual({ sent: 0, remaining: 1 });
    expect(calls).toHaveLength(1);
    const originalIds = calls[0]?.envelope.items.map((item) => item.payload.id);
    expect(JSON.stringify(calls[0]?.envelope)).not.toContain('secret-value');

    // Jitter for 17,000 ms is min(3400, floor(0.5 * 3400) + 1) = 1701 ms.
    const expectedRetryAt = (calls[0]?.at ?? 0) + 17_000 + 1_701;

    // Exercise every send lane during the active cooldown:
    // - 5s periodic interval
    await vi.advanceTimersByTimeAsync(5_000);
    // - online reconnect
    windowEvents.dispatchEvent(new Event('online'));
    // - 50-event batch ready
    for (let i = 0; i < 50; i += 1) client?.track('burst_event', { i });
    await vi.advanceTimersByTimeAsync(150);
    // - visibility hidden and pagehide keepalive
    setVisibility('hidden');
    documentEvents.dispatchEvent(new Event('visibilitychange'));
    windowEvents.dispatchEvent(new Event('pagehide'));
    // - explicit flush variants
    await expect(client?.flush()).resolves.toMatchObject({ sent: 0 });
    await expect(client?.flush({ priority: 'immediate' })).resolves.toMatchObject({ sent: 0 });
    await expect(client?.flush({ keepalive: true })).resolves.toMatchObject({ sent: 0 });
    expect(calls).toHaveLength(1);

    // Advance to 1ms before Retry-After + jitter.
    const remainingBeforeFire = expectedRetryAt - Date.now() - 1;
    await vi.advanceTimersByTimeAsync(remainingBeforeFire);
    expect(calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]?.at).toBeGreaterThanOrEqual(expectedRetryAt);
    expect(calls[1]?.envelope.items[0]?.payload.id).toBe(originalIds?.[0]);
    expect(JSON.stringify(calls[1]?.envelope)).not.toContain('secret-value');
  });

  it('always applies strictly positive jitter (>= 1ms) for zero, near-zero, invalid, and max random samples', async () => {
    for (const randomValue of [0, 1e-9, -1, Number.NaN, Number.POSITIVE_INFINITY, 1]) {
      installFakeTimersWithRealImmediate();
      installBrowserEnvironment();
      vi.spyOn(Math, 'random').mockReturnValue(randomValue);
      const callTimes: number[] = [];
      let failedOnce = false;
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
        callTimes.push(Date.now());
        if (!failedOnce) {
          failedOnce = true;
          return new Response(JSON.stringify({ error: { code: 'rate_limited' } }), {
            status: 429,
            headers: { 'retry-after': '10' },
          });
        }
        const parsed = parseSentEnvelope(initOptions?.body);
        return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
          status: 202,
        });
      });
      const client = init({
        projectId: 'prj_jitter',
        environment: 'production',
        endpoint: 'https://ingest.example',
        apiKey: 'spk_test',
        persistence: false,
        fetch: fetchMock,
        lifecycle: false,
        errors: false,
        interactions: false,
        network: false,
        performance: false,
      });
      client?.track('jitter_event');
      // oxlint-disable-next-line no-await-in-loop -- isolate fake timers per random sample.
      await client?.flush();
      // oxlint-disable-next-line no-await-in-loop -- isolate fake timers per random sample.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(callTimes).toHaveLength(1);
      const expectedJitter = randomValue === 1 ? 2_000 : 1;
      // oxlint-disable-next-line no-await-in-loop -- isolate fake timers per random sample.
      await vi.advanceTimersByTimeAsync(expectedJitter);
      // oxlint-disable-next-line no-await-in-loop -- isolate fake timers per random sample.
      await vi.waitFor(() => expect(callTimes).toHaveLength(2));
      expect((callTimes[1] ?? 0) - (callTimes[0] ?? 0)).toBeGreaterThanOrEqual(10_001);
      expect((callTimes[1] ?? 0) - (callTimes[0] ?? 0)).toBeLessThanOrEqual(12_000);
      client?.destroy();
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('blocks explicit flush() during headerless exponential backoff and server delay shorter than backoff, while online resets local backoff only', async () => {
    installFakeTimersWithRealImmediate();
    const { windowEvents } = installBrowserEnvironment();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(-1);

    const callTimes: number[] = [];
    let attempt = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
      callTimes.push(Date.now());
      attempt += 1;
      if (attempt <= 3) {
        return new Response(JSON.stringify({ error: { code: 'admission_unavailable' } }), {
          status: 503,
        });
      }
      if (attempt === 4) {
        randomSpy.mockReturnValue(Number.NaN);
        return new Response(JSON.stringify({ error: { code: 'capacity_unavailable' } }), {
          status: 503,
          headers: { 'retry-after': '2' },
        });
      }
      const parsed = parseSentEnvelope(initOptions?.body);
      return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
        status: 202,
      });
    });

    const client = init({
      projectId: 'prj_test',
      environment: 'production',
      endpoint: 'https://ingest.example',
      apiKey: 'spk_test',
      persistence: false,
      fetch: fetchMock,
      lifecycle: false,
      errors: false,
      interactions: false,
      network: false,
      performance: false,
    });

    client?.track('backoff_test');
    // Attempt 1 fails -> backoff 1s + 1ms jitter
    await client?.flush();
    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 1 });
    await expect(client?.flush({ priority: 'immediate' })).resolves.toEqual({
      sent: 0,
      remaining: 1,
    });
    await expect(client?.flush({ keepalive: true })).resolves.toEqual({
      sent: 0,
      remaining: 1,
    });
    expect(callTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_001);
    // Attempt 2 fails -> backoff 2s + 1ms jitter
    await vi.advanceTimersByTimeAsync(2_001);
    // Attempt 3 fails -> backoff 4s + 1ms jitter
    await vi.advanceTimersByTimeAsync(4_001);
    expect(callTimes).toHaveLength(4);
    const fourthAt = callTimes[3] ?? 0;

    // Attempt 4 returned Retry-After: 2s, but exponential backoff is 8s (+1ms jitter).
    // Explicit flush and keepalive must both stay blocked until 8,001 ms.
    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 1 });
    await expect(client?.flush({ keepalive: true })).resolves.toEqual({
      sent: 0,
      remaining: 1,
    });
    await vi.advanceTimersByTimeAsync(8_000);
    windowEvents.dispatchEvent(new Event('pagehide'));
    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 1 });
    expect(callTimes).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(callTimes).toHaveLength(5));
    expect((callTimes[4] ?? 0) - fourthAt).toBe(8_001);
  });

  it('lets online reset headerless local backoff without shortening an active server Retry-After', async () => {
    installFakeTimersWithRealImmediate();
    const { windowEvents } = installBrowserEnvironment();
    vi.spyOn(Math, 'random').mockReturnValue(0);

    let attempt = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
      attempt += 1;
      if (attempt === 1) return new Response('{}', { status: 503 });
      if (attempt === 2) {
        return new Response(JSON.stringify({ error: { code: 'rate_limited' } }), {
          status: 429,
          headers: { 'retry-after': '5' },
        });
      }
      const parsed = parseSentEnvelope(initOptions?.body);
      return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
        status: 202,
      });
    });

    const client = init({
      projectId: 'prj_online_split',
      environment: 'production',
      endpoint: 'https://ingest.example',
      apiKey: 'spk_test',
      persistence: false,
      fetch: fetchMock,
      lifecycle: false,
      errors: false,
      interactions: false,
      network: false,
      performance: false,
    });

    client?.track('reconnect_split');
    await client?.flush();
    expect(attempt).toBe(1);
    // Headerless 503 backoff is bypassed by online reconnect.
    windowEvents.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(attempt).toBe(2));
    // Active 429 Retry-After: 5s must NOT be cleared by online reconnect.
    await vi.advanceTimersByTimeAsync(1_000);
    windowEvents.dispatchEvent(new Event('online'));
    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 1 });
    expect(attempt).toBe(2);
    await vi.advanceTimersByTimeAsync(4_001);
    await vi.waitFor(() => expect(attempt).toBe(3));
  });

  it.each([429, 503])(
    'persists HTTP %i Retry-After cooldown across SDK reload/reinit and clamps corrupted values',
    async (status) => {
      installFakeTimersWithRealImmediate();
      const { windowEvents } = installBrowserEnvironment();
      vi.stubGlobal('indexedDB', new IDBFactory());
      vi.stubGlobal('IDBKeyRange', IDBKeyRange);
      vi.spyOn(Math, 'random').mockReturnValue(0);

      const calls: number[] = [];
      let failOnce = true;
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
        calls.push(Date.now());
        if (failOnce) {
          failOnce = false;
          return new Response(
            JSON.stringify({
              error: { code: status === 429 ? 'rate_limited' : 'capacity_unavailable' },
            }),
            { status, headers: { 'retry-after': '10' } },
          );
        }
        const parsed = parseSentEnvelope(initOptions?.body);
        return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
          status: 202,
        });
      });

      const sharedOptions = {
        projectId: `prj_reload_${status}`,
        environment: 'production',
        endpoint: 'https://ingest.example',
        apiKey: 'spk_test',
        fetch: fetchMock,
        lifecycle: false as const,
        interactions: false as const,
        network: false as const,
        performance: false as const,
      };
      const activeFirst = init(sharedOptions);
      dispatchRuntimeError(windowEvents, 'persisted_cooldown_error');
      const firstFlush = activeFirst?.flush({ priority: 'immediate' });
      await vi.advanceTimersByTimeAsync(50);
      await expect(firstFlush).resolves.toEqual({
        sent: 0,
        remaining: 1,
      });
      expect(calls).toHaveLength(1);
      activeFirst?.destroy();

      // Reload/reinit immediately: restored urgent event must NOT fire before persisted cooldown.
      const reloaded = init(sharedOptions);
      await vi.advanceTimersByTimeAsync(150);
      await expect(reloaded?.flush({ priority: 'immediate' })).resolves.toEqual({
        sent: 0,
        remaining: 1,
      });
      expect(calls).toHaveLength(1);

      const expectedRetryAt = (calls[0] ?? 0) + 10_001;
      await vi.advanceTimersByTimeAsync(Math.max(0, expectedRetryAt - Date.now() - 1));
      expect(calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      expect((calls[1] ?? 0) - (calls[0] ?? 0)).toBeGreaterThanOrEqual(10_001);

      // Verify corrupted/excessive stored cooldown is clamped to max bound (32d + 5s).
      const outbox = new IndexedDbEventOutbox();
      const now = Date.now();
      await outbox.saveRetryNotBefore(
        { projectId: sharedOptions.projectId, environment: sharedOptions.environment },
        now + 365 * 24 * 60 * 60 * 1_000,
      );
      const loaded = await outbox.loadRetryNotBefore({
        projectId: sharedOptions.projectId,
        environment: sharedOptions.environment,
      });
      expect(loaded).toBeLessThanOrEqual(now + 32 * 24 * 60 * 60 * 1_000 + 5_000);
      reloaded?.destroy();
    },
  );

  it('preserves original 24-hour age when an evicted outbox event is re-saved on retry', async () => {
    const startMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    installFakeTimersWithRealImmediate(startMs);
    const { windowEvents } = installBrowserEnvironment();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 503 }));
    const scope = { projectId: 'prj_evict_age', environment: 'production' };
    const client = init({
      ...scope,
      endpoint: 'https://ingest.example',
      apiKey: 'spk_test',
      persistence: { maxEvents: 2 },
      fetch: fetchMock,
      lifecycle: false,
      interactions: false,
      network: false,
      performance: false,
    });

    // E1 is captured at t=0.
    dispatchRuntimeError(windowEvents, 'e1_original');
    await vi.advanceTimersByTimeAsync(150);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // At t=10h, capture E2 and E3 to evict E1 from the 2-event outbox while E1 remains in memory.
    vi.setSystemTime(startMs + 10 * 60 * 60 * 1_000);
    dispatchRuntimeError(windowEvents, 'e2_evictor');
    dispatchRuntimeError(windowEvents, 'e3_evictor');
    await vi.advanceTimersByTimeAsync(150);
    await vi.waitFor(async () => {
      const afterEviction = await new IndexedDbEventOutbox({ maxEvents: 2 }).load(scope);
      expect(afterEviction).toHaveLength(2);
      expect(
        afterEviction.some(
          ({ event }) => event.type === 'error' && event.payload.message === 'e1_original',
        ),
      ).toBe(false);
    });

    // At t=20h, retry fails and re-saves E1 into IndexedDB; its storedAt must stay at t=0.
    vi.setSystemTime(startMs + 20 * 60 * 60 * 1_000);
    const retryFlush = client?.flush({ priority: 'immediate' });
    await vi.advanceTimersByTimeAsync(50);
    await retryFlush;
    client?.destroy();

    // Reload at t=24h+1ms: E1 must NOT survive past its original 24-hour age.
    vi.setSystemTime(startMs + 24 * 60 * 60 * 1_000 + 1);
    const reloaded = await new IndexedDbEventOutbox({ maxEvents: 2 }).load(scope);
    expect(
      reloaded.some(
        ({ event }) => event.type === 'error' && event.payload.message === 'e1_original',
      ),
    ).toBe(false);

    // Direct outbox save with resolveStoredAt proves evicted re-insertion preserves original timestamp:
    // unexpired just before t=24h, expired at t=24h+1ms rather than reset to t=20h.
    const evictedScope = { projectId: 'prj_evict_direct', environment: 'production' };
    const directOutbox = new IndexedDbEventOutbox({ maxEvents: 2 });
    const baseItem = sampleEnvelope.items[0];
    if (baseItem === undefined) throw new Error('Missing sample event');
    const dummyEvent = {
      ...baseItem.payload,
      type: 'error' as const,
      name: 'runtime_error',
      payload: { mechanism: 'runtime' as const, message: 'direct_e1', handled: false },
    };
    const originalTimestamp = startMs;
    vi.setSystemTime(startMs + 20 * 60 * 60 * 1_000);
    await directOutbox.save(
      evictedScope,
      [{ event: dummyEvent, priority: 'immediate', attempts: 1 }],
      () => originalTimestamp,
    );
    vi.setSystemTime(startMs + 24 * 60 * 60 * 1_000 - 1);
    await expect(directOutbox.load(evictedScope)).resolves.toHaveLength(1);
    vi.setSystemTime(startMs + 24 * 60 * 60 * 1_000 + 1);
    await expect(directOutbox.load(evictedScope)).resolves.toEqual([]);
  });

  it('caps timers at 60s on monthly Retry-After, never sends early, and expires outbox records after 24 hours', async () => {
    const startMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    installFakeTimersWithRealImmediate(startMs);
    const { windowEvents } = installBrowserEnvironment();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const errors: Error[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'rate_limited',
            scope: 'project',
            window: 'monthly',
            resource: 'events',
          },
        }),
        {
          status: 429,
          headers: { 'retry-after': '2592000' },
        },
      ),
    );

    const client = init({
      projectId: 'prj_monthly',
      environment: 'production',
      endpoint: 'https://ingest.example',
      apiKey: 'spk_test',
      fetch: fetchMock,
      lifecycle: false,
      interactions: false,
      network: false,
      performance: false,
      onError: (error) => errors.push(error),
    });
    expect(client).toBeDefined();

    dispatchRuntimeError(windowEvents, 'monthly_urgent_error');
    await vi.advanceTimersByTimeAsync(100);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

    const initialDelays = setTimeoutSpy.mock.calls
      .map(([, delay]) => delay)
      .filter((delay): delay is number => typeof delay === 'number');
    expect(initialDelays.every((delay) => delay <= 60_000)).toBe(true);

    // Multiple 60s slices wake up cleanly without sending early or exceeding 8 attempts.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    windowEvents.dispatchEvent(new Event('online'));
    windowEvents.dispatchEvent(new Event('pagehide'));
    expect(fetchMock).toHaveBeenCalledOnce();
    const allDelays = setTimeoutSpy.mock.calls
      .map(([, delay]) => delay)
      .filter((delay): delay is number => typeof delay === 'number');
    expect(allDelays.every((delay) => delay <= 60_000)).toBe(true);

    // Advance past the 24-hour outbox retention limit and trigger one 60s wakeup slice.
    vi.setSystemTime(startMs + 24 * 60 * 60 * 1_000 + 1_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() =>
      expect(errors.some((error) => error.message.includes('expired event(s)'))).toBe(true),
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(
      new IndexedDbEventOutbox().load({ projectId: 'prj_monthly', environment: 'production' }),
    ).resolves.toEqual([]);
  });

  it.each([
    [400, 'invalid_envelope'],
    [401, 'unauthorized'],
    [403, 'origin_denied'],
    [409, 'admission_conflict'],
    [413, 'event_too_large'],
  ] as const)(
    'removes only the rejected batch on permanent HTTP %i (%s) from memory and IndexedDB',
    async (status, code) => {
      const { windowEvents } = installBrowserEnvironment();
      vi.stubGlobal('indexedDB', new IDBFactory());
      vi.stubGlobal('IDBKeyRange', IDBKeyRange);

      const errors: Error[] = [];
      const deliveredIds: string[] = [];
      let rejectFirst = true;
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
        const parsed = parseSentEnvelope(initOptions?.body);
        if (rejectFirst) {
          rejectFirst = false;
          return new Response(JSON.stringify({ error: { code, message: 'DO_NOT_LEAK' } }), {
            status,
            headers: { 'retry-after': '30' },
          });
        }
        if (parsed !== undefined) {
          deliveredIds.push(...parsed.items.map((item) => item.payload.id));
        }
        return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
          status: 202,
        });
      });

      const client = init({
        projectId: 'prj_perm',
        environment: 'production',
        endpoint: 'https://ingest.example',
        apiKey: 'spk_secret',
        fetch: fetchMock,
        lifecycle: false,
        interactions: false,
        network: false,
        performance: false,
        onError: (error) => errors.push(error),
      });

      dispatchRuntimeError(windowEvents, 'rejected_urgent_error');
      const batchEventId = client?.track('unrelated_batch_event');
      expect(batchEventId).toBeDefined();

      await expect(client?.flush({ priority: 'immediate' })).resolves.toEqual({
        sent: 0,
        remaining: 1,
      });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(SpectroTransportError);
      expect((errors[0] as SpectroTransportError).code).toBe(code);
      expect(errors[0]?.message).not.toContain('DO_NOT_LEAK');
      expect(errors[0]?.message).not.toContain('spk_secret');
      await expect(
        new IndexedDbEventOutbox().load({ projectId: 'prj_perm', environment: 'production' }),
      ).resolves.toEqual([]);

      await expect(client?.flush()).resolves.toEqual({ sent: 1, remaining: 0 });
      expect(deliveredIds).toEqual([batchEventId]);
    },
  );

  it('restores ordered event IDs on 408, network failure, and headerless 429 with privacy redaction intact', async () => {
    installFakeTimersWithRealImmediate();
    installBrowserEnvironment();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const seen: Envelope[] = [];
    let attempt = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
      const parsed = parseSentEnvelope(initOptions?.body);
      if (parsed !== undefined) seen.push(parsed);
      attempt += 1;
      if (attempt === 1) throw new TypeError('offline');
      if (attempt === 2) return new Response('', { status: 408 });
      if (attempt === 3) return new Response('{}', { status: 429 });
      return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
        status: 202,
      });
    });

    const client = init({
      projectId: 'prj_retry',
      environment: 'production',
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: fetchMock,
      lifecycle: false,
      errors: false,
      interactions: false,
      network: false,
      performance: false,
    });

    const firstId = client?.track('first_step', { safe: 1, authorization: 'Bearer secret' });
    const secondId = client?.track('second_step', { safe: 2, cookie: 'sid=secret' });
    expect(firstId).toBeDefined();
    expect(secondId).toBeDefined();

    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 2 });
    // Explicit flush during backoff stays gated.
    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 2 });
    expect(seen).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_001);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(2_001);
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    await vi.advanceTimersByTimeAsync(4_001);
    await vi.waitFor(() => expect(seen).toHaveLength(4));

    for (const envelope of seen) {
      expect(envelope.items.map((item) => item.payload.id)).toEqual([firstId, secondId]);
      expect(JSON.stringify(envelope)).not.toContain('secret');
      expect(JSON.stringify(envelope)).not.toContain('spk_secret');
    }
  });

  it('preserves a longer shared cooldown across out-of-order 202 and shorter 429 responses from concurrent clients', async () => {
    installFakeTimersWithRealImmediate();
    installBrowserEnvironment();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const scope = { projectId: 'prj_cross_tab', environment: 'production' };
    let releaseFetchA!: () => void;
    const fetchAGate = new Promise<void>((resolve) => {
      releaseFetchA = resolve;
    });
    let releaseFetchB!: () => void;
    const fetchBGate = new Promise<void>((resolve) => {
      releaseFetchB = resolve;
    });
    let fetchACalls = 0;
    let fetchBCalls = 0;
    let clientCCalls = 0;
    const clientCSendTimes: number[] = [];

    const moduleA = await import('../src/index.js');
    vi.resetModules();
    const moduleB = await import('../src/index.js');

    let clientA: ReturnType<typeof moduleA.init>;
    let clientB: ReturnType<typeof moduleB.init>;
    let clientC: ReturnType<typeof moduleA.init>;

    try {
      clientA = moduleA.init({
        ...scope,
        endpoint: 'https://ingest.example',
        apiKey: 'spk_test',
        lifecycle: false,
        errors: false,
        interactions: false,
        network: false,
        performance: false,
        fetch: vi.fn<typeof fetch>().mockImplementation(async () => {
          fetchACalls += 1;
          await fetchAGate;
          return new Response(JSON.stringify({ error: { code: 'rate_limited' } }), {
            status: 429,
            headers: { 'retry-after': '60' },
          });
        }),
      });

      clientB = moduleB.init({
        ...scope,
        endpoint: 'https://ingest.example',
        apiKey: 'spk_test',
        lifecycle: false,
        errors: false,
        interactions: false,
        network: false,
        performance: false,
        fetch: vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
          fetchBCalls += 1;
          if (fetchBCalls === 1) {
            await fetchBGate;
            const parsed = parseSentEnvelope(initOptions?.body);
            return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
              status: 202,
            });
          }
          return new Response(JSON.stringify({ error: { code: 'rate_limited' } }), {
            status: 429,
            headers: { 'retry-after': '10' },
          });
        }),
      });

      clientA?.captureException(new Error('tab_a_urgent'), { handled: false });
      clientB?.track('tab_b_inflight');

      // Start both live clients' requests concurrently so Client B is already in flight
      // when Client A learns about the 60s server cooldown.
      const flushA = clientA?.flush({ priority: 'immediate' });
      const flushB1 = clientB?.flush();
      await vi.advanceTimersByTimeAsync(50);
      await vi.waitFor(() => {
        expect(fetchACalls).toBe(1);
        expect(fetchBCalls).toBe(1);
      });

      // Client A resolves first with 429 Retry-After: 60 (jitter = 1ms with Math.random() === 0).
      const cooldownStart = Date.now();
      const expectedRetryAt = cooldownStart + 60_001;
      releaseFetchA();
      await expect(flushA).resolves.toEqual({ sent: 0, remaining: 1 });

      // Client B's earlier in-flight request resolves afterwards with 202 -> must NOT clear 60s cooldown.
      releaseFetchB();
      await expect(flushB1).resolves.toEqual({ sent: 1, remaining: 0 });

      // A subsequent shorter 429 Retry-After: 10 from Client B must NOT shorten the 60s cooldown.
      clientB?.track('tab_b_shorter_429');
      await expect(clientB?.flush()).resolves.toEqual({ sent: 0, remaining: 1 });

      clientA?.destroy();
      clientB?.destroy();

      // Reload into a fresh client sharing the same IndexedDB outbox.
      clientC = moduleA.init({
        ...scope,
        endpoint: 'https://ingest.example',
        apiKey: 'spk_test',
        lifecycle: false,
        errors: false,
        interactions: false,
        network: false,
        performance: false,
        fetch: vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
          clientCCalls += 1;
          clientCSendTimes.push(Date.now());
          const parsed = parseSentEnvelope(initOptions?.body);
          return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
            status: 202,
          });
        }),
      });

      await vi.advanceTimersByTimeAsync(150);
      // Only Client A's urgent error is durable in IndexedDB; Client B's track() event is in-memory only.
      await expect(clientC?.flush({ priority: 'immediate' })).resolves.toEqual({
        sent: 0,
        remaining: 1,
      });
      expect(clientCCalls).toBe(0);

      // Past the shorter 10s cooldown: still blocked by the 60s cooldown.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(clientCCalls).toBe(0);

      // Just before the 60s cooldown expires: still no send.
      await vi.advanceTimersByTimeAsync(Math.max(0, expectedRetryAt - Date.now() - 1));
      expect(clientCCalls).toBe(0);

      // Once the 60s cooldown expires: persisted urgent event flushes cleanly.
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(clientCCalls).toBe(1));
      expect(clientCSendTimes.every((timestamp) => timestamp >= expectedRetryAt)).toBe(true);
    } finally {
      clientA?.destroy();
      clientB?.destroy();
      clientC?.destroy();
    }
  });

  it('observes IndexedDB cooldown request/transaction failures without unhandled rejections and still restores events', async () => {
    installBrowserEnvironment();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);

    const scope = { projectId: 'prj_cooldown_err', environment: 'production' };
    const seededOutbox = new IndexedDbEventOutbox();
    const baseItem = sampleEnvelope.items[0];
    if (baseItem === undefined) throw new Error('Missing sample event');
    const urgentEvent = {
      ...baseItem.payload,
      type: 'error' as const,
      name: 'runtime_error',
      payload: {
        mechanism: 'runtime' as const,
        message: 'survived_cooldown_error',
        handled: false,
      },
    };
    await seededOutbox.save(scope, [{ event: urgentEvent, priority: 'immediate', attempts: 0 }]);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const processRef: unknown = Reflect.get(globalThis, 'process');
    const eventHost =
      typeof processRef === 'object' &&
      processRef !== null &&
      typeof Reflect.get(processRef, 'on') === 'function' &&
      typeof Reflect.get(processRef, 'off') === 'function'
        ? processRef
        : undefined;
    expect(eventHost).toBeDefined();
    Reflect.apply(Reflect.get(eventHost ?? {}, 'on') as (...args: unknown[]) => void, eventHost, [
      'unhandledRejection',
      onUnhandled,
    ]);
    const originalGet = IDBObjectStore.prototype.get;
    const originalPut = IDBObjectStore.prototype.put;

    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      query: IDBValidKey | IDBKeyRange,
    ) {
      if (this.name === 'cooldowns') {
        const fakeRequest = new EventTarget() as IDBRequest<unknown>;
        Object.defineProperty(fakeRequest, 'error', {
          value: new Error('cooldown_get_failed'),
        });
        queueMicrotask(() => {
          fakeRequest.dispatchEvent(new Event('error'));
          this.transaction.abort();
        });
        return fakeRequest;
      }
      return originalGet.call(this, query);
    });
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'cooldowns') {
        const fakeRequest = new EventTarget() as IDBRequest<IDBValidKey>;
        Object.defineProperty(fakeRequest, 'error', {
          value: new Error('cooldown_put_failed'),
        });
        queueMicrotask(() => {
          fakeRequest.dispatchEvent(new Event('error'));
          this.transaction.abort();
        });
        return fakeRequest;
      }
      return originalPut.call(this, value, key);
    });

    try {
      const errors: Error[] = [];
      let delivered = 0;
      const client = init({
        ...scope,
        endpoint: 'https://ingest.example',
        apiKey: 'spk_test',
        lifecycle: false,
        errors: false,
        interactions: false,
        network: false,
        performance: false,
        onError: (error) => errors.push(error),
        fetch: vi.fn<typeof fetch>().mockImplementation(async (_url, initOptions) => {
          delivered += 1;
          const parsed = parseSentEnvelope(initOptions?.body);
          return new Response(JSON.stringify({ accepted: parsed?.items.length ?? 0 }), {
            status: 202,
          });
        }),
      });

      await expect(client?.flush({ priority: 'immediate' })).resolves.toEqual({
        sent: 1,
        remaining: 0,
      });
      expect(delivered).toBe(1);
      expect(errors.some((error) => error.message.includes('cooldown_get_failed'))).toBe(true);

      // Trigger saveRetryNotBefore failure directly too and confirm zero unhandled rejections.
      await expect(
        new IndexedDbEventOutbox().saveRetryNotBefore(scope, Date.now() + 10_000),
      ).rejects.toThrow(/cooldown_get_failed|aborted/u);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      client?.destroy();
    } finally {
      Reflect.apply(
        Reflect.get(eventHost ?? {}, 'off') as (...args: unknown[]) => void,
        eventHost,
        ['unhandledRejection', onUnhandled],
      );
    }
  });

  it('reports expired urgent events dropped during reload after more than 24 hours', async () => {
    const startMs = Date.UTC(2026, 11, 27, 0, 0, 0);
    installFakeTimersWithRealImmediate(startMs);
    const { windowEvents } = installBrowserEnvironment();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);

    const scope = { projectId: 'prj_reload_expired', environment: 'production' };
    const firstFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'rate_limited',
            scope: 'project',
            window: 'monthly',
            resource: 'events',
          },
        }),
        { status: 429, headers: { 'retry-after': '2592000' } },
      ),
    );
    const firstClient = init({
      ...scope,
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      lifecycle: false,
      interactions: false,
      network: false,
      performance: false,
      fetch: firstFetch,
    });
    dispatchRuntimeError(windowEvents, 'SECRET_EXPIRED_PAYLOAD');
    const firstFlush = firstClient?.flush({ priority: 'immediate' });
    await vi.advanceTimersByTimeAsync(50);
    await expect(firstFlush).resolves.toEqual({ sent: 0, remaining: 1 });
    firstClient?.destroy();

    // Advance past the 24-hour outbox retention window and reload.
    vi.setSystemTime(startMs + 24 * 60 * 60 * 1_000 + 1_000);
    const reloadErrors: Error[] = [];
    const reloadFetch = vi.fn<typeof fetch>();
    const reloadedClient = init({
      ...scope,
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      lifecycle: false,
      interactions: false,
      network: false,
      performance: false,
      onError: (error) => reloadErrors.push(error),
      fetch: reloadFetch,
    });

    await expect(reloadedClient?.flush()).resolves.toEqual({ sent: 0, remaining: 0 });
    expect(reloadFetch).not.toHaveBeenCalled();
    expect(
      reloadErrors.some((error) =>
        error.message.includes('Spectro dropped 1 expired event(s) after 24 hours'),
      ),
    ).toBe(true);
    expect(reloadErrors.some((error) => error.message.includes('SECRET_EXPIRED_PAYLOAD'))).toBe(
      false,
    );
    expect(reloadErrors.some((error) => error.message.includes('spk_secret'))).toBe(false);
    await expect(new IndexedDbEventOutbox().load(scope)).resolves.toEqual([]);
    reloadedClient?.destroy();
  });
});
