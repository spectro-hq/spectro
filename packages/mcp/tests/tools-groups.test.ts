import { describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import { executeTool } from '../src/service.js';
import { validateToolOutput } from '../src/schemas.js';
import {
  ENV,
  ENVIRONMENT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  createMockFetch,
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

describe('list_performance_groups tool', () => {
  it('maps filters to one performance GET, preserves units, bounds paths, and emits drill-down links', async () => {
    const longPath = `/${'p'.repeat(700)}${TOKEN}`;
    const group = {
      metric: 'lcp',
      unit: 'ms',
      pagePath: longPath,
      sampleCount: 320,
      affectedSessionCount: 120,
      average: 2410.5,
      p75: 2800,
      p95: 4200,
      goodCount: 210,
      needsImprovementCount: 70,
      poorCount: 40,
      firstSeen: WINDOW.from + 100,
      lastSeen: WINDOW.to - 100,
      latestEventId: uuidv7(1),
      latestRelease: '1.4.2',
    };
    const clsGroup = {
      ...group,
      metric: 'cls',
      unit: 'score',
      pagePath: '/checkout',
      latestEventId: uuidv7(2),
      latestRelease: undefined,
    };
    const mock = createMockFetch(() =>
      jsonResponse({ data: [group, clsGroup], nextCursor: 'perf-page-2' }),
    );
    const result = await executeTool(
      'list_performance_groups',
      {
        ...baseArgs,
        metric: 'lcp',
        release: '1.4.2',
        pagePath: '/checkout',
        userId: 'user_1',
        deviceType: 'desktop',
        limit: 5,
        cursor: 'perf-page-1',
      },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('list_performance_groups', result)).toEqual([]);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.url.pathname).toBe(`/v1/projects/${PROJECT_ID}/performance`);
    expect(Object.fromEntries(mock.requests[0]?.url.searchParams ?? [])).toEqual({
      environment: 'production',
      from: String(WINDOW.from),
      to: String(WINDOW.to),
      metric: 'lcp',
      release: '1.4.2',
      pagePath: '/checkout',
      userId: 'user_1',
      deviceType: 'desktop',
      limit: '5',
      cursor: 'perf-page-1',
    });
    expect(result.nextCursor).toBe('perf-page-2');
    const groups = array(result.groups).map(record);
    expect(groups).toHaveLength(2);
    const first = groups[0];
    const second = groups[1];
    if (first === undefined || second === undefined) throw new Error('missing group');
    expect(first.metric).toBe('lcp');
    expect(first.unit).toBe('ms');
    expect(String(first.pagePath)).not.toContain(TOKEN);
    expect(String(first.pagePath).length).toBeLessThanOrEqual(512);
    expect(first.truncation).toMatchObject({ fields: ['/pagePath'] });
    expect(first.average).toBe(2410.5);
    expect(first.p75).toBe(2800);
    expect(first.p95).toBe(4200);
    expect(first.latestRelease).toBe('1.4.2');
    const firstLinks = array(first.links).map(record);
    expect(firstLinks.map((link) => link.rel)).toEqual(['console_performance', 'console_event']);
    const perfUrl = new URL(String(firstLinks[0]?.url));
    expect(perfUrl.searchParams.get('metric')).toBe('lcp');
    expect(perfUrl.searchParams.get('release')).toBe('1.4.2');
    expect(perfUrl.searchParams.get('userId')).toBe('user_1');
    const eventUrl = new URL(String(firstLinks[1]?.url));
    expect(eventUrl.searchParams.get('type')).toBe('performance');
    expect(eventUrl.searchParams.get('name')).toBe('web_vital_lcp');
    expect(eventUrl.searchParams.get('event')).toBe(uuidv7(1));
    expect(second.unit).toBe('score');
    const secondEventUrl = new URL(String(record(array(second.links)[1]).url));
    expect(secondEventUrl.searchParams.get('name')).toBe('web_vital_cls');
    const topLink = record(array(result.links)[0]);
    expect(topLink.rel).toBe('console_performance');
    expect(new URL(String(topLink.url)).searchParams.get('metric')).toBe('lcp');
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['text_limit']),
    });
  });

  it('rejects invalid filters before fetch and supports empty pages', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    await expect(
      executeTool(
        'list_performance_groups',
        { ...baseArgs, metric: 'bad_metric' },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect(
      executeTool(
        'list_performance_groups',
        { ...baseArgs, query: 'search' },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    expect(mock.requests).toHaveLength(0);
    const result = await executeTool('list_performance_groups', baseArgs, {
      env: ENV,
      fetchImpl: mock.fetchImpl,
    });
    expect(result.groups).toEqual([]);
    expect(result.truncation).toEqual({ truncated: false, reasons: [] });
    expect(mock.requests[0]?.url.searchParams.get('limit')).toBe('10');
  });

  it('trims trailing groups, omits the cursor, and marks budget truncation when output exceeds limits', async () => {
    const groups = Array.from({ length: 25 }, (_, index) => ({
      metric: 'lcp' as const,
      unit: 'ms' as const,
      pagePath: `/${'x'.repeat(500)}${index}`,
      sampleCount: 1,
      affectedSessionCount: 1,
      average: 1,
      p75: 1,
      p95: 1,
      goodCount: 0,
      needsImprovementCount: 0,
      poorCount: 1,
      firstSeen: WINDOW.from,
      lastSeen: WINDOW.to,
      latestEventId: uuidv7(100 + index),
      latestRelease: '1.4.2',
    }));
    const mock = createMockFetch(() =>
      jsonResponse({ data: groups, nextCursor: 'perf-budget-next' }),
    );
    const result = await executeTool(
      'list_performance_groups',
      { ...baseArgs, limit: 25, metric: 'lcp', release: '1.4.2', pagePath: '/checkout' },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('list_performance_groups', result)).toEqual([]);
    const returned = array(result.groups).map(record);
    expect(returned.length).toBeLessThan(25);
    expect(returned.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty('nextCursor');
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['budget_limit']),
      omitted: { items: 25 - returned.length },
      hint: { code: 'reduce_limit' },
    });
  });
});

describe('list_network_groups tool', () => {
  it('maps filters to one network GET, bounds URLs, keeps duration units, and emits links', async () => {
    const longUrl = `https://api.example/${'u'.repeat(800)}?token=hidden`;
    const group = {
      initiator: 'fetch',
      method: 'POST',
      url: longUrl,
      pagePath: `/${'p'.repeat(600)}`,
      requestCount: 140,
      failureCount: 22,
      affectedSessionCount: 19,
      averageDuration: 840,
      p75Duration: 1100,
      p95Duration: 2600,
      status2xxCount: 118,
      status3xxCount: 0,
      status4xxCount: 12,
      status5xxCount: 10,
      transportFailureCount: 0,
      firstSeen: WINDOW.from + 100,
      lastSeen: WINDOW.to - 100,
      latestEventId: uuidv7(1),
      latestStatus: 500,
      latestRelease: '1.4.2',
    };
    const mock = createMockFetch(() => jsonResponse({ data: [group] }));
    const result = await executeTool(
      'list_network_groups',
      {
        ...baseArgs,
        initiator: 'fetch',
        method: 'POST',
        success: false,
        release: '1.4.2',
        pagePath: '/checkout',
        limit: 7,
        cursor: 'network-page-1',
      },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('list_network_groups', result)).toEqual([]);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]?.url.pathname).toBe(`/v1/projects/${PROJECT_ID}/network`);
    expect(Object.fromEntries(mock.requests[0]?.url.searchParams ?? [])).toEqual({
      environment: 'production',
      from: String(WINDOW.from),
      to: String(WINDOW.to),
      initiator: 'fetch',
      method: 'POST',
      success: 'false',
      release: '1.4.2',
      pagePath: '/checkout',
      limit: '7',
      cursor: 'network-page-1',
    });
    expect(result.durationUnit).toBe('ms');
    const groups = array(result.groups).map(record);
    const first = groups[0];
    if (first === undefined) throw new Error('missing group');
    expect(String(first.url).length).toBeLessThanOrEqual(512);
    expect(String(first.pagePath).length).toBeLessThanOrEqual(512);
    expect(first.transportFailureCount).toBe(0);
    expect(first.latestStatus).toBe(500);
    expect(first.truncation).toMatchObject({
      fields: expect.arrayContaining(['/url', '/pagePath']),
    });
    const links = array(first.links).map(record);
    expect(links.map((link) => link.rel)).toEqual(['console_network', 'console_event']);
    const networkUrl = new URL(String(links[0]?.url));
    expect(networkUrl.searchParams.get('initiator')).toBe('fetch');
    expect(networkUrl.searchParams.get('method')).toBe('POST');
    expect(networkUrl.searchParams.get('success')).toBe('false');
    expect(networkUrl.searchParams.get('release')).toBe('1.4.2');
    const eventUrl = new URL(String(links[1]?.url));
    expect(eventUrl.searchParams.get('type')).toBe('network');
    expect(eventUrl.searchParams.get('name')).toBe('fetch_request');
    expect(eventUrl.searchParams.get('event')).toBe(uuidv7(1));
    const topLink = record(array(result.links)[0]);
    expect(topLink.rel).toBe('console_network');
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['text_limit']),
    });
  });

  it('validates method, tag pairs, and empty results', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    await expect(
      executeTool(
        'list_network_groups',
        { ...baseArgs, method: 'post' },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect(
      executeTool(
        'list_network_groups',
        { ...baseArgs, tagValue: 'pro' },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    expect(mock.requests).toHaveLength(0);
    const result = await executeTool('list_network_groups', baseArgs, {
      env: ENV,
      fetchImpl: mock.fetchImpl,
    });
    expect(result.groups).toEqual([]);
    expect(result.durationUnit).toBe('ms');
  });
});
