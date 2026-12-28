import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { requireConsoleSession, type HostedAuthOptions } from './hosted-auth.js';
import type { WorkspacePage } from './workspaces.js';

export const machineTokenScopes = ['releases:write', 'telemetry:read'] as const;
export type MachineTokenScope = (typeof machineTokenScopes)[number];

const organizationId = z.string().regex(/^org_[A-Za-z0-9_-]{1,120}$/);
const projectId = z.string().regex(/^prj_[A-Za-z0-9_-]{1,120}$/);
const tokenId = z.string().regex(/^tok_[A-Za-z0-9_-]{1,120}$/);
const environment = z.string().trim().min(1).max(64);
const organizationPathSchema = z.object({ organizationId }).strict();
const tokenPathSchema = z.object({ organizationId, tokenId }).strict();
const tokenListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: tokenId.optional(),
  })
  .strict();

function uniqueItems(value: readonly string[]): boolean {
  return new Set(value).size === value.length;
}

export const createApiTokenSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    scopes: z.array(z.enum(machineTokenScopes)).min(1).max(2).refine(uniqueItems, {
      message: 'Scopes must be unique.',
    }),
    projectIds: z.array(projectId).max(100).default([]).refine(uniqueItems, {
      message: 'Projects must be unique.',
    }),
    environments: z.array(environment).max(100).default([]).refine(uniqueItems, {
      message: 'Environments must be unique.',
    }),
    expiresInDays: z.number().int().min(1).max(365).optional(),
    expiresAt: z.string().datetime().optional(),
  })
  .strict()
  .refine((value) => value.expiresInDays === undefined || value.expiresAt === undefined, {
    message: 'Specify either expiresInDays or expiresAt, not both.',
    path: ['expiresAt'],
  });

export interface ApiTokenSummary {
  readonly id: string;
  readonly organizationId: string;
  readonly label: string;
  readonly tokenHint: string;
  readonly scopes: readonly MachineTokenScope[];
  readonly projectIds: readonly string[];
  readonly environments: readonly string[];
  readonly createdBy: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface CreatedApiToken {
  readonly token: string;
  readonly metadata: ApiTokenSummary;
}

export interface ApiTokenScopeInput {
  readonly userId: string;
  readonly organizationId: string;
}

export interface ApiTokenStore {
  list(
    input: ApiTokenScopeInput & {
      readonly limit: number;
      readonly cursor?: string | undefined;
    },
  ): Promise<WorkspacePage<ApiTokenSummary>>;
  create(
    input: ApiTokenScopeInput & {
      readonly label: string;
      readonly scopes: readonly MachineTokenScope[];
      readonly projectIds: readonly string[];
      readonly environments: readonly string[];
      readonly expiresInDays?: number;
      readonly expiresAt?: Date;
    },
  ): Promise<CreatedApiToken>;
  revoke(input: ApiTokenScopeInput & { readonly tokenId: string }): Promise<void>;
}

export type MachineTokenAuthorization =
  | {
      readonly status: 'authorized';
      readonly tokenId: string;
      readonly lastUsedAt: Date | null;
    }
  | { readonly status: 'unauthorized' }
  | { readonly status: 'forbidden' };

export interface MachineTokenAuthorizer {
  authorize(input: {
    readonly token: string;
    readonly projectId: string;
    readonly environment: string;
    readonly scope: MachineTokenScope;
  }): Promise<MachineTokenAuthorization>;
  authorizeProject?(input: {
    readonly token: string;
    readonly projectId: string;
    readonly scope: MachineTokenScope;
  }): Promise<MachineTokenAuthorization>;
  touchLastUsed(tokenId: string): Promise<void>;
}

export class ApiTokenAccessDeniedError extends Error {
  constructor() {
    super('API token access denied');
    this.name = 'ApiTokenAccessDeniedError';
  }
}

export class ApiTokenNotFoundError extends Error {
  constructor() {
    super('API token not found');
    this.name = 'ApiTokenNotFoundError';
  }
}

export class ApiTokenRequestError extends Error {
  constructor(message = 'The API token request is invalid.') {
    super(message);
    this.name = 'ApiTokenRequestError';
  }
}

export function parseMachineTokenAuthorization(authorization: string): string | undefined {
  return /^Bearer (spk_[A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
}

export interface MachineRateLimitOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export type MachineRateLimitResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

export function createMachineRateLimiter(
  options: MachineRateLimitOptions,
): (tokenId: string) => MachineRateLimitResult {
  const maxEntries = options.maxEntries ?? 10_000;
  if (
    !Number.isInteger(options.limit) ||
    options.limit < 1 ||
    !Number.isFinite(options.windowMs) ||
    options.windowMs <= 0 ||
    !Number.isInteger(maxEntries) ||
    maxEntries < 1
  ) {
    throw new Error('Machine rate-limit configuration is invalid');
  }
  const now = options.now ?? Date.now;
  const buckets = new Map<string, { tokens: number; updatedAt: number }>();

  return (rateLimitTokenId) => {
    const timestamp = now();
    if (!buckets.has(rateLimitTokenId) && buckets.size >= maxEntries) {
      for (const [id, bucket] of buckets) {
        if (timestamp - bucket.updatedAt >= options.windowMs) buckets.delete(id);
      }
      while (buckets.size >= maxEntries) {
        const oldest = buckets.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    const previous = buckets.get(rateLimitTokenId);
    const elapsed = Math.max(0, timestamp - (previous?.updatedAt ?? timestamp));
    const available = Math.min(
      options.limit,
      (previous?.tokens ?? options.limit) + (elapsed * options.limit) / options.windowMs,
    );
    buckets.delete(rateLimitTokenId);
    if (available < 1) {
      buckets.set(rateLimitTokenId, { tokens: available, updatedAt: timestamp });
      return {
        allowed: false,
        retryAfterSeconds: Math.max(
          1,
          Math.ceil(((1 - available) * options.windowMs) / options.limit / 1_000),
        ),
      };
    }
    buckets.set(rateLimitTokenId, { tokens: available - 1, updatedAt: timestamp });
    return { allowed: true };
  };
}

export function registerApiTokenRoutes(
  app: FastifyInstance,
  auth: HostedAuthOptions,
  store: ApiTokenStore | undefined,
): void {
  async function handle(
    request: FastifyRequest,
    reply: FastifyReply,
    action: (userId: string, tokens: ApiTokenStore) => Promise<unknown>,
  ): Promise<unknown> {
    const principal = await requireConsoleSession(request, reply, auth, request.method !== 'GET');
    if (principal === undefined) return;
    try {
      if (store === undefined) throw new Error('API token store is not configured');
      return await action(principal.userId, store);
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof ApiTokenRequestError) {
        return reply.code(400).send({
          error: { code: 'invalid_request', message: 'The API token request is invalid.' },
        });
      }
      if (error instanceof ApiTokenAccessDeniedError) {
        return reply.code(403).send({
          error: {
            code: 'forbidden',
            message: 'API token management requires an organization admin role.',
          },
        });
      }
      if (error instanceof ApiTokenNotFoundError) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'The API token was not found.' },
        });
      }
      return reply.code(503).send({
        error: {
          code: 'control_plane_unavailable',
          message: 'API token management is temporarily unavailable.',
        },
      });
    }
  }

  app.get('/v1/organizations/:organizationId/api-tokens', (request, reply) =>
    handle(request, reply, (userId, tokens) => {
      const path = organizationPathSchema.parse(request.params);
      const query = tokenListQuerySchema.parse(request.query);
      return tokens.list({
        userId,
        ...path,
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      });
    }),
  );
  app.post('/v1/organizations/:organizationId/api-tokens', { bodyLimit: 8_192 }, (request, reply) =>
    handle(request, reply, async (userId, tokens) => {
      const path = organizationPathSchema.parse(request.params);
      const body = createApiTokenSchema.parse(request.body);
      const expiration =
        body.expiresAt === undefined
          ? { expiresInDays: body.expiresInDays ?? 90 }
          : { expiresAt: new Date(body.expiresAt) };
      const result = await tokens.create({
        userId,
        ...path,
        label: body.label,
        scopes: body.scopes,
        projectIds: body.projectIds,
        environments: body.environments,
        ...expiration,
      });
      return reply.code(201).send(result);
    }),
  );
  app.delete(
    '/v1/organizations/:organizationId/api-tokens/:tokenId',
    { bodyLimit: 8_192 },
    (request, reply) =>
      handle(request, reply, async (userId, tokens) => {
        await tokens.revoke({ userId, ...tokenPathSchema.parse(request.params) });
        return reply.code(204).send();
      }),
  );
}
