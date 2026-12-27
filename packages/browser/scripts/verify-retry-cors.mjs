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
        .header('Retry-After', '2')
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
        const retried = await client.flush();
        client.destroy();
        return { firstId, secondId, failed, retried };
      },
      { endpoint: ingestOrigin },
    );
    assert.deepEqual(transientResult.failed, { sent: 0, remaining: 2 });
    assert.deepEqual(transientResult.retried, { sent: 2, remaining: 0 });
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

  // 2. Real Chrome cross-origin 429 rate_limited + Retry-After: 2 across all send lanes.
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
        // Exercise immediate, online reconnect, pagehide, and keepalive during active Retry-After.
        const blockedFlush = await client.flush();
        const blockedImmediate = await client.flush({ priority: 'immediate' });
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('pagehide'));
        const blockedKeepalive = await client.flush({ keepalive: true });
        await new Promise((resolve) => setTimeout(resolve, 600));
        return {
          eventId,
          firstFlush,
          blockedFlush,
          blockedImmediate,
          blockedKeepalive,
          errors,
          keepClient: (() => {
            globalThis.__spectroRetryClient = client;
            return true;
          })(),
        };
      },
      { endpoint: contractOrigin },
    );

    assert.deepEqual(retryResult.firstFlush, { sent: 0, remaining: 1 });
    assert.deepEqual(retryResult.blockedFlush, { sent: 0, remaining: 1 });
    assert.deepEqual(retryResult.blockedImmediate, { sent: 0, remaining: 1 });
    assert.deepEqual(retryResult.blockedKeepalive, { sent: 0, remaining: 1 });
    assert.equal(rateLimitRequests.length, 1);
    assert.equal(retryResult.errors[0].code, 'rate_limited');
    assert.equal(retryResult.errors[0].message.includes('PRIVATE_DETAIL_NEVER_EXPOSE'), false);

    // Wait for automatic retry after Retry-After: 2 + jitter.
    await page.waitForFunction(async () => true);
    const deadline = Date.now() + 6_000;
    while (rateLimitRequests.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(rateLimitRequests.length, 2);
    const elapsedMs = rateLimitRequests[1].receivedAt - rateLimitRequests[0].receivedAt;
    assert.ok(elapsedMs >= 2_000, `Expected retry delay >= 2000ms, got ${elapsedMs}ms`);
    assert.deepEqual(rateLimitRequests[1].eventIds, [retryResult.eventId]);
    assert.equal(rateLimitRequests[1].rawBody.includes('Bearer secret'), false);
    await page.evaluate(() => globalThis.__spectroRetryClient.destroy());
    await page.close();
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
          const req = indexedDB.open('spectro-browser-outbox-v1', 1);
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
