import { connect, type NatsConnection } from '@nats-io/transport-node';
import postgres, { type Sql } from 'postgres';

import {
  JetStreamAdmissionSink,
  createManagedQuotaCustody,
  ensureJetStreamPipeline,
} from '@spectro/pipeline';

import { createIngestApp } from './app.js';
import {
  ingestApiKeyFrom,
  ingestWriteKeyDatabaseUrlFrom,
  resolveIngestQuotaAdmissionConfig,
} from './config.js';
import { FencedQuotaAdmissionCoordinator } from './fenced-admission.js';
import { PostgresIngestWriteKeyAuthorizer } from './postgres-write-key-authorizer.js';
import {
  PostgresQuotaAdmissionRepository,
  verifyQuotaReserverPrivileges,
} from './quota-admission.js';

const port = Number(process.env.SPECTRO_INGEST_PORT ?? 4401);
const host = process.env.SPECTRO_INGEST_HOST ?? '0.0.0.0';
const natsServers = process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222';

let writeKeySql: Sql | undefined;
let quotaSql: Sql | undefined;
let connection: NatsConnection | undefined;

try {
  const quotaConfig = resolveIngestQuotaAdmissionConfig(process.env);
  const writeKeyDatabaseUrl = ingestWriteKeyDatabaseUrlFrom(process.env);
  writeKeySql =
    writeKeyDatabaseUrl === undefined
      ? undefined
      : postgres(writeKeyDatabaseUrl, { max: 10, prepare: false });
  const apiKey = writeKeySql === undefined ? ingestApiKeyFrom(process.env) : undefined;

  const managedCustody = quotaConfig.enabled
    ? createManagedQuotaCustody(quotaConfig.custodyConfig)
    : undefined;
  if (managedCustody !== undefined) {
    await managedCustody.verifyStartup();
  }
  quotaSql = quotaConfig.enabled
    ? postgres(quotaConfig.reserverPostgresUrl, { max: 10, prepare: false })
    : undefined;
  if (quotaSql !== undefined) {
    await verifyQuotaReserverPrivileges(quotaSql);
  }

  connection = await connect({
    servers: natsServers,
    name: 'spectro-ingest',
    ...(process.env.SPECTRO_NATS_USER === undefined ? {} : { user: process.env.SPECTRO_NATS_USER }),
    ...(process.env.SPECTRO_NATS_PASSWORD === undefined
      ? {}
      : { pass: process.env.SPECTRO_NATS_PASSWORD }),
  });
  await ensureJetStreamPipeline(connection);
  const sink = new JetStreamAdmissionSink(connection);
  const quotaAdmission =
    quotaConfig.enabled && managedCustody !== undefined && quotaSql !== undefined
      ? new FencedQuotaAdmissionCoordinator({
          custody: managedCustody,
          quotaAdmission: new PostgresQuotaAdmissionRepository(quotaSql),
          publisher: sink,
          leaseMs: quotaConfig.leaseMs,
          publishTimeoutMs: quotaConfig.publishTimeoutMs,
          leaseSafetyMarginMs: quotaConfig.leaseSafetyMarginMs,
          onAccountingFailure: (notice) => {
            process.stderr.write(`${JSON.stringify({ service: 'spectro-ingest', ...notice })}\n`);
          },
        })
      : undefined;

  const app = createIngestApp({
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(writeKeySql === undefined
      ? {}
      : { writeKeyAuthorizer: new PostgresIngestWriteKeyAuthorizer(writeKeySql) }),
    ...(quotaAdmission === undefined ? {} : { quotaAdmission }),
    logger: true,
    store: sink,
  });
  const activeConnection = connection;
  const activeWriteKeySql = writeKeySql;
  const activeQuotaSql = quotaSql;
  app.addHook('onClose', async () => {
    await Promise.all([activeConnection.drain(), activeWriteKeySql?.end(), activeQuotaSql?.end()]);
  });
  await app.listen({ port, host });
} catch (error) {
  await Promise.allSettled([connection?.drain(), writeKeySql?.end(), quotaSql?.end()]);
  process.stderr.write(
    `spectro-ingest failed to start: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exitCode = 1;
}
