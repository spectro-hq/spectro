import { z } from 'zod';

import { createSmtpEmailDeliveryPortFromEnv, type EmailDeliveryPort } from './email.js';
import {
  alertNotificationSchema,
  emailNotificationMessage,
  slackNotificationBody,
  webhookNotificationBody,
  type AlertNotification,
  type NotificationChannelType,
} from './notifications.js';
import {
  normalizeHttpsDestination,
  OutboundDeliveryError,
  sendOutboundJson,
  type AddressResolver,
  type OutboundTransport,
} from './outbound.js';

const webhookSecretSchema = z
  .object({
    url: z.string().max(2048),
    signingSecret: z.string().min(16).max(512),
  })
  .strict();
const slackSecretSchema = z.object({ url: z.string().max(2048) }).strict();
const emailSecretSchema = z.object({ to: z.string().email().max(320) }).strict();

export type NotificationChannelSecret =
  | { readonly type: 'webhook'; readonly url: string; readonly signingSecret: string }
  | { readonly type: 'slack'; readonly url: string }
  | { readonly type: 'email'; readonly to: string };

export function validateNotificationChannelSecret(
  type: NotificationChannelType,
  value: unknown,
): NotificationChannelSecret {
  if (type === 'webhook') {
    const parsed = webhookSecretSchema.parse(value);
    normalizeHttpsDestination(parsed.url);
    return { type, ...parsed };
  }
  if (type === 'slack') {
    const parsed = slackSecretSchema.parse(value);
    const url = normalizeHttpsDestination(parsed.url);
    if (
      url.hostname !== 'hooks.slack.com' ||
      !/^\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) ||
      url.search !== ''
    ) {
      throw new z.ZodError([
        {
          code: 'custom',
          path: ['url'],
          message: 'A canonical Slack incoming-webhook URL is required.',
        },
      ]);
    }
    return { type, ...parsed };
  }
  return { type, ...emailSecretSchema.parse(value) };
}

export function parseStoredNotificationChannelSecret(
  type: NotificationChannelType,
  plaintext: string,
): NotificationChannelSecret {
  const value = z.record(z.string(), z.unknown()).parse(JSON.parse(plaintext));
  const { type: storedType, ...destination } = value;
  if (storedType !== type)
    throw new Error('The notification channel type does not match its secret.');
  return validateNotificationChannelSecret(type, destination);
}

export function notificationDestinationHint(secret: NotificationChannelSecret): string {
  if (secret.type === 'email') {
    const domain = secret.to.split('@')[1];
    return domain === undefined ? 'configured recipient' : `recipient@${domain}`;
  }
  return new URL(secret.url).host;
}

export class ChannelDeliveryError extends Error {
  constructor(
    readonly code: 'http_rejected' | 'http_retryable' | 'provider_unavailable',
    readonly retryable: boolean,
  ) {
    super(code);
    this.name = 'ChannelDeliveryError';
  }
}

export interface NotificationDeliveryGatewayOptions {
  readonly publicOrigin: string;
  readonly email?: EmailDeliveryPort;
  readonly resolver?: AddressResolver;
  readonly transport?: OutboundTransport;
  readonly timeoutMs?: number;
}

export class NotificationDeliveryGateway {
  readonly #options: NotificationDeliveryGatewayOptions;

  constructor(options: NotificationDeliveryGatewayOptions) {
    this.#options = options;
  }

  async deliver(secret: NotificationChannelSecret, notificationValue: unknown): Promise<void> {
    const notification: AlertNotification = alertNotificationSchema.parse(notificationValue);
    if (secret.type === 'email') {
      if (this.#options.email === undefined) {
        throw new ChannelDeliveryError('provider_unavailable', true);
      }
      const message = emailNotificationMessage(notification, this.#options.publicOrigin);
      try {
        await this.#options.email.send({ to: secret.to, ...message });
      } catch {
        throw new ChannelDeliveryError('provider_unavailable', true);
      }
      return;
    }
    const body =
      secret.type === 'webhook'
        ? webhookNotificationBody(notification, this.#options.publicOrigin)
        : slackNotificationBody(notification, this.#options.publicOrigin);
    const response = await sendOutboundJson({
      destination: secret.url,
      body,
      deliveryId: notification.deliveryId,
      ...(secret.type === 'webhook' ? { signingSecret: secret.signingSecret } : {}),
      ...(this.#options.resolver === undefined ? {} : { resolver: this.#options.resolver }),
      ...(this.#options.transport === undefined ? {} : { transport: this.#options.transport }),
      ...(this.#options.timeoutMs === undefined ? {} : { timeoutMs: this.#options.timeoutMs }),
      maxRedirects: 0,
    });
    if (response.status >= 200 && response.status < 300) return;
    if (response.status === 429 || response.status >= 500) {
      throw new ChannelDeliveryError('http_retryable', true);
    }
    throw new ChannelDeliveryError('http_rejected', false);
  }
}

export function createNotificationDeliveryGatewayFromEnv(
  environment: NodeJS.ProcessEnv,
  options: Pick<NotificationDeliveryGatewayOptions, 'resolver' | 'transport'> = {},
): NotificationDeliveryGateway {
  const publicOrigin = environment.SPECTRO_PUBLIC_ORIGIN;
  if (!publicOrigin) throw new Error('SPECTRO_PUBLIC_ORIGIN is required for alert evidence links.');
  const email = createSmtpEmailDeliveryPortFromEnv(environment);
  return new NotificationDeliveryGateway({
    publicOrigin,
    ...(email === undefined ? {} : { email }),
    ...options,
  });
}

export function isRetryableDeliveryError(error: unknown): boolean {
  if (error instanceof OutboundDeliveryError || error instanceof ChannelDeliveryError) {
    return error.retryable;
  }
  return false;
}

export function deliveryErrorCode(error: unknown): string {
  if (error instanceof OutboundDeliveryError || error instanceof ChannelDeliveryError) {
    return error.code;
  }
  return 'delivery_rejected';
}
