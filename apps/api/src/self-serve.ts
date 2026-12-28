import { createHmac } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { eventListPathSchema, type EventQueryStore } from './events.js';
import { requireConsoleSession, sessionToken, type HostedAuthOptions } from './hosted-auth.js';
import {
  createProjectWriteKeySchema,
  type CreatedProjectWriteKey,
  type ProjectWriteKeySummary,
} from './project-write-keys.js';
import {
  createOrganizationSchema,
  createProjectSchema,
  type OrganizationSummary,
  type ProjectSummary,
} from './workspaces.js';

export type SelfServeMode = 'off' | 'waitlist' | 'oidc';

export interface SelfServeLimits {
  readonly maxAutoOrgsPerUser: number;
  readonly maxProjectsPerOrg: number;
  readonly maxEnvironmentsPerProject: number;
  readonly maxActiveKeysPerScope: number;
  readonly maxAttemptsPerUserPerDay: number;
  readonly maxAttemptsPerIpPerHour: number;
}

export interface SelfServeConfig extends SelfServeLimits {
  readonly mode: SelfServeMode;
  readonly waitlistUrl?: string;
  readonly ipHashSecret?: Buffer;
}

export function resolveSelfServeConfig(
  env: Readonly<Record<string, string | undefined>>,
): SelfServeConfig {
  // ADR-067 plan §3.2 candidates for this path only. Activation still requires Gate C4.
  const limits = {
    maxAutoOrgsPerUser: 1,
    maxProjectsPerOrg: 3,
    maxEnvironmentsPerProject: 3,
    maxActiveKeysPerScope: 5,
    maxAttemptsPerUserPerDay: 5,
    maxAttemptsPerIpPerHour: 30,
  };
  const mode = env.SPECTRO_SELF_SERVE_MODE;
  if (mode === undefined || mode === 'off') return { mode: 'off', ...limits };
  if (mode === 'waitlist') {
    const value = env.SPECTRO_WAITLIST_URL ?? '';
    const url = URL.parse(value);
    if (
      !/^https:\/\/[^/?#@]+(?:[/?#]|$)/iu.test(value) ||
      !url ||
      url.username ||
      url.password ||
      /[\s\\]/u.test(value)
    ) {
      throw new Error('SPECTRO_WAITLIST_URL must be an HTTPS URL without credentials');
    }
    return { mode, waitlistUrl: url.href, ...limits };
  }
  if (mode !== 'oidc') throw new Error('SPECTRO_SELF_SERVE_MODE must be off, waitlist or oidc');
  const secret = env.SPECTRO_AUTH_CSRF_SECRET ?? '';
  if (Buffer.byteLength(secret) < 32)
    throw new Error('SPECTRO_AUTH_CSRF_SECRET must contain at least 32 bytes');
  return {
    mode,
    ...limits,
    ipHashSecret: createHmac('sha256', secret).update('spectro-onboarding-ip-v1').digest(),
  };
}

const bootstrapSchema = z
  .strictObject({
    organizationName: createOrganizationSchema.shape.name,
    projectName: createProjectSchema.shape.name,
    environment: createProjectWriteKeySchema.shape.environment,
    // The shared origin refinement calls new URL(). Reject malformed input before it runs.
    allowedOrigins: z
      .array(z.url())
      .default([])
      .pipe(createProjectWriteKeySchema.shape.allowedOrigins.unwrap()),
  })
  .refine(({ allowedOrigins }) => new Set(allowedOrigins).size === allowedOrigins.length);

const statusSchema = eventListPathSchema.extend({ environment: z.string().min(1).max(64) });
export type BootstrapInput = z.infer<typeof bootstrapSchema> & {
  readonly userId: string;
  readonly idempotencyKey: string;
};

export type BootstrapResult = {
  readonly attemptId: string;
  readonly organization: OrganizationSummary;
  readonly project: ProjectSummary;
} & (
  | { readonly replayed: true; readonly writeKey: ProjectWriteKeySummary }
  | { readonly replayed: false; readonly writeKey: CreatedProjectWriteKey }
);

export interface SelfServeStore {
  getMode(): Promise<string>;
  bootstrap(input: BootstrapInput, limits: SelfServeLimits): Promise<BootstrapResult>;
}
export interface SelfServeOptions {
  readonly config: SelfServeConfig;
  readonly store: SelfServeStore;
}
export class EmailVerificationRequiredError extends Error {}
export class OnboardingLimitError extends Error {}
export class OnboardingAccessDeniedError extends Error {}
export class OnboardingRateLimitError extends Error {
  constructor(readonly retryAfter: number) {
    super('Onboarding rate limit reached');
  }
}

export async function effectiveSelfServeMode(options?: SelfServeOptions): Promise<SelfServeMode> {
  if (!options || options.config.mode === 'off') return 'off';
  try {
    return (await options.store.getMode()) === options.config.mode ? options.config.mode : 'off';
  } catch {
    return 'off';
  }
}

function failure(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.code(status).send({ error: { code, message } });
}

function rateLimited(reply: FastifyReply, seconds: number): FastifyReply {
  reply.header('retry-after', String(Math.max(1, Math.ceil(seconds))));
  return failure(
    reply,
    429,
    'rate_limited',
    'Too many onboarding attempts. Please try again later.',
  );
}

// Keep hashes in last-use order. Saturation blocks new sources rather than evicting live budgets.
function ipLimiter(app: FastifyInstance, clock: () => number) {
  const hour = 3_600_000;
  const buckets = new Map<string, number[]>();
  function sweep(now: number): void {
    for (const [hash, times] of buckets) {
      if ((times.at(-1) ?? 0) > now - hour) break;
      buckets.delete(hash);
    }
  }
  const timer = setInterval(() => sweep(clock()), 60_000).unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    buckets.clear();
  });
  return (ip: string, secret: Buffer, limit: number): number | undefined => {
    const now = clock();
    sweep(now);
    const hash = createHmac('sha256', secret).update(ip).digest('hex');
    const previous = buckets.get(hash);
    if (!previous && buckets.size >= 10_000) return 60;
    const times = previous?.filter((time) => time > now - hour) ?? [];
    if (times.length >= limit) return ((times[0] ?? now) + hour - now) / 1000;
    times.push(now);
    buckets.delete(hash);
    buckets.set(hash, times);
    return undefined;
  };
}

export function registerSelfServeRoutes(
  app: FastifyInstance,
  auth: HostedAuthOptions | undefined,
  selfServe: SelfServeOptions | undefined,
  eventStore: EventQueryStore,
  ingestionEndpoint: string,
  clock: () => number,
): void {
  const options = auth ? selfServe : undefined;
  const limitIp = options?.config.mode === 'oidc' ? ipLimiter(app, clock) : undefined;
  app.get('/v1/public/onboarding-config', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    const mode = await effectiveSelfServeMode(options);
    return mode === 'waitlist' && options?.config.waitlistUrl
      ? { mode, waitlistUrl: options.config.waitlistUrl }
      : { mode };
  });

  app.post('/v1/onboarding/bootstrap', { bodyLimit: 8_192 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (
      !auth ||
      !limitIp ||
      !options?.config.ipHashSecret ||
      (await effectiveSelfServeMode(options)) !== 'oidc'
    ) {
      return failure(reply, 403, 'self_serve_disabled', 'Self-service setup is unavailable.');
    }
    const user = await requireConsoleSession(request, reply, auth, true);
    if (!user) return;
    const retry = limitIp(
      request.ip,
      options.config.ipHashSecret,
      options.config.maxAttemptsPerIpPerHour,
    );
    if (retry !== undefined) return rateLimited(reply, retry);
    const idempotencyKey = request.headers['idempotency-key'];
    const body = bootstrapSchema.safeParse(request.body);
    if (
      typeof idempotencyKey !== 'string' ||
      !/^[A-Za-z0-9._:-]{16,128}$/u.test(idempotencyKey) ||
      !body.success
    ) {
      return failure(
        reply,
        400,
        'invalid_request',
        'Check the setup details, allowed origins and idempotency key.',
      );
    }
    try {
      const result = await options.store.bootstrap(
        { ...body.data, userId: user.userId, idempotencyKey },
        options.config,
      );
      return result.replayed
        ? reply.code(200).send(result)
        : reply.code(201).send({ ...result, ingestionEndpoint });
    } catch (error) {
      if (error instanceof EmailVerificationRequiredError)
        return failure(
          reply,
          403,
          'email_verification_required',
          'Verify your email and sign in again.',
        );
      if (error instanceof OnboardingAccessDeniedError)
        return failure(reply, 403, 'forbidden', 'Workspace access denied.');
      if (error instanceof OnboardingRateLimitError) return rateLimited(reply, error.retryAfter);
      if (error instanceof OnboardingLimitError)
        return failure(
          reply,
          409,
          'onboarding_limit_reached',
          'Workspace creation limit reached. Open your existing workspace.',
        );
      return failure(
        reply,
        503,
        'onboarding_unavailable',
        'Setup is temporarily unavailable. Retry with the same details.',
      );
    }
  });

  app.get('/v1/onboarding/status', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!auth) return failure(reply, 403, 'forbidden', 'Project access denied.');
    const user = await requireConsoleSession(request, reply, auth, false);
    if (!user) return;
    const token = sessionToken(request);
    const scope = statusSchema.safeParse(request.query);
    if (!scope.success || !token) return failure(reply, 403, 'forbidden', 'Project access denied.');
    try {
      const principal = await auth.controlPlane.authorizeProject({
        ...scope.data,
        sessionToken: token,
        action: 'project:read',
      });
      if (principal?.userId !== user.userId)
        return failure(reply, 403, 'forbidden', 'Project access denied.');
      const to = clock();
      const page = await eventStore.list({
        ...scope.data,
        from: Math.max(0, to - 31 * 86_400_000),
        to,
        limit: 1,
      });
      const latest = page.data[0]?.event;
      return latest
        ? {
            firstEventReceived: true,
            latestEventId: latest.id,
            latestEventName: latest.name,
            latestTimestampMs: latest.timestamp,
          }
        : { firstEventReceived: false };
    } catch {
      return failure(
        reply,
        503,
        'onboarding_status_unavailable',
        'Event status is temporarily unavailable.',
      );
    }
  });
}
