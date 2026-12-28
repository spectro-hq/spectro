import { createClient } from '@clickhouse/client';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import postgres from 'postgres';

import {
  createManagedQuotaCustody,
  createSmtpEmailDeliveryPortFromEnv,
  JetStreamAdmissionSource,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  ensureJetStreamPipeline,
  observeAdmissionFailureAdvisories,
} from '@spectro/pipeline';

import { ClickHouseProcessedEventWriter } from './clickhouse.js';
import {
  resolveProcessorAlertingConfig,
  resolveProcessorEventAdmissionConfig,
  resolveProcessorRetentionConfig,
  resolveProcessorSymbolicationConfig,
} from './config.js';
import { AlertDeliveryWorker } from './alert-worker.js';
import {
  PostgresEventAdmissionRepository,
  verifyEventAdmissionProcessorPrivileges,
} from './event-admission.js';
import { EventProcessor } from './processor.js';
import { runProcessorServiceLoops } from './orchestration.js';
import { PostgresIssueOccurrenceObserver } from './regression.js';
import {
  PostgresProcessorRetentionPolicyRepository,
  verifyProcessorRetentionClockSkew,
  verifyProcessorRetentionPrivileges,
} from './retention.js';
import { PostgresSymbolicationStore, SymbolicationService } from './symbolication.js';
import { ProcessorWorker } from './worker.js';

const abortController = new AbortController();
const stop = (): void => abortController.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

const natsServers = process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222';
const symbolicationConfig = resolveProcessorSymbolicationConfig(process.env);
const alertingConfig = resolveProcessorAlertingConfig(process.env);
const eventAdmissionConfig = resolveProcessorEventAdmissionConfig(process.env);
const retentionConfig = resolveProcessorRetentionConfig(process.env);
const clickhouse = createClient({
  url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
  password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
  database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
});
const postgresUrl = symbolicationConfig.enabled
  ? symbolicationConfig.postgresUrl
  : process.env.SPECTRO_POSTGRES_URL;
const needsControlPlaneSql =
  symbolicationConfig.enabled ||
  alertingConfig.enabled ||
  (retentionConfig.enabled && !eventAdmissionConfig.enabled);
const controlPlaneSql =
  needsControlPlaneSql && postgresUrl !== undefined
    ? postgres(postgresUrl, { max: 10 })
    : undefined;
if ((symbolicationConfig.enabled || alertingConfig.enabled) && controlPlaneSql === undefined) {
  throw new Error(
    'SPECTRO_POSTGRES_URL is required by the enabled processor control-plane features.',
  );
}
const alertSecrets = alertingConfig.deliveryEnabled
  ? NotificationSecretBox.fromEnv(process.env)
  : undefined;
const publicOrigin = process.env.SPECTRO_PUBLIC_ORIGIN;
if (alertingConfig.deliveryEnabled && publicOrigin === undefined) {
  throw new Error('SPECTRO_PUBLIC_ORIGIN is required for alert evidence links.');
}
const emailDelivery = alertingConfig.deliveryEnabled
  ? createSmtpEmailDeliveryPortFromEnv(process.env)
  : undefined;
const symbolication =
  symbolicationConfig.enabled && controlPlaneSql !== undefined
    ? new SymbolicationService({
        store: new PostgresSymbolicationStore(controlPlaneSql),
        blobStore: symbolicationConfig.blobStore,
      })
    : undefined;
const occurrenceObserver =
  alertingConfig.projectionEnabled && controlPlaneSql !== undefined
    ? new PostgresIssueOccurrenceObserver(controlPlaneSql, alertingConfig.allowedClientClockSkewMs)
    : undefined;

let eventAdmissionSql: ReturnType<typeof postgres> | undefined;
let connection: NatsConnection | undefined;
let drained = false;

try {
  const managedCustody = eventAdmissionConfig.enabled
    ? createManagedQuotaCustody(eventAdmissionConfig.custodyConfig)
    : retentionConfig.enabled
      ? createManagedQuotaCustody(retentionConfig.custodyConfig)
      : undefined;
  if (managedCustody !== undefined) {
    await managedCustody.verifyStartup();
  }
  eventAdmissionSql = eventAdmissionConfig.enabled
    ? postgres(eventAdmissionConfig.postgresUrl, { max: 10, prepare: false })
    : undefined;
  if (eventAdmissionSql !== undefined) {
    await verifyEventAdmissionProcessorPrivileges(eventAdmissionSql);
  }
  const eventAdmission =
    eventAdmissionSql !== undefined && managedCustody !== undefined
      ? new PostgresEventAdmissionRepository(eventAdmissionSql, managedCustody)
      : undefined;
  const retentionPolicyOptions =
    managedCustody === undefined ? {} : { policyProtection: managedCustody.policyProtection };
  const processorRetentionSql = eventAdmissionSql ?? controlPlaneSql;
  if (retentionConfig.enabled && processorRetentionSql === undefined) {
    throw new Error(
      'SPECTRO_RETENTION_MODE=enabled requires SPECTRO_EVENT_ADMISSION_POSTGRES_URL or SPECTRO_POSTGRES_URL.',
    );
  }
  if (
    retentionConfig.enabled &&
    processorRetentionSql !== undefined &&
    eventAdmissionSql === undefined
  ) {
    await verifyProcessorRetentionPrivileges(processorRetentionSql);
  }
  if (
    retentionConfig.enabled &&
    controlPlaneSql !== undefined &&
    controlPlaneSql !== processorRetentionSql
  ) {
    await verifyProcessorRetentionPrivileges(controlPlaneSql);
  }
  const processorRetentionPolicy =
    retentionConfig.enabled && processorRetentionSql !== undefined
      ? new PostgresProcessorRetentionPolicyRepository(
          processorRetentionSql,
          retentionPolicyOptions,
        )
      : undefined;
  const alertRetentionPolicy =
    retentionConfig.enabled && controlPlaneSql !== undefined
      ? new PostgresProcessorRetentionPolicyRepository(controlPlaneSql, retentionPolicyOptions)
      : undefined;
  if (retentionConfig.enabled && processorRetentionPolicy !== undefined) {
    await verifyProcessorRetentionClockSkew(processorRetentionPolicy, {
      maxClockSkewMs: retentionConfig.maxClockSkewMs,
    });
  }
  const alertWorker =
    alertingConfig.deliveryEnabled &&
    controlPlaneSql !== undefined &&
    alertSecrets !== undefined &&
    publicOrigin !== undefined
      ? new AlertDeliveryWorker({
          sql: controlPlaneSql,
          clickhouse,
          gateway: new NotificationDeliveryGateway({
            publicOrigin,
            ...(emailDelivery === undefined ? {} : { email: emailDelivery }),
          }),
          secrets: alertSecrets,
          ...(alertRetentionPolicy === undefined
            ? {}
            : {
                retentionPolicy: alertRetentionPolicy,
                maxClockSkewMs: retentionConfig.enabled ? retentionConfig.maxClockSkewMs : 5_000,
              }),
        })
      : undefined;

  connection = await connect({
    servers: natsServers,
    name: 'spectro-processor',
    ...(process.env.SPECTRO_NATS_USER === undefined ? {} : { user: process.env.SPECTRO_NATS_USER }),
    ...(process.env.SPECTRO_NATS_PASSWORD === undefined
      ? {}
      : { pass: process.env.SPECTRO_NATS_PASSWORD }),
  });
  await ensureJetStreamPipeline(connection);
  const source = await JetStreamAdmissionSource.create(connection);
  const processor = new EventProcessor(
    new ClickHouseProcessedEventWriter(clickhouse),
    Date.now,
    symbolication,
    occurrenceObserver,
    eventAdmission,
    processorRetentionPolicy,
    retentionConfig.enabled ? retentionConfig.maxClockSkewMs : undefined,
  );
  const worker = new ProcessorWorker(source, processor, 1_000, (notice) => {
    process.stderr.write(
      `${JSON.stringify({ service: 'spectro-processor', code: 'processing_retry_scheduled', ...notice })}\n`,
    );
  });
  void observeAdmissionFailureAdvisories(connection, (advisory) => {
    process.stderr.write(
      `${JSON.stringify({ service: 'spectro-processor', code: 'admission_delivery_failed', ...advisory })}\n`,
    );
  }).catch(() => {
    if (!abortController.signal.aborted) {
      process.stderr.write(
        `${JSON.stringify({ service: 'spectro-processor', code: 'advisory_monitor_unavailable' })}\n`,
      );
    }
  });

  await runProcessorServiceLoops({
    eventWorker: worker,
    ...(alertWorker === undefined ? {} : { alertWorker }),
    signal: abortController.signal,
    onError: (code) => {
      process.stderr.write(`${JSON.stringify({ service: 'spectro-processor', code })}\n`);
    },
  });

  await connection.drain();
  drained = true;
} catch (error) {
  if (connection !== undefined && !drained) {
    await connection.close().catch(() => undefined);
  }
  process.stderr.write(
    `spectro-processor failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exitCode = 1;
} finally {
  await Promise.allSettled([
    !drained ? connection?.close() : undefined,
    clickhouse.close(),
    controlPlaneSql?.end(),
    eventAdmissionSql?.end(),
    emailDelivery?.close(),
  ]);
}
