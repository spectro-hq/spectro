import { randomBytes } from 'node:crypto';

import {
  notificationDestinationHint,
  NotificationSecretBox,
  parseAlertRuleConfig,
  type NotificationChannelSecret,
} from '@spectro/pipeline';
import type { Sql, TransactionSql } from 'postgres';

import {
  AlertingAccessDeniedError,
  AlertingConflictError,
  AlertingNotFoundError,
  type AlertDeliverySummary,
  type AlertingStore,
  type AlertRuleSummary,
  type NotificationChannelSummary,
} from './alerting.js';
import { organizationRoleAllows, type OrganizationRole } from './organization-permissions.js';

interface Scope {
  readonly userId: string;
  readonly projectId: string;
  readonly environment: string;
}

interface ChannelRow {
  readonly id: string;
  readonly organization_id: string;
  readonly type: 'webhook' | 'slack' | 'email';
  readonly label: string;
  readonly destination_hint: string;
  readonly encrypted_secret: Buffer;
  readonly secret_nonce: Buffer;
  readonly secret_authentication_tag: Buffer;
  readonly secret_key_version: number;
  readonly enabled: boolean;
  readonly revision: number;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly deleted_at: Date | null;
}

interface RuleRow {
  readonly id: string;
  readonly organization_id: string;
  readonly type: 'new_issue' | 'issue_regression' | 'threshold';
  readonly label: string;
  readonly config_json: unknown;
  readonly enabled: boolean;
  readonly revision: number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

interface DeliveryRow {
  readonly id: string;
  readonly delivery_sequence: string | number;
  readonly rule_id: string;
  readonly rule_label: string;
  readonly channel_id: string;
  readonly channel_label: string;
  readonly rule_type: 'new_issue' | 'issue_regression' | 'threshold';
  readonly state: AlertDeliverySummary['state'];
  readonly attempt_count: number;
  readonly next_attempt_at: Date;
  readonly last_error_code: string | null;
  readonly created_at: Date;
  readonly delivered_at: Date | null;
}

function channelSummary(row: ChannelRow): NotificationChannelSummary {
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    destinationHint: row.destination_hint,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function ruleSummary(row: RuleRow, channelIds: readonly string[]): AlertRuleSummary {
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    config: row.config_json,
    channelIds,
    enabled: row.enabled,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function requireAdmin(sql: TransactionSql, input: Scope): Promise<string> {
  const [membership] = await sql<
    { readonly role: OrganizationRole; readonly organization_id: string }[]
  >`
    SELECT membership.role, project.organization_id
    FROM project_environments AS environment
    JOIN projects AS project ON project.id = environment.project_id
    JOIN organization_memberships AS membership ON membership.organization_id = project.organization_id
    JOIN console_users AS person ON person.id = membership.user_id
    WHERE project.id = ${input.projectId} AND environment.name = ${input.environment}
      AND person.id = ${input.userId} AND person.disabled_at IS NULL
    FOR SHARE OF membership, person
  `;
  if (membership === undefined || !organizationRoleAllows(membership.role, 'project:manage')) {
    throw new AlertingAccessDeniedError();
  }
  return membership.organization_id;
}

async function audit(
  sql: TransactionSql,
  input: Scope,
  organizationId: string,
  action: string,
  resourceId: string,
): Promise<void> {
  await sql`
    INSERT INTO workspace_audit_log (organization_id, actor_id, action, resource_id)
    VALUES (${organizationId}, ${input.userId}, ${action}, ${resourceId})
  `;
}

function associatedData(input: {
  readonly id: string;
  readonly projectId: string;
  readonly environment: string;
  readonly revision: number;
}): string {
  return `notification-channel:${input.id}:${input.projectId}:${input.environment}:${input.revision}`;
}

export class PostgresAlertingStore implements AlertingStore {
  readonly #sql: Sql;
  readonly #secrets: NotificationSecretBox;

  constructor(sql: Sql, secrets: NotificationSecretBox) {
    this.#sql = sql;
    this.#secrets = secrets;
  }

  async listChannels(input: Scope): Promise<readonly NotificationChannelSummary[]> {
    return this.#sql.begin(async (sql) => {
      await requireAdmin(sql, input);
      const rows = await sql<ChannelRow[]>`
        SELECT * FROM notification_channels
        WHERE project_id = ${input.projectId} AND environment = ${input.environment}
          AND deleted_at IS NULL
        ORDER BY created_at DESC, id
        LIMIT 100
      `;
      return rows.map(channelSummary);
    });
  }

  async createChannel(
    input: Scope & {
      readonly type: ChannelRow['type'];
      readonly label: string;
      readonly secret: NotificationChannelSecret;
    },
  ): Promise<NotificationChannelSummary> {
    const id = `nch_${randomBytes(16).toString('base64url')}`;
    return this.#sql.begin(async (sql) => {
      const organizationId = await requireAdmin(sql, input);
      const [count] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count FROM notification_channels
        WHERE project_id = ${input.projectId} AND environment = ${input.environment}
          AND deleted_at IS NULL
      `;
      if ((count?.count ?? 0) >= 100) throw new AlertingConflictError();
      const aad = associatedData({ id, ...input, revision: 1 });
      const encrypted = this.#secrets.encrypt(JSON.stringify(input.secret), aad);
      const [row] = await sql<ChannelRow[]>`
        INSERT INTO notification_channels (
          id, organization_id, project_id, environment, type, label, destination_hint,
          encrypted_secret, secret_nonce, secret_authentication_tag, secret_key_version, created_by
        ) VALUES (
          ${id}, ${organizationId}, ${input.projectId}, ${input.environment}, ${input.type},
          ${input.label}, ${notificationDestinationHint(input.secret)}, ${encrypted.ciphertext},
          ${encrypted.nonce}, ${encrypted.authenticationTag}, ${encrypted.keyVersion}, ${input.userId}
        )
        RETURNING *
      `;
      if (row === undefined) throw new Error('Notification channel was not created.');
      await audit(sql, input, organizationId, 'notification_channel.created', id);
      return channelSummary(row);
    });
  }

  async updateChannel(
    input: Scope & {
      readonly channelId: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly secret?: NotificationChannelSecret;
    },
  ): Promise<NotificationChannelSummary> {
    return this.#sql.begin(async (sql) => {
      const organizationId = await requireAdmin(sql, input);
      const [current] = await sql<ChannelRow[]>`
        SELECT * FROM notification_channels
        WHERE id = ${input.channelId} AND project_id = ${input.projectId}
          AND environment = ${input.environment} AND deleted_at IS NULL
        FOR UPDATE
      `;
      if (current === undefined) throw new AlertingNotFoundError();
      const revision = input.secret === undefined ? current.revision : current.revision + 1;
      const encrypted =
        input.secret === undefined
          ? undefined
          : this.#secrets.encrypt(
              JSON.stringify(input.secret),
              associatedData({
                id: input.channelId,
                projectId: input.projectId,
                environment: input.environment,
                revision,
              }),
            );
      const [row] = await sql<ChannelRow[]>`
        UPDATE notification_channels SET
          label = coalesce(${input.label ?? null}, label),
          enabled = coalesce(${input.enabled ?? null}, enabled),
          revision = ${revision},
          destination_hint = ${input.secret === undefined ? current.destination_hint : notificationDestinationHint(input.secret)},
          encrypted_secret = coalesce(${encrypted?.ciphertext ?? null}, encrypted_secret),
          secret_nonce = coalesce(${encrypted?.nonce ?? null}, secret_nonce),
          secret_authentication_tag = coalesce(
            ${encrypted?.authenticationTag ?? null}, secret_authentication_tag
          ),
          secret_key_version = ${encrypted?.keyVersion ?? current.secret_key_version},
          updated_at = now()
        WHERE id = ${current.id}
        RETURNING *
      `;
      if (row === undefined) throw new Error('Notification channel update returned no row.');
      await audit(sql, input, organizationId, 'notification_channel.updated', current.id);
      return channelSummary(row);
    });
  }

  async deleteChannel(input: Scope & { readonly channelId: string }): Promise<void> {
    await this.#sql.begin(async (sql) => {
      const organizationId = await requireAdmin(sql, input);
      const [row] = await sql<{ readonly id: string }[]>`
        UPDATE notification_channels SET enabled = false, deleted_at = now(), updated_at = now()
        WHERE id = ${input.channelId} AND project_id = ${input.projectId}
          AND environment = ${input.environment} AND deleted_at IS NULL
        RETURNING id
      `;
      if (row === undefined) {
        const [existing] = await sql<{ readonly id: string }[]>`
          SELECT id FROM notification_channels WHERE id = ${input.channelId}
            AND project_id = ${input.projectId} AND environment = ${input.environment}
        `;
        if (existing === undefined) throw new AlertingNotFoundError();
        return;
      }
      await audit(sql, input, organizationId, 'notification_channel.revoked', row.id);
      await sql`
        UPDATE alert_deliveries SET state = 'suppressed', updated_at = now(),
          lease_owner = NULL, lease_expires_at = NULL, last_error_code = 'channel_disabled'
        WHERE channel_id = ${row.id} AND state IN ('queued', 'retrying', 'sending')
      `;
    });
  }

  async listRules(input: Scope): Promise<readonly AlertRuleSummary[]> {
    return this.#sql.begin(async (sql) => {
      await requireAdmin(sql, input);
      const rows = await sql<RuleRow[]>`
        SELECT * FROM alert_rules
        WHERE project_id = ${input.projectId} AND environment = ${input.environment}
          AND deleted_at IS NULL
        ORDER BY created_at DESC, id LIMIT 100
      `;
      const channels = await sql<{ readonly rule_id: string; readonly channel_id: string }[]>`
        SELECT attached.rule_id, attached.channel_id FROM alert_rule_channels AS attached
        JOIN alert_rules AS rule ON rule.id = attached.rule_id
        WHERE rule.project_id = ${input.projectId} AND rule.environment = ${input.environment}
          AND rule.deleted_at IS NULL
        ORDER BY attached.rule_id, attached.channel_id
      `;
      return rows.map((row) =>
        ruleSummary(
          row,
          channels
            .filter((channel) => channel.rule_id === row.id)
            .map((channel) => channel.channel_id),
        ),
      );
    });
  }

  async createRule(
    input: Scope & {
      readonly type: RuleRow['type'];
      readonly label: string;
      readonly channelIds: readonly string[];
      readonly config: unknown;
    },
  ): Promise<AlertRuleSummary> {
    const id = `alr_${randomBytes(16).toString('base64url')}`;
    const config = parseAlertRuleConfig(input.type, input.config);
    return this.#sql.begin(async (sql) => {
      const organizationId = await requireAdmin(sql, input);
      const [count] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count FROM alert_rules
        WHERE project_id = ${input.projectId} AND environment = ${input.environment}
          AND deleted_at IS NULL
      `;
      if ((count?.count ?? 0) >= 100) throw new AlertingConflictError();
      await this.#requireChannels(sql, input);
      const [row] = await sql<RuleRow[]>`
        INSERT INTO alert_rules (
          id, organization_id, project_id, environment, type, label, config_json, created_by
        ) VALUES (
          ${id}, ${organizationId}, ${input.projectId}, ${input.environment}, ${input.type},
          ${input.label}, ${sql.json(config)}, ${input.userId}
        ) RETURNING *
      `;
      if (row === undefined) throw new Error('Alert rule was not created.');
      for (const channelId of input.channelIds) {
        // oxlint-disable-next-line no-await-in-loop -- a small bounded set is written in the creation transaction.
        await sql`
          INSERT INTO alert_rule_channels (rule_id, channel_id, project_id, environment)
          VALUES (${id}, ${channelId}, ${input.projectId}, ${input.environment})
        `;
      }
      await audit(sql, input, organizationId, 'alert_rule.created', id);
      return ruleSummary(row, input.channelIds);
    });
  }

  async #requireChannels(
    sql: TransactionSql,
    input: Scope & { readonly channelIds: readonly string[] },
  ): Promise<void> {
    const rows = await sql<{ readonly id: string }[]>`
      SELECT id FROM notification_channels
      WHERE project_id = ${input.projectId} AND environment = ${input.environment}
        AND deleted_at IS NULL AND id IN ${sql(input.channelIds)}
    `;
    if (rows.length !== input.channelIds.length) throw new AlertingConflictError();
  }

  async updateRule(
    input: Scope & {
      readonly ruleId: string;
      readonly label?: string;
      readonly enabled?: boolean;
      readonly channelIds?: readonly string[];
      readonly config?: unknown;
    },
  ): Promise<AlertRuleSummary> {
    return this.#sql.begin(async (sql) => {
      const organizationId = await requireAdmin(sql, input);
      const [current] = await sql<RuleRow[]>`
        SELECT * FROM alert_rules
        WHERE id = ${input.ruleId} AND project_id = ${input.projectId}
          AND environment = ${input.environment} AND deleted_at IS NULL
        FOR UPDATE
      `;
      if (current === undefined) throw new AlertingNotFoundError();
      const config =
        input.config === undefined
          ? parseAlertRuleConfig(current.type, current.config_json)
          : parseAlertRuleConfig(current.type, input.config);
      const currentChannelIds = (
        await sql<{ readonly channel_id: string }[]>`
          SELECT channel_id FROM alert_rule_channels WHERE rule_id = ${current.id} ORDER BY channel_id
        `
      ).map((row) => row.channel_id);
      const channelIds = input.channelIds ?? currentChannelIds;
      await this.#requireChannels(sql, { ...input, channelIds });
      const [row] = await sql<RuleRow[]>`
        UPDATE alert_rules SET
          label = coalesce(${input.label ?? null}, label),
          enabled = coalesce(${input.enabled ?? null}, enabled),
          config_json = ${sql.json(config)}, revision = revision + 1,
          last_evaluated_window_end = CASE WHEN ${input.config !== undefined} THEN NULL ELSE last_evaluated_window_end END,
          updated_at = now()
        WHERE id = ${current.id}
        RETURNING *
      `;
      if (row === undefined) throw new Error('Alert rule update returned no row.');
      if (input.channelIds !== undefined) {
        const detachedChannelIds = currentChannelIds.filter((id) => !channelIds.includes(id));
        if (detachedChannelIds.length > 0) {
          await sql`
            UPDATE alert_deliveries SET state = 'suppressed', updated_at = now(),
              lease_owner = NULL, lease_expires_at = NULL, last_error_code = 'destination_detached'
            WHERE rule_id = ${current.id} AND channel_id IN ${sql(detachedChannelIds)}
              AND state IN ('queued', 'retrying', 'sending')
          `;
        }
        await sql`DELETE FROM alert_rule_channels WHERE rule_id = ${current.id}`;
        for (const channelId of input.channelIds) {
          // oxlint-disable-next-line no-await-in-loop -- a small bounded set is replaced atomically.
          await sql`
            INSERT INTO alert_rule_channels (rule_id, channel_id, project_id, environment)
            VALUES (${current.id}, ${channelId}, ${input.projectId}, ${input.environment})
          `;
        }
      }
      if (input.enabled === false) {
        await sql`
          UPDATE alert_deliveries SET state = 'suppressed', updated_at = now(),
            lease_owner = NULL, lease_expires_at = NULL, last_error_code = 'rule_disabled'
          WHERE rule_id = ${current.id} AND state IN ('queued', 'retrying', 'sending')
        `;
      }
      await audit(sql, input, organizationId, 'alert_rule.updated', current.id);
      return ruleSummary(row, channelIds);
    });
  }

  async deleteRule(input: Scope & { readonly ruleId: string }): Promise<void> {
    await this.#sql.begin(async (sql) => {
      const organizationId = await requireAdmin(sql, input);
      const [row] = await sql<{ readonly id: string }[]>`
        UPDATE alert_rules SET enabled = false, deleted_at = now(), updated_at = now()
        WHERE id = ${input.ruleId} AND project_id = ${input.projectId}
          AND environment = ${input.environment} AND deleted_at IS NULL
        RETURNING id
      `;
      if (row === undefined) {
        const [existing] = await sql<{ readonly id: string }[]>`
          SELECT id FROM alert_rules WHERE id = ${input.ruleId}
            AND project_id = ${input.projectId} AND environment = ${input.environment}
        `;
        if (existing === undefined) throw new AlertingNotFoundError();
        return;
      }
      await sql`
        UPDATE alert_deliveries SET state = 'suppressed', updated_at = now(),
          lease_owner = NULL, lease_expires_at = NULL, last_error_code = 'rule_disabled'
        WHERE rule_id = ${row.id} AND state IN ('queued', 'retrying', 'sending')
      `;
      await audit(sql, input, organizationId, 'alert_rule.revoked', row.id);
    });
  }

  async listDeliveries(
    input: Scope & { readonly limit: number; readonly cursor?: number },
  ): Promise<{ readonly data: readonly AlertDeliverySummary[]; readonly nextCursor?: string }> {
    return this.#sql.begin(async (sql) => {
      await requireAdmin(sql, input);
      const rows = await sql<DeliveryRow[]>`
        SELECT delivery.id, delivery.delivery_sequence, delivery.rule_id, rule.label AS rule_label,
          delivery.channel_id, channel.label AS channel_label, delivery.rule_type,
          delivery.state, delivery.attempt_count, delivery.next_attempt_at,
          delivery.last_error_code, delivery.created_at, delivery.delivered_at
        FROM alert_deliveries AS delivery
        JOIN alert_rules AS rule ON rule.id = delivery.rule_id
        JOIN notification_channels AS channel ON channel.id = delivery.channel_id
        WHERE delivery.project_id = ${input.projectId} AND delivery.environment = ${input.environment}
          AND (${input.cursor ?? null}::bigint IS NULL OR delivery.delivery_sequence < ${input.cursor ?? 0})
        ORDER BY delivery.delivery_sequence DESC
        LIMIT ${input.limit + 1}
      `;
      const data = rows.slice(0, input.limit).map((row) => ({
        id: row.id,
        sequence: Number(row.delivery_sequence),
        ruleId: row.rule_id,
        ruleLabel: row.rule_label,
        channelId: row.channel_id,
        channelLabel: row.channel_label,
        ruleType: row.rule_type,
        state: row.state,
        attemptCount: row.attempt_count,
        nextAttemptAt: row.next_attempt_at.toISOString(),
        lastErrorCode: row.last_error_code,
        createdAt: row.created_at.toISOString(),
        deliveredAt: row.delivered_at?.toISOString() ?? null,
      }));
      const last = data.at(-1);
      return {
        data,
        ...(rows.length > input.limit && last !== undefined
          ? { nextCursor: String(last.sequence) }
          : {}),
      };
    });
  }
}
