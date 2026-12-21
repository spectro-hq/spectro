#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ToolError, exitCodeForErrorCode, toErrorDocument } from './errors.js';
import { runMcpStdio, type McpInputChunkStream } from './mcp.js';
import type { ToolName } from './schemas.js';
import { executeTool } from './service.js';
import { renderCompactText } from './text.js';
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_TOKENS, measureUtf8 } from './tokenizer.js';

const COMMAND_TO_TOOL: Readonly<Record<string, ToolName>> = {
  'list-issues': 'list_issues',
  'get-issue-evidence': 'get_issue_evidence',
  'get-session-timeline': 'get_session_timeline',
  'get-release-health': 'get_release_health',
  'list-performance-groups': 'list_performance_groups',
  'list-network-groups': 'list_network_groups',
};

const FLAG_TO_PROPERTY: Readonly<Record<string, string>> = {
  'project-id': 'projectId',
  project: 'projectId',
  environment: 'environment',
  from: 'from',
  to: 'to',
  limit: 'limit',
  cursor: 'cursor',
  status: 'status',
  name: 'name',
  release: 'release',
  query: 'query',
  metric: 'metric',
  initiator: 'initiator',
  method: 'method',
  success: 'success',
  fingerprint: 'fingerprint',
  'occurrence-limit': 'occurrenceLimit',
  'frame-limit': 'frameLimit',
  'history-limit': 'historyLimit',
  'occurrence-cursor': 'occurrenceCursor',
  'user-id': 'userId',
  'anonymous-id': 'anonymousId',
  'page-path': 'pagePath',
  'trace-id': 'traceId',
  'tag-key': 'tagKey',
  'tag-value': 'tagValue',
  'browser-name': 'browserName',
  'os-name': 'osName',
  'device-type': 'deviceType',
};

const DIMENSION_PROPERTIES = [
  'userId',
  'anonymousId',
  'pagePath',
  'traceId',
  'tagKey',
  'tagValue',
  'browserName',
  'osName',
  'deviceType',
] as const;

const BASE_PROPERTIES = ['projectId', 'environment', 'from', 'to'] as const;

const ALLOWED_PROPERTIES: Readonly<Record<ToolName, ReadonlySet<string>>> = {
  list_issues: new Set([
    ...BASE_PROPERTIES,
    'limit',
    'cursor',
    'status',
    'name',
    'release',
    'query',
    ...DIMENSION_PROPERTIES,
  ]),
  get_issue_evidence: new Set([
    ...BASE_PROPERTIES,
    'fingerprint',
    'release',
    'occurrenceLimit',
    'frameLimit',
    'historyLimit',
    'occurrenceCursor',
  ]),
  get_session_timeline: new Set([
    ...BASE_PROPERTIES,
    'sessionId',
    'type',
    'name',
    'pageId',
    'limit',
    'cursor',
  ]),
  get_release_health: new Set([...BASE_PROPERTIES, 'releases', 'cursor']),
  list_performance_groups: new Set([
    ...BASE_PROPERTIES,
    'metric',
    'release',
    'limit',
    'cursor',
    ...DIMENSION_PROPERTIES,
  ]),
  list_network_groups: new Set([
    ...BASE_PROPERTIES,
    'initiator',
    'method',
    'success',
    'release',
    'limit',
    'cursor',
    ...DIMENSION_PROPERTIES,
  ]),
};

const EXTRA_FLAG_PROPERTIES: Readonly<Record<string, string>> = {
  'session-id': 'sessionId',
  type: 'type',
  'page-id': 'pageId',
};

const NUMERIC_PROPERTIES = new Set([
  'from',
  'to',
  'limit',
  'occurrenceLimit',
  'frameLimit',
  'historyLimit',
]);
const BOOLEAN_PROPERTIES = new Set(['success']);

const USAGE = [
  'spectro-mcp - private read-only Spectro Product API CLI and stdio MCP server',
  '',
  'Usage:',
  '  spectro-mcp [serve]                      Start the stdio MCP server (default)',
  '  spectro-mcp list-issues [options]        Run list_issues',
  '  spectro-mcp get-issue-evidence [options] Run get_issue_evidence',
  '  spectro-mcp get-session-timeline [options] Run get_session_timeline',
  '  spectro-mcp get-release-health [options] Run get_release_health',
  '  spectro-mcp list-performance-groups [options] Run list_performance_groups',
  '  spectro-mcp list-network-groups [options] Run list_network_groups',
  '',
  'Common options:',
  '  --project-id <id> (alias --project), --environment <name>,',
  '  --from <epoch-ms>, --to <epoch-ms>, --format json|text,',
  '  --api-origin <origin>',
  '',
  'Credentials: set SPECTRO_API_TOKEN (spk_...) in the environment.',
  'Origin: set SPECTRO_API_ORIGIN or pass --api-origin.',
  '',
].join('\n');

function commandUsage(command: string): string {
  return `${USAGE}\nCommand: ${command}\n`;
}

export interface CliRunOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly input?: McpInputChunkStream;
  readonly output?: NodeJS.WritableStream;
}

interface ParsedArguments {
  readonly values: Record<string, unknown>;
  readonly format: 'json' | 'text';
  readonly apiOrigin?: string;
  readonly help: boolean;
}

function parseFlagValue(name: string, value: string, property: string, tool: ToolName): unknown {
  if (NUMERIC_PROPERTIES.has(property)) {
    if (!/^\d+$/.test(value)) {
      throw new ToolError('invalid_arguments', 'A numeric option has an invalid value.', {
        issues: [{ path: property, message: 'must be an unsigned integer' }],
      });
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new ToolError('invalid_arguments', 'A numeric option has an invalid value.', {
        issues: [{ path: property, message: 'must be a safe integer' }],
      });
    }
    return parsed;
  }
  if (BOOLEAN_PROPERTIES.has(property)) {
    if (value !== 'true' && value !== 'false') {
      throw new ToolError('invalid_arguments', 'A boolean option has an invalid value.', {
        issues: [{ path: property, message: 'must be true or false' }],
      });
    }
    return value === 'true';
  }
  if (tool === 'get_release_health' && property === 'releases') {
    return value;
  }
  if (name.length === 0) {
    throw new ToolError('invalid_arguments', 'An option is invalid.');
  }
  return value;
}

function parseArguments(tool: ToolName, argv: readonly string[]): ParsedArguments {
  const values: Record<string, unknown> = {};
  let format: 'json' | 'text' = 'json';
  let apiOrigin: string | undefined;
  let help = false;
  const allowed = ALLOWED_PROPERTIES[tool];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--help' || argument === '-h') {
      help = true;
      continue;
    }
    if (!argument.startsWith('--')) {
      throw new ToolError('invalid_arguments', 'Unexpected positional argument.');
    }
    const equalsIndex = argument.indexOf('=');
    const flagName = equalsIndex === -1 ? argument.slice(2) : argument.slice(2, equalsIndex);
    let value: string | undefined;
    if (equalsIndex !== -1) {
      value = argument.slice(equalsIndex + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined) {
        throw new ToolError('invalid_arguments', 'An option is missing its value.');
      }
      value = next;
      index += 1;
    }
    if (flagName === 'format') {
      if (value !== 'json' && value !== 'text') {
        throw new ToolError('invalid_arguments', 'The --format option must be json or text.');
      }
      format = value;
      continue;
    }
    if (flagName === 'api-origin') {
      apiOrigin = value;
      continue;
    }
    let property = FLAG_TO_PROPERTY[flagName];
    if (property === undefined && tool === 'get_session_timeline') {
      property = EXTRA_FLAG_PROPERTIES[flagName];
    }
    if (tool === 'get_release_health' && property === 'release') {
      property = 'releases';
    }
    if (property === undefined || !allowed.has(property)) {
      throw new ToolError('invalid_arguments', 'An option is not supported for this command.');
    }
    const parsedValue = parseFlagValue(flagName, value, property, tool);
    if (property === 'releases') {
      const current = values.releases;
      const list: unknown[] = Array.isArray(current) ? current : [];
      list.push(parsedValue);
      values.releases = list;
    } else {
      values[property] = parsedValue;
    }
  }
  return {
    values,
    format,
    ...(apiOrigin === undefined ? {} : { apiOrigin }),
    help,
  };
}

export async function runCli(
  argv: readonly string[],
  options: CliRunOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = options.stderr ?? ((text: string) => process.stderr.write(text));
  const command = argv[0];
  if (command === 'serve' || command === undefined) {
    const rest = command === 'serve' ? argv.slice(1) : argv;
    if (rest.length > 0) {
      if (rest.includes('--help') || rest.includes('-h')) {
        stdout(USAGE);
        return 0;
      }
      const document = toErrorDocument(
        new ToolError('invalid_arguments', 'The serve command does not accept arguments.'),
        env.SPECTRO_API_TOKEN,
      );
      stderr(`${JSON.stringify(document)}\n`);
      return exitCodeForErrorCode(document.error.code);
    }
    await runMcpStdio({
      env,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.output === undefined ? {} : { output: options.output }),
    });
    return 0;
  }
  if (command === '--help' || command === '-h') {
    stdout(USAGE);
    return 0;
  }
  const tool = COMMAND_TO_TOOL[command];
  if (tool === undefined) {
    const document = toErrorDocument(
      new ToolError('invalid_arguments', 'Unknown command.'),
      env.SPECTRO_API_TOKEN,
    );
    stderr(`${JSON.stringify(document)}\n`);
    return exitCodeForErrorCode(document.error.code);
  }
  try {
    const parsed = parseArguments(tool, argv.slice(1));
    if (parsed.help) {
      stdout(commandUsage(command));
      return 0;
    }
    const result = await executeTool(tool, parsed.values, {
      env,
      ...(parsed.apiOrigin === undefined ? {} : { apiOriginFlag: parsed.apiOrigin }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    let output: string;
    if (parsed.format === 'text') {
      output = renderCompactText(result);
    } else {
      output = `${JSON.stringify(result)}\n`;
      const measurement = measureUtf8(output);
      if (measurement.bytes > MAX_OUTPUT_BYTES || measurement.tokens > MAX_OUTPUT_TOKENS) {
        throw new ToolError(
          'output_budget_exceeded',
          'The JSON output line exceeds the output budget.',
        );
      }
    }
    stdout(output);
    return 0;
  } catch (error) {
    const document = toErrorDocument(error, env.SPECTRO_API_TOKEN);
    stderr(`${JSON.stringify(document)}\n`);
    return exitCodeForErrorCode(document.error.code);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      const document = toErrorDocument(
        new ToolError('internal_error', 'An internal error occurred.'),
      );
      process.stderr.write(`${JSON.stringify(document)}\n`);
      process.exitCode = 1;
    },
  );
}
