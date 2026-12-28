import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';

import { createClient } from '@clickhouse/client';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import { PostgresAlertingStore, PostgresIssueLifecycleStore } from '@spectro/api';
import {
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  SmtpEmailDeliveryPort,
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
  type AlertMetricsClient,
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
const thresholdEnvironment = 'threshold';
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
const processorClickhouse = createClient({
  url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: 'spectro_processor',
  password: 'spectro_processor_test_only',
  database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
});
const lifecycle = new PostgresIssueLifecycleStore(sql);
const alerting = new PostgresAlertingStore(sql, secretBox);
const observer = new PostgresIssueOccurrenceObserver(sql, 300_000);
const writer = new ClickHouseProcessedEventWriter(clickhouse);
let connection: NatsConnection;
let channelId = '';
let regressionRuleId = '';
let thresholdChannelId = '';
const thresholdRuleIds: string[] = [];
const fingerprint = (name: string): string =>
  createHash('sha256').update(`${suffix}:${name}`).digest('hex').slice(0, 32);

function deliveryIdFromText(text: string): string {
  const id = /Delivery: (dlv_[A-Za-z0-9_-]+)/.exec(text)?.[1];
  if (id === undefined) throw new Error('Missing delivery ID in test message');
  return id;
}

interface LocalSmtpTrickleServer {
  readonly port: number;
  readonly commands: string[];
  readonly messages: string[];
  readonly connections: () => number;
  readonly closedConnections: () => number;
  setMode(mode: 'trickle' | 'normal'): void;
  close: () => Promise<void>;
}

async function startLocalTrickleSmtpServer(): Promise<LocalSmtpTrickleServer> {
  const commands: string[] = [];
  const messages: string[] = [];
  const sockets = new Set<Socket>();
  const intervals = new Set<NodeJS.Timeout>();
  let mode: 'trickle' | 'normal' = 'trickle';
  let connectionCount = 0;
  let closedCount = 0;
  const server = createServer((socket: Socket) => {
    sockets.add(socket);
    connectionCount += 1;
    socket.on('error', () => undefined);
    socket.once('close', () => {
      closedCount += 1;
      sockets.delete(socket);
    });
    socket.write('220 localhost ESMTP test\r\n');
    let buffer = '';
    let receivingData = false;
    let data = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (receivingData) {
        data += chunk.toString('utf8');
        if (data.includes('\r\n.\r\n')) {
          messages.push(data.replace(/\r\n\.\r\n$/, ''));
          data = '';
          receivingData = false;
          buffer = '';
          socket.write('250 2.0.0 queued\r\n');
        }
        return;
      }
      let newline = buffer.indexOf('\r\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        commands.push(line);
        if (/^(EHLO|HELO)/i.test(line)) {
          if (mode === 'trickle') {
            socket.write('250-localhost\r\n');
            const interval = setInterval(() => {
              if (!socket.destroyed) socket.write('250-trickle\r\n');
            }, 10);
            intervals.add(interval);
            interval.unref();
            socket.once('close', () => {
              clearInterval(interval);
              intervals.delete(interval);
            });
          } else {
            socket.write('250-localhost\r\n250 PIPELINING\r\n');
          }
        } else if (/^(MAIL FROM|RCPT TO)/i.test(line)) {
          socket.write('250 2.1.0 ok\r\n');
        } else if (/^DATA/i.test(line)) {
          receivingData = true;
          data = '';
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (/^QUIT/i.test(line)) {
          socket.end('221 2.0.0 bye\r\n');
        } else {
          socket.write('250 ok\r\n');
        }
        newline = buffer.indexOf('\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing SMTP test port');
  return {
    port: address.port,
    commands,
    messages,
    connections: () => connectionCount,
    closedConnections: () => closedCount,
    setMode: (next) => {
      mode = next;
    },
    close: async () => {
      for (const interval of intervals) clearInterval(interval);
      intervals.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
      await once(server, 'close').catch(() => undefined);
    },
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for integration condition.');
    // oxlint-disable-next-line no-await-in-loop -- short deterministic poll for local test state.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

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
      environment: thresholdEnvironment,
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
    await clickhouse.command({
      query:
        "CREATE USER spectro_processor IDENTIFIED WITH sha256_password BY 'spectro_processor_test_only'",
    });
    await clickhouse.command({
      query: 'GRANT INSERT, SELECT ON spectro.events_v1 TO spectro_processor',
    });
    await sql`INSERT INTO console_users (id, email) VALUES (${ownerId}, ${`${ownerId}@example.test`})`;
    await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, 'Regression integration')`;
    await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${organizationId}, ${ownerId}, 'owner')`;
    await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${organizationId}, 'Regression project')`;
    await sql`INSERT INTO project_environments (project_id, name) VALUES
      (${projectId}, ${environment}), (${projectId}, ${thresholdEnvironment})`;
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
    await processorClickhouse.close();
    await clickhouse.command({ query: 'DROP USER IF EXISTS spectro_processor' });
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
      first.admitted.admittedAt === undefined ? {} : { admittedAt: first.admitted.admittedAt },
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
      replayed.admitted.admittedAt === undefined
        ? {}
        : { admittedAt: replayed.admitted.admittedAt },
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
    const first = errorEvent({
      fingerprint: fingerprint('new-issue-race-a'),
      admittedAt: Date.now(),
    });
    const second = errorEvent({
      fingerprint: fingerprint('new-issue-race-b'),
      admittedAt: Date.now(),
    });
    expect(await Promise.all([observer.observe(first), observer.observe(second)])).toEqual([
      'new_issue',
      'new_issue',
    ]);
    expect(await Promise.all([observer.observe(first), observer.observe(second)])).toEqual([
      'observed',
      'observed',
    ]);
    const states = await sql<{ state: string; count: number }[]>`
      SELECT state, count(*)::int AS count FROM alert_deliveries
      WHERE project_id = ${projectId} AND source_event_id IN (
        ${first.event.id}, ${second.event.id}
      ) AND rule_type = 'new_issue'
      GROUP BY state
    `;
    expect(states).toEqual(
      expect.arrayContaining([
        { state: 'queued', count: 1 },
        { state: 'suppressed', count: 1 },
      ]),
    );
    expect(states).toHaveLength(2);

    const thresholdScope = { userId: ownerId, projectId, environment: thresholdEnvironment };
    const thresholdChannel = await alerting.createChannel({
      ...thresholdScope,
      type: 'email',
      label: 'Restricted threshold email',
      secret: { type: 'email', to: 'alerts@example.test' },
    });
    thresholdChannelId = thresholdChannel.id;
    const configs = [
      { metric: 'error_count', threshold: 0, minimumSamples: 1 },
      { metric: 'http_5xx_failure_rate', threshold: 0.4, minimumSamples: 2 },
      { metric: 'web_vital_poor_ratio', threshold: 0.4, minimumSamples: 2, webVital: 'lcp' },
    ] as const;
    for (const config of configs) {
      // oxlint-disable-next-line no-await-in-loop -- rules are created sequentially in a bounded fixture.
      const rule = await alerting.createRule({
        ...thresholdScope,
        type: 'threshold',
        label: config.metric,
        channelIds: [thresholdChannelId],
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
    let now = Math.floor(Date.now() / 60_000) * 60_000 + 60_000;
    const firstWindowEnd = new Date(now).toISOString();
    const appendMetrics = async (timestamp: number): Promise<void> => {
      const error = metricEvent({ type: 'error', timestamp });
      const failure = metricEvent({ type: 'network', timestamp, status: 503 });
      const success = metricEvent({ type: 'network', timestamp, status: 200 });
      const poor = metricEvent({ type: 'performance', timestamp, rating: 'poor' });
      const good = metricEvent({ type: 'performance', timestamp, rating: 'good' });
      // Simulate ACK-loss duplicates before ReplacingMergeTree has merged parts.
      await writer.append([error, error, failure, failure, success, poor, poor, good]);
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse: processorClickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: { send: async () => {} },
      }),
      secrets: secretBox,
      clock: () => now,
    });
    await clickhouse.command({ query: 'SYSTEM STOP MERGES spectro.events_v1' });
    try {
      await appendMetrics(now - 30_000);
      expect(await worker.evaluateThresholds()).toEqual({ evaluated: 3, evaluationErrors: 0 });
      expect(await worker.evaluateThresholds()).toEqual({ evaluated: 0, evaluationErrors: 0 });
      const [queued] = await sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM alert_deliveries
        WHERE rule_id IN ${sql(thresholdRuleIds)} AND state = 'queued'
      `;
      expect(queued?.count).toBe(3);
      const metrics = await sql<{ metric: string; samples: string; value: string }[]>`
        SELECT payload_json->>'metric' AS metric, payload_json->>'sampleCount' AS samples,
          payload_json->>'value' AS value
        FROM alert_deliveries
        WHERE rule_id IN ${sql(thresholdRuleIds)} AND window_end = ${firstWindowEnd}
      `;
      expect(metrics).toEqual(
        expect.arrayContaining([
          { metric: 'error_count', samples: '1', value: '1' },
          { metric: 'http_5xx_failure_rate', samples: '2', value: '0.5' },
          { metric: 'web_vital_poor_ratio', samples: '2', value: '0.5' },
        ]),
      );

      now += 60_000;
      await appendMetrics(now - 30_000);
      expect(await worker.evaluateThresholds()).toEqual({ evaluated: 3, evaluationErrors: 0 });
      const [suppressed] = await sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM alert_deliveries
        WHERE rule_id IN ${sql(thresholdRuleIds)} AND state = 'suppressed'
      `;
      expect(suppressed?.count).toBe(3);
    } finally {
      await clickhouse.command({ query: 'SYSTEM START MERGES spectro.events_v1' });
    }
  });

  it('schedules only due rules and rotates persistently failing rules behind later work', async () => {
    const now = Date.now();
    await sql`UPDATE alert_rules SET last_evaluated_window_end = '2100-01-01T00:00:00Z' WHERE type = 'threshold'`;
    const ruleIds: string[] = [];
    for (let index = 0; index < 55; index += 1) {
      const id = `alr_fair_${String(index).padStart(2, '0')}_${suffix}`;
      ruleIds.push(id);
      const cadenceSeconds = index < 50 ? 3600 : 60;
      const config = {
        metric: 'error_count',
        comparison: 'gt',
        threshold: 1_000_000_000,
        windowSeconds: 60,
        minimumSamples: 1,
        cadenceSeconds,
        cooldownSeconds: 60,
      };
      // oxlint-disable-next-line no-await-in-loop -- deterministic scheduler fixtures are inserted in ID order.
      await sql`
        INSERT INTO alert_rules (
          id, organization_id, project_id, environment, type, label, config_json,
          last_evaluated_window_end, created_by, updated_at
        ) VALUES (
          ${id}, ${organizationId}, ${projectId}, ${thresholdEnvironment}, 'threshold', ${`Fair ${index}`},
          ${sql.json(config)},
          ${index < 50 ? new Date(Math.floor(now / 3_600_000) * 3_600_000) : null},
          ${ownerId}, ${new Date(0)}
        )
      `;
      // oxlint-disable-next-line no-await-in-loop -- channel attachments are bounded and scoped to this fixture.
      await sql`
        INSERT INTO alert_rule_channels (rule_id, channel_id, project_id, environment)
        VALUES (${id}, ${thresholdChannelId}, ${projectId}, ${thresholdEnvironment})
      `;
    }
    let failuresRemaining = 0;
    const metricsClient: AlertMetricsClient = {
      query: async (input) => {
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          throw new Error('Synthetic persistent threshold failure');
        }
        return processorClickhouse.query(input);
      },
    };
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse: metricsClient,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: { send: async () => {} },
      }),
      secrets: secretBox,
      clock: () => now,
    });
    expect(await worker.evaluateThresholds()).toEqual({ evaluated: 5, evaluationErrors: 0 });

    await sql`
      UPDATE alert_rules SET last_evaluated_window_end = NULL, updated_at = ${new Date(0)},
        config_json = jsonb_set(config_json, '{cadenceSeconds}', '60'::jsonb)
      WHERE id IN ${sql(ruleIds)}
    `;
    failuresRemaining = 50;
    expect(await worker.evaluateThresholds()).toEqual({ evaluated: 0, evaluationErrors: 50 });
    const [nextScheduled] = await sql<{ id: string; updated_at: Date }[]>`
      SELECT id, updated_at FROM alert_rules WHERE id IN ${sql(ruleIds)}
      ORDER BY updated_at ASC, id LIMIT 1
    `;
    expect(nextScheduled?.id).toBe(ruleIds[50]);
    failuresRemaining = 45;
    expect(await worker.evaluateThresholds()).toEqual({ evaluated: 5, evaluationErrors: 45 });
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
      `notification-channel:${channelSecret.channel_id}:${projectId}:${thresholdEnvironment}:${channelSecret.revision}`,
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
    await sql`UPDATE alert_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = ${selected.id}`;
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

    // Simulate a crash after the fifth claim but before its terminal write.
    await sql`
      UPDATE alert_deliveries SET state = 'sending', attempt_count = 5,
        lease_owner = 'crashed-fifth-worker', lease_expires_at = now() - interval '1 second',
        delivered_at = NULL
      WHERE id = ${leaseDelivery.id}
    `;
    expect(await recoveredWorker.deliverPending()).toMatchObject({ claimed: 0, failed: 1 });
    const [exhausted] = await sql<
      { state: string; attempt_count: number; last_error_code: string }[]
    >`
      SELECT state, attempt_count, last_error_code FROM alert_deliveries WHERE id = ${leaseDelivery.id}
    `;
    expect(exhausted).toEqual({
      state: 'failed',
      attempt_count: 5,
      last_error_code: 'attempts_exhausted',
    });
  });

  it('does not pre-claim batch tails while a slow send blocks another worker', async () => {
    const deliveries = await sql<{ id: string }[]>`
      SELECT id FROM alert_deliveries WHERE rule_id IN ${sql(thresholdRuleIds)}
      ORDER BY delivery_sequence LIMIT 2
    `;
    expect(deliveries).toHaveLength(2);
    const ids = deliveries.map((row) => row.id);
    await sql`
      UPDATE alert_deliveries SET state = 'queued', attempt_count = 0,
        next_attempt_at = now() - interval '1 second', delivered_at = NULL,
        lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL
      WHERE id IN ${sql(ids)}
    `;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowSent: string[] = [];
    const slowWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: {
          send: async (message) => {
            slowSent.push(deliveryIdFromText(message.text));
            markStarted();
            await gate;
          },
        },
      }),
      secrets: secretBox,
    });
    const pending = slowWorker.deliverPending();
    await started;
    const during = await sql<{ id: string; state: string }[]>`
      SELECT id, state FROM alert_deliveries WHERE id IN ${sql(ids)} ORDER BY delivery_sequence
    `;
    expect(during).toEqual([
      { id: ids[0], state: 'sending' },
      { id: ids[1], state: 'queued' },
    ]);
    const otherSent: string[] = [];
    const otherWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: {
          send: async (message) => {
            otherSent.push(deliveryIdFromText(message.text));
          },
        },
      }),
      secrets: secretBox,
    });
    expect(await otherWorker.deliverPending()).toMatchObject({ claimed: 1, delivered: 1 });
    release();
    await pending;
    expect(otherSent).toEqual([ids[1]]);
    expect(slowSent).toEqual([ids[0]]);
    expect(new Set([...slowSent, ...otherSent])).toEqual(new Set(ids));
  });

  it('rechecks rule attachments and sends only to retained destinations', async () => {
    const detachedRuleId = thresholdRuleIds[0];
    if (detachedRuleId === undefined) throw new Error('Missing detachment rule fixture');
    const scope = { userId: ownerId, projectId, environment: thresholdEnvironment };
    const retained = await alerting.createChannel({
      ...scope,
      type: 'email',
      label: 'Retained destination',
      secret: { type: 'email', to: 'retained@example.test' },
    });
    await alerting.updateRule({
      ...scope,
      ruleId: detachedRuleId,
      channelIds: [thresholdChannelId, retained.id],
    });
    const deliveries = await sql<{ id: string }[]>`
      SELECT id FROM alert_deliveries WHERE rule_id = ${detachedRuleId}
      ORDER BY delivery_sequence LIMIT 2
    `;
    expect(deliveries).toHaveLength(2);
    const ids = deliveries.map((row) => row.id);
    const firstId = ids[0];
    const secondId = ids[1];
    if (firstId === undefined || secondId === undefined) {
      throw new Error('Missing detachment delivery fixtures');
    }
    await sql`
      UPDATE alert_deliveries SET state = 'queued', channel_id = ${thresholdChannelId},
        attempt_count = 0, next_attempt_at = now() - interval '1 second', delivered_at = NULL,
        lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL
      WHERE id = ${firstId}
    `;
    await sql`
      UPDATE alert_deliveries SET state = 'queued', channel_id = ${retained.id},
        attempt_count = 0, next_attempt_at = now() - interval '1 second', delivered_at = NULL,
        lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL
      WHERE id = ${secondId}
    `;
    await alerting.updateRule({ ...scope, ruleId: detachedRuleId, channelIds: [retained.id] });
    const recipients: string[] = [];
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: {
          send: async (message) => {
            recipients.push(message.to);
          },
        },
      }),
      secrets: secretBox,
    });
    expect(await worker.deliverPending()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(recipients).toEqual(['retained@example.test']);
    const states = await sql<{ id: string; state: string }[]>`
      SELECT id, state FROM alert_deliveries WHERE id IN ${sql(ids)} ORDER BY delivery_sequence
    `;
    expect(states).toEqual([
      { id: firstId, state: 'suppressed' },
      { id: secondId, state: 'delivered' },
    ]);
    await alerting.updateRule({
      ...scope,
      ruleId: detachedRuleId,
      channelIds: [thresholdChannelId],
    });
  });

  it('does not send unstarted claims after a channel is revoked during a slow send', async () => {
    const deliveries = await sql<{ id: string }[]>`
      SELECT id FROM alert_deliveries WHERE rule_id IN ${sql(thresholdRuleIds)}
      ORDER BY delivery_sequence LIMIT 2
    `;
    expect(deliveries).toHaveLength(2);
    const ids = deliveries.map((row) => row.id);
    await sql`
      UPDATE alert_deliveries SET state = 'queued', attempt_count = 0,
        next_attempt_at = now() - interval '1 second', delivered_at = NULL,
        lease_owner = NULL, lease_expires_at = NULL, last_error_code = NULL
      WHERE id IN ${sql(ids)}
    `;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: string[] = [];
    const worker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: {
          send: async (message) => {
            const id = /Delivery: (dlv_[A-Za-z0-9_-]+)/.exec(message.text)?.[1];
            if (id === undefined) throw new Error('Missing delivery ID in test message');
            sent.push(id);
            markStarted();
            await gate;
          },
        },
      }),
      secrets: secretBox,
    });
    const pending = worker.deliverPending();
    await started;
    await alerting.deleteChannel({
      userId: ownerId,
      projectId,
      environment: thresholdEnvironment,
      channelId: thresholdChannelId,
    });
    release();
    await pending;
    expect(sent).toEqual([ids[0]]);
    let otherSends = 0;
    const otherWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.example',
        email: {
          send: async () => {
            otherSends += 1;
          },
        },
      }),
      secrets: secretBox,
    });
    expect(await otherWorker.deliverPending()).toMatchObject({ claimed: 0, delivered: 0 });
    expect(otherSends).toBe(0);
    const states = await sql<{ id: string; state: string }[]>`
      SELECT id, state FROM alert_deliveries WHERE id IN ${sql(ids)} ORDER BY delivery_sequence
    `;
    expect(states).toEqual([
      { id: ids[0], state: 'suppressed' },
      { id: ids[1], state: 'suppressed' },
    ]);
  });

  it('bounds a trickling SMTP send below the delivery lease and retries the same delivery once', async () => {
    const scope = { userId: ownerId, projectId, environment: thresholdEnvironment };
    const smtpChannel = await alerting.createChannel({
      ...scope,
      type: 'email',
      label: 'SMTP deadline lease',
      secret: { type: 'email', to: 'alerts@example.test' },
    });
    const smtpDecoyRuleId = `alr_000_smtp_decoy_${suffix}`;
    const smtpRuleId = `alr_smtp_deadline_${suffix}`;
    const ruleConfig = {
      metric: 'error_count',
      comparison: 'gt',
      threshold: 1,
      windowSeconds: 60,
      minimumSamples: 1,
      cadenceSeconds: 60,
      cooldownSeconds: 60,
    } as const;
    await sql`
      INSERT INTO alert_rules (
        id, organization_id, project_id, environment, type, label, config_json, created_by
      ) VALUES (
        ${smtpDecoyRuleId}, ${organizationId}, ${projectId}, ${thresholdEnvironment}, 'threshold',
        'SMTP decoy without deliveries', ${sql.json(ruleConfig)}, ${ownerId}
      )
    `;
    const [smtpRule] = await sql<{ readonly id: string; readonly revision: number }[]>`
      INSERT INTO alert_rules (
        id, organization_id, project_id, environment, type, label, config_json, created_by
      ) VALUES (
        ${smtpRuleId}, ${organizationId}, ${projectId}, ${thresholdEnvironment}, 'threshold',
        'SMTP deadline lease', ${sql.json(ruleConfig)}, ${ownerId}
      )
      RETURNING id, revision
    `;
    if (smtpRule === undefined) throw new Error('Missing SMTP deadline rule fixture');
    await sql`
      INSERT INTO alert_rule_channels (rule_id, channel_id, project_id, environment)
      VALUES
        (${smtpDecoyRuleId}, ${smtpChannel.id}, ${projectId}, ${thresholdEnvironment}),
        (${smtpRule.id}, ${smtpChannel.id}, ${projectId}, ${thresholdEnvironment})
    `;
    const deliveryId = `dlv_smtp_${suffix}`;
    const windowEnd = new Date();
    const windowStart = new Date(windowEnd.getTime() - 60_000);
    const payload = alertNotificationSchema.parse({
      deliveryId,
      ruleId: smtpRule.id,
      ruleRevision: smtpRule.revision,
      ruleType: 'threshold',
      projectId,
      environment: thresholdEnvironment,
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
      metric: ruleConfig.metric,
      value: 1,
      sampleCount: 1,
      evidencePath: '/app/?source=live',
    });
    const [created] = await sql<{ readonly id: string; readonly rule_revision: number }[]>`
      INSERT INTO alert_deliveries (
        id, organization_id, project_id, environment, rule_id, rule_revision, channel_id,
        idempotency_key, rule_type, window_start, window_end, payload_json, state, attempt_count,
        next_attempt_at
      ) VALUES (
        ${deliveryId}, ${organizationId}, ${projectId}, ${thresholdEnvironment}, ${smtpRule.id},
        ${smtpRule.revision}, ${smtpChannel.id}, ${deliveryId}, 'threshold', ${windowStart},
        ${windowEnd}, ${sql.json(payload)}, 'queued', 0, now() - interval '1 second'
      )
      RETURNING id, rule_revision
    `;
    expect(created).toEqual({ id: deliveryId, rule_revision: smtpRule.revision });
    // The worker scans every scope; quarantine only earlier deliveries owned by this test project.
    await sql`
      UPDATE alert_deliveries SET state = 'suppressed', lease_owner = NULL, lease_expires_at = NULL
      WHERE project_id = ${projectId} AND id <> ${deliveryId} AND state IN ('queued', 'retrying')
    `;

    const smtp = await startLocalTrickleSmtpServer();
    const emailPort = new SmtpEmailDeliveryPort({
      host: '127.0.0.1',
      port: smtp.port,
      secure: false,
      requireTls: false,
      from: 'alerts@spectro.test',
      totalTimeoutMs: 300,
    });
    try {
      const leaseMs = 5_000;
      const worker = new AlertDeliveryWorker({
        sql,
        clickhouse,
        gateway: new NotificationDeliveryGateway({
          publicOrigin: 'https://console.example',
          email: emailPort,
        }),
        secrets: secretBox,
        leaseMs,
      });
      const startedAt = Date.now();
      const pending = worker.deliverPending();
      await waitForCondition(() => smtp.commands.some((line) => /^EHLO /i.test(line)));
      const [inFlight] = await sql<
        { state: string; attempt_count: number; lease_active: boolean }[]
      >`
        SELECT state, attempt_count, (lease_expires_at > now()) AS lease_active
        FROM alert_deliveries WHERE id = ${deliveryId}
      `;
      expect(inFlight).toEqual({ state: 'sending', attempt_count: 1, lease_active: true });
      const rival = new AlertDeliveryWorker({
        sql,
        clickhouse,
        gateway: new NotificationDeliveryGateway({
          publicOrigin: 'https://console.example',
          email: emailPort,
        }),
        secrets: secretBox,
        leaseMs,
      });
      expect(await rival.deliverPending()).toMatchObject({ claimed: 0, delivered: 0 });
      expect(await pending).toMatchObject({ claimed: 1, delivered: 0, retrying: 1, failed: 0 });
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(elapsed).toBeLessThan(leaseMs);
      const [retrying] = await sql<
        {
          state: string;
          attempt_count: number;
          last_error_code: string | null;
          lease_owner: string | null;
          lease_expires_at: Date | null;
        }[]
      >`
        SELECT state, attempt_count, last_error_code, lease_owner, lease_expires_at
        FROM alert_deliveries WHERE id = ${deliveryId}
      `;
      expect(retrying).toEqual({
        state: 'retrying',
        attempt_count: 1,
        last_error_code: 'provider_unavailable',
        lease_owner: null,
        lease_expires_at: null,
      });
      await waitForCondition(() => smtp.closedConnections() >= 1);
      expect(smtp.connections()).toBe(1);
      expect(smtp.commands.some((line) => /^DATA\b/i.test(line))).toBe(false);
      expect(smtp.messages).toHaveLength(0);
      const commandsAfterTimeout = [...smtp.commands];
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(smtp.commands).toEqual(commandsAfterTimeout);
      expect(smtp.messages).toHaveLength(0);

      smtp.setMode('normal');
      await sql`
        UPDATE alert_deliveries SET next_attempt_at = now() - interval '1 second'
        WHERE id = ${deliveryId}
      `;
      const retryWorker = new AlertDeliveryWorker({
        sql,
        clickhouse,
        gateway: new NotificationDeliveryGateway({
          publicOrigin: 'https://console.example',
          email: emailPort,
        }),
        secrets: secretBox,
        leaseMs,
      });
      expect(await retryWorker.deliverPending()).toMatchObject({
        claimed: 1,
        delivered: 1,
        retrying: 0,
        failed: 0,
      });
      const [delivered] = await sql<
        { state: string; attempt_count: number; last_error_code: string | null }[]
      >`
        SELECT state, attempt_count, last_error_code
        FROM alert_deliveries WHERE id = ${deliveryId}
      `;
      expect(delivered).toEqual({ state: 'delivered', attempt_count: 2, last_error_code: null });
      expect(smtp.messages).toHaveLength(1);
      expect(smtp.messages[0]?.replace(/=\r\n/g, '')).toContain(`Delivery: ${deliveryId}`);
      const [logical] = await sql<{ count: number }[]>`
        SELECT count(*)::int AS count FROM alert_deliveries WHERE id = ${deliveryId}
      `;
      expect(logical?.count).toBe(1);
    } finally {
      await emailPort.close();
      await smtp.close();
    }
  });
});
