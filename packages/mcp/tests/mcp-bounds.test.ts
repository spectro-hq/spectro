import { PassThrough, Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import {
  MAX_MCP_ID_BYTES,
  MAX_MCP_REQUEST_LINE_BYTES,
  McpServer,
  runMcpStdio,
  serializeMcpResponse,
} from '../src/mcp.js';
import {
  MAX_MCP_RESPONSE_BYTES,
  MAX_MCP_RESPONSE_TOKENS,
  measureUtf8,
  withinMcpResponseBudget,
} from '../src/tokenizer.js';
import {
  ENV,
  ENVIRONMENT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  createMockFetch,
  jsonResponse,
} from './helpers.js';

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('expected object');
  return value;
}

function expectBoundedLine(line: string): void {
  const measurement = measureUtf8(line);
  expect(measurement.bytes).toBeLessThanOrEqual(MAX_MCP_RESPONSE_BYTES);
  expect(measurement.tokens).toBeLessThanOrEqual(MAX_MCP_RESPONSE_TOKENS);
  expect(withinMcpResponseBudget(measurement)).toBe(true);
  expect(line).not.toContain('\n');
}

const baseCallArguments = {
  projectId: PROJECT_ID,
  environment: ENVIRONMENT,
  from: WINDOW.from,
  to: WINDOW.to,
};

describe('MCP JSON-RPC id and response bounds', () => {
  it('rejects oversized ids for every method with a small id:null error under the hard cap', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    const server = new McpServer({ env: ENV, fetchImpl: mock.fetchImpl });
    const hugeId = 'a'.repeat(132_000);
    const requests = [
      {
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'bounds-test', version: '1.0.0' },
        },
      },
      { method: 'ping' },
      { method: 'tools/list' },
      {
        method: 'tools/call',
        params: { name: 'list_issues', arguments: baseCallArguments },
      },
    ];
    for (const request of requests) {
      // oxlint-disable-next-line no-await-in-loop -- exercise every method with the same oversized id.
      const line = await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: hugeId, ...request }),
      );
      expect(line).not.toBeNull();
      if (line === null) continue;
      expectBoundedLine(line);
      expect(line.length).toBeLessThan(300);
      const response = record(JSON.parse(line));
      expect(response.id).toBeNull();
      expect(response.error).toEqual({ code: -32600, message: 'Invalid Request' });
      expect(line).not.toContain(hugeId);
    }
    expect(mock.requests).toHaveLength(0);
  });

  it('accepts ids up to the serialized byte boundary and rejects unsafe ids or credential-shaped ids', async () => {
    expect(MAX_MCP_ID_BYTES).toBe(128);
    const server = new McpServer({ env: ENV });
    const maxId = 'a'.repeat(126); // 128 bytes including JSON quotes
    const accepted = await server.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: maxId, method: 'ping' }),
    );
    if (accepted === null) throw new Error('missing response');
    expectBoundedLine(accepted);
    expect(record(JSON.parse(accepted))).toEqual({
      jsonrpc: '2.0',
      id: maxId,
      result: {},
    });

    const rejectedIds: unknown[] = ['a'.repeat(127), { nested: 'x' }, ['x'], true, TOKEN];
    for (const rejectedId of rejectedIds) {
      // oxlint-disable-next-line no-await-in-loop -- independent unsafe id values.
      const line = await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: rejectedId, method: 'ping' }),
      );
      if (line === null) throw new Error('missing response');
      expectBoundedLine(line);
      const response = record(JSON.parse(line));
      expect(response.id).toBeNull();
      expect(response.error).toEqual({ code: -32600, message: 'Invalid Request' });
      expect(line).not.toContain(TOKEN);
    }

    const nullId = await server.handleLine('{"jsonrpc":"2.0","id":null,"method":"ping"}');
    if (nullId === null) throw new Error('missing response');
    expect(record(JSON.parse(nullId))).toEqual({ jsonrpc: '2.0', id: null, result: {} });
  });

  it('applies the hard cap to every serialized response and falls back safely', async () => {
    const server = new McpServer({ env: ENV });
    const hugeResponse = serializeMcpResponse(
      {
        jsonrpc: '2.0',
        id: 7,
        result: { data: 'x'.repeat(200_000) },
      },
      TOKEN,
    );
    expectBoundedLine(hugeResponse);
    expect(hugeResponse.length).toBeLessThan(300);
    expect(record(JSON.parse(hugeResponse))).toEqual({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32603, message: 'Internal error' },
    });

    const hugeIdFallback = serializeMcpResponse(
      {
        jsonrpc: '2.0',
        id: 'z'.repeat(200_000),
        result: { data: 'x'.repeat(200_000) },
      },
      TOKEN,
    );
    expectBoundedLine(hugeIdFallback);
    expect(record(JSON.parse(hugeIdFallback)).id).toBeNull();

    const tokenFallback = serializeMcpResponse(
      {
        jsonrpc: '2.0',
        id: 8,
        result: { text: `leaked ${TOKEN}` },
      },
      TOKEN,
    );
    expectBoundedLine(tokenFallback);
    expect(tokenFallback).not.toContain(TOKEN);
    expect(record(record(JSON.parse(tokenFallback)).error).code).toBe(-32603);

    const overlongLine = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'ping',
        padding: 'p'.repeat(MAX_MCP_REQUEST_LINE_BYTES + 100),
      }),
    );
    if (overlongLine === null) throw new Error('missing response');
    expectBoundedLine(overlongLine);
    expect(overlongLine.length).toBeLessThan(300);
    expect(record(JSON.parse(overlongLine))).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
  });

  it('bounds oversized streamed input lines and recovers for subsequent valid lines', async () => {
    let stdout = '';
    const input = new PassThrough();
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        stdout += chunk.toString('utf8');
        callback();
      },
    });
    const running = runMcpStdio({
      env: ENV,
      input,
      output,
      fetchImpl: createMockFetch(() => jsonResponse({ data: [] })).fetchImpl,
    });
    const firstChunk = 'x'.repeat(MAX_MCP_REQUEST_LINE_BYTES + 100);
    input.write(firstChunk.slice(0, 150_000));
    input.write(firstChunk.slice(150_000));
    input.write('\n');
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' })}\r\n`);
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }));
    input.end('\n');
    await running;

    const lines = stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    for (const line of lines) expectBoundedLine(line);
    expect(record(JSON.parse(lines[0] ?? 'null'))).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(record(JSON.parse(lines[1] ?? 'null'))).toEqual({
      jsonrpc: '2.0',
      id: 11,
      result: {},
    });
    expect(record(record(JSON.parse(lines[2] ?? 'null')).result).tools).toHaveLength(6);
    expect(stdout.length).toBeLessThan(100_000);
    expect(stdout).not.toContain('x'.repeat(1_000));
  });
});
