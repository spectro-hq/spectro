import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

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

    const badCodeTransport = new FetchTransport({
      endpoint: 'https://ingest.example',
      apiKey: 'spk_secret',
      fetch: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'INVALID CODE WITH SPACES' } }), {
          status: 429,
        }),
      ),
    });
    await expect(badCodeTransport.send(sampleEnvelope)).rejects.toMatchObject({
      status: 429,
      code: undefined,
      classification: 'retryable',
    });
  });
});

describe('BrowserClient retry scheduling and failure classes', () => {
  it('honors 429 rate_limited Retry-After across all send lanes and adds jitter strictly after the bound', async () => {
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

    // Jitter for 17,000 ms is floor(0.5 * min(max(ceil(17000*0.2), 250), 5000)) = floor(0.5 * 3400) = 1700 ms.
    const expectedRetryAt = (calls[0]?.at ?? 0) + 17_000 + 1_700;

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

  it('honors 503 Retry-After and applies max(exponential backoff, Retry-After) with safe jitter clamping', async () => {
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
    // Attempt 1 fails -> backoff 1s (next backoff 2s)
    await client?.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    // Attempt 2 fails -> backoff 2s (next backoff 4s)
    await vi.advanceTimersByTimeAsync(2_000);
    // Attempt 3 fails -> backoff 4s (next backoff 8s)
    await vi.advanceTimersByTimeAsync(4_000);
    expect(callTimes).toHaveLength(4);
    const fourthAt = callTimes[3] ?? 0;

    // Attempt 4 returned Retry-After: 2s, but exponential backoff is 8s, so max(8s, 2s) = 8s.
    // random = NaN clamps to 0 jitter.
    await vi.advanceTimersByTimeAsync(7_999);
    windowEvents.dispatchEvent(new Event('pagehide'));
    expect(callTimes).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(callTimes).toHaveLength(5));
    expect((callTimes[4] ?? 0) - fourthAt).toBe(8_000);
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

  it.each([400, 401, 403, 409, 413])(
    'removes only the rejected batch on permanent HTTP %i from memory and IndexedDB',
    async (status) => {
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
          return new Response(
            JSON.stringify({ error: { code: 'rejected_batch', message: 'DO_NOT_LEAK' } }),
            {
              status,
              headers: { 'retry-after': '30' },
            },
          );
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
    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 2 });
    await expect(client?.flush()).resolves.toEqual({ sent: 0, remaining: 2 });
    await expect(client?.flush()).resolves.toEqual({ sent: 2, remaining: 0 });

    expect(seen).toHaveLength(4);
    for (const envelope of seen) {
      expect(envelope.items.map((item) => item.payload.id)).toEqual([firstId, secondId]);
      expect(JSON.stringify(envelope)).not.toContain('secret');
      expect(JSON.stringify(envelope)).not.toContain('spk_secret');
    }
  });
});
