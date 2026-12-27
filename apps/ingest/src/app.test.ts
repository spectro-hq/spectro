import { afterEach, describe, expect, it, vi } from 'vitest';

import { SpectroClient, type Transport } from '@spectro/core';
import type { Envelope } from '@spectro/protocol';

import { createIngestApp } from './app.js';
import { InMemoryEventStore } from './store.js';
import type { IngestWriteKeyAuthorizer } from './write-key-authorizer.js';

const apps: ReturnType<typeof createIngestApp>[] = [];

function writeKeyEnvelope(
  events: readonly {
    readonly id: string;
    readonly projectId?: string;
    readonly environment?: string;
  }[],
) {
  return {
    version: 1,
    sentAt: Date.now(),
    items: events.map(({ id, projectId = 'prj_checkout', environment = 'production' }) => ({
      type: 'event',
      payload: {
        id,
        type: 'custom',
        name: 'write_key_test',
        version: 1,
        timestamp: Date.now(),
        context: {
          sdk: { name: '@spectro/browser', version: '0.1.0' },
          project: { id: projectId },
          environment,
        },
        payload: { properties: {} },
      },
    })),
  };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('POST /v1/envelope', () => {
  it('accepts the complete track-to-storage vertical slice', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({ apiKey: 'sp_test', store });
    apps.push(app);

    const transport: Transport = {
      async send(envelope: Envelope) {
        const response = await app.inject({
          method: 'POST',
          url: '/v1/envelope',
          headers: { 'x-spectro-key': 'sp_test' },
          payload: envelope,
        });
        if (response.statusCode !== 202) {
          throw new Error(`ingestion failed: ${response.statusCode}`);
        }
        return response.json<{ accepted: number }>();
      },
    };

    const client = new SpectroClient(
      {
        projectId: 'prj_checkout',
        apiKey: 'sp_test',
        environment: 'production',
        endpoint: 'http://localhost:4401',
        release: '1.8.2',
      },
      transport,
    );

    const id = client.track('checkout_started', { amount: 399, currency: 'CNY' });
    await expect(client.flush()).resolves.toEqual({ sent: 1, remaining: 0 });

    expect(store.all()).toHaveLength(1);
    expect(store.all()[0]).toMatchObject({
      id,
      type: 'custom',
      name: 'checkout_started',
      payload: { properties: { amount: 399, currency: 'CNY' } },
    });
  });

  it('rejects missing credentials without reflecting them', async () => {
    const app = createIngestApp({ apiKey: 'sp_test' });
    apps.push(app);

    const response = await app.inject({ method: 'POST', url: '/v1/envelope', payload: {} });

    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain('sp_test');
  });

  it('accepts a valid hosted key only for its allowed origin and exact project scope', async () => {
    const store = new InMemoryEventStore();
    const authorize = vi.fn<IngestWriteKeyAuthorizer['authorize']>(async (key) =>
      key === `spk_${'A'.repeat(43)}`
        ? {
            writeKeyId: 'key_checkout_production',
            projectId: 'prj_checkout',
            environment: 'production',
            allowedOrigins: ['https://app.example.com'],
          }
        : undefined,
    );
    const app = createIngestApp({ writeKeyAuthorizer: { authorize }, store });
    apps.push(app);
    const headers = {
      'x-spectro-key': `spk_${'A'.repeat(43)}`,
      origin: 'https://app.example.com',
    };
    const accepted = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers,
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347a9' }]),
    });

    expect(accepted.statusCode).toBe(202);
    expect(store.all()).toHaveLength(1);
    expect(authorize).toHaveBeenCalledWith(headers['x-spectro-key']);
  });

  it('rejects disallowed or missing browser origins before persistence', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({
      writeKeyAuthorizer: {
        async authorize() {
          return {
            writeKeyId: 'key_checkout_production',
            projectId: 'prj_checkout',
            environment: 'production',
            allowedOrigins: ['https://app.example.com'],
          };
        },
      },
      store,
    });
    apps.push(app);
    const payload = writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347aa' }]);
    for (const headers of [
      { 'x-spectro-key': 'spk_test', origin: 'https://attacker.example' },
      { 'x-spectro-key': 'spk_test' },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- exercise disallowed and absent origin separately.
      const response = await app.inject({ method: 'POST', url: '/v1/envelope', headers, payload });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'origin_denied' } });
    }
    expect(store.all()).toHaveLength(0);
  });

  it('rejects an entire envelope if any event escapes the key project or environment', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({
      writeKeyAuthorizer: {
        async authorize() {
          return {
            writeKeyId: 'key_checkout_production',
            projectId: 'prj_checkout',
            environment: 'production',
            allowedOrigins: [],
          };
        },
      },
      store,
    });
    apps.push(app);
    const headers = { 'x-spectro-key': 'spk_test' };
    const outsideProject = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers,
      payload: writeKeyEnvelope([
        { id: '01994f34-b106-79a3-9865-d835ac0347ab' },
        { id: '01994f34-b106-79a3-9865-d835ac0347ac', projectId: 'prj_another' },
      ]),
    });
    expect(outsideProject.statusCode).toBe(403);
    expect(outsideProject.json()).toMatchObject({ error: { code: 'project_scope_mismatch' } });

    const outsideEnvironment = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers,
      payload: writeKeyEnvelope([
        { id: '01994f34-b106-79a3-9865-d835ac0347ad' },
        { id: '01994f34-b106-79a3-9865-d835ac0347ae', environment: 'staging' },
      ]),
    });
    expect(outsideEnvironment.statusCode).toBe(403);
    expect(outsideEnvironment.json()).toMatchObject({ error: { code: 'project_scope_mismatch' } });
    expect(store.all()).toHaveLength(0);
  });

  it('rejects revoked keys and fails closed when key lookup is unavailable', async () => {
    let active = true;
    const store = new InMemoryEventStore();
    const app = createIngestApp({
      writeKeyAuthorizer: {
        async authorize() {
          if (!active) return undefined;
          return {
            writeKeyId: 'key_checkout_production',
            projectId: 'prj_checkout',
            environment: 'production',
            allowedOrigins: [],
          };
        },
      },
      store,
    });
    apps.push(app);
    const request = {
      method: 'POST' as const,
      url: '/v1/envelope',
      headers: { 'x-spectro-key': 'spk_test' },
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347af' }]),
    };
    expect((await app.inject(request)).statusCode).toBe(202);
    active = false;
    const revoked = await app.inject({
      ...request,
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347b0' }]),
    });
    expect(revoked.statusCode).toBe(401);
    expect(store.all()).toHaveLength(1);

    const unavailableApp = createIngestApp({
      writeKeyAuthorizer: {
        async authorize() {
          throw new Error('database-secret');
        },
      },
      store: new InMemoryEventStore(),
    });
    apps.push(unavailableApp);
    const unavailable = await unavailableApp.inject(request);
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.body).not.toContain('database-secret');
    expect(unavailable.json()).toMatchObject({ error: { code: 'authorization_unavailable' } });
  });

  it('returns a stable retryable error when durable admission fails', async () => {
    const app = createIngestApp({
      apiKey: 'sp_test',
      store: {
        async append() {
          throw new Error('nats://operator:private-secret@localhost:4222');
        },
      },
    });
    apps.push(app);
    const event = {
      id: '01994f34-b106-79a3-9865-d835ac0347a9',
      type: 'custom',
      name: 'admission_test',
      version: 1,
      timestamp: Date.now(),
      context: {
        sdk: { name: '@spectro/browser', version: '0.1.0' },
        project: { id: 'prj_test' },
        environment: 'production',
      },
      payload: { properties: {} },
    };
    const response = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { 'x-spectro-key': 'sp_test' },
      payload: { version: 1, sentAt: Date.now(), items: [{ type: 'event', payload: event }] },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: 'admission_unavailable',
        message: 'Durable event admission is temporarily unavailable.',
      },
    });
    expect(response.body).not.toContain('private-secret');
  });

  it('rejects malformed envelopes atomically', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({ apiKey: 'sp_test', store });
    apps.push(app);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { 'x-spectro-key': 'sp_test' },
      payload: { version: 1, sentAt: Date.now(), items: [{ type: 'event', payload: {} }] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_envelope' } });
    expect(store.all()).toHaveLength(0);
  });

  it('accepts bounded component summaries and rejects invalid siblings atomically', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({ apiKey: 'sp_test', store });
    apps.push(app);
    const event = {
      id: '01994f34-b106-79a3-9865-d835ac0347a9',
      type: 'error',
      name: 'manual_error',
      version: 1,
      timestamp: Date.now(),
      context: {
        sdk: { name: '@spectro/react', version: '0.1.0-alpha.1' },
        project: { id: 'prj_test' },
        environment: 'production',
      },
      payload: {
        mechanism: 'manual',
        message: 'Checkout failed',
        handled: true,
        componentStack: ['CheckoutForm', 'CheckoutPage'],
      },
    };
    const accepted = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { 'x-spectro-key': 'sp_test' },
      payload: { version: 1, sentAt: Date.now(), items: [{ type: 'event', payload: event }] },
    });
    expect(accepted.statusCode).toBe(202);
    expect(store.all()[0]).toMatchObject({
      payload: { componentStack: ['CheckoutForm', 'CheckoutPage'] },
    });

    const rejected = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { 'x-spectro-key': 'sp_test' },
      payload: {
        version: 1,
        sentAt: Date.now(),
        items: [
          {
            type: 'event',
            payload: { ...event, id: '01994f34-b106-79a3-9865-d835ac0347aa' },
          },
          {
            type: 'event',
            payload: {
              ...event,
              id: '01994f34-b106-79a3-9865-d835ac0347ab',
              payload: { ...event.payload, componentStack: ['CheckoutForm (app.js:1:2)'] },
            },
          },
        ],
      },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({ error: { code: 'invalid_envelope' } });
    expect(rejected.body).not.toContain('CheckoutForm (app.js:1:2)');
    expect(store.all()).toHaveLength(1);
  });

  it('rejects deeply nested custom properties before persistence', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({ apiKey: 'sp_test', store });
    apps.push(app);
    const event = {
      id: '01994f34-b106-79a3-9865-d835ac0347a9',
      type: 'custom',
      name: 'nested_event',
      version: 1,
      timestamp: Date.now(),
      context: {
        sdk: { name: '@spectro/browser', version: '0.1.0' },
        project: { id: 'prj_test' },
        environment: 'production',
      },
      payload: { properties: { a: { b: { c: { d: { e: { f: 'too deep' } } } } } } },
    };

    const response = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { 'x-spectro-key': 'sp_test' },
      payload: { version: 1, sentAt: Date.now(), items: [{ type: 'event', payload: event }] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_envelope' } });
    expect(store.all()).toHaveLength(0);
  });

  it('rejects hostile structural depth before recursive schema validation', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({ apiKey: 'sp_test', store });
    apps.push(app);
    const root: Record<string, unknown> = {};
    let cursor = root;
    for (let depth = 0; depth < 100; depth += 1) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }

    const response = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { 'x-spectro-key': 'sp_test' },
      payload: root,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'invalid_nesting' } });
    expect(store.all()).toHaveLength(0);
  });

  it('handles OPTIONS preflight without key lookup, admission, or Retry-After authority', async () => {
    const append = vi.fn<() => Promise<void>>(async () => undefined);
    const authorize = vi.fn<IngestWriteKeyAuthorizer['authorize']>(async () => ({
      writeKeyId: 'key_checkout_production',
      projectId: 'prj_checkout',
      environment: 'production',
      allowedOrigins: ['https://app.example.com'],
    }));
    const app = createIngestApp({ writeKeyAuthorizer: { authorize }, store: { append } });
    apps.push(app);

    const response = await app.inject({
      method: 'OPTIONS',
      url: '/v1/envelope',
      headers: {
        origin: 'https://app.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, x-spectro-key',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(response.headers['access-control-allow-methods']).toBe('POST, OPTIONS');
    expect(response.headers['access-control-allow-headers']).toBe('content-type, x-spectro-key');
    expect(response.headers['access-control-expose-headers']).toBe('Retry-After');
    expect(response.headers['retry-after']).toBeUndefined();
    expect(authorize).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it('exposes Retry-After on cross-origin write-key responses while enforcing origin and scope', async () => {
    const store = new InMemoryEventStore();
    const app = createIngestApp({
      writeKeyAuthorizer: {
        async authorize(key) {
          if (key === 'spk_throw') throw new Error('db-down');
          if (key !== 'spk_valid') return undefined;
          return {
            writeKeyId: 'key_checkout_production',
            projectId: 'prj_checkout',
            environment: 'production',
            allowedOrigins: ['https://app.example.com'],
          };
        },
      },
      store,
    });
    apps.push(app);

    const ok = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://app.example.com', 'x-spectro-key': 'spk_valid' },
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347c0' }]),
    });
    expect(ok.statusCode).toBe(202);
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example.com');
    expect(ok.headers['access-control-expose-headers']).toBe('Retry-After');

    const badEnvelope = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://app.example.com', 'x-spectro-key': 'spk_valid' },
      payload: { version: 1, sentAt: Date.now(), items: [] },
    });
    expect(badEnvelope.statusCode).toBe(400);
    expect(badEnvelope.headers['access-control-expose-headers']).toBe('Retry-After');

    const unauthorized = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://app.example.com', 'x-spectro-key': 'spk_invalid' },
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347c1' }]),
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers['access-control-expose-headers']).toBe('Retry-After');

    const deniedOrigin = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://attacker.example', 'x-spectro-key': 'spk_valid' },
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347c2' }]),
    });
    expect(deniedOrigin.statusCode).toBe(403);
    expect(deniedOrigin.json()).toMatchObject({ error: { code: 'origin_denied' } });
    expect(deniedOrigin.headers['access-control-expose-headers']).toBe('Retry-After');

    const scopeMismatch = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://app.example.com', 'x-spectro-key': 'spk_valid' },
      payload: writeKeyEnvelope([
        { id: '01994f34-b106-79a3-9865-d835ac0347c3', projectId: 'prj_other' },
      ]),
    });
    expect(scopeMismatch.statusCode).toBe(403);
    expect(scopeMismatch.json()).toMatchObject({ error: { code: 'project_scope_mismatch' } });
    expect(scopeMismatch.headers['access-control-expose-headers']).toBe('Retry-After');

    const oversizedProperties = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`k${index}`, 'x'.repeat(2_000)]),
    );
    const oversizedEvent = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://app.example.com', 'x-spectro-key': 'spk_valid' },
      payload: {
        version: 1,
        sentAt: Date.now(),
        items: [
          {
            type: 'event',
            payload: {
              id: '01994f34-b106-79a3-9865-d835ac0347c4',
              type: 'custom',
              name: 'oversized_event',
              version: 1,
              timestamp: Date.now(),
              context: {
                sdk: { name: '@spectro/browser', version: '0.1.0' },
                project: { id: 'prj_checkout' },
                environment: 'production',
              },
              payload: { properties: oversizedProperties },
            },
          },
        ],
      },
    });
    expect(oversizedEvent.statusCode).toBe(413);
    expect(oversizedEvent.json()).toMatchObject({ error: { code: 'event_too_large' } });
    expect(oversizedEvent.headers['access-control-expose-headers']).toBe('Retry-After');

    const oversizedBody = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: {
        origin: 'https://app.example.com',
        'x-spectro-key': 'spk_valid',
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ pad: 'a'.repeat(1_100_000) }),
    });
    expect(oversizedBody.statusCode).toBe(413);
    expect(oversizedBody.headers['access-control-expose-headers']).toBe('Retry-After');

    const authUnavailable = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://app.example.com', 'x-spectro-key': 'spk_throw' },
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347c5' }]),
    });
    expect(authUnavailable.statusCode).toBe(503);
    expect(authUnavailable.headers['access-control-expose-headers']).toBe('Retry-After');

    const failingStoreApp = createIngestApp({
      writeKeyAuthorizer: {
        async authorize() {
          return {
            writeKeyId: 'key_checkout_production',
            projectId: 'prj_checkout',
            environment: 'production',
            allowedOrigins: ['https://app.example.com'],
          };
        },
      },
      store: {
        async append() {
          throw new Error('broker-down');
        },
      },
    });
    apps.push(failingStoreApp);
    const admissionUnavailable = await failingStoreApp.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://app.example.com', 'x-spectro-key': 'spk_valid' },
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347c6' }]),
    });
    expect(admissionUnavailable.statusCode).toBe(503);
    expect(admissionUnavailable.headers['access-control-expose-headers']).toBe('Retry-After');

    expect(store.all()).toHaveLength(1);
  });

  it('exposes Retry-After only for allowed origins in fixed apiKey mode', async () => {
    const append = vi.fn<() => Promise<void>>(async () => undefined);
    const app = createIngestApp({
      apiKey: 'sp_test',
      allowedOrigins: ['https://allowed.example'],
      store: { append },
    });
    apps.push(app);

    const allowedPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/v1/envelope',
      headers: {
        origin: 'https://allowed.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, x-spectro-key',
      },
    });
    expect(allowedPreflight.statusCode).toBe(204);
    expect(allowedPreflight.headers['access-control-allow-origin']).toBe('https://allowed.example');
    expect(allowedPreflight.headers['access-control-expose-headers']).toBe('Retry-After');
    expect(allowedPreflight.headers['retry-after']).toBeUndefined();
    expect(append).not.toHaveBeenCalled();

    const disallowed = await app.inject({
      method: 'POST',
      url: '/v1/envelope',
      headers: { origin: 'https://blocked.example', 'x-spectro-key': 'sp_test' },
      payload: writeKeyEnvelope([{ id: '01994f34-b106-79a3-9865-d835ac0347c7' }]),
    });
    expect(disallowed.headers['access-control-allow-origin']).toBeUndefined();
    expect(disallowed.headers['access-control-expose-headers']).toBeUndefined();
  });
});
