import { describe, expect, it } from 'vitest';

import {
  ItemTruncation,
  TruncationState,
  boundProperties,
  boundText,
  codePointCompare,
  jsonStringContentBytes,
  sanitizeText,
  truncateEncodedString,
  type ProjectionContext,
} from '../src/bounds.js';
import {
  consoleEventLink,
  consoleNetworkLink,
  consolePerformanceLink,
  metricEventName,
  networkEventName,
} from '../src/deep-links.js';
import { ToolError, exitCodeForErrorCode, toErrorDocument, toToolError } from '../src/errors.js';
import { validateErrorDocument } from '../src/schemas.js';
import {
  MAX_MCP_RESPONSE_BYTES,
  MAX_MCP_RESPONSE_TOKENS,
  MAX_OUTPUT_BYTES,
  MAX_OUTPUT_TOKENS,
  TOKENIZER_ID,
  measureTokens,
  measureUtf8,
  withinMcpResponseBudget,
  withinOutputBudget,
} from '../src/tokenizer.js';
import { TOKEN } from './helpers.js';

describe('spectro-mcp-tokens/v2', () => {
  it('splits UTF-8 bytes into consecutive 2-byte tokens', () => {
    expect(TOKENIZER_ID).toBe('spectro-mcp-tokens/v2');
    expect(measureTokens(0)).toBe(0);
    expect(measureTokens(1)).toBe(1);
    expect(measureTokens(2)).toBe(1);
    expect(measureTokens(3)).toBe(2);
    expect(measureTokens(4)).toBe(2);
    expect(measureTokens(5)).toBe(3);
    expect(measureUtf8('')).toEqual({ bytes: 0, tokens: 0 });
    expect(measureUtf8('a')).toEqual({ bytes: 1, tokens: 1 });
    expect(measureUtf8('ab')).toEqual({ bytes: 2, tokens: 1 });
    expect(measureUtf8('abc')).toEqual({ bytes: 3, tokens: 2 });
    expect(measureUtf8('é')).toEqual({ bytes: 2, tokens: 1 });
    expect(measureUtf8('界')).toEqual({ bytes: 3, tokens: 2 });
    expect(measureUtf8('😀')).toEqual({ bytes: 4, tokens: 2 });
    const mixed = measureUtf8('{"a":"界"}');
    expect(mixed.bytes).toBe(Buffer.byteLength('{"a":"界"}', 'utf8'));
    expect(mixed.tokens).toBe(Math.ceil(mixed.bytes / 2));
    expect(withinOutputBudget({ bytes: MAX_OUTPUT_BYTES, tokens: MAX_OUTPUT_TOKENS })).toBe(true);
    expect(withinOutputBudget({ bytes: MAX_OUTPUT_BYTES + 1, tokens: 1 })).toBe(false);
    expect(withinOutputBudget({ bytes: 1, tokens: MAX_OUTPUT_TOKENS + 1 })).toBe(false);
    expect(
      withinMcpResponseBudget({
        bytes: MAX_MCP_RESPONSE_BYTES,
        tokens: MAX_MCP_RESPONSE_TOKENS,
      }),
    ).toBe(true);
    expect(withinMcpResponseBudget({ bytes: MAX_MCP_RESPONSE_BYTES + 1, tokens: 1 })).toBe(false);
  });
});

describe('bounded text, sanitization, and truncation state', () => {
  it('sanitizes control characters and bidi overrides while preserving readable newlines as spaces', () => {
    expect(sanitizeText('line1\nline2\tindent\r')).toBe('line1 line2 indent ');
    expect(sanitizeText('a\u0000b\u001bc\u007fd\u0085e')).toBe('a\uFFFDb\uFFFDc\uFFFDd\uFFFDe');
    expect(sanitizeText('x\u202Ey\u2066z')).toBe('x\uFFFDy\uFFFDz');
    expect(sanitizeText('normal 世界 😀')).toBe('normal 世界 😀');
  });

  it('truncates only at code-point boundaries under an encoded UTF-8 byte ceiling and marks it', () => {
    const state = new TruncationState();
    const ctx: ProjectionContext = { token: TOKEN, truncation: state };
    const item = new ItemTruncation(state);
    const exact = '界'.repeat(10);
    const exactBytes = jsonStringContentBytes(exact);
    const unchanged = truncateEncodedString(exact, exactBytes);
    expect(unchanged).toEqual({ text: exact, truncated: false });
    const truncated = truncateEncodedString(exact, exactBytes - 1);
    expect(truncated.truncated).toBe(true);
    expect(jsonStringContentBytes(truncated.text)).toBeLessThanOrEqual(exactBytes - 1);
    expect([...truncated.text]).toHaveLength(9);
    const quotes = truncateEncodedString('a"b"c"d"e"f', 6);
    expect(jsonStringContentBytes(quotes.text)).toBeLessThanOrEqual(6);
    expect(quotes.truncated).toBe(true);
    const emoji = truncateEncodedString('😀😀😀', 5);
    expect(jsonStringContentBytes(emoji.text)).toBe(4);
    expect(emoji.text).toBe('😀');
    const bounded = boundText('x'.repeat(200), 32, ctx, item, '/message');
    expect(bounded).toHaveLength(32);
    expect(item.toDocument()).toEqual({ fields: ['/message'] });
    expect(state.toDocument()).toEqual({ truncated: true, reasons: ['text_limit'] });
  });

  it('redacts the active token exactly and never mutates other text', () => {
    const state = new TruncationState();
    const ctx: ProjectionContext = { token: TOKEN, truncation: state };
    const value = `prefix ${TOKEN} suffix`;
    expect(boundText(value, 512, ctx, undefined, '/')).toBe('prefix [REDACTED] suffix');
    expect(boundText('other spk_text remains evidence', 512, ctx, undefined, '/')).toBe(
      'other spk_text remains evidence',
    );
  });

  it('bounds properties to top-level primitives and arrays, counting drops with explicit markers', () => {
    const state = new TruncationState();
    const ctx: ProjectionContext = { token: TOKEN, truncation: state };
    const item = new ItemTruncation(state);
    const raw: Record<string, unknown> = {
      alpha: 'x'.repeat(300),
      beta: ['a', 'b', 'c', 'd', 'e'],
      gamma: { nested: true },
      empty_key_after_drop: 1,
      [`${'k'.repeat(65)}`]: 'long-key',
      [`${'b'.repeat(65)}`]: 1,
      a_token_leak: TOKEN,
      count: 2,
      ratio: 1.5,
      ok: true,
      nothing: null,
      arr_nested: ['ok', { dropped: true }, 'fine'],
      p1: 1,
      p2: 2,
      p3: 3,
      p4: 4,
      p5: 5,
    };
    const result = boundProperties(raw, ctx, item, '/payload/properties');
    expect(Object.keys(result.properties).length).toBeLessThanOrEqual(8);
    expect(result.properties.a_token_leak).toBe('[REDACTED]');
    expect(result.properties.beta).toEqual(['a', 'b', 'c', 'd']);
    expect(result.properties.gamma).toBeUndefined();
    expect(result.properties.arr_nested).toEqual(['ok', 'fine']);
    expect(String(result.properties.alpha).length).toBeLessThanOrEqual(256);
    expect(result.omitted).toBeGreaterThan(0);
    expect(item.toDocument()?.fields).toContain('/payload/properties');
    expect(item.toDocument()?.omittedProperties).toBeGreaterThan(0);
    expect(state.toDocument().truncated).toBe(true);
    expect(state.toDocument().reasons).toEqual(
      expect.arrayContaining(['property_limit', 'text_limit']),
    );
  });

  it('tracks omitted counts, hints, and deterministic reason ordering', () => {
    const state = new TruncationState();
    state.mark('property_limit');
    state.mark('text_limit');
    state.addOmitted('properties', 2);
    state.addOmitted('items', 1);
    state.setHint('reduce_limit');
    expect(state.toDocument()).toEqual({
      truncated: true,
      reasons: ['property_limit', 'text_limit'],
      omitted: { items: 1, properties: 2 },
      hint: { code: 'reduce_limit' },
    });
    const empty = new TruncationState();
    expect(empty.toDocument()).toEqual({ truncated: false, reasons: [] });
    expect(codePointCompare('a', 'b')).toBe(-1);
    expect(codePointCompare('A', 'a')).toBe(-1);
    expect(codePointCompare('same', 'same')).toBe(0);
  });
});

describe('Console deep links', () => {
  const base = {
    consoleOrigin: 'https://console.example',
    projectId: 'prj_checkout',
    environment: 'production',
    from: 1_700_000_000_000,
    to: 1_700_003_600_000,
  };

  it('builds deterministic /app links with encoded base and identity parameters', () => {
    const link = consoleEventLink(
      base,
      [
        ['event', '0190f5b0-0000-7000-8000-000000000001'],
        ['type', 'error'],
        ['name', 'runtime_error'],
      ],
      [['release', '1.4.2']],
    );
    expect(link.rel).toBe('console_event');
    const url = new URL(link.url);
    expect(url.origin).toBe('https://console.example');
    expect(url.pathname).toBe('/app/');
    expect(url.searchParams.get('project')).toBe('prj_checkout');
    expect(url.searchParams.get('environment')).toBe('production');
    expect(url.searchParams.get('range')).toBe('24h');
    expect(url.searchParams.get('source')).toBe('live');
    expect(url.searchParams.get('from')).toBe('1700000000000');
    expect(url.searchParams.get('to')).toBe('1700003600000');
    expect(url.searchParams.get('event')).toBe('0190f5b0-0000-7000-8000-000000000001');
    expect(url.searchParams.get('release')).toBe('1.4.2');
  });

  it('drops optional filters in contract order when a link would exceed 2048 characters', () => {
    const link = consolePerformanceLink(base, [
      ['query', 'q'.repeat(1_900)],
      ['metric', 'lcp'],
      ['release', '1.4.2'],
    ]);
    expect(link.url.length).toBeLessThanOrEqual(2048);
    const url = new URL(link.url);
    expect(url.searchParams.get('query')).toBeNull();
    expect(url.searchParams.get('metric')).toBe('lcp');
    expect(url.searchParams.get('release')).toBe('1.4.2');
    const longPath = `/${'p'.repeat(1_900)}`;
    const droppedLater = consolePerformanceLink(base, [
      ['metric', 'lcp'],
      ['pagePath', longPath],
    ]);
    expect(droppedLater.url.length).toBeLessThanOrEqual(2048);
    const laterUrl = new URL(droppedLater.url);
    expect(laterUrl.searchParams.get('metric')).toBeNull();
    expect(laterUrl.searchParams.get('pagePath')).toBeNull();
    expect(laterUrl.searchParams.get('project')).toBe('prj_checkout');
  });

  it('preserves identity parameters and never emits credentials or tokens', () => {
    const link = consoleEventLink(
      base,
      [['event', 'evt_1']],
      Array.from(
        { length: 20 },
        (_, i) => ['pagePath' as const, `/p${i}${'x'.repeat(120)}`] as const,
      ),
    );
    expect(link.url).toContain('event=evt_1');
    expect(link.url).not.toContain(TOKEN);
    expect(link.url).not.toContain('@');
    expect(link.url).toMatch(/^https:\/\/console\.example\/app\//u);
  });

  it('maps performance metrics and network initiators to protocol event names', () => {
    expect(['lcp', 'inp', 'cls', 'fcp', 'ttfb'].map((metric) => metricEventName(metric))).toEqual([
      'web_vital_lcp',
      'web_vital_inp',
      'web_vital_cls',
      'web_vital_fcp',
      'web_vital_ttfb',
    ]);
    expect(metricEventName('long_task')).toBe('long_task');
    expect(metricEventName('navigation')).toBe('navigation_timing');
    expect(metricEventName('resource_timing')).toBe('resource_request');
    expect(networkEventName('fetch')).toBe('fetch_request');
    expect(networkEventName('xhr')).toBe('xhr_request');
    expect(networkEventName('resource')).toBe('resource_request');
    const network = consoleNetworkLink(base, [
      ['initiator', 'fetch'],
      ['method', 'POST'],
      ['success', false],
    ]);
    const params = new URL(network.url).searchParams;
    expect(params.get('success')).toBe('false');
  });
});

describe('structured errors and exit codes', () => {
  it('redacts the active token and hides arbitrary error messages', () => {
    const sentinel = `Bearer ${TOKEN}`;
    const document = toErrorDocument(
      new ToolError('invalid_token', 'The machine token is invalid.', {
        issues: [{ path: sentinel, message: `leak ${TOKEN}` }],
      }),
      TOKEN,
    );
    expect(validateErrorDocument(document)).toEqual([]);
    const serialized = JSON.stringify(document);
    expect(serialized).not.toContain(TOKEN);
    expect(document.error.issues?.[0]?.message).toBe('leak [REDACTED]');
    const unknown = toToolError(new Error(`secret ${TOKEN}`));
    expect(unknown.code).toBe('internal_error');
    expect(JSON.stringify(toErrorDocument(unknown, TOKEN))).not.toContain(TOKEN);
  });

  it('maps stable error codes to documented CLI exits', () => {
    expect(exitCodeForErrorCode('invalid_arguments')).toBe(2);
    expect(exitCodeForErrorCode('invalid_window')).toBe(2);
    expect(exitCodeForErrorCode('configuration_invalid')).toBe(2);
    expect(exitCodeForErrorCode('missing_token')).toBe(3);
    expect(exitCodeForErrorCode('invalid_token')).toBe(3);
    expect(exitCodeForErrorCode('forbidden')).toBe(4);
    expect(exitCodeForErrorCode('rate_limited')).toBe(5);
    expect(exitCodeForErrorCode('api_unavailable')).toBe(6);
    expect(exitCodeForErrorCode('api_unreachable')).toBe(6);
    expect(exitCodeForErrorCode('api_timeout')).toBe(6);
    expect(exitCodeForErrorCode('redirect_rejected')).toBe(6);
    expect(exitCodeForErrorCode('api_response_invalid')).toBe(6);
    expect(exitCodeForErrorCode('api_response_too_large')).toBe(6);
    expect(exitCodeForErrorCode('output_budget_exceeded')).toBe(1);
    expect(exitCodeForErrorCode('internal_error')).toBe(1);
    const doc = toErrorDocument(
      new ToolError('rate_limited', 'rate', {
        retryable: true,
        httpStatus: 429,
        retryAfterSeconds: 30,
      }),
    );
    expect(doc.error).toMatchObject({ retryable: true, httpStatus: 429, retryAfterSeconds: 30 });
    expect(validateErrorDocument(doc)).toEqual([]);
  });
});
