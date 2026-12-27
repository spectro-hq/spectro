import { SpectroClient, SpectroTransportError, SpectroValidationError } from '@spectro/core';
import type { EventContext, JSONObject } from '@spectro/protocol';
import type {
  CaptureOptions,
  FlushOptions,
  FlushResult,
  SpectroClientOptions,
  SpectroClientPublic,
} from '@spectro/types';
import { IndexedDbEventOutbox, type IndexedDbOutboxOptions } from './outbox.js';

import {
  BrowserErrorCapture,
  type BrowserErrorOptions,
  type CaptureExceptionOptions,
} from './error.js';
import { createBrowserErrorRuntime } from './error-runtime.js';
import { BrowserInteractionCapture, type BrowserInteractionOptions } from './interaction.js';
import { createBrowserInteractionRuntime } from './interaction-runtime.js';
import { BrowserIdentity, type BrowserIdentityOptions } from './identity.js';
import { CaptureIsolation, type CaptureIsolationMetadata } from './isolation.js';
import { SessionPageLifecycle, type SessionPageLifecycleOptions } from './lifecycle.js';
import { BrowserPerformanceCapture, type BrowserPerformanceOptions } from './performance.js';
import { createBrowserPerformanceRuntime } from './performance-runtime.js';
import { createBrowserLifecycleRuntime } from './runtime.js';
import { FetchTransport } from './transport.js';
import { BrowserNetworkCapture, type BrowserNetworkOptions } from './network.js';
import { createBrowserNetworkRuntime } from './network-runtime.js';

export interface BrowserLifecycleOptions {
  sessionTimeoutMs?: number;
}

export interface BrowserClientOptions extends SpectroClientOptions {
  errors?: false | BrowserErrorOptions;
  fetch?: typeof globalThis.fetch;
  identity?: BrowserIdentityOptions;
  interactions?: false | BrowserInteractionOptions;
  lifecycle?: false | BrowserLifecycleOptions;
  network?: false | BrowserNetworkOptions;
  performance?: false | BrowserPerformanceOptions;
  persistence?: false | IndexedDbOutboxOptions;
}

const DEFAULT_FLUSH_INTERVAL_MS = 5_000;
const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_BACKOFF_MS = 60_000;
const MAX_RETRY_TIMER_SLICE_MS = 60_000;
const MAX_RETRY_JITTER_MS = 5_000;
const MIN_RETRY_JITTER_WINDOW_MS = 250;
const RETRY_JITTER_RATIO = 0.2;

function computeRetryJitterMs(baseDelayMs: number): number {
  const windowMs = Math.min(
    Math.max(Math.ceil(baseDelayMs * RETRY_JITTER_RATIO), MIN_RETRY_JITTER_WINDOW_MS),
    MAX_RETRY_JITTER_MS,
  );
  const raw = Math.random();
  const sample = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : 0;
  return Math.max(1, Math.min(windowMs, Math.floor(sample * windowMs) + 1));
}

function extractRetryAfterMs(error: unknown): number | undefined {
  if (
    !(error instanceof SpectroTransportError) ||
    error.classification !== 'retryable_with_delay' ||
    error.retryAfterMs === undefined ||
    !Number.isFinite(error.retryAfterMs) ||
    error.retryAfterMs <= 0
  ) {
    return undefined;
  }
  return error.retryAfterMs;
}

export interface BrowserClientPublic extends SpectroClientPublic {
  captureException(value: unknown, options?: CaptureExceptionOptions): string | undefined;
  identify(userId: string, traits?: JSONObject): string | undefined;
  notifyRouteChange(): string | undefined;
  resetUser(): void;
  destroy(): void;
}

let client: BrowserClient | undefined;

function reportSafely(onError: ((error: Error) => void) | undefined, error: unknown): void {
  const normalized = error instanceof Error ? error : new Error('Unknown Spectro SDK error');
  try {
    onError?.(normalized);
  } catch {
    // A customer callback cannot be allowed to escape into the host application.
  }
}

class BrowserClient implements BrowserClientPublic {
  readonly #isolation = new CaptureIsolation();
  readonly #core: SpectroClient;
  readonly #identity: BrowserIdentity;
  readonly #onError: ((error: Error) => void) | undefined;
  readonly #errorCapture: BrowserErrorCapture;
  readonly #interactionCapture: BrowserInteractionCapture;
  readonly #lifecycle: SessionPageLifecycle | undefined;
  readonly #networkCapture: BrowserNetworkCapture;
  readonly #performanceCapture: BrowserPerformanceCapture;
  #destroyed = false;
  #flushTimer: ReturnType<typeof globalThis.setInterval> | undefined;
  #urgentFlushTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #batchFlushTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  #retryDelayMs = INITIAL_RETRY_DELAY_MS;
  #nextRetryAt = 0;
  #serverRetryNotBefore = 0;
  #pendingRetryOptions: FlushOptions | undefined;
  readonly #pageHideListener = (): void => {
    void this.#flushSafely({ keepalive: true });
  };
  readonly #visibilityChangeListener = (): void => {
    if (document.visibilityState === 'hidden') void this.#flushSafely({ keepalive: true });
  };
  readonly #onlineListener = (): void => {
    if (this.#destroyed) return;
    this.#retryDelayMs = INITIAL_RETRY_DELAY_MS;
    if (Date.now() < this.#serverRetryNotBefore) {
      this.#nextRetryAt = this.#serverRetryNotBefore;
      if (this.#core.queueSize > 0) this.#armRetryTimer({ priority: 'immediate' });
      return;
    }
    this.#clearTimer('retry');
    this.#nextRetryAt = 0;
    this.#serverRetryNotBefore = 0;
    this.#pendingRetryOptions = undefined;
    void this.#flushSafely({ priority: 'immediate' }).then((result) => {
      if (result.remaining > 0 && Date.now() >= this.#retryGateAt()) return this.#flushSafely();
      return undefined;
    });
  };

  constructor(options: BrowserClientOptions) {
    this.#onError = options.onError;
    const scope = { projectId: options.projectId, environment: options.environment };
    const durableQueue =
      options.persistence === false || typeof indexedDB === 'undefined'
        ? undefined
        : new IndexedDbEventOutbox(options.persistence);
    this.#identity = new BrowserIdentity({
      projectId: options.projectId,
      environment: options.environment,
      ...options.identity,
      ...(options.user === undefined ? {} : { initialUser: options.user }),
      report: (error) => reportSafely(options.onError, error),
    });
    let pendingServerCooldown: number | undefined;
    this.#core = new SpectroClient(
      { ...options, user: this.#identity.context() },
      new FetchTransport(options),
      {
        ...(durableQueue === undefined
          ? {}
          : {
              durableQueue,
              beforeRestore: async () => {
                const persisted = await durableQueue.loadRetryNotBefore(scope);
                if (persisted > Date.now()) {
                  this.#serverRetryNotBefore = Math.max(this.#serverRetryNotBefore, persisted);
                  this.#nextRetryAt = Math.max(this.#nextRetryAt, this.#serverRetryNotBefore);
                }
              },
              consumeExpiredOnLoad: () => durableQueue.consumeLastExpiredCount(scope),
              saveDurable: (queueScope, records, resolveStoredAt) =>
                durableQueue.save(queueScope, records, resolveStoredAt),
              storedAt: (eventId: string) => durableQueue.getStoredAt(scope, eventId),
              persistTransportSuccess: () => durableQueue.clearRetryNotBefore(scope),
              persistTransportFailure: async (error) => {
                const retryUntil = pendingServerCooldown;
                pendingServerCooldown = undefined;
                if (extractRetryAfterMs(error) === undefined || retryUntil === undefined) return;
                await durableQueue.saveRetryNotBefore(scope, retryUntil);
              },
            }),
        canSend: (flushOptions) => {
          if (this.#destroyed) return false;
          if (Date.now() < this.#retryGateAt()) {
            if (this.#isOnline() && this.#core.queueSize > 0) this.#armRetryTimer(flushOptions);
            return false;
          }
          return true;
        },
        onImmediateEvent: () => this.#scheduleUrgentFlush(),
        onBatchReady: () => this.#scheduleBatchFlush(),
        onTransportSuccess: () => {
          pendingServerCooldown = undefined;
          this.#resetRetry();
        },
        onTransportFailure: (error, flushOptions) => {
          this.#scheduleRetry(error, flushOptions);
          pendingServerCooldown =
            extractRetryAfterMs(error) === undefined ? undefined : this.#serverRetryNotBefore;
        },
      },
    );
    const lifecycleRuntime = createBrowserLifecycleRuntime();
    let lifecycle: SessionPageLifecycle | undefined;
    if (lifecycleRuntime !== undefined && options.lifecycle !== false) {
      const lifecycleOptions: SessionPageLifecycleOptions = {
        projectId: options.projectId,
        environment: options.environment,
        ...(options.lifecycle?.sessionTimeoutMs === undefined
          ? {}
          : { sessionTimeoutMs: options.lifecycle.sessionTimeoutMs }),
      };
      lifecycle = new SessionPageLifecycle(
        {
          capture: (input) => this.#core.capture(input),
          updateContext: (context) => this.#core.updateContext(context),
          beforeContextReset: () => this.#errorCapture.resetContext(),
          report: (error) => reportSafely(options.onError, error),
        },
        lifecycleRuntime,
        lifecycleOptions,
      );
    }
    this.#lifecycle = lifecycle;
    const errorOptions = options.errors === false ? {} : (options.errors ?? {});
    this.#errorCapture = new BrowserErrorCapture(
      {
        activity: () => this.#lifecycle?.touch(),
        capture: (input) => this.#core.capture(input),
        precheck: (input) => this.#core.precheck(input),
        snapshot: () => {
          const context = this.#core.getContext();
          return {
            timestamp: Date.now(),
            isolationGeneration: this.#isolation.generation,
            context: {
              ...(context.session === undefined ? {} : { session: context.session }),
              ...(context.user === undefined ? {} : { user: context.user }),
              ...(context.page === undefined ? {} : { page: context.page }),
              ...(context.device === undefined ? {} : { device: context.device }),
              ...(context.browser === undefined ? {} : { browser: context.browser }),
              ...(context.os === undefined ? {} : { os: context.os }),
              ...(context.trace === undefined ? {} : { trace: context.trace }),
              ...(context.tags === undefined ? {} : { tags: context.tags }),
            },
          };
        },
        report: (error) => reportSafely(options.onError, error),
      },
      options.errors === false ? undefined : createBrowserErrorRuntime(),
      errorOptions,
    );
    const interactionOptions = options.interactions === false ? {} : (options.interactions ?? {});
    this.#interactionCapture = new BrowserInteractionCapture(
      {
        activity: () => this.#lifecycle?.touch(),
        capture: (input) => this.#core.capture(input),
        report: (error) => reportSafely(options.onError, error),
      },
      options.interactions === false ? undefined : createBrowserInteractionRuntime(),
      interactionOptions,
    );
    const performanceOptions = options.performance === false ? {} : (options.performance ?? {});
    this.#performanceCapture = new BrowserPerformanceCapture(
      {
        capture: (input, navigationUrl, isolation?: CaptureIsolationMetadata) => {
          if (!this.#isolation.accepts(isolation)) return undefined;
          const context = this.#lifecycle?.contextForNavigationUrl(navigationUrl);
          if (
            navigationUrl !== undefined &&
            this.#lifecycle !== undefined &&
            context === undefined
          ) {
            return undefined;
          }
          return this.#core.capture({
            ...input,
            ...(context === undefined ? {} : { context }),
          });
        },
        report: (error) => reportSafely(options.onError, error),
      },
      options.performance === false ? undefined : createBrowserPerformanceRuntime(),
      performanceOptions,
    );
    const networkOptions = options.network === false ? {} : (options.network ?? {});
    this.#networkCapture = new BrowserNetworkCapture(
      {
        capture: (
          input,
          navigationUrl,
          captureOptions?: CaptureOptions,
          isolation?: CaptureIsolationMetadata,
        ) => {
          if (!this.#isolation.accepts(isolation)) return undefined;
          const context = this.#lifecycle?.contextForNavigationUrl(navigationUrl);
          if (
            navigationUrl !== undefined &&
            this.#lifecycle !== undefined &&
            context === undefined
          ) {
            return undefined;
          }
          return this.#core.capture(
            {
              ...input,
              ...(context === undefined ? {} : { context: { ...input.context, ...context } }),
            },
            captureOptions,
          );
        },
        generation: () => this.#isolation.generation,
        report: (error) => reportSafely(options.onError, error),
      },
      options.network === false ? undefined : createBrowserNetworkRuntime(),
      options.endpoint,
      networkOptions,
    );

    try {
      this.#lifecycle?.start();
      this.#errorCapture.start();
      this.#interactionCapture.start();
      this.#performanceCapture.start();
      this.#networkCapture.start();
      this.#startAutomaticFlush();
    } catch (error) {
      this.#networkCapture.stop();
      this.#performanceCapture.stop();
      this.#interactionCapture.stop();
      this.#errorCapture.stop();
      this.#lifecycle?.stop();
      throw error;
    }
  }

  track(name: string, properties: JSONObject = {}): string | undefined {
    if (this.#destroyed) return undefined;
    this.#lifecycle?.touch();
    return this.#core.track(name, properties);
  }

  identify(userId: string, traits: JSONObject = {}): string | undefined {
    if (this.#destroyed) return undefined;
    const identified = this.#identity.identify(userId, traits);
    if (identified === undefined) return undefined;
    this.#core.updateContext({ user: identified.context });
    this.#lifecycle?.touch();
    if (!identified.changed) return undefined;
    return this.#core.track('user_identified', identified.traits);
  }

  resetUser(): void {
    if (this.#destroyed) return;
    try {
      this.#errorCapture.resetContext();
      this.#isolation.reset();
      this.#core.updateContext({ user: this.#identity.reset() });
      this.#lifecycle?.reset();
    } catch (error) {
      reportSafely(this.#onError, error);
    }
  }

  flush(options?: FlushOptions): Promise<FlushResult> {
    if (this.#destroyed) return Promise.resolve({ sent: 0, remaining: 0 });
    if (Date.now() < this.#retryGateAt()) {
      if (this.#isOnline() && this.#core.queueSize > 0) this.#armRetryTimer(options);
      return Promise.resolve({ sent: 0, remaining: this.#core.queueSize });
    }
    if (options?.keepalive === true) {
      this.#errorCapture.resetContext();
      return this.#core.flush(options);
    }
    return this.#errorCapture.prepareFlush(false).then(() => this.#core.flush(options));
  }

  notifyRouteChange(): string | undefined {
    if (this.#destroyed) return undefined;
    return this.#lifecycle?.notifyRouteChange();
  }

  captureException(value: unknown, options?: CaptureExceptionOptions): string | undefined {
    if (this.#destroyed) return undefined;
    return this.#errorCapture.captureException(value, options);
  }

  getContext(): EventContext {
    return this.#core.getContext();
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#clearTimer('interval');
    this.#clearTimer('urgent');
    this.#clearTimer('batch');
    this.#clearTimer('retry');
    if (typeof window !== 'undefined')
      window.removeEventListener('pagehide', this.#pageHideListener);
    if (typeof window !== 'undefined') window.removeEventListener('online', this.#onlineListener);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.#visibilityChangeListener);
    }
    this.#networkCapture.stop();
    this.#performanceCapture.stop();
    this.#interactionCapture.stop();
    this.#errorCapture.stop();
    this.#lifecycle?.stop();
    if (client === this) client = undefined;
  }

  #startAutomaticFlush(): void {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    this.#flushTimer = globalThis.setInterval(() => this.#flushSafely(), DEFAULT_FLUSH_INTERVAL_MS);
    window.addEventListener('pagehide', this.#pageHideListener);
    window.addEventListener('online', this.#onlineListener);
    document.addEventListener('visibilitychange', this.#visibilityChangeListener);
  }

  #flushSafely(options?: FlushOptions): Promise<FlushResult> {
    if (this.#destroyed) return Promise.resolve({ sent: 0, remaining: 0 });
    if (options?.keepalive !== true && !this.#isOnline()) {
      return Promise.resolve({ sent: 0, remaining: this.#core.queueSize });
    }
    if (Date.now() < this.#retryGateAt()) {
      if (this.#isOnline() && this.#core.queueSize > 0) this.#armRetryTimer(options);
      return Promise.resolve({ sent: 0, remaining: this.#core.queueSize });
    }
    return this.flush(options).catch((error: unknown) => {
      reportSafely(this.#onError, error);
      return { sent: 0, remaining: this.#core.queueSize };
    });
  }

  #scheduleUrgentFlush(): void {
    if (this.#urgentFlushTimer !== undefined || this.#destroyed) return;
    this.#urgentFlushTimer = globalThis.setTimeout(() => {
      this.#urgentFlushTimer = undefined;
      void this.#flushSafely({ priority: 'immediate' });
    }, 100);
  }

  #scheduleBatchFlush(): void {
    if (this.#batchFlushTimer !== undefined || this.#destroyed) return;
    this.#batchFlushTimer = globalThis.setTimeout(() => {
      this.#batchFlushTimer = undefined;
      void this.#flushSafely({ priority: 'batch' });
    }, 100);
  }

  #retryGateAt(): number {
    return Math.max(this.#nextRetryAt, this.#serverRetryNotBefore);
  }

  #mergePendingRetryOptions(options: FlushOptions | undefined): void {
    if (options === undefined) return;
    const nextPriority =
      this.#pendingRetryOptions?.priority === 'immediate' || options.priority === 'immediate'
        ? 'immediate'
        : this.#pendingRetryOptions?.priority === 'batch' || options.priority === 'batch'
          ? 'batch'
          : undefined;
    this.#pendingRetryOptions = nextPriority === undefined ? {} : { priority: nextPriority };
  }

  #scheduleRetry(error: unknown, options: FlushOptions): void {
    if (this.#destroyed) return;
    const now = Date.now();
    const backoffDelayMs = this.#retryDelayMs;
    this.#retryDelayMs = Math.min(this.#retryDelayMs * 2, MAX_RETRY_BACKOFF_MS);
    const serverDelayMs = extractRetryAfterMs(error);
    const baseDelayMs =
      serverDelayMs !== undefined ? Math.max(backoffDelayMs, serverDelayMs) : backoffDelayMs;
    const jitterMs = computeRetryJitterMs(baseDelayMs);
    this.#nextRetryAt = Math.max(this.#nextRetryAt, now + baseDelayMs + jitterMs);
    if (serverDelayMs !== undefined) {
      this.#serverRetryNotBefore = Math.max(
        this.#serverRetryNotBefore,
        now + serverDelayMs + jitterMs,
      );
    }
    this.#mergePendingRetryOptions(options);
    if (!this.#isOnline() || this.#core.queueSize === 0) return;
    this.#clearTimer('retry');
    this.#armRetryTimer(this.#pendingRetryOptions);
  }

  #armRetryTimer(options?: FlushOptions): void {
    this.#mergePendingRetryOptions(options);
    if (this.#destroyed || !this.#isOnline() || this.#retryTimer !== undefined) return;
    const remainingMs = Math.max(0, this.#retryGateAt() - Date.now());
    const sliceMs = Math.min(remainingMs, MAX_RETRY_TIMER_SLICE_MS);
    this.#retryTimer = globalThis.setTimeout(() => {
      this.#retryTimer = undefined;
      if (this.#destroyed) return;
      this.#core.pruneExpired();
      if (this.#core.queueSize === 0) {
        this.#pendingRetryOptions = undefined;
        return;
      }
      if (Date.now() < this.#retryGateAt()) {
        this.#armRetryTimer(this.#pendingRetryOptions);
        return;
      }
      const retryOptions = this.#pendingRetryOptions ?? {};
      this.#nextRetryAt = 0;
      this.#serverRetryNotBefore = 0;
      this.#pendingRetryOptions = undefined;
      void this.#flushSafely(retryOptions).then((result) => {
        if (
          retryOptions.priority === 'immediate' &&
          result.remaining > 0 &&
          Date.now() >= this.#retryGateAt()
        ) {
          return this.#flushSafely();
        }
        return undefined;
      });
    }, sliceMs);
  }

  #resetRetry(): void {
    this.#clearTimer('retry');
    this.#retryDelayMs = INITIAL_RETRY_DELAY_MS;
    this.#nextRetryAt = 0;
    this.#serverRetryNotBefore = 0;
    this.#pendingRetryOptions = undefined;
  }

  #isOnline(): boolean {
    return typeof navigator === 'undefined' || navigator.onLine !== false;
  }

  #clearTimer(kind: 'interval' | 'urgent' | 'batch' | 'retry'): void {
    if (kind === 'interval' && this.#flushTimer !== undefined) {
      globalThis.clearInterval(this.#flushTimer);
      this.#flushTimer = undefined;
    } else if (kind === 'urgent' && this.#urgentFlushTimer !== undefined) {
      globalThis.clearTimeout(this.#urgentFlushTimer);
      this.#urgentFlushTimer = undefined;
    } else if (kind === 'batch' && this.#batchFlushTimer !== undefined) {
      globalThis.clearTimeout(this.#batchFlushTimer);
      this.#batchFlushTimer = undefined;
    } else if (kind === 'retry' && this.#retryTimer !== undefined) {
      globalThis.clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
  }
}

export function init(options: BrowserClientOptions): BrowserClientPublic | undefined {
  try {
    client?.destroy();
    client = new BrowserClient(options);
    return client;
  } catch (error) {
    client = undefined;
    if (!(error instanceof SpectroValidationError)) reportSafely(options?.onError, error);
    return undefined;
  }
}

export function track(name: string, properties: JSONObject = {}): string | undefined {
  if (!client) {
    return undefined;
  }
  return client.track(name, properties);
}

export function captureException(
  value: unknown,
  options?: CaptureExceptionOptions,
): string | undefined {
  return client?.captureException(value, options);
}

export function identify(userId: string, traits: JSONObject = {}): string | undefined {
  return client?.identify(userId, traits);
}

export function notifyRouteChange(): string | undefined {
  return client?.notifyRouteChange();
}

export function resetUser(): void {
  client?.resetUser();
}

export async function flush(options?: FlushOptions): Promise<FlushResult> {
  if (!client) {
    return { sent: 0, remaining: 0 };
  }
  return client.flush(options);
}

export function destroy(): void {
  client?.destroy();
}

export { FetchTransport, parseRetryAfterMs } from './transport.js';
export { IndexedDbEventOutbox } from './outbox.js';
export { DEFAULT_SESSION_TIMEOUT_MS } from './lifecycle.js';
export { MAX_USER_TRAITS_BYTES } from './identity.js';
export type { BrowserIdentityOptions } from './identity.js';
export type { CaptureOptions, DeliveryPriority, DurableEventQueue } from '@spectro/types';
export type { IndexedDbOutboxOptions } from './outbox.js';
export type { FlushOptions } from '@spectro/types';
export type {
  BrowserErrorOptions,
  CaptureExceptionOptions,
  ComponentSummaryInput,
} from './error.js';
export type { BrowserInteractionOptions } from './interaction.js';
export type { BrowserPerformanceOptions } from './performance.js';
export type { BrowserNetworkOptions } from './network.js';
export type { FetchTransportOptions } from './transport.js';
export type { JSONObject, SpectroClientOptions, SpectroClientPublic };
