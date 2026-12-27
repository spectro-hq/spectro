import { JetStreamApiCodes, JetStreamApiError } from '@nats-io/jetstream';
import type { NatsConnection } from '@nats-io/transport-node';
import { describe, expect, it, vi } from 'vitest';

import { ENVELOPE_VERSION, EVENT_VERSION, type Envelope } from '@spectro/protocol';

import {
  ADMITTED_AT_HEADER,
  ADMITTED_STREAM,
  ADMITTED_SUBJECT,
  ENVELOPE_ID_HEADER,
  SUBMISSION_ID_HEADER,
  createEnvelopeId,
} from './admission.js';
import {
  AdmissionPublishError,
  JetStreamAdmissionSink,
  classifyJetStreamPublishError,
  findJetStreamSubmissionEvidence,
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
  streamsInfo:
    vi.fn<() => Promise<{ state: { messages: number; first_seq: number; last_seq: number } }>>(),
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
    jetstream: () => ({ publish: mocks.publish }),
    jetstreamManager: async () => ({
      streams: {
        info: mocks.streamsInfo,
        getMessage: mocks.getMessage,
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

function connection(state: { closed?: boolean; draining?: boolean } = {}): NatsConnection {
  return {
    isClosed: () => state.closed ?? false,
    isDraining: () => state.draining ?? false,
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
