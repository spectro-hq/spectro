import { z } from 'zod';

import { csrfJsonHeaders, fetchApiJson, readApiErrorMessage } from './auth-client.js';

const channelTypeSchema = z.enum(['webhook', 'slack', 'email']);
const ruleTypeSchema = z.enum(['new_issue', 'issue_regression', 'threshold']);
const deliveryStateSchema = z.enum([
  'queued',
  'sending',
  'delivered',
  'retrying',
  'failed',
  'suppressed',
]);

const channelSchema = z.object({
  id: z.string(),
  type: channelTypeSchema,
  label: z.string(),
  destinationHint: z.string(),
  enabled: z.boolean(),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const channelListSchema = z.array(channelSchema);

const ruleSchema = z.object({
  id: z.string(),
  type: ruleTypeSchema,
  label: z.string(),
  config: z.record(z.string(), z.unknown()),
  channelIds: z.array(z.string()),
  enabled: z.boolean(),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const ruleListSchema = z.array(ruleSchema);

const deliverySchema = z.object({
  id: z.string(),
  sequence: z.number(),
  ruleId: z.string(),
  ruleLabel: z.string(),
  channelId: z.string(),
  channelLabel: z.string(),
  ruleType: ruleTypeSchema,
  state: deliveryStateSchema,
  attemptCount: z.number().int(),
  nextAttemptAt: z.string(),
  lastErrorCode: z.string().nullable(),
  createdAt: z.string(),
  deliveredAt: z.string().nullable(),
});
const deliveryPageSchema = z.object({
  data: z.array(deliverySchema),
  nextCursor: z.string().optional(),
});

export type AlertChannel = z.infer<typeof channelSchema>;
export type AlertChannelType = z.infer<typeof channelTypeSchema>;
export type AlertRule = z.infer<typeof ruleSchema>;
export type AlertRuleType = z.infer<typeof ruleTypeSchema>;
export type AlertDelivery = z.infer<typeof deliverySchema>;

export interface AlertScope {
  readonly projectId: string;
  readonly environment: string;
}

function path(scope: AlertScope, resource: 'alert-channels' | 'alert-rules' | 'alert-deliveries') {
  return `/v1/projects/${encodeURIComponent(scope.projectId)}/environments/${encodeURIComponent(scope.environment)}/${resource}`;
}

async function mutation<T>(input: {
  readonly method: 'POST' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly body?: unknown;
  readonly schema?: z.ZodType<T>;
}): Promise<T | undefined> {
  const response = await fetch(input.url, {
    method: input.method,
    credentials: 'same-origin',
    headers: await csrfJsonHeaders(),
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  if (!response.ok) {
    throw new Error(
      await readApiErrorMessage(response, `Alert request failed (${response.status}).`),
    );
  }
  if (input.schema === undefined) return undefined;
  return input.schema.parse(await response.json());
}

export function fetchAlertChannels(
  scope: AlertScope,
  signal?: AbortSignal,
): Promise<AlertChannel[]> {
  return fetchApiJson({
    url: path(scope, 'alert-channels'),
    schema: channelListSchema,
    signal,
    fallbackError: 'Notification channels could not be loaded',
  });
}

export function createAlertChannel(
  scope: AlertScope,
  input: {
    readonly type: AlertChannelType;
    readonly label: string;
    readonly secret: Record<string, unknown>;
  },
): Promise<AlertChannel | undefined> {
  return mutation({
    method: 'POST',
    url: path(scope, 'alert-channels'),
    body: input,
    schema: channelSchema,
  });
}

export function updateAlertChannel(
  scope: AlertScope,
  channelId: string,
  input: {
    readonly label?: string;
    readonly enabled?: boolean;
    readonly secret?: Record<string, unknown>;
  },
): Promise<AlertChannel | undefined> {
  return mutation({
    method: 'PATCH',
    url: `${path(scope, 'alert-channels')}/${encodeURIComponent(channelId)}`,
    body: input,
    schema: channelSchema,
  });
}

export function deleteAlertChannel(scope: AlertScope, channelId: string): Promise<void> {
  return mutation({
    method: 'DELETE',
    url: `${path(scope, 'alert-channels')}/${encodeURIComponent(channelId)}`,
  }).then(() => undefined);
}

export function fetchAlertRules(scope: AlertScope, signal?: AbortSignal): Promise<AlertRule[]> {
  return fetchApiJson({
    url: path(scope, 'alert-rules'),
    schema: ruleListSchema,
    signal,
    fallbackError: 'Alert rules could not be loaded',
  });
}

export function createAlertRule(
  scope: AlertScope,
  input: {
    readonly type: AlertRuleType;
    readonly label: string;
    readonly channelIds: readonly string[];
    readonly config: Record<string, unknown>;
  },
): Promise<AlertRule | undefined> {
  return mutation({
    method: 'POST',
    url: path(scope, 'alert-rules'),
    body: input,
    schema: ruleSchema,
  });
}

export function updateAlertRule(
  scope: AlertScope,
  ruleId: string,
  input: {
    readonly label?: string;
    readonly enabled?: boolean;
    readonly channelIds?: readonly string[];
    readonly config?: Record<string, unknown>;
  },
): Promise<AlertRule | undefined> {
  return mutation({
    method: 'PATCH',
    url: `${path(scope, 'alert-rules')}/${encodeURIComponent(ruleId)}`,
    body: input,
    schema: ruleSchema,
  });
}

export function deleteAlertRule(scope: AlertScope, ruleId: string): Promise<void> {
  return mutation({
    method: 'DELETE',
    url: `${path(scope, 'alert-rules')}/${encodeURIComponent(ruleId)}`,
  }).then(() => undefined);
}

export function fetchAlertDeliveries(
  scope: AlertScope,
  signal?: AbortSignal,
): Promise<z.infer<typeof deliveryPageSchema>> {
  return fetchApiJson({
    url: `${path(scope, 'alert-deliveries')}?limit=30`,
    schema: deliveryPageSchema,
    signal,
    fallbackError: 'Recent alert deliveries could not be loaded',
  });
}
