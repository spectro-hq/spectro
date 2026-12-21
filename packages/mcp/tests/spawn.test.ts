import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import { validateErrorDocument, validateToolOutput } from '../src/schemas.js';
import { MAX_MCP_RESPONSE_BYTES, MAX_MCP_RESPONSE_TOKENS, measureUtf8 } from '../src/tokenizer.js';
import {
  CONSOLE_ORIGIN,
  ENVIRONMENT,
  FINGERPRINT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  uuidv7,
} from './helpers.js';

const cliPath = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url));

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('expected object');
  return value;
}

interface TestServer {
  readonly origin: string;
  readonly requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authorization: string | undefined;
  }>;
  close(): Promise<void>;
}

async function startServer(): Promise<TestServer> {
  const requests: Array<{
    readonly method: string;
    readonly url: string;
    readonly authorization: string | undefined;
  }> = [];
  const issue = {
    fingerprint: FINGERPRINT,
    name: 'TypeError',
    message: 'spawn smoke',
    occurrenceCount: 2,
    affectedSessionCount: 1,
    affectedUserCount: 1,
    firstSeen: WINDOW.from + 1,
    lastSeen: WINDOW.to - 1,
    latestEventId: uuidv7(1),
    latestPagePath: '/checkout',
    latestRelease: '1.4.2',
    status: 'open',
  };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    requests.push({
      method: request.method ?? '',
      url: request.url ?? '',
      authorization: request.headers.authorization,
    });
    response.setHeader('content-type', 'application/json');
    if ((request.url ?? '').startsWith(`/v1/projects/${PROJECT_ID}/issues`)) {
      response.end(JSON.stringify({ data: [issue] }));
      return;
    }
    response.end(JSON.stringify({ data: [] }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('unexpected server address');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

interface ProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runProcess(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdin?: string,
): Promise<ProcessResult> {
  return await new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

const servers: TestServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function envFor(origin: string, includeToken = true): NodeJS.ProcessEnv {
  return {
    SPECTRO_API_ORIGIN: origin,
    SPECTRO_CONSOLE_ORIGIN: CONSOLE_ORIGIN,
    ...(includeToken ? { SPECTRO_API_TOKEN: TOKEN } : {}),
  };
}

describe('spawned CLI and stdio MCP server', () => {
  it('runs the built CLI binary against a loopback Product API and emits schema-valid JSON', async () => {
    const server = await startServer();
    servers.push(server);
    const result = await runProcess(
      [
        'list-issues',
        '--project-id',
        PROJECT_ID,
        '--environment',
        ENVIRONMENT,
        '--from',
        String(WINDOW.from),
        '--to',
        String(WINDOW.to),
      ],
      envFor(server.origin),
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.endsWith('\n')).toBe(true);
    expect(result.stdout).not.toContain(TOKEN);
    const output: unknown = JSON.parse(result.stdout);
    expect(validateToolOutput('list_issues', output)).toEqual([]);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.method).toBe('GET');
    expect(server.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('runs the built CLI binary with stable failure exit and structured stderr', async () => {
    const server = await startServer();
    servers.push(server);
    const result = await runProcess(
      [
        'list-issues',
        '--project-id',
        PROJECT_ID,
        '--environment',
        ENVIRONMENT,
        '--from',
        String(WINDOW.from),
        '--to',
        String(WINDOW.to),
      ],
      envFor(server.origin, false),
    );
    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    const document: unknown = JSON.parse(result.stderr.trimEnd());
    expect(validateErrorDocument(document)).toEqual([]);
    expect(record(record(document).error).code).toBe('missing_token');
    expect(server.requests).toHaveLength(0);
  });

  it('bounds oversized ids and streamed request lines in the spawned binary and recovers for later lines', async () => {
    const server = await startServer();
    servers.push(server);
    const overlongLine = 'x'.repeat(300_000);
    const hugeIdLine = JSON.stringify({
      jsonrpc: '2.0',
      id: 'a'.repeat(132_000),
      method: 'ping',
    });
    const input = [
      overlongLine,
      hugeIdLine,
      JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'ping' }),
    ].join('\n');
    const result = await runProcess(['serve'], envFor(server.origin), `${input}\n`);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      const measurement = measureUtf8(line);
      expect(measurement.bytes).toBeLessThanOrEqual(MAX_MCP_RESPONSE_BYTES);
      expect(measurement.tokens).toBeLessThanOrEqual(MAX_MCP_RESPONSE_TOKENS);
      expect(JSON.parse(line)).toBeTruthy();
    }
    expect(JSON.parse(lines[0] ?? 'null')).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(JSON.parse(lines[1] ?? 'null')).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(JSON.parse(lines[2] ?? 'null')).toEqual({
      jsonrpc: '2.0',
      id: 21,
      result: {},
    });
    expect(result.stdout.length).toBeLessThan(500);
  });

  it('completes a real stdio initialize/tools/list/tools/call exchange over newline-delimited JSON-RPC', async () => {
    const server = await startServer();
    servers.push(server);
    const input = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'spawn-test', version: '1.0.0' },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'list_issues',
          arguments: {
            projectId: PROJECT_ID,
            environment: ENVIRONMENT,
            from: WINDOW.from,
            to: WINDOW.to,
          },
        },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    ].join('\n');
    const result = await runProcess(['serve'], envFor(server.origin), `${input}\n`);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).not.toContain(TOKEN);
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      const measurement = measureUtf8(line);
      expect(measurement.bytes).toBeLessThanOrEqual(MAX_MCP_RESPONSE_BYTES);
      expect(measurement.tokens).toBeLessThanOrEqual(MAX_MCP_RESPONSE_TOKENS);
      expect(() => JSON.parse(line)).not.toThrow();
    }
    const responses = lines.map((line) => record(JSON.parse(line)));
    expect(responses.map((response) => response.id)).toEqual([1, 2, 3, 4]);
    expect(record(responses[0]?.result).protocolVersion).toBe('2025-06-18');
    expect(record(responses[0]?.result).serverInfo).toEqual({
      name: 'spectro-mcp',
      version: '0.1.0-private.0',
    });
    const tools = record(responses[1]?.result).tools;
    if (!Array.isArray(tools)) throw new Error('expected tools');
    expect(tools).toHaveLength(6);
    const callResult = record(responses[2]?.result);
    expect(callResult.isError).toBeUndefined();
    const content = callResult.content;
    if (!Array.isArray(content)) throw new Error('expected content');
    const output: unknown = JSON.parse(String(record(content[0]).text));
    expect(validateToolOutput('list_issues', output)).toEqual([]);
    expect(callResult.structuredContent).toEqual(output);
    expect(responses[3]?.result).toEqual({});
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });
});
