import { createHash, randomUUID } from 'node:crypto';

import { createClient } from '@clickhouse/client';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import { PostgresAlertingStore, PostgresIssueLifecycleStore } from '@spectro/api';
import {
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  alertNotificationSchema,
  ensureJetStreamPipeline,
  type EmailDeliveryPort,
} from '@spectro/pipeline';
import {
  AlertDeliveryWorker,
  ClickHouseProcessedEventWriter,
  EventProcessor,
  createErrorFingerprint,
  PostgresIssueOccurrenceObserver,
  PROCESSING_VERSION,
  type ProcessedEvent,
} from '@spectro/processor';
import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  validateEnvelope,
  type Envelope,
  type SpectroEvent,
} from '@spectro/protocol';
import postgres from 'postgres';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const describeIntegration = process.env.SPECTRO_INTEGRATION === '1' ? describe : describe.skip;
const suffix = randomUUID().replaceAll('-', '');
const organizationId = `org_reg_${suffix}`;
const projectId = `prj_reg_${suffix}`;
const ownerId = `usr_reg_${suffix}`;
const environment = 'production';
const secretBox = new NotificationSecretBox('c'.repeat(64));
const sql = postgres(
  process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
  { max: 10 },
);
const clickhouse = createClient({
  url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
  password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
  database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
});
const lifecycle = new PostgresIssueLifecycleStore(sql);
const alerting = new PostgresAlertingStore(sql, secretBox);
const observer = new PostgresIssueOccurrenceObserver(sql, 300_000);
const writer = new ClickHouseProcessedEventWriter(clickhouse);
let connection: NatsConnection;
let channelId = '';
let regressionRuleId = '';
const thresholdRuleIds: string[] = [];
const fingerprint = (name: string): string =>
  createHash('sha256').update(`${suffix}:${name}`).digest('hex').slice(0, 32);

function errorEvent(input: {
  readonly id?: string;
  readonly fingerprint: string;
  readonly admittedAt?: number;
  readonly processedAt?: number;
  readonly timestamp?: number;
  readonly releaseVersion?: string;
}): ProcessedEvent {
  const timestamp = input.timestamp ?? input.admittedAt ?? Date.now();
  const event: SpectroEvent = {
    id: input.id ?? uuidv7(),
    type: 'error',
    name: 'runtime_error',
    version: EVENT_VERSION,
    timestamp,
    context: {
      sdk: { name: '@spectro/integration-test', version: '1.0.0' },
      project: { id: projectId },
      environment,
      ...(input.releaseVersion === undefined ? {} : { release: { version: input.releaseVersion } }),
    },
    payload: {
      mechanism: 'runtime',
      name: 'RegressionError',
      message: 'Bounded synthetic error',
      handled: false,
      stack: [],
    },
  };
  return {
    event,
    processing: {
      version: PROCESSING_VERSION,
      envelopeSentAt: timestamp,
      ...(input.admittedAt === undefined ? {} : { admittedAt: input.admittedAt }),
      processedAt: input.processedAt ?? timestamp,
      errorFingerprint: input.fingerprint,
      fingerprintVersion: 1,
      symbolication: { status: 'not_applicable' },
    },
  };
}

function envelope(event: ProcessedEvent): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt: event.event.timestamp,
    items: [{ type: 'event', payload: event.event }],
  };
}

async function status(fp: string): Promise<string> {
  const [row] = await sql<{ status: string }[]>`
    SELECT status FROM issue_lifecycle WHERE project_id = ${projectId}
      AND environment = ${environment} AND fingerprint = ${fp}
  `;
  return row?.status ?? 'missing';
}

async function regressionEvidence(fp: string): Promise<{ history: number; deliveries: number }> {
  const [row] = await sql<{ history: number; deliveries: number }[]>`
    SELECT
      (SELECT count(*)::int FROM issue_lifecycle_history WHERE project_id = ${projectId}
        AND environment = ${environment} AND fingerprint = ${fp} AND action = 'regression') AS history,
      (SELECT count(*)::int FROM alert_deliveries WHERE project_id = ${projectId}
        AND environment = ${environment} AND fingerprint = ${fp} AND rule_type = 'issue_regression') AS deliveries
  `;
  return { history: row?.history ?? 0, deliveries: row?.deliveries ?? 0 };
}

async function seedResolved(fp: string, releaseVersion?: string): Promise<number> {
  const admittedAt = Date.now() - 1_000;
  const initial = errorEvent({
    fingerprint: fp,
    admittedAt,
    ...(releaseVersion === undefined ? {} : { releaseVersion }),
  });
  await writer.append([initial]);
  await observer.observe(initial);
  await lifecycle.set({
    projectId,
    environment,
    fingerprint: fp,
    status: 'resolved',
    ...(releaseVersion === undefined ? {} : { resolvedReleaseVersion: releaseVersion }),
    actorId: ownerId,
  });
  return admittedAt;
}

async function registerRelease(version: string, createdAt?: Date): Promise<void> {
  await sql`
    INSERT INTO releases (project_id, organization_id, release_version, environment, created_at)
    VALUES (${projectId}, ${organizationId}, ${version}, ${environment}, ${createdAt ?? new Date()})
  `;
}

function metricEvent(input: {
  readonly type: 'error' | 'network' | 'performance';
  readonly timestamp: number;
  readonly rating?: 'good' | 'needs_improvement' | 'poor';
  readonly status?: number;
}): ProcessedEvent {
  const id = uuidv7();
  const base = {
    id,
    version: EVENT_VERSION,
    timestamp: input.timestamp,
    context: {
      sdk: { name: '@spectro/integration-test', version: '1.0.0' },
      project: { id: projectId },
      environment,
    },
  } as const;
  const event: SpectroEvent =
    input.type === 'error'
      ? {
          ...base,
          type: 'error',
          name: 'runtime_error',
          payload: { mechanism: 'runtime', message: 'Threshold', handled: false, stack: [] },
        }
      : input.type === 'network'
        ? {
            ...base,
            type: 'network',
            name: 'fetch_request',
            payload: {
              request: { method: 'GET', url: 'https://api.example/health' },
              response: { status: input.status ?? 200 },
              timing: { start: 0, duration: 10 },
              initiator: 'fetch',
              success: (input.status ?? 200) < 500,
            },
          }
        : {
            ...base,
            type: 'performance',
            name: 'web_vital_lcp',
            payload: {
              metric: 'lcp',
              value: input.rating === 'poor' ? 5_000 : 1_000,
              unit: 'ms',
              rating: input.rating ?? 'good',
              navigationType: 'navigate',
            },
          };
  return {
    event,
    processing: {
      version: PROCESSING_VERSION,
      envelopeSentAt: input.timestamp,
      admittedAt: input.timestamp,
      processedAt: input.timestamp,
      ...(input.type === 'error'
        ? { errorFingerprint: fingerprint('threshold-errors'), fingerprintVersion: 1 }
        : {}),
    },
  };
}

describeIntegration('ADR-062 real regression and alert delivery boundaries', () => {
  beforeAll(async () => {
    await sql`INSERT INTO console_users (id, email) VALUES (${ownerId}, ${`${ownerId}@example.test`})`;
    await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, 'Regression integration')`;
    await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${organizationId}, ${ownerId}, 'owner')`;
    await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${organizationId}, 'Regression project')`;
    await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${environment})`;
    const scope = { userId: ownerId, projectId, environment };
    const channel = await alerting.createChannel({
      ...scope,
      type: 'email',
      label: 'Local test email',
      secret: { type: 'email', to: 'alerts@example.test' },
    });
    channelId = channel.id;
    const regression = await alerting.createRule({
      ...scope,
      type: 'issue_regression',
      label: 'Regression',
      channelIds: [channelId],
      config: { cooldownSeconds: 300 },
    });
    regressionRuleId = regression.id;
    connection = await connect({
      servers: process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222',
      name: 'spectro-alerting-integration-test',
    });
    await ensureJetStreamPipeline(connection);
  });

  afterAll(async () => {
    await clickhouse.command({
      query: `ALTER TABLE spectro.events_v1 DELETE WHERE project_id = '${projectId}'`,
    });
    await sql`DELETE FROM alert_deliveries WHERE project_id = ${projectId}`;
    await sql`DELETE FROM alert_rule_channels WHERE project_id = ${projectId}`;
    await sql`DELETE FROM alert_rules WHERE project_id = ${projectId}`;
    await sql`DELETE FROM notification_channels WHERE project_id = ${projectId}`;
    await sql`DELETE FROM issue_occurrence_observations WHERE project_id = ${projectId}`;
    await sql`DELETE FROM issue_lifecycle_history WHERE project_id = ${projectId}`;
    await sql`DELETE FROM issue_lifecycle WHERE project_id = ${projectId}`;
    await sql`DELETE FROM releases WHERE project_id = ${projectId}`;
    await sql`DELETE FROM workspace_audit_log WHERE organization_id = ${organizationId}`;
    await sql`DELETE FROM project_environments WHERE project_id = ${projectId}`;
    await sql`DELETE FROM projects WHERE id = ${projectId}`;
    await sql`DELETE FROM organization_memberships WHERE organization_id = ${organizationId}`;
    await sql`DELETE FROM organizations WHERE id = ${organizationId}`;
    await sql`DELETE FROM console_users WHERE id = ${ownerId}`;
    await connection?.drain();
    await sql.end();
    await clickhouse.close();
  });

  it('keeps a pre-resolution persisted event historical when first projected late', async () => {
    const fp = fingerprint('late-projection');
    const admittedAt = Date.now() - 2_000;
    const late = errorEvent({ fingerprint: fp, admittedAt });
    await writer.append([late]);
    await lifecycle.set({
      projectId,
      environment,
      fingerprint: fp,
      status: 'resolved',
      actorId: ownerId,
    });
    expect(await observer.observe(late)).toBe('historical_only');
    expect(await status(fp)).toBe('resolved');
    expect(await regressionEvidence(fp)).toEqual({ history: 0, deliveries: 0 });
    const withoutAdmission = errorEvent({ fingerprint: fp });
    expect(await observer.observe(withoutAdmission)).toBe('historical_only');
  });

  it('deduplicates a real JetStream redelivery after acknowledgement loss with newer processing time', async () => {
    const fp = createErrorFingerprint({
      mechanism: 'runtime',
      name: 'RegressionError',
      message: 'Bounded synthetic error',
      handled: false,
      stack: [],
    });
    const admittedAt = Date.now();
    const processed = errorEvent({ fingerprint: fp, admittedAt });
    const source = await JetStreamAdmissionSource.create(connection);
    const sink = new JetStreamAdmissionSink(connection, () => admittedAt);
    const outbound = envelope(processed);
    const validation = validateEnvelope(outbound);
    if (!validation.success) throw new Error(JSON.stringify(validation.issues));
    await sink.append(outbound);
    const first = await source.next(2_000);
    expect(first?.admitted.envelope.items[0]?.payload.id).toBe(processed.event.id);
    if (first === undefined) throw new Error('Missing first JetStream delivery');
    await new EventProcessor(writer, () => admittedAt + 1_000, undefined, observer).process(
      first.admitted.envelope,
      { admittedAt: first.admitted.admittedAt },
    );
    first.retry(0);
    await lifecycle.set({
      projectId,
      environment,
      fingerprint: fp,
      status: 'resolved',
      actorId: ownerId,
    });
    const replayed = await source.next(2_000);
    expect(replayed?.admitted.envelope.items[0]?.payload.id).toBe(processed.event.id);
    if (replayed === undefined) throw new Error('Missing replayed JetStream delivery');
    expect(replayed.admitted.admittedAt).toBe(admittedAt);
    await new EventProcessor(writer, () => admittedAt + 10_000, undefined, observer).process(
      replayed.admitted.envelope,
      { admittedAt: replayed.admitted.admittedAt },
    );
    replayed.acknowledge();
    expect(await status(fp)).toBe('resolved');
    expect(await regressionEvidence(fp)).toEqual({ history: 0, deliveries: 0 });
    const [observation] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM issue_occurrence_observations
      WHERE project_id = ${projectId} AND environment = ${environment} AND fingerprint = ${fp}
    `;
    expect(observation?.count).toBe(1);
    const result = await clickhouse.query({
      query: `SELECT toUInt32(count()) AS count, toString(max(processed_at_ms)) AS processed
        FROM spectro.events_v1 FINAL WHERE event_id = {eventId:UUID}`,
      query_params: { eventId: processed.event.id },
      format: 'JSONEachRow',
    });
    expect(await result.json<{ count: number; processed: string }>()).toEqual([
      { count: 1, processed: String(admittedAt + 10_000) },
    ]);
  });

  it('suppresses a 24-hour old-release outbox event and an old client timestamp without new-release evidence', async () => {
    const oldRelease = `1.0.0-${suffix}`;
    await registerRelease(oldRelease, new Date(Date.now() - 60_000));
    const fp = fingerprint('old-release-outbox');
    await seedResolved(fp, oldRelease);
    const offline = errorEvent({
      fingerprint: fp,
      admittedAt: Date.now() + 1_000,
      timestamp: Date.now() - 23 * 60 * 60 * 1_000,
      releaseVersion: oldRelease,
      processedAt: Date.now() + 2_000,
    });
    await writer.append([offline]);
    expect(await observer.observe(offline)).toBe('historical_only');
    expect(await status(fp)).toBe('resolved');
    expect(await regressionEvidence(fp)).toEqual({ history: 0, deliveries: 0 });

    const oldTimestampFp = fingerprint('old-client-time');
    await seedResolved(oldTimestampFp);
    const oldTimestamp = errorEvent({
      fingerprint: oldTimestampFp,
      admittedAt: Date.now() + 1_000,
      timestamp: Date.now() - 24 * 60 * 60 * 1_000,
    });
    expect(await observer.observe(oldTimestamp)).toBe('historical_only');
    expect(await status(oldTimestampFp)).toBe('resolved');
    expect(await regressionEvidence(oldTimestampFp)).toEqual({ history: 0, deliveries: 0 });
  });

  it('reopens exactly once with post-resolution new-release evidence and idempotent history/delivery', async () => {
    const fp = fingerprint('true-regression');
    await seedResolved(fp);
    const releaseVersion = `2.0.0-${suffix}`;
    await registerRelease(releaseVersion);
    const recurrence = errorEvent({
      fingerprint: fp,
      admittedAt: Date.now() + 2_000,
      timestamp: Date.now() - 23 * 60 * 60 * 1_000,
      releaseVersion,
      processedAt: Date.now() + 3_000,
    });
    await writer.append([recurrence]);
    expect(await observer.observe(recurrence)).toBe('regressed');
    expect(await status(fp)).toBe('open');
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => observer.observe(recurrence)),
    );
    expect(outcomes.every((outcome) => outcome === 'observed')).toBe(true);
    expect(await regressionEvidence(fp)).toEqual({ history: 1, deliveries: 1 });
    const [history] = await sql<
      { actor_id: string; action: string; source_release_version: string }[]
    >`
      SELECT actor_id, action, source_release_version FROM issue_lifecycle_history
      WHERE project_id = ${projectId} AND environment = ${environment}
        AND fingerprint = ${fp} AND action = 'regression'
    `;
    expect(history).toMatchObject({
      actor_id: 'system',
      action: 'regression',
      source_release_version: releaseVersion,
    });
    const [delivery] = await sql<
      { state: string; rule_id: string; channel_id: string; payload_json: unknown }[]
    >`
      SELECT state, rule_id, channel_id, payload_json FROM alert_deliveries
      WHERE project_id = ${projectId} AND fingerprint = ${fp}
    `;
    expect(delivery).toMatchObject({
      state: 'queued',
      rule_id: regressionRuleId,
      channel_id: channelId,
    });
    expect(JSON.stringify(delivery?.payload_json)).not.toContain('Bounded synthetic error');
  });

  it('keeps ignored issues silent and serializes concurrent resolve/observe decisions', async () => {
    const ignoredFp = fingerprint('ignored');
    const initial = errorEvent({ fingerprint: ignoredFp, admittedAt: Date.now() });
    await writer.append([initial]);
    await observer.observe(initial);
    await lifecycle.set({
      projectId,
      environment,
      fingerprint: ignoredFp,
      status: 'ignored',
      actorId: ownerId,
    });
    const recurrence = errorEvent({ fingerprint: ignoredFp, admittedAt: Date.now() + 2_000 });
    expect(await observer.observe(recurrence)).toBe('ignored');
    expect(await status(ignoredFp)).toBe('ignored');
    expect(await regressionEvidence(ignoredFp)).toEqual({ history: 0, deliveries: 0 });

    const raceFp = fingerprint('resolve-race');
    const seed = errorEvent({ fingerprint: raceFp, admittedAt: Date.now() });
    await writer.append([seed]);
    await observer.observe(seed);
    const racing = errorEvent({ fingerprint: raceFp, admittedAt: Date.now() + 5_000 });
    await Promise.all([
      lifecycle.set({
        projectId,
        environment,
        fingerprint: raceFp,
        status: 'resolved',
        actorId: ownerId,
      }),
      observer.observe(racing),
    ]);
    const finalStatus = await status(raceFp);
    const evidence = await regressionEvidence(raceFp);
    expect(evidence.history).toBeLessThanOrEqual(1);
    expect(evidence.deliveries).toBe(evidence.history);
    expect(finalStatus).toBe(evidence.history === 1 ? 'open' : 'resolved');
  });

  it('queues new_issue once and evaluates all three bounded threshold metrics with cooldown audit', async () => {
    const scope = { userId: ownerId, projectId, environment };
    await alerting.createRule({
      ...scope,
      type: 'new_issue',
      label: 'New issue',
      channelIds: [channelId],
      config: { cooldownSeconds: 300 },
    });
    const fp = fingerprint('new-issue');
    const event = errorEvent({ fingerprint: fp, admittedAt: Date.now() });
    expect(await observer.observe(event)).toBe('new_issue');
    expect(await observer.observe(event)).toBe('observed');
    const [newIssue] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM alert_deliveries
      WHERE project_id = ${projectId} AND fingerprint = ${fp} AND rule_type = 'new_issue'
    `;
    expect(newIssue?.count).toBe(1);

    const configs = [
      { metric: 'error_count', threshold: 0, minimumSamples: 1 },
      { metric: 'http_5xx_failure_rate', threshold: 0.4, minimumSamples: 2 },
      { metric: 'web_vital_poor_ratio', threshold: 0.4, minimumSamples: 2, webVital: 'lcp' },
    ] as const;
    for (const config of configs) {
      // oxlint-disable-next-line no-await-in-loop -- rules are created sequentially in a bounded fixture.
      const rule = await alerting.createRule({
        ...scope,
        type: 'threshold',
        label: config.metric,
        channelIds: [channelId],
        config: {
          ...config,
          comparison: 'gt',
          windowSeconds: 60,
          cadenceSeconds: 60,
          cooldownSeconds: 300,
        },
      });
      thresholdRuleIds.push(rule.id);
    }
    let now = Math.floor(Date.now() / 60_000) * 60_000;
    const appendMetrics = async (timestamp: number): Promise<void> => {
      await writer.append([
        metricEvent({ type: 'error', timestamp }),
        metricEvent({ type: 'network', timestamp, status: 503 }),
        metricEvent({ type: 'network', timestamp, status: 200 }),
        metricEvent({ type: 'performance', timestamp, rating: 'poor' }),
        metricEvent({ type: 'performance', timestamp, rating: 'good' }),
      ]);
    };
    await appendMetrics(now - 30_000);
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: { send: async () => {} },
      }),
      secrets: secretBox,
      clock: () => now,
    });
    expect(await worker.evaluateThresholds()).toEqual({ evaluated: 3, evaluationErrors: 0 });
    expect(await worker.evaluateThresholds()).toEqual({ evaluated: 0, evaluationErrors: 0 });
    const [queued] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM alert_deliveries
      WHERE rule_id IN ${sql(thresholdRuleIds)} AND state = 'queued'
    `;
    expect(queued?.count).toBe(3);

    now += 60_000;
    await appendMetrics(now - 30_000);
    expect(await worker.evaluateThresholds()).toEqual({ evaluated: 3, evaluationErrors: 0 });
    const [suppressed] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM alert_deliveries
      WHERE rule_id IN ${sql(thresholdRuleIds)} AND state = 'suppressed'
    `;
    expect(suppressed?.count).toBe(3);
    const sampleCounts = await sql<{ metric: string; minimum: number; maximum: number }[]>`
      SELECT payload_json->>'metric' AS metric,
        min((payload_json->>'sampleCount')::int)::int AS minimum,
        max((payload_json->>'sampleCount')::int)::int AS maximum
      FROM alert_deliveries WHERE rule_id IN ${sql(thresholdRuleIds)}
      GROUP BY payload_json->>'metric'
    `;
    expect(sampleCounts).toEqual(
      expect.arrayContaining([
        { metric: 'http_5xx_failure_rate', minimum: 2, maximum: 2 },
        { metric: 'web_vital_poor_ratio', minimum: 2, maximum: 2 },
      ]),
    );
    expect(
      sampleCounts.find((row) => row.metric === 'error_count')?.minimum,
    ).toBeGreaterThanOrEqual(1);
  });

  it('retries durably with one logical delivery and recovers an expired sending lease', async () => {
    const [selected] = await sql<{ id: string; payload_json: unknown }[]>`
      SELECT id, payload_json FROM alert_deliveries WHERE rule_id IN ${sql(thresholdRuleIds)} AND state = 'queued'
      ORDER BY delivery_sequence LIMIT 1
    `;
    if (selected === undefined) throw new Error('Missing threshold delivery for retry test');
    const payloadValidation = alertNotificationSchema.safeParse(selected.payload_json);
    if (!payloadValidation.success) throw new Error(JSON.stringify(payloadValidation.error.issues));
    const [channelSecret] = await sql<
      {
        channel_id: string;
        revision: number;
        encrypted_secret: Buffer;
        secret_nonce: Buffer;
        secret_authentication_tag: Buffer;
        secret_key_version: number;
      }[]
    >`
      SELECT channel.id AS channel_id, channel.revision, channel.encrypted_secret,
        channel.secret_nonce, channel.secret_authentication_tag, channel.secret_key_version
      FROM alert_deliveries AS delivery
      JOIN notification_channels AS channel ON channel.id = delivery.channel_id
      WHERE delivery.id = ${selected.id}
    `;
    if (channelSecret === undefined) throw new Error('Missing encrypted channel for retry test');
    const plaintext = secretBox.decrypt(
      {
        ciphertext: channelSecret.encrypted_secret,
        nonce: channelSecret.secret_nonce,
        authenticationTag: channelSecret.secret_authentication_tag,
        keyVersion: channelSecret.secret_key_version,
      },
      `notification-channel:${channelSecret.channel_id}:${projectId}:${environment}:${channelSecret.revision}`,
    );
    expect(JSON.parse(plaintext)).toMatchObject({ type: 'email', to: 'alerts@example.test' });
    await sql`
      UPDATE alert_deliveries SET state = 'suppressed', lease_owner = NULL, lease_expires_at = NULL
      WHERE state IN ('queued', 'retrying') AND id <> ${selected.id}
    `;
    let clock = Date.now();
    let attempts = 0;
    const email: EmailDeliveryPort = {
      send: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error('Synthetic provider outage');
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({ publicOrigin: 'https://console.example', email }),
      secrets: secretBox,
      clock: () => clock,
    });
    const firstRetry = await worker.deliverPending();
    const [retryRow] = await sql<{ state: string; last_error_code: string | null }[]>`
      SELECT state, last_error_code FROM alert_deliveries WHERE id = ${selected.id}
    `;
    expect(retryRow).toEqual({ state: 'retrying', last_error_code: 'provider_unavailable' });
    expect(firstRetry).toMatchObject({ claimed: 1, retrying: 1 });
    expect(attempts).toBe(1);
    await sql`UPDATE alert_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = ${selected.id}`;
    expect((await worker.deliverPending()).retrying).toBe(1);
    await sql`UPDATE alert_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = ${selected.id}`;
    clock += 10_000;
    expect((await worker.deliverPending()).delivered).toBe(1);
    const [delivered] = await sql<{ attempt_count: number; state: string }[]>`
      SELECT attempt_count, state FROM alert_deliveries WHERE id = ${selected.id}
    `;
    expect(delivered).toEqual({ attempt_count: 3, state: 'delivered' });
    const [logical] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM alert_deliveries WHERE id = ${selected.id}
    `;
    expect(logical?.count).toBe(1);

    const [leaseDelivery] = await sql<{ id: string }[]>`
      SELECT id FROM alert_deliveries WHERE rule_id IN ${sql(thresholdRuleIds)} AND state = 'suppressed'
      ORDER BY delivery_sequence LIMIT 1
    `;
    if (leaseDelivery === undefined) throw new Error('Missing delivery for lease test');
    await sql`
      UPDATE alert_deliveries SET state = 'queued', attempt_count = 0, next_attempt_at = now() - interval '1 second'
      WHERE id = ${leaseDelivery.id}
    `;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      let notified = false;
      const firstEmail: EmailDeliveryPort = {
        send: async () => {
          if (!notified) {
            notified = true;
            resolve();
          }
          await new Promise<void>((resume) => {
            releaseFirst = resume;
          });
        },
      };
      const firstWorker = new AlertDeliveryWorker({
        sql,
        clickhouse,
        gateway: new NotificationDeliveryGateway({
          publicOrigin: 'https://console.example',
          email: firstEmail,
        }),
        secrets: secretBox,
      });
      void firstWorker.deliverPending().then(() => undefined);
    });
    await firstStarted;
    await sql`UPDATE alert_deliveries SET lease_expires_at = now() - interval '1 second' WHERE id = ${leaseDelivery.id}`;
    const recoveredWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: { send: async () => {} },
      }),
      secrets: secretBox,
    });
    expect((await recoveredWorker.deliverPending()).delivered).toBe(1);
    releaseFirst();
    const [recovered] = await sql<{ attempt_count: number; state: string; count: number }[]>`
      SELECT attempt_count, state, count(*) OVER()::int AS count FROM alert_deliveries WHERE id = ${leaseDelivery.id}
    `;
    expect(recovered).toMatchObject({ attempt_count: 2, state: 'delivered', count: 1 });
  });
});
