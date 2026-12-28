import { describe, expect, it, vi } from 'vitest';

import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  type Envelope,
  type SpectroEvent,
} from '@spectro/protocol';

import {
  EventAdmissionLookupUnavailableError,
  EventAdmissionVerificationError,
  type EventAdmissionPort,
} from './event-admission.js';
import { createErrorFingerprint } from './fingerprint.js';
import {
  EventProcessor,
  type ProcessedEvent,
  type ProcessedEventObserver,
  type ProcessedEventWriter,
} from './processor.js';
import type { SymbolicationService } from './symbolication.js';

const context = {
  sdk: { name: '@spectro/browser', version: '0.1.0' },
  project: { id: 'prj_checkout' },
  environment: 'production',
};

function envelopeOf(...events: SpectroEvent[]): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt: 1_789_368_123_456,
    items: events.map((event) => ({ type: 'event', payload: event })),
  };
}

function errorEvent(message: string): SpectroEvent<'error'> {
  return {
    id: '01994f34-b106-79a3-9865-d835ac0347a9',
    type: 'error',
    name: 'runtime_error',
    version: EVENT_VERSION,
    timestamp: 1_789_368_123_456,
    context,
    payload: {
      mechanism: 'runtime',
      name: 'TypeError',
      message,
      handled: false,
      componentStack: ['CheckoutForm', 'CheckoutPage'],
      stack: [
        {
          filename: 'https://app.example/assets/checkout-9128.js?v=77',
          function: 'submitOrder',
          line: 928,
          column: 14,
          inApp: true,
        },
      ],
    },
  };
}

describe('error fingerprinting', () => {
  it('normalizes volatile identifiers without trusting a client-computed hash', () => {
    const first = errorEvent('Order 48291 failed for 01994f34-b106-79a3-9865-d835ac0347a9');
    const second = errorEvent('Order 78214 failed for 01994f36-017a-78db-82af-8d463d754f1e');

    expect(createErrorFingerprint(first.payload)).toBe(createErrorFingerprint(second.payload));
    expect(createErrorFingerprint(first.payload)).toMatch(/^[0-9a-f]{32}$/u);
  });

  it('uses bounded client hints as grouping input but computes the final hash server-side', () => {
    const first = {
      ...errorEvent('message one'),
      payload: { ...errorEvent('message one').payload, fingerprint: ['checkout'] },
    };
    const second = {
      ...errorEvent('message two'),
      payload: { ...errorEvent('message two').payload, fingerprint: ['checkout'] },
    };

    expect(createErrorFingerprint(first.payload)).toBe(createErrorFingerprint(second.payload));
    expect(createErrorFingerprint(first.payload)).not.toBe('checkout');
  });
});

describe('EventProcessor', () => {
  it('writes an envelope as one processed batch with server metadata', async () => {
    const written: ProcessedEvent[][] = [];
    const writer: ProcessedEventWriter = {
      async append(events) {
        written.push([...events]);
      },
    };
    const customEvent: SpectroEvent<'custom'> = {
      id: '01994f36-017a-78db-82af-8d463d754f1e',
      type: 'custom',
      name: 'checkout_started',
      version: EVENT_VERSION,
      timestamp: 1_789_368_123_456,
      context,
      payload: { properties: { amount: 399 } },
    };
    const processor = new EventProcessor(writer, () => 1_789_368_130_000);

    await expect(
      processor.process(envelopeOf(customEvent, errorEvent('Checkout failed')), {
        admittedAt: 1_789_368_125_000,
      }),
    ).resolves.toEqual({ processed: 2 });
    expect(written).toHaveLength(1);
    expect(written[0]?.[0]).toEqual({
      event: customEvent,
      processing: {
        version: 2,
        envelopeSentAt: 1_789_368_123_456,
        admittedAt: 1_789_368_125_000,
        processedAt: 1_789_368_130_000,
      },
    });
    expect(written[0]?.[1]?.event.payload).toMatchObject({
      componentStack: ['CheckoutForm', 'CheckoutPage'],
    });
    expect(written[0]?.[1]?.processing.errorFingerprint).toMatch(/^[0-9a-f]{32}$/u);
    expect(written[0]?.[1]?.processing.fingerprintVersion).toBe(1);
    expect(written[0]?.[1]?.processing.symbolication).toEqual({ status: 'missing_artifact' });
  });

  it('does not report success when the durable writer rejects the batch', async () => {
    const failure = new Error('event plane unavailable');
    const append = vi.fn<ProcessedEventWriter['append']>().mockRejectedValue(failure);
    const processor = new EventProcessor({ append });

    await expect(processor.process(envelopeOf(errorEvent('Checkout failed')))).rejects.toBe(
      failure,
    );
    expect(append).toHaveBeenCalledOnce();
  });

  it('observes only after event-plane durability and propagates projection failure for redelivery', async () => {
    const order: string[] = [];
    const writer: ProcessedEventWriter = {
      append: async () => {
        order.push('durable');
      },
    };
    const observeAll = vi.fn<ProcessedEventObserver['observeAll']>(async () => {
      order.push('observed');
    });
    const processor = new EventProcessor(writer, Date.now, undefined, { observeAll });
    await processor.process(envelopeOf(errorEvent('Checkout failed')), {
      admittedAt: 1_789_368_125_000,
    });
    expect(order).toEqual(['durable', 'observed']);
    expect(observeAll).toHaveBeenCalledOnce();

    const failure = new Error('control plane unavailable');
    const failing = new EventProcessor(writer, Date.now, undefined, {
      observeAll: async () => Promise.reject(failure),
    });
    await expect(
      failing.process(envelopeOf(errorEvent('Checkout failed')), {
        admittedAt: 1_789_368_125_000,
      }),
    ).rejects.toBe(failure);
  });

  it('propagates per-event first admission times to writer and observer when eventAdmission is enabled', async () => {
    const first: SpectroEvent<'custom'> = {
      id: '01994f36-017a-78db-82af-8d463d754f1e',
      type: 'custom',
      name: 'old_event',
      version: EVENT_VERSION,
      timestamp: 1_789_368_123_456,
      context,
      payload: { properties: { kind: 'old' } },
    };
    const second = errorEvent('New failure');
    const written: ProcessedEvent[][] = [];
    const observed: ProcessedEvent[][] = [];
    const eventAdmission: EventAdmissionPort = {
      resolveAndVerify: vi.fn<EventAdmissionPort['resolveAndVerify']>(async () => [
        {
          projectId: 'prj_checkout',
          environment: 'production',
          eventId: first.id,
          firstAdmissionMs: 1_000,
          epoch: 1,
          digestKeyVersion: 1,
          state: 'confirmed',
          tombstone: false,
          tombstoneMs: null,
          hasActiveLink: true,
        },
        {
          projectId: 'prj_checkout',
          environment: 'production',
          eventId: second.id,
          firstAdmissionMs: 9_000,
          epoch: 2,
          digestKeyVersion: 2,
          state: 'confirmed',
          tombstone: false,
          tombstoneMs: null,
          hasActiveLink: true,
        },
      ]),
    };

    const processor = new EventProcessor(
      {
        append: async (events) => {
          written.push([...events]);
        },
      },
      () => 1_789_368_130_000,
      undefined,
      {
        observeAll: async (events) => {
          observed.push([...events]);
        },
      },
      eventAdmission,
    );

    await expect(
      processor.process(envelopeOf(first, second), {
        admittedAt: 999_999,
        submissionId: 'a'.repeat(64),
      }),
    ).resolves.toEqual({ processed: 2 });
    expect(written[0]?.map((item) => item.processing.admittedAt)).toEqual([1_000, 9_000]);
    expect(observed[0]?.map((item) => item.processing.admittedAt)).toEqual([1_000, 9_000]);
  });

  it('allows non-fenced off-mode deliveries without index lookup while still enforcing verifyPolicyFloor (P1-2)', async () => {
    const written: ProcessedEvent[][] = [];
    const resolveAndVerify = vi.fn<EventAdmissionPort['resolveAndVerify']>();
    const verifyPolicyFloor = vi.fn<NonNullable<EventAdmissionPort['verifyPolicyFloor']>>(
      async () => undefined,
    );
    const processor = new EventProcessor(
      {
        append: async (events) => {
          written.push([...events]);
        },
      },
      () => 1_789_368_130_000,
      undefined,
      undefined,
      { resolveAndVerify, verifyPolicyFloor },
    );

    await expect(
      processor.process(envelopeOf(errorEvent('Off-mode rollback')), {
        admittedAt: 1_789_368_125_000,
      }),
    ).resolves.toEqual({ processed: 1 });
    expect(resolveAndVerify).not.toHaveBeenCalled();
    expect(verifyPolicyFloor).toHaveBeenCalledOnce();
    expect(written[0]?.[0]?.processing.admittedAt).toBe(1_789_368_125_000);

    verifyPolicyFloor.mockRejectedValueOnce(
      new EventAdmissionVerificationError('stale_policy_floor', 'stale'),
    );
    await expect(
      processor.process(envelopeOf(errorEvent('Stale off-mode')), {
        admittedAt: 1_789_368_125_000,
      }),
    ).rejects.toMatchObject({ code: 'stale_policy_floor' });
    expect(written).toHaveLength(1);
  });

  it('fails closed before symbolication, writer, or observer when verification fails or lookup is unavailable', async () => {
    const symbolicate = vi.fn<SymbolicationService['symbolicate']>();
    const append = vi.fn<ProcessedEventWriter['append']>();
    const observeAll = vi.fn<ProcessedEventObserver['observeAll']>();

    const verifyFailProcessor = new EventProcessor(
      { append },
      Date.now,
      { symbolicate } as unknown as SymbolicationService,
      { observeAll },
      {
        resolveAndVerify: async () => {
          throw new EventAdmissionVerificationError('missing_record', 'missing');
        },
      },
    );
    await expect(
      verifyFailProcessor.process(envelopeOf(errorEvent('Checkout failed')), {
        admittedAt: 1_789_368_125_000,
        submissionId: 'a'.repeat(64),
      }),
    ).rejects.toBeInstanceOf(EventAdmissionVerificationError);

    const outageProcessor = new EventProcessor(
      { append },
      Date.now,
      { symbolicate } as unknown as SymbolicationService,
      { observeAll },
      {
        resolveAndVerify: async () => {
          throw new EventAdmissionLookupUnavailableError();
        },
      },
    );
    await expect(
      outageProcessor.process(envelopeOf(errorEvent('Checkout failed')), {
        admittedAt: 1_789_368_125_000,
        submissionId: 'a'.repeat(64),
      }),
    ).rejects.toBeInstanceOf(EventAdmissionLookupUnavailableError);

    const mismatchProcessor = new EventProcessor(
      { append },
      Date.now,
      { symbolicate } as unknown as SymbolicationService,
      { observeAll },
      {
        resolveAndVerify: async () => [
          {
            projectId: 'prj_other',
            environment: 'production',
            eventId: errorEvent('Checkout failed').id,
            firstAdmissionMs: 1_000,
            epoch: 1,
            digestKeyVersion: 1,
            state: 'confirmed',
            tombstone: false,
            tombstoneMs: null,
            hasActiveLink: true,
          },
        ],
      },
    );
    await expect(
      mismatchProcessor.process(envelopeOf(errorEvent('Checkout failed')), {
        admittedAt: 1_789_368_125_000,
        submissionId: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'scope_mismatch' });

    expect(symbolicate).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(observeAll).not.toHaveBeenCalled();
  });

  it('rejects fenced deliveries containing submissionId when EventAdmissionPort is absent', async () => {
    const symbolicate = vi.fn<SymbolicationService['symbolicate']>();
    const append = vi.fn<ProcessedEventWriter['append']>();
    const observeAll = vi.fn<ProcessedEventObserver['observeAll']>();
    const customEvent: SpectroEvent<'custom'> = {
      id: '01994f36-017a-78db-82af-8d463d754f1f',
      type: 'custom',
      name: 'mixed_custom',
      version: EVENT_VERSION,
      timestamp: 1_789_368_123_456,
      context,
      payload: { properties: {} },
    };
    const processor = new EventProcessor(
      { append },
      Date.now,
      { symbolicate } as unknown as SymbolicationService,
      { observeAll },
    );

    await expect(
      processor.process(envelopeOf(errorEvent('Checkout failed'), customEvent), {
        admittedAt: 1_789_368_125_000,
        submissionId: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({
      name: 'EventAdmissionVerificationError',
      code: 'verification_unavailable',
    });
    expect(symbolicate).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(observeAll).not.toHaveBeenCalled();
  });
});
