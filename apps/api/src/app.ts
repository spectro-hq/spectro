import type { ArtifactBlobStore, ArtifactLimits } from '@spectro/artifacts';
import type { EmailDeliveryPort } from '@spectro/pipeline';
import cors from '@fastify/cors';
import {
  createMachineRateLimiter,
  parseMachineTokenAuthorization,
  registerApiTokenRoutes,
  type ApiTokenStore,
  type MachineRateLimitOptions,
  type MachineTokenAuthorizer,
  type MachineTokenScope,
} from './api-tokens.js';
import {
  registerOrganizationMemberRoutes,
  type OrganizationMemberStore,
} from './organization-members.js';
import { registerAlertingRoutes, type AlertingStore } from './alerting.js';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';

import {
  decodeEventCursor,
  eventListPathSchema,
  eventListQuerySchema,
  InvalidCursorError,
  type EventListQuery,
  type EventQueryStore,
  type ProjectAuthorizer,
} from './events.js';
import {
  decodeIssueCursor,
  encodeIssueCursor,
  InvalidIssueCursorError,
  issueListQuerySchema,
  type IssueListQuery,
  type IssueQueryStore,
  type ErrorIssueSummary,
} from './issues.js';
import {
  issueLifecycleBodySchema,
  issueLifecycleHistoryQuerySchema,
  issueLifecyclePathSchema,
  type IssueStatus,
  type IssueLifecycleStore,
} from './issue-lifecycle.js';
import {
  decodePerformanceCursor,
  InvalidPerformanceCursorError,
  performanceListQuerySchema,
  type PerformanceListQuery,
  type PerformanceQueryStore,
} from './performance.js';
import {
  decodeNetworkCursor,
  InvalidNetworkCursorError,
  networkListQuerySchema,
  type NetworkListQuery,
  type NetworkQueryStore,
} from './network.js';
import {
  decodeReleaseCursor,
  InvalidReleaseCursorError,
  releaseListQuerySchema,
  type ReleaseListQuery,
  type ReleaseQueryStore,
} from './releases.js';
import {
  registerHostedAuth,
  rejectAuthorizationOnHumanRoute,
  requireSameOriginCsrf,
  sessionToken,
  type HostedAuthOptions,
} from './hosted-auth.js';
import { registerWorkspaceRoutes, type WorkspaceStore } from './workspaces.js';
import { registerProjectUsageRoutes, type ProjectUsageStore } from './project-usage.js';
import { registerProjectWriteKeyRoutes, type ProjectWriteKeyStore } from './project-write-keys.js';
import { registerReleaseArtifactRoutes, type ReleaseArtifactStore } from './release-artifacts.js';
import { resolveLiveQuery, type LiveEventStore } from './live-events.js';
import { pickEnrichedDimensionFilters } from './query-filters.js';
import {
  eventsTimeseriesQuerySchema,
  issuesTimeseriesQuerySchema,
  networkTimeseriesQuerySchema,
  performanceTimeseriesQuerySchema,
  type EventsTimeseriesQuery,
  type IssuesTimeseriesQuery,
  type NetworkTimeseriesQuery,
  type PerformanceTimeseriesQuery,
  type TimeseriesQueryStore,
} from './timeseries.js';
import { registerSelfServeRoutes, type SelfServeOptions } from './self-serve.js';

export {
  resolveSelfServeConfig,
  type SelfServeConfig,
  type SelfServeStore,
  type SelfServeMode,
  type BootstrapResult,
} from './self-serve.js';
export { PostgresSelfServeStore } from './postgres-self-serve.js';

const denyAllProjects: ProjectAuthorizer = { authorize: async () => false };

function unavailableListStore<Query, Page>(name: string): { list(query: Query): Promise<Page> } {
  return {
    list: async () => {
      throw new Error(`${name} query store is not configured`);
    },
  };
}

const defaultLifecycleStore: IssueLifecycleStore = {
  getMany: async () => new Map(),
  set: async () => {
    throw new Error('Issue lifecycle store is not configured');
  },
  history: async () => {
    throw new Error('Issue lifecycle store is not configured');
  },
};

export interface ApiAppOptions {
  readonly authorizer?: ProjectAuthorizer;
  readonly hostedAuth?: HostedAuthOptions;
  readonly selfServe?: SelfServeOptions;
  readonly workspaceStore?: WorkspaceStore;
  readonly organizationMemberStore?: OrganizationMemberStore;
  readonly alertingStore?: AlertingStore;
  readonly emailDelivery?: EmailDeliveryPort;
  readonly projectUsageStore?: ProjectUsageStore;
  readonly projectWriteKeyStore?: ProjectWriteKeyStore;
  readonly apiTokenStore?: ApiTokenStore;
  readonly machineTokenAuthorizer?: MachineTokenAuthorizer;
  readonly machineRateLimit?: MachineRateLimitOptions;
  readonly machineLastUsedTouchIntervalMs?: number;
  readonly ingestionEndpoint?: string;
  readonly eventStore?: EventQueryStore;
  readonly liveStore?: LiveEventStore;
  readonly issueStore?: IssueQueryStore;
  readonly performanceStore?: PerformanceQueryStore;
  readonly networkStore?: NetworkQueryStore;
  readonly releaseStore?: ReleaseQueryStore;
  readonly timeseriesStore?: TimeseriesQueryStore;
  readonly issueLifecycleStore?: IssueLifecycleStore;
  readonly releaseArtifactStore?: ReleaseArtifactStore;
  readonly artifactBlobStore?: ArtifactBlobStore;
  readonly artifactLimits?: Partial<ArtifactLimits>;
  readonly clock?: () => number;
}

function validationIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): {
  path: string;
  message: string;
}[] {
  return issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
}

interface MachineAccessContext {
  readonly authorizer: MachineTokenAuthorizer | undefined;
  readonly scope: MachineTokenScope;
  readonly checkRateLimit: ReturnType<typeof createMachineRateLimiter>;
  readonly lastUsedTouchIntervalMs: number;
}

async function authorizeProjectAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  authorizer: ProjectAuthorizer,
  projectId: string,
  hostedAuth?: HostedAuthOptions,
  action: 'project:read' | 'issue:write' = 'project:read',
  machine?: MachineAccessContext,
): Promise<{ readonly userId?: string; readonly tokenId?: string } | undefined> {
  if (hostedAuth !== undefined) {
    reply.header('cache-control', 'no-store');
    const authorization = request.headers.authorization;
    if (machine !== undefined && authorization !== undefined) {
      const environment = z
        .object({ environment: z.string().min(1).max(64) })
        .safeParse(request.query);
      if (!environment.success) {
        reply.code(400).send({
          error: { code: 'invalid_request', message: 'A valid environment is required.' },
        });
        return undefined;
      }
      const token = parseMachineTokenAuthorization(authorization);
      const machineAuthorizer = machine.authorizer;
      if (token === undefined) {
        reply.code(401).send({
          error: {
            code: 'invalid_token',
            message: 'The machine token is invalid, expired, or revoked.',
          },
        });
        return undefined;
      }
      if (machineAuthorizer === undefined) {
        reply.code(503).send({
          error: {
            code: 'authorization_unavailable',
            message: 'Authorization is temporarily unavailable.',
          },
        });
        return undefined;
      }
      try {
        const result = await machineAuthorizer.authorize({
          token,
          projectId,
          environment: environment.data.environment,
          scope: machine.scope,
        });
        if (result.status === 'unauthorized') {
          reply.code(401).send({
            error: {
              code: 'invalid_token',
              message: 'The machine token is invalid, expired, or revoked.',
            },
          });
          return undefined;
        }
        if (result.status === 'forbidden') {
          reply.code(403).send({
            error: { code: 'forbidden', message: 'Access to this project is denied.' },
          });
          return undefined;
        }
        const rateLimit = machine.checkRateLimit(result.tokenId);
        if (!rateLimit.allowed) {
          reply.header('retry-after', String(rateLimit.retryAfterSeconds));
          reply.code(429).send({
            error: {
              code: 'rate_limited',
              message: 'Machine token rate limit exceeded. Retry later.',
            },
          });
          return undefined;
        }
        if (
          result.lastUsedAt === null ||
          Date.now() - result.lastUsedAt.getTime() >= machine.lastUsedTouchIntervalMs
        ) {
          void Promise.resolve()
            .then(() => machineAuthorizer.touchLastUsed(result.tokenId))
            .catch(() => undefined);
        }
        return { tokenId: result.tokenId };
      } catch {
        reply.code(503).send({
          error: {
            code: 'authorization_unavailable',
            message: 'Authorization is temporarily unavailable.',
          },
        });
        return undefined;
      }
    }
    if (rejectAuthorizationOnHumanRoute(request, reply)) return undefined;
    const token = sessionToken(request);
    if (token === undefined) {
      reply
        .code(401)
        .send({ error: { code: 'unauthorized', message: 'Authentication is required.' } });
      return undefined;
    }
    const environment = z
      .object({ environment: z.string().min(1).max(64) })
      .safeParse(action === 'issue:write' ? request.body : request.query);
    if (!environment.success) {
      reply.code(400).send({
        error: { code: 'invalid_request', message: 'A valid environment is required.' },
      });
      return undefined;
    }
    if (action === 'issue:write' && !requireSameOriginCsrf(request, reply, hostedAuth, token)) {
      return undefined;
    }
    try {
      const principal = await hostedAuth.controlPlane.resolveSession(token);
      if (principal === undefined) {
        reply
          .code(401)
          .send({ error: { code: 'unauthorized', message: 'Authentication is required.' } });
        return undefined;
      }
      const authorized = await hostedAuth.controlPlane.authorizeProject({
        sessionToken: token,
        projectId,
        environment: environment.data.environment,
        action,
      });
      if (authorized !== undefined) return authorized;
    } catch {
      reply.code(503).send({
        error: {
          code: 'authorization_unavailable',
          message: 'Authorization is temporarily unavailable.',
        },
      });
      return undefined;
    }
    reply
      .code(403)
      .send({ error: { code: 'forbidden', message: 'Access to this project is denied.' } });
    return undefined;
  }
  const authorization = request.headers.authorization;
  if (authorization === undefined) {
    reply.code(401).send({
      error: { code: 'unauthorized', message: 'Authentication is required.' },
    });
    return undefined;
  }

  try {
    if (await authorizer.authorize({ authorization, projectId })) return {};
  } catch {
    reply.code(503).send({
      error: {
        code: 'authorization_unavailable',
        message: 'Authorization is temporarily unavailable.',
      },
    });
    return undefined;
  }

  reply.code(403).send({
    error: { code: 'forbidden', message: 'Access to this project is denied.' },
  });
  return undefined;
}

export function createApiApp(options: ApiAppOptions = {}): FastifyInstance {
  if (options.organizationMemberStore !== undefined && options.hostedAuth === undefined) {
    throw new Error('Membership management requires hosted authentication');
  }
  if (options.alertingStore !== undefined && options.hostedAuth === undefined) {
    throw new Error('Alert management requires hosted authentication');
  }
  if (options.workspaceStore !== undefined && options.hostedAuth === undefined) {
    throw new Error('Workspace management requires hosted authentication');
  }
  if (options.projectWriteKeyStore !== undefined && options.hostedAuth === undefined) {
    throw new Error('Project write-key management requires hosted authentication');
  }
  if (options.apiTokenStore !== undefined && options.hostedAuth === undefined) {
    throw new Error('API token management requires hosted authentication');
  }
  if (options.machineTokenAuthorizer !== undefined && options.hostedAuth === undefined) {
    throw new Error('Machine token authentication requires hosted authentication');
  }
  if (options.releaseArtifactStore !== undefined && options.hostedAuth === undefined) {
    throw new Error('Release artifact management requires hosted authentication');
  }
  if (options.hostedAuth !== undefined && options.authorizer !== undefined) {
    throw new Error('Hosted and local authorization cannot be enabled together');
  }
  const app = Fastify({ logger: false });
  const clock = options.clock ?? Date.now;
  const authorizer = options.authorizer ?? denyAllProjects;
  const eventStore = options.eventStore ?? unavailableListStore<EventListQuery, never>('Event');
  const issueStore = options.issueStore ?? unavailableListStore<IssueListQuery, never>('Issue');
  const performanceStore =
    options.performanceStore ?? unavailableListStore<PerformanceListQuery, never>('Performance');
  const networkStore =
    options.networkStore ?? unavailableListStore<NetworkListQuery, never>('Network');
  const releaseStore =
    options.releaseStore ?? unavailableListStore<ReleaseListQuery, never>('Release');
  const timeseriesStore: TimeseriesQueryStore = options.timeseriesStore ?? {
    events: async () => {
      throw new Error('Timeseries query store is not configured');
    },
    issues: async () => {
      throw new Error('Timeseries query store is not configured');
    },
    performance: async () => {
      throw new Error('Timeseries query store is not configured');
    },
    network: async () => {
      throw new Error('Timeseries query store is not configured');
    },
  };
  const issueLifecycleStore = options.issueLifecycleStore ?? defaultLifecycleStore;
  const checkMachineRateLimit = createMachineRateLimiter(
    options.machineRateLimit ?? { limit: 120, windowMs: 60_000 },
  );
  const lastUsedTouchIntervalMs = options.machineLastUsedTouchIntervalMs ?? 5 * 60 * 1_000;
  if (!Number.isFinite(lastUsedTouchIntervalMs) || lastUsedTouchIntervalMs < 0) {
    throw new Error('Machine last-used throttle configuration is invalid');
  }
  const machineAccess = (scope: MachineTokenScope): MachineAccessContext => ({
    authorizer: options.machineTokenAuthorizer,
    scope,
    checkRateLimit: checkMachineRateLimit,
    lastUsedTouchIntervalMs,
  });
  void app.register(cors, { origin: false });
  if (options.hostedAuth !== undefined) {
    registerHostedAuth(app, options.hostedAuth);
    registerOrganizationMemberRoutes(
      app,
      options.hostedAuth,
      options.organizationMemberStore,
      options.emailDelivery === undefined ? {} : { emailDelivery: options.emailDelivery },
    );
    registerAlertingRoutes(app, options.hostedAuth, options.alertingStore);
    registerWorkspaceRoutes(app, options.hostedAuth, options.workspaceStore);
    registerApiTokenRoutes(app, options.hostedAuth, options.apiTokenStore);
    registerProjectWriteKeyRoutes(
      app,
      options.hostedAuth,
      options.projectWriteKeyStore,
      options.ingestionEndpoint ?? 'http://localhost:4401',
    );
  }
  if (
    options.hostedAuth !== undefined ||
    options.releaseArtifactStore !== undefined ||
    options.artifactBlobStore !== undefined
  ) {
    registerReleaseArtifactRoutes(app, {
      store: options.releaseArtifactStore,
      blobStore: options.artifactBlobStore,
      machineTokenAuthorizer: options.machineTokenAuthorizer,
      hostedAuth: options.hostedAuth,
      checkRateLimit: checkMachineRateLimit,
      lastUsedTouchIntervalMs,
      ...(options.artifactLimits === undefined ? {} : { limits: options.artifactLimits }),
    });
  }

  registerSelfServeRoutes(
    app,
    options.hostedAuth,
    options.selfServe,
    eventStore,
    options.ingestionEndpoint ?? 'http://localhost:4401',
    clock,
  );

  app.get('/health', async () => ({ service: 'spectro-api', status: 'ok' }));

  registerProjectUsageRoutes(app, {
    store: options.projectUsageStore,
    hostedAuth: options.hostedAuth,
    authorizer,
    machineTokenAuthorizer: options.machineTokenAuthorizer,
    checkRateLimit: checkMachineRateLimit,
    lastUsedTouchIntervalMs,
  });

  app.get('/v1/projects/:projectId/live', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const path = eventListPathSchema.safeParse(request.params);
    if (!path.success)
      return reply.code(400).send({
        error: { code: 'invalid_request', message: 'The project path is invalid.' },
      });
    if (
      !(await authorizeProjectAccess(
        request,
        reply,
        authorizer,
        path.data.projectId,
        options.hostedAuth,
        'project:read',
        machineAccess('telemetry:read'),
      ))
    )
      return;
    const observedAt = clock();
    let query;
    try {
      query = resolveLiveQuery(path.data.projectId, request.query, observedAt);
    } catch {
      return reply.code(400).send({
        error: {
          code: 'invalid_query',
          message: 'The observation window, filters or cursor are invalid.',
        },
      });
    }
    try {
      if (!options.liveStore) throw new Error('Live store unavailable');
      return { ...(await options.liveStore.list(query)), observedAt };
    } catch {
      return reply.code(503).send({
        error: {
          code: 'query_unavailable',
          message: 'Live observation is temporarily unavailable.',
        },
      });
    }
  });

  function registerProjectQueryRoute<Parsed, BuiltQuery>(config: {
    readonly path: string;
    readonly label: string;
    readonly schema: z.ZodType<Parsed>;
    readonly buildQuery: (projectId: string, parsed: Parsed) => BuiltQuery;
    readonly isCursorError: (error: unknown) => boolean;
    readonly execute: (query: BuiltQuery, parsed: Parsed) => Promise<unknown>;
  }): void {
    const lowerLabel = config.label.toLowerCase();
    app.get(config.path, async (request, reply) => {
      const path = eventListPathSchema.safeParse(request.params);
      if (!path.success) {
        return reply.code(400).send({
          error: {
            code: 'invalid_request',
            message: 'The request path is invalid.',
            issues: validationIssues(path.error.issues),
          },
        });
      }
      if (
        !(await authorizeProjectAccess(
          request,
          reply,
          authorizer,
          path.data.projectId,
          options.hostedAuth,
          'project:read',
          machineAccess('telemetry:read'),
        ))
      )
        return;

      const parsed = config.schema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'invalid_query',
            message: `The ${lowerLabel} query is invalid.`,
            issues: validationIssues(parsed.error.issues),
          },
        });
      }

      let builtQuery: BuiltQuery;
      try {
        builtQuery = config.buildQuery(path.data.projectId, parsed.data);
      } catch (error) {
        if (config.isCursorError(error)) {
          return reply.code(400).send({
            error: {
              code: 'invalid_query',
              message: `The ${lowerLabel} query is invalid.`,
              issues: [{ path: 'cursor', message: `must be a valid ${lowerLabel} cursor` }],
            },
          });
        }
        throw error;
      }

      try {
        return await config.execute(builtQuery, parsed.data);
      } catch {
        return reply.code(503).send({
          error: {
            code: 'query_unavailable',
            message: `${config.label} query is temporarily unavailable.`,
          },
        });
      }
    });
  }

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/events',
    label: 'Event',
    schema: eventListQuerySchema,
    isCursorError: (error) => error instanceof InvalidCursorError,
    buildQuery: (projectId, data): EventListQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      limit: data.limit,
      ...(data.type === undefined ? {} : { type: data.type }),
      ...(data.name === undefined ? {} : { name: data.name }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...(data.sessionId === undefined ? {} : { sessionId: data.sessionId }),
      ...(data.pageId === undefined ? {} : { pageId: data.pageId }),
      ...(data.fingerprint === undefined ? {} : { fingerprint: data.fingerprint }),
      ...pickEnrichedDimensionFilters(data),
      ...(data.query === undefined ? {} : { query: data.query }),
      ...(data.cursor === undefined ? {} : { cursor: decodeEventCursor(data.cursor) }),
    }),
    execute: (query) => eventStore.list(query),
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/performance',
    label: 'Performance',
    schema: performanceListQuerySchema,
    isCursorError: (error) => error instanceof InvalidPerformanceCursorError,
    buildQuery: (projectId, data): PerformanceListQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      limit: data.limit,
      ...(data.metric === undefined ? {} : { metric: data.metric }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...pickEnrichedDimensionFilters(data),
      ...(data.cursor === undefined ? {} : { cursor: decodePerformanceCursor(data.cursor) }),
    }),
    execute: (query) => performanceStore.list(query),
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/network',
    label: 'Network',
    schema: networkListQuerySchema,
    isCursorError: (error) => error instanceof InvalidNetworkCursorError,
    buildQuery: (projectId, data): NetworkListQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      limit: data.limit,
      ...(data.initiator === undefined ? {} : { initiator: data.initiator }),
      ...(data.method === undefined ? {} : { method: data.method }),
      ...(data.success === undefined ? {} : { success: data.success }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...pickEnrichedDimensionFilters(data),
      ...(data.cursor === undefined ? {} : { cursor: decodeNetworkCursor(data.cursor) }),
    }),
    execute: (query) => networkStore.list(query),
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/releases',
    label: 'Release',
    schema: releaseListQuerySchema,
    isCursorError: (error) => error instanceof InvalidReleaseCursorError,
    buildQuery: (projectId, data): ReleaseListQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      limit: data.limit,
      ...(data.cursor === undefined ? {} : { cursor: decodeReleaseCursor(data.cursor) }),
    }),
    execute: (query) => releaseStore.list(query),
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/issues',
    label: 'Issue',
    schema: issueListQuerySchema,
    isCursorError: (error) => error instanceof InvalidIssueCursorError,
    buildQuery: (projectId, data): IssueListQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      limit: data.limit,
      ...(data.name === undefined ? {} : { name: data.name }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...pickEnrichedDimensionFilters(data),
      ...(data.query === undefined ? {} : { query: data.query }),
      ...(data.cursor === undefined ? {} : { cursor: decodeIssueCursor(data.cursor) }),
    }),
    execute: async (issueQuery, queryData) => {
      const data: Array<ErrorIssueSummary & { status: IssueStatus; statusUpdatedAt?: string }> = [];
      let cursor = issueQuery.cursor;
      while (true) {
        // oxlint-disable-next-line no-await-in-loop -- each keyset cursor depends on the prior page.
        const page = await issueStore.list({
          ...issueQuery,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        // oxlint-disable-next-line no-await-in-loop -- lifecycle keys are determined by this page.
        const lifecycle = await issueLifecycleStore.getMany({
          projectId: issueQuery.projectId,
          environment: issueQuery.environment,
          fingerprints: page.data.map((issue) => issue.fingerprint),
        });
        for (const [index, issue] of page.data.entries()) {
          const record = lifecycle.get(issue.fingerprint);
          const enriched = {
            ...issue,
            status: record?.status ?? 'open',
            ...(record === undefined ? {} : { statusUpdatedAt: record.updatedAt }),
          };
          if (queryData.status === undefined || enriched.status === queryData.status) {
            data.push(enriched);
          }
          if (data.length === issueQuery.limit) {
            const hasMore = index < page.data.length - 1 || page.nextCursor !== undefined;
            return {
              data,
              ...(hasMore
                ? {
                    nextCursor: encodeIssueCursor({
                      lastSeen: issue.lastSeen,
                      fingerprint: issue.fingerprint,
                    }),
                  }
                : {}),
            };
          }
        }
        if (page.nextCursor === undefined) return { data };
        cursor = decodeIssueCursor(page.nextCursor);
      }
    },
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/events/timeseries',
    label: 'Event time-series',
    schema: eventsTimeseriesQuerySchema,
    isCursorError: () => false,
    buildQuery: (projectId, data): EventsTimeseriesQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      ...(data.interval === undefined ? {} : { interval: data.interval }),
      ...(data.type === undefined ? {} : { type: data.type }),
      ...(data.name === undefined ? {} : { name: data.name }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...(data.sessionId === undefined ? {} : { sessionId: data.sessionId }),
      ...(data.pageId === undefined ? {} : { pageId: data.pageId }),
      ...(data.fingerprint === undefined ? {} : { fingerprint: data.fingerprint }),
      ...(data.groupBy === undefined ? {} : { groupBy: data.groupBy }),
      ...pickEnrichedDimensionFilters(data),
      ...(data.query === undefined ? {} : { query: data.query }),
    }),
    execute: (query) => timeseriesStore.events(query),
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/issues/timeseries',
    label: 'Issue time-series',
    schema: issuesTimeseriesQuerySchema,
    isCursorError: () => false,
    buildQuery: (projectId, data): IssuesTimeseriesQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      ...(data.interval === undefined ? {} : { interval: data.interval }),
      ...(data.name === undefined ? {} : { name: data.name }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...(data.fingerprint === undefined ? {} : { fingerprint: data.fingerprint }),
      ...pickEnrichedDimensionFilters(data),
      ...(data.query === undefined ? {} : { query: data.query }),
    }),
    execute: (query) => timeseriesStore.issues(query),
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/performance/timeseries',
    label: 'Performance time-series',
    schema: performanceTimeseriesQuerySchema,
    isCursorError: () => false,
    buildQuery: (projectId, data): PerformanceTimeseriesQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      ...(data.interval === undefined ? {} : { interval: data.interval }),
      ...(data.metric === undefined ? {} : { metric: data.metric }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...pickEnrichedDimensionFilters(data),
    }),
    execute: (query) => timeseriesStore.performance(query),
  });

  registerProjectQueryRoute({
    path: '/v1/projects/:projectId/network/timeseries',
    label: 'Network time-series',
    schema: networkTimeseriesQuerySchema,
    isCursorError: () => false,
    buildQuery: (projectId, data): NetworkTimeseriesQuery => ({
      projectId,
      environment: data.environment,
      from: data.from,
      to: data.to,
      ...(data.interval === undefined ? {} : { interval: data.interval }),
      ...(data.initiator === undefined ? {} : { initiator: data.initiator }),
      ...(data.method === undefined ? {} : { method: data.method }),
      ...(data.success === undefined ? {} : { success: data.success }),
      ...(data.release === undefined ? {} : { release: data.release }),
      ...pickEnrichedDimensionFilters(data),
    }),
    execute: (query) => timeseriesStore.network(query),
  });

  app.patch('/v1/projects/:projectId/issues/:fingerprint', async (request, reply) => {
    const path = issueLifecyclePathSchema.safeParse(request.params);
    if (!path.success) {
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: 'The request path is invalid.',
          issues: validationIssues(path.error.issues),
        },
      });
    }
    const principal = await authorizeProjectAccess(
      request,
      reply,
      authorizer,
      path.data.projectId,
      options.hostedAuth,
      'issue:write',
    );
    if (principal === undefined) return;
    const body = issueLifecycleBodySchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({
        error: {
          code: 'invalid_body',
          message: 'The issue lifecycle update is invalid.',
          issues: validationIssues(body.error.issues),
        },
      });
    }
    try {
      return await issueLifecycleStore.set({
        projectId: path.data.projectId,
        fingerprint: path.data.fingerprint,
        environment: body.data.environment,
        status: body.data.status,
        ...(body.data.resolvedReleaseVersion === undefined
          ? {}
          : { resolvedReleaseVersion: body.data.resolvedReleaseVersion }),
        ...(principal.userId === undefined ? {} : { actorId: principal.userId }),
      });
    } catch {
      return reply.code(503).send({
        error: {
          code: 'control_plane_unavailable',
          message: 'Issue lifecycle update is temporarily unavailable.',
        },
      });
    }
  });

  app.get('/v1/projects/:projectId/issues/:fingerprint/history', async (request, reply) => {
    const path = issueLifecyclePathSchema.safeParse(request.params);
    const query = issueLifecycleHistoryQuerySchema.safeParse(request.query);
    if (!path.success || !query.success) {
      const issues = !path.success ? path.error.issues : !query.success ? query.error.issues : [];
      return reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: 'The lifecycle history request is invalid.',
          issues: validationIssues(issues),
        },
      });
    }
    if (
      !(await authorizeProjectAccess(
        request,
        reply,
        authorizer,
        path.data.projectId,
        options.hostedAuth,
        'project:read',
        machineAccess('telemetry:read'),
      ))
    )
      return;
    try {
      return {
        data: await issueLifecycleStore.history({
          projectId: path.data.projectId,
          environment: query.data.environment,
          fingerprint: path.data.fingerprint,
          limit: query.data.limit,
        }),
      };
    } catch {
      return reply.code(503).send({
        error: {
          code: 'control_plane_unavailable',
          message: 'Issue lifecycle history is temporarily unavailable.',
        },
      });
    }
  });

  return app;
}
