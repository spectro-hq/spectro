import type { TraceContext } from '@spectro/protocol';

export type TracePropagationTargets = boolean | readonly (string | RegExp)[];

export interface TracePropagation {
  header?: string;
  context?: TraceContext;
}

const TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/u;

export function prepareTraceparent(existing: string | null | undefined): TracePropagation {
  if (existing !== undefined && existing !== null) {
    const parsed = parseTraceparent(existing);
    return parsed === undefined ? {} : { context: parsed };
  }

  const traceId = randomHex(16);
  const spanId = randomHex(8);
  if (traceId === undefined || spanId === undefined) return {};
  const context = { traceId, spanId };
  return { header: `00-${traceId}-${spanId}-01`, context };
}

export function shouldPropagateTrace(
  targets: TracePropagationTargets | undefined,
  requestUrl: string,
  navigationUrl: string | undefined,
  ingestionUrl: string | undefined,
): boolean {
  if (targets === undefined || targets === false || requestUrl === ingestionUrl) return false;
  if (targets === true) return isSameOrigin(requestUrl, navigationUrl);
  for (const target of targets) {
    try {
      if (typeof target === 'string') {
        if (matchesStringTarget(target, requestUrl, navigationUrl)) return true;
      } else if (target instanceof RegExp) {
        target.lastIndex = 0;
        const matched = target.test(requestUrl);
        target.lastIndex = 0;
        if (matched) return true;
      }
    } catch {
      // Invalid or hostile matchers disable that target without affecting the request.
    }
  }
  return false;
}

function parseTraceparent(value: string): TraceContext | undefined {
  const match = TRACEPARENT_PATTERN.exec(value.trim());
  const traceId = match?.[1];
  const spanId = match?.[2];
  if (
    traceId === undefined ||
    spanId === undefined ||
    /^0+$/u.test(traceId) ||
    /^0+$/u.test(spanId)
  ) {
    return undefined;
  }
  return { traceId, spanId };
}

function isSameOrigin(requestUrl: string, navigationUrl: string | undefined): boolean {
  if (navigationUrl === undefined) return false;
  try {
    const request = new URL(requestUrl);
    const navigation = new URL(navigationUrl);
    return (
      (request.protocol === 'http:' || request.protocol === 'https:') &&
      (navigation.protocol === 'http:' || navigation.protocol === 'https:') &&
      request.origin === navigation.origin
    );
  } catch {
    return false;
  }
}

function matchesStringTarget(
  target: string,
  requestUrl: string,
  navigationUrl: string | undefined,
): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  const parsed = new URL(trimmed, navigationUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.pathname === '/' && parsed.search === '' && parsed.hash === '') {
    return new URL(requestUrl).origin === parsed.origin;
  }
  const prefix = `${parsed.origin}${parsed.pathname}`;
  return requestUrl.startsWith(prefix);
}

function randomHex(byteLength: number): string | undefined {
  try {
    const crypto = globalThis.crypto;
    if (crypto === undefined) return undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const bytes = new Uint8Array(byteLength);
      crypto.getRandomValues(bytes);
      if (bytes.every((value) => value === 0)) continue;
      return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    return undefined;
  }
  return undefined;
}
