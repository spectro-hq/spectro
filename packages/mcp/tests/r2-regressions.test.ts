import { describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import { validateToolOutput } from '../src/schemas.js';
import { executeTool } from '../src/service.js';
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_TOKENS, measureUtf8 } from '../src/tokenizer.js';
import {
  ENV,
  ENVIRONMENT,
  FINGERPRINT,
  PROJECT_ID,
  TOKEN,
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

const baseArgs = {
  projectId: PROJECT_ID,
  environment: ENVIRONMENT,
  from: WINDOW.from,
  to: WINDOW.to,
};

describe('R2 correctness regressions', () => {
  it('preserves exact multibyte release identities in release-health output and decoded links', async () => {
    const multibytePrefix = '界'.repeat(43); // 129 UTF-8 bytes, 43 code points
    const releaseA = `${multibytePrefix}A`;
    const releaseB = `${multibytePrefix}B`;
    expect(Buffer.byteLength(releaseA, 'utf8')).toBeGreaterThan(128);
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- local fixture builder.
    const row = (release: string, index: number) => ({
      release,
      eventCount: 100 + index,
      errorCount: 5,
      affectedSessionCount: 20,
      poorPerformanceCount: 2,
      networkFailureCount: 1,
      firstSeen: WINDOW.from + 100,
      lastSeen: WINDOW.to - 100,
      latestEventId: uuidv7(index + 1),
    });
    const mock = createMockFetch(() =>
      jsonResponse({ data: [row(releaseA, 1), row(releaseB, 2)] }),
    );
    const result = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: [releaseA, releaseB] },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('get_release_health', result)).toEqual([]);
    const releases = array(result.releases).map(record);
    expect(releases.map((entry) => entry.requestedRelease)).toEqual([releaseA, releaseB]);
    expect(releases.map((entry) => record(entry.health).release)).toEqual([releaseA, releaseB]);
    expect(releases[0]?.requestedRelease).not.toBe(releases[1]?.requestedRelease);
    for (const [index, release] of [releaseA, releaseB].entries()) {
      const entry = releases[index];
      if (entry === undefined) throw new Error('missing release result');
      expect(entry.status).toBe('found');
      const links = array(entry.links).map(record);
      expect(links.map((link) => link.rel)).toEqual([
        'console_issues',
        'console_performance',
        'console_network',
      ]);
      for (const link of links) {
        const url = new URL(String(link.url));
        expect(url.href.length).toBeLessThanOrEqual(2048);
        expect(url.searchParams.get('release')).toBe(release);
      }
    }
    expect(result.truncation).toEqual({ truncated: false, reasons: [] });

    const missing = `${multibytePrefix}Z`;
    const missingMock = createMockFetch(() =>
      jsonResponse({ data: [row(releaseA, 1), row(releaseB, 2)] }),
    );
    const missingResult = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: [missing] },
      { env: ENV, fetchImpl: missingMock.fetchImpl },
    );
    expect(missingResult.releases).toEqual([
      { requestedRelease: missing, status: 'not_found_in_window' },
    ]);
  });

  it('separates display bounds from exact safe link filters for long, token, and multibyte paths/releases', async () => {
    const longPath = `/${'p'.repeat(600)}`; // >512 encoded bytes display cap
    const multibyteRelease = `${'界'.repeat(43)}A`;

    const assertPerformanceLinks = (
      result: Record<string, unknown>,
      options: {
        readonly expectedPagePath: string | null;
        readonly expectedRelease: string | null;
        readonly forbid?: string;
      },
    ): void => {
      const group = record(array(result.groups)[0]);
      const links = array(group.links).map(record);
      expect(links.map((link) => link.rel)).toEqual(['console_performance', 'console_event']);
      for (const link of links) {
        const url = new URL(String(link.url));
        expect(url.href.length).toBeLessThanOrEqual(2048);
        expect(url.searchParams.get('pagePath')).toBe(options.expectedPagePath);
        expect(url.searchParams.get('release')).toBe(options.expectedRelease);
        expect(url.href).not.toContain('REDACTED');
        expect(url.href).not.toContain(TOKEN);
        expect(options.forbid === undefined || !url.href.includes(options.forbid)).toBe(true);
      }
    };
    const assertNetworkLinks = (
      result: Record<string, unknown>,
      options: {
        readonly expectedPagePath: string | null;
        readonly expectedRelease: string | null;
        readonly forbid?: string;
      },
    ): void => {
      const group = record(array(result.groups)[0]);
      const links = array(group.links).map(record);
      expect(links.map((link) => link.rel)).toEqual(['console_network', 'console_event']);
      for (const link of links) {
        const url = new URL(String(link.url));
        expect(url.href.length).toBeLessThanOrEqual(2048);
        expect(url.searchParams.get('pagePath')).toBe(options.expectedPagePath);
        expect(url.searchParams.get('release')).toBe(options.expectedRelease);
        expect(url.href).not.toContain('REDACTED');
        expect(url.href).not.toContain(TOKEN);
        expect(options.forbid === undefined || !url.href.includes(options.forbid)).toBe(true);
      }
    };

    // oxlint-disable-next-line unicorn/consistent-function-scoping -- local fixture builder.
    const performanceGroup = (pagePath: string, latestRelease: string) => ({
      metric: 'lcp',
      unit: 'ms',
      pagePath,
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
      latestRelease,
    });
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- local fixture builder.
    const networkGroup = (pagePath: string, latestRelease: string) => ({
      initiator: 'fetch',
      method: 'GET',
      url: 'https://api.example/orders',
      pagePath,
      requestCount: 2,
      failureCount: 1,
      affectedSessionCount: 1,
      averageDuration: 100,
      p75Duration: 120,
      p95Duration: 200,
      status2xxCount: 1,
      status3xxCount: 0,
      status4xxCount: 0,
      status5xxCount: 1,
      transportFailureCount: 0,
      firstSeen: WINDOW.from + 100,
      lastSeen: WINDOW.to - 100,
      latestEventId: uuidv7(1),
      latestStatus: 500,
      latestRelease,
    });

    // >512-byte page path: display is bounded, filters use the exact original.
    {
      const mock = createMockFetch(() =>
        jsonResponse({ data: [performanceGroup(longPath, '1.4.2')] }),
      );
      const result = await executeTool('list_performance_groups', baseArgs, {
        env: ENV,
        fetchImpl: mock.fetchImpl,
      });
      expect(validateToolOutput('list_performance_groups', result)).toEqual([]);
      const group = record(array(result.groups)[0]);
      expect(String(group.pagePath).length).toBeLessThanOrEqual(512);
      expect(group.pagePath).not.toBe(longPath);
      expect(group.truncation).toMatchObject({ fields: expect.arrayContaining(['/pagePath']) });
      assertPerformanceLinks(result, {
        expectedPagePath: longPath,
        expectedRelease: '1.4.2',
      });

      const networkMock = createMockFetch(() =>
        jsonResponse({ data: [networkGroup(longPath, '1.4.2')] }),
      );
      const networkResult = await executeTool('list_network_groups', baseArgs, {
        env: ENV,
        fetchImpl: networkMock.fetchImpl,
      });
      expect(validateToolOutput('list_network_groups', networkResult)).toEqual([]);
      expect(String(record(array(networkResult.groups)[0]).pagePath).length).toBeLessThanOrEqual(
        512,
      );
      assertNetworkLinks(networkResult, {
        expectedPagePath: longPath,
        expectedRelease: '1.4.2',
      });
    }

    // Token-bearing display values are redacted, but links omit those filters entirely.
    {
      const tokenPath = `/checkout/${TOKEN}`;
      const tokenRelease = `1.0.0-${TOKEN}`;
      const mock = createMockFetch(() =>
        jsonResponse({ data: [performanceGroup(tokenPath, tokenRelease)] }),
      );
      const result = await executeTool('list_performance_groups', baseArgs, {
        env: ENV,
        fetchImpl: mock.fetchImpl,
      });
      expect(validateToolOutput('list_performance_groups', result)).toEqual([]);
      const group = record(array(result.groups)[0]);
      expect(group.pagePath).toBe('/checkout/[REDACTED]');
      expect(group.latestRelease).toBe('1.0.0-[REDACTED]');
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      assertPerformanceLinks(result, {
        expectedPagePath: null,
        expectedRelease: null,
        forbid: TOKEN,
      });

      const networkMock = createMockFetch(() =>
        jsonResponse({ data: [networkGroup(tokenPath, tokenRelease)] }),
      );
      const networkResult = await executeTool('list_network_groups', baseArgs, {
        env: ENV,
        fetchImpl: networkMock.fetchImpl,
      });
      expect(validateToolOutput('list_network_groups', networkResult)).toEqual([]);
      expect(JSON.stringify(networkResult)).not.toContain(TOKEN);
      assertNetworkLinks(networkResult, {
        expectedPagePath: null,
        expectedRelease: null,
        forbid: TOKEN,
      });
    }

    // Multibyte releases: display may be bounded, link filters preserve the exact identity.
    {
      const mock = createMockFetch(() =>
        jsonResponse({ data: [performanceGroup('/checkout', multibyteRelease)] }),
      );
      const result = await executeTool('list_performance_groups', baseArgs, {
        env: ENV,
        fetchImpl: mock.fetchImpl,
      });
      expect(validateToolOutput('list_performance_groups', result)).toEqual([]);
      assertPerformanceLinks(result, {
        expectedPagePath: '/checkout',
        expectedRelease: multibyteRelease,
      });

      const networkMock = createMockFetch(() =>
        jsonResponse({ data: [networkGroup('/checkout', multibyteRelease)] }),
      );
      const networkResult = await executeTool('list_network_groups', baseArgs, {
        env: ENV,
        fetchImpl: networkMock.fetchImpl,
      });
      expect(validateToolOutput('list_network_groups', networkResult)).toEqual([]);
      assertNetworkLinks(networkResult, {
        expectedPagePath: '/checkout',
        expectedRelease: multibyteRelease,
      });
    }

    // Over-budget exact filters are omitted whole, never truncated to a prefix.
    {
      const hugePath = `/${'x'.repeat(1_900)}`;
      const mock = createMockFetch(() =>
        jsonResponse({ data: [performanceGroup(hugePath, multibyteRelease)] }),
      );
      const result = await executeTool('list_performance_groups', baseArgs, {
        env: ENV,
        fetchImpl: mock.fetchImpl,
      });
      expect(validateToolOutput('list_performance_groups', result)).toEqual([]);
      const links = array(record(array(result.groups)[0]).links).map(record);
      for (const link of links) {
        const url = new URL(String(link.url));
        expect(url.href.length).toBeLessThanOrEqual(2048);
        const pagePath = url.searchParams.get('pagePath');
        const release = url.searchParams.get('release');
        expect(pagePath === null || pagePath === hugePath).toBe(true);
        expect(release === null || release === multibyteRelease).toBe(true);
        expect(pagePath).not.toBe(`/${'x'.repeat(512)}`);
      }
    }
  });

  it.each(['resolved', 'ignored'] as const)(
    'preserves original %s lifecycle status when budget trimming removes all history records',
    async (terminalStatus) => {
      const frames = Array.from({ length: 12 }, (_, index) => ({
        filename: `https://shop.example/${'f'.repeat(500)}${index}.js`,
        function: `fn${'g'.repeat(250)}`,
        line: 1,
        column: 2,
      }));
      const events = Array.from({ length: 3 }, (_, index) => {
        const event = errorEvent({
          id: uuidv7(100 + index),
          timestamp: WINDOW.to - index * 1_000,
          sessionId: `ses_${'s'.repeat(100)}`,
          message: `message ${'m'.repeat(500)} ${index}`,
          pagePath: `/${'p'.repeat(500)}`,
          stack: frames,
          context: {
            tags: {
              plan: `pro-${'a'.repeat(90)}`,
              region: `eu-${'b'.repeat(90)}`,
              tier: `gold-${'c'.repeat(90)}`,
              channel: `web-${'d'.repeat(90)}`,
            },
          },
        });
        return eventItem(event, {
          errorFingerprint: FINGERPRINT,
          fingerprintVersion: 2,
          symbolication: { status: 'not_applicable' },
        });
      });
      const updatedAt = '2026-12-20T01:02:03.000Z';
      const history = Array.from({ length: 20 }, (_, index) => ({
        id: String(index + 1),
        fingerprint: FINGERPRINT,
        ...(index === 0
          ? { previousStatus: 'open' }
          : { previousStatus: terminalStatus === 'resolved' ? 'resolved' : 'ignored' }),
        status:
          index === 0
            ? terminalStatus
            : index === 1
              ? 'open'
              : index % 2 === 0
                ? 'open'
                : terminalStatus,
        action: 'status_change',
        actorId: `usr_${'a'.repeat(120)}`,
        sourceEventId: uuidv7(1_000 + index),
        sourceAdmittedAt: WINDOW.from + index,
        sourceReleaseVersion: `1.4.2-${'r'.repeat(120)}`,
        changedAt:
          index === 0 ? updatedAt : `2026-12-19T${String(index).padStart(2, '0')}:00:00.000Z`,
      }));
      const mock = createMockFetch((request) =>
        request.url.pathname.endsWith('/events')
          ? jsonResponse({ data: events })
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
      expect(array(result.lifecycleHistory)).toHaveLength(0);
      expect(result.lifecycle).toEqual({ status: terminalStatus, updatedAt });
      expect(result.lifecycleHistoryComplete).toBe(false);
      expect(result.evidenceFound).toBe(true);
      expect(array(result.occurrences).length).toBeGreaterThan(0);
      expect(array(result.occurrences).length).toBeLessThanOrEqual(3);
      expect(result.truncation).toMatchObject({
        truncated: true,
        reasons: expect.arrayContaining(['budget_limit', 'history_limit']),
        omitted: { historyRecords: 20 },
      });
      const measurement = measureUtf8(JSON.stringify(result));
      expect(measurement.bytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
      expect(measurement.tokens).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
    },
  );
});
