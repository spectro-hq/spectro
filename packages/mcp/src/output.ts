import type { DeepLink } from './deep-links.js';
import {
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_TOKENS,
  TOKENIZER_ID,
  measureUtf8,
  withinOutputBudget,
  type TokenMeasurement,
} from './tokenizer.js';
import { assertOutputContainsNoCredentials } from './credentials.js';
import { ToolError } from './errors.js';
import { CONTRACT_VERSION, validateToolOutput, type ToolName } from './schemas.js';
import type { TruncationState } from './bounds.js';

export interface ScopeWindow {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
}

export function baseDocument(
  tool: ToolName,
  scope: ScopeWindow,
  links: readonly DeepLink[],
): Record<string, unknown> {
  return {
    contractVersion: CONTRACT_VERSION,
    tool,
    scope: { projectId: scope.projectId, environment: scope.environment },
    window: {
      from: scope.from,
      to: scope.to,
      unit: 'ms',
      inclusive: true,
    },
    evidenceTrust: 'untrusted_telemetry',
    budget: {
      tokenizer: TOKENIZER_ID,
      maxBytes: MAX_OUTPUT_BYTES,
      usedBytes: 0,
      maxTokens: MAX_OUTPUT_TOKENS,
      usedTokens: 0,
    },
    truncation: { truncated: false, reasons: [] },
    links: [...links],
  };
}

function settleBudget(doc: Record<string, unknown>): {
  readonly text: string;
  readonly measurement: TokenMeasurement;
} {
  let guess: TokenMeasurement = { bytes: 0, tokens: 0 };
  for (let attempt = 0; attempt < 15; attempt += 1) {
    doc.budget = {
      tokenizer: TOKENIZER_ID,
      maxBytes: MAX_OUTPUT_BYTES,
      usedBytes: guess.bytes,
      maxTokens: MAX_OUTPUT_TOKENS,
      usedTokens: guess.tokens,
    };
    const text = JSON.stringify(doc);
    const measurement = measureUtf8(text);
    if (measurement.bytes === guess.bytes && measurement.tokens === guess.tokens) {
      return { text, measurement };
    }
    guess = measurement;
  }
  throw new ToolError('internal_error', 'Output budget measurement did not converge.');
}

export function finalizeToolOutput(
  tool: ToolName,
  doc: Record<string, unknown>,
  truncation: TruncationState,
  token: string,
  trim?: () => boolean,
): Record<string, unknown> {
  for (let attempt = 0; attempt < 256; attempt += 1) {
    doc.truncation = truncation.toDocument();
    assertOutputContainsNoCredentials(doc, token);
    const { measurement } = settleBudget(doc);
    if (withinOutputBudget(measurement)) {
      const issues = validateToolOutput(tool, doc);
      if (issues.length > 0) {
        throw new ToolError('internal_error', 'Output validation failed.', { issues });
      }
      return doc;
    }
    if (trim === undefined || !trim()) {
      throw new ToolError(
        'output_budget_exceeded',
        'The bounded response cannot fit within the output budget.',
      );
    }
  }
  throw new ToolError('output_budget_exceeded', 'The bounded response exceeds the output budget.');
}

export function linkWindow(input: ScopeWindow): {
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
} {
  return {
    projectId: input.projectId,
    environment: input.environment,
    from: input.from,
    to: input.to,
  };
}
