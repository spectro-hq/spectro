export type TruncationReason =
  | 'text_limit'
  | 'frame_limit'
  | 'stack_byte_limit'
  | 'property_limit'
  | 'history_limit'
  | 'budget_limit';

export type TruncationHintCode =
  | 'narrow_window'
  | 'narrow_filters'
  | 'reduce_limit'
  | 'increase_limit';

export interface TruncationDocument {
  readonly truncated: boolean;
  readonly reasons: readonly TruncationReason[];
  readonly omitted?: {
    readonly items?: number;
    readonly frames?: number;
    readonly properties?: number;
    readonly historyRecords?: number;
  };
  readonly hint?: { readonly code: TruncationHintCode };
}

export interface ItemBoundsDocument {
  readonly fields: readonly string[];
  readonly omittedProperties?: number;
  readonly omittedFrames?: number;
}

export type OmittedKind = 'items' | 'frames' | 'properties' | 'historyRecords';

export class TruncationState {
  readonly #reasons = new Set<TruncationReason>();
  readonly #omitted: Record<OmittedKind, number> = {
    items: 0,
    frames: 0,
    properties: 0,
    historyRecords: 0,
  };
  #hint: TruncationHintCode | undefined;

  mark(reason: TruncationReason): void {
    this.#reasons.add(reason);
  }

  addOmitted(kind: OmittedKind, count: number): void {
    if (!Number.isSafeInteger(count) || count <= 0) return;
    this.#omitted[kind] += count;
  }

  setHint(code: TruncationHintCode): void {
    this.#hint = code;
  }

  get truncated(): boolean {
    return this.#reasons.size > 0;
  }

  toDocument(): TruncationDocument {
    // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
    const reasons = [...this.#reasons].sort();
    const omittedEntries = (Object.entries(this.#omitted) as [OmittedKind, number][]).filter(
      ([, value]) => value > 0,
    );
    const omitted =
      omittedEntries.length === 0
        ? undefined
        : (Object.fromEntries(omittedEntries) as NonNullable<TruncationDocument['omitted']>);
    if (reasons.length === 0) return { truncated: false, reasons: [] };
    return {
      truncated: true,
      reasons,
      ...(omitted === undefined ? {} : { omitted }),
      ...(this.#hint === undefined ? {} : { hint: { code: this.#hint } }),
    };
  }
}

export class ItemTruncation {
  readonly #state: TruncationState;
  readonly #fields = new Set<string>();
  #omittedProperties = 0;
  #omittedFrames = 0;

  constructor(state: TruncationState) {
    this.#state = state;
  }

  field(path: string, reason: TruncationReason): void {
    this.#fields.add(path);
    this.#state.mark(reason);
  }

  omitProperties(path: string, count: number): void {
    if (count <= 0) return;
    this.#omittedProperties += count;
    this.field(path, 'property_limit');
    this.#state.addOmitted('properties', count);
  }

  omitFrames(path: string, count: number, reason: 'frame_limit' | 'stack_byte_limit'): void {
    if (count <= 0) return;
    this.#omittedFrames += count;
    this.field(path, reason);
    this.#state.addOmitted('frames', count);
  }

  setOmittedFramesTotal(
    path: string,
    total: number,
    reason: 'frame_limit' | 'stack_byte_limit',
  ): void {
    const delta = total - this.#omittedFrames;
    if (delta <= 0) return;
    this.#omittedFrames = total;
    this.field(path, reason);
    this.#state.addOmitted('frames', delta);
  }

  toDocument(): ItemBoundsDocument | undefined {
    if (this.#fields.size === 0) return undefined;
    return {
      // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
      fields: [...this.#fields].sort(),
      ...(this.#omittedProperties > 0 ? { omittedProperties: this.#omittedProperties } : {}),
      ...(this.#omittedFrames > 0 ? { omittedFrames: this.#omittedFrames } : {}),
    };
  }
}

export interface ProjectionContext {
  readonly token: string;
  readonly truncation: TruncationState;
}

export function sanitizeText(value: string): string {
  let output = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) {
      output += ' ';
    } else if (
      codePoint <= 0x1f ||
      codePoint === 0x7f ||
      (codePoint >= 0x80 && codePoint <= 0x9f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2066 && codePoint <= 0x2069)
    ) {
      output += '\uFFFD';
    } else {
      output += character;
    }
  }
  return output;
}

export const CREDENTIAL_TOKEN_PATTERN = /spk_[A-Za-z0-9_-]{43}/u;

export function sanitizeWithToken(value: string, token: string): string {
  const sanitized = sanitizeText(value);
  const activeRedacted = token.length > 0 ? sanitized.replaceAll(token, '[REDACTED]') : sanitized;
  return activeRedacted.replace(/spk_[A-Za-z0-9_-]{43}/gu, '[REDACTED]');
}

export function containsCredentialMaterial(value: string, activeToken = ''): boolean {
  if (activeToken.length > 0 && value.includes(activeToken)) return true;
  return CREDENTIAL_TOKEN_PATTERN.test(value);
}

export function jsonStringContentBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8') - 2;
}

export function truncateEncodedString(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (jsonStringContentBytes(value) <= maxBytes) return { text: value, truncated: false };
  const codePoints = [...value];
  let low = 0;
  let high = codePoints.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = codePoints.slice(0, mid).join('');
    if (jsonStringContentBytes(candidate) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const text = codePoints.slice(0, Math.max(1, low)).join('');
  return { text, truncated: true };
}

export function boundText(
  raw: string,
  maxBytes: number,
  ctx: ProjectionContext,
  item: ItemTruncation | undefined,
  path: string,
  reason: TruncationReason = 'text_limit',
): string {
  const sanitized = sanitizeWithToken(raw, ctx.token);
  const bounded = truncateEncodedString(sanitized, maxBytes);
  if (bounded.truncated) {
    if (item === undefined) ctx.truncation.mark(reason);
    else item.field(path, reason);
  }
  return bounded.text;
}

export function boundOptionalText(
  raw: string | undefined,
  maxBytes: number,
  ctx: ProjectionContext,
  item: ItemTruncation | undefined,
  path: string,
  reason: TruncationReason = 'text_limit',
): string | undefined {
  return raw === undefined ? undefined : boundText(raw, maxBytes, ctx, item, path, reason);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function codePointCompare(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export type BoundedPropertyValue =
  | string
  | number
  | boolean
  | null
  | (string | number | boolean | null)[];

export interface BoundedPropertiesResult {
  readonly properties: Record<string, BoundedPropertyValue>;
  readonly omitted: number;
}

/**
 * Projects top-level telemetry properties to a bounded primitive/array shape.
 * Nested objects, oversized keys, and invalid entries are dropped and counted.
 */
export function boundProperties(
  raw: unknown,
  ctx: ProjectionContext,
  item: ItemTruncation,
  path: string,
): BoundedPropertiesResult {
  if (!isRecord(raw)) return { properties: {}, omitted: 0 };
  // oxlint-disable-next-line unicorn/no-array-sort -- the configured TypeScript lib predates toSorted.
  const keys = Object.keys(raw).sort(codePointCompare);
  const properties: Record<string, BoundedPropertyValue> = {};
  let kept = 0;
  let omitted = 0;
  for (const rawKey of keys) {
    if (kept >= 8) {
      omitted += 1;
      continue;
    }
    const key = sanitizeWithToken(rawKey, ctx.token);
    if (key.length === 0 || key.length > 64 || key.includes('\uFFFD')) {
      omitted += 1;
      continue;
    }
    if (Object.hasOwn(properties, key)) {
      omitted += 1;
      continue;
    }
    const value = raw[rawKey];
    if (typeof value === 'string') {
      const bounded = truncateEncodedString(sanitizeWithToken(value, ctx.token), 256);
      if (bounded.truncated) item.field(path, 'text_limit');
      properties[key] = bounded.text;
      kept += 1;
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        omitted += 1;
        continue;
      }
      properties[key] = value;
      kept += 1;
    } else if (typeof value === 'boolean' || value === null) {
      properties[key] = value;
      kept += 1;
    } else if (Array.isArray(value)) {
      const items: (string | number | boolean | null)[] = [];
      let dropped = false;
      for (const entry of value) {
        if (items.length >= 4) {
          dropped = true;
          break;
        }
        if (typeof entry === 'string') {
          const bounded = truncateEncodedString(sanitizeWithToken(entry, ctx.token), 128);
          if (bounded.truncated) item.field(path, 'text_limit');
          items.push(bounded.text);
        } else if (typeof entry === 'number') {
          if (Number.isFinite(entry)) items.push(entry);
          else dropped = true;
        } else if (typeof entry === 'boolean' || entry === null) {
          items.push(entry);
        } else {
          dropped = true;
        }
      }
      if (dropped) {
        item.field(path, 'property_limit');
        omitted += 1;
      }
      properties[key] = items;
      kept += 1;
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) item.omitProperties(path, omitted);
  return { properties, omitted };
}
