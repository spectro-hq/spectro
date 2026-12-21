import { z } from 'zod';
import { fetchApiJson } from './auth-client.js';

import {
  boundedString,
  buildProjectQueryUrl,
  parseBaseSearch,
  type BaseScopedSearch,
  type ProjectRangeQueryInput,
} from './event-query.js';
import {
  enrichedFilterParams,
  parseEnrichedFilterSearch,
  type EnrichedFilterSearch,
} from './timeseries-query.js';

export const networkInitiatorSchema = z.enum(['fetch', 'xhr', 'resource']);

const networkGroupSchema = z.object({
  initiator: networkInitiatorSchema,
  method: z.string(),
  url: z.string(),
  pagePath: z.string().optional(),
  requestCount: z.number().int().nonnegative(),
  failureCount: z.number().int().nonnegative(),
  affectedSessionCount: z.number().int().nonnegative(),
  averageDuration: z.number().nonnegative(),
  p75Duration: z.number().nonnegative(),
  p95Duration: z.number().nonnegative(),
  status2xxCount: z.number().int().nonnegative(),
  status3xxCount: z.number().int().nonnegative(),
  status4xxCount: z.number().int().nonnegative(),
  status5xxCount: z.number().int().nonnegative(),
  transportFailureCount: z.number().int().nonnegative(),
  firstSeen: z.number().int().nonnegative(),
  lastSeen: z.number().int().nonnegative(),
  latestEventId: z.string(),
  latestStatus: z.number().int().nonnegative().optional(),
  latestRelease: z.string().optional(),
});

const networkPageSchema = z.object({
  data: z.array(networkGroupSchema),
  nextCursor: z.string().optional(),
});

export type NetworkInitiator = z.infer<typeof networkInitiatorSchema>;
export type NetworkGroup = z.infer<typeof networkGroupSchema>;
export type NetworkPage = z.infer<typeof networkPageSchema>;

export function formatNetworkTarget(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return value;
    return `${url.host}${url.pathname}`;
  } catch {
    return value;
  }
}

export interface NetworkSearch extends BaseScopedSearch, Omit<EnrichedFilterSearch, 'query'> {
  readonly initiator?: NetworkInitiator | undefined;
  readonly method?: string | undefined;
  readonly success?: boolean | undefined;
  readonly release?: string | undefined;
}

export function parseNetworkSearch(search: Record<string, unknown>): NetworkSearch {
  const initiator = networkInitiatorSchema.safeParse(search.initiator);
  const method = boundedString(search.method, 16);
  const release = boundedString(search.release, 128);
  return {
    ...parseBaseSearch(search, '24h'),
    ...(initiator.success ? { initiator: initiator.data } : {}),
    ...(method && /^[A-Z]{1,16}$/.test(method) ? { method } : {}),
    ...(search.success === true || search.success === 'true' ? { success: true } : {}),
    ...(search.success === false || search.success === 'false' ? { success: false } : {}),
    ...(release ? { release } : {}),
    ...parseEnrichedFilterSearch(search, { allowQuery: false }),
  };
}

export interface NetworkQueryInput
  extends ProjectRangeQueryInput, Omit<EnrichedFilterSearch, 'query'> {
  readonly initiator?: NetworkInitiator;
  readonly method?: string;
  readonly success?: boolean;
  readonly release?: string;
}

export function buildNetworkQueryUrl(input: NetworkQueryInput): string {
  const { pagePath, ...rest } = input;
  return buildProjectQueryUrl('network', input, [
    ['initiator', input.initiator],
    ['method', input.method],
    ['success', input.success === undefined ? undefined : String(input.success)],
    ['pagePath', pagePath],
    ['release', input.release],
    ...enrichedFilterParams(rest),
  ]);
}

export async function fetchNetworkPage(input: {
  readonly query: NetworkQueryInput;
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<NetworkPage> {
  return fetchApiJson({
    url: buildNetworkQueryUrl(input.query),
    schema: networkPageSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Network query failed',
  });
}
