import { z } from 'zod';
import {
  apiReadHeaders,
  fetchApiJson,
  fetchConsoleSession,
  hostedConsole,
  readApiErrorMessage,
} from './auth-client.js';

import {
  boundedString,
  buildProjectQueryUrl,
  isEventName,
  parseBaseSearch,
  type BaseScopedSearch,
  type ProjectRangeQueryInput,
} from './event-query.js';
import {
  enrichedFilterParams,
  parseEnrichedFilterSearch,
  type EnrichedFilterSearch,
} from './timeseries-query.js';

const issueSchema = z.object({
  fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
  name: z.string().optional(),
  message: z.string(),
  occurrenceCount: z.number().int().nonnegative(),
  affectedSessionCount: z.number().int().nonnegative(),
  affectedUserCount: z.number().int().nonnegative(),
  firstSeen: z.number().int().nonnegative(),
  lastSeen: z.number().int().nonnegative(),
  latestEventId: z.string(),
  latestPagePath: z.string().optional(),
  latestRelease: z.string().optional(),
  status: z.enum(['open', 'resolved', 'ignored']).default('open'),
  statusUpdatedAt: z.string().datetime().optional(),
});

const issuePageSchema = z.object({
  data: z.array(issueSchema),
  nextCursor: z.string().optional(),
});

const issueHistorySchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
      previousStatus: z.enum(['open', 'resolved', 'ignored']).optional(),
      status: z.enum(['open', 'resolved', 'ignored']),
      actorId: z.string().optional(),
      changedAt: z.string().datetime(),
    }),
  ),
});

export type ErrorIssue = z.infer<typeof issueSchema>;
export type IssuePage = z.infer<typeof issuePageSchema>;
export type IssueStatus = ErrorIssue['status'];
export type IssueHistory = z.infer<typeof issueHistorySchema>;

export interface IssueSearch extends BaseScopedSearch, EnrichedFilterSearch {
  readonly name?: string | undefined;
  readonly release?: string | undefined;
  readonly status?: IssueStatus | undefined;
  readonly issue?: string | undefined;
}

export function parseIssueSearch(search: Record<string, unknown>): IssueSearch {
  const name = boundedString(search.name, 64);
  const release = boundedString(search.release, 128);
  const issue = boundedString(search.issue, 32);
  const status =
    search.status === 'open' || search.status === 'resolved' || search.status === 'ignored'
      ? search.status
      : undefined;

  return {
    ...parseBaseSearch(search, '24h'),
    ...(name !== undefined && isEventName(name) ? { name } : {}),
    ...(release === undefined ? {} : { release }),
    ...(status === undefined ? {} : { status }),
    ...(issue !== undefined && /^[0-9a-f]{32}$/.test(issue) ? { issue } : {}),
    ...parseEnrichedFilterSearch(search),
  };
}

export interface IssueQueryInput extends ProjectRangeQueryInput, EnrichedFilterSearch {
  readonly name?: string;
  readonly release?: string;
  readonly status?: IssueStatus;
}

export function buildIssueQueryUrl(input: IssueQueryInput): string {
  return buildProjectQueryUrl('issues', input, [
    ['name', input.name],
    ['release', input.release],
    ['status', input.status],
    ...enrichedFilterParams(input),
  ]);
}

export async function fetchIssuePage(input: {
  readonly query: IssueQueryInput;
  readonly token: string;
  readonly signal?: AbortSignal;
}): Promise<IssuePage> {
  return fetchApiJson({
    url: buildIssueQueryUrl(input.query),
    schema: issuePageSchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Issue query failed',
  });
}

export async function updateIssueStatus(input: {
  readonly projectId: string;
  readonly environment: string;
  readonly fingerprint: string;
  readonly status: IssueStatus;
  readonly token: string;
}): Promise<{
  readonly fingerprint: string;
  readonly status: IssueStatus;
  readonly updatedAt: string;
}> {
  const csrfToken = hostedConsole ? (await fetchConsoleSession()).csrfToken : undefined;
  const response = await fetch(
    `/v1/projects/${encodeURIComponent(input.projectId)}/issues/${input.fingerprint}`,
    {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: {
        ...apiReadHeaders(input.token),
        ...(csrfToken === undefined ? {} : { 'x-csrf-token': csrfToken }),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ environment: input.environment, status: input.status }),
    },
  );
  if (!response.ok) {
    throw new Error(
      await readApiErrorMessage(
        response,
        `Issue lifecycle update failed with status ${response.status}.`,
      ),
    );
  }
  return z
    .object({
      fingerprint: z.string().regex(/^[0-9a-f]{32}$/),
      status: z.enum(['open', 'resolved', 'ignored']),
      updatedAt: z.string().datetime(),
    })
    .parse(await response.json());
}

export async function fetchIssueHistory(input: {
  readonly projectId: string;
  readonly environment: string;
  readonly fingerprint: string;
  readonly token: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}): Promise<IssueHistory> {
  const parameters = new URLSearchParams({
    environment: input.environment,
    limit: String(input.limit ?? 10),
  });
  return fetchApiJson({
    url: `/v1/projects/${encodeURIComponent(input.projectId)}/issues/${input.fingerprint}/history?${parameters.toString()}`,
    schema: issueHistorySchema,
    token: input.token,
    signal: input.signal,
    fallbackError: 'Issue lifecycle history failed',
  });
}
