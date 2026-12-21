export type DeepLinkRel =
  | 'console_issues'
  | 'console_issue'
  | 'console_events'
  | 'console_event'
  | 'console_session'
  | 'console_releases'
  | 'console_performance'
  | 'console_network';

export interface DeepLink {
  readonly rel: DeepLinkRel;
  readonly url: string;
}

export interface DeepLinkBase {
  readonly consoleOrigin: string;
  readonly projectId: string;
  readonly environment: string;
  readonly from: number;
  readonly to: number;
}

export type QueryValue = string | number | boolean | undefined;

const DROP_ORDER = [
  'query',
  'userId',
  'anonymousId',
  'traceId',
  'tagKey',
  'tagValue',
  'browserName',
  'osName',
  'deviceType',
  'status',
  'release',
  'metric',
  'initiator',
  'method',
  'success',
  'pagePath',
  'name',
] as const;

const MAX_DEEP_LINK_LENGTH = 2048;

function presentEntries(entries: readonly (readonly [string, QueryValue])[]): [string, string][] {
  const output: [string, string][] = [];
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    output.push([key, typeof value === 'string' ? value : String(value)]);
  }
  return output;
}

export function buildDeepLink(input: {
  readonly base: DeepLinkBase;
  readonly rel: DeepLinkRel;
  readonly path: string;
  readonly optional?: readonly (readonly [string, QueryValue])[];
  readonly identity?: readonly (readonly [string, QueryValue])[];
}): DeepLink {
  const { base } = input;
  const baseParams: [string, string][] = [
    ['project', base.projectId],
    ['environment', base.environment],
    ['range', '24h'],
    ['source', 'live'],
    ['from', String(base.from)],
    ['to', String(base.to)],
  ];
  const identity = presentEntries(input.identity ?? []);
  const optional = presentEntries(input.optional ?? []);
  const build = (entries: readonly [string, string][]): string => {
    const params = new URLSearchParams();
    for (const [key, value] of [...baseParams, ...entries, ...identity]) params.append(key, value);
    return `${base.consoleOrigin}${input.path}?${params.toString()}`;
  };
  let entries = [...optional];
  let url = build(entries);
  for (const key of DROP_ORDER) {
    if (url.length <= MAX_DEEP_LINK_LENGTH) break;
    if (!entries.some(([entryKey]) => entryKey === key)) continue;
    entries = entries.filter(([entryKey]) => entryKey !== key);
    url = build(entries);
  }
  if (url.length > MAX_DEEP_LINK_LENGTH) {
    throw new Error('Deep link exceeds the contract length limit');
  }
  return { rel: input.rel, url };
}

export function metricEventName(metric: string): string {
  switch (metric) {
    case 'lcp':
    case 'inp':
    case 'cls':
    case 'fcp':
    case 'ttfb':
      return `web_vital_${metric}`;
    case 'navigation':
      return 'navigation_timing';
    case 'resource_timing':
      return 'resource_request';
    default:
      return metric;
  }
}

export function networkEventName(initiator: string): string {
  switch (initiator) {
    case 'fetch':
      return 'fetch_request';
    case 'xhr':
      return 'xhr_request';
    case 'resource':
      return 'resource_request';
    default:
      return initiator;
  }
}

export function consoleIssuesLink(
  base: DeepLinkBase,
  optional: readonly (readonly [string, QueryValue])[] = [],
  identity: readonly (readonly [string, QueryValue])[] = [],
): DeepLink {
  return buildDeepLink({ base, rel: 'console_issue', path: '/app/issues', optional, identity });
}

export function consoleIssuesListLink(
  base: DeepLinkBase,
  optional: readonly (readonly [string, QueryValue])[] = [],
): DeepLink {
  return buildDeepLink({ base, rel: 'console_issues', path: '/app/issues', optional });
}

export function consoleEventsLink(
  base: DeepLinkBase,
  optional: readonly (readonly [string, QueryValue])[] = [],
): DeepLink {
  return buildDeepLink({ base, rel: 'console_events', path: '/app/', optional });
}

export function consoleEventLink(
  base: DeepLinkBase,
  identity: readonly (readonly [string, QueryValue])[],
  optional: readonly (readonly [string, QueryValue])[] = [],
): DeepLink {
  return buildDeepLink({ base, rel: 'console_event', path: '/app/', optional, identity });
}

export function consoleSessionLink(
  base: DeepLinkBase,
  sessionId: string,
  optional: readonly (readonly [string, QueryValue])[] = [],
  identity: readonly (readonly [string, QueryValue])[] = [],
): DeepLink {
  return buildDeepLink({
    base,
    rel: 'console_session',
    path: `/app/sessions/${encodeURIComponent(sessionId)}`,
    optional,
    identity,
  });
}

export function consoleReleasesLink(base: DeepLinkBase): DeepLink {
  return buildDeepLink({ base, rel: 'console_releases', path: '/app/releases' });
}

export function consolePerformanceLink(
  base: DeepLinkBase,
  optional: readonly (readonly [string, QueryValue])[] = [],
): DeepLink {
  return buildDeepLink({ base, rel: 'console_performance', path: '/app/performance', optional });
}

export function consoleNetworkLink(
  base: DeepLinkBase,
  optional: readonly (readonly [string, QueryValue])[] = [],
): DeepLink {
  return buildDeepLink({ base, rel: 'console_network', path: '/app/network', optional });
}
