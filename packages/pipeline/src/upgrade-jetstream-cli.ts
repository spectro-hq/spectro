import { connect, type NatsConnection } from '@nats-io/transport-node';

import { ADMITTED_STREAM } from './admission.js';
import { upgradeJetStreamMaxMsgSize } from './jetstream.js';

export interface UpgradeJetStreamCliOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdout?: Pick<NodeJS.WritableStream, 'write'>;
  readonly stderr?: Pick<NodeJS.WritableStream, 'write'>;
}

/**
 * Operator CLI runner to upgrade an existing JetStream stream's max_msg_size
 * to MAX_JETSTREAM_MESSAGE_BYTES idempotently while preserving queued messages.
 *
 * Must be executed with NATS admin credentials (`jetstream_admin`), never with
 * runtime `ingest` or `processor` credentials.
 */
export async function runUpgradeJetStreamMaxMsgSizeCli(
  options: UpgradeJetStreamCliOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const servers = env.SPECTRO_NATS_URL ?? 'nats://127.0.0.1:4222';
  const streamName = env.SPECTRO_JETSTREAM_STREAM ?? ADMITTED_STREAM;
  let connection: NatsConnection | undefined;

  try {
    connection = await connect({
      servers,
      name: 'spectro-jetstream-upgrade',
      ...(env.SPECTRO_NATS_USER === undefined ? {} : { user: env.SPECTRO_NATS_USER }),
      ...(env.SPECTRO_NATS_PASSWORD === undefined ? {} : { pass: env.SPECTRO_NATS_PASSWORD }),
    });
    const result = await upgradeJetStreamMaxMsgSize(connection, { streamName });
    stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'unknown error';
    const password = env.SPECTRO_NATS_PASSWORD;
    const sanitized =
      password && password.length > 0 ? rawMessage.replaceAll(password, '[REDACTED]') : rawMessage;
    stderr.write(`upgrade-jetstream-max-msg-size failed: ${sanitized}\n`);
    return 1;
  } finally {
    await connection?.drain().catch(() => undefined);
  }
}
