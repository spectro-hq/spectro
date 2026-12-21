import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import { McpServer, boundToolCallResult } from '../src/mcp.js';
import { isRecord } from '../src/bounds.js';
import { validateErrorDocument, validateToolOutput } from '../src/schemas.js';
import {
  MAX_MCP_RESPONSE_BYTES,
  MAX_MCP_RESPONSE_TOKENS,
  measureUtf8,
  withinMcpResponseBudget,
} from '../src/tokenizer.js';
import {
  ENV,
  ENVIRONMENT,
  FINGERPRINT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  createMockFetch,
  errorResponse,
  jsonResponse,
  uuidv7,
} from './helpers.js';

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('expected object');
  return value;
}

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
  status: 'open',
};

function requestLine(id: number | string, method: string, params?: unknown): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });
}

async function createInitializedServer(
  protocolVersion = '2025-06-18',
  env: NodeJS.ProcessEnv = ENV,
  fetchImpl?: typeof fetch,
): Promise<{ readonly server: McpServer; readonly initialize: Record<string, unknown> }> {
  const server = new McpServer({
    env,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  const raw = await server.handleLine(
    requestLine(1, 'initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    }),
  );
  if (raw === null) throw new Error('missing initialize response');
  const response: unknown = JSON.parse(raw);
  const initializedNotification = await server.handleLine(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  );
  expect(initializedNotification).toBeNull();
  if (!isRecord(response)) throw new Error('expected response object');
  return { server, initialize: response };
}

describe('stdio JSON-RPC MCP protocol', () => {
  it('handles initialize handshake, notifications, ping, and protocol errors', async () => {
    const { server, initialize } = await createInitializedServer('2025-06-18');
    expect(initialize.jsonrpc).toBe('2.0');
    expect(initialize.id).toBe(1);
    const result = record(initialize.result);
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(result.serverInfo).toEqual({ name: 'spectro-mcp', version: '0.1.0-private.0' });
    await expect(server.handleLine('')).resolves.toBeNull();
    await expect(server.handleLine('not json')).resolves.toBe(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      }),
    );
    await expect(server.handleLine('[]')).resolves.toBe(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      }),
    );
    await expect(server.handleLine('{"jsonrpc":"2.0","id":2,"method":"ping"}')).resolves.toBe(
      JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} }),
    );
    const unknownMethod = JSON.parse(
      (await server.handleLine('{"jsonrpc":"2.0","id":"m1","method":"unknown/method"}')) ?? 'null',
    ) as unknown;
    expect(unknownMethod).toEqual({
      jsonrpc: '2.0',
      id: 'm1',
      error: { code: -32601, message: 'Method not found' },
    });
    const notification = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: 1 },
      }),
    );
    expect(notification).toBeNull();

    const older = await createInitializedServer('2025-03-26');
    expect(record(older.initialize.result).protocolVersion).toBe('2025-03-26');
    const unsupported = await createInitializedServer('1999-01-01');
    expect(record(unsupported.initialize.result).protocolVersion).toBe('2025-06-18');
  });

  it('publishes exactly six read-only tools with standalone offline input schemas', async () => {
    const { server } = await createInitializedServer();
    const raw = await server.handleLine(requestLine(2, 'tools/list'));
    if (raw === null) throw new Error('missing tools/list response');
    const response = JSON.parse(raw) as unknown;
    if (!isRecord(response)) throw new Error('expected object');
    const result = record(response.result);
    const tools = result.tools;
    if (!Array.isArray(tools)) throw new Error('expected tools array');
    expect(tools.map((tool) => record(tool).name)).toEqual([
      'list_issues',
      'get_issue_evidence',
      'get_session_timeline',
      'get_release_health',
      'list_performance_groups',
      'list_network_groups',
    ]);
    for (const tool of tools) {
      const entry = record(tool);
      expect(typeof entry.description).toBe('string');
      expect(entry.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      });
      const schema = record(entry.inputSchema);
      const serialized = JSON.stringify(schema);
      expect(serialized).not.toContain('https://spectro.dev/schemas/mcp/v1/');
      expect(serialized).not.toContain('common.schema.json');
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      const validate = ajv.compile(schema);
      const minimal = {
        projectId: PROJECT_ID,
        environment: ENVIRONMENT,
        from: WINDOW.from,
        to: WINDOW.to,
        ...(entry.name === 'get_issue_evidence' ? { fingerprint: FINGERPRINT } : {}),
        ...(entry.name === 'get_session_timeline' ? { sessionId: 'ses_1' } : {}),
        ...(entry.name === 'get_release_health' ? { releases: ['1.4.2'] } : {}),
      };
      expect(validate(minimal)).toBe(true);
      expect(validate({ ...minimal, token: TOKEN })).toBe(false);
    }
    expect(raw).not.toContain(TOKEN);
  });

  it('calls tools with validated output text, structuredContent, and bounded final JSON-RPC lines', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [issue], nextCursor: 'next-page' }));
    const { server } = await createInitializedServer('2025-06-18', ENV, mock.fetchImpl);
    const line = await server.handleLine(
      requestLine(3, 'tools/call', {
        name: 'list_issues',
        arguments: {
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
        },
      }),
    );
    if (line === null) throw new Error('missing response');
    const measurement = measureUtf8(line);
    expect(measurement.bytes).toBeLessThanOrEqual(MAX_MCP_RESPONSE_BYTES);
    expect(measurement.tokens).toBeLessThanOrEqual(MAX_MCP_RESPONSE_TOKENS);
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain('\n');
    const response = record(JSON.parse(line));
    expect(response.jsonrpc).toBe('2.0');
    expect(response.id).toBe(3);
    const result = record(response.result);
    expect(result.isError).toBeUndefined();
    const content = result.content;
    if (!Array.isArray(content)) throw new Error('expected content array');
    const textEntry = record(content[0]);
    expect(textEntry.type).toBe('text');
    const text = String(textEntry.text);
    const output: unknown = JSON.parse(text);
    expect(validateToolOutput('list_issues', output)).toEqual([]);
    expect(result.structuredContent).toEqual(output);
    expect(JSON.stringify(result.structuredContent)).toBe(text);

    const older = await createInitializedServer('2025-03-26', ENV, mock.fetchImpl);
    const olderLine = await older.server.handleLine(
      requestLine(4, 'tools/call', {
        name: 'list_issues',
        arguments: {
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
        },
      }),
    );
    if (olderLine === null) throw new Error('missing response');
    const olderResult = record(record(JSON.parse(olderLine)).result);
    expect(olderResult).not.toHaveProperty('structuredContent');
    const olderContent = olderResult.content;
    if (!Array.isArray(olderContent)) throw new Error('expected content array');
    expect(
      validateToolOutput('list_issues', JSON.parse(String(record(olderContent[0]).text))),
    ).toEqual([]);
  });

  it('returns structured isError tool results for validation, auth, and upstream failures', async () => {
    const mock = createMockFetch(() => errorResponse(403, 'forbidden'));
    const { server } = await createInitializedServer('2025-06-18', ENV, mock.fetchImpl);
    const invalidArguments = await server.handleLine(
      requestLine(5, 'tools/call', {
        name: 'list_issues',
        arguments: {
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
          token: TOKEN,
        },
      }),
    );
    if (invalidArguments === null) throw new Error('missing response');
    expect(invalidArguments).not.toContain(TOKEN);
    const invalidResponse = record(JSON.parse(invalidArguments));
    const invalidResult = record(invalidResponse.result);
    expect(invalidResult.isError).toBe(true);
    const invalidErrorDoc: unknown = JSON.parse(
      String(record(Array.isArray(invalidResult.content) ? invalidResult.content[0] : {}).text),
    );
    expect(validateErrorDocument(invalidErrorDoc)).toEqual([]);
    expect(record(record(invalidErrorDoc).error).code).toBe('invalid_arguments');
    expect(mock.requests).toHaveLength(0);

    const forbidden = await server.handleLine(
      requestLine(6, 'tools/call', {
        name: 'list_issues',
        arguments: {
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
        },
      }),
    );
    if (forbidden === null) throw new Error('missing response');
    const forbiddenResult = record(record(JSON.parse(forbidden)).result);
    expect(forbiddenResult.isError).toBe(true);
    const forbiddenDoc: unknown = JSON.parse(
      String(record(Array.isArray(forbiddenResult.content) ? forbiddenResult.content[0] : {}).text),
    );
    expect(record(record(forbiddenDoc).error).code).toBe('forbidden');
    expect(forbidden).not.toContain('upstream-private-message-should-not-leak');
    expect(forbidden).not.toContain(TOKEN);

    const missingToken = await createInitializedServer('2025-06-18', {
      SPECTRO_API_ORIGIN: 'https://api.spectro.test',
    });
    const missingLine = await missingToken.server.handleLine(
      requestLine(7, 'tools/call', {
        name: 'list_issues',
        arguments: {
          projectId: PROJECT_ID,
          environment: ENVIRONMENT,
          from: WINDOW.from,
          to: WINDOW.to,
        },
      }),
    );
    if (missingLine === null) throw new Error('missing response');
    const missingResult = record(record(JSON.parse(missingLine)).result);
    const missingContent = missingResult.content;
    if (!Array.isArray(missingContent)) throw new Error('expected content');
    const missingDoc: unknown = JSON.parse(String(record(missingContent[0]).text));
    expect(record(record(missingDoc).error).code).toBe('missing_token');
  });

  it('uses JSON-RPC errors for unknown tools and invalid params', async () => {
    const { server } = await createInitializedServer();
    const unknownTool = await server.handleLine(
      requestLine(8, 'tools/call', { name: 'list_release_health', arguments: {} }),
    );
    expect(JSON.parse(unknownTool ?? 'null')).toEqual({
      jsonrpc: '2.0',
      id: 8,
      error: { code: -32602, message: 'Unknown tool' },
    });
    const invalidParams = await server.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {} }),
    );
    expect(JSON.parse(invalidParams ?? 'null')).toEqual({
      jsonrpc: '2.0',
      id: 9,
      error: { code: -32602, message: 'Invalid params' },
    });
    const nonObjectArguments = await server.handleLine(
      requestLine(10, 'tools/call', { name: 'list_issues', arguments: [] }),
    );
    if (nonObjectArguments === null) throw new Error('missing response');
    const nonObjectResult = record(record(JSON.parse(nonObjectArguments)).result);
    expect(nonObjectResult.isError).toBe(true);
  });

  it('bounds duplicate text/structuredContent wrapping and degrades safely to a small error line', () => {
    const small = { message: 'small' };
    const withStructured = boundToolCallResult(1, small, true);
    const parsed = record(JSON.parse(withStructured));
    expect(record(record(parsed.result).structuredContent)).toEqual(small);
    const withoutStructured = boundToolCallResult(1, small, false);
    expect(record(JSON.parse(withoutStructured)).result).not.toHaveProperty('structuredContent');

    const hugeText = `"${'"'.repeat(70_000)}"`;
    const huge = { blob: hugeText };
    const degraded = boundToolCallResult(2, huge, true, TOKEN);
    const measurement = measureUtf8(degraded);
    expect(withinMcpResponseBudget(measurement)).toBe(true);
    const degradedResponse = record(JSON.parse(degraded));
    const degradedResult = record(degradedResponse.result);
    expect(degradedResult.isError).toBe(true);
    const errorDoc: unknown = JSON.parse(
      String(record(Array.isArray(degradedResult.content) ? degradedResult.content[0] : {}).text),
    );
    expect(record(record(errorDoc).error).code).toBe('output_budget_exceeded');
    expect(validateErrorDocument(errorDoc)).toEqual([]);
    expect(degraded).not.toContain(TOKEN);

    const structuredOverBudgetOnly = boundToolCallResult(3, { text: 'x'.repeat(70_000) }, true);
    const structuredFallback = record(JSON.parse(structuredOverBudgetOnly));
    const fallbackResult = record(structuredFallback.result);
    expect(fallbackResult.isError).not.toBe(true);
    expect(fallbackResult).toHaveProperty('content');
    expect(fallbackResult).not.toHaveProperty('structuredContent');
    expect(withinMcpResponseBudget(measureUtf8(structuredOverBudgetOnly))).toBe(true);
  });
});
