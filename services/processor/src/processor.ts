import {
  RetentionPolicyError,
  effectiveTrustedNowMs,
  isLogicallyExpired,
  type RetentionPolicyPort,
} from '@spectro/pipeline';
import type { Envelope, SpectroEvent } from '@spectro/protocol';

import { EventAdmissionVerificationError, type EventAdmissionPort } from './event-admission.js';
import { createErrorFingerprint } from './fingerprint.js';
import type {
  EventSymbolicationMetadata,
  FingerprintVersion,
  SymbolicationService,
} from './symbolication.js';

export const PROCESSING_VERSION = 2 as const;

export interface ProcessingMetadata {
  version: typeof PROCESSING_VERSION;
  envelopeSentAt: number;
  admittedAt?: number;
  processedAt: number;
  errorFingerprint?: string;
  fingerprintVersion?: FingerprintVersion;
  symbolication?: EventSymbolicationMetadata;
}

export interface ProcessedEvent {
  event: SpectroEvent;
  processing: ProcessingMetadata;
}

export interface ProcessedEventWriter {
  /** Resolves only after every event in the batch is durably committed. */
  append(events: readonly ProcessedEvent[]): Promise<void>;
}

export interface ProcessedEventObserver {
  /** Runs after event-plane durability and before broker acknowledgement. */
  observeAll(events: readonly ProcessedEvent[]): Promise<void>;
}

export interface ProcessEnvelopeOptions {
  admittedAt?: number;
  submissionId?: string;
}

export interface ProcessEnvelopeResult {
  processed: number;
  expiredSkipped?: number;
}

export type ProcessorClock = () => number;

async function processEvent(
  event: SpectroEvent,
  envelopeSentAt: number,
  admittedAt: number | undefined,
  processedAt: number,
  symbolication: SymbolicationService | undefined,
): Promise<ProcessedEvent> {
  const common = {
    version: PROCESSING_VERSION,
    envelopeSentAt,
    ...(admittedAt === undefined ? {} : { admittedAt }),
    processedAt,
  } as const;
  if (event.type !== 'error') {
    return { event, processing: common };
  }

  if (symbolication !== undefined) {
    const outcome = await symbolication.symbolicate(event);
    return {
      event,
      processing: {
        ...common,
        errorFingerprint: outcome.errorFingerprint,
        fingerprintVersion: outcome.fingerprintVersion,
        symbolication: outcome.symbolication,
      },
    };
  }

  const hasFrames = (event.payload.stack?.length ?? 0) > 0;
  return {
    event,
    processing: {
      ...common,
      errorFingerprint: createErrorFingerprint(event.payload),
      fingerprintVersion: 1,
      symbolication: { status: hasFrames ? 'missing_artifact' : 'not_applicable' },
    },
  };
}

export class EventProcessor {
  readonly #writer: ProcessedEventWriter;
  readonly #clock: ProcessorClock;
  readonly #symbolication: SymbolicationService | undefined;
  readonly #observer: ProcessedEventObserver | undefined;
  readonly #eventAdmission: EventAdmissionPort | undefined;
  readonly #retentionPolicy: RetentionPolicyPort | undefined;

  constructor(
    writer: ProcessedEventWriter,
    clock: ProcessorClock = Date.now,
    symbolication?: SymbolicationService,
    observer?: ProcessedEventObserver,
    eventAdmission?: EventAdmissionPort,
    retentionPolicy?: RetentionPolicyPort,
  ) {
    this.#writer = writer;
    this.#clock = clock;
    this.#symbolication = symbolication;
    this.#observer = observer;
    this.#eventAdmission = eventAdmission;
    this.#retentionPolicy = retentionPolicy;
  }

  async process(
    envelope: Envelope,
    options: ProcessEnvelopeOptions = {},
  ): Promise<ProcessEnvelopeResult> {
    if (options.submissionId !== undefined && this.#eventAdmission === undefined) {
      throw new EventAdmissionVerificationError(
        'verification_unavailable',
        'Fenced submission deliveries require EventAdmissionPort verification.',
      );
    }
    const retentionState =
      this.#retentionPolicy === undefined
        ? undefined
        : await this.#retentionPolicy.getRetentionState();
    const rawEvents = envelope.items.map((item) => item.payload);
    let verifiedAdmissions: Awaited<ReturnType<EventAdmissionPort['resolveAndVerify']>> | undefined;
    if (options.submissionId !== undefined) {
      // Fenced deliveries ALWAYS require full EventAdmissionPort verification.
      verifiedAdmissions = await this.#eventAdmission!.resolveAndVerify(rawEvents);
    } else if (this.#eventAdmission?.verifyPolicyFloor !== undefined) {
      // Non-fenced (`off`-mode or pre-upgrade) deliveries skip index lookup so
      // rolled-back `off` traffic continues flowing, while still failing closed
      // on stale/missing/unavailable external policy floors when configured.
      await this.#eventAdmission.verifyPolicyFloor(rawEvents);
    }
    if (verifiedAdmissions !== undefined && verifiedAdmissions.length !== rawEvents.length) {
      throw new EventAdmissionVerificationError(
        'invalid_response',
        'Event admission verification returned an unexpected record count.',
      );
    }

    const processedAt = this.#clock();
    const isRetentionActive = retentionState !== undefined && retentionState.mode !== 'off';
    if (!isRetentionActive) {
      const events: ProcessedEvent[] = [];
      for (let index = 0; index < rawEvents.length; index += 1) {
        const event = rawEvents[index]!;
        let admittedAt = options.admittedAt;
        if (verifiedAdmissions !== undefined) {
          const verified = verifiedAdmissions[index]!;
          if (
            verified.projectId !== event.context.project.id ||
            verified.environment !== event.context.environment ||
            verified.eventId !== event.id
          ) {
            throw new EventAdmissionVerificationError(
              'scope_mismatch',
              'Verified event admission record does not match the envelope event.',
            );
          }
          admittedAt = verified.firstAdmissionMs;
        }
        events.push(
          // oxlint-disable-next-line no-await-in-loop -- freeze error symbolication decisions deterministically before ClickHouse append.
          await processEvent(event, envelope.sentAt, admittedAt, processedAt, this.#symbolication),
        );
      }
      await this.#writer.append(events);
      await this.#observer?.observeAll(events);
      return { processed: events.length };
    }

    // Pass 1: validate every event's admission timestamp and filter logically
    // expired events BEFORE any symbolication, ClickHouse append, or ADR-062
    // observation side effects can occur.
    const trustedNowMs = effectiveTrustedNowMs(processedAt, retentionState.recoveryFloorMs);
    const unexpired: { readonly event: SpectroEvent; readonly admittedAt: number }[] = [];
    let expiredSkipped = 0;
    for (let index = 0; index < rawEvents.length; index += 1) {
      const event = rawEvents[index]!;
      let admittedAt: number;
      if (verifiedAdmissions !== undefined) {
        const verified = verifiedAdmissions[index]!;
        if (
          verified.projectId !== event.context.project.id ||
          verified.environment !== event.context.environment ||
          verified.eventId !== event.id
        ) {
          throw new EventAdmissionVerificationError(
            'scope_mismatch',
            'Verified event admission record does not match the envelope event.',
          );
        }
        if (!Number.isSafeInteger(verified.firstAdmissionMs) || verified.firstAdmissionMs <= 0) {
          throw new RetentionPolicyError(
            'missing_admission_metadata',
            'Fenced event admission record is missing a positive first-admission timestamp.',
          );
        }
        admittedAt = verified.firstAdmissionMs;
      } else {
        if (
          options.admittedAt === undefined ||
          !Number.isSafeInteger(options.admittedAt) ||
          options.admittedAt < 0
        ) {
          throw new RetentionPolicyError(
            'missing_admission_metadata',
            'Non-fenced event is missing admission metadata while retention is active.',
          );
        }
        // Preserve explicit legacy zero verbatim; anchoring uses legacyCutoverMs.
        admittedAt = options.admittedAt;
      }
      if (isLogicallyExpired(admittedAt, retentionState, trustedNowMs)) {
        expiredSkipped += 1;
        continue;
      }
      unexpired.push({ event, admittedAt });
    }

    // Pass 2: process, persist, and observe only unexpired events.
    const events: ProcessedEvent[] = [];
    for (const item of unexpired) {
      events.push(
        // oxlint-disable-next-line no-await-in-loop -- freeze error symbolication decisions deterministically before ClickHouse append.
        await processEvent(
          item.event,
          envelope.sentAt,
          item.admittedAt,
          processedAt,
          this.#symbolication,
        ),
      );
    }
    if (events.length > 0) {
      await this.#writer.append(events);
      await this.#observer?.observeAll(events);
    }
    return {
      processed: events.length,
      ...(expiredSkipped > 0 ? { expiredSkipped } : {}),
    };
  }
}
