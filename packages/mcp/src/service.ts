import { ProductApiClient, resolveRuntimeConfig } from './client.js';
import { assertArgumentsContainNoCredentials } from './credentials.js';
import { parseToolInput, type ParsedToolInput } from './input.js';
import { isToolName, type ToolName } from './schemas.js';
import { executeGetIssueEvidence } from './tools/get-issue-evidence.js';
import { executeGetReleaseHealth } from './tools/get-release-health.js';
import { executeGetSessionTimeline } from './tools/get-session-timeline.js';
import { executeListIssues, type ToolExecutionContext } from './tools/list-issues.js';
import { executeListNetworkGroups } from './tools/list-network-groups.js';
import { executeListPerformanceGroups } from './tools/list-performance-groups.js';

const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

export interface ExecuteToolOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly apiOriginFlag?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly requestTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
}

async function dispatch(
  parsed: ParsedToolInput,
  execution: ToolExecutionContext,
): Promise<Record<string, unknown>> {
  switch (parsed.tool) {
    case 'list_issues':
      return executeListIssues(parsed.input, execution);
    case 'get_issue_evidence':
      return executeGetIssueEvidence(parsed.input, execution);
    case 'get_session_timeline':
      return executeGetSessionTimeline(parsed.input, execution);
    case 'get_release_health':
      return executeGetReleaseHealth(parsed.input, execution);
    case 'list_performance_groups':
      return executeListPerformanceGroups(parsed.input, execution);
    case 'list_network_groups':
      return executeListNetworkGroups(parsed.input, execution);
  }
}

export async function executeTool(
  name: ToolName,
  rawArguments: unknown,
  options: ExecuteToolOptions = {},
): Promise<Record<string, unknown>> {
  if (!isToolName(name)) {
    throw new Error('Unknown tool');
  }
  const parsed = parseToolInput(name, rawArguments);
  const env = options.env ?? process.env;
  assertArgumentsContainNoCredentials(rawArguments, env.SPECTRO_API_TOKEN ?? '');
  const config = resolveRuntimeConfig(env, options.apiOriginFlag);
  const now = options.now ?? Date.now;
  const api = new ProductApiClient({
    config,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
    now,
  });
  const deadlineAt = now() + (options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS);
  return dispatch(parsed, {
    api,
    consoleOrigin: config.consoleOrigin,
    token: config.token,
    deadlineAt,
  });
}
