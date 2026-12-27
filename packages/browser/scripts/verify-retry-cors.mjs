/* oxlint-disable no-await-in-loop, no-underscore-dangle -- real Chrome scenarios run sequentially against shared servers. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { chromium } from 'playwright';
import { validateEnvelope } from '@spectro/protocol';

const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const standalonePath = join(repositoryRoot, 'packages/browser/dist/standalone/browser.esm.js');
const standaloneSource = readFileSync(standalonePath);

const ingestRequire = createRequire(new URL('../../../apps/ingest/package.json', import.meta.url));
const Fastify = ingestRequire('fastify');
const fastifyCors = ingestRequire('@fastify/cors');
const { createIngestApp } = await import(
  new URL('../../../apps/ingest/dist/index.js', import.meta.url).href
);

function listenNodeServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address !== 'object') {
        reject(new Error('Failed to bind server port'));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

const LEGACY_SDK_SOURCE = `
// Self-contained pre-PR4 (@spectro/browser 0.1.0-alpha.1) transport and retry harness
// used for real-browser comparison without requiring git history or registry access.
class LegacySpectroTransportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpectroTransportError';
  }
}

export class LegacyFetchTransport {
  #apiKey;
  #endpoint;
  #fetch;

  constructor({ endpoint, apiKey, fetch: fetchFn }) {
    this.#endpoint = endpoint.replace(/\\/$/, '');
    this.#apiKey = apiKey;
    this.#fetch = fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  async send(envelope, options = {}) {
    const response = await this.#fetch(this.#endpoint + '/v1/envelope', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-spectro-key': this.#apiKey,
      },
      body: JSON.stringify(envelope),
      ...(options.keepalive ? { keepalive: true } : {}),
    });
    if (!response.ok) {
      throw new LegacySpectroTransportError(
        'Spectro ingestion rejected the envelope with HTTP ' + response.status,
      );
    }
    const body = await response.json();
    if (typeof body.accepted !== 'number') {
      throw new LegacySpectroTransportError('Spectro ingestion returned an invalid response');
    }
    return { accepted: body.accepted };
  }
}

export class LegacyBrowserRetryClient {
  #transport;
  #projectId;
  #environment;
  #onError;
  #queue = [];
  #retryDelayMs = 1_000;
  #nextRetryAt = 0;
  #onlineListener = () => {
    this.#retryDelayMs = 1_000;
    this.#nextRetryAt = 0;
    void this.#flushSafely({ priority: 'immediate' });
  };

  constructor({ endpoint, apiKey, projectId, environment, onError }) {
    this.#transport = new LegacyFetchTransport({ endpoint, apiKey });
    this.#projectId = projectId;
    this.#environment = environment;
    this.#onError = onError;
    window.addEventListener('online', this.#onlineListener);
  }

  track(name, properties = {}) {
    const id = '01994f34-b106-79a3-9865-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
    this.#queue.push({
      attempts: 0,
      event: {
        id,
        type: 'custom',
        name,
        version: 1,
        timestamp: Date.now(),
        context: {
          sdk: { name: '@spectro/browser', version: '0.1.0-alpha.1' },
          project: { id: this.#projectId },
          environment: this.#environment,
        },
        payload: { properties },
      },
    });
    return id;
  }

  async flush(options = {}) {
    if (options.keepalive !== true && Date.now() < this.#nextRetryAt) {
      return { sent: 0, remaining: this.#queue.length };
    }
    if (this.#queue.length === 0) return { sent: 0, remaining: 0 };
    const batch = this.#queue.splice(0, 100);
    const envelope = {
      version: 1,
      sentAt: Date.now(),
      items: batch.map(({ event }) => ({ type: 'event', payload: event })),
    };
    try {
      const result = await this.#transport.send(envelope, options);
      this.#retryDelayMs = 1_000;
      this.#nextRetryAt = 0;
      return { sent: result.accepted, remaining: this.#queue.length };
    } catch (error) {
      const retried = [];
      let dropped = 0;
      for (const record of batch) {
        const attempts = record.attempts + 1;
        if (attempts >= 8) {
          dropped += 1;
        } else {
          retried.push({ event: record.event, attempts });
        }
      }
      this.#queue.unshift(...retried);
      if (dropped > 0) {
        this.#onError?.(new Error('Spectro stopped retrying ' + dropped + ' event(s) after repeated failures'));
      }
      this.#nextRetryAt = Date.now() + this.#retryDelayMs;
      this.#retryDelayMs = Math.min(this.#retryDelayMs * 2, 60_000);
      this.#onError?.(error);
      return { sent: 0, remaining: this.#queue.length };
    }
  }

  #flushSafely(options) {
    return this.flush(options).catch((error) => {
      this.#onError?.(error);
      return { sent: 0, remaining: this.#queue.length };
    });
  }

  destroy() {
    window.removeEventListener('online', this.#onlineListener);
  }
}
`;

function createStaticAppServer() {
  return createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://app.local').pathname;
    if (path === '/browser.esm.js') {
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(standaloneSource);
      return;
    }
    if (path === '/legacy-sdk-0.1.0-alpha.1.js') {
      response.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
      response.end(LEGACY_SDK_SOURCE);
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end('<!doctype html><html><body><div id="app"></div></body></html>');
  });
}

function createContractServer({ exposeRetryAfter, handler }) {
  const app = Fastify({ logger: false });
  void app.register(fastifyCors, {
    origin: true,
    methods: ['POST', 'OPTIONS'],
    allowedHeaders: ['content-type', 'x-spectro-key'],
    ...(exposeRetryAfter ? { exposedHeaders: ['Retry-After'] } : {}),
  });
  app.post('/v1/envelope', handler);
  return app;
}

const appServer = createStaticAppServer();
const appOrigin = await listenNodeServer(appServer);
const otherOriginServer = createStaticAppServer();
const otherOrigin = await listenNodeServer(otherOriginServer);

let ingestAuthorizeCalls = 0;
let ingestAppendCalls = 0;
let ingestFailOnce = false;
const ingestPreflights = [];
const ingestReceived = [];
const ingestApp = createIngestApp({
  writeKeyAuthorizer: {
    async authorize(key) {
      ingestAuthorizeCalls += 1;
      if (key !== 'spk_browser_valid') return undefined;
      return {
        writeKeyId: 'key_chrome_test',
        projectId: 'prj_chrome',
        environment: 'production',
        allowedOrigins: [appOrigin],
      };
    },
  },
  store: {
    async append(envelope) {
      ingestAppendCalls += 1;
      if (ingestFailOnce) {
        ingestFailOnce = false;
        throw new Error('transient-broker-failure');
      }
      ingestReceived.push(envelope);
    },
  },
});
ingestApp.addHook('onResponse', async (request, reply) => {
  if (request.method === 'OPTIONS' && request.url === '/v1/envelope') {
    ingestPreflights.push({
      statusCode: reply.statusCode,
      allowOrigin: reply.getHeader('access-control-allow-origin'),
      allowMethods: reply.getHeader('access-control-allow-methods'),
      allowHeaders: reply.getHeader('access-control-allow-headers'),
      exposeHeaders: reply.getHeader('access-control-expose-headers'),
      retryAfter: reply.getHeader('retry-after'),
      authorizeCallsAtPreflight: ingestAuthorizeCalls,
      appendCallsAtPreflight: ingestAppendCalls,
    });
  }
});
const ingestOrigin = await ingestApp.listen({ port: 0, host: '127.0.0.1' });

const rateLimitRequests = [];
let rateLimitMode = '429_once';
let rateLimitCount = 0;
const contractApp = createContractServer({
  exposeRetryAfter: true,
  handler: async (request, reply) => {
    const receivedAt = Date.now();
    const validation = validateEnvelope(request.body);
    assert.equal(validation.success, true);
    rateLimitCount += 1;
    rateLimitRequests.push({
      receivedAt,
      eventIds: validation.data.items.map((item) => item.payload.id),
      rawBody: JSON.stringify(request.body),
    });
    if (rateLimitMode === '429_once' && rateLimitCount === 1) {
      return reply
        .code(429)
        .header('Retry-After', '6')
        .send({
          error: {
            code: 'rate_limited',
            message: 'PRIVATE_DETAIL_NEVER_EXPOSE',
            scope: 'project',
            window: 'burst',
            resource: 'events',
          },
        });
    }
    if (rateLimitMode === 'permanent_409_once') {
      rateLimitMode = 'accept';
      return reply.code(409).send({
        error: {
          code: 'admission_conflict',
          message: 'CONFLICT_SECRET_NEVER_EXPOSE',
        },
      });
    }
    if (rateLimitMode === 'permanent_403_once') {
      rateLimitMode = 'accept';
      return reply.code(403).send({
        error: {
          code: 'origin_denied',
          message: 'DENIED_SECRET_NEVER_EXPOSE',
        },
      });
    }
    return reply.code(202).send({ accepted: validation.data.items.length });
  },
});
const contractOrigin = await contractApp.listen({ port: 0, host: '127.0.0.1' });

const hiddenCorsApp = createContractServer({
  exposeRetryAfter: false,
  handler: async (_request, reply) =>
    reply
      .code(429)
      .header('Retry-After', '5')
      .send({
        error: { code: 'rate_limited', scope: 'project', window: 'burst', resource: 'events' },
      }),
});
const hiddenCorsOrigin = await hiddenCorsApp.listen({ port: 0, host: '127.0.0.1' });

const browser = await chromium.launch({ channel: 'chrome', headless: true });

try {
  // 1. Real @spectro/ingest CORS preflight, allowed POST, disallowed origin, scope mismatch, and transient 503 retry.
  {
    const page = await browser.newPage();
    await page.goto(appOrigin);
    ingestAuthorizeCalls = 0;
    ingestAppendCalls = 0;
    ingestReceived.length = 0;

    const allowedResult = await page.evaluate(
      async ({ endpoint }) => {
        const sdk = await import('/browser.esm.js');
        const errors = [];
        const client = sdk.init({
          projectId: 'prj_chrome',
          environment: 'production',
          apiKey: 'spk_browser_valid',
          endpoint,
          lifecycle: false,
          errors: false,
          interactions: false,
          network: false,
          performance: false,
          onError: (error) => errors.push(error.message),
        });
        const id = client.track('chrome_allowed', { password: 'hidden-value' });
        const result = await client.flush();
        client.destroy();
        return { id, result, errors };
      },
      { endpoint: ingestOrigin },
    );
    assert.equal(allowedResult.result.sent, 1);
    assert.equal(allowedResult.result.remaining, 0);
    assert.deepEqual(allowedResult.errors, []);
    assert.equal(ingestAuthorizeCalls, 1);
    assert.equal(ingestAppendCalls, 1);
    assert.equal(ingestReceived[0].items[0].payload.id, allowedResult.id);
    assert.equal(JSON.stringify(ingestReceived[0]).includes('hidden-value'), false);

    // Real Chrome issued a CORS OPTIONS preflight before the first POST without key lookup or admission.
    assert.ok(ingestPreflights.length >= 1, 'Expected Chrome to issue an OPTIONS preflight');
    const firstPreflight = ingestPreflights[0];
    assert.equal(firstPreflight.statusCode, 204);
    assert.equal(firstPreflight.allowOrigin, appOrigin);
    assert.equal(firstPreflight.allowMethods, 'POST, OPTIONS');
    assert.equal(firstPreflight.allowHeaders, 'content-type, x-spectro-key');
    assert.equal(firstPreflight.exposeHeaders, 'Retry-After');
    assert.equal(firstPreflight.retryAfter, undefined);
    assert.equal(firstPreflight.authorizeCallsAtPreflight, 0);
    assert.equal(firstPreflight.appendCallsAtPreflight, 0);

    // Scope mismatch -> permanent 403 drop with no retry.
    const beforeScopeCalls = ingestAuthorizeCalls;
    const scopeResult = await page.evaluate(
      async ({ endpoint }) => {
        const sdk = await import('/browser.esm.js');
        const errors = [];
        const client = sdk.init({
          projectId: 'prj_wrong_scope',
          environment: 'production',
          apiKey: 'spk_browser_valid',
          endpoint,
          lifecycle: false,
          errors: false,
          interactions: false,
          network: false,
          performance: false,
          onError: (error) => errors.push(error.message),
        });
        client.track('scope_mismatch_event');
        const flushResult = await client.flush();
        client.destroy();
        return { flushResult, errors };
      },
      { endpoint: ingestOrigin },
    );
    assert.deepEqual(scopeResult.flushResult, { sent: 0, remaining: 0 });
    assert.equal(ingestAuthorizeCalls, beforeScopeCalls + 1);
    assert.equal(ingestAppendCalls, 1);
    assert.match(scopeResult.errors[0], /403 \(project_scope_mismatch\)/u);

    // Transient 503 -> retry with identical ordered event IDs.
    ingestFailOnce = true;
    const transientResult = await page.evaluate(
      async ({ endpoint }) => {
        const sdk = await import('/browser.esm.js');
        const client = sdk.init({
          projectId: 'prj_chrome',
          environment: 'production',
          apiKey: 'spk_browser_valid',
          endpoint,
          lifecycle: false,
          errors: false,
          interactions: false,
          network: false,
          performance: false,
        });
        const firstId = client.track('transient_one');
        const secondId = client.track('transient_two');
        const failed = await client.flush();
        const gated = await client.flush();
        await new Promise((resolve) => setTimeout(resolve, 1_350));
        const afterBackoff = await client.flush();
        client.destroy();
        return { firstId, secondId, failed, gated, afterBackoff };
      },
      { endpoint: ingestOrigin },
    );
    assert.deepEqual(transientResult.failed, { sent: 0, remaining: 2 });
    assert.deepEqual(transientResult.gated, { sent: 0, remaining: 2 });
    assert.equal(transientResult.afterBackoff.remaining, 0);
    assert.deepEqual(
      ingestReceived[1].items.map((item) => item.payload.id),
      [transientResult.firstId, transientResult.secondId],
    );
    await page.close();

    // Disallowed origin -> 403 origin_denied permanent drop with no retry.
    const blockedPage = await browser.newPage();
    await blockedPage.goto(otherOrigin);
    const blockedBefore = ingestAuthorizeCalls;
    const blockedResult = await blockedPage.evaluate(
      async ({ endpoint }) => {
        const sdk = await import('/browser.esm.js');
        const errors = [];
        const client = sdk.init({
          projectId: 'prj_chrome',
          environment: 'production',
          apiKey: 'spk_browser_valid',
          endpoint,
          lifecycle: false,
          errors: false,
          interactions: false,
          network: false,
          performance: false,
          onError: (error) => errors.push(error.message),
        });
        client.track('blocked_origin_event');
        const flushResult = await client.flush();
        client.destroy();
        return { flushResult, errors };
      },
      { endpoint: ingestOrigin },
    );
    assert.deepEqual(blockedResult.flushResult, { sent: 0, remaining: 0 });
    assert.equal(ingestAuthorizeCalls, blockedBefore + 1);
    assert.equal(ingestAppendCalls, 3);
    assert.match(blockedResult.errors[0], /403 \(origin_denied\)/u);
    await blockedPage.close();
  }

  // 2. Real Chrome cross-origin 429 rate_limited + Retry-After: 6 across ALL send lanes
  // (periodic 5s interval, urgent error capture, 50-event batch ready, online reconnect,
  // visibilitychange hidden, pagehide, and explicit flush variants).
  {
    const page = await browser.newPage();
    await page.goto(appOrigin);
    rateLimitMode = '429_once';
    rateLimitCount = 0;
    rateLimitRequests.length = 0;

    const retryResult = await page.evaluate(
      async ({ endpoint }) => {
        const sdk = await import('/browser.esm.js');
        const errors = [];
        const client = sdk.init({
          projectId: 'prj_rate_limit',
          environment: 'production',
          apiKey: 'spk_rate_limit',
          endpoint,
          lifecycle: false,
          errors: false,
          interactions: false,
          network: false,
          performance: false,
          onError: (error) => errors.push({ message: error.message, code: error.code }),
        });
        const eventId = client.track('rate_limited_chrome', { authorization: 'Bearer secret' });
        const firstFlush = await client.flush();
        // Exercise immediate, urgent error capture, 50-event batch ready, online reconnect,
        // visibilitychange hidden, pagehide, keepalive, and periodic 5s interval during 6s cooldown.
        const blockedFlush = await client.flush();
        const blockedImmediate = await client.flush({ priority: 'immediate' });
        client.captureException(new Error('urgent_during_cooldown'), { handled: false });
        for (let i = 0; i < 50; i += 1) client.track('batch_during_cooldown', { i });
        window.dispatchEvent(new Event('online'));
        Object.defineProperty(document, 'visibilityState', {
          value: 'hidden',
          configurable: true,
        });
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'visibilityState', {
          value: 'visible',
          configurable: true,
        });
        window.dispatchEvent(new Event('pagehide'));
        const blockedKeepalive = await client.flush({ keepalive: true });
        await new Promise((resolve) => setTimeout(resolve, 5_250));
        globalThis.__spectroRetryClient = client;
        return {
          eventId,
          firstFlush,
          blockedFlush,
          blockedImmediate,
          blockedKeepalive,
          errors,
        };
      },
      { endpoint: contractOrigin },
    );

    assert.deepEqual(retryResult.firstFlush, { sent: 0, remaining: 1 });
    assert.deepEqual(retryResult.blockedFlush, { sent: 0, remaining: 1 });
    assert.deepEqual(retryResult.blockedImmediate, { sent: 0, remaining: 1 });
    assert.equal(retryResult.blockedKeepalive.sent, 0);
    assert.equal(rateLimitRequests.length, 1);
    assert.equal(retryResult.errors[0].code, 'rate_limited');
    assert.equal(retryResult.errors[0].message.includes('PRIVATE_DETAIL_NEVER_EXPOSE'), false);

    // Wait for automatic retry strictly after Retry-After: 6 + jitter (> 6,000 ms).
    const deadline = Date.now() + 9_000;
    while (
      !rateLimitRequests.slice(1).some((req) => req.eventIds.includes(retryResult.eventId)) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(rateLimitRequests.length >= 2, 'Expected retry after 6s Retry-After cooldown');
    const elapsedMs = rateLimitRequests[1].receivedAt - rateLimitRequests[0].receivedAt;
    assert.ok(elapsedMs > 6_000, `Expected retry delay > 6000ms, got ${elapsedMs}ms`);
    assert.equal(
      rateLimitRequests.slice(1).some((req) => req.eventIds.includes(retryResult.eventId)),
      true,
      'Expected original rate-limited event ID to be delivered after cooldown',
    );
    assert.equal(
      rateLimitRequests.slice(1).some((req) => req.rawBody.includes('Bearer secret')),
      false,
    );
    await page.evaluate(() => globalThis.__spectroRetryClient.destroy());
    await page.close();
  }

  // 2b. Real Chrome reload persistence: active 429 Retry-After: 3 survives page close/reopen.
  {
    rateLimitMode = '429_once';
    rateLimitCount = 0;
    rateLimitRequests.length = 0;

    // Override contract handler briefly via a dedicated 3s cooldown server.
    const reloadRequests = [];
    const reloadApp = createContractServer({
      exposeRetryAfter: true,
      handler: async (request, reply) => {
        const validation = validateEnvelope(request.body);
        assert.equal(validation.success, true);
        reloadRequests.push({
          receivedAt: Date.now(),
          eventIds: validation.data.items.map((item) => item.payload.id),
        });
        if (reloadRequests.length === 1) {
          return reply
            .code(429)
            .header('Retry-After', '3')
            .send({
              error: {
                code: 'rate_limited',
                scope: 'project',
                window: 'burst',
                resource: 'events',
              },
            });
        }
        return reply.code(202).send({ accepted: validation.data.items.length });
      },
    });
    const reloadOrigin = await reloadApp.listen({ port: 0, host: '127.0.0.1' });
    const reloadContext = await browser.newContext();

    try {
      const page1 = await reloadContext.newPage();
      await page1.goto(appOrigin);

      const firstId = await page1.evaluate(
        async ({ endpoint }) => {
          const sdk = await import('/browser.esm.js');
          const client = sdk.init({
            projectId: 'prj_reload_chrome',
            environment: 'production',
            apiKey: 'spk_reload_chrome',
            endpoint,
            lifecycle: false,
            errors: false,
            interactions: false,
            network: false,
            performance: false,
          });
          const id = client.captureException(new Error('reload_urgent'), { handled: false });
          await client.flush({ priority: 'immediate' });
          client.destroy();
          return id;
        },
        { endpoint: reloadOrigin },
      );
      assert.equal(reloadRequests.length, 1);
      await page1.close();

      const page2 = await reloadContext.newPage();
      await page2.goto(appOrigin);
      const immediateAfterReload = await page2.evaluate(
        async ({ endpoint }) => {
          const sdk = await import('/browser.esm.js');
          const client = sdk.init({
            projectId: 'prj_reload_chrome',
            environment: 'production',
            apiKey: 'spk_reload_chrome',
            endpoint,
            lifecycle: false,
            errors: false,
            interactions: false,
            network: false,
            performance: false,
          });
          const blocked = await client.flush({ priority: 'immediate' });
          globalThis.__spectroReloadClient = client;
          return blocked;
        },
        { endpoint: reloadOrigin },
      );
      assert.deepEqual(immediateAfterReload, { sent: 0, remaining: 1 });
      assert.equal(reloadRequests.length, 1);

      const reloadDeadline = Date.now() + 6_000;
      while (reloadRequests.length < 2 && Date.now() < reloadDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(reloadRequests.length, 2);
      const reloadElapsed = reloadRequests[1].receivedAt - reloadRequests[0].receivedAt;
      assert.ok(
        reloadElapsed > 3_000,
        `Expected reloaded retry delay > 3000ms, got ${reloadElapsed}ms`,
      );
      assert.deepEqual(reloadRequests[1].eventIds, [firstId]);
      await page2.evaluate(() => globalThis.__spectroReloadClient.destroy());
      await page2.close();
    } finally {
      await reloadContext.close();
      await reloadApp.close();
    }
  }

  // 2c. Legacy SDK (<= 0.1.0-alpha.1) behavior comparison against exposed 429 Retry-After.
  // Part A: pre-PR4 client collapses 429 into a generic SpectroTransportError, ignores Retry-After
  // on online reconnect, and retries early (< 5s). Part B: stays bounded by the 8-attempt ceiling.
  {
    const legacyRequests = [];
    let legacyMode = 'once_429';
    const legacyApp = createContractServer({
      exposeRetryAfter: true,
      handler: async (request, reply) => {
        const validation = validateEnvelope(request.body);
        assert.equal(validation.success, true);
        legacyRequests.push({
          receivedAt: Date.now(),
          eventIds: validation.data.items.map((item) => item.payload.id),
        });
        if (legacyMode === 'once_429' && legacyRequests.length === 1) {
          return reply
            .code(429)
            .header('Retry-After', '5')
            .send({
              error: {
                code: 'rate_limited',
                scope: 'project',
                window: 'burst',
                resource: 'events',
              },
            });
        }
        if (legacyMode === 'always_429') {
          return reply
            .code(429)
            .header('Retry-After', '30')
            .send({
              error: {
                code: 'rate_limited',
                scope: 'project',
                window: 'burst',
                resource: 'events',
              },
            });
        }
        return reply.code(202).send({ accepted: validation.data.items.length });
      },
    });
    const legacyOrigin = await legacyApp.listen({ port: 0, host: '127.0.0.1' });
    const page = await browser.newPage();
    await page.goto(appOrigin);

    const legacyReconnect = await page.evaluate(
      async ({ endpoint }) => {
        const { LegacyBrowserRetryClient } = await import('/legacy-sdk-0.1.0-alpha.1.js');
        const errors = [];
        const client = new LegacyBrowserRetryClient({
          projectId: 'prj_legacy',
          environment: 'production',
          apiKey: 'spk_legacy',
          endpoint,
          onError: (error) =>
            errors.push({
              name: error.name,
              message: error.message,
              status: error.status,
              code: error.code,
              retryAfterMs: error.retryAfterMs,
              classification: error.classification,
            }),
        });
        const id = client.track('legacy_rate_limited', { safe: true });
        const firstFlush = await client.flush();
        // Legacy reconnect clears backoff and ignores Retry-After: 5.
        window.dispatchEvent(new Event('online'));
        await new Promise((resolve) => setTimeout(resolve, 200));
        client.destroy();
        return { id, firstFlush, errors };
      },
      { endpoint: legacyOrigin },
    );
    assert.deepEqual(legacyReconnect.firstFlush, { sent: 0, remaining: 1 });
    assert.equal(legacyReconnect.errors[0].name, 'SpectroTransportError');
    assert.equal(legacyReconnect.errors[0].status, undefined);
    assert.equal(legacyReconnect.errors[0].code, undefined);
    assert.equal(legacyReconnect.errors[0].retryAfterMs, undefined);
    assert.equal(legacyReconnect.errors[0].classification, undefined);
    assert.equal(legacyRequests.length, 2);
    assert.ok(legacyRequests[1].receivedAt - legacyRequests[0].receivedAt < 5_000);
    assert.deepEqual(legacyRequests[1].eventIds, [legacyReconnect.id]);

    // Part B: persistent 429 still stops strictly at 8 attempts and reports drop via onError.
    legacyMode = 'always_429';
    legacyRequests.length = 0;
    const legacyBound = await page.evaluate(
      async ({ endpoint }) => {
        const { LegacyBrowserRetryClient } = await import('/legacy-sdk-0.1.0-alpha.1.js');
        const errors = [];
        const client = new LegacyBrowserRetryClient({
          projectId: 'prj_legacy',
          environment: 'production',
          apiKey: 'spk_legacy',
          endpoint,
          onError: (error) => errors.push(error.message),
        });
        client.track('legacy_bounded_attempts');
        let lastResult;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          lastResult = await client.flush({ keepalive: true });
        }
        const ninthResult = await client.flush({ keepalive: true });
        client.destroy();
        return { lastResult, ninthResult, errors };
      },
      { endpoint: legacyOrigin },
    );
    assert.equal(legacyRequests.length, 8);
    assert.deepEqual(legacyBound.lastResult, { sent: 0, remaining: 0 });
    assert.deepEqual(legacyBound.ninthResult, { sent: 0, remaining: 0 });
    assert.equal(
      legacyBound.errors.some((message) => message.includes('stopped retrying 1 event(s)')),
      true,
    );
    await page.close();
    await legacyApp.close();
  }

  // 3. Real Chrome permanent 403 and 409 remove only the rejected batch from IndexedDB and memory.
  for (const mode of ['permanent_403_once', 'permanent_409_once']) {
    const page = await browser.newPage();
    await page.goto(appOrigin);
    rateLimitMode = mode;
    rateLimitCount = 0;
    rateLimitRequests.length = 0;

    const permanentResult = await page.evaluate(
      async ({ endpoint }) => {
        const sdk = await import('/browser.esm.js');
        const errors = [];
        const client = sdk.init({
          projectId: 'prj_perm_chrome',
          environment: 'production',
          apiKey: 'spk_perm_chrome',
          endpoint,
          lifecycle: false,
          errors: false,
          interactions: false,
          network: false,
          performance: false,
          onError: (error) => errors.push(error.message),
        });
        client.captureException(new Error('urgent_rejected'), { handled: false });
        const unrelatedId = client.track('unrelated_chrome_batch');
        const firstFlush = await client.flush({ priority: 'immediate' });
        const idbCount = await new Promise((resolve, reject) => {
          const req = indexedDB.open('spectro-browser-outbox-v1');
          req.addEventListener('error', () => reject(req.error));
          req.addEventListener('success', () => {
            const db = req.result;
            const tx = db.transaction('events', 'readonly');
            const countReq = tx.objectStore('events').count();
            countReq.addEventListener('error', () => reject(countReq.error));
            countReq.addEventListener('success', () => {
              db.close();
              resolve(countReq.result);
            });
          });
        });
        const secondFlush = await client.flush();
        client.destroy();
        return { unrelatedId, firstFlush, idbCount, secondFlush, errors };
      },
      { endpoint: contractOrigin },
    );

    assert.deepEqual(permanentResult.firstFlush, { sent: 0, remaining: 1 });
    assert.equal(permanentResult.idbCount, 0);
    assert.deepEqual(permanentResult.secondFlush, { sent: 1, remaining: 0 });
    assert.equal(rateLimitRequests.length, 2);
    assert.deepEqual(rateLimitRequests[1].eventIds, [permanentResult.unrelatedId]);
    assert.equal(permanentResult.errors[0].includes('NEVER_EXPOSE'), false);
    await page.close();
  }

  // 4. CORS negative control: without Access-Control-Expose-Headers, Chrome hides Retry-After.
  {
    const page = await browser.newPage();
    await page.goto(appOrigin);
    const hiddenHeader = await page.evaluate(
      async ({ endpoint }) => {
        const res = await fetch(`${endpoint}/v1/envelope`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-spectro-key': 'spk_test',
          },
          body: JSON.stringify({ version: 1, sentAt: Date.now(), items: [] }),
        });
        return {
          status: res.status,
          retryAfter: res.headers.get('retry-after'),
          expose: res.headers.get('access-control-expose-headers'),
        };
      },
      { endpoint: hiddenCorsOrigin },
    );
    assert.equal(hiddenHeader.status, 429);
    assert.equal(hiddenHeader.expose, null);
    assert.equal(hiddenHeader.retryAfter, null);
    await page.close();
  }

  console.log(
    'Real Chrome retry/CORS verification passed: ingest preflight/origin/scope/503, 429 Retry-After all-lane delay, permanent 403/409 IndexedDB removal, and hidden-header negative control',
  );
} finally {
  await browser.close();
  await Promise.all([
    ingestApp.close(),
    contractApp.close(),
    hiddenCorsApp.close(),
    new Promise((resolve) => appServer.close(resolve)),
    new Promise((resolve) => otherOriginServer.close(resolve)),
  ]);
}
