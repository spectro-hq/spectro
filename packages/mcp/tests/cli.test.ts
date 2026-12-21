import { describe, expect, it } from 'vitest';

import { runCli } from '../src/cli.js';
import { isRecord } from '../src/bounds.js';
import { validateErrorDocument, validateToolOutput, type ToolName } from '../src/schemas.js';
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

interface CliRunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function run(
  argv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly now?: () => number;
  } = {},
): Promise<CliRunResult> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    env: options.env ?? ENV,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  return { code, stdout, stderr };
}

function emptyApiMock(): ReturnType<typeof createMockFetch> {
  return createMockFetch((request) => {
    if (request.url.pathname.endsWith('/history')) return jsonResponse({ data: [] });
    return jsonResponse({ data: [] });
  });
}

function errorDocument(stderr: string): Record<string, unknown> {
  const lines = stderr.trimEnd().split('\n');
  expect(lines).toHaveLength(1);
  const parsed: unknown = JSON.parse(lines[0] ?? '');
  expect(validateErrorDocument(parsed)).toEqual([]);
  if (!isRecord(parsed)) throw new Error('expected object');
  return parsed;
}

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

describe('spectro-mcp CLI', () => {
  it.each([
    ['list-issues', 'list_issues', `/v1/projects/${PROJECT_ID}/issues`, [] as string[]],
    [
      'get-issue-evidence',
      'get_issue_evidence',
      `/v1/projects/${PROJECT_ID}/events`,
      ['--fingerprint', FINGERPRINT],
    ],
    [
      'get-session-timeline',
      'get_session_timeline',
      `/v1/projects/${PROJECT_ID}/events`,
      ['--session-id', 'ses_1'],
    ],
    [
      'get-release-health',
      'get_release_health',
      `/v1/projects/${PROJECT_ID}/releases`,
      ['--release', '1.4.2'],
    ],
    [
      'list-performance-groups',
      'list_performance_groups',
      `/v1/projects/${PROJECT_ID}/performance`,
      ['--metric', 'lcp', '--limit', '3'],
    ],
    [
      'list-network-groups',
      'list_network_groups',
      `/v1/projects/${PROJECT_ID}/network`,
      ['--method', 'POST', '--success', 'false'],
    ],
  ] as const)('runs %s with JSON output and stable exit 0', async (command, tool, path, extra) => {
    const mock = emptyApiMock();
    const result = await run([command, ...commonFlags, ...extra], { fetchImpl: mock.fetchImpl });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.endsWith('\n')).toBe(true);
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
    const output: unknown = JSON.parse(result.stdout);
    expect(validateToolOutput(tool as ToolName, output)).toEqual([]);
    expect(mock.requests.length).toBeGreaterThanOrEqual(1);
    expect(mock.requests[0]?.url.pathname).toBe(path);
    expect(mock.requests[0]?.method).toBe('GET');
    if (!isRecord(output)) throw new Error('expected object');
    expect(output.tool).toBe(tool);
  });

  it('supports repeated --release for get-release-health and --project alias', async () => {
    const mock = createMockFetch(() => jsonResponse({ data: [] }));
    const result = await run(
      [
        'get-release-health',
        '--project',
        PROJECT_ID,
        '--environment',
        ENVIRONMENT,
        '--from',
        String(WINDOW.from),
        '--to',
        String(WINDOW.to),
        '--release',
        '1.4.2',
        '--release',
        '1.4.1',
        '--format',
        'json',
      ],
      { fetchImpl: mock.fetchImpl },
    );
    expect(result.code).toBe(0);
    const output: unknown = JSON.parse(result.stdout);
    expect(validateToolOutput('get_release_health', output)).toEqual([]);
    if (!isRecord(output)) throw new Error('expected object');
    expect(output.releases).toEqual([
      { requestedRelease: '1.4.2', status: 'not_found_in_window' },
      { requestedRelease: '1.4.1', status: 'not_found_in_window' },
    ]);
  });

  it('renders deterministic compact text without ANSI or multi-line record injection', async () => {
    const issue = {
      fingerprint: FINGERPRINT,
      name: 'TypeError',
      message: 'bad\n\u001b[31m"quoted"',
      occurrenceCount: 3,
      affectedSessionCount: 2,
      affectedUserCount: 1,
      firstSeen: WINDOW.from,
      lastSeen: WINDOW.to,
      latestEventId: uuidv7(1),
      latestPagePath: '/checkout',
      latestRelease: '1.4.2',
      status: 'open',
    };
    const makeRun = async (): Promise<CliRunResult> => {
      const mock = createMockFetch(() =>
        jsonResponse({ data: [issue], nextCursor: 'cursor+next' }),
      );
      return run(['list-issues', ...commonFlags, '--format=text'], {
        fetchImpl: mock.fetchImpl,
      });
    };
    const first = await makeRun();
    const second = await makeRun();
    expect(first.code).toBe(0);
    expect(first.stderr).toBe('');
    expect(first.stdout).toBe(second.stdout);
    expect(first.stdout).not.toContain('\u001b');
    const lines = first.stdout.trimEnd().split('\n');
    expect(lines[0]).toBe(
      `spectro-mcp/v1 list_issues project=${PROJECT_ID} environment=${ENVIRONMENT} window=${WINDOW.from}-${WINDOW.to} truncated=false`,
    );
    expect(lines.some((line) => line.startsWith('issue fingerprint='))).toBe(true);
    expect(lines.some((line) => line.startsWith('link.console_issues='))).toBe(true);
    expect(lines).toContain('cursor.next=cursor+next');
    const issueLine = lines.find((line) => line.startsWith('issue '));
    expect(issueLine).toContain('message="bad \uFFFD[31m\\"quoted\\""');
    expect(lines.filter((line) => line.startsWith('message='))).toHaveLength(0);
  });

  it('prints help without secrets and rejects secret flags', async () => {
    const help = await run(['--help']);
    expect(help.code).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toContain('spectro-mcp');
    expect(help.stdout).toContain('SPECTRO_API_TOKEN');
    expect(help.stdout).not.toContain(TOKEN);
    expect(help.stdout).not.toContain('--token');
    const commandHelp = await run(['list-issues', '--help']);
    expect(commandHelp.code).toBe(0);
    expect(commandHelp.stdout).toContain('Command: list-issues');
    const tokenFlag = await run(['list-issues', ...commonFlags, '--token', TOKEN]);
    expect(tokenFlag.code).toBe(2);
    expect(tokenFlag.stdout).toBe('');
    expect(errorDocument(tokenFlag.stderr).error).toMatchObject({ code: 'invalid_arguments' });
    expect(tokenFlag.stderr).not.toContain(TOKEN);
  });

  it.each([
    [['unknown-command'], ENV, 2, 'invalid_arguments'],
    [['list-issues', ...commonFlags, '--unknown', 'x'], ENV, 2, 'invalid_arguments'],
    [['list-issues', ...commonFlags, '--limit'], ENV, 2, 'invalid_arguments'],
    [['list-issues', ...commonFlags, '--limit', '-1'], ENV, 2, 'invalid_arguments'],
    [['list-network-groups', ...commonFlags, '--success', 'yes'], ENV, 2, 'invalid_arguments'],
    [['list-issues', ...commonFlags, '--tag-key', 'plan'], ENV, 2, 'invalid_arguments'],
    [
      [
        'get-session-timeline',
        ...commonFlags,
        '--session-id',
        'ses_1',
        '--to',
        String(WINDOW.from + 24 * 60 * 60 * 1_000 + 1),
      ],
      ENV,
      2,
      'invalid_window',
    ],
    [
      ['list-issues', ...commonFlags],
      { SPECTRO_API_ORIGIN: 'https://api.spectro.test' },
      3,
      'missing_token',
    ],
    [
      ['list-issues', ...commonFlags],
      { SPECTRO_API_ORIGIN: 'https://api.spectro.test', SPECTRO_API_TOKEN: 'bad' },
      3,
      'invalid_token',
    ],
    [['list-issues', ...commonFlags], { SPECTRO_API_TOKEN: TOKEN }, 2, 'configuration_invalid'],
    [['serve', '--unknown'], ENV, 2, 'invalid_arguments'],
  ] as const)(
    'maps local validation/config failures for %j',
    async (argv, env, expectedExit, expectedCode) => {
      const mock = emptyApiMock();
      const result = await run(argv, { env, fetchImpl: mock.fetchImpl });
      expect(result.code).toBe(expectedExit);
      expect(result.stdout).toBe('');
      const document = errorDocument(result.stderr);
      expect(recordErrorCode(document)).toBe(expectedCode);
      expect(mock.requests).toHaveLength(0);
    },
  );

  it.each([
    [errorResponse(403, 'forbidden'), 4, 'forbidden'],
    [errorResponse(429, 'rate_limited', { headers: { 'retry-after': '9' } }), 5, 'rate_limited'],
    [errorResponse(503, 'query_unavailable'), 6, 'api_unavailable'],
    [errorResponse(500, 'internal'), 6, 'api_unavailable'],
    [
      new Response(null, { status: 302, headers: { location: 'https://attacker.example' } }),
      6,
      'redirect_rejected',
    ],
    [
      new Response('not json', { headers: { 'content-type': 'application/json' } }),
      6,
      'api_response_invalid',
    ],
  ] as const)(
    'maps API failure to exit %i with structured stderr only',
    async (response, expectedExit, expectedCode) => {
      const mock = createMockFetch(() => response.clone());
      const result = await run(['list-issues', ...commonFlags], { fetchImpl: mock.fetchImpl });
      expect(result.code).toBe(expectedExit);
      expect(result.stdout).toBe('');
      const document = errorDocument(result.stderr);
      expect(recordErrorCode(document)).toBe(expectedCode);
      expect(result.stderr).not.toContain(TOKEN);
      expect(result.stderr).not.toContain('upstream-private-message-should-not-leak');
      expect(isRecord(document.error) ? document.error.retryAfterSeconds : undefined).toBe(
        expectedCode === 'rate_limited' ? 9 : undefined,
      );
    },
  );

  it('maps transport failure to exit 6 and supports --api-origin override', async () => {
    const networkMock = createMockFetch(() => Promise.reject(new TypeError('fetch failed')));
    const failed = await run(['list-issues', ...commonFlags], { fetchImpl: networkMock.fetchImpl });
    expect(failed.code).toBe(6);
    expect(recordErrorCode(errorDocument(failed.stderr))).toBe('api_unreachable');

    const originMock = createMockFetch(() => jsonResponse({ data: [] }));
    const ok = await run(['list-issues', ...commonFlags, '--api-origin', 'http://127.0.0.1:4400'], {
      fetchImpl: originMock.fetchImpl,
    });
    expect(ok.code).toBe(0);
    expect(originMock.requests[0]?.url.origin).toBe('http://127.0.0.1:4400');
  });

  it('never prompts or reads tokens from arguments in serve mode and rejects extra serve args', async () => {
    const result = await run(['serve', '--token', TOKEN]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain(TOKEN);
    expect(recordErrorCode(errorDocument(result.stderr))).toBe('invalid_arguments');
  });
});

function recordErrorCode(document: Record<string, unknown>): unknown {
  const error = document.error;
  return isRecord(error) ? error.code : undefined;
}
