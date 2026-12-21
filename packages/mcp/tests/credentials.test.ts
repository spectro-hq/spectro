import { describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import { runCli } from '../src/cli.js';
import { ToolError, toErrorDocument } from '../src/errors.js';
import { McpServer } from '../src/mcp.js';
import { validateErrorDocument, validateToolOutput, type ToolName } from '../src/schemas.js';
import { executeTool } from '../src/service.js';
import {
  ENV,
  ENVIRONMENT,
  FINGERPRINT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  createMockFetch,
  customEvent,
  errorEvent,
  eventItem,
  jsonResponse,
  networkEvent,
  pageEvent,
  performanceEvent,
  uuidv7,
} from './helpers.js';

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('expected object');
  return value;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('expected array');
  return value;
}

const baseArgs = {
  projectId: PROJECT_ID,
  environment: ENVIRONMENT,
  from: WINDOW.from,
  to: WINDOW.to,
};

const commonFlags = [
  '--project-id',
  PROJECT_ID,
  '--environment',
  ENVIRONMENT,
  '--from',
  String(WINDOW.from),
  '--to',
  String(WINDOW.to),
];

async function runCliCapture(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    env,
    fetchImpl,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

async function initializeServer(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
): Promise<McpServer> {
  const server = new McpServer({ env, fetchImpl });
  await server.handleLine(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'credential-test', version: '1.0.0' },
      },
    }),
  );
  await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  return server;
}

function errorCodeFromMcp(line: string): unknown {
  const result = record(record(JSON.parse(line)).result);
  expect(result.isError).toBe(true);
  const content = array(result.content);
  const document: unknown = JSON.parse(String(record(content[0]).text));
  expect(validateErrorDocument(document)).toEqual([]);
  return record(record(document).error).code;
}

describe('credential-safe input, cursors, identities, telemetry, and links', () => {
  it('rejects active-token and token-shaped input before any request', async () => {
    const inputs: Array<readonly [ToolName, Record<string, unknown>]> = [
      ['list_issues', { ...baseArgs, query: TOKEN }],
      ['list_issues', { ...baseArgs, pagePath: `/${TOKEN}` }],
      ['list_issues', { ...baseArgs, cursor: TOKEN }],
      ['list_issues', { ...baseArgs, query: `spk_${'B'.repeat(43)}` }],
      ['get_issue_evidence', { ...baseArgs, fingerprint: FINGERPRINT, release: TOKEN }],
      ['get_issue_evidence', { ...baseArgs, fingerprint: FINGERPRINT, occurrenceCursor: TOKEN }],
      ['get_session_timeline', { ...baseArgs, sessionId: TOKEN }],
      ['get_session_timeline', { ...baseArgs, sessionId: 'ses_1', cursor: TOKEN }],
      ['get_release_health', { ...baseArgs, releases: [TOKEN] }],
      ['get_release_health', { ...baseArgs, releases: ['1.0.0'], cursor: TOKEN }],
      ['list_performance_groups', { ...baseArgs, release: TOKEN }],
      ['list_network_groups', { ...baseArgs, pagePath: `/${TOKEN}` }],
    ];
    for (const [tool, args] of inputs) {
      const mock = createMockFetch(() => jsonResponse({ data: [] }));
      // oxlint-disable-next-line no-await-in-loop -- independent credential rejection fixtures.
      const error = await executeTool(tool, args, { env: ENV, fetchImpl: mock.fetchImpl }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(ToolError);
      expect(error).toMatchObject({ code: 'invalid_arguments' });
      expect(mock.requests).toHaveLength(0);
      const document = toErrorDocument(error, TOKEN);
      expect(validateErrorDocument(document)).toEqual([]);
      const serialized = JSON.stringify(document);
      expect(serialized).not.toContain(TOKEN);
      expect(serialized).not.toContain(`spk_${'B'.repeat(43)}`);
    }

    const cliMock = createMockFetch(() => jsonResponse({ data: [] }));
    const cli = await runCliCapture(
      ['list-issues', ...commonFlags, '--query', TOKEN],
      ENV,
      cliMock.fetchImpl,
    );
    expect(cli.code).toBe(2);
    expect(cli.stdout).toBe('');
    expect(cli.stderr).not.toContain(TOKEN);
    const cliDoc: unknown = JSON.parse(cli.stderr.trim());
    expect(validateErrorDocument(cliDoc)).toEqual([]);
    expect(record(record(cliDoc).error).code).toBe('invalid_arguments');
    expect(cliMock.requests).toHaveLength(0);

    const mcpMock = createMockFetch(() => jsonResponse({ data: [] }));
    const server = await initializeServer(ENV, mcpMock.fetchImpl);
    const line = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'list_issues',
          arguments: { ...baseArgs, query: TOKEN },
        },
      }),
    );
    if (line === null) throw new Error('missing response');
    expect(line).not.toContain(TOKEN);
    expect(errorCodeFromMcp(line)).toBe('invalid_arguments');
    expect(mcpMock.requests).toHaveLength(0);
  });

  it.each([
    ['list_issues', {}],
    ['get_issue_evidence', { fingerprint: FINGERPRINT, occurrenceLimit: 1 }],
    ['get_session_timeline', { sessionId: 'ses_1' }],
    ['get_release_health', { releases: ['missing-release'] }],
    ['list_performance_groups', {}],
    ['list_network_groups', {}],
  ] as const)(
    'fails closed without leaking when %s receives a credential in an opaque cursor',
    async (tool, extra) => {
      const mock = createMockFetch((request) => {
        if (request.url.pathname.endsWith('/history')) return jsonResponse({ data: [] });
        return jsonResponse({ data: [], nextCursor: TOKEN });
      });
      const error = await executeTool(
        tool,
        { ...baseArgs, ...extra },
        {
          env: ENV,
          fetchImpl: mock.fetchImpl,
        },
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ToolError);
      expect(error).toMatchObject({ code: 'api_response_invalid' });
      const document = toErrorDocument(error, TOKEN);
      expect(validateErrorDocument(document)).toEqual([]);
      expect(JSON.stringify(document)).not.toContain(TOKEN);
      for (const request of mock.requests) {
        expect(request.url.href).not.toContain(TOKEN);
      }
      expect(mock.requests).toHaveLength(1);
    },
  );

  it('keeps cursor credential failures out of CLI and MCP envelopes', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [], nextCursor: TOKEN }));
    const cli = await runCliCapture(['list-issues', ...commonFlags], ENV, mock.fetchImpl);
    expect(cli.code).toBe(6);
    expect(cli.stdout).toBe('');
    expect(cli.stderr).not.toContain(TOKEN);
    expect(JSON.parse(cli.stderr).error.code).toBe('api_response_invalid');

    const mcpMock = createMockFetch(() => jsonResponse({ data: [], nextCursor: TOKEN }));
    const server = await initializeServer(ENV, mcpMock.fetchImpl);
    const line = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_issues', arguments: baseArgs },
      }),
    );
    if (line === null) throw new Error('missing response');
    expect(line).not.toContain(TOKEN);
    expect(errorCodeFromMcp(line)).toBe('api_response_invalid');
  });

  it('fails closed when upstream identity fields contain credential material', async () => {
    const lowerToken = `spk_${'a'.repeat(43)}`;
    const lowerEnv: NodeJS.ProcessEnv = {
      SPECTRO_API_TOKEN: lowerToken,
      SPECTRO_API_ORIGIN: 'https://api.spectro.test',
    };
    const sessionEvent = errorEvent({ id: uuidv7(1), context: { session: { id: lowerToken } } });
    const sessionMock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: [eventItem(sessionEvent)] })
        : jsonResponse({ data: [] }),
    );
    const sessionError = await executeTool(
      'get_issue_evidence',
      { ...baseArgs, fingerprint: FINGERPRINT },
      { env: lowerEnv, fetchImpl: sessionMock.fetchImpl },
    ).catch((caught: unknown) => caught);
    expect(sessionError).toMatchObject({ code: 'api_response_invalid' });
    expect(JSON.stringify(toErrorDocument(sessionError, lowerToken))).not.toContain(lowerToken);

    const namedEvent = { ...errorEvent({ id: uuidv7(2) }), name: lowerToken };
    const nameMock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: [eventItem(namedEvent)] })
        : jsonResponse({ data: [] }),
    );
    const nameError = await executeTool(
      'get_session_timeline',
      { ...baseArgs, sessionId: 'ses_1' },
      { env: lowerEnv, fetchImpl: nameMock.fetchImpl },
    ).catch((caught: unknown) => caught);
    expect(nameError).toMatchObject({ code: 'api_response_invalid' });
    expect(JSON.stringify(toErrorDocument(nameError, lowerToken))).not.toContain(lowerToken);

    const taggedEvent = errorEvent({
      id: uuidv7(3),
      context: { tags: { [lowerToken]: 'value' } },
    });
    const tagMock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: [eventItem(taggedEvent)] })
        : jsonResponse({ data: [] }),
    );
    const tagError = await executeTool(
      'get_issue_evidence',
      { ...baseArgs, fingerprint: FINGERPRINT },
      { env: lowerEnv, fetchImpl: tagMock.fetchImpl },
    ).catch((caught: unknown) => caught);
    expect(tagError).toMatchObject({ code: 'api_response_invalid' });
    expect(JSON.stringify(toErrorDocument(tagError, lowerToken))).not.toContain(lowerToken);

    const releaseMock = createMockFetch(() =>
      jsonResponse({
        data: [
          {
            release: lowerToken,
            eventCount: 1,
            errorCount: 1,
            affectedSessionCount: 1,
            poorPerformanceCount: 0,
            networkFailureCount: 0,
            firstSeen: WINDOW.from + 1,
            lastSeen: WINDOW.to - 1,
            latestEventId: uuidv7(4),
          },
        ],
      }),
    );
    const releaseError = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: ['missing-release'] },
      { env: lowerEnv, fetchImpl: releaseMock.fetchImpl },
    ).catch((caught: unknown) => caught);
    expect(releaseError).toMatchObject({ code: 'api_response_invalid' });
    expect(JSON.stringify(toErrorDocument(releaseError, lowerToken))).not.toContain(lowerToken);
  });

  it('redacts credentials in group outputs, deep links, CLI JSON/text, and MCP envelopes', async () => {
    const group = {
      initiator: 'fetch',
      method: 'POST',
      url: `https://api.example/${TOKEN}?secret=1`,
      pagePath: `/checkout/${TOKEN}`,
      requestCount: 4,
      failureCount: 1,
      affectedSessionCount: 1,
      averageDuration: 840,
      p75Duration: 1100,
      p95Duration: 2600,
      status2xxCount: 3,
      status3xxCount: 0,
      status4xxCount: 0,
      status5xxCount: 1,
      transportFailureCount: 0,
      firstSeen: WINDOW.from + 100,
      lastSeen: WINDOW.to - 100,
      latestEventId: uuidv7(1),
      latestStatus: 500,
      latestRelease: `1.0.0-${TOKEN}`,
    };
    const makeMock = (): ReturnType<typeof createMockFetch> =>
      createMockFetch(() => jsonResponse({ data: [group] }));
    const input = { ...baseArgs, initiator: 'fetch' };
    const mock = makeMock();
    const result = await executeTool('list_network_groups', input, {
      env: ENV,
      fetchImpl: mock.fetchImpl,
    });
    expect(validateToolOutput('list_network_groups', result)).toEqual([]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).toContain('[REDACTED]');
    const first = record(array(result.groups)[0]);
    expect(first.url).toBe('https://api.example/[REDACTED]?secret=1');
    expect(first.pagePath).toBe('/checkout/[REDACTED]');
    expect(first.latestRelease).toBe('1.0.0-[REDACTED]');
    for (const link of array(first.links)) {
      const url = new URL(String(record(link).url));
      expect(url.href).not.toContain(TOKEN);
      expect(url.href).not.toContain('REDACTED');
      expect(url.searchParams.get('pagePath')).toBeNull();
      expect(url.searchParams.get('release')).toBeNull();
    }
    for (const link of array(result.links)) {
      expect(String(record(link).url)).not.toContain(TOKEN);
    }

    const cliJson = await runCliCapture(
      ['list-network-groups', ...commonFlags, '--initiator', 'fetch'],
      ENV,
      makeMock().fetchImpl,
    );
    expect(cliJson.code).toBe(0);
    expect(cliJson.stdout).not.toContain(TOKEN);
    expect(cliJson.stderr).toBe('');
    expect(validateToolOutput('list_network_groups', JSON.parse(cliJson.stdout))).toEqual([]);

    const cliText = await runCliCapture(
      ['list-network-groups', ...commonFlags, '--initiator', 'fetch', '--format', 'text'],
      ENV,
      makeMock().fetchImpl,
    );
    expect(cliText.code).toBe(0);
    expect(cliText.stdout).not.toContain(TOKEN);
    expect(cliText.stdout).toContain('[REDACTED]');

    const mcpMock = makeMock();
    const server = await initializeServer(ENV, mcpMock.fetchImpl);
    const line = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'list_network_groups', arguments: input },
      }),
    );
    if (line === null) throw new Error('missing response');
    expect(line).not.toContain(TOKEN);
    const mcpResult = record(record(JSON.parse(line)).result);
    expect(mcpResult.isError).toBeUndefined();
    const content = array(mcpResult.content);
    const output: unknown = JSON.parse(String(record(content[0]).text));
    expect(validateToolOutput('list_network_groups', output)).toEqual([]);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    expect(mcpResult.structuredContent).toEqual(output);
  });

  it('redacts release/page paths in performance links and stored telemetry across issue/evidence/timeline tools', async () => {
    const perfGroup = {
      metric: 'lcp',
      unit: 'ms',
      pagePath: `/checkout/${TOKEN}`,
      sampleCount: 2,
      affectedSessionCount: 1,
      average: 2800,
      p75: 3000,
      p95: 4200,
      goodCount: 1,
      needsImprovementCount: 0,
      poorCount: 1,
      firstSeen: WINDOW.from + 100,
      lastSeen: WINDOW.to - 100,
      latestEventId: uuidv7(1),
      latestRelease: `2.0.0-${TOKEN}`,
    };
    const perfMock = createMockFetch(() => jsonResponse({ data: [perfGroup] }));
    const perf = await executeTool('list_performance_groups', baseArgs, {
      env: ENV,
      fetchImpl: perfMock.fetchImpl,
    });
    expect(validateToolOutput('list_performance_groups', perf)).toEqual([]);
    expect(JSON.stringify(perf)).not.toContain(TOKEN);
    const perfOutput = record(array(perf.groups)[0]);
    expect(perfOutput.pagePath).toBe('/checkout/[REDACTED]');
    expect(perfOutput.latestRelease).toBe('2.0.0-[REDACTED]');
    for (const link of array(perfOutput.links)) {
      expect(String(record(link).url)).not.toContain(TOKEN);
      expect(String(record(link).url)).not.toContain('REDACTED');
      expect(new URL(String(record(link).url)).searchParams.get('pagePath')).toBeNull();
      expect(new URL(String(record(link).url)).searchParams.get('release')).toBeNull();
    }

    const issueMock = createMockFetch(() =>
      jsonResponse({
        data: [
          {
            fingerprint: FINGERPRINT,
            name: `Type-${TOKEN}`,
            message: `boom ${TOKEN}`,
            occurrenceCount: 1,
            affectedSessionCount: 1,
            affectedUserCount: 1,
            firstSeen: WINDOW.from + 100,
            lastSeen: WINDOW.to - 100,
            latestEventId: uuidv7(2),
            latestPagePath: `/checkout/${TOKEN}`,
            latestRelease: `1.0.0-${TOKEN}`,
            status: 'open',
          },
        ],
      }),
    );
    const issues = await executeTool('list_issues', baseArgs, {
      env: ENV,
      fetchImpl: issueMock.fetchImpl,
    });
    expect(validateToolOutput('list_issues', issues)).toEqual([]);
    expect(JSON.stringify(issues)).not.toContain(TOKEN);
    expect(JSON.stringify(issues)).toContain('[REDACTED]');
    for (const link of array(record(array(issues.issues)[0]).links)) {
      expect(String(record(link).url)).not.toContain(TOKEN);
    }

    const event = errorEvent({
      id: uuidv7(3),
      sessionId: 'ses_cred',
      release: `1.2.0-${TOKEN}`,
      message: `failed ${TOKEN}`,
      pagePath: `/checkout/${TOKEN}`,
      stack: [
        {
          filename: `https://shop.example/${TOKEN}.js`,
          function: `fn${TOKEN}`,
          line: 1,
          column: 2,
        },
      ],
      context: {
        tags: { plan: `pro-${TOKEN}` },
      },
    });
    const historyRecord = {
      id: '1',
      fingerprint: FINGERPRINT,
      status: 'open',
      action: 'status_change',
      sourceReleaseVersion: `1.2.0-${TOKEN}`,
      changedAt: '2026-12-20T00:00:00.000Z',
    };
    const evidenceMock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: [eventItem(event)] })
        : jsonResponse({ data: [historyRecord] }),
    );
    const evidence = await executeTool(
      'get_issue_evidence',
      { ...baseArgs, fingerprint: FINGERPRINT },
      { env: ENV, fetchImpl: evidenceMock.fetchImpl },
    );
    expect(validateToolOutput('get_issue_evidence', evidence)).toEqual([]);
    expect(JSON.stringify(evidence)).not.toContain(TOKEN);
    expect(JSON.stringify(evidence)).toContain('[REDACTED]');
    expect(evidence.observedReleases).toEqual(['1.2.0-[REDACTED]']);

    const timelineEvent = errorEvent({
      id: uuidv7(4),
      sessionId: 'ses_cred',
      release: `1.3.0-${TOKEN}`,
      message: `timeline ${TOKEN}`,
      pagePath: `/timeline/${TOKEN}`,
      context: { tags: { plan: `pro-${TOKEN}` } },
    });
    const network = networkEvent({
      id: uuidv7(5),
      sessionId: 'ses_cred',
      url: `https://api.example/${TOKEN}`,
      release: `1.3.0-${TOKEN}`,
    });
    const custom = customEvent({
      id: uuidv7(6),
      sessionId: 'ses_cred',
      properties: { note: `custom ${TOKEN}` },
    });
    const page = pageEvent({
      id: uuidv7(7),
      sessionId: 'ses_cred',
      from: `/from/${TOKEN}`,
      to: `/to/${TOKEN}`,
    });
    const performance = performanceEvent({ id: uuidv7(8), sessionId: 'ses_cred' });
    const timelineMock = createMockFetch(() =>
      jsonResponse({
        data: [
          eventItem(custom),
          eventItem(performance),
          eventItem(network),
          eventItem(page),
          eventItem(timelineEvent),
        ],
      }),
    );
    const timeline = await executeTool(
      'get_session_timeline',
      { ...baseArgs, sessionId: 'ses_cred', limit: 20 },
      { env: ENV, fetchImpl: timelineMock.fetchImpl },
    );
    expect(validateToolOutput('get_session_timeline', timeline)).toEqual([]);
    expect(JSON.stringify(timeline)).not.toContain(TOKEN);
    expect(JSON.stringify(timeline)).toContain('[REDACTED]');
    for (const entry of array(timeline.events)) {
      for (const link of array(record(entry).links)) {
        expect(String(record(link).url)).not.toContain(TOKEN);
      }
    }
  });

  it('redacts token-shaped strings in ordinary telemetry while rejecting credential identity', async () => {
    const otherToken = `spk_${'Z'.repeat(43)}`;
    const mock = createMockFetch(() =>
      jsonResponse({
        data: [
          {
            fingerprint: FINGERPRINT,
            message: `other ${otherToken}`,
            occurrenceCount: 1,
            affectedSessionCount: 1,
            affectedUserCount: 1,
            firstSeen: WINDOW.from,
            lastSeen: WINDOW.to,
            latestEventId: uuidv7(1),
            status: 'open',
          },
        ],
      }),
    );
    const result = await executeTool('list_issues', baseArgs, {
      env: ENV,
      fetchImpl: mock.fetchImpl,
    });
    expect(validateToolOutput('list_issues', result)).toEqual([]);
    expect(String(record(array(result.issues)[0]).message)).toBe('other [REDACTED]');
    expect(JSON.stringify(result)).not.toContain(otherToken);
  });
});
