#!/usr/bin/env node
/**
 * Idempotent operator CLI to upgrade an existing JetStream stream's
 * max_msg_size to MAX_JETSTREAM_MESSAGE_BYTES (1 MiB protocol envelope +
 * 4 KiB JetStream header headroom) while preserving existing messages.
 *
 * Run with NATS admin credentials (never staging runtime ingest/processor
 * accounts, which intentionally lack STREAM.UPDATE permissions).
 */
import { connect } from '@nats-io/transport-node';

import { ADMITTED_STREAM, upgradeJetStreamMaxMsgSize } from '../../packages/pipeline/dist/index.js';

const servers = process.env.SPECTRO_NATS_URL ?? 'nats://127.0.0.1:4222';
const streamName = process.env.SPECTRO_JETSTREAM_STREAM ?? ADMITTED_STREAM;
let connection;

try {
  connection = await connect({
    servers,
    name: 'spectro-jetstream-upgrade',
    ...(process.env.SPECTRO_NATS_USER === undefined ? {} : { user: process.env.SPECTRO_NATS_USER }),
    ...(process.env.SPECTRO_NATS_PASSWORD === undefined
      ? {}
      : { pass: process.env.SPECTRO_NATS_PASSWORD }),
  });
  const result = await upgradeJetStreamMaxMsgSize(connection, { streamName });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(
    `upgrade-jetstream-max-msg-size failed: ${error instanceof Error ? error.message : 'unknown error'}\n`,
  );
  process.exitCode = 1;
} finally {
  await connection?.drain().catch(() => undefined);
}
