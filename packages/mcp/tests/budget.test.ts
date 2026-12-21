import { describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import { executeTool } from '../src/service.js';
import { validateToolOutput } from '../src/schemas.js';
import {
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_TOKENS,
  TOKENIZER_ID,
  measureUtf8,
} from '../src/tokenizer.js';
import {
  ENV,
  ENVIRONMENT,
  FINGERPRINT,
  PROJECT_ID,
  WINDOW,
  createMockFetch,
  errorEvent,
  eventItem,
  jsonResponse,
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

function expectSelfConsistentBudget(result: Record<string, unknown>): void {
  const serialized = JSON.stringify(result);
  const measurement = measureUtf8(serialized);
  expect(measurement.bytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  expect(measurement.tokens).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
  expect(result.budget).toEqual({
    tokenizer: TOKENIZER_ID,
    maxBytes: MAX_OUTPUT_BYTES,
    usedBytes: measurement.bytes,
    maxTokens: MAX_OUTPUT_TOKENS,
    usedTokens: measurement.tokens,
  });
}

const baseArgs = {
  projectId: PROJECT_ID,
  environment: ENVIRONMENT,
  from: WINDOW.from,
  to: WINDOW.to,
};

describe('hard output budget and deterministic serialization', () => {
  it('trims trailing list_issues rows, drops the cursor, and marks budget truncation', async () => {
    const issues = Array.from({ length: 20 }, (_, index) => ({
      fingerprint: index.toString(16).padStart(32, '0'),
      name: `Name${'n'.repeat(200)}${index}`,
      message: `Message${'m'.repeat(600)}${index}`,
      occurrenceCount: 10,
      affectedSessionCount: 5,
      affectedUserCount: 2,
      firstSeen: WINDOW.from + index,
      lastSeen: WINDOW.to - index,
      latestEventId: uuidv7(index + 1),
      latestPagePath: `/${'p'.repeat(700)}${index}`,
      latestRelease: '1.4.2',
      status: 'open',
    }));
    const mock = createMockFetch(() =>
      jsonResponse({ data: issues, nextCursor: 'should-be-omitted' }),
    );
    const result = await executeTool(
      'list_issues',
      { ...baseArgs, limit: 20 },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('list_issues', result)).toEqual([]);
    const rows = array(result.issues);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(20);
    expect(result).not.toHaveProperty('nextCursor');
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['budget_limit', 'text_limit']),
      omitted: { items: 20 - rows.length },
      hint: { code: 'reduce_limit' },
    });
    expectSelfConsistentBudget(result);
  });

  it('trims evidence history before occurrences and keeps lifecycle/evidence existence valid', async () => {
    const frames = Array.from({ length: 12 }, () => ({
      filename: `https://shop.example/${'f'.repeat(520)}.js`,
      function: `fn${'g'.repeat(260)}`,
      line: 1,
      column: 2,
    }));
    const symbolicated = frames.map(() => ({
      originalFilename: `src/${'o'.repeat(520)}.ts`,
      originalFunction: `orig${'h'.repeat(260)}`,
      originalLineno: 1,
      originalColno: 2,
      mapped: true,
    }));
    const events = Array.from({ length: 3 }, (_, index) => {
      const event = errorEvent({
        id: uuidv7(100 + index),
        timestamp: WINDOW.to - index * 1_000,
        sessionId: `ses_${index}`,
        release: '1.4.2',
        message: `message ${'m'.repeat(600)} ${index}`,
        stack: frames,
        pagePath: `/${'p'.repeat(700)}`,
        context: {
          tags: {
            alpha: 'a'.repeat(200),
            beta: 'b'.repeat(200),
            gamma: 'c'.repeat(200),
            delta: 'd'.repeat(200),
          },
        },
      });
      return eventItem(event, {
        errorFingerprint: FINGERPRINT,
        fingerprintVersion: 2,
        symbolication: { status: 'symbolicated', artifactId: 'art_abc', frames: symbolicated },
      });
    });
    const history = Array.from({ length: 20 }, (_, index) => ({
      id: String(index + 1),
      fingerprint: FINGERPRINT,
      previousStatus: 'open',
      status: index === 0 ? 'resolved' : 'open',
      actorId: `usr_${'a'.repeat(120)}${index}`,
      action: 'status_change',
      changedAt: `2026-12-20T${String(index).padStart(2, '0')}:00:00.000Z`,
    }));
    const mock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: events, nextCursor: 'older-occurrence' })
        : jsonResponse({ data: history }),
    );
    const result = await executeTool(
      'get_issue_evidence',
      {
        ...baseArgs,
        fingerprint: FINGERPRINT,
        occurrenceLimit: 3,
        frameLimit: 12,
        historyLimit: 20,
      },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('get_issue_evidence', result)).toEqual([]);
    expectSelfConsistentBudget(result);
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['budget_limit']),
    });
    expect(result.evidenceFound).toBe(true);
    expect(result.lifecycle).toBeDefined();
    expect(array(result.lifecycleHistory).length).toBeLessThan(20);
    expect(result.nextOccurrenceCursor ?? null).toBe(
      array(result.occurrences).length < 3 ? null : 'older-occurrence',
    );
    const omitted = record(result.truncation).omitted;
    expect(record(omitted).historyRecords).toBeGreaterThan(0);
    for (const occurrence of array(result.occurrences).map(record)) {
      expect(array(record(occurrence.stack).frames).length).toBeLessThanOrEqual(12);
    }
  });

  it('produces byte-identical output for identical stored evidence and query', async () => {
    const responseBody = {
      data: [
        {
          fingerprint: FINGERPRINT,
          message: 'deterministic',
          occurrenceCount: 1,
          affectedSessionCount: 1,
          affectedUserCount: 1,
          firstSeen: WINDOW.from,
          lastSeen: WINDOW.to,
          latestEventId: uuidv7(1),
          status: 'open',
        },
      ],
    };
    const runOnce = async (): Promise<string> => {
      const mock = createMockFetch(() => jsonResponse(responseBody));
      const result = await executeTool('list_issues', baseArgs, {
        env: ENV,
        fetchImpl: mock.fetchImpl,
        now: () => 1_700_000_000_000,
      });
      return JSON.stringify(result);
    };
    const first = await runOnce();
    const second = await runOnce();
    expect(first).toBe(second);
    expect(first).not.toContain('retrievedAt');
  });
});
