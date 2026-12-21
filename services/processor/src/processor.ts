import type { Envelope, SpectroEvent } from '@spectro/protocol';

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
}

export interface ProcessEnvelopeResult {
  processed: number;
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

  constructor(
    writer: ProcessedEventWriter,
    clock: ProcessorClock = Date.now,
    symbolication?: SymbolicationService,
    observer?: ProcessedEventObserver,
  ) {
    this.#writer = writer;
    this.#clock = clock;
    this.#symbolication = symbolication;
    this.#observer = observer;
  }

  async process(
    envelope: Envelope,
    options: ProcessEnvelopeOptions = {},
  ): Promise<ProcessEnvelopeResult> {
    const processedAt = this.#clock();
    const events: ProcessedEvent[] = [];
    for (const item of envelope.items) {
      events.push(
        // oxlint-disable-next-line no-await-in-loop -- freeze error symbolication decisions deterministically before ClickHouse append.
        await processEvent(
          item.payload,
          envelope.sentAt,
          options.admittedAt,
          processedAt,
          this.#symbolication,
        ),
      );
    }
    await this.#writer.append(events);
    await this.#observer?.observeAll(events);
    return { processed: events.length };
  }
}
