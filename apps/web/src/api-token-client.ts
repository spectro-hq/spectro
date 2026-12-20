import { z } from 'zod';

import { csrfJsonHeaders, fetchApiJson, readApiErrorMessage } from './auth-client.js';

export const machineTokenScopeSchema = z.enum(['releases:write', 'telemetry:read']);
export type MachineTokenScope = z.infer<typeof machineTokenScopeSchema>;

const apiTokenSummarySchema = z.object({
  id: z.string().regex(/^tok_[A-Za-z0-9_-]{1,120}$/),
  organizationId: z.string().regex(/^org_[A-Za-z0-9_-]{1,120}$/),
  label: z.string(),
  tokenHint: z.string(),
  scopes: z.array(machineTokenScopeSchema),
  projectIds: z.array(z.string()),
  environments: z.array(z.string()),
  createdBy: z.string(),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
  lastUsedAt: z.string().datetime().nullable(),
});

const apiTokenPageSchema = z.object({
  data: z.array(apiTokenSummarySchema),
  nextCursor: z.string().optional(),
});

const createdApiTokenSchema = z.object({
  token: z.string().regex(/^spk_[A-Za-z0-9_-]{43}$/),
  metadata: apiTokenSummarySchema,
});

export type ApiToken = z.infer<typeof apiTokenSummarySchema>;
export type ApiTokenPage = z.infer<typeof apiTokenPageSchema>;
export type CreatedApiToken = z.infer<typeof createdApiTokenSchema>;

export class ApiTokenRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiTokenRequestError';
    this.status = status;
  }
}

async function errorFromResponse(response: Response): Promise<ApiTokenRequestError> {
  return new ApiTokenRequestError(
    await readApiErrorMessage(response, `API token request failed with status ${response.status}.`),
    response.status,
  );
}

function tokenPath(organizationId: string): string {
  return `/v1/organizations/${encodeURIComponent(organizationId)}/api-tokens`;
}

export async function fetchApiTokens(input: {
  readonly organizationId: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}): Promise<ApiTokenPage> {
  const query = new URLSearchParams({ limit: String(input.limit ?? 50) });
  if (input.cursor !== undefined) query.set('cursor', input.cursor);
  return fetchApiJson({
    url: `${tokenPath(input.organizationId)}?${query.toString()}`,
    schema: apiTokenPageSchema,
    signal: input.signal,
    fallbackError: 'API token request failed',
    createError: (message, status) => new ApiTokenRequestError(message, status),
  });
}

export async function createApiToken(input: {
  readonly organizationId: string;
  readonly label: string;
  readonly scopes: readonly MachineTokenScope[];
  readonly projectIds: readonly string[];
  readonly environments: readonly string[];
  readonly expiresInDays?: number;
  readonly expiresAt?: string;
}): Promise<CreatedApiToken> {
  const response = await fetch(tokenPath(input.organizationId), {
    method: 'POST',
    credentials: 'same-origin',
    headers: await csrfJsonHeaders(),
    body: JSON.stringify({
      label: input.label,
      scopes: input.scopes,
      projectIds: input.projectIds,
      environments: input.environments,
      ...(input.expiresInDays === undefined ? {} : { expiresInDays: input.expiresInDays }),
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    }),
  });
  if (!response.ok) throw await errorFromResponse(response);
  return createdApiTokenSchema.parse(await response.json());
}

export async function revokeApiToken(input: {
  readonly organizationId: string;
  readonly tokenId: string;
}): Promise<void> {
  const response = await fetch(
    `${tokenPath(input.organizationId)}/${encodeURIComponent(input.tokenId)}`,
    {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: await csrfJsonHeaders(),
    },
  );
  if (!response.ok) throw await errorFromResponse(response);
}
