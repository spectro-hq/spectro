import type { EventType } from '@spectro/protocol';
import { z } from 'zod';

export const TAG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

export const deviceTypeSchema = z.enum(['desktop', 'mobile', 'tablet', 'unknown']);
export type DeviceType = z.infer<typeof deviceTypeSchema>;

export const searchQuerySchema = z.string().trim().min(1).max(128);

export const enrichedDimensionFilterShape = {
  userId: z.string().min(1).max(256),
  anonymousId: z.string().min(1).max(256),
  pagePath: z.string().min(1).max(2_048),
  traceId: z.string().min(1).max(64),
  tagKey: z.string().regex(TAG_KEY_PATTERN, 'must be a valid protocol tag key'),
  tagValue: z.string().max(2_048),
  browserName: z.string().min(1).max(128),
  osName: z.string().min(1).max(128),
  deviceType: deviceTypeSchema,
} as const;

export const enrichedDimensionFilterPartials = {
  userId: true,
  anonymousId: true,
  pagePath: true,
  traceId: true,
  tagKey: true,
  tagValue: true,
  browserName: true,
  osName: true,
  deviceType: true,
} as const;

export interface EnrichedDimensionFilters {
  readonly userId?: string;
  readonly anonymousId?: string;
  readonly pagePath?: string;
  readonly traceId?: string;
  readonly tagKey?: string;
  readonly tagValue?: string;
  readonly browserName?: string;
  readonly osName?: string;
  readonly deviceType?: DeviceType;
}

export function validateTagFilterPair(
  value: { readonly tagKey?: string | undefined; readonly tagValue?: string | undefined },
  context: z.RefinementCtx,
): void {
  const hasKey = value.tagKey !== undefined;
  const hasValue = value.tagValue !== undefined;
  if (hasKey && !hasValue) {
    context.addIssue({
      code: 'custom',
      path: ['tagValue'],
      message: 'must be provided when tagKey is set',
    });
  }
  if (!hasKey && hasValue) {
    context.addIssue({
      code: 'custom',
      path: ['tagKey'],
      message: 'must be provided when tagValue is set',
    });
  }
}

export function validateQuerySearchRestriction(
  value: { readonly type?: EventType | undefined; readonly query?: string | undefined },
  context: z.RefinementCtx,
): void {
  if (value.query !== undefined && value.type !== 'error' && value.type !== 'interaction') {
    context.addIssue({
      code: 'custom',
      path: ['query'],
      message: 'query filter is only permitted when type is error or interaction',
    });
  }
}

export function pickEnrichedDimensionFilters(data: {
  readonly userId?: string | undefined;
  readonly anonymousId?: string | undefined;
  readonly pagePath?: string | undefined;
  readonly traceId?: string | undefined;
  readonly tagKey?: string | undefined;
  readonly tagValue?: string | undefined;
  readonly browserName?: string | undefined;
  readonly osName?: string | undefined;
  readonly deviceType?: DeviceType | undefined;
}): EnrichedDimensionFilters {
  return {
    ...(data.userId === undefined ? {} : { userId: data.userId }),
    ...(data.anonymousId === undefined ? {} : { anonymousId: data.anonymousId }),
    ...(data.pagePath === undefined ? {} : { pagePath: data.pagePath }),
    ...(data.traceId === undefined ? {} : { traceId: data.traceId }),
    ...(data.tagKey === undefined ? {} : { tagKey: data.tagKey }),
    ...(data.tagValue === undefined ? {} : { tagValue: data.tagValue }),
    ...(data.browserName === undefined ? {} : { browserName: data.browserName }),
    ...(data.osName === undefined ? {} : { osName: data.osName }),
    ...(data.deviceType === undefined ? {} : { deviceType: data.deviceType }),
  };
}
