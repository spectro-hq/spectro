import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';

import commonSchema from '../schemas/v1/common.schema.json' with { type: 'json' };
import errorSchema from '../schemas/v1/error.schema.json' with { type: 'json' };
import fixtures from '../schemas/v1/fixtures.json' with { type: 'json' };
import getIssueEvidenceInput from '../schemas/v1/get_issue_evidence.input.schema.json' with { type: 'json' };
import getIssueEvidenceOutput from '../schemas/v1/get_issue_evidence.output.schema.json' with { type: 'json' };
import getReleaseHealthInput from '../schemas/v1/get_release_health.input.schema.json' with { type: 'json' };
import getReleaseHealthOutput from '../schemas/v1/get_release_health.output.schema.json' with { type: 'json' };
import getSessionTimelineInput from '../schemas/v1/get_session_timeline.input.schema.json' with { type: 'json' };
import getSessionTimelineOutput from '../schemas/v1/get_session_timeline.output.schema.json' with { type: 'json' };
import listIssuesInput from '../schemas/v1/list_issues.input.schema.json' with { type: 'json' };
import listIssuesOutput from '../schemas/v1/list_issues.output.schema.json' with { type: 'json' };
import listNetworkGroupsInput from '../schemas/v1/list_network_groups.input.schema.json' with { type: 'json' };
import listNetworkGroupsOutput from '../schemas/v1/list_network_groups.output.schema.json' with { type: 'json' };
import listPerformanceGroupsInput from '../schemas/v1/list_performance_groups.input.schema.json' with { type: 'json' };
import listPerformanceGroupsOutput from '../schemas/v1/list_performance_groups.output.schema.json' with { type: 'json' };

export const CONTRACT_VERSION = 'spectro-mcp/v1' as const;
export const SCHEMA_NAMESPACE = 'https://spectro.dev/schemas/mcp/v1/';

export const TOOL_NAMES = [
  'list_issues',
  'get_issue_evidence',
  'get_session_timeline',
  'get_release_health',
  'list_performance_groups',
  'list_network_groups',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export interface SchemaDocument {
  readonly $schema?: string;
  readonly $id?: string;
  readonly [key: string]: unknown;
}

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export interface SchemaBundle {
  readonly common: SchemaDocument;
  readonly error: SchemaDocument;
  readonly inputs: Readonly<Record<ToolName, SchemaDocument>>;
  readonly outputs: Readonly<Record<ToolName, SchemaDocument>>;
}

const schemaDocuments = [
  commonSchema,
  errorSchema,
  getIssueEvidenceInput,
  getIssueEvidenceOutput,
  getReleaseHealthInput,
  getReleaseHealthOutput,
  getSessionTimelineInput,
  getSessionTimelineOutput,
  listIssuesInput,
  listIssuesOutput,
  listNetworkGroupsInput,
  listNetworkGroupsOutput,
  listPerformanceGroupsInput,
  listPerformanceGroupsOutput,
] as readonly unknown[];

const inputDocuments: Record<ToolName, SchemaDocument> = {
  list_issues: listIssuesInput as unknown as SchemaDocument,
  get_issue_evidence: getIssueEvidenceInput as unknown as SchemaDocument,
  get_session_timeline: getSessionTimelineInput as unknown as SchemaDocument,
  get_release_health: getReleaseHealthInput as unknown as SchemaDocument,
  list_performance_groups: listPerformanceGroupsInput as unknown as SchemaDocument,
  list_network_groups: listNetworkGroupsInput as unknown as SchemaDocument,
};

const outputDocuments: Record<ToolName, SchemaDocument> = {
  list_issues: listIssuesOutput as unknown as SchemaDocument,
  get_issue_evidence: getIssueEvidenceOutput as unknown as SchemaDocument,
  get_session_timeline: getSessionTimelineOutput as unknown as SchemaDocument,
  get_release_health: getReleaseHealthOutput as unknown as SchemaDocument,
  list_performance_groups: listPerformanceGroupsOutput as unknown as SchemaDocument,
  list_network_groups: listNetworkGroupsOutput as unknown as SchemaDocument,
};

export const mcpSchemas: SchemaBundle = {
  common: commonSchema as unknown as SchemaDocument,
  error: errorSchema as unknown as SchemaDocument,
  inputs: inputDocuments,
  outputs: outputDocuments,
};

export const mcpFixtures = fixtures as unknown as {
  readonly contractVersion: string;
  readonly cases: readonly {
    readonly name: string;
    readonly schema: string;
    readonly valid: boolean;
    readonly data: unknown;
  }[];
};

const ajv = new Ajv2020({ allErrors: true, strict: false });
for (const document of schemaDocuments) {
  ajv.addSchema(document as object);
}

function validatorFor(document: SchemaDocument): ValidateFunction {
  const id = document.$id;
  if (id === undefined) throw new Error('MCP schema is missing $id');
  const validator = ajv.getSchema(id);
  if (validator === undefined) throw new Error(`MCP schema validator missing: ${id}`);
  return validator;
}

const inputValidators = Object.fromEntries(
  TOOL_NAMES.map((tool) => [tool, validatorFor(inputDocuments[tool])]),
) as Record<ToolName, ValidateFunction>;

const outputValidators = Object.fromEntries(
  TOOL_NAMES.map((tool) => [tool, validatorFor(outputDocuments[tool])]),
) as Record<ToolName, ValidateFunction>;

export function isToolName(value: string): value is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(value);
}

function sanitizeIssues(errors: readonly ErrorObject[] | null | undefined): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const error of errors ?? []) {
    if (issues.length >= 10) break;
    let path = error.instancePath === '' ? '/' : error.instancePath;
    let message = 'is invalid';
    if (error.keyword === 'required') {
      const missing = (error.params as { missingProperty?: unknown }).missingProperty;
      if (typeof missing === 'string') {
        path = path === '/' ? missing : `${path.slice(1)}.${missing}`;
      }
      message = 'is required';
    } else if (error.keyword === 'additionalProperties') {
      message = 'has an unknown property';
    } else if (error.keyword === 'type') {
      message = 'has an invalid type';
    } else if (error.keyword === 'enum') {
      message = 'is not an allowed value';
    } else if (error.keyword === 'pattern' || error.keyword === 'format') {
      message = 'has an invalid format';
    } else if (error.keyword === 'minimum' || error.keyword === 'maximum') {
      message = 'is outside the allowed range';
    } else if (error.keyword === 'minLength' || error.keyword === 'maxLength') {
      message = 'has an invalid length';
    } else if (
      error.keyword === 'minItems' ||
      error.keyword === 'maxItems' ||
      error.keyword === 'uniqueItems'
    ) {
      message = 'has an invalid item count';
    } else if (error.keyword === 'const') {
      message = 'must equal the contracted value';
    }
    path = path.replace(/^\//u, '').replaceAll('/', '.').slice(0, 128) || '/';
    issues.push({ path, message });
  }
  return issues;
}

export function validateToolInput(tool: ToolName, input: unknown): ValidationIssue[] {
  const validator = inputValidators[tool];
  if (validator(input)) return [];
  return sanitizeIssues(validator.errors);
}

export function validateToolOutput(tool: ToolName, output: unknown): ValidationIssue[] {
  const validator = outputValidators[tool];
  if (validator(output)) return [];
  return sanitizeIssues(validator.errors);
}

export function validateErrorDocument(document: unknown): ValidationIssue[] {
  const validator = validatorFor(mcpSchemas.error);
  if (validator(document)) return [];
  return sanitizeIssues(validator.errors);
}

export function maxWindowMsFor(tool: ToolName): number {
  const value = inputDocuments[tool]['x-spectro-maxWindowMs'];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`MCP input schema ${tool} is missing x-spectro-maxWindowMs`);
  }
  return value;
}

function replaceCommonRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(replaceCommonRefs);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (
        key === '$ref' &&
        typeof entry === 'string' &&
        entry.startsWith(`${SCHEMA_NAMESPACE}common.schema.json#`)
      ) {
        next[key] = entry.slice(SCHEMA_NAMESPACE.length + 'common.schema.json'.length);
      } else {
        next[key] = replaceCommonRefs(entry);
      }
    }
    return next;
  }
  return value;
}

/**
 * Returns a standalone Draft 2020-12 input schema with all shared definitions
 * inlined under `$defs` and no remote `$ref` values, so MCP clients can
 * validate tool arguments offline from tools/list alone.
 */
export function selfContainedInputSchema(tool: ToolName): SchemaDocument {
  const source = inputDocuments[tool];
  const cloned = JSON.parse(JSON.stringify(source)) as Record<string, unknown>;
  delete cloned.$id;
  const local = replaceCommonRefs(cloned) as Record<string, unknown>;
  const commonDefs = (mcpSchemas.common as unknown as { $defs?: Record<string, unknown> }).$defs;
  if (commonDefs === undefined) throw new Error('MCP common schema is missing $defs');
  const localDefs = (local.$defs as Record<string, unknown> | undefined) ?? {};
  local.$defs = { ...commonDefs, ...localDefs };
  return local as unknown as SchemaDocument;
}
