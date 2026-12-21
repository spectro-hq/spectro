import { describe, expect, it } from 'vitest';

import { isRecord } from '../src/bounds.js';
import { executeTool } from '../src/service.js';
import { validateToolOutput } from '../src/schemas.js';
import {
  ENV,
  ENVIRONMENT,
  FINGERPRINT,
  PROJECT_ID,
  TOKEN,
  WINDOW,
  createMockFetch,
  errorEvent,
  errorResponse,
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

describe('list_issues tool', () => {
  it('maps strict filters to one GET, bounds/redacts evidence, and emits reliable deep links', async () => {
    const longMessage = `prefix ${TOKEN} \u001b[31m\u202E ${'m'.repeat(600)}`;
    const issueA = {
      fingerprint: FINGERPRINT,
      name: `Type${'N'.repeat(200)}`,
      message: longMessage,
      occurrenceCount: 42,
      affectedSessionCount: 17,
      affectedUserCount: 9,
      firstSeen: WINDOW.from + 1_000,
      lastSeen: WINDOW.to - 1_000,
      latestEventId: uuidv7(1),
      latestPagePath: `/${'p'.repeat(700)}`,
      latestRelease: '1.4.2',
      status: 'open',
      statusUpdatedAt: '2026-12-20T00:00:00.000Z',
    };
    const issueB = {
      ...issueA,
      fingerprint: 'f'.repeat(32),
      name: 'ResolvedError',
      message: 'resolved',
      occurrenceCount: 1,
      status: 'resolved',
      latestPagePath: undefined,
      latestRelease: undefined,
      statusUpdatedAt: undefined,
    };
    const mock = createMockFetch(() =>
      jsonResponse({ data: [issueA, issueB], nextCursor: 'issue-page-2' }),
    );
    const args = {
      ...baseArgs,
      status: 'open',
      name: 'runtime_error',
      release: '1.4.2',
      query: 'checkout',
      pagePath: '/checkout',
      userId: 'user_1',
      anonymousId: 'anon_1',
      traceId: 'trace_1',
      tagKey: 'plan',
      tagValue: 'pro',
      browserName: 'Chrome',
      osName: 'macOS',
      deviceType: 'mobile',
      limit: 3,
      cursor: 'issue-page-1',
    };
    const result = await executeTool('list_issues', args, {
      env: ENV,
      fetchImpl: mock.fetchImpl,
    });
    expect(validateToolOutput('list_issues', result)).toEqual([]);
    expect(mock.requests).toHaveLength(1);
    const request = mock.requests[0];
    if (request === undefined) throw new Error('missing request');
    expect(request.url.origin).toBe('https://api.spectro.test');
    expect(request.url.pathname).toBe(`/v1/projects/${PROJECT_ID}/issues`);
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
      environment: 'production',
      from: String(WINDOW.from),
      to: String(WINDOW.to),
      status: 'open',
      name: 'runtime_error',
      release: '1.4.2',
      userId: 'user_1',
      anonymousId: 'anon_1',
      pagePath: '/checkout',
      traceId: 'trace_1',
      tagKey: 'plan',
      tagValue: 'pro',
      browserName: 'Chrome',
      osName: 'macOS',
      deviceType: 'mobile',
      query: 'checkout',
      limit: '3',
      cursor: 'issue-page-1',
    });
    expect(result.contractVersion).toBe('spectro-mcp/v1');
    expect(result.tool).toBe('list_issues');
    expect(result.evidenceTrust).toBe('untrusted_telemetry');
    expect(result.nextCursor).toBe('issue-page-2');
    const issues = array(result.issues).map(record);
    expect(issues).toHaveLength(2);
    const first = issues[0];
    if (first === undefined) throw new Error('missing issue');
    expect(first.fingerprint).toBe(FINGERPRINT);
    expect(String(first.message)).not.toContain(TOKEN);
    expect(String(first.message)).toContain('[REDACTED]');
    expect(String(first.message)).toContain('\uFFFD[31m\uFFFD');
    expect(String(first.message).length).toBeLessThanOrEqual(384);
    expect(String(first.name).length).toBeLessThanOrEqual(128);
    expect(String(first.latestPagePath).length).toBeLessThanOrEqual(512);
    expect(first.truncation).toMatchObject({
      fields: expect.arrayContaining(['/message', '/name', '/latestPagePath']),
    });
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['text_limit']),
    });
    expect(issues[1]).not.toHaveProperty('latestPagePath');
    expect(issues[1]).not.toHaveProperty('statusUpdatedAt');
    const topLink = record(array(result.links)[0]);
    expect(topLink.rel).toBe('console_issues');
    const topUrl = new URL(String(topLink.url));
    expect(topUrl.origin).toBe('https://console.spectro.test');
    expect(topUrl.pathname).toBe('/app/issues');
    expect(topUrl.searchParams.get('project')).toBe(PROJECT_ID);
    expect(topUrl.searchParams.get('environment')).toBe(ENVIRONMENT);
    expect(topUrl.searchParams.get('status')).toBe('open');
    expect(topUrl.searchParams.get('name')).toBe('runtime_error');
    expect(topUrl.searchParams.get('release')).toBe('1.4.2');
    expect(topUrl.searchParams.get('query')).toBe('checkout');
    expect(topUrl.searchParams.get('tagKey')).toBe('plan');
    expect(topUrl.searchParams.get('tagValue')).toBe('pro');
    expect(topUrl.searchParams.get('deviceType')).toBe('mobile');
    expect(String(topLink.url)).not.toContain(TOKEN);
    const itemLink = record(array(first.links)[0]);
    expect(itemLink.rel).toBe('console_issue');
    expect(new URL(String(itemLink.url)).searchParams.get('issue')).toBe(FINGERPRINT);
    expect(result.budget).toMatchObject({
      tokenizer: 'spectro-mcp-tokens/v2',
      maxBytes: 32768,
      maxTokens: 16000,
    });
  });

  it('returns valid empty results and defaults limit to 10', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    const result = await executeTool('list_issues', baseArgs, {
      env: ENV,
      fetchImpl: mock.fetchImpl,
    });
    expect(result.issues).toEqual([]);
    expect(result).not.toHaveProperty('nextCursor');
    expect(mock.requests[0]?.url.searchParams.get('limit')).toBe('10');
  });

  it('rejects unknown arguments and invalid windows before any request', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    await expect(
      executeTool(
        'list_issues',
        { ...baseArgs, token: TOKEN },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    await expect(
      executeTool(
        'list_issues',
        { ...baseArgs, from: 100, to: 99 },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_window' });
    await expect(
      executeTool(
        'list_issues',
        { ...baseArgs, to: baseArgs.from + 31 * 24 * 60 * 60 * 1_000 + 1 },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_window' });
    await expect(
      executeTool(
        'list_issues',
        { ...baseArgs, tagKey: 'plan' },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    expect(mock.requests).toHaveLength(0);

    const accepted = createMockFetch(() => jsonResponse({ data: [] }));
    await executeTool(
      'list_issues',
      { ...baseArgs, to: baseArgs.from + 31 * 24 * 60 * 60 * 1_000 },
      { env: ENV, fetchImpl: accepted.fetchImpl },
    );
    expect(accepted.requests).toHaveLength(1);
  });

  it('fails with missing/invalid token or configuration before fetching', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    await expect(
      executeTool('list_issues', baseArgs, {
        env: { SPECTRO_API_ORIGIN: 'https://api.spectro.test' },
        fetchImpl: mock.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'missing_token' });
    await expect(
      executeTool('list_issues', baseArgs, {
        env: { SPECTRO_API_ORIGIN: 'https://api.spectro.test', SPECTRO_API_TOKEN: 'bad' },
        fetchImpl: mock.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'invalid_token' });
    await expect(
      executeTool('list_issues', baseArgs, {
        env: { SPECTRO_API_TOKEN: TOKEN },
        fetchImpl: mock.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'configuration_invalid' });
    await expect(
      executeTool('list_issues', baseArgs, {
        env: { ...ENV, SPECTRO_API_ORIGIN: 'http://remote.example' },
        fetchImpl: mock.fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'configuration_invalid' });
    expect(mock.requests).toHaveLength(0);
  });

  it('maps a cursor-rejected API response to invalid_cursor', async () => {
    const mock = createMockFetch(() =>
      errorResponse(400, 'invalid_query', {
        issues: [{ path: 'cursor', message: 'must be a valid issue cursor' }],
      }),
    );
    await expect(
      executeTool(
        'list_issues',
        { ...baseArgs, cursor: 'bad' },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_cursor' });
  });
});

describe('get_issue_evidence tool', () => {
  it('merges symbolicated frames, derives lifecycle/evidenceFound, and projects bounded context', async () => {
    const eventId = uuidv7(1);
    const frameEvent = errorEvent({
      id: eventId,
      timestamp: WINDOW.to - 10_000,
      sessionId: 'ses_error',
      release: '1.4.2',
      message: `Checkout failed ${TOKEN}`,
      pagePath: '/checkout',
      stack: [
        {
          filename: 'https://shop.example/assets/app.js',
          function: 'r',
          line: 1,
          column: 48210,
          inApp: true,
        },
        { filename: 'https://shop.example/assets/app.js', function: 'o', line: 1, column: 2 },
        { filename: 'https://shop.example/assets/app.js', function: 'p', line: 1, column: 3 },
      ],
      context: {
        user: {
          id: 'user_1',
          anonymousId: 'anon_1',
          traits: { email: 'private@example.test' },
        },
        page: {
          id: 'page_2',
          url: 'https://shop.example/checkout?secret=1',
          path: '/checkout',
          title: 'Private title',
          referrer: 'https://private.example',
        },
        tags: { plan: 'pro', region: 'eu', env: 'prod', tier: 'gold', extra: 'dropped' },
      },
    });
    const processing = {
      version: 2,
      envelopeSentAt: frameEvent.timestamp + 10,
      admittedAt: frameEvent.timestamp + 20,
      processedAt: frameEvent.timestamp + 100,
      errorFingerprint: FINGERPRINT,
      fingerprintVersion: 2,
      symbolication: {
        status: 'partial',
        artifactId: 'art_abc',
        frames: [
          {
            originalFilename: 'src/checkout/totals.ts',
            originalFunction: 'calculateTotal',
            originalLineno: 42,
            originalColno: 8,
            inApp: true,
            mapped: true,
          },
          {
            originalFilename: 'src/checkout/row.ts',
            originalFunction: 'renderRow',
            originalLineno: 10,
            originalColno: 2,
            mapped: false,
          },
          { mapped: false },
        ],
      },
    };
    const secondEvent = errorEvent({
      id: uuidv7(2),
      timestamp: WINDOW.to - 20_000,
      sessionId: 'ses_second',
      release: '1.4.1',
    });
    const mock = createMockFetch((request) => {
      if (request.url.pathname.endsWith('/events')) {
        return jsonResponse({
          data: [eventItem(frameEvent, processing), eventItem(secondEvent)],
          nextCursor: 'older-occurrence',
        });
      }
      return jsonResponse({
        data: [
          {
            id: '2',
            fingerprint: FINGERPRINT,
            previousStatus: 'open',
            status: 'resolved',
            actorId: 'usr_owner',
            action: 'status_change',
            changedAt: '2026-12-20T01:00:00.000Z',
          },
          {
            id: '1',
            fingerprint: FINGERPRINT,
            status: 'open',
            action: 'status_change',
            changedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
      });
    });
    const args = {
      ...baseArgs,
      fingerprint: FINGERPRINT,
      release: '1.4.2',
      occurrenceLimit: 2,
      frameLimit: 2,
      historyLimit: 5,
    };
    const result = await executeTool('get_issue_evidence', args, {
      env: ENV,
      fetchImpl: mock.fetchImpl,
    });
    expect(validateToolOutput('get_issue_evidence', result)).toEqual([]);
    expect(mock.requests).toHaveLength(2);
    const eventsRequest = mock.requests[0];
    const historyRequest = mock.requests[1];
    if (eventsRequest === undefined || historyRequest === undefined) throw new Error('missing');
    expect(eventsRequest.url.pathname).toBe(`/v1/projects/${PROJECT_ID}/events`);
    expect(Object.fromEntries(eventsRequest.url.searchParams)).toEqual({
      environment: 'production',
      from: String(WINDOW.from),
      to: String(WINDOW.to),
      type: 'error',
      fingerprint: FINGERPRINT,
      release: '1.4.2',
      limit: '2',
    });
    expect(historyRequest.url.pathname).toBe(
      `/v1/projects/${PROJECT_ID}/issues/${FINGERPRINT}/history`,
    );
    expect(Object.fromEntries(historyRequest.url.searchParams)).toEqual({
      environment: 'production',
      limit: '5',
    });
    expect(result.fingerprint).toBe(FINGERPRINT);
    expect(result.evidenceFound).toBe(true);
    expect(result.lifecycle).toEqual({
      status: 'resolved',
      updatedAt: '2026-12-20T01:00:00.000Z',
    });
    expect(result.lifecycleHistoryComplete).toBe(true);
    expect(result.observedReleases).toEqual(['1.4.1', '1.4.2']);
    expect(result.nextOccurrenceCursor).toBe('older-occurrence');
    const occurrences = array(result.occurrences).map(record);
    expect(occurrences).toHaveLength(2);
    const occurrence = occurrences[0];
    if (occurrence === undefined) throw new Error('missing occurrence');
    expect(occurrence.eventId).toBe(eventId);
    expect(occurrence.message).toBe('Checkout failed [REDACTED]');
    const processingOut = record(occurrence.processing);
    expect(processingOut.symbolication).toEqual({ status: 'partial', artifactId: 'art_abc' });
    expect(processingOut).not.toHaveProperty('frames');
    const context = record(occurrence.context);
    expect(context).not.toHaveProperty('page.url');
    expect(record(context.page)).toEqual({ id: 'page_2', path: '/checkout' });
    expect(record(context.user)).toEqual({ id: 'user_1', anonymousId: 'anon_1' });
    expect(record(context.tags)).toEqual({
      env: 'prod',
      extra: 'dropped',
      plan: 'pro',
      region: 'eu',
    });
    expect(occurrence.truncation).toMatchObject({
      fields: expect.arrayContaining(['/context/tags', '/stack']),
      omittedFrames: 1,
    });
    const stack = record(occurrence.stack);
    expect(stack.totalFrames).toBe(3);
    expect(stack.truncated).toBe(true);
    expect(stack.omittedFrames).toBe(1);
    const frames = array(stack.frames).map(record);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual({
      mapped: true,
      minified: {
        filename: 'https://shop.example/assets/app.js',
        function: 'r',
        line: 1,
        column: 48210,
        inApp: true,
      },
      original: {
        filename: 'src/checkout/totals.ts',
        function: 'calculateTotal',
        line: 42,
        column: 8,
        inApp: true,
      },
    });
    expect(frames[1]).toEqual({
      mapped: false,
      minified: {
        filename: 'https://shop.example/assets/app.js',
        function: 'o',
        line: 1,
        column: 2,
      },
    });
    const links = array(occurrence.links).map(record);
    expect(links.map((link) => link.rel)).toEqual(['console_event', 'console_session']);
    expect(new URL(String(links[0]?.url)).searchParams.get('type')).toBe('error');
    expect(new URL(String(links[0]?.url)).searchParams.get('fingerprint')).toBe(FINGERPRINT);
    expect(new URL(String(links[1]?.url)).searchParams.get('event')).toBe(eventId);
    expect(array(result.links).map((link) => record(link).rel)).toEqual([
      'console_issue',
      'console_events',
    ]);
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: expect.arrayContaining(['frame_limit', 'text_limit']),
      omitted: { frames: 1 },
    });
  });

  it('does not claim the issue exists when occurrences and history are both empty', async () => {
    const mock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: [] })
        : jsonResponse({ data: [] }),
    );
    const result = await executeTool(
      'get_issue_evidence',
      { ...baseArgs, fingerprint: FINGERPRINT },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(validateToolOutput('get_issue_evidence', result)).toEqual([]);
    expect(result.evidenceFound).toBe(false);
    expect(result).not.toHaveProperty('lifecycle');
    expect(result.occurrences).toEqual([]);
    expect(result.lifecycleHistory).toEqual([]);
    expect(result.observedReleases).toEqual([]);
    expect(result.lifecycleHistoryComplete).toBe(true);
  });

  it('reports lifecycle history truncation without a cursor and defaults open when only occurrences exist', async () => {
    const event = errorEvent({ id: uuidv7(3), release: '1.4.2' });
    const records = Array.from({ length: 2 }, (_, index) => ({
      id: String(index + 1),
      fingerprint: FINGERPRINT,
      status: 'open',
      action: 'status_change',
      changedAt: `2026-12-20T0${1 - index}:00:00.000Z`,
    }));
    const mock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: [eventItem(event)] })
        : jsonResponse({ data: records }),
    );
    const result = await executeTool(
      'get_issue_evidence',
      { ...baseArgs, fingerprint: FINGERPRINT, occurrenceLimit: 1, frameLimit: 8, historyLimit: 2 },
      { env: ENV, fetchImpl: mock.fetchImpl },
    );
    expect(result.evidenceFound).toBe(true);
    expect(result.lifecycle).toEqual({
      status: 'open',
      updatedAt: '2026-12-20T01:00:00.000Z',
    });
    expect(result.lifecycleHistoryComplete).toBe(false);
    expect(result.truncation).toMatchObject({
      truncated: true,
      reasons: ['history_limit'],
      hint: { code: 'increase_limit' },
    });

    const noHistoryMock = createMockFetch((request) =>
      request.url.pathname.endsWith('/events')
        ? jsonResponse({ data: [eventItem(errorEvent({ id: uuidv7(4) }))] })
        : jsonResponse({ data: [] }),
    );
    const noHistory = await executeTool(
      'get_issue_evidence',
      { ...baseArgs, fingerprint: FINGERPRINT },
      { env: ENV, fetchImpl: noHistoryMock.fetchImpl },
    );
    expect(noHistory.evidenceFound).toBe(true);
    expect(noHistory.lifecycle).toEqual({ status: 'open' });
    expect(noHistory.lifecycleHistoryComplete).toBe(true);
  });

  it('rejects invalid fingerprint and API errors safely', async () => {
    const mock = createMockFetch(() => errorResponse(403, 'forbidden'));
    await expect(
      executeTool(
        'get_issue_evidence',
        { ...baseArgs, fingerprint: 'bad' },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'invalid_arguments' });
    expect(mock.requests).toHaveLength(0);
    await expect(
      executeTool(
        'get_issue_evidence',
        { ...baseArgs, fingerprint: FINGERPRINT },
        { env: ENV, fetchImpl: mock.fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
});
