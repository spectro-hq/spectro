import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import {
  alertDeliveryStateSchema,
  alertRuleTypeSchema,
  notificationChannelTypeSchema,
  parseAlertRuleConfig,
  validateNotificationChannelSecret,
  type AlertRuleType,
  type NotificationChannelSecret,
} from '@spectro/pipeline';

import { requireConsoleSession, type HostedAuthOptions } from './hosted-auth.js';

const projectId = z.string().regex(/^prj_[A-Za-z0-9_-]{1,120}$/);
const environment = z.string().trim().min(1).max(64);
const channelId = z.string().regex(/^nch_[A-Za-z0-9_-]{1,120}$/);
const ruleId = z.string().regex(/^alr_[A-Za-z0-9_-]{1,120}$/);
const scopeSchema = z.object({ projectId, environment }).strict();
const channelPathSchema = scopeSchema.extend({ channelId });
const rulePathSchema = scopeSchema.extend({ ruleId });
const secretSchema = z.record(z.string(), z.unknown());
const channelIdsSchema = z
  .array(channelId)
  .min(1)
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length, 'Channels must be unique.');

export const createNotificationChannelSchema = z
  .object({
    type: notificationChannelTypeSchema,
    label: z.string().trim().min(1).max(120),
    secret: secretSchema,
  })
  .strict();
export const updateNotificationChannelSchema = z
  .object({
    label: z.string().trim().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    secret: secretSchema.optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'At least one change is required.');

export const createAlertRuleSchema = z
  .object({
    type: alertRuleTypeSchema,
    label: z.string().trim().min(1).max(120),
    channelIds: channelIdsSchema,
    config: z.unknown(),
  })
  .strict();
export const updateAlertRuleSchema = z
  .object({
    label: z.string().trim().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    channelIds: channelIdsSchema.optional(),
    config: z.unknown().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'At least one change is required.');
export const alertDeliveryQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(30),
    cursor: z.coerce.number().int().positive().optional(),
  })
  .strict();

export interface NotificationChannelSummary {
  readonly id: string;
  readonly type: z.infer<typeof notificationChannelTypeSchema>;
  readonly label: string;
  readonly destinationHint: string;
  readonly enabled: boolean;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AlertRuleSummary {
  readonly id: string;
  readonly type: AlertRuleType;
  readonly label: string;
  readonly config: unknown;
  readonly channelIds: readonly string[];
  readonly enabled: boolean;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AlertDeliverySummary {
  readonly id: string;
  readonly sequence: number;
  readonly ruleId: string;
  readonly ruleLabel: string;
  readonly channelId: string;
  readonly channelLabel: string;
  readonly ruleType: AlertRuleType;
  readonly state: z.infer<typeof alertDeliveryStateSchema>;
  readonly attemptCount: number;
  readonly nextAttemptAt: string;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
}

interface Scope {
  readonly userId: string;
  readonly projectId: string;
  readonly environment: string;
}

export interface AlertingStore {
  listChannels(scope: Scope): Promise<readonly NotificationChannelSummary[]>;
  createChannel(
    scope: Scope & {
      readonly type: z.infer<typeof notificationChannelTypeSchema>;
      readonly label: string;
      readonly secret: NotificationChannelSecret;
    },
  ): Promise<NotificationChannelSummary>;
  updateChannel(
    scope: Scope & {
      readonly channelId: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly secret?: NotificationChannelSecret;
    },
  ): Promise<NotificationChannelSummary>;
  deleteChannel(scope: Scope & { readonly channelId: string }): Promise<void>;
  listRules(scope: Scope): Promise<readonly AlertRuleSummary[]>;
  createRule(
    scope: Scope & {
      readonly type: AlertRuleType;
      readonly label: string;
      readonly channelIds: readonly string[];
      readonly config: unknown;
    },
  ): Promise<AlertRuleSummary>;
  updateRule(
    scope: Scope & {
      readonly ruleId: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly channelIds?: readonly string[];
      readonly config?: unknown;
    },
  ): Promise<AlertRuleSummary>;
  deleteRule(scope: Scope & { readonly ruleId: string }): Promise<void>;
  listDeliveries(scope: Scope & { readonly limit: number; readonly cursor?: number }): Promise<{
    readonly data: readonly AlertDeliverySummary[];
    readonly nextCursor?: string;
  }>;
}

export class AlertingAccessDeniedError extends Error {}
export class AlertingNotFoundError extends Error {}
export class AlertingConflictError extends Error {}

export function registerAlertingRoutes(
  app: FastifyInstance,
  auth: HostedAuthOptions,
  store: AlertingStore | undefined,
): void {
  async function handle(
    request: FastifyRequest,
    reply: FastifyReply,
    action: (userId: string, alerting: AlertingStore) => Promise<unknown>,
  ): Promise<unknown> {
    const principal = await requireConsoleSession(request, reply, auth, request.method !== 'GET');
    if (principal === undefined) return;
    try {
      if (store === undefined) throw new Error('Alerting store is unavailable.');
      return await action(principal.userId, store);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({
          error: { code: 'invalid_request', message: 'The alert configuration is invalid.' },
        });
      }
      if (error instanceof AlertingAccessDeniedError) {
        return reply.code(403).send({
          error: {
            code: 'forbidden',
            message: 'Alert management requires an Owner or Admin role.',
          },
        });
      }
      if (error instanceof AlertingNotFoundError) {
        return reply.code(404).send({
          error: { code: 'not_found', message: 'The alert resource was not found.' },
        });
      }
      if (error instanceof AlertingConflictError) {
        return reply.code(409).send({
          error: {
            code: 'conflict',
            message: 'The alert configuration conflicts with its channels.',
          },
        });
      }
      return reply.code(503).send({
        error: {
          code: 'control_plane_unavailable',
          message: 'Alert management is temporarily unavailable.',
        },
      });
    }
  }

  const channels = '/v1/projects/:projectId/environments/:environment/alert-channels';
  app.get(channels, (request, reply) =>
    handle(request, reply, (userId, alerting) =>
      alerting.listChannels({ userId, ...scopeSchema.parse(request.params) }),
    ),
  );
  app.post(channels, { bodyLimit: 16_384 }, (request, reply) =>
    handle(request, reply, async (userId, alerting) => {
      const body = createNotificationChannelSchema.parse(request.body);
      const secret = validateNotificationChannelSecret(body.type, body.secret);
      const result = await alerting.createChannel({
        userId,
        ...scopeSchema.parse(request.params),
        type: body.type,
        label: body.label,
        secret,
      });
      return reply.code(201).send(result);
    }),
  );
  app.patch(`${channels}/:channelId`, { bodyLimit: 16_384 }, (request, reply) =>
    handle(request, reply, async (userId, alerting) => {
      const body = updateNotificationChannelSchema.parse(request.body);
      const existing = await alerting.listChannels({
        userId,
        ...scopeSchema.parse(request.params),
      });
      const path = channelPathSchema.parse(request.params);
      const current = existing.find((channel) => channel.id === path.channelId);
      if (current === undefined) throw new AlertingNotFoundError();
      const secret =
        body.secret === undefined
          ? undefined
          : validateNotificationChannelSecret(current.type, body.secret);
      return alerting.updateChannel({
        userId,
        ...path,
        ...(body.label === undefined ? {} : { label: body.label }),
        ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        ...(secret === undefined ? {} : { secret }),
      });
    }),
  );
  app.delete(`${channels}/:channelId`, (request, reply) =>
    handle(request, reply, async (userId, alerting) => {
      await alerting.deleteChannel({ userId, ...channelPathSchema.parse(request.params) });
      return reply.code(204).send();
    }),
  );

  const rules = '/v1/projects/:projectId/environments/:environment/alert-rules';
  app.get(rules, (request, reply) =>
    handle(request, reply, (userId, alerting) =>
      alerting.listRules({ userId, ...scopeSchema.parse(request.params) }),
    ),
  );
  app.post(rules, { bodyLimit: 16_384 }, (request, reply) =>
    handle(request, reply, async (userId, alerting) => {
      const body = createAlertRuleSchema.parse(request.body);
      parseAlertRuleConfig(body.type, body.config);
      const result = await alerting.createRule({
        userId,
        ...scopeSchema.parse(request.params),
        ...body,
      });
      return reply.code(201).send(result);
    }),
  );
  app.patch(`${rules}/:ruleId`, { bodyLimit: 16_384 }, (request, reply) =>
    handle(request, reply, async (userId, alerting) => {
      const path = rulePathSchema.parse(request.params);
      const body = updateAlertRuleSchema.parse(request.body);
      if (body.config !== undefined) {
        const currentRules = await alerting.listRules({ userId, ...path });
        const current = currentRules.find((rule) => rule.id === path.ruleId);
        if (current === undefined) throw new AlertingNotFoundError();
        parseAlertRuleConfig(current.type, body.config);
      }
      return alerting.updateRule({
        userId,
        ...path,
        ...(body.label === undefined ? {} : { label: body.label }),
        ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        ...(body.channelIds === undefined ? {} : { channelIds: body.channelIds }),
        ...(body.config === undefined ? {} : { config: body.config }),
      });
    }),
  );
  app.delete(`${rules}/:ruleId`, (request, reply) =>
    handle(request, reply, async (userId, alerting) => {
      await alerting.deleteRule({ userId, ...rulePathSchema.parse(request.params) });
      return reply.code(204).send();
    }),
  );

  app.get('/v1/projects/:projectId/environments/:environment/alert-deliveries', (request, reply) =>
    handle(request, reply, (userId, alerting) => {
      const query = alertDeliveryQuerySchema.parse(request.query);
      return alerting.listDeliveries({
        userId,
        ...scopeSchema.parse(request.params),
        limit: query.limit,
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      });
    }),
  );
}
