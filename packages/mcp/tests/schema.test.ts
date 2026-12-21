import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import {
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_TOKENS,
  TOKENIZER_ID,
  measureUtf8,
} from '../src/tokenizer.js';
import {
  CONTRACT_VERSION,
  SCHEMA_NAMESPACE,
  TOOL_NAMES,
  isToolName,
  mcpFixtures,
  mcpSchemas,
  selfContainedInputSchema,
  validateErrorDocument,
  validateToolInput,
  validateToolOutput,
  type SchemaDocument,
  type ToolName,
} from '../src/schemas.js';
import { isRecord } from '../src/bounds.js';

const schemaFileToTool: Record<
  string,
  { readonly tool: ToolName; readonly kind: 'input' | 'output' }
> = Object.fromEntries(
  TOOL_NAMES.flatMap((tool) => [
    [`${tool}.input.schema.json`, { tool, kind: 'input' as const }],
    [`${tool}.output.schema.json`, { tool, kind: 'output' as const }],
  ]),
);

describe('MCP v1 schema bundle', () => {
  it('publishes a self-consistent draft 2020-12 bundle with independent ids', () => {
    const documents: SchemaDocument[] = [
      mcpSchemas.common,
      mcpSchemas.error,
      ...TOOL_NAMES.map((tool) => mcpSchemas.inputs[tool]),
      ...TOOL_NAMES.map((tool) => mcpSchemas.outputs[tool]),
    ];
    const ids = new Set<string>();
    for (const document of documents) {
      expect(document.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
      expect(document.$id).toMatch(
        new RegExp(`^${SCHEMA_NAMESPACE.replaceAll('.', '\\.')}[a-z_.]+\\.schema\\.json$`),
      );
      expect(ids.has(document.$id ?? '')).toBe(false);
      ids.add(document.$id ?? '');
    }
    expect(documents).toHaveLength(14);
    const ajv = new Ajv2020({ strict: false, allErrors: true });
    for (const document of documents) {
      ajv.addSchema(document as object);
    }
    for (const document of documents) {
      expect(ajv.getSchema(document.$id ?? '')).toBeTypeOf('function');
    }
  });

  it.each(mcpFixtures.cases)('fixture: $name', (testCase) => {
    const issues = (() => {
      if (testCase.schema === 'error.schema.json') return validateErrorDocument(testCase.data);
      const mapping = schemaFileToTool[testCase.schema];
      if (mapping === undefined) throw new Error(`unknown fixture schema ${testCase.schema}`);
      return mapping.kind === 'input'
        ? validateToolInput(mapping.tool, testCase.data)
        : validateToolOutput(mapping.tool, testCase.data);
    })();
    expect(issues.length === 0).toBe(testCase.valid);
  });

  it('keeps valid output fixture budgets self-consistent for spectro-mcp-tokens/v2', () => {
    for (const testCase of mcpFixtures.cases) {
      if (!testCase.valid || !testCase.schema.endsWith('.output.schema.json')) continue;
      if (!isRecord(testCase.data) || !isRecord(testCase.data.budget)) {
        throw new Error('output fixture must have a budget');
      }
      const measurement = measureUtf8(JSON.stringify(testCase.data));
      expect(testCase.data.budget).toMatchObject({
        tokenizer: TOKENIZER_ID,
        maxBytes: MAX_OUTPUT_BYTES,
        maxTokens: MAX_OUTPUT_TOKENS,
        usedBytes: measurement.bytes,
        usedTokens: measurement.tokens,
      });
      expect(measurement.bytes).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
      expect(measurement.tokens).toBeLessThanOrEqual(MAX_OUTPUT_TOKENS);
    }
  });

  it('rejects unknown properties on every input and requires bounded windows', () => {
    for (const tool of TOOL_NAMES) {
      const schema = mcpSchemas.inputs[tool];
      expect(schema.additionalProperties).toBe(false);
      expect(schema['x-spectro-maxWindowMs']).toBe(
        tool === 'get_session_timeline' ? 86_400_000 : 2_678_400_000,
      );
      const valid = validateToolInput(tool, {
        projectId: 'prj_checkout',
        environment: 'production',
        from: 1,
        to: 2,
        ...(tool === 'get_issue_evidence' ? { fingerprint: 'a'.repeat(32) } : {}),
        ...(tool === 'get_session_timeline' ? { sessionId: 'ses_1' } : {}),
        ...(tool === 'get_release_health' ? { releases: ['1.0.0'] } : {}),
      });
      expect(valid).toEqual([]);
      const withToken = validateToolInput(tool, {
        projectId: 'prj_checkout',
        environment: 'production',
        from: 1,
        to: 2,
        token: 'spk_sentinel',
      });
      expect(withToken.length).toBeGreaterThan(0);
    }
  });

  it('publishes offline self-contained input schemas without remote references', () => {
    for (const tool of TOOL_NAMES) {
      const schema = selfContainedInputSchema(tool);
      const serialized = JSON.stringify(schema);
      expect(serialized).not.toContain('https://spectro.dev/schemas/mcp/v1/');
      expect(serialized).not.toContain('common.schema.json');
      expect(schema.$id).toBeUndefined();
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      const validate = ajv.compile(schema as object);
      const minimal = {
        projectId: 'prj_checkout',
        environment: 'production',
        from: 1,
        to: 2,
        ...(tool === 'get_issue_evidence' ? { fingerprint: 'a'.repeat(32) } : {}),
        ...(tool === 'get_session_timeline' ? { sessionId: 'ses_1' } : {}),
        ...(tool === 'get_release_health' ? { releases: ['1.0.0'] } : {}),
      };
      expect(validate(minimal)).toBe(true);
      expect(validate({ ...minimal, token: 'spk_sentinel' })).toBe(false);
    }
  });

  it('exposes only the six contracted tool names and contract version', () => {
    expect(CONTRACT_VERSION).toBe('spectro-mcp/v1');
    expect(TOOL_NAMES).toEqual([
      'list_issues',
      'get_issue_evidence',
      'get_session_timeline',
      'get_release_health',
      'list_performance_groups',
      'list_network_groups',
    ]);
    expect(isToolName('list_release_health')).toBe(false);
    expect(isToolName('query_performance_regressions')).toBe(false);
    expect(isToolName('query_network_failures')).toBe(false);
    expect(isToolName('list_issues')).toBe(true);
  });
});
