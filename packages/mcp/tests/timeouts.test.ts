import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { executeTool } from '../src/service.js';
import { validateToolOutput } from '../src/schemas.js';
import { ENVIRONMENT, PROJECT_ID, TOKEN, WINDOW, uuidv7 } from './helpers.js';

const baseArgs = {
  projectId: PROJECT_ID,
  environment: ENVIRONMENT,
  from: WINDOW.from,
  to: WINDOW.to,
};

type ServerMode = 'fast' | 'stalled-success' | 'stalled-error' | 'slow-pages';

interface TestServer {
  readonly origin: string;
  mode: ServerMode;
  readonly requests: string[];
  readonly stalledResponses: {
    closed: boolean;
    closedBeforeCompletion: boolean;
    completed: boolean;
  }[];
  close(): Promise<void>;
}

const servers: TestServer[] = [];

function releaseRow(release: string) {
  return {
    release,
    eventCount: 1,
    errorCount: 1,
    affectedSessionCount: 1,
    poorPerformanceCount: 0,
    networkFailureCount: 0,
    firstSeen: WINDOW.from + 1,
    lastSeen: WINDOW.to - 1,
    latestEventId: uuidv7(1),
  };
}

async function startServer(initialMode: ServerMode): Promise<TestServer> {
  const requests: string[] = [];
  const stalledResponses: TestServer['stalledResponses'] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const state: { mode: ServerMode } = { mode: initialMode };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = request.url ?? '';
    requests.push(url);
    if (state.mode === 'fast') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [] }));
      return;
    }
    if (state.mode === 'stalled-success') {
      const record = { closed: false, closedBeforeCompletion: false, completed: false };
      stalledResponses.push(record);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      response.write('{"data":');
      const timer = setTimeout(() => {
        timers.delete(timer);
        record.completed = true;
        response.end('[]}');
      }, 600);
      timers.add(timer);
      response.on('close', () => {
        clearTimeout(timer);
        timers.delete(timer);
        record.closed = true;
        record.closedBeforeCompletion = !record.completed;
      });
      return;
    }
    if (state.mode === 'stalled-error') {
      const record = { closed: false, closedBeforeCompletion: false, completed: false };
      stalledResponses.push(record);
      response.writeHead(403, { 'content-type': 'application/json' });
      response.flushHeaders();
      response.write('{"error":');
      const timer = setTimeout(() => {
        timers.delete(timer);
        record.completed = true;
        response.end('{"code":"forbidden","message":"denied"}}');
      }, 600);
      timers.add(timer);
      response.on('close', () => {
        clearTimeout(timer);
        timers.delete(timer);
        record.closed = true;
        record.closedBeforeCompletion = !record.completed;
      });
      return;
    }
    if (url.includes('/releases')) {
      const pageNumber = requests.filter((entry) => entry.includes('/releases')).length;
      if (pageNumber === 1) {
        const body = JSON.stringify({
          data: [releaseRow('other-release')],
          nextCursor: 'release-page-2',
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.flushHeaders();
        response.write(body.slice(0, 20));
        const timer = setTimeout(() => {
          timers.delete(timer);
          response.end(body.slice(20));
        }, 80);
        timers.add(timer);
        return;
      }
      const record = { closed: false, closedBeforeCompletion: false, completed: false };
      stalledResponses.push(record);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.flushHeaders();
      response.write('{"data":');
      const timer = setTimeout(() => {
        timers.delete(timer);
        record.completed = true;
        response.end('[]}');
      }, 1_000);
      timers.add(timer);
      response.on('close', () => {
        clearTimeout(timer);
        timers.delete(timer);
        record.closed = true;
        record.closedBeforeCompletion = !record.completed;
      });
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('unexpected address');
  const handle: TestServer = {
    origin: `http://127.0.0.1:${address.port}`,
    get mode() {
      return state.mode;
    },
    set mode(value: ServerMode) {
      state.mode = value;
    },
    requests,
    stalledResponses,
    close: async () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
  return handle;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('Product API timeout enforcement through response bodies', () => {
  it('aborts stalled success and error bodies promptly, maps both to api_timeout, and keeps later tools usable', async () => {
    const server = await startServer('stalled-success');
    servers.push(server);
    const env: NodeJS.ProcessEnv = {
      SPECTRO_API_TOKEN: TOKEN,
      SPECTRO_API_ORIGIN: server.origin,
    };
    const options = {
      env,
      requestTimeoutMs: 100,
      toolTimeoutMs: 150,
    };

    const successStarted = Date.now();
    await expect(executeTool('list_issues', baseArgs, options)).rejects.toMatchObject({
      code: 'api_timeout',
      retryable: true,
    });
    const successElapsed = Date.now() - successStarted;
    expect(successElapsed).toBeLessThan(450);
    await vi.waitFor(
      () => {
        expect(server.stalledResponses[0]?.closedBeforeCompletion).toBe(true);
      },
      { interval: 10, timeout: 400 },
    );

    server.mode = 'stalled-error';
    const errorStarted = Date.now();
    await expect(executeTool('list_issues', baseArgs, options)).rejects.toMatchObject({
      code: 'api_timeout',
      retryable: true,
    });
    const errorElapsed = Date.now() - errorStarted;
    expect(errorElapsed).toBeLessThan(450);
    await vi.waitFor(
      () => {
        expect(server.stalledResponses[1]?.closedBeforeCompletion).toBe(true);
      },
      { interval: 10, timeout: 400 },
    );

    server.mode = 'fast';
    const subsequent = await executeTool('list_issues', baseArgs, options);
    expect(validateToolOutput('list_issues', subsequent)).toEqual([]);
    expect(server.requests).toHaveLength(3);
  });

  it('shares the tool deadline across multi-page release scans', async () => {
    const server = await startServer('slow-pages');
    servers.push(server);
    const env: NodeJS.ProcessEnv = {
      SPECTRO_API_TOKEN: TOKEN,
      SPECTRO_API_ORIGIN: server.origin,
    };
    const started = Date.now();
    await expect(
      executeTool(
        'get_release_health',
        { ...baseArgs, releases: ['missing-release'] },
        { env, requestTimeoutMs: 5_000, toolTimeoutMs: 150 },
      ),
    ).rejects.toMatchObject({ code: 'api_timeout', retryable: true });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(500);
    expect(server.requests).toHaveLength(2);
    expect(server.requests.some((url) => url.includes('release-page-2'))).toBe(true);
    await vi.waitFor(
      () => {
        expect(server.stalledResponses[0]?.closedBeforeCompletion).toBe(true);
      },
      { interval: 10, timeout: 400 },
    );

    server.mode = 'fast';
    const subsequent = await executeTool('list_issues', baseArgs, {
      env,
      requestTimeoutMs: 5_000,
      toolTimeoutMs: 150,
    });
    expect(validateToolOutput('list_issues', subsequent)).toEqual([]);
  });
});
