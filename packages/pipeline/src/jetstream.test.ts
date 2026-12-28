import { JetStreamApiCodes, JetStreamApiError } from '@nats-io/jetstream';
import type { NatsConnection } from '@nats-io/transport-node';
import { describe, expect, it, vi } from 'vitest';

import { ENVELOPE_VERSION, EVENT_VERSION, type Envelope } from '@spectro/protocol';

import {
  ADMITTED_AT_HEADER,
  ADMITTED_STREAM,
  ADMITTED_SUBJECT,
  ENVELOPE_ID_HEADER,
  InvalidAdmittedEnvelopeError,
  SUBMISSION_ID_HEADER,
  createEnvelopeId,
} from './admission.js';
import {
  AdmissionPublishError,
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  MAX_JETSTREAM_MESSAGE_BYTES,
  classifyJetStreamPublishError,
  ensureJetStreamPipeline,
  findJetStreamSubmissionEvidence,
  readJetStreamConsumerSummary,
  readJetStreamStreamSummary,
  upgradeJetStreamMaxMsgSize,
} from './jetstream.js';
import { createSubmissionId } from './quota-identity.js';

const mocks = vi.hoisted(() => ({
  publish:
    vi.fn<
      (
        subject: string,
        data: Uint8Array,
        options: { msgID?: string; headers: { get(name: string): string }; timeout?: number },
      ) => Promise<{ stream: string; seq: number; duplicate: boolean }>
    >(),
  streamsInfo: vi.fn<
    () => Promise<{
      config?: { subjects?: string[]; max_msg_size?: number };
      state: { messages: number; bytes?: number; first_seq: number; last_seq: number };
    }>
  >(),
  streamsUpdate: vi.fn<(name: string, config: Record<string, unknown>) => Promise<void>>(),
  streamsAdd: vi.fn<(config: Record<string, unknown>) => Promise<void>>(),
  consumersInfo: vi.fn<
    () => Promise<{
      config?: { ack_policy: string };
      num_pending?: number;
      num_ack_pending?: number;
      delivered?: { stream_seq: number; consumer_seq: number };
      ack_floor?: { stream_seq: number; consumer_seq: number };
    }>
  >(),
  consumerNext: vi.fn<
    () => Promise<{
      data: Uint8Array;
      headers: { get(name: string): string };
      ack(): void;
      nak(delayMs?: number): void;
      term(): void;
    } | null>
  >(),
  getMessage: vi.fn<
    () => Promise<{
      seq: number;
      header: { get(name: string): string };
      data: Uint8Array;
    } | null>
  >(),
}));

vi.mock('@nats-io/jetstream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@nats-io/jetstream')>();
  return {
    ...actual,
    jetstream: () => ({
      publish: mocks.publish,
      consumers: {
        get: async () => ({
          next: mocks.consumerNext,
        }),
      },
    }),
    jetstreamManager: async () => ({
      streams: {
        info: mocks.streamsInfo,
        update: mocks.streamsUpdate,
        add: mocks.streamsAdd,
        getMessage: mocks.getMessage,
      },
      consumers: {
        info: mocks.consumersInfo,
      },
    }),
  };
});

const envelope: Envelope = {
  version: ENVELOPE_VERSION,
  sentAt: 1_789_368_123_456,
  items: [
    {
      type: 'event',
      payload: {
        id: '01994f36-017a-78db-82af-8d463d754f1e',
        type: 'custom',
        name: 'checkout_started',
        version: EVENT_VERSION,
        timestamp: 1_789_368_123_456,
        context: {
          sdk: { name: '@spectro/browser', version: '0.1.0' },
          project: { id: 'prj_checkout' },
          environment: 'production',
        },
        payload: { properties: { amount: 399 } },
      },
    },
  ],
};

function connection(
  state: { closed?: boolean; draining?: boolean; maxPayload?: number } = {},
): NatsConnection {
  return {
    isClosed: () => state.closed ?? false,
    isDraining: () => state.draining ?? false,
    ...(state.maxPayload === undefined ? {} : { info: { max_payload: state.maxPayload } }),
  } as unknown as NatsConnection;
}

describe('classifyJetStreamPublishError', () => {
  it('classifies only unambiguous pre-storage rejections as refused and defaults everything else to uncertain', () => {
    expect(classifyJetStreamPublishError(new AdmissionPublishError('refused', 'closed'))).toBe(
      'refused',
    );
    expect(classifyJetStreamPublishError(new AdmissionPublishError('uncertain', 'ambiguous'))).toBe(
      'uncertain',
    );
    const noResponders = new Error('no responders');
    noResponders.name = 'NoRespondersError';
    expect(classifyJetStreamPublishError(noResponders)).toBe('uncertain');

    const jsNotEnabled = new Error('jetstream is not enabled');
    jsNotEnabled.name = 'JetStreamNotEnabled';
    expect(classifyJetStreamPublishError(jsNotEnabled)).toBe('uncertain');

    const code503 = Object.assign(new Error('503'), { code: '503' });
    expect(classifyJetStreamPublishError(code503)).toBe('uncertain');

    const wrappedRefused = new Error('wrapped', {
      cause: new JetStreamApiError({ code: 400, err_code: 10054, description: 'too large' }),
    });
    expect(classifyJetStreamPublishError(wrappedRefused)).toBe('uncertain');

    for (const errCode of [
      JetStreamApiCodes.JetStreamNotEnabledForAccount,
      JetStreamApiCodes.StreamNotFound,
      10054,
      10060,
      10070,
      JetStreamApiCodes.StreamWrongLastSequence,
    ]) {
      expect(
        classifyJetStreamPublishError(
          new JetStreamApiError({ code: 400, err_code: errCode, description: 'rejected' }),
        ),
      ).toBe('refused');
    }

    const timeout = new Error('timeout');
    timeout.name = 'TimeoutError';
    expect(classifyJetStreamPublishError(timeout)).toBe('uncertain');
    expect(classifyJetStreamPublishError(new Error('connection reset'))).toBe('uncertain');
    expect(
      classifyJetStreamPublishError(
        new JetStreamApiError({ code: 500, err_code: 10077, description: 'storage unknown' }),
      ),
    ).toBe('uncertain');
    expect(classifyJetStreamPublishError('unknown')).toBe('uncertain');
  });
});

describe('JetStreamAdmissionSink', () => {
  it('preserves default-off msgID and omits submission header when quota admission is inactive', async () => {
    mocks.publish.mockResolvedValueOnce({ stream: ADMITTED_STREAM, seq: 7, duplicate: false });
    const sink = new JetStreamAdmissionSink(connection(), () => 1_789_368_124_000);

    const receipt = await sink.publish(envelope);

    expect(receipt).toEqual({ stream: ADMITTED_STREAM, sequence: 7, duplicate: false });
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    const [subject, _data, options] = mocks.publish.mock.calls[0]!;
    expect(subject).toBe(ADMITTED_SUBJECT);
    expect(options.msgID).toBe(createEnvelopeId(envelope));
    expect(options.headers.get(ENVELOPE_ID_HEADER)).toBe(createEnvelopeId(envelope));
    expect(options.headers.get(ADMITTED_AT_HEADER)).toBe('1789368124000');
    expect(options.headers.get(SUBMISSION_ID_HEADER)).toBe('');
    expect(options.timeout).toBeUndefined();
  });

  it('uses submissionId as msgID and sets timeout and headers when quota admission is active', async () => {
    const submissionId = createSubmissionId({
      projectId: 'prj_checkout',
      environment: 'production',
      eventIds: [envelope.items[0]!.payload.id],
    });
    mocks.publish.mockResolvedValueOnce({ stream: ADMITTED_STREAM, seq: 9, duplicate: true });
    const sink = new JetStreamAdmissionSink(connection(), () => 1_789_368_124_000);

    const receipt = await sink.publish(envelope, {
      msgId: submissionId,
      submissionId,
      admittedAt: 1_789_368_125_555,
      timeoutMs: 5_000,
    });

    expect(receipt).toEqual({ stream: ADMITTED_STREAM, sequence: 9, duplicate: true });
    const [_subject, _data, options] = mocks.publish.mock.calls.at(-1)!;
    expect(options.msgID).toBe(submissionId);
    expect(options.headers.get(SUBMISSION_ID_HEADER)).toBe(submissionId);
    expect(options.headers.get(ADMITTED_AT_HEADER)).toBe('1789368125555');
    expect(options.timeout).toBe(5_000);
  });

  it('refuses pre-send when the connection is already closed or draining', async () => {
    const closedSink = new JetStreamAdmissionSink(connection({ closed: true }));
    await expect(closedSink.publish(envelope)).rejects.toMatchObject({
      name: 'AdmissionPublishError',
      kind: 'refused',
    });

    const drainingSink = new JetStreamAdmissionSink(connection({ draining: true }));
    await expect(drainingSink.publish(envelope)).rejects.toMatchObject({
      name: 'AdmissionPublishError',
      kind: 'refused',
    });
  });

  it('treats an unexpected acknowledgement stream as uncertain', async () => {
    mocks.publish.mockResolvedValueOnce({ stream: 'OTHER_STREAM', seq: 1, duplicate: false });
    const sink = new JetStreamAdmissionSink(connection());

    await expect(sink.publish(envelope)).rejects.toMatchObject({
      name: 'AdmissionPublishError',
      kind: 'uncertain',
    });
  });
});

describe('findJetStreamSubmissionEvidence', () => {
  it('returns undefined when empty and verifies submission digest before returning positive evidence', async () => {
    const submissionId = createSubmissionId({
      projectId: 'prj_checkout',
      environment: 'production',
      eventIds: [envelope.items[0]!.payload.id],
    });
    mocks.streamsInfo.mockResolvedValueOnce({
      state: { messages: 0, first_seq: 0, last_seq: 0 },
    });
    await expect(findJetStreamSubmissionEvidence(connection(), submissionId)).resolves.toBe(
      undefined,
    );

    const headerMap = new Map<string, string>([
      [ENVELOPE_ID_HEADER, createEnvelopeId(envelope)],
      [ADMITTED_AT_HEADER, '1789368125000'],
      [SUBMISSION_ID_HEADER, submissionId],
    ]);
    mocks.streamsInfo.mockResolvedValueOnce({
      state: { messages: 1, first_seq: 1, last_seq: 2 },
    });
    mocks.getMessage.mockRejectedValueOnce(
      new JetStreamApiError({
        code: 404,
        err_code: JetStreamApiCodes.NoMessageFound,
        description: 'not found',
      }),
    );
    mocks.getMessage.mockResolvedValueOnce({
      seq: 1,
      header: { get: (name: string) => headerMap.get(name) ?? '' },
      data: new TextEncoder().encode(JSON.stringify(envelope)),
    });
    await expect(findJetStreamSubmissionEvidence(connection(), submissionId)).resolves.toEqual({
      stream: ADMITTED_STREAM,
      sequence: 1,
    });
  });
});

describe('ensureJetStreamPipeline and upgradeJetStreamMaxMsgSize (P1-3)', () => {
  it('fails closed on undersized broker max_payload or existing stream max_msg_size', async () => {
    await expect(ensureJetStreamPipeline(connection({ maxPayload: 1_048_576 }))).rejects.toThrow(
      /max_payload.*1052672/u,
    );

    mocks.streamsInfo.mockResolvedValueOnce({
      config: { subjects: [ADMITTED_SUBJECT], max_msg_size: 1_048_576 },
      state: { messages: 2, first_seq: 1, last_seq: 2 },
    });
    await expect(
      ensureJetStreamPipeline(connection({ maxPayload: MAX_JETSTREAM_MESSAGE_BYTES })),
    ).rejects.toThrow(/upgrade-jetstream-max-msg-size\.mjs/u);
  });

  it('upgrades undersized stream idempotently while preserving existing configuration', async () => {
    mocks.streamsInfo.mockResolvedValueOnce({
      config: { subjects: [ADMITTED_SUBJECT], max_msg_size: 1_048_576 },
      state: { messages: 5, first_seq: 1, last_seq: 5 },
    });
    mocks.streamsUpdate.mockResolvedValueOnce(undefined);

    await expect(
      upgradeJetStreamMaxMsgSize(connection({ maxPayload: MAX_JETSTREAM_MESSAGE_BYTES })),
    ).resolves.toEqual({
      streamName: ADMITTED_STREAM,
      previousMaxMsgSize: 1_048_576,
      currentMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES,
      upgraded: true,
    });
    expect(mocks.streamsUpdate).toHaveBeenCalledWith(ADMITTED_STREAM, {
      subjects: [ADMITTED_SUBJECT],
      max_msg_size: MAX_JETSTREAM_MESSAGE_BYTES,
    });

    mocks.streamsInfo.mockResolvedValueOnce({
      config: { subjects: [ADMITTED_SUBJECT], max_msg_size: MAX_JETSTREAM_MESSAGE_BYTES },
      state: { messages: 5, first_seq: 1, last_seq: 5 },
    });
    await expect(
      upgradeJetStreamMaxMsgSize(connection({ maxPayload: MAX_JETSTREAM_MESSAGE_BYTES })),
    ).resolves.toEqual({
      streamName: ADMITTED_STREAM,
      previousMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES,
      currentMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES,
      upgraded: false,
    });
  });
});

describe('JetStreamAdmissionSource metadata headers', () => {
  function makeMessage(headerValues: ReadonlyMap<string, string>) {
    const ack = vi.fn<() => void>();
    const nak = vi.fn<(delayMs?: number) => void>();
    const term = vi.fn<() => void>();
    return {
      message: {
        data: new TextEncoder().encode(JSON.stringify(envelope)),
        headers: { get: (name: string) => headerValues.get(name) ?? '' },
        ack,
        nak,
        term,
      },
      term,
    };
  }

  it('distinguishes missing/empty Spectro-Admitted-At headers from explicit 0 and terminates malformed values', async () => {
    const source = await JetStreamAdmissionSource.create(connection());
    const envelopeId = createEnvelopeId(envelope);

    // Missing header (NATS headers.get returns '') -> undefined, NOT 0.
    const missing = makeMessage(new Map([[ENVELOPE_ID_HEADER, envelopeId]]));
    mocks.consumerNext.mockResolvedValueOnce(missing.message);
    const missingDelivery = await source.next(1_000);
    expect(missingDelivery?.admitted.admittedAt).toBeUndefined();
    expect(missing.term).not.toHaveBeenCalled();

    // Whitespace-only header -> undefined, NOT 0.
    const whitespace = makeMessage(
      new Map([
        [ENVELOPE_ID_HEADER, envelopeId],
        [ADMITTED_AT_HEADER, '   '],
      ]),
    );
    mocks.consumerNext.mockResolvedValueOnce(whitespace.message);
    const whitespaceDelivery = await source.next(1_000);
    expect(whitespaceDelivery?.admitted.admittedAt).toBeUndefined();
    expect(whitespace.term).not.toHaveBeenCalled();

    // Explicit '0' -> 0.
    const explicitZero = makeMessage(
      new Map([
        [ENVELOPE_ID_HEADER, envelopeId],
        [ADMITTED_AT_HEADER, '0'],
      ]),
    );
    mocks.consumerNext.mockResolvedValueOnce(explicitZero.message);
    const zeroDelivery = await source.next(1_000);
    expect(zeroDelivery?.admitted.admittedAt).toBe(0);
    expect(explicitZero.term).not.toHaveBeenCalled();

    // Malformed values terminate the message and throw InvalidAdmittedEnvelopeError.
    for (const badValue of ['abc', '-1']) {
      const bad = makeMessage(
        new Map([
          [ENVELOPE_ID_HEADER, envelopeId],
          [ADMITTED_AT_HEADER, badValue],
        ]),
      );
      mocks.consumerNext.mockResolvedValueOnce(bad.message);
      // oxlint-disable-next-line no-await-in-loop -- test each rejected header sequentially.
      await expect(source.next(1_000)).rejects.toBeInstanceOf(InvalidAdmittedEnvelopeError);
      expect(bad.term).toHaveBeenCalledOnce();
    }
  });
});

describe('checkpoint summary readers', () => {
  it('reads stream and consumer positions for checkpoint manifests', async () => {
    mocks.streamsInfo.mockResolvedValueOnce({
      state: { messages: 7, bytes: 12_345, first_seq: 1, last_seq: 7 },
    });
    await expect(readJetStreamStreamSummary(connection(), 'SPECTRO_CHECKPOINT')).resolves.toEqual({
      messages: 7,
      bytes: 12_345,
      firstSequence: 1,
      lastSequence: 7,
    });

    mocks.consumersInfo.mockResolvedValueOnce({
      num_pending: 1,
      num_ack_pending: 1,
      delivered: { stream_seq: 7, consumer_seq: 7 },
      ack_floor: { stream_seq: 6, consumer_seq: 6 },
    });
    await expect(
      readJetStreamConsumerSummary(connection(), 'SPECTRO_CHECKPOINT', 'spectro-processor'),
    ).resolves.toEqual({
      pending: 1,
      ackPending: 1,
      deliveredStreamSequence: 7,
      deliveredConsumerSequence: 7,
      acknowledgedStreamSequence: 6,
      acknowledgedConsumerSequence: 6,
    });
  });
});
