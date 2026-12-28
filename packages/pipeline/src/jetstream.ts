import {
  AckPolicy,
  DeliverPolicy,
  DiscardPolicy,
  JetStreamApiCodes,
  JetStreamApiError,
  RetentionPolicy,
  StorageType,
  jetstream,
  jetstreamManager,
  type Consumer,
  type JetStreamClient,
  type JetStreamManager,
  type JetStreamPublishOptions,
  type JsMsg,
} from '@nats-io/jetstream';
import { headers, nanos, type NatsConnection } from '@nats-io/transport-node';

import { MAX_ENVELOPE_BYTES, type Envelope } from '@spectro/protocol';

import {
  ADMITTED_AT_HEADER,
  ADMITTED_STREAM,
  ADMITTED_SUBJECT,
  ENVELOPE_ID_HEADER,
  PROCESSOR_CONSUMER,
  SUBMISSION_ID_HEADER,
  createAdmissionMetadata,
  decodeAdmittedEnvelope,
  encodeEnvelope,
  type AdmittedEnvelope,
  type AdmissionMetadata,
} from './admission.js';
import { createSubmissionId } from './quota-identity.js';

const DEFAULT_MAX_STREAM_BYTES = 10 * 1024 * 1024 * 1024;
/**
 * NATS counts HPUB header bytes (`Spectro-Envelope-Id`, `Spectro-Admitted-At`,
 * `Spectro-Submission-Id`, `Nats-Msg-Id`, and framing) inside both server
 * `max_payload` and stream `max_msg_size`. Reserve 4 KiB above the 1 MiB
 * protocol envelope limit so maximum legal envelopes remain publishable.
 */
export const JETSTREAM_HEADER_HEADROOM_BYTES = 4_096;
export const MAX_JETSTREAM_MESSAGE_BYTES = MAX_ENVELOPE_BYTES + JETSTREAM_HEADER_HEADROOM_BYTES;
const DEFAULT_ACK_WAIT_MS = 30_000;
const DEFAULT_DUPLICATE_WINDOW_MS = 120_000;
const DEFAULT_RETRY_BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 600_000] as const;
const DEFAULT_MAX_EVIDENCE_SCAN = 1_000;
const SUBMISSION_ID_PATTERN = /^[0-9a-f]{64}$/u;

const REFUSED_JETSTREAM_API_CODES = new Set<number>([
  JetStreamApiCodes.JetStreamNotEnabledForAccount,
  JetStreamApiCodes.StreamNotFound,
  10054, // message exceeds configured stream max_msg_size
  10060, // expected stream name mismatch
  10070, // expected last msgID mismatch
  JetStreamApiCodes.StreamWrongLastSequence, // 10071
]);

export interface JetStreamProvisionOptions {
  replicas?: number;
  maxBytes?: number;
  streamName?: string;
  subject?: string;
  consumerName?: string;
  duplicateWindowMs?: number;
  /** Admin-only opt-in to upgrade an undersized existing stream via streams.update(). */
  upgradeMaxMsgSize?: boolean;
}

export interface UpgradeJetStreamMaxMsgSizeOptions {
  readonly streamName?: string;
  readonly minMaxMsgSize?: number;
}

export interface UpgradeJetStreamMaxMsgSizeResult {
  readonly streamName: string;
  readonly previousMaxMsgSize: number;
  readonly currentMaxMsgSize: number;
  readonly upgraded: boolean;
}

export interface AdmissionPublishOptions {
  readonly msgId?: string;
  readonly admittedAt?: number;
  readonly submissionId?: string;
  readonly timeoutMs?: number;
}

export interface AdmissionPublishReceipt {
  readonly stream: string;
  readonly sequence: number;
  readonly duplicate: boolean;
}

export type PublishFailureKind = 'refused' | 'uncertain';

export class AdmissionPublishError extends Error {
  readonly kind: PublishFailureKind;

  constructor(kind: PublishFailureKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AdmissionPublishError';
    this.kind = kind;
  }
}

export function classifyJetStreamPublishError(error: unknown): PublishFailureKind {
  if (error instanceof AdmissionPublishError) {
    return error.kind;
  }
  if (error instanceof JetStreamApiError && REFUSED_JETSTREAM_API_CODES.has(error.code)) {
    return 'refused';
  }
  // Generic 503s, wrapped errors, disconnects, and timeouts may occur after
  // dispatch and must remain conservatively uncertain.
  return 'uncertain';
}

export interface AdmissionSink {
  append(envelope: Envelope, options?: AdmissionPublishOptions): Promise<void>;
}

export interface FencedAdmissionPublisher {
  publish(envelope: Envelope, options: AdmissionPublishOptions): Promise<AdmissionPublishReceipt>;
}

export interface JetStreamAdmissionSinkOptions {
  readonly streamName?: string;
  readonly subject?: string;
}

export interface JetStreamAdmissionSourceOptions {
  readonly streamName?: string;
  readonly consumerName?: string;
}

export interface JetStreamSubmissionEvidence {
  readonly stream: string;
  readonly sequence: number;
}

export interface FindJetStreamSubmissionEvidenceOptions {
  readonly streamName?: string;
  readonly maxScan?: number;
}

export interface AdmissionDelivery {
  admitted: AdmittedEnvelope;
  acknowledge(): void;
  retry(delayMs?: number): void;
  terminate(): void;
}

export interface AdmissionSource {
  next(expiresMs?: number): Promise<AdmissionDelivery | undefined>;
}

function hasSubject(subjects: readonly string[] | undefined, expected: string): boolean {
  return subjects?.includes(expected) ?? false;
}

function isStreamMissingError(error: unknown): boolean {
  if (error instanceof JetStreamApiError) {
    return error.code === JetStreamApiCodes.StreamNotFound;
  }
  return error instanceof Error && /stream not found/iu.test(error.message);
}

function assertBrokerMaxPayload(connection: NatsConnection): void {
  const maxPayload = connection.info?.max_payload;
  if (
    typeof maxPayload === 'number' &&
    maxPayload > 0 &&
    maxPayload < MAX_JETSTREAM_MESSAGE_BYTES
  ) {
    throw new Error(
      `NATS server max_payload (${String(maxPayload)}) is smaller than required MAX_JETSTREAM_MESSAGE_BYTES (${String(MAX_JETSTREAM_MESSAGE_BYTES)}). Update max_payload in nats.conf to allow 1 MiB envelopes plus JetStream header headroom.`,
    );
  }
}

async function ensureStream(
  manager: JetStreamManager,
  options: JetStreamProvisionOptions,
): Promise<void> {
  const streamName = options.streamName ?? ADMITTED_STREAM;
  const subject = options.subject ?? ADMITTED_SUBJECT;
  let info: Awaited<ReturnType<JetStreamManager['streams']['info']>> | undefined;
  try {
    info = await manager.streams.info(streamName);
  } catch (error) {
    if (!isStreamMissingError(error)) {
      throw error;
    }
  }

  if (info !== undefined) {
    if (!hasSubject(info.config.subjects, subject)) {
      throw new Error(`JetStream stream ${streamName} does not own ${subject}.`);
    }
    const existingMax = info.config.max_msg_size;
    if (existingMax !== -1 && existingMax < MAX_JETSTREAM_MESSAGE_BYTES) {
      if (options.upgradeMaxMsgSize === true) {
        await manager.streams.update(streamName, {
          ...info.config,
          max_msg_size: MAX_JETSTREAM_MESSAGE_BYTES,
        });
        return;
      }
      throw new Error(
        `JetStream stream ${streamName} max_msg_size (${String(existingMax)}) is smaller than required ${String(MAX_JETSTREAM_MESSAGE_BYTES)}. Run infra/staging/upgrade-jetstream-max-msg-size.mjs with admin credentials before starting runtime services.`,
      );
    }
    return;
  }

  await manager.streams.add({
    name: streamName,
    description: 'Validated Spectro Protocol V1 envelopes awaiting processing',
    subjects: [subject],
    retention: RetentionPolicy.Workqueue,
    storage: StorageType.File,
    discard: DiscardPolicy.New,
    max_bytes: options.maxBytes ?? DEFAULT_MAX_STREAM_BYTES,
    max_msg_size: MAX_JETSTREAM_MESSAGE_BYTES,
    duplicate_window: nanos(options.duplicateWindowMs ?? DEFAULT_DUPLICATE_WINDOW_MS),
    num_replicas: options.replicas ?? 1,
  });
}

/**
 * Idempotent admin helper to raise an existing JetStream stream's max_msg_size
 * to at least MAX_JETSTREAM_MESSAGE_BYTES (1 MiB envelope + 4 KiB header headroom)
 * while preserving all existing messages and other stream configuration.
 */
export async function upgradeJetStreamMaxMsgSize(
  connection: NatsConnection,
  options: UpgradeJetStreamMaxMsgSizeOptions = {},
): Promise<UpgradeJetStreamMaxMsgSizeResult> {
  assertBrokerMaxPayload(connection);
  const streamName = options.streamName ?? ADMITTED_STREAM;
  const target = options.minMaxMsgSize ?? MAX_JETSTREAM_MESSAGE_BYTES;
  if (!Number.isSafeInteger(target) || target < MAX_JETSTREAM_MESSAGE_BYTES) {
    throw new Error(
      `Target max_msg_size must be at least ${String(MAX_JETSTREAM_MESSAGE_BYTES)} bytes.`,
    );
  }
  const manager = await jetstreamManager(connection);
  const info = await manager.streams.info(streamName);
  const previousMaxMsgSize = info.config.max_msg_size;
  if (previousMaxMsgSize === -1 || previousMaxMsgSize >= target) {
    return {
      streamName,
      previousMaxMsgSize,
      currentMaxMsgSize: previousMaxMsgSize,
      upgraded: false,
    };
  }
  await manager.streams.update(streamName, {
    ...info.config,
    max_msg_size: target,
  });
  return {
    streamName,
    previousMaxMsgSize,
    currentMaxMsgSize: target,
    upgraded: true,
  };
}

async function ensureConsumer(
  manager: JetStreamManager,
  options: JetStreamProvisionOptions,
): Promise<void> {
  const streamName = options.streamName ?? ADMITTED_STREAM;
  const subject = options.subject ?? ADMITTED_SUBJECT;
  const consumerName = options.consumerName ?? PROCESSOR_CONSUMER;
  try {
    const info = await manager.consumers.info(streamName, consumerName);
    if (info.config.ack_policy !== AckPolicy.Explicit) {
      throw new Error(`JetStream consumer ${consumerName} must use explicit acknowledgements.`);
    }
    return;
  } catch (error) {
    if (error instanceof Error && error.message.includes('must use explicit')) {
      throw error;
    }
  }

  await manager.consumers.add(streamName, {
    durable_name: consumerName,
    description: 'Spectro V1 event processor',
    filter_subject: subject,
    deliver_policy: DeliverPolicy.All,
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(DEFAULT_ACK_WAIT_MS),
    max_deliver: 10,
    max_ack_pending: 100,
    backoff: DEFAULT_RETRY_BACKOFF_MS.map(nanos),
  });
}

export async function ensureJetStreamPipeline(
  connection: NatsConnection,
  options: JetStreamProvisionOptions = {},
): Promise<void> {
  assertBrokerMaxPayload(connection);
  const manager = await jetstreamManager(connection);
  await ensureStream(manager, options);
  await ensureConsumer(manager, options);
}

export class JetStreamAdmissionSink implements AdmissionSink, FencedAdmissionPublisher {
  readonly #connection: NatsConnection;
  readonly #jetstream: JetStreamClient;
  readonly #clock: () => number;
  readonly #streamName: string;
  readonly #subject: string;

  constructor(
    connection: NatsConnection,
    clock: () => number = Date.now,
    options: JetStreamAdmissionSinkOptions = {},
  ) {
    this.#connection = connection;
    this.#jetstream = jetstream(connection);
    this.#clock = clock;
    this.#streamName = options.streamName ?? ADMITTED_STREAM;
    this.#subject = options.subject ?? ADMITTED_SUBJECT;
  }

  async publish(
    envelope: Envelope,
    options: AdmissionPublishOptions = {},
  ): Promise<AdmissionPublishReceipt> {
    if (this.#connection.isClosed() || this.#connection.isDraining()) {
      throw new AdmissionPublishError('refused', 'connection_closed');
    }
    if (options.submissionId !== undefined && !SUBMISSION_ID_PATTERN.test(options.submissionId)) {
      throw new AdmissionPublishError('refused', 'invalid_submission_id');
    }
    if (
      options.admittedAt !== undefined &&
      (!Number.isSafeInteger(options.admittedAt) || options.admittedAt < 0)
    ) {
      throw new AdmissionPublishError('refused', 'invalid_admitted_at');
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
    ) {
      throw new AdmissionPublishError('refused', 'invalid_publish_timeout');
    }

    const admittedAt = options.admittedAt ?? this.#clock();
    const metadata = createAdmissionMetadata(envelope, admittedAt);
    const messageHeaders = headers();
    messageHeaders.set(ENVELOPE_ID_HEADER, metadata.envelopeId);
    messageHeaders.set(ADMITTED_AT_HEADER, String(admittedAt));
    if (options.submissionId !== undefined) {
      messageHeaders.set(SUBMISSION_ID_HEADER, options.submissionId);
    }

    const publishOptions: Partial<JetStreamPublishOptions> = {
      msgID: options.msgId ?? metadata.envelopeId,
      headers: messageHeaders,
      expect: { streamName: this.#streamName },
      ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    };

    const acknowledgement = await this.#jetstream.publish(
      this.#subject,
      encodeEnvelope(envelope),
      publishOptions,
    );
    if (acknowledgement.stream !== this.#streamName) {
      throw new AdmissionPublishError(
        'uncertain',
        'The admitted envelope was acknowledged by an unexpected stream.',
      );
    }
    return {
      stream: acknowledgement.stream,
      sequence: acknowledgement.seq,
      duplicate: acknowledgement.duplicate,
    };
  }

  async append(envelope: Envelope, options?: AdmissionPublishOptions): Promise<void> {
    await this.publish(envelope, options ?? {});
  }
}

function metadataFromHeaders(messageHeaders: JsMsg['headers'] | undefined): AdmissionMetadata {
  const envelopeId = messageHeaders?.get(ENVELOPE_ID_HEADER);
  const rawAdmittedAt = messageHeaders?.get(ADMITTED_AT_HEADER);
  const admittedAt =
    rawAdmittedAt !== undefined && rawAdmittedAt.trim() !== '' ? Number(rawAdmittedAt) : undefined;
  const submissionId = messageHeaders?.get(SUBMISSION_ID_HEADER) || undefined;
  if (!envelopeId) {
    throw new Error('The admitted envelope is missing its identity header.');
  }

  return {
    envelopeId,
    ...(admittedAt === undefined ? {} : { admittedAt }),
    ...(submissionId === undefined ? {} : { submissionId }),
  };
}

class JetStreamAdmissionDelivery implements AdmissionDelivery {
  readonly admitted: AdmittedEnvelope;
  readonly #message: JsMsg;

  constructor(message: JsMsg, admitted: AdmittedEnvelope) {
    this.#message = message;
    this.admitted = admitted;
  }

  acknowledge(): void {
    this.#message.ack();
  }

  retry(delayMs?: number): void {
    this.#message.nak(delayMs);
  }

  terminate(): void {
    this.#message.term();
  }
}

export class JetStreamAdmissionSource implements AdmissionSource {
  readonly #consumer: Consumer;

  private constructor(consumer: Consumer) {
    this.#consumer = consumer;
  }

  static async create(
    connection: NatsConnection,
    options: JetStreamAdmissionSourceOptions = {},
  ): Promise<JetStreamAdmissionSource> {
    const streamName = options.streamName ?? ADMITTED_STREAM;
    const consumerName = options.consumerName ?? PROCESSOR_CONSUMER;
    const consumer = await jetstream(connection).consumers.get(streamName, consumerName);
    return new JetStreamAdmissionSource(consumer);
  }

  async next(expiresMs: number = 30_000): Promise<AdmissionDelivery | undefined> {
    const message = await this.#consumer.next({ expires: expiresMs });
    if (message === null) {
      return undefined;
    }

    try {
      const admitted = decodeAdmittedEnvelope(message.data, metadataFromHeaders(message.headers));
      return new JetStreamAdmissionDelivery(message, admitted);
    } catch (error) {
      message.term();
      throw error;
    }
  }
}

/**
 * Bounded read-only broker lookup for positive durable submission evidence.
 * Absence (`undefined`) never proves non-admission because work-queue messages
 * may already be consumed, terminated, or outside the scanned tail.
 */
export async function findJetStreamSubmissionEvidence(
  connection: NatsConnection,
  submissionId: string,
  options: FindJetStreamSubmissionEvidenceOptions = {},
): Promise<JetStreamSubmissionEvidence | undefined> {
  if (!SUBMISSION_ID_PATTERN.test(submissionId)) {
    throw new Error('Submission ID must be a 64-character lowercase hex digest.');
  }
  const streamName = options.streamName ?? ADMITTED_STREAM;
  const maxScan = options.maxScan ?? DEFAULT_MAX_EVIDENCE_SCAN;
  if (!Number.isSafeInteger(maxScan) || maxScan < 1 || maxScan > 10_000) {
    throw new Error('JetStream evidence scan bound must be between 1 and 10000.');
  }

  const manager = await jetstreamManager(connection);
  const info = await manager.streams.info(streamName);
  if (info.state.messages === 0 || info.state.last_seq < info.state.first_seq) {
    return undefined;
  }

  const stopSeq = Math.max(info.state.first_seq, info.state.last_seq - maxScan + 1);
  for (let seq = info.state.last_seq; seq >= stopSeq; seq -= 1) {
    let message: Awaited<ReturnType<JetStreamManager['streams']['getMessage']>>;
    try {
      // oxlint-disable-next-line no-await-in-loop -- bounded reverse scan stops on the first verified match.
      message = await manager.streams.getMessage(streamName, { seq });
    } catch (error) {
      if (error instanceof JetStreamApiError && error.code === JetStreamApiCodes.NoMessageFound) {
        continue;
      }
      throw error;
    }
    if (message === null) {
      continue;
    }
    if (message.header.get(SUBMISSION_ID_HEADER) !== submissionId) {
      continue;
    }
    try {
      const admitted = decodeAdmittedEnvelope(message.data, metadataFromHeaders(message.header));
      const firstEvent = admitted.envelope.items[0]?.payload;
      if (firstEvent === undefined) {
        continue;
      }
      const projectId = firstEvent.context.project.id;
      const environment = firstEvent.context.environment;
      const sameScope = admitted.envelope.items.every(
        ({ payload }) =>
          payload.context.project.id === projectId && payload.context.environment === environment,
      );
      if (!sameScope) {
        continue;
      }
      const derived = createSubmissionId({
        projectId,
        environment,
        eventIds: admitted.envelope.items.map((item) => item.payload.id),
      });
      if (derived === submissionId) {
        return { stream: streamName, sequence: message.seq };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export interface JetStreamStreamSummary {
  readonly messages: number;
  readonly bytes: number;
  readonly firstSequence: number;
  readonly lastSequence: number;
}

export interface JetStreamConsumerSummary {
  readonly pending: number;
  readonly ackPending: number;
  readonly deliveredStreamSequence: number;
  readonly deliveredConsumerSequence: number;
  readonly acknowledgedStreamSequence: number;
  readonly acknowledgedConsumerSequence: number;
}

export interface JetStreamStoredMessageSummary {
  readonly sequence: number;
  readonly envelopeId: string;
  readonly admittedAt: string;
  readonly submissionId: string;
}

export async function readJetStreamStreamSummary(
  connection: NatsConnection,
  streamName: string = ADMITTED_STREAM,
): Promise<JetStreamStreamSummary> {
  const manager = await jetstreamManager(connection);
  const info = await manager.streams.info(streamName);
  return {
    messages: info.state.messages,
    bytes: info.state.bytes,
    firstSequence: info.state.first_seq,
    lastSequence: info.state.last_seq,
  };
}

/**
 * Read-only consumer position summary for checkpoint manifests and recovery
 * drills: pending and ACK-pending counts plus delivered/acknowledged
 * stream and consumer sequences.
 */
export async function readJetStreamConsumerSummary(
  connection: NatsConnection,
  streamName: string,
  consumerName: string,
): Promise<JetStreamConsumerSummary> {
  const manager = await jetstreamManager(connection);
  const info = await manager.consumers.info(streamName, consumerName);
  return {
    pending: info.num_pending,
    ackPending: info.num_ack_pending,
    deliveredStreamSequence: info.delivered.stream_seq,
    deliveredConsumerSequence: info.delivered.consumer_seq,
    acknowledgedStreamSequence: info.ack_floor.stream_seq,
    acknowledgedConsumerSequence: info.ack_floor.consumer_seq,
  };
}

export async function readJetStreamStoredMessageSummary(
  connection: NatsConnection,
  streamName: string,
  sequence: number,
): Promise<JetStreamStoredMessageSummary | undefined> {
  const manager = await jetstreamManager(connection);
  let message: Awaited<ReturnType<JetStreamManager['streams']['getMessage']>>;
  try {
    message = await manager.streams.getMessage(streamName, { seq: sequence });
  } catch (error) {
    if (error instanceof JetStreamApiError && error.code === JetStreamApiCodes.NoMessageFound) {
      return undefined;
    }
    throw error;
  }
  if (message === null) {
    return undefined;
  }
  return {
    sequence: message.seq,
    envelopeId: message.header.get(ENVELOPE_ID_HEADER),
    admittedAt: message.header.get(ADMITTED_AT_HEADER),
    submissionId: message.header.get(SUBMISSION_ID_HEADER),
  };
}

export async function deleteJetStreamStream(
  connection: NatsConnection,
  streamName: string,
): Promise<void> {
  const manager = await jetstreamManager(connection);
  await manager.streams.delete(streamName);
}
