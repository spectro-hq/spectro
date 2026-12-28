import { z } from 'zod';

const MAX_QUERY_RANGE_MS = 31 * 24 * 60 * 60 * 1_000;

export const integerInputSchema = z
  .union([z.number(), z.string().regex(/^\d+$/, 'must be an unsigned integer')])
  .transform(Number)
  .pipe(z.number().int().nonnegative().safe());

export function validateQueryTimeRange(
  value: { readonly from: number; readonly to: number },
  context: z.RefinementCtx,
): void {
  if (value.from > value.to) {
    context.addIssue({
      code: 'custom',
      path: ['from'],
      message: 'must be less than or equal to to',
    });
  }
  if (value.to - value.from > MAX_QUERY_RANGE_MS) {
    context.addIssue({
      code: 'custom',
      path: ['to'],
      message: 'query range must not exceed 31 days',
    });
  }
}

const CANONICAL_BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u;
const FORBIDDEN_CURSOR_KEYS = ['__proto__', 'constructor', 'prototype'] as const;

export function encodeBase64UrlCursor(cursor: unknown): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeBase64UrlCursor<T>(
  value: string,
  schema: z.ZodType<T>,
  createError: () => Error,
): T {
  if (!CANONICAL_BASE64URL_PATTERN.test(value)) {
    throw createError();
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
      throw createError();
    }
    for (const key of FORBIDDEN_CURSOR_KEYS) {
      if (Object.prototype.hasOwnProperty.call(decoded, key)) {
        throw createError();
      }
    }
    const result = schema.safeParse(decoded);
    if (!result.success) throw createError();
    return result.data;
  } catch {
    throw createError();
  }
}
