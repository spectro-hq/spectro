import {
  ENVELOPE_VERSION,
  EVENT_NAME_PATTERN,
  EVENT_VERSION,
  MAX_EVENT_BYTES,
  serializedByteLength,
  validateEvent,
  type Envelope,
  type EventContext,
  type JSONObject,
  type SpectroEvent,
} from '@spectro/protocol';
import { MAX_KEEPALIVE_ENVELOPE_BYTES } from '@spectro/types';
import type {
  CaptureInput,
  CaptureOptions,
  ClientContextInput,
  DurableEventQueue,
  EventQueueScope,
  FlushOptions,
  FlushResult,
  QueuedEventRecord,
  SpectroClientOptions,
  SpectroClientPublic,
} from '@spectro/types';
import { v7 as uuidv7 } from 'uuid';

import { createEventContext } from './context.js';
import { SpectroTransportError, SpectroValidationError } from './errors.js';
import { normalizeProperties } from './normalize.js';
import { EventQueue } from './queue.js';
import { samplingCategory, shouldSample, validateSamplingOptions } from './sampling.js';
import { sanitizeReturnedEvent } from './sanitize-event.js';
import type { Transport } from './transport.js';

export interface SpectroClientRuntimeOptions {
  durableQueue?: DurableEventQueue;
  beforeRestore?: () => Promise<void>;
  consumeExpiredOnLoad?: () => number;
  saveDurable?: (
    scope: EventQueueScope,
    records: readonly QueuedEventRecord[],
    resolveStoredAt: (eventId: string) => number | undefined,
  ) => Promise<number>;
  canSend?: (options: FlushOptions) => boolean;
  maxEventAgeMs?: number;
  storedAt?: (eventId: string) => number | undefined;
  onImmediateEvent?: () => void;
  onBatchReady?: () => void;
  onTransportSuccess?: () => void;
  onTransportFailure?: (error: unknown, options: FlushOptions) => void;
  persistTransportSuccess?: () => Promise<void>;
  persistTransportFailure?: (error: unknown, options: FlushOptions) => Promise<void>;
}

const BATCH_FLUSH_THRESHOLD = 50;

function sanitizePayload(input: CaptureInput): unknown {
  if (input.type === 'custom') {
    return { properties: normalizeProperties(input.payload.properties) };
  }
  if (input.type === 'performance' && input.payload.attribution) {
    return { ...input.payload, attribution: normalizeProperties(input.payload.attribution) };
  }
  return input.payload;
}

function captureSnapshot(event: SpectroEvent): CaptureInput {
  const context = event.context;
  const snapshotContext: ClientContextInput = {
    ...(context.session === undefined ? {} : { session: context.session }),
    ...(context.user === undefined ? {} : { user: context.user }),
    ...(context.page === undefined ? {} : { page: context.page }),
    ...(context.device === undefined ? {} : { device: context.device }),
    ...(context.browser === undefined ? {} : { browser: context.browser }),
    ...(context.os === undefined ? {} : { os: context.os }),
    ...(context.trace === undefined ? {} : { trace: context.trace }),
    ...(context.tags === undefined ? {} : { tags: context.tags }),
  };
  const shared = { name: event.name, timestamp: event.timestamp, context: snapshotContext };
  switch (event.type) {
    case 'session':
      return { ...shared, type: 'session', payload: event.payload };
    case 'page':
      return { ...shared, type: 'page', payload: event.payload };
    case 'error':
      return { ...shared, type: 'error', payload: event.payload };
    case 'performance':
      return { ...shared, type: 'performance', payload: event.payload };
    case 'network':
      return { ...shared, type: 'network', payload: event.payload };
    case 'interaction':
      return { ...shared, type: 'interaction', payload: event.payload };
    case 'custom':
      return { ...shared, type: 'custom', payload: event.payload };
  }
}

export class SpectroClient implements SpectroClientPublic {
  readonly #options: SpectroClientOptions;
  #contextOverrides: ClientContextInput = {};
  readonly #queue: EventQueue;
  readonly #transport: Transport;
  readonly #runtime: SpectroClientRuntimeOptions;
  readonly #scope: EventQueueScope;
  readonly #ready: Promise<void>;
  #persistenceWrites: Promise<void> = Promise.resolve();
  #flushInFlight: Promise<FlushResult> | undefined;
  #followUpOptions: FlushOptions | undefined;
  #lastFlushRetryableFailure = false;

  constructor(
    options: SpectroClientOptions,
    transport: Transport,
    runtime: SpectroClientRuntimeOptions = {},
  ) {
    try {
      validateSamplingOptions(options);
    } catch (error) {
      reportOptionError(options, error);
      throw error;
    }
    this.#options = options;
    this.#transport = transport;
    this.#runtime = runtime;
    this.#queue = new EventQueue(runtime.maxEventAgeMs);
    this.#scope = { projectId: options.projectId, environment: options.environment };
    this.#ready = this.#restoreQueue();
  }

  get queueSize(): number {
    return this.#queue.size;
  }

  pruneExpired(): number {
    const expired = this.#queue.pruneExpired();
    if (expired.dropped > 0) {
      this.#report(new Error(`Spectro dropped ${expired.dropped} expired event(s) after 24 hours`));
      this.#removePersisted(
        expired.droppedRecords
          .filter(({ priority }) => priority === 'immediate')
          .map(({ event }) => event.id),
      );
    }
    return this.#queue.size;
  }

  getContext(): EventContext {
    return createEventContext({ ...this.#options, ...this.#contextOverrides });
  }

  updateContext(context: ClientContextInput): void {
    this.#contextOverrides = { ...this.#contextOverrides, ...context };
  }

  precheck(input: CaptureInput<'error'>): CaptureInput<'error'> | undefined;
  precheck(input: CaptureInput): CaptureInput | undefined;
  precheck(input: CaptureInput): CaptureInput | undefined {
    try {
      const candidate = validateCandidate({
        id: uuidv7(),
        type: input.type,
        name: input.name,
        version: EVENT_VERSION,
        timestamp: input.timestamp ?? Date.now(),
        context: createEventContext({
          ...this.#options,
          ...this.#contextOverrides,
          ...input.context,
        }),
        payload: sanitizePayload(input),
      });
      return captureSnapshot(cloneEvent(sanitizeReturnedEvent(candidate)));
    } catch (error) {
      this.#report(error);
      return undefined;
    }
  }

  capture(input: CaptureInput, options: CaptureOptions = {}): string | undefined {
    try {
      if (!EVENT_NAME_PATTERN.test(input.name)) {
        throw new SpectroValidationError(`Event name must match ${EVENT_NAME_PATTERN.source}`);
      }

      const candidate = validateCandidate({
        id: uuidv7(),
        type: input.type,
        name: input.name,
        version: EVENT_VERSION,
        timestamp: input.timestamp ?? Date.now(),
        context: createEventContext({
          ...this.#options,
          ...this.#contextOverrides,
          ...input.context,
        }),
        payload: sanitizePayload(input),
      });
      let event = validateCandidate(sanitizeReturnedEvent(candidate));

      const priority = options.priority ?? eventPriority(event);
      if (this.#options.beforeSend !== undefined) {
        const hookInput = cloneEvent(event);
        const returned: unknown = this.#options.beforeSend(hookInput, {
          category: samplingCategory(event),
          priority,
        });
        if (returned === null) return undefined;
        if (typeof returned !== 'object' || Array.isArray(returned)) {
          throw new SpectroValidationError('beforeSend must return an event object or null');
        }
        const returnedSnapshot = cloneEvent(returned);
        assertEventInvariants(returnedSnapshot, event);
        event = validateCandidate(sanitizeReturnedEvent(returnedSnapshot));
      }

      if (!shouldSample(event, this.#options, priority)) return undefined;

      const enqueued = this.#queue.enqueue(event, priority);
      if (enqueued.dropped > 0) {
        this.#report(
          new Error(`Spectro event queue dropped ${enqueued.dropped} event(s) at capacity`),
        );
      }
      this.#removePersisted(
        enqueued.droppedRecords
          .filter(({ priority: droppedPriority }) => droppedPriority === 'immediate')
          .map(({ event: droppedEvent }) => droppedEvent.id),
      );
      if (!enqueued.accepted) {
        this.#report(new Error('Spectro event queue is full; the captured event was dropped'));
        return undefined;
      }
      if (priority === 'immediate') {
        this.#persist([{ event, priority, attempts: 0 }]);
        this.#runtime.onImmediateEvent?.();
      } else if (this.#queue.size >= BATCH_FLUSH_THRESHOLD) {
        this.#runtime.onBatchReady?.();
      }
      return event.id;
    } catch (error) {
      this.#report(error);
      return undefined;
    }
  }

  track(name: string, properties: JSONObject = {}): string | undefined {
    return this.capture({
      type: 'custom',
      name,
      payload: { properties },
    });
  }

  flush(options: FlushOptions = {}): Promise<FlushResult> {
    if (this.#flushInFlight !== undefined) {
      this.#followUpOptions = mergeFlushOptions(this.#followUpOptions, options);
      const inFlight = this.#flushInFlight;
      return inFlight.then((result) => {
        const followUp = this.#followUpOptions;
        this.#followUpOptions = undefined;
        if (followUp === undefined) return result;
        if (result.remaining === 0) return result;
        if (this.#lastFlushRetryableFailure) return result;
        if (this.#runtime.canSend?.(followUp) === false) return result;
        return this.flush(followUp);
      });
    }

    const operation = this.#flushOnce(options);
    const tracked = operation.finally(() => {
      if (this.#flushInFlight === tracked) this.#flushInFlight = undefined;
    });
    this.#flushInFlight = tracked;
    return tracked;
  }

  async #flushOnce(options: FlushOptions): Promise<FlushResult> {
    this.#lastFlushRetryableFailure = false;
    await this.#ready;
    await this.#persistenceWrites;
    this.pruneExpired();
    if (this.#runtime.canSend?.(options) === false) {
      return { sent: 0, remaining: this.#queue.size };
    }
    const maximumBytes = options.keepalive ? MAX_KEEPALIVE_ENVELOPE_BYTES : undefined;
    const records = this.#queue.drain(100, maximumBytes, options.priority);
    if (records.length === 0) {
      return { sent: 0, remaining: this.#queue.size };
    }

    const envelope: Envelope = {
      version: ENVELOPE_VERSION,
      sentAt: Date.now(),
      items: records.map(({ event }) => ({ type: 'event', payload: event })),
    };

    try {
      const result = await this.#transport.send(envelope, options);
      if (
        typeof result?.accepted !== 'number' ||
        !Number.isSafeInteger(result.accepted) ||
        result.accepted !== records.length
      ) {
        throw new SpectroTransportError('Spectro ingestion returned an invalid response', {
          code: 'invalid_response',
          classification: 'retryable',
        });
      }
      const recordIds = records.map(({ event }) => event.id);
      this.#queue.acknowledge(recordIds);
      this.#runtime.onTransportSuccess?.();
      await this.#removePersisted(recordIds);
      const persistTransportSuccess = this.#runtime.persistTransportSuccess;
      if (persistTransportSuccess !== undefined) {
        await this.#enqueuePersistence(() => persistTransportSuccess());
      }
      return { sent: result.accepted, remaining: this.#queue.size };
    } catch (error) {
      const isPermanent =
        error instanceof SpectroTransportError && error.classification === 'permanent';
      if (isPermanent) {
        const recordIds = records.map(({ event }) => event.id);
        this.#queue.discard(recordIds);
        const immediateIds = records
          .filter(({ priority }) => priority === 'immediate')
          .map(({ event }) => event.id);
        await this.#removePersisted(immediateIds);
        this.#report(error);
        return { sent: 0, remaining: this.#queue.size };
      }
      this.#lastFlushRetryableFailure = true;
      const failure = this.#queue.retry(records);
      if (failure.dropped > 0) {
        this.#report(
          new Error(`Spectro stopped retrying ${failure.dropped} event(s) after repeated failures`),
        );
      }
      this.#persist(failure.retried.filter(({ priority }) => priority === 'immediate'));
      void this.#removePersisted(
        failure.droppedRecords
          .filter(({ priority }) => priority === 'immediate')
          .map(({ event }) => event.id),
      );
      this.#runtime.onTransportFailure?.(error, options);
      const persistTransportFailure = this.#runtime.persistTransportFailure;
      if (persistTransportFailure !== undefined) {
        void this.#enqueuePersistence(() => persistTransportFailure(error, options));
      }
      await this.#persistenceWrites;
      this.#report(error);
      return { sent: 0, remaining: this.#queue.size };
    }
  }

  async #restoreQueue(): Promise<void> {
    const durableQueue = this.#runtime.durableQueue;
    if (durableQueue === undefined) return;
    try {
      await this.#runtime.beforeRestore?.();
    } catch (error) {
      this.#report(error);
    }
    try {
      const records = await durableQueue.load(this.#scope);
      const expiredOnLoad = this.#runtime.consumeExpiredOnLoad?.() ?? 0;
      if (expiredOnLoad > 0) {
        this.#report(new Error(`Spectro dropped ${expiredOnLoad} expired event(s) after 24 hours`));
      }
      const valid = records.filter(({ event }) => {
        const result = validateEvent(event);
        return result.success && serializedByteLength(result.data) <= MAX_EVENT_BYTES;
      });
      const restored = this.#queue.restore(valid, this.#runtime.storedAt);
      if (restored < valid.length) {
        this.#report(
          new Error(`Spectro could only restore ${restored} of ${valid.length} queued event(s)`),
        );
      }
      if (valid.length < records.length) {
        const invalidIds = records
          .filter(({ event }) => !valid.some((record) => record.event.id === event.id))
          .map(({ event }) => event.id);
        await durableQueue.remove(this.#scope, invalidIds);
      }
      if (valid.some(({ priority }) => priority === 'immediate')) {
        this.#runtime.onImmediateEvent?.();
      }
    } catch (error) {
      this.#report(error);
    }
  }

  #enqueuePersistence(operation: () => Promise<void>): Promise<void> {
    this.#persistenceWrites = this.#persistenceWrites
      .then(async () => {
        await this.#ready;
        await operation();
      })
      .catch((error: unknown) => this.#report(error));
    return this.#persistenceWrites;
  }

  #persist(records: readonly QueuedEventRecord[]): void {
    const durableQueue = this.#runtime.durableQueue;
    if (durableQueue === undefined || records.length === 0) return;
    const queuedAtById = new Map<string, number>();
    for (const record of records) {
      const queuedAt = this.#queue.getQueuedAt(record.event.id);
      if (queuedAt !== undefined) queuedAtById.set(record.event.id, queuedAt);
    }
    const saveDurable = this.#runtime.saveDurable;
    void this.#enqueuePersistence(async () => {
      const dropped =
        saveDurable !== undefined
          ? await saveDurable(this.#scope, records, (eventId) => queuedAtById.get(eventId))
          : await durableQueue.save(this.#scope, records);
      if (dropped > 0) {
        this.#report(
          new Error(`Spectro persistent outbox dropped ${dropped} event(s) at capacity`),
        );
      }
    });
  }

  #removePersisted(eventIds: readonly string[]): Promise<void> {
    if (eventIds.length === 0) return Promise.resolve();
    const durableQueue = this.#runtime.durableQueue;
    if (durableQueue === undefined) return Promise.resolve();
    return this.#enqueuePersistence(() => durableQueue.remove(this.#scope, eventIds));
  }

  #report(error: unknown): void {
    const normalized = error instanceof Error ? error : new Error('Unknown Spectro SDK error');
    try {
      this.#options.onError?.(normalized);
    } catch {
      // A customer callback cannot be allowed to escape into the host application.
    }
  }
}

function validateEventSchema(candidate: unknown): SpectroEvent {
  const validation = validateEvent(candidate);
  if (!validation.success) {
    throw new SpectroValidationError(
      validation.issues.map((issue) => `${issue.path} ${issue.message}`).join('; '),
    );
  }
  return validation.data;
}

function validateCandidate(candidate: unknown): SpectroEvent {
  const event = validateEventSchema(candidate);
  if (serializedByteLength(event) > MAX_EVENT_BYTES) {
    throw new SpectroValidationError(`Event exceeds the ${MAX_EVENT_BYTES}-byte limit`);
  }
  return event;
}

function cloneEvent(event: unknown): SpectroEvent {
  return validateCandidate(JSON.parse(JSON.stringify(event)) as unknown);
}

function assertEventInvariants(returned: object, original: SpectroEvent): void {
  for (const key of ['id', 'type', 'name', 'version', 'timestamp'] as const) {
    if (Reflect.get(returned, key) !== original[key]) {
      throw new SpectroValidationError(`beforeSend cannot change event ${key}`);
    }
  }
  const context = readReturnedObject(returned, 'context');
  if (Reflect.get(context, 'environment') !== original.context.environment) {
    throw new SpectroValidationError('beforeSend cannot change event context.environment');
  }
  const sdk = readReturnedObject(context, 'sdk');
  if (
    Reflect.get(sdk, 'name') !== original.context.sdk.name ||
    Reflect.get(sdk, 'version') !== original.context.sdk.version
  ) {
    throw new SpectroValidationError('beforeSend cannot change event context.sdk');
  }
  const project = readReturnedObject(context, 'project');
  if (Reflect.get(project, 'id') !== original.context.project.id) {
    throw new SpectroValidationError('beforeSend cannot change event context.project.id');
  }
  if (original.type === 'error') assertComponentStackInvariant(returned, original);
}

function assertComponentStackInvariant(returned: object, original: SpectroEvent<'error'>): void {
  const payload = readReturnedObject(returned, 'payload');
  const componentStack: unknown = Reflect.get(payload, 'componentStack');
  const originalStack = original.payload.componentStack;
  if (originalStack === undefined) {
    if (componentStack !== undefined) {
      throw new SpectroValidationError('beforeSend cannot add error componentStack');
    }
    return;
  }
  if (componentStack === undefined) return;
  if (!Array.isArray(componentStack) || componentStack.length !== originalStack.length) {
    throw new SpectroValidationError('beforeSend cannot change error componentStack');
  }
  for (let index = 0; index < originalStack.length; index += 1) {
    if (componentStack[index] !== originalStack[index]) {
      throw new SpectroValidationError('beforeSend cannot change error componentStack');
    }
  }
}

function readReturnedObject(value: object, key: string): object {
  const nested: unknown = Reflect.get(value, key);
  if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) {
    throw new SpectroValidationError(`beforeSend returned invalid event ${key}`);
  }
  return nested;
}

function reportOptionError(options: SpectroClientOptions, error: unknown): void {
  const normalized = error instanceof Error ? error : new Error('Unknown Spectro SDK error');
  try {
    options.onError?.(normalized);
  } catch {
    // Invalid options and customer error hooks must not escape through browser init().
  }
}

function eventPriority(event: SpectroEvent): 'immediate' | 'batch' {
  if (event.type === 'error') {
    const { mechanism, handled } = event.payload;
    if (
      !handled &&
      (mechanism === 'runtime' || mechanism === 'promise' || mechanism === 'manual')
    ) {
      return 'immediate';
    }
  }
  if (event.type === 'network' && !event.payload.success) {
    const status = event.payload.response?.status;
    if (status === 408 || (status !== undefined && status >= 500)) return 'immediate';
  }
  return 'batch';
}

function mergeFlushOptions(current: FlushOptions | undefined, next: FlushOptions): FlushOptions {
  return {
    ...(current?.keepalive || next.keepalive ? { keepalive: true } : {}),
    ...(current?.priority === 'immediate' || next.priority === 'immediate'
      ? { priority: 'immediate' }
      : current?.priority === 'batch' || next.priority === 'batch'
        ? { priority: 'batch' }
        : {}),
  };
}
