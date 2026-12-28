import { randomBytes, randomInt } from 'node:crypto';

import {
  DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS,
  alertNotificationSchema,
  buildClickHouseLogicalExpiryClause,
  deliveryErrorCode,
  isRetryableDeliveryError,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  parseStoredNotificationChannelSecret,
  resolveTrustedProcessorNowMs,
  thresholdAlertRuleConfigSchema,
  type AlertNotification,
  type ClickHouseLogicalExpiryClause,
  type RetentionPolicyPort,
  type ThresholdAlertRuleConfig,
} from '@spectro/pipeline';
import type { Sql, TransactionSql } from 'postgres';

import { alertIdempotencyKey } from './alert-store.js';

interface AlertMetricsResult {
  json<T>(): Promise<T[]>;
}

export interface AlertMetricsClient {
  query(input: {
    query: string;
    query_params: Record<string, string | number>;
    format: 'JSONEachRow';
  }): Promise<AlertMetricsResult>;
}

interface ThresholdRuleRow {
  readonly id: string;
  readonly organization_id: string;
  readonly project_id: string;
  readonly environment: string;
  readonly revision: number;
  readonly config_json: unknown;
  readonly cooldown_last_triggered_at: Date | null;
  readonly last_evaluated_window_end: Date | null;
}

interface DeliveryClaimRow {
  readonly id: string;
  readonly channel_id: string;
  readonly project_id: string;
  readonly environment: string;
  readonly channel_revision: number;
  readonly channel_type: 'webhook' | 'slack' | 'email';
  readonly encrypted_secret: Buffer;
  readonly secret_nonce: Buffer;
  readonly secret_authentication_tag: Buffer;
  readonly secret_key_version: number;
  readonly payload_json: unknown;
  readonly attempt_count: number;
}

export interface AlertWorkerRunResult {
  readonly claimed: number;
  readonly delivered: number;
  readonly retrying: number;
  readonly failed: number;
  readonly evaluated: number;
  readonly evaluationErrors: number;
}

function thresholdEvidencePath(rule: ThresholdRuleRow): string {
  const query = new URLSearchParams({
    project: rule.project_id,
    environment: rule.environment,
    range: '1h',
    source: 'live',
  });
  return `/app/?${query.toString()}`;
}

function metricQuery(config: ThresholdAlertRuleConfig, expirySql?: string): string {
  const expiryClause = expirySql === undefined ? '' : ` AND ${expirySql}`;
  const scope = `
    FROM spectro.events_v1 FINAL
    WHERE project_id = {projectId:String} AND environment = {environment:String}
      AND timestamp_ms >= {startMs:UInt64} AND timestamp_ms < {endMs:UInt64}${expiryClause}
  `;
  if (config.metric === 'error_count') {
    return `
      SELECT toUInt64(count()) AS samples, toFloat64(count()) AS value
      ${scope} AND event_type = 'error'
      SETTINGS max_execution_time = 5, max_threads = 2, max_rows_to_read = 2000000,
        max_bytes_to_read = 268435456, read_overflow_mode = 'throw'
    `;
  }
  if (config.metric === 'http_5xx_failure_rate') {
    return `
      SELECT toUInt64(count()) AS samples,
        if(count() = 0, 0, toFloat64(countIf(JSONExtractUInt(payload_json, 'response', 'status') BETWEEN 500 AND 599)) / count()) AS value
      ${scope} AND event_type = 'network'
        AND JSONExtractUInt(payload_json, 'response', 'status') > 0
      SETTINGS max_execution_time = 5, max_threads = 2, max_rows_to_read = 2000000,
        max_bytes_to_read = 268435456, read_overflow_mode = 'throw'
    `;
  }
  return `
    SELECT toUInt64(count()) AS samples,
      if(count() = 0, 0, toFloat64(countIf(JSONExtractString(payload_json, 'rating') = 'poor')) / count()) AS value
    ${scope} AND event_type = 'performance' AND event_name = {eventName:String}
    SETTINGS max_execution_time = 5, max_threads = 2, max_rows_to_read = 2000000,
        max_bytes_to_read = 268435456, read_overflow_mode = 'throw'
  `;
}

function compare(value: number, config: ThresholdAlertRuleConfig): boolean {
  return config.comparison === 'gt' ? value > config.threshold : value >= config.threshold;
}

export class AlertDeliveryWorker {
  readonly #sql: Sql;
  readonly #clickhouse: AlertMetricsClient;
  readonly #gateway: NotificationDeliveryGateway;
  readonly #secrets: NotificationSecretBox;
  readonly #clock: () => number;
  readonly #owner: string;
  readonly #leaseMs: number;
  readonly #maxDeliveries: number;
  readonly #maxRules: number;
  readonly #retentionPolicy: RetentionPolicyPort | undefined;
  readonly #maxClockSkewMs: number;

  constructor(input: {
    readonly sql: Sql;
    readonly clickhouse: AlertMetricsClient;
    readonly gateway: NotificationDeliveryGateway;
    readonly secrets: NotificationSecretBox;
    readonly clock?: () => number;
    readonly leaseMs?: number;
    readonly maxDeliveries?: number;
    readonly maxRules?: number;
    readonly retentionPolicy?: RetentionPolicyPort;
    readonly maxClockSkewMs?: number;
  }) {
    this.#sql = input.sql;
    this.#clickhouse = input.clickhouse;
    this.#gateway = input.gateway;
    this.#secrets = input.secrets;
    this.#clock = input.clock ?? Date.now;
    this.#leaseMs = input.leaseMs ?? 60_000;
    this.#maxDeliveries = input.maxDeliveries ?? 20;
    this.#maxRules = input.maxRules ?? 50;
    this.#retentionPolicy = input.retentionPolicy;
    this.#maxClockSkewMs = input.maxClockSkewMs ?? DEFAULT_RETENTION_MAX_CLOCK_SKEW_MS;
    this.#owner = `alert_${randomBytes(12).toString('base64url')}`;
    if (
      !Number.isInteger(this.#leaseMs) ||
      this.#leaseMs < 1_000 ||
      this.#leaseMs > 300_000 ||
      !Number.isInteger(this.#maxDeliveries) ||
      this.#maxDeliveries < 1 ||
      this.#maxDeliveries > 100 ||
      !Number.isInteger(this.#maxRules) ||
      this.#maxRules < 1 ||
      this.#maxRules > 100 ||
      !Number.isSafeInteger(this.#maxClockSkewMs) ||
      this.#maxClockSkewMs < 0 ||
      this.#maxClockSkewMs > 60_000
    ) {
      throw new Error('Alert worker bounds are invalid.');
    }
  }

  async #verifyRetentionGate(): Promise<ClickHouseLogicalExpiryClause | undefined> {
    if (this.#retentionPolicy === undefined) {
      return undefined;
    }
    const state = await this.#retentionPolicy.getRetentionState({ clock: this.#clock });
    if (state.mode === 'off') {
      return undefined;
    }
    const hostNowMs = state.observedHostNowMs ?? this.#clock();
    const trustedNowMs = resolveTrustedProcessorNowMs({
      hostNowMs,
      trustedDbNowMs: state.serverNowMs,
      recoveryFloorMs: state.recoveryFloorMs,
      maxClockSkewMs: this.#maxClockSkewMs,
    });
    return buildClickHouseLogicalExpiryClause(state, trustedNowMs);
  }

  async runOnce(): Promise<AlertWorkerRunResult> {
    await this.#verifyRetentionGate();
    const delivery = await this.#deliverPendingChecked();
    const evaluation = await this.evaluateThresholds();
    return { ...delivery, ...evaluation };
  }

  async deliverPending(): Promise<Omit<AlertWorkerRunResult, 'evaluated' | 'evaluationErrors'>> {
    await this.#verifyRetentionGate();
    return this.#deliverPendingChecked();
  }

  async #deliverPendingChecked(): Promise<
    Omit<AlertWorkerRunResult, 'evaluated' | 'evaluationErrors'>
  > {
    await this.#sql`
      UPDATE alert_deliveries AS delivery SET state = 'suppressed', updated_at = now(),
        lease_owner = NULL, lease_expires_at = NULL, last_error_code = 'destination_disabled'
      FROM alert_rules AS rule, notification_channels AS channel
      WHERE delivery.rule_id = rule.id AND delivery.channel_id = channel.id
        AND delivery.state IN ('queued', 'retrying')
        AND (
          NOT rule.enabled OR rule.deleted_at IS NOT NULL OR NOT channel.enabled OR channel.deleted_at IS NOT NULL
          OR NOT EXISTS (
            SELECT 1 FROM alert_rule_channels AS attached
            WHERE attached.rule_id = delivery.rule_id AND attached.channel_id = delivery.channel_id
              AND attached.project_id = delivery.project_id AND attached.environment = delivery.environment
          )
        )
    `;
    const exhausted = await this.#sql<{ readonly id: string }[]>`
      UPDATE alert_deliveries SET state = 'failed', last_error_code = 'attempts_exhausted',
        lease_owner = NULL, lease_expires_at = NULL, updated_at = now(), delivered_at = NULL
      WHERE attempt_count >= 5 AND (
        state IN ('queued', 'retrying')
        OR (state = 'sending' AND lease_expires_at <= now())
      )
      RETURNING id
    `;
    let claimed = 0;
    let delivered = 0;
    let retrying = 0;
    let failed = exhausted.length;
    for (let slot = 0; slot < this.#maxDeliveries; slot += 1) {
      // Each item is claimed immediately before its own authorization and send.
      // No later batch item can age out while an earlier provider request is slow.
      // oxlint-disable-next-line no-await-in-loop -- claims and external side effects are intentionally serialized.
      const claim = await this.#claimNext();
      if (claim === undefined) break;
      claimed += 1;
      // oxlint-disable-next-line no-await-in-loop -- revocation and lease ownership are rechecked before every send.
      if (!(await this.#authorizeClaim(claim.id))) continue;
      try {
        const plaintext = this.#secrets.decrypt(
          {
            ciphertext: claim.encrypted_secret,
            nonce: claim.secret_nonce,
            authenticationTag: claim.secret_authentication_tag,
            keyVersion: claim.secret_key_version,
          },
          `notification-channel:${claim.channel_id}:${claim.project_id}:${claim.environment}:${claim.channel_revision}`,
        );
        const secret = parseStoredNotificationChannelSecret(claim.channel_type, plaintext);
        // oxlint-disable-next-line no-await-in-loop -- external delivery occurs only after the durable claim commits.
        await this.#gateway.deliver(secret, claim.payload_json);
        // oxlint-disable-next-line no-await-in-loop -- completion is persisted before the next external side effect.
        if (await this.#finish(claim.id, 'delivered', null, null)) delivered += 1;
      } catch (error) {
        const retry = isRetryableDeliveryError(error) && claim.attempt_count < 5;
        const code = deliveryErrorCode(error);
        if (retry) {
          const base = Math.min(60_000, 1_000 * 2 ** Math.max(0, claim.attempt_count - 1));
          const next = new Date(this.#clock() + base + randomInt(0, 501));
          // oxlint-disable-next-line no-await-in-loop -- retry state is durable before the next claim is attempted.
          if (await this.#finish(claim.id, 'retrying', code, next)) retrying += 1;
        } else {
          // oxlint-disable-next-line no-await-in-loop -- terminal state is durable before the next claim is attempted.
          if (await this.#finish(claim.id, 'failed', code, null)) failed += 1;
        }
      }
    }
    return { claimed, delivered, retrying, failed };
  }

  async #claimNext(): Promise<DeliveryClaimRow | undefined> {
    return this.#sql.begin(async (sql) => {
      const [row] = await sql<DeliveryClaimRow[]>`
        SELECT delivery.id, delivery.channel_id, delivery.project_id, delivery.environment,
          channel.revision AS channel_revision, channel.type AS channel_type,
          channel.encrypted_secret, channel.secret_nonce, channel.secret_authentication_tag,
          channel.secret_key_version, delivery.payload_json, delivery.attempt_count
        FROM alert_deliveries AS delivery
        JOIN alert_rules AS rule ON rule.id = delivery.rule_id
        JOIN notification_channels AS channel ON channel.id = delivery.channel_id
        WHERE (
          (delivery.state IN ('queued', 'retrying') AND delivery.next_attempt_at <= now())
          OR (delivery.state = 'sending' AND delivery.lease_expires_at <= now())
        ) AND delivery.attempt_count < 5
          AND rule.enabled AND rule.deleted_at IS NULL
          AND channel.enabled AND channel.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM alert_rule_channels AS attached
            WHERE attached.rule_id = delivery.rule_id AND attached.channel_id = delivery.channel_id
              AND attached.project_id = delivery.project_id AND attached.environment = delivery.environment
          )
        ORDER BY delivery.delivery_sequence
        FOR UPDATE OF delivery SKIP LOCKED
        LIMIT 1
      `;
      if (row === undefined) return undefined;
      const [updated] = await sql<{ readonly id: string }[]>`
        UPDATE alert_deliveries SET state = 'sending', attempt_count = attempt_count + 1,
          lease_owner = ${this.#owner},
          lease_expires_at = now() + (${this.#leaseMs} * interval '1 millisecond'),
          updated_at = now(), last_error_code = NULL
        WHERE id = ${row.id} AND attempt_count < 5
        RETURNING id
      `;
      return updated === undefined ? undefined : { ...row, attempt_count: row.attempt_count + 1 };
    });
  }

  async #authorizeClaim(id: string): Promise<boolean> {
    return this.#sql.begin(async (sql) => {
      const [claim] = await sql<{ readonly enabled: boolean }[]>`
        SELECT (rule.enabled AND rule.deleted_at IS NULL
          AND channel.enabled AND channel.deleted_at IS NULL
          AND EXISTS (
            SELECT 1 FROM alert_rule_channels AS attached
            WHERE attached.rule_id = delivery.rule_id AND attached.channel_id = delivery.channel_id
              AND attached.project_id = delivery.project_id AND attached.environment = delivery.environment
          )) AS enabled
        FROM alert_deliveries AS delivery
        JOIN alert_rules AS rule ON rule.id = delivery.rule_id
        JOIN notification_channels AS channel ON channel.id = delivery.channel_id
        WHERE delivery.id = ${id} AND delivery.lease_owner = ${this.#owner}
          AND delivery.state = 'sending' AND delivery.lease_expires_at > now()
        FOR UPDATE OF delivery
      `;
      if (claim === undefined) return false;
      if (claim.enabled) return true;
      await sql`
        UPDATE alert_deliveries SET state = 'suppressed', last_error_code = 'destination_disabled',
          lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = ${id} AND lease_owner = ${this.#owner} AND state = 'sending'
      `;
      return false;
    });
  }

  async #finish(
    id: string,
    state: 'delivered' | 'retrying' | 'failed',
    errorCode: string | null,
    nextAttempt: Date | null,
  ): Promise<boolean> {
    const [finished] = await this.#sql<{ readonly id: string }[]>`
      UPDATE alert_deliveries SET state = ${state}, last_error_code = ${errorCode},
        next_attempt_at = coalesce(${nextAttempt}, next_attempt_at),
        delivered_at = CASE WHEN ${state === 'delivered'} THEN now() ELSE NULL END,
        lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE id = ${id} AND lease_owner = ${this.#owner} AND state = 'sending'
      RETURNING id
    `;
    return finished !== undefined;
  }

  async evaluateThresholds(): Promise<
    Pick<AlertWorkerRunResult, 'evaluated' | 'evaluationErrors'>
  > {
    const evaluationTime = new Date(this.#clock());
    const rules = await this.#sql<ThresholdRuleRow[]>`
      SELECT rule.id, rule.organization_id, rule.project_id, rule.environment,
        rule.revision, rule.config_json, rule.cooldown_last_triggered_at,
        rule.last_evaluated_window_end
      FROM alert_rules AS rule
      CROSS JOIN LATERAL (
        SELECT (rule.config_json->>'cadenceSeconds')::integer AS cadence_seconds
      ) AS config
      WHERE rule.type = 'threshold' AND rule.enabled AND rule.deleted_at IS NULL
        AND (
          rule.last_evaluated_window_end IS NULL
          OR rule.last_evaluated_window_end < to_timestamp(
            floor(extract(epoch from ${evaluationTime}::timestamptz) / config.cadence_seconds)
              * config.cadence_seconds
          )
        )
      ORDER BY rule.updated_at ASC, rule.id
      LIMIT ${this.#maxRules}
    `;
    let evaluated = 0;
    let evaluationErrors = 0;
    for (const rule of rules) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- each rule has independent bounded query and transaction guards.
        if (await this.#evaluateRule(rule)) evaluated += 1;
      } catch {
        evaluationErrors += 1;
        try {
          // oxlint-disable-next-line no-await-in-loop -- failed rules rotate behind other due work instead of starving it.
          await this.#sql`UPDATE alert_rules SET updated_at = now() WHERE id = ${rule.id}`;
        } catch {
          // The next worker iteration retries both scheduling and evaluation.
        }
      }
    }
    return { evaluated, evaluationErrors };
  }

  async #evaluateRule(rule: ThresholdRuleRow): Promise<boolean> {
    const config = thresholdAlertRuleConfigSchema.parse(rule.config_json);
    const expiryClause = await this.#verifyRetentionGate();
    const now = this.#clock();
    const windowEndMs =
      Math.floor(now / (config.cadenceSeconds * 1_000)) * config.cadenceSeconds * 1_000;
    const windowStartMs = windowEndMs - config.windowSeconds * 1_000;
    if (
      windowEndMs <= 0 ||
      (rule.last_evaluated_window_end !== null &&
        rule.last_evaluated_window_end.getTime() >= windowEndMs)
    ) {
      return false;
    }
    const parameters: Record<string, string | number> = {
      projectId: rule.project_id,
      environment: rule.environment,
      startMs: String(windowStartMs),
      endMs: String(windowEndMs),
      ...(expiryClause === undefined ? {} : expiryClause.parameters),
    };
    if (config.metric === 'web_vital_poor_ratio') {
      parameters.eventName = `web_vital_${config.webVital ?? ''}`;
    }
    const result = await this.#clickhouse.query({
      query: metricQuery(config, expiryClause?.sql),
      query_params: parameters,
      format: 'JSONEachRow',
    });
    const rows = await result.json<{
      readonly samples: number | string;
      readonly value: number | string;
    }>();
    const metrics = rows[0];
    if (metrics === undefined) throw new Error('Threshold query returned no aggregate.');
    const samples = Number(metrics.samples);
    const value = Number(metrics.value);
    if (!Number.isFinite(samples) || !Number.isFinite(value)) {
      throw new Error('Threshold query returned invalid aggregate values.');
    }
    const breached = samples >= config.minimumSamples && compare(value, config);
    await this.#sql.begin(async (sql) => {
      const [current] = await sql<ThresholdRuleRow[]>`
        SELECT id, organization_id, project_id, environment, revision, config_json,
          cooldown_last_triggered_at, last_evaluated_window_end
        FROM alert_rules WHERE id = ${rule.id} AND enabled AND deleted_at IS NULL
        FOR UPDATE
      `;
      if (
        current === undefined ||
        current.revision !== rule.revision ||
        (current.last_evaluated_window_end !== null &&
          current.last_evaluated_window_end.getTime() >= windowEndMs)
      ) {
        return;
      }
      await this.#recordThresholdEvaluation(sql, current, config, {
        breached,
        samples,
        value,
        windowStartMs,
        windowEndMs,
      });
    });
    return true;
  }

  async #recordThresholdEvaluation(
    sql: TransactionSql,
    rule: ThresholdRuleRow,
    config: ThresholdAlertRuleConfig,
    evaluation: {
      readonly breached: boolean;
      readonly samples: number;
      readonly value: number;
      readonly windowStartMs: number;
      readonly windowEndMs: number;
    },
  ): Promise<void> {
    const windowStart = new Date(evaluation.windowStartMs);
    const windowEnd = new Date(evaluation.windowEndMs);
    await sql`
      UPDATE alert_rules SET last_evaluated_window_end = ${windowEnd}, updated_at = now()
      WHERE id = ${rule.id}
    `;
    if (!evaluation.breached) return;
    const channels = await sql<{ readonly id: string; readonly enabled: boolean }[]>`
      SELECT channel.id, (channel.enabled AND channel.deleted_at IS NULL) AS enabled
      FROM alert_rule_channels AS attached
      JOIN notification_channels AS channel ON channel.id = attached.channel_id
      WHERE attached.rule_id = ${rule.id} ORDER BY channel.id
    `;
    const cooldownActive =
      rule.cooldown_last_triggered_at !== null &&
      evaluation.windowEndMs - rule.cooldown_last_triggered_at.getTime() <
        config.cooldownSeconds * 1_000;
    let queued = false;
    for (const channel of channels) {
      const deliveryId = `dlv_${randomBytes(16).toString('base64url')}`;
      const payload: AlertNotification = alertNotificationSchema.parse({
        deliveryId,
        ruleId: rule.id,
        ruleRevision: rule.revision,
        ruleType: 'threshold',
        projectId: rule.project_id,
        environment: rule.environment,
        windowStart: windowStart.toISOString(),
        windowEnd: windowEnd.toISOString(),
        metric: config.metric,
        value: evaluation.value,
        sampleCount: evaluation.samples,
        evidencePath: thresholdEvidencePath(rule),
      });
      const state = cooldownActive || !channel.enabled ? 'suppressed' : 'queued';
      // oxlint-disable-next-line no-await-in-loop -- deterministic idempotency records share the evaluation transaction.
      await sql`
        INSERT INTO alert_deliveries (
          id, organization_id, project_id, environment, rule_id, rule_revision, channel_id,
          idempotency_key, rule_type, window_start, window_end, payload_json, state, next_attempt_at
        ) VALUES (
          ${deliveryId}, ${rule.organization_id}, ${rule.project_id}, ${rule.environment},
          ${rule.id}, ${rule.revision}, ${channel.id},
          ${alertIdempotencyKey({
            ruleId: rule.id,
            ruleRevision: rule.revision,
            channelId: channel.id,
            source: `threshold:${windowEnd.toISOString()}`,
          })},
          'threshold', ${windowStart}, ${windowEnd}, ${sql.json(payload)}, ${state}, ${windowEnd}
        )
        ON CONFLICT (idempotency_key) DO NOTHING
      `;
      if (state === 'queued') queued = true;
    }
    if (queued) {
      await sql`
        UPDATE alert_rules SET cooldown_last_triggered_at = ${windowEnd} WHERE id = ${rule.id}
      `;
    }
  }
}
