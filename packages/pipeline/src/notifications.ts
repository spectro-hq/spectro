import { z } from 'zod';

export const notificationChannelTypeSchema = z.enum(['webhook', 'slack', 'email']);
export type NotificationChannelType = z.infer<typeof notificationChannelTypeSchema>;

export const alertRuleTypeSchema = z.enum(['new_issue', 'issue_regression', 'threshold']);
export type AlertRuleType = z.infer<typeof alertRuleTypeSchema>;

export const alertDeliveryStateSchema = z.enum([
  'queued',
  'sending',
  'delivered',
  'retrying',
  'failed',
  'suppressed',
]);
export type AlertDeliveryState = z.infer<typeof alertDeliveryStateSchema>;

const cooldownSeconds = z.number().int().min(60).max(86_400);
const windowSeconds = z.union([
  z.literal(60),
  z.literal(300),
  z.literal(900),
  z.literal(1800),
  z.literal(3600),
]);

export const sourceAlertRuleConfigSchema = z.object({ cooldownSeconds }).strict();
export type SourceAlertRuleConfig = z.infer<typeof sourceAlertRuleConfigSchema>;

export const thresholdAlertRuleConfigSchema = z
  .object({
    metric: z.enum(['error_count', 'http_5xx_failure_rate', 'web_vital_poor_ratio']),
    comparison: z.enum(['gt', 'gte']),
    threshold: z.number().finite().min(0).max(1_000_000_000),
    windowSeconds,
    minimumSamples: z.number().int().min(1).max(1_000_000),
    cadenceSeconds: windowSeconds,
    cooldownSeconds,
    webVital: z.enum(['cls', 'fcp', 'inp', 'lcp', 'ttfb']).optional(),
  })
  .strict()
  .superRefine((config, context) => {
    if (config.cadenceSeconds > config.windowSeconds) {
      context.addIssue({
        code: 'custom',
        path: ['cadenceSeconds'],
        message: 'The evaluation cadence cannot exceed the window.',
      });
    }
    if (config.metric !== 'error_count' && (config.threshold > 1 || config.threshold < 0)) {
      context.addIssue({
        code: 'custom',
        path: ['threshold'],
        message: 'Ratio thresholds must be between zero and one.',
      });
    }
    if (config.metric === 'web_vital_poor_ratio' && config.webVital === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['webVital'],
        message: 'A Web Vital is required for this metric.',
      });
    }
    if (config.metric !== 'web_vital_poor_ratio' && config.webVital !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['webVital'],
        message: 'webVital is only valid for the Web Vital poor-ratio metric.',
      });
    }
  });
export type ThresholdAlertRuleConfig = z.infer<typeof thresholdAlertRuleConfigSchema>;

export function parseAlertRuleConfig(
  type: AlertRuleType,
  value: unknown,
): SourceAlertRuleConfig | ThresholdAlertRuleConfig {
  return type === 'threshold'
    ? thresholdAlertRuleConfigSchema.parse(value)
    : sourceAlertRuleConfigSchema.parse(value);
}

export const alertNotificationSchema = z
  .object({
    deliveryId: z.string().regex(/^dlv_[A-Za-z0-9_-]{1,120}$/),
    ruleId: z.string().regex(/^alr_[A-Za-z0-9_-]{1,120}$/),
    ruleRevision: z.number().int().positive(),
    ruleType: alertRuleTypeSchema,
    projectId: z.string().regex(/^prj_[A-Za-z0-9_-]{1,120}$/),
    environment: z.string().min(1).max(64),
    fingerprint: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .optional(),
    sourceEventId: z.string().uuid().optional(),
    admittedAt: z.number().int().positive().optional(),
    releaseVersion: z.string().min(1).max(128).optional(),
    windowStart: z.string().datetime().optional(),
    windowEnd: z.string().datetime().optional(),
    metric: z.string().min(1).max(64).optional(),
    value: z.number().finite().optional(),
    sampleCount: z.number().int().nonnegative().optional(),
    evidencePath: z.string().startsWith('/app/').max(2048),
  })
  .strict();
export type AlertNotification = z.infer<typeof alertNotificationSchema>;

export function issueEvidencePath(input: {
  readonly projectId: string;
  readonly environment: string;
  readonly fingerprint: string;
}): string {
  const query = new URLSearchParams({
    organization: '',
    project: input.projectId,
    environment: input.environment,
    source: 'live',
    fingerprint: input.fingerprint,
  });
  query.delete('organization');
  return `/app/issues?${query.toString()}`;
}

export function notificationEvidenceUrl(publicOrigin: string, evidencePath: string): string {
  const origin = new URL(publicOrigin);
  if (
    origin.protocol !== 'https:' &&
    origin.hostname !== 'localhost' &&
    origin.hostname !== '127.0.0.1'
  ) {
    throw new Error('The Console public origin must use HTTPS.');
  }
  const path = new URL(evidencePath, origin);
  if (path.origin !== origin.origin || !path.pathname.startsWith('/app/')) {
    throw new Error('Notification evidence must remain on the Console origin.');
  }
  return path.href;
}

export function webhookNotificationBody(
  notification: AlertNotification,
  publicOrigin: string,
): string {
  return JSON.stringify({
    version: 1,
    delivery_id: notification.deliveryId,
    rule: {
      id: notification.ruleId,
      revision: notification.ruleRevision,
      type: notification.ruleType,
    },
    project_id: notification.projectId,
    environment: notification.environment,
    ...(notification.fingerprint === undefined ? {} : { fingerprint: notification.fingerprint }),
    ...(notification.sourceEventId === undefined ? {} : { event_id: notification.sourceEventId }),
    ...(notification.admittedAt === undefined ? {} : { admitted_at_ms: notification.admittedAt }),
    ...(notification.releaseVersion === undefined
      ? {}
      : { release_version: notification.releaseVersion }),
    ...(notification.windowStart === undefined ? {} : { window_start: notification.windowStart }),
    ...(notification.windowEnd === undefined ? {} : { window_end: notification.windowEnd }),
    ...(notification.metric === undefined ? {} : { metric: notification.metric }),
    ...(notification.value === undefined ? {} : { value: notification.value }),
    ...(notification.sampleCount === undefined ? {} : { sample_count: notification.sampleCount }),
    evidence_url: notificationEvidenceUrl(publicOrigin, notification.evidencePath),
  });
}

export function slackNotificationBody(
  notification: AlertNotification,
  publicOrigin: string,
): string {
  const evidenceUrl = notificationEvidenceUrl(publicOrigin, notification.evidencePath);
  const title =
    notification.ruleType === 'new_issue'
      ? 'New error issue'
      : notification.ruleType === 'issue_regression'
        ? 'Resolved issue regressed'
        : 'Health threshold breached';
  const fields = [
    `*Project:* ${notification.projectId}`,
    `*Environment:* ${notification.environment}`,
    ...(notification.fingerprint === undefined
      ? []
      : [`*Fingerprint:* ${notification.fingerprint}`]),
    ...(notification.releaseVersion === undefined
      ? []
      : [`*Release:* ${notification.releaseVersion}`]),
    ...(notification.metric === undefined ? [] : [`*Metric:* ${notification.metric}`]),
    ...(notification.value === undefined ? [] : [`*Value:* ${notification.value}`]),
    ...(notification.sampleCount === undefined ? [] : [`*Samples:* ${notification.sampleCount}`]),
  ];
  return JSON.stringify({
    text: `${title} · ${notification.projectId}/${notification.environment}`,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: title, emoji: false } },
      { type: 'section', text: { type: 'mrkdwn', text: fields.join('\n') } },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `<${evidenceUrl}|Open authorized evidence in Spectro>` },
      },
    ],
  });
}

export function emailNotificationMessage(
  notification: AlertNotification,
  publicOrigin: string,
): { readonly subject: string; readonly text: string } {
  const subject =
    notification.ruleType === 'new_issue'
      ? `[Spectro] New issue in ${notification.environment}`
      : notification.ruleType === 'issue_regression'
        ? `[Spectro] Issue regression in ${notification.environment}`
        : `[Spectro] Threshold alert in ${notification.environment}`;
  return {
    subject,
    text: [
      subject,
      `Project: ${notification.projectId}`,
      `Environment: ${notification.environment}`,
      ...(notification.fingerprint === undefined
        ? []
        : [`Fingerprint: ${notification.fingerprint}`]),
      ...(notification.releaseVersion === undefined
        ? []
        : [`Release: ${notification.releaseVersion}`]),
      `Evidence: ${notificationEvidenceUrl(publicOrigin, notification.evidencePath)}`,
      `Delivery: ${notification.deliveryId}`,
    ].join('\n'),
  };
}
