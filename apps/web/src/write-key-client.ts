import { z } from 'zod';

import { csrfJsonHeaders, fetchApiJson, readApiErrorMessage } from './auth-client.js';

const keySummarySchema = z.object({
  id: z.string().regex(/^key_[A-Za-z0-9_-]{1,120}$/),
  environment: z.string(),
  label: z.string(),
  keyHint: z.string(),
  allowedOrigins: z.array(z.string()),
  createdAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
});

const keyListSchema = z.object({
  data: z.array(keySummarySchema),
  ingestionEndpoint: z.string().url(),
});

const createdKeySchema = z.object({
  key: z.string().regex(/^spk_[A-Za-z0-9_-]{43}$/),
  metadata: keySummarySchema,
});

export type ProjectWriteKey = z.infer<typeof keySummarySchema>;
export type ProjectWriteKeyList = z.infer<typeof keyListSchema>;
export type CreatedProjectWriteKey = z.infer<typeof createdKeySchema>;

export class ProjectWriteKeyRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ProjectWriteKeyRequestError';
    this.status = status;
  }
}

async function errorFromResponse(response: Response): Promise<ProjectWriteKeyRequestError> {
  return new ProjectWriteKeyRequestError(
    await readApiErrorMessage(
      response,
      `Project key request failed with status ${response.status}.`,
    ),
    response.status,
  );
}

function keyPath(projectId: string, environment: string): string {
  return `/v1/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(environment)}/write-keys`;
}

export async function fetchProjectWriteKeys(input: {
  readonly projectId: string;
  readonly environment: string;
  readonly signal?: AbortSignal;
}): Promise<ProjectWriteKeyList> {
  return fetchApiJson({
    url: keyPath(input.projectId, input.environment),
    schema: keyListSchema,
    signal: input.signal,
    fallbackError: 'Project key request failed',
    createError: (message, status) => new ProjectWriteKeyRequestError(message, status),
  });
}

export async function createProjectWriteKey(input: {
  readonly projectId: string;
  readonly environment: string;
  readonly label: string;
  readonly allowedOrigins: readonly string[];
}): Promise<CreatedProjectWriteKey> {
  const response = await fetch(keyPath(input.projectId, input.environment), {
    method: 'POST',
    credentials: 'same-origin',
    headers: await csrfJsonHeaders(),
    body: JSON.stringify({
      environment: input.environment,
      label: input.label,
      allowedOrigins: input.allowedOrigins,
    }),
  });
  if (!response.ok) throw await errorFromResponse(response);
  return createdKeySchema.parse(await response.json());
}

export async function revokeProjectWriteKey(input: {
  readonly projectId: string;
  readonly environment: string;
  readonly keyId: string;
}): Promise<void> {
  const response = await fetch(
    `${keyPath(input.projectId, input.environment)}/${encodeURIComponent(input.keyId)}`,
    {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: await csrfJsonHeaders(),
    },
  );
  if (!response.ok) throw await errorFromResponse(response);
}
