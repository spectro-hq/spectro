import { describe, expect, it } from 'vitest';

import type { Envelope, SpectroEvent } from '@spectro/protocol';
import type {
  BeforeSendHint,
  DurableEventQueue,
  EventQueueScope,
  QueuedEventRecord,
  SpectroClientOptions,
} from '@spectro/types';

import {
  SpectroClient,
  SpectroValidationError,
  type SpectroClientRuntimeOptions,
  type Transport,
} from '../src/index.js';

class MemoryTransport implements Transport {
  readonly envelopes: Envelope[] = [];

  async send(envelope: Envelope): Promise<{ accepted: number }> {
    this.envelopes.push(envelope);
    return { accepted: envelope.items.length };
  }

  events(): SpectroEvent[] {
    return this.envelopes.flatMap((envelope) => envelope.items.map((item) => item.payload));
  }
}

class MemoryDurableQueue implements DurableEventQueue {
  records: QueuedEventRecord[] = [];

  async load(_scope: EventQueueScope): Promise<readonly QueuedEventRecord[]> {
    return [];
  }

  async save(_scope: EventQueueScope, records: readonly QueuedEventRecord[]): Promise<number> {
    this.records.push(...records);
    return 0;
  }

  async remove(_scope: EventQueueScope, eventIds: readonly string[]): Promise<void> {
    this.records = this.records.filter(({ event }) => !eventIds.includes(event.id));
  }
}

function createClient(
  overrides: Partial<SpectroClientOptions> = {},
  transport = new MemoryTransport(),
  runtime: SpectroClientRuntimeOptions = {},
) {
  const client = new SpectroClient(
    {
      projectId: 'prj_checkout',
      apiKey: 'sp_local_dev',
      environment: 'test',
      endpoint: 'https://ingest.example',
      session: { id: 'ses_test' },
      ...overrides,
    },
    transport,
    runtime,
  );
  return { client, transport };
}

describe('beforeSend', () => {
  it('passes a cloned event and bounded hint, then accepts a valid mutation', async () => {
    const hints: BeforeSendHint[] = [];
    const { client, transport } = createClient({
      beforeSend(event, hint) {
        hints.push(hint);
        expect(event).not.toBe(client.getContext());
        if (event.type === 'custom') {
          event.payload.properties.reviewed = true;
        }
        return event;
      },
    });

    expect(client.track('checkout_started', { amount: 399 })).toBeDefined();
    await client.flush();

    expect(hints).toEqual([{ category: 'custom', priority: 'batch' }]);
    expect(transport.events()[0]).toMatchObject({
      payload: { properties: { amount: 399, reviewed: true } },
    });
  });

  it('drops a null result without reporting an error', async () => {
    const errors: Error[] = [];
    const { client, transport } = createClient({
      onError: (error) => errors.push(error),
      beforeSend: () => null,
    });

    expect(client.track('intentionally_dropped')).toBeUndefined();
    await client.flush();
    expect(errors).toEqual([]);
    expect(transport.events()).toEqual([]);
  });

  it('reports undefined, malformed, and thrown hook results and drops their events', () => {
    const errors: Error[] = [];
    for (const beforeSend of [
      () => undefined,
      () => 'invalid',
      () => {
        throw new Error('hook failed');
      },
    ]) {
      const { client } = createClient({
        onError: (error) => errors.push(error),
        beforeSend: beforeSend as never,
      });
      expect(client.track('invalid_hook')).toBeUndefined();
    }
    expect(errors).toHaveLength(3);
    expect(errors[2]?.message).toBe('hook failed');
  });

  it('sanitizes every URL namespace before beforeSend and without a hook', async () => {
    const options: Partial<SpectroClientOptions> = {
      page: {
        id: 'page_1',
        url: 'https://user:secret@app.example/path?token=private#fragment',
        path: '/path?token=private#fragment',
        referrer: 'https://user:secret@app.example/login?code=private#fragment',
      },
    };
    const hooked = createClient({
      ...options,
      beforeSend(event) {
        expect(event.context.page).toMatchObject({
          url: 'https://app.example/path',
          path: '/path',
          referrer: 'https://app.example/login',
        });
        if (event.type === 'network') {
          expect(event.payload.request.url).toBe('https://api.example/orders');
        }
        if (event.type === 'error') {
          expect(event.payload.source?.url).toBe('https://app.example/index.js');
          expect(event.payload.stack?.[0]?.filename).toBe('https://cdn.example/app.js');
        }
        expect(JSON.stringify(event)).not.toContain('private');
        expect(JSON.stringify(event)).not.toContain('secret');
        return event;
      },
    });
    capturePrivateUrls(hooked.client);
    await hooked.client.flush();
    expect(hooked.transport.events()).toHaveLength(3);

    const unhooked = createClient(options);
    capturePrivateUrls(unhooked.client);
    await unhooked.client.flush();
    const events = unhooked.transport.events();
    expect(events).toHaveLength(3);
    expect(JSON.stringify(events)).not.toContain('private');
    expect(JSON.stringify(events)).not.toContain('secret');
    expect(events.map((event) => event.context.page?.url)).toEqual(
      Array.from({ length: 3 }, () => 'https://app.example/path'),
    );
  });

  it('re-scrubs sensitive keys and URLs introduced by the hook', async () => {
    const { client, transport } = createClient({
      user: { anonymousId: 'anon_test', traits: { plan: 'pro' } },
      tags: { region: 'cn' },
      page: { id: 'page_1', url: 'https://app.example/start', path: '/start' },
      beforeSend(event) {
        if (event.type === 'custom') {
          event.payload.properties.password = 'must_not_ship';
          event.payload.properties.safe = true;
        }
        if (event.context.user !== undefined) {
          event.context.user.traits = { cookie: 'must_not_ship', plan: 'pro' };
        }
        event.context.tags = { authorization: 'must_not_ship', region: 'cn' };
        event.context.page = {
          id: 'page_1',
          url: 'https://user:secret@app.example/next?token=must_not_ship#private',
          path: '/next?token=must_not_ship#private',
          referrer: 'https://ref.example/search?q=must_not_ship',
        };
        return event;
      },
    });

    client.track('reviewed_event');
    await client.flush();
    const [event] = transport.events();
    expect(event).toMatchObject({
      context: {
        user: { traits: { plan: 'pro' } },
        tags: { region: 'cn' },
        page: {
          url: 'https://app.example/next',
          path: '/next',
          referrer: 'https://ref.example/search',
        },
      },
      payload: { properties: { safe: true } },
    });
    expect(JSON.stringify(event)).not.toContain('must_not_ship');
  });

  it('re-sanitizes network and error source URLs after mutation', async () => {
    const { client, transport } = createClient({
      beforeSend(event) {
        if (event.type === 'network') {
          event.payload.request.url = 'https://user:secret@api.example/orders?token=private#x';
        }
        if (event.type === 'error') {
          event.payload.source = { url: 'https://app.example/index.js?token=private' };
          event.payload.stack = [
            { filename: 'https://cdn.example/app.js?token=private#x', line: 1, column: 2 },
          ];
        }
        return event;
      },
    });

    client.capture({
      type: 'network',
      name: 'fetch_request',
      payload: {
        request: { method: 'GET', url: 'https://api.example/orders' },
        timing: { start: 1, duration: 2 },
        initiator: 'fetch',
        success: true,
      },
    });
    client.capture({
      type: 'error',
      name: 'manual_error',
      payload: { mechanism: 'manual', message: 'failed', handled: true },
    });
    await client.flush();

    const [network, error] = transport.events();
    expect(network).toMatchObject({
      payload: { request: { url: 'https://api.example/orders' } },
    });
    expect(error).toMatchObject({
      payload: {
        source: { url: 'https://app.example/index.js' },
        stack: [{ filename: 'https://cdn.example/app.js' }],
      },
    });
  });

  it('allows component summary deletion but forbids hook addition or mutation', async () => {
    const input = {
      type: 'error',
      name: 'manual_error',
      payload: {
        mechanism: 'manual',
        message: 'failed',
        handled: true,
        componentStack: ['CheckoutForm', 'CheckoutPage'],
      },
    } as const;
    const removed = createClient({
      beforeSend(event) {
        if (event.type === 'error') delete event.payload.componentStack;
        return event;
      },
    });
    expect(removed.client.capture(input)).toBeDefined();
    await removed.client.flush();
    expect(removed.transport.events()[0]?.type).toBe('error');
    expect(
      removed.transport.events()[0]?.type === 'error' &&
        removed.transport.events()[0].payload.componentStack,
    ).toBeUndefined();

    const errors: Error[] = [];
    const mutations: Array<(event: SpectroEvent<'error'>) => void> = [
      (event) => {
        event.payload.componentStack = ['OtherComponent'];
      },
      (event) => {
        event.payload.componentStack?.reverse();
      },
    ];
    for (const mutate of mutations) {
      const changed = createClient({
        onError: (error) => errors.push(error),
        beforeSend(event) {
          if (event.type === 'error') mutate(event);
          return event;
        },
      });
      expect(changed.client.capture(input)).toBeUndefined();
    }
    const added = createClient({
      onError: (error) => errors.push(error),
      beforeSend(event) {
        if (event.type === 'error') event.payload.componentStack = ['Injected'];
        return event;
      },
    });
    expect(
      added.client.capture({
        type: 'error',
        name: 'manual_error',
        payload: { mechanism: 'manual', message: 'failed', handled: true },
      }),
    ).toBeUndefined();
    expect(errors).toHaveLength(3);
  });

  it('validates one deep snapshot without overridable array methods or getter differentials', async () => {
    const input = {
      type: 'error',
      name: 'manual_error',
      payload: {
        mechanism: 'manual',
        message: 'failed',
        handled: true,
        componentStack: ['CheckoutForm', 'CheckoutPage'],
      },
    } as const;
    const errors: Error[] = [];
    const overridden = createClient({
      onError: (error) => errors.push(error),
      beforeSend(event) {
        if (event.type === 'error' && event.payload.componentStack !== undefined) {
          const stack = event.payload.componentStack as string[] & { some: () => boolean };
          stack[0] = 'Injected';
          stack.some = () => false;
        }
        return event;
      },
    });
    expect(overridden.client.capture(input)).toBeUndefined();
    expect(errors).toHaveLength(1);

    let reads = 0;
    const differential = createClient({
      beforeSend(event) {
        if (event.type === 'error') {
          Object.defineProperty(event.payload, 'componentStack', {
            configurable: true,
            get() {
              reads += 1;
              return reads === 1 ? ['CheckoutForm', 'CheckoutPage'] : ['Injected', 'CheckoutPage'];
            },
          });
        }
        return event;
      },
    });
    expect(differential.client.capture(input)).toBeDefined();
    await differential.client.flush();
    const event = differential.transport.events()[0];
    expect(event?.type).toBe('error');
    expect(event?.type === 'error' && event.payload.componentStack).toEqual([
      'CheckoutForm',
      'CheckoutPage',
    ]);
    expect(reads).toBe(1);
  });

  it('rejects oversized returns and envelope identity mutations', () => {
    const errors: Error[] = [];
    const oversized = createClient({
      onError: (error) => errors.push(error),
      beforeSend(event) {
        if (event.type === 'custom') {
          event.payload.properties = Object.fromEntries(
            Array.from({ length: 40 }, (_, index) => [`key_${index}`, 'x'.repeat(2_048)]),
          );
        }
        return event;
      },
    });
    expect(oversized.client.track('too_large')).toBeUndefined();

    const identity = createClient({
      onError: (error) => errors.push(error),
      beforeSend(event) {
        event.id = '01994f34-b106-79a3-9865-d835ac0347a9';
        return event;
      },
    });
    expect(identity.client.track('changed_id')).toBeUndefined();

    const project = createClient({
      onError: (error) => errors.push(error),
      beforeSend(event) {
        event.context.project.id = 'prj_other';
        return event;
      },
    });
    expect(project.client.track('changed_project')).toBeUndefined();
    expect(errors).toHaveLength(3);
    expect(errors.every((error) => error instanceof SpectroValidationError)).toBe(true);
  });
});

describe('deterministic sampling', () => {
  it('keeps a session category coherent and stable across repeated decisions', () => {
    const outcomes: boolean[] = [];
    for (let index = 0; index < 24; index += 1) {
      const { client } = createClient({
        session: { id: `ses_${index}` },
        sampling: { custom: 0.5 },
      });
      const first = client.track('first_event');
      const second = client.track('second_event');
      expect(first === undefined).toBe(second === undefined);
      outcomes.push(first !== undefined);
    }
    expect(outcomes).toContain(true);
    expect(outcomes).toContain(false);
  });

  it('keeps lifecycle independent from category rates unless sampleRate is zero', async () => {
    const lifecycle = createClient({ sampling: { custom: 0, interactions: 0 } });
    expect(lifecycle.client.capture(sessionInput())).toBeDefined();
    expect(lifecycle.client.track('dropped_custom')).toBeUndefined();

    const disabled = createClient({ sampleRate: 0 });
    expect(disabled.client.capture(sessionInput())).toBeUndefined();
  });

  it('preserves unhandled errors and urgent network failures while routine buckets are zero', async () => {
    const { client } = createClient({
      sampleRate: 0,
      sampling: { network: 0, resourceTiming: 0 },
      errorSampleRate: 1,
    });
    expect(client.capture(errorInput(false))).toBeDefined();
    expect(client.capture(networkInput(503), { priority: 'immediate' })).toBeDefined();
    expect(client.capture(networkInput(200))).toBeUndefined();
    expect(client.capture(errorInput(true))).toBeDefined();
  });

  it('uses errorSampleRate independently and never persists sampled-out urgent events', async () => {
    const durableQueue = new MemoryDurableQueue();
    let immediateRequests = 0;
    const { client } = createClient({ errorSampleRate: 0 }, new MemoryTransport(), {
      durableQueue,
      onImmediateEvent: () => immediateRequests++,
    });

    expect(client.capture(errorInput(false))).toBeUndefined();
    expect(client.capture(errorInput(true))).toBeUndefined();
    await client.flush();
    expect(durableQueue.records).toEqual([]);
    expect(immediateRequests).toBe(0);
  });

  it('resolves resource, network, performance, interaction, and custom category fallbacks', () => {
    const { client } = createClient({
      sampleRate: 0,
      sampling: { resourceTiming: 1, performance: 1, interactions: 1, custom: 1 },
    });
    expect(client.capture(networkInput(200, 'resource'))).toBeDefined();
    expect(client.capture(networkInput(200, 'fetch'))).toBeUndefined();
    expect(client.track('kept_custom')).toBeDefined();
    expect(
      client.capture({
        type: 'performance',
        name: 'long_task',
        payload: { metric: 'long_task', value: 50, unit: 'ms' },
      }),
    ).toBeDefined();
    expect(
      client.capture({
        type: 'interaction',
        name: 'element_click',
        payload: { target: { monitorId: 'checkout' } },
      }),
    ).toBeDefined();
  });

  it('rejects invalid rates at construction and reports through onError', () => {
    const errors: Error[] = [];
    expect(() =>
      createClient({ sampleRate: Number.NaN, onError: (error) => errors.push(error) }),
    ).toThrow(SpectroValidationError);
    expect(() =>
      createClient({ sampling: { network: 1.1 }, onError: (error) => errors.push(error) }),
    ).toThrow(SpectroValidationError);
    expect(errors).toHaveLength(2);
  });
});

function capturePrivateUrls(client: SpectroClient): void {
  client.capture({
    type: 'network',
    name: 'fetch_request',
    payload: {
      request: {
        method: 'GET',
        url: 'https://user:secret@api.example/orders?token=private#fragment',
      },
      timing: { start: 1, duration: 2 },
      initiator: 'fetch',
      success: true,
    },
  });
  client.capture({
    type: 'error',
    name: 'manual_error',
    payload: {
      mechanism: 'manual',
      message: 'failed',
      handled: true,
      source: { url: 'https://user:secret@app.example/index.js?token=private#fragment' },
      stack: [
        {
          filename: 'https://user:secret@cdn.example/app.js?token=private#fragment',
          line: 1,
          column: 2,
        },
      ],
    },
  });
  client.track('page_context');
}

function sessionInput() {
  return {
    type: 'session',
    name: 'session_start',
    payload: { action: 'start' },
  } as const;
}

function errorInput(handled: boolean) {
  return {
    type: 'error',
    name: handled ? 'manual_error' : 'runtime_error',
    payload: {
      mechanism: handled ? ('manual' as const) : ('runtime' as const),
      message: 'failed',
      handled,
    },
  } as const;
}

function networkInput(status: number, initiator: 'fetch' | 'resource' = 'fetch') {
  return {
    type: 'network',
    name: initiator === 'resource' ? 'resource_request' : 'fetch_request',
    payload: {
      request: { method: 'GET', url: 'https://api.example/orders' },
      response: { status },
      timing: { start: 1, duration: 2 },
      initiator,
      success: status >= 200 && status < 300,
    },
  } as const;
}
