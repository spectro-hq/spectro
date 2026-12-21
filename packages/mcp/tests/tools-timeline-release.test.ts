import { describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import { executeTool } from '../src/service.js';
import { validateToolOutput } from '../src/schemas.js';
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_TOKENS, measureUtf8 } from '../src/tokenizer.js';
import {
  ENV,
  ENVIRONMENT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  createMockFetch,
  customEvent,
  errorEvent,
  eventItem,
  interactionEvent,
  jsonResponse,
  networkEvent,
  pageEvent,
  performanceEvent,
  sessionEvent,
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

describe('get_session_timeline tool', () => {
  it('returns one ascending bounded slice with type-specific projections and truncation markers', async () => {
    const longUrl = `https://api.example/${'u'.repeat(700)}`;
    const session = sessionEvent({ id: uuidv7(10), timestamp: WINDOW.from + 1_000_000 });
    const page = pageEvent({
      id: uuidv7(11),
      timestamp: WINDOW.from + 1_100_000,
      from: '/cart',
      to: `/${'t'.repeat(600)}`,
    });
    const interaction = interactionEvent({ id: uuidv7(12), timestamp: WINDOW.from + 1_200_000 });
    const network = networkEvent({
      id: uuidv7(13),
      timestamp: WINDOW.from + 1_300_000,
      status: 500,
      success: false,
      url: longUrl,
    });
    const performance = performanceEvent({
      id: uuidv7(14),
      timestamp: WINDOW.from + 1_400_000,
    });
    const custom = customEvent({
      id: uuidv7(15),
      timestamp: WINDOW.from + 1_500_000,
      properties: {
        step: 'payment',
        leak: TOKEN,
        long_value: 'v'.repeat(400),
        count: 2,
      },
    });
    const error = errorEvent({
      id: uuidv7(16),
      timestamp: WINDOW.from + 1_600_000,
      sessionId: 'ses_timeline',
      stack: [
        { filename: `https://shop.example/assets/${'a'.repeat(600)}.js`, function: 'f0', line: 1 },
        { filename: 'https://shop.example/assets/app.js', function: 'f1', line: 2 },
        { filename: 'https://shop.example/assets/app.js', function: 'f2', line: 3 },
        { filename: 'https://shop.example/assets/app.js', function: 'f3', line: 4 },
        { filename: 'https://shop.example/assets/app.js', function: 'f4', line: 5 },
      ],
    });
    const errorProcessing = {
      symbolication: {
        status: 'symbolicated',
        artifactId: 'art_abc',
        frames: [
          {
            originalFilename: 'src/checkout.ts',
            originalFunction: 'submitOrder',
            originalLineno: 42,
            originalColno: 4,
            mapped: true,
          },
          { mapped: false },
          { mapped: false },
          { mapped: false },
          { mapped: false },
        ],
      },
      errorFingerprint: 'a'.repeat(32),
      fingerprintVersion: 2,
    };
    const tieLater = customEvent({
      id: uuidv7(20),
      timestamp: WINDOW.from + 1_700_000,
      name: 'tie_later',
    });
    const tieEarlier = customEvent({
      id: uuidv7(9),
      timestamp: WINDOW.from + 1_700_000,
      name: 'tie_earlier',
    });
    const apiOrder = [
      eventItem(error, errorProcessing),
      eventItem(tieLater),
      eventItem(custom),
      eventItem(tieEarlier),
      eventItem(performance),
      eventItem(network),
      eventItem(interaction),
      eventItem(page),
      eventItem(session),
    ];
    const mock = createMockFetch(() =>
      jsonResponse({ data: apiOrder, nextCursor: 'older-timeline-page' }),
    );
    const result = await executeTool(
      'get_session_timeline',
      { ...baseArgs, sessionId: 'ses_timeline', limit: 20 },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('get_session_timeline', result)).toEqual([]);
    expect(mock.requests).toHaveLength(1);
    const request = mock.requests[0];
    if (request === undefined) throw new Error('missing request');
    expect(request.url.pathname).toBe(`/v1/projects/${PROJECT_ID}/events`);
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      environment: 'production',
      from: String(WINDOW.from),
      to: String(WINDOW.to),
      sessionId: 'ses_timeline',
      limit: '20',
    });
    expect(result.order).toEqual({ direction: 'ascending', sort: ['timestamp', 'eventId'] });
    expect(result.sessionId).toBe('ses_timeline');
    expect(result.nextOlderCursor).toBe('older-timeline-page');
    const events = array(result.events).map(record);
    expect(events).toHaveLength(9);
    for (let index = 1; index < events.length; index += 1) {
      const previous = events[index - 1];
      const current = events[index];
      if (previous === undefined || current === undefined) throw new Error('missing event');
      const previousTimestamp = Number(previous.timestamp);
      const currentTimestamp = Number(current.timestamp);
      expect(currentTimestamp).toBeGreaterThanOrEqual(previousTimestamp);
      expect(
        currentTimestamp > previousTimestamp || String(previous.eventId) < String(current.eventId),
      ).toBe(true);
    }
    const byType = new Map(events.map((event) => [String(event.type), event]));
    const mainCustom = events.find((event) => event.name === 'checkout_started');
    if (mainCustom === undefined) throw new Error('missing custom event');
    byType.set('custom', mainCustom);
    const sessionOut = byType.get('session');
    if (sessionOut === undefined) throw new Error('missing session event');
    expect(sessionOut.payload).toEqual({ action: 'start' });
    const pageOut = record(byType.get('page')?.payload);
    expect(pageOut.action).toBe('route_change');
    expect(pageOut.from).toBe('/cart');
    expect(String(pageOut.to).length).toBeLessThanOrEqual(384);
    const interactionOut = record(byType.get('interaction')?.payload);
    expect(record(interactionOut.target)).toEqual({
      tag: 'button',
      role: 'button',
      monitorId: 'checkout-submit',
    });
    expect(JSON.stringify(interactionOut)).not.toContain('private-selector');
    expect(JSON.stringify(interactionOut)).not.toContain('private-element-id');
    const networkOut = record(byType.get('network'));
    const networkPayload = record(networkOut.payload);
    expect(String(record(networkPayload.request).url).length).toBeLessThanOrEqual(512);
    expect(networkPayload.response).toEqual({ status: 500 });
    expect(networkPayload.timing).toEqual({ start: 1200, duration: 840 });
    expect(networkOut.truncation).toMatchObject({
      fields: expect.arrayContaining(['/payload/request/url']),
    });
    const performanceOut = record(byType.get('performance'));
    const performancePayload = record(performanceOut.payload);
    expect(performancePayload.rating).toBe('needs_improvement');
    expect(performancePayload.attribution).toEqual({ element: 'h1' });
    expect(performanceOut.truncation).toMatchObject({
      fields: expect.arrayContaining(['/payload/attribution']),
      omittedProperties: 1,
    });
    const customOut = record(byType.get('custom'));
    const customPayload = record(customOut.payload);
    expect(record(customPayload.properties).leak).toBe('[REDACTED]');
    expect(String(record(customPayload.properties).long_value).length).toBeLessThanOrEqual(256);
    expect(customOut.truncation).toMatchObject({
      fields: expect.arrayContaining(['/payload/properties']),
    });
    const errorOut = record(byType.get('error'));
    const errorPayload = record(errorOut.payload);
    expect(errorPayload.message).toContain('Cannot read properties');
    expect(record(errorOut.processing).symbolication).toEqual({
      status: 'symbolicated',
      artifactId: 'art_abc',
    });
    const stack = record(errorPayload.stack);
    expect(stack.totalFrames).toBe(5);
    expect(stack.truncated).toBe(true);
    expect(stack.omittedFrames).toBe(2);
    const errorFrames = array(stack.frames).map(record);
    expect(errorFrames).toHaveLength(3);
    expect(errorFrames[0]).toMatchObject({
      mapped: true,
      original: {
        filename: 'src/checkout.ts',
        function: 'submitOrder',
        line: 42,
        column: 4,
      },
    });
    expect(String(record(errorFrames[0]?.minified).filename).length).toBeLessThanOrEqual(512);
    expect(errorOut.truncation).toMatchObject({
      fields: expect.arrayContaining(['/payload/stack']),
      omittedFrames: 2,
    });
    for (const event of events) {
      const links = array(event.links).map(record);
      expect(links).toHaveLength(1);
      expect(links[0]?.rel).toBe('console_event');
      const url = new URL(String(links[0]?.url));
      expect(url.searchParams.get('event')).toBe(String(event.eventId));
      expect(url.searchParams.get('sessionId')).toBe('ses_timeline');
      expect(url.searchParams.get('type')).toBe(String(event.type));
      expect(url.searchParams.get('name')).toBe(String(event.name));
    }
    const topLink = record(array(result.links)[0]);
    expect(topLink.rel).toBe('console_session');
    expect(new URL(String(topLink.url)).pathname).toBe('/app/sessions/ses_timeline');
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['frame_limit', 'property_limit', 'text_limit']),
      omitted: expect.objectContaining({ frames: expect.any(Number) }),
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it('forwards optional filters and cursors, returns valid empty slices, and enforces the 24h window', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    const result = await executeTool(
      'get_session_timeline',
      {
        ...baseArgs,
        from: WINDOW.from,
        to: WINDOW.from + 24 * 60 * 60 * 1_000,
        sessionId: 'ses_1',
        type: 'error',
        name: 'runtime_error',
        pageId: 'page_1',
        cursor: 'older',
        limit: 5,
      },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(result.events).toEqual([]);
    expect(result).not.toHaveProperty('nextOlderCursor');
    expect(result.truncation).toEqual({ truncated: false, reasons: [] });
    expect(Object.fromEntries(mock.requests[0]?.url.searchParams ?? [])).toEqual({
      environment: 'production',
      from: String(WINDOW.from),
      to: String(WINDOW.from + 24 * 60 * 60 * 1_000),
      type: 'error',
      name: 'runtime_error',
      pageId: 'page_1',
      sessionId: 'ses_1',
      limit: '5',
      cursor: 'older',
    });
    await expect(
      executeTool(
        'get_session_timeline',
        {
          ...baseArgs,
          from: WINDOW.from,
          to: WINDOW.from + 24 * 60 * 60 * 1_000 + 1,
          sessionId: 'ses_1',
        },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_window' });
    expect(mock.requests).toHaveLength(1);
  });

  it('trims oldest events and removes the older cursor when the hard output budget is exceeded', async () => {
    const properties: Record<string, string> = {};
    for (let index = 0; index < 8; index += 1) {
      properties[`key_${index}`] = `${index}`.repeat(256);
    }
    const events = Array.from({ length: 20 }, (_, index) =>
      eventItem(
        customEvent({
          id: uuidv7(100 + index),
          timestamp: WINDOW.from + index * 1_000,
          name: 'bulk_event',
          properties,
        }),
      ),
    );
    const mock = createMockFetch(() =>
      // oxlint-disable-next-line unicorn/no-array-reverse -- reverse a disposable array for API-descending order.
      jsonResponse({ data: events.reverse(), nextCursor: 'older-bulk-page' }),
    );
    const result = await executeTool(
      'get_session_timeline',
      { ...baseArgs, sessionId: 'ses_bulk', limit: 20 },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('get_session_timeline', result)).toEqual([]);
    const returned = array(result.events).map(record);
    expect(returned.length).toBeLessThan(20);
    expect(returned.length).toBeGreaterThan(0);
    expect(result.nextOlderCursor).toBeUndefined();
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['budget_limit']),
      omitted: { items: 20 - returned.length },
      hint: { code: 'narrow_window' },
    });
    const timestamps = returned.map((event) => Number(event.timestamp));
    const sortedTimestamps = [...timestamps];
    // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
    sortedTimestamps.sort((left, right) => left - right);
    expect(timestamps).toEqual(sortedTimestamps);
    expect(Math.min(...timestamps)).toBeGreaterThan(WINDOW.from);
    const finalSerialized = JSON.stringify(result);
    const measurement = measureUtf8(finalSerialized);
    expect(measurement.bytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
    expect(measurement.tokens).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
    expect(record(result.budget)).toMatchObject({
      usedBytes: measurement.bytes,
      usedTokens: measurement.tokens,
    });
  });
});

describe('get_release_health tool', () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- local fixture builder for release tests.
  const releaseRow = (release: string, latestEventId: string) => ({
    release,
    eventCount: 100,
    errorCount: 5,
    affectedSessionCount: 20,
    poorPerformanceCount: 2,
    networkFailureCount: 1,
    firstSeen: WINDOW.from + 100,
    lastSeen: WINDOW.to - 100,
    latestEventId,
  });

  it('scans bounded pages from the beginning, stops when all requested releases are found, and emits drill-down links', async () => {
    const page1 = releaseRow('1.4.2', uuidv7(1));
    const page2 = releaseRow('1.4.1', uuidv7(2));
    const mock = createMockFetch((request) => {
      const cursor = request.url.searchParams.get('cursor');
      if (cursor === null) {
        return jsonResponse({
          data: [releaseRow('other', uuidv7(3)), page1],
          nextCursor: 'release-p2',
        });
      }
      if (cursor === 'release-p2') {
        return jsonResponse({ data: [page2], nextCursor: 'unused-next' });
      }
      throw new Error(`unexpected cursor ${cursor}`);
    });
    const result = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: ['1.4.2', '1.4.1'] },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('get_release_health', result)).toEqual([]);
    expect(mock.requests).toHaveLength(2);
    expect(mock.requests[0]?.url.searchParams.get('limit')).toBe('50');
    expect(mock.requests[0]?.url.searchParams.has('cursor')).toBe(false);
    expect(mock.requests[1]?.url.searchParams.get('cursor')).toBe('release-p2');
    expect(result.scan).toEqual({
      startedFromBeginning: true,
      status: 'all_requested_found',
      pagesScanned: 2,
      releasesScanned: 3,
    });
    const releases = array(result.releases).map(record);
    expect(releases).toHaveLength(2);
    expect(releases[0]).toMatchObject({
      requestedRelease: '1.4.2',
      status: 'found',
      health: { release: '1.4.2', eventCount: 100 },
    });
    expect(array(releases[0]?.links).map((link) => record(link).rel)).toEqual([
      'console_issues',
      'console_performance',
      'console_network',
    ]);
    for (const link of array(releases[0]?.links)) {
      const url = new URL(String(record(link).url));
      expect(url.searchParams.get('release')).toBe('1.4.2');
    }
    expect(result.units).toEqual({
      eventCount: 'events',
      errorCount: 'error_events',
      affectedSessionCount: 'sessions',
      poorPerformanceCount: 'poor_performance_events',
      networkFailureCount: 'network_failure_events',
      timestamps: 'ms',
    });
    expect(record(array(result.links)[0]).rel).toBe('console_releases');
  });

  it('reports not_found_in_window only after an exhaustive from-start scan', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [releaseRow('other', uuidv7(1))] }));
    const result = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: ['9.9.9'] },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(result.scan).toEqual({
      startedFromBeginning: true,
      status: 'complete',
      pagesScanned: 1,
      releasesScanned: 1,
    });
    expect(result.releases).toEqual([{ requestedRelease: '9.9.9', status: 'not_found_in_window' }]);
  });

  it('distinguishes a page-limit scan from no data and resumes from the returned cursor without claiming absence', async () => {
    const mock = createMockFetch((_request, index) =>
      jsonResponse({
        data: [releaseRow(`other-${index}`, uuidv7(index + 1))],
        nextCursor: `release-cursor-${index + 1}`,
      }),
    );
    const result = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: ['9.9.9'] },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('get_release_health', result)).toEqual([]);
    expect(mock.requests).toHaveLength(10);
    expect(result.scan).toEqual({
      startedFromBeginning: true,
      status: 'page_limit_reached',
      pagesScanned: 10,
      releasesScanned: 10,
      nextCursor: 'release-cursor-10',
    });
    expect(result.releases).toEqual([
      { requestedRelease: '9.9.9', status: 'not_found_scan_incomplete' },
    ]);

    const resumeMock = createMockFetch(() =>
      jsonResponse({ data: [releaseRow('other-resume', uuidv7(30))] }),
    );
    const resume = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: ['9.9.9'], cursor: 'release-cursor-10' },
      { env: ENV, fetchImpl: resumeMock.fetchImpl },
    );
    expect(validateToolOutput('get_release_health', resume)).toEqual([]);
    expect(resumeMock.requests[0]?.url.searchParams.get('cursor')).toBe('release-cursor-10');
    expect(resume.scan).toEqual({
      startedFromBeginning: false,
      status: 'complete',
      pagesScanned: 1,
      releasesScanned: 1,
    });
    expect(resume.releases).toEqual([
      { requestedRelease: '9.9.9', status: 'not_found_scan_incomplete' },
    ]);
  });

  it('reports all_requested_found on the tenth page even when a next cursor exists, and preserves input order', async () => {
    const target = releaseRow('1.4.2', uuidv7(40));
    const mock = createMockFetch((_request, index) =>
      jsonResponse({
        data: index === 9 ? [target] : [releaseRow(`other-${index}`, uuidv7(index + 50))],
        nextCursor: `cursor-${index + 1}`,
      }),
    );
    const result = await executeTool(
      'get_release_health',
      { ...baseArgs, releases: ['1.4.2'] },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(mock.requests).toHaveLength(10);
    expect(result.scan).toEqual({
      startedFromBeginning: true,
      status: 'all_requested_found',
      pagesScanned: 10,
      releasesScanned: 10,
    });
    expect(array(result.releases)[0]).toMatchObject({
      requestedRelease: '1.4.2',
      status: 'found',
    });
  });

  it('rejects zero, three, duplicate, or unknown-property release selections before fetching', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    await expect(
      executeTool(
        'get_release_health',
        { ...baseArgs, releases: [] },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect(
      executeTool(
        'get_release_health',
        { ...baseArgs, releases: ['1', '2', '3'] },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect(
      executeTool(
        'get_release_health',
        { ...baseArgs, releases: ['1', '1'] },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect(
      executeTool(
        'get_release_health',
        { ...baseArgs, releases: ['1'], token: TOKEN },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    expect(mock.requests).toHaveLength(0);
  });
});
