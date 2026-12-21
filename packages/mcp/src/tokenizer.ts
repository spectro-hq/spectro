export const TOKENIZER_ID = 'spectro-mcp-tokens/v2' as const;
export const MAX_OUTPUT_BYTES = 32768 as const;
export const MAX_OUTPUT_TOKENS = 16000 as const;
export const MAX_MCP_RESPONSE_BYTES = 131072 as const;
export const MAX_MCP_RESPONSE_TOKENS = 65536 as const;

export interface TokenMeasurement {
  readonly bytes: number;
  readonly tokens: number;
}

/**
 * Conservative byte-level tokenizer. Splits the UTF-8 byte sequence into
 * consecutive tokens of 2 bytes from left to right; the final token may be
 * 1 byte. This is a deterministic budget unit, not a model tokenizer.
 */
export function measureTokens(bytes: number): number {
  return Math.ceil(bytes / 2);
}

export function measureUtf8(text: string): TokenMeasurement {
  const bytes = Buffer.byteLength(text, 'utf8');
  return { bytes, tokens: measureTokens(bytes) };
}

export function measureCompactJson(value: unknown): TokenMeasurement {
  return measureUtf8(JSON.stringify(value));
}

export function withinOutputBudget(measurement: TokenMeasurement): boolean {
  return measurement.bytes <= MAX_OUTPUT_BYTES && measurement.tokens <= MAX_OUTPUT_TOKENS;
}

export function withinMcpResponseBudget(measurement: TokenMeasurement): boolean {
  return (
    measurement.bytes <= MAX_MCP_RESPONSE_BYTES && measurement.tokens <= MAX_MCP_RESPONSE_TOKENS
  );
}
