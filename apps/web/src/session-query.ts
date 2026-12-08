import { boundedString, parseBaseSearch, type BaseScopedSearch } from './event-query.js';

export interface SessionSearch extends BaseScopedSearch {
  readonly event?: string | undefined;
}

export function parseSessionSearch(search: Record<string, unknown>): SessionSearch {
  const event = boundedString(search.event, 128);
  return {
    ...parseBaseSearch(search, '24h'),
    ...(event === undefined ? {} : { event }),
  };
}
