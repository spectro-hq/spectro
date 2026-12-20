import { createClient } from '@clickhouse/client';
import { connect } from '@nats-io/transport-node';
import postgres from 'postgres';

import {
  JetStreamAdmissionSource,
  ensureJetStreamPipeline,
  observeAdmissionFailureAdvisories,
} from '@spectro/pipeline';

import { ClickHouseProcessedEventWriter } from './clickhouse.js';
import { resolveProcessorSymbolicationConfig } from './config.js';
import { EventProcessor } from './processor.js';
import { PostgresSymbolicationStore, SymbolicationService } from './symbolication.js';
import { ProcessorWorker } from './worker.js';

const abortController = new AbortController();
const stop = (): void => abortController.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

const natsServers = process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222';
const symbolicationConfig = resolveProcessorSymbolicationConfig(process.env);
const clickhouse = createClient({
  url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
  password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
  database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
});
const controlPlaneSql = symbolicationConfig.enabled
  ? postgres(symbolicationConfig.postgresUrl, { max: 5 })
  : undefined;
const symbolication =
  symbolicationConfig.enabled && controlPlaneSql !== undefined
    ? new SymbolicationService({
        store: new PostgresSymbolicationStore(controlPlaneSql),
        blobStore: symbolicationConfig.blobStore,
      })
    : undefined;

try {
  const connection = await connect({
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

  while (!abortController.signal.aborted) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- pull consumption is intentionally sequential per worker.
      await worker.runOnce(1_000);
    } catch {
      process.stderr.write(
        `${JSON.stringify({ service: 'spectro-processor', code: 'processor_iteration_failed' })}\n`,
      );
    }
  }

  await connection.drain();
} catch (error) {
  process.stderr.write(
    `spectro-processor failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exitCode = 1;
} finally {
  await Promise.all([clickhouse.close(), controlPlaneSql?.end()]);
}
