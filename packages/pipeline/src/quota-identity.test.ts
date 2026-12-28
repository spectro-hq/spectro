import { describe, expect, it } from 'vitest';

import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  type Envelope,
  type SpectroEvent,
} from '@spectro/protocol';

import { LocalTestQuotaCustody } from './quota-custody.js';
import {
  InvalidQuotaIdentityInputError,
  canonicalEnvelopeByteLength,
  canonicalizeQuotaJson,
  createQuotaSubmissionIdentity,
  createSubmissionId,
  encodeBatchDigestBytes,
  encodeEventDigestBytes,
  encodeSubmissionIdentity,
} from './quota-identity.js';

const custody = LocalTestQuotaCustody.create({
  currentVersion: 1,
  keys: new Map([
    [1, Buffer.from('quota-identity-test-key-version-1-0123456')],
    [2, Buffer.from('quota-identity-test-key-version-2-6543210')],
  ]),
});
const ID_A = '019c0000-0000-7000-8000-000000000001';
const ID_B = '019c0000-0000-7000-8000-000000000002';

function event(id: string, projectId = 'prj_alpha', environment = 'production', caseName = 'a') {
  return {
    id,
    type: 'custom',
    name: 'quota_identity_test',
    version: EVENT_VERSION,
    timestamp: 1_789_368_123_456,
    context: {
      sdk: { name: '@spectro/pipeline-test', version: '0.1.0' },
      project: { id: projectId },
      environment,
    },
    payload: { properties: { case: caseName } },
  } satisfies SpectroEvent;
}

function envelope(events: readonly SpectroEvent[]): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt: 1_789_368_123_456,
    items: events.map((payload) => ({ type: 'event' as const, payload })),
  };
}

describe('quota canonical JSON and submission identity', () => {
  it('canonicalizes object key order deterministically while preserving array order', () => {
    const left = { b: 1, a: [{ d: true, c: null }], n: -0 };
    const right = { n: 0, a: [{ c: null, d: true }], b: 1 };
    expect(canonicalizeQuotaJson(left)).toBe(canonicalizeQuotaJson(right));
    expect(canonicalizeQuotaJson(left)).toBe('{"a":[{"c":null,"d":true}],"b":1,"n":0}');
    expect(canonicalizeQuotaJson([1, 2])).not.toBe(canonicalizeQuotaJson([2, 1]));
    expect(() => canonicalizeQuotaJson({ value: undefined })).toThrow(
      InvalidQuotaIdentityInputError,
    );
    expect(() => canonicalizeQuotaJson({ value: Number.NaN })).toThrow(
      InvalidQuotaIdentityInputError,
    );
    // Sparse arrays have no JSON representation and must not collapse to empty entries.
    // oxlint-disable-next-line no-sparse-arrays -- explicit sparse-array fixture.
    expect(() => canonicalizeQuotaJson([1, , 3])).toThrow(InvalidQuotaIdentityInputError);
  });

  it('encodes length-prefixed scope and fixed 16-byte ordered UUIDs without delimiter ambiguity', () => {
    const base = createSubmissionId({
      projectId: 'prj_ab',
      environment: 'c',
      eventIds: [ID_A],
    });
    const boundaryShift = createSubmissionId({
      projectId: 'prj_a',
      environment: 'bc',
      eventIds: [ID_A],
    });
    const colonDelimiter = createSubmissionId({
      projectId: 'prj_a',
      environment: 'b:c',
      eventIds: [ID_A],
    });
    const pipeDelimiter = createSubmissionId({
      projectId: 'prj_a',
      environment: 'b|c',
      eventIds: [ID_A],
    });
    const nulValue = createSubmissionId({
      projectId: 'prj_a',
      environment: 'b\u0000c',
      eventIds: [ID_A],
    });
    const orderedForward = createSubmissionId({
      projectId: 'prj_alpha',
      environment: 'production',
      eventIds: [ID_A, ID_B],
    });
    const orderedBackward = createSubmissionId({
      projectId: 'prj_alpha',
      environment: 'production',
      eventIds: [ID_B, ID_A],
    });

    for (const value of [
      base,
      boundaryShift,
      colonDelimiter,
      pipeDelimiter,
      nulValue,
      orderedForward,
      orderedBackward,
    ]) {
      expect(value).toMatch(/^[0-9a-f]{64}$/u);
    }
    expect(
      new Set([
        base,
        boundaryShift,
        colonDelimiter,
        pipeDelimiter,
        nulValue,
        orderedForward,
        orderedBackward,
      ]).size,
    ).toBe(7);

    const encoded = Buffer.from(
      encodeSubmissionIdentity({
        projectId: 'prj_ab',
        environment: 'c',
        eventIds: [ID_A],
      }),
    );
    expect(encoded.subarray(0, 22).toString('utf8')).toBe('spectro-submission-v1\u0000');
    expect(encoded.readUInt32BE(22)).toBe(6);
    expect(encoded.subarray(26, 32).toString('utf8')).toBe('prj_ab');
    expect(encoded.readUInt32BE(32)).toBe(1);
    expect(encoded[36]).toBe('c'.charCodeAt(0));
    expect(encoded.readUInt32BE(37)).toBe(1);
    expect(encoded.subarray(41).toString('hex')).toBe(ID_A.replaceAll('-', ''));
  });

  it('rejects malformed scope and non-canonical UUID inputs', () => {
    expect(() =>
      createSubmissionId({ projectId: 'alpha', environment: 'production', eventIds: [ID_A] }),
    ).toThrow(InvalidQuotaIdentityInputError);
    expect(() =>
      createSubmissionId({ projectId: 'prj_alpha', environment: '', eventIds: [ID_A] }),
    ).toThrow(InvalidQuotaIdentityInputError);
    expect(() =>
      createSubmissionId({
        projectId: 'prj_alpha',
        environment: 'production',
        eventIds: [ID_A.toUpperCase()],
      }),
    ).toThrow(InvalidQuotaIdentityInputError);
  });

  it('builds versioned keyed digests, detects content conflicts, and preserves key-order equivalence', async () => {
    const first = event(ID_A, 'prj_alpha', 'production', 'same');
    const firstReordered = {
      payload: first.payload,
      context: first.context,
      timestamp: first.timestamp,
      version: first.version,
      name: first.name,
      type: first.type,
      id: first.id,
    } satisfies SpectroEvent;
    const changed = event(ID_A, 'prj_alpha', 'production', 'changed');
    const second = event(ID_B, 'prj_alpha', 'production', 'second');

    const original = await createQuotaSubmissionIdentity(custody, {
      projectId: 'prj_alpha',
      environment: 'production',
      envelope: envelope([first]),
    });
    const reordered = await createQuotaSubmissionIdentity(custody, {
      projectId: 'prj_alpha',
      environment: 'production',
      envelope: envelope([firstReordered]),
    });
    const conflict = await createQuotaSubmissionIdentity(custody, {
      projectId: 'prj_alpha',
      environment: 'production',
      envelope: envelope([changed]),
    });

    expect(original.submissionId).toBe(reordered.submissionId);
    expect(original.batchDigests).toEqual(reordered.batchDigests);
    expect(original.eventDigests).toEqual(reordered.eventDigests);
    expect(original.canonicalBytes).toBe(reordered.canonicalBytes);
    expect(original.batchDigests['1']).not.toBe(original.batchDigests['2']);
    expect(original.eventDigests[ID_A]?.['1']).not.toBe(original.eventDigests[ID_A]?.['2']);
    expect(original.canonicalBytes).toBe(canonicalEnvelopeByteLength(envelope([firstReordered])));
    expect(original.eventIds).toEqual([ID_A]);

    // Same ordered IDs, different content: same submission identity, different digests.
    expect(conflict.submissionId).toBe(original.submissionId);
    expect(conflict.batchDigests['1']).not.toBe(original.batchDigests['1']);
    expect(conflict.eventDigests[ID_A]?.['1']).not.toBe(original.eventDigests[ID_A]?.['1']);

    const forward = await createQuotaSubmissionIdentity(custody, {
      projectId: 'prj_alpha',
      environment: 'production',
      envelope: envelope([first, second]),
    });
    const backward = await createQuotaSubmissionIdentity(custody, {
      projectId: 'prj_alpha',
      environment: 'production',
      envelope: envelope([second, first]),
    });
    expect(forward.submissionId).not.toBe(backward.submissionId);
    expect(forward.batchDigests['1']).not.toBe(backward.batchDigests['1']);
    expect(forward.eventDigests[ID_A]?.['1']).toBe(original.eventDigests[ID_A]?.['1']);

    // Domain separation and length prefixes prevent event/batch digest conflation.
    expect(encodeEventDigestBytes(first)).not.toEqual(encodeBatchDigestBytes([first]));
    expect(encodeBatchDigestBytes([first])).toEqual(encodeBatchDigestBytes([firstReordered]));
    expect(encodeBatchDigestBytes([first, second])).not.toEqual(
      encodeBatchDigestBytes([second, first]),
    );
    expect(
      await custody.verifyMac(1, encodeEventDigestBytes(first), original.eventDigests[ID_A]!['1']!),
    ).toBe(true);
  });

  it('stops starting new MAC calls on first error and settles running workers before rejecting (P2-6)', async () => {
    const events = Array.from({ length: 8 }, (_unused, index) =>
      event(
        `019c0000-0000-7000-8000-${(index + 1).toString(16).padStart(12, '0')}`,
        'prj_alpha',
        'production',
        `bounded-${String(index)}`,
      ),
    );
    let callsStarted = 0;
    let activeCalls = 0;
    let settledBeforeReject = false;

    const flakyCustody = {
      target: custody.target,
      currentVersion: async () => 1,
      availableVersions: async () => [1],
      verifyMac: async () => true,
      computeMac: async (_version: number, bytes: Uint8Array) => {
        callsStarted += 1;
        activeCalls += 1;
        const callIndex = callsStarted;
        try {
          if (callIndex === 2) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 10);
            });
            throw new Error('simulated mac failure');
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 40);
          });
          return custody.computeMac(1, bytes);
        } finally {
          activeCalls -= 1;
        }
      },
    };

    const rejection = createQuotaSubmissionIdentity(
      flakyCustody,
      {
        projectId: 'prj_alpha',
        environment: 'production',
        envelope: envelope(events),
      },
      { maxConcurrency: 2 },
    ).then(
      () => {
        throw new Error('expected rejection');
      },
      (error: unknown) => {
        settledBeforeReject = activeCalls === 0;
        return error;
      },
    );

    const err = await rejection;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('simulated mac failure');
    expect(settledBeforeReject).toBe(true);
    // 1 batch call + 2 concurrent event calls; remaining 6 events must not start after call #2 fails.
    expect(callsStarted).toBe(3);
  });
});
