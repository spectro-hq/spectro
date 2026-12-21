import { createHash, randomBytes } from 'node:crypto';

import {
  issueEvidencePath,
  parseAlertRuleConfig,
  type AlertNotification,
  type AlertRuleType,
} from '@spectro/pipeline';
import type { TransactionSql } from 'postgres';

interface RuleChannelRow {
  readonly id: string;
  readonly rule_type: AlertRuleType;
  readonly organization_id: string;
  readonly revision: number;
  readonly config_json: unknown;
  readonly cooldown_last_triggered_at: Date | null;
  readonly channel_id: string;
  readonly channel_enabled: boolean;
}

export function alertIdempotencyKey(input: {
  readonly ruleId: string;
  readonly ruleRevision: number;
  readonly channelId: string;
  readonly source: string;
}): string {
  const digest = createHash('sha256')
    .update(`${input.ruleId}:${input.ruleRevision}:${input.channelId}:${input.source}`, 'utf8')
    .digest('hex');
  return `v1_${digest}`;
}

export async function queueSourceAlert(
  sql: TransactionSql,
  input: {
    readonly projectId: string;
    readonly environment: string;
    readonly fingerprint: string;
    readonly eventId: string;
    readonly admittedAt: number;
    readonly releaseVersion?: string;
    readonly ruleType: 'new_issue' | 'issue_regression';
  },
): Promise<void> {
  const rules = await sql<RuleChannelRow[]>`
    SELECT rule.id, rule.type AS rule_type, rule.organization_id, rule.revision, rule.config_json,
      rule.cooldown_last_triggered_at, channel.id AS channel_id,
      (channel.enabled AND channel.deleted_at IS NULL) AS channel_enabled
    FROM alert_rules AS rule
    JOIN alert_rule_channels AS attached ON attached.rule_id = rule.id
    JOIN notification_channels AS channel ON channel.id = attached.channel_id
    WHERE rule.project_id = ${input.projectId}
      AND rule.environment = ${input.environment}
      AND rule.type = ${input.ruleType}
      AND rule.enabled AND rule.deleted_at IS NULL
      AND attached.project_id = rule.project_id AND attached.environment = rule.environment
      AND channel.project_id = rule.project_id AND channel.environment = rule.environment
    ORDER BY rule.id, channel.id
    FOR UPDATE OF rule
  `;
  const [clock] = await sql<{ readonly now: Date }[]>`SELECT transaction_timestamp() AS now`;
  const now = clock?.now ?? new Date();
  const triggeredRules = new Set<string>();
  for (const rule of rules) {
    const config = parseAlertRuleConfig(rule.rule_type satisfies AlertRuleType, rule.config_json);
    const cooldownActive =
      rule.cooldown_last_triggered_at !== null &&
      now.getTime() - rule.cooldown_last_triggered_at.getTime() < config.cooldownSeconds * 1_000;
    const deliveryId = `dlv_${randomBytes(16).toString('base64url')}`;
    const payload: AlertNotification = {
      deliveryId,
      ruleId: rule.id,
      ruleRevision: rule.revision,
      ruleType: input.ruleType,
      projectId: input.projectId,
      environment: input.environment,
      fingerprint: input.fingerprint,
      sourceEventId: input.eventId,
      admittedAt: input.admittedAt,
      ...(input.releaseVersion === undefined ? {} : { releaseVersion: input.releaseVersion }),
      evidencePath: issueEvidencePath(input),
    };
    const state = cooldownActive || !rule.channel_enabled ? 'suppressed' : 'queued';
    // oxlint-disable-next-line no-await-in-loop -- idempotency and cooldown share this serialized source transaction.
    await sql`
      INSERT INTO alert_deliveries (
        id, organization_id, project_id, environment, rule_id, rule_revision,
        channel_id, idempotency_key, rule_type, source_event_id, fingerprint,
        payload_json, state, next_attempt_at
      ) VALUES (
        ${deliveryId}, ${rule.organization_id}, ${input.projectId}, ${input.environment},
        ${rule.id}, ${rule.revision}, ${rule.channel_id},
        ${alertIdempotencyKey({
          ruleId: rule.id,
          ruleRevision: rule.revision,
          channelId: rule.channel_id,
          source: `${input.ruleType}:${input.eventId}`,
        })},
        ${input.ruleType}, ${input.eventId}, ${input.fingerprint}, ${sql.json(payload)},
        ${state}, ${now}
      )
      ON CONFLICT (idempotency_key) DO NOTHING
    `;
    if (state === 'queued') triggeredRules.add(rule.id);
  }
  for (const ruleId of triggeredRules) {
    // oxlint-disable-next-line no-await-in-loop -- rule cooldown state belongs to this serialized transaction.
    await sql`
      UPDATE alert_rules SET cooldown_last_triggered_at = ${now}
      WHERE id = ${ruleId}
    `;
  }
}
