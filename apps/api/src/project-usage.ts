import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  parseMachineTokenAuthorization,
  type MachineRateLimitResult,
  type MachineTokenAuthorizer,
} from './api-tokens.js';
import type { ProjectAuthorizer } from './events.js';
import { sessionToken, type HostedAuthOptions } from './hosted-auth.js';

const projectUsagePathSchema = z
  .object({
    projectId: z.string().regex(/^prj_[A-Za-z0-9_-]{1,120}$/, 'must be a valid project ID'),
  })
  .strict();

const projectUsageQuerySchema = z.object({}).strict();

export type QuotaEnforcementMode = 'off' | 'shadow' | 'enforce';

export interface ProjectUsageResourceSummary {
  readonly confirmed: number;
  readonly pending: number;
  readonly limit: number | null;
  readonly remaining: number | null;
}

export interface ProjectUsageBytesSummary extends ProjectUsageResourceSummary {
  readonly unit: 'bytes';
}

export interface ProjectUsageEnvironmentBreakdown {
  readonly environment: string;
  readonly events: {
    readonly confirmed: number;
    readonly pending: number;
  };
  readonly bytes: {
    readonly confirmed: number;
    readonly pending: number;
    readonly unit: 'bytes';
  };
}

export interface ProjectUsageSummary {
  readonly projectId: string;
  readonly policyRevision: number | null;
  readonly mode: QuotaEnforcementMode;
  readonly generatedAt: string;
  readonly periodStart: string;
  readonly periodResetAt: string;
  readonly events: ProjectUsageResourceSummary;
  readonly bytes: ProjectUsageBytesSummary;
  readonly environments: readonly ProjectUsageEnvironmentBreakdown[];
  readonly previousPeriodsPendingCount: number;
}

export interface ProjectUsageStore {
  getForUser(input: {
    readonly userId: string;
    readonly projectId: string;
  }): Promise<ProjectUsageSummary>;
  getForProject(input: { readonly projectId: string }): Promise<ProjectUsageSummary>;
}

export class ProjectUsageAccessDeniedError extends Error {
  constructor() {
    super('Project usage access denied');
    this.name = 'ProjectUsageAccessDeniedError';
  }
}

export class ProjectUsageQuotaUnavailableError extends Error {
  constructor() {
    super('Quota accounting is currently unavailable for this project.');
    this.name = 'ProjectUsageQuotaUnavailableError';
  }
}

export interface ProjectUsageRouteOptions {
  readonly store: ProjectUsageStore | undefined;
  readonly hostedAuth: HostedAuthOptions | undefined;
  readonly authorizer: ProjectAuthorizer;
  readonly machineTokenAuthorizer: MachineTokenAuthorizer | undefined;
  readonly checkRateLimit: (tokenId: string) => MachineRateLimitResult;
  readonly lastUsedTouchIntervalMs: number;
}

export function registerProjectUsageRoutes(
  app: FastifyInstance,
  options: ProjectUsageRouteOptions,
): void {
  app.get('/v1/projects/:projectId/usage', async (request, reply) => {
    reply.header('cache-control', 'no-store');

    const path = projectUsagePathSchema.safeParse(request.params);
    if (!path.success) {
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: 'The project path is invalid.',
        },
      });
    }

    const query = projectUsageQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: 'The usage query parameters are invalid.',
        },
      });
    }

    const { projectId } = path.data;
    const { store, hostedAuth, authorizer, machineTokenAuthorizer } = options;

    try {
      if (hostedAuth !== undefined) {
        const authorization = request.headers.authorization;
        if (authorization !== undefined) {
          const token = parseMachineTokenAuthorization(authorization);
          if (token === undefined) {
            return reply.code(401).send({
              error: {
                code: 'invalid_token',
                message: 'The machine token is invalid, expired, or revoked.',
              },
            });
          }
          if (machineTokenAuthorizer === undefined) {
            return reply.code(503).send({
              error: {
                code: 'authorization_unavailable',
                message: 'Authorization is temporarily unavailable.',
              },
            });
          }
          if (machineTokenAuthorizer.authorizeProject === undefined) {
            return reply.code(403).send({
              error: {
                code: 'forbidden',
                message: 'Access to this project is denied.',
              },
            });
          }
          let result;
          try {
            result = await machineTokenAuthorizer.authorizeProject({
              token,
              projectId,
              scope: 'telemetry:read',
            });
          } catch {
            return reply.code(503).send({
              error: {
                code: 'authorization_unavailable',
                message: 'Authorization is temporarily unavailable.',
              },
            });
          }
          if (result.status === 'unauthorized') {
            return reply.code(401).send({
              error: {
                code: 'invalid_token',
                message: 'The machine token is invalid, expired, or revoked.',
              },
            });
          }
          if (result.status === 'forbidden') {
            return reply.code(403).send({
              error: {
                code: 'forbidden',
                message: 'Access to this project is denied.',
              },
            });
          }
          const rateLimit = options.checkRateLimit(result.tokenId);
          if (!rateLimit.allowed) {
            reply.header('retry-after', String(rateLimit.retryAfterSeconds));
            return reply.code(429).send({
              error: {
                code: 'rate_limited',
                message: 'Machine token rate limit exceeded. Retry later.',
              },
            });
          }
          if (
            result.lastUsedAt === null ||
            Date.now() - result.lastUsedAt.getTime() >= options.lastUsedTouchIntervalMs
          ) {
            void Promise.resolve()
              .then(() => machineTokenAuthorizer.touchLastUsed(result.tokenId))
              .catch(() => undefined);
          }
          if (store === undefined) {
            throw new Error('Project usage store is not configured');
          }
          return await store.getForProject({ projectId });
        }

        const token = sessionToken(request);
        if (token === undefined) {
          return reply.code(401).send({
            error: { code: 'unauthorized', message: 'Authentication is required.' },
          });
        }
        let principal;
        try {
          principal = await hostedAuth.controlPlane.resolveSession(token);
        } catch {
          return reply.code(503).send({
            error: {
              code: 'authorization_unavailable',
              message: 'Authorization is temporarily unavailable.',
            },
          });
        }
        if (principal === undefined) {
          return reply.code(401).send({
            error: { code: 'unauthorized', message: 'Authentication is required.' },
          });
        }
        if (store === undefined) {
          throw new Error('Project usage store is not configured');
        }
        return await store.getForUser({ userId: principal.userId, projectId });
      }

      const authorization = request.headers.authorization;
      if (authorization === undefined) {
        return reply.code(401).send({
          error: { code: 'unauthorized', message: 'Authentication is required.' },
        });
      }
      let allowed;
      try {
        allowed = await authorizer.authorize({ authorization, projectId });
      } catch {
        return reply.code(503).send({
          error: {
            code: 'authorization_unavailable',
            message: 'Authorization is temporarily unavailable.',
          },
        });
      }
      if (!allowed) {
        return reply.code(403).send({
          error: { code: 'forbidden', message: 'Access to this project is denied.' },
        });
      }
      if (store === undefined) {
        throw new Error('Project usage store is not configured');
      }
      return await store.getForProject({ projectId });
    } catch (error) {
      if (error instanceof ProjectUsageAccessDeniedError) {
        return reply.code(403).send({
          error: { code: 'forbidden', message: 'Access to this project is denied.' },
        });
      }
      if (error instanceof ProjectUsageQuotaUnavailableError) {
        return reply.code(503).send({
          error: {
            code: 'quota_unavailable',
            message: 'Quota accounting is currently unavailable for this project.',
          },
        });
      }
      return reply.code(503).send({
        error: {
          code: 'control_plane_unavailable',
          message: 'Project usage is temporarily unavailable.',
        },
      });
    }
  });
}
