import { serializedByteLength, type ErrorPayload, type StackFrame } from '@spectro/protocol';
import type { CaptureInput } from '@spectro/types';

export type CoordinatedErrorInput = CaptureInput<'error'> & {
  readonly isolationGeneration?: number;
};

export const ERROR_COORDINATION_MAX_AGE_MS = 25;
export const ERROR_COORDINATION_MAX_PENDING = 8;
export const ERROR_COORDINATION_MAX_PENDING_BYTES = 128 * 1024;
export const ERROR_COORDINATION_MAX_BOUNDARIES = 8;

export interface ErrorCoordinationRuntime {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(timer: unknown): void;
}

export interface ErrorCoordinatorHost {
  capture(input: CoordinatedErrorInput): string | undefined;
  report(error: unknown): void;
}

interface PendingRuntime {
  readonly input: CoordinatedErrorInput;
  readonly identityToken: number | undefined;
  readonly observedAt: number;
  readonly sequence: number;
  readonly epoch: number;
  readonly bytes: number;
}

interface AcceptedBoundary {
  readonly input: CoordinatedErrorInput;
  readonly identityToken: number | undefined;
  readonly observedAt: number;
  readonly epoch: number;
  remainingSuppressions: number;
}

const defaultRuntime: ErrorCoordinationRuntime = {
  now: () => {
    try {
      return globalThis.performance.now();
    } catch {
      return Date.now();
    }
  },
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (timer) => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export class BrowserErrorCoordinator {
  readonly #host: ErrorCoordinatorHost;
  readonly #runtime: ErrorCoordinationRuntime;
  readonly #pending: PendingRuntime[] = [];
  readonly #boundaries: AcceptedBoundary[] = [];
  readonly #timers = new Set<unknown>();
  readonly #flushWaiters = new Set<() => void>();
  #pendingBytes = 0;
  #sequence = 0;
  #epoch = 0;
  #epochActive = false;

  constructor(host: ErrorCoordinatorHost, runtime: ErrorCoordinationRuntime = defaultRuntime) {
    this.#host = host;
    this.#runtime = runtime;
  }

  get pendingCount(): number {
    return this.#pending.length;
  }

  observeRuntime(input: CoordinatedErrorInput, identityToken: number | undefined): void {
    try {
      this.#observeRuntime(input, identityToken);
    } catch (error) {
      this.failOpen();
      this.#capture(input);
      this.#report(error);
    }
  }

  acceptBoundary(
    input: CoordinatedErrorInput,
    identityToken: number | undefined,
    accepted: boolean,
  ): void {
    try {
      if (!accepted) {
        this.releaseAll();
        return;
      }
      this.#acceptBoundary(input, identityToken);
    } catch (error) {
      this.failOpen();
      this.#report(error);
    }
  }

  async waitForPending(): Promise<void> {
    try {
      this.#releaseExpired(this.#now());
    } catch (error) {
      this.failOpen();
      this.#report(error);
    }
    if (this.#pending.length === 0) return;
    await new Promise<void>((resolve) => this.#flushWaiters.add(resolve));
  }

  releaseAll(): void {
    const pending = this.#pending.splice(0);
    this.#pendingBytes = 0;
    this.#boundaries.length = 0;
    this.#clearTimers();
    this.#epochActive = false;
    this.#resolveFlushWaiters();
    for (const entry of pending) this.#capture(entry.input);
  }

  failOpen(): void {
    try {
      this.releaseAll();
    } catch (error) {
      this.#pending.length = 0;
      this.#boundaries.length = 0;
      this.#pendingBytes = 0;
      this.#clearTimers();
      this.#epochActive = false;
      this.#resolveFlushWaiters();
      this.#report(error);
    }
  }

  #observeRuntime(input: CoordinatedErrorInput, identityToken: number | undefined): void {
    const now = this.#now();
    this.#releaseExpired(now);
    this.#ensureEpoch(now);

    const matches = this.#boundaries.filter(
      (boundary) =>
        boundary.remainingSuppressions > 0 &&
        this.#compatible(boundary, input, now) &&
        exactMatch(boundary, input, identityToken),
    );
    if (matches.length === 1) {
      const boundary = matches[0];
      if (boundary !== undefined) boundary.remainingSuppressions -= 1;
      return;
    }

    const entry: PendingRuntime = {
      input: cloneInput(input),
      identityToken,
      observedAt: now,
      sequence: ++this.#sequence,
      epoch: this.#epoch,
      bytes: serializedByteLength(input),
    };
    this.#pending.push(entry);
    this.#pendingBytes += entry.bytes;
    this.#schedule(() => this.#releaseExpired(this.#now()), ERROR_COORDINATION_MAX_AGE_MS);

    while (
      this.#pending.length > ERROR_COORDINATION_MAX_PENDING ||
      this.#pendingBytes > ERROR_COORDINATION_MAX_PENDING_BYTES
    ) {
      const oldest = this.#pending.shift();
      if (oldest === undefined) break;
      this.#pendingBytes -= oldest.bytes;
      this.#capture(oldest.input);
    }
    if (this.#pending.length === 0) this.#resolveFlushWaiters();
  }

  #acceptBoundary(input: CoordinatedErrorInput, identityToken: number | undefined): void {
    const now = this.#now();
    this.#releaseExpired(now);
    this.#ensureEpoch(now);
    const boundary: AcceptedBoundary = {
      input: cloneInput(input),
      identityToken,
      observedAt: now,
      epoch: this.#epoch,
      remainingSuppressions: 2,
    };

    const matchingSuffix: PendingRuntime[] = [];
    for (let index = this.#pending.length - 1; index >= 0; index -= 1) {
      const candidate = this.#pending[index];
      if (
        candidate === undefined ||
        !this.#compatible(candidate, input, now) ||
        !exactMatch(candidate, input, identityToken)
      ) {
        break;
      }
      matchingSuffix.unshift(candidate);
    }

    const suppressed = new Set<PendingRuntime>();
    const [firstPending, secondPending] = this.#pending;
    if (matchingSuffix.length > 0) {
      for (const candidate of matchingSuffix.slice(-boundary.remainingSuppressions)) {
        suppressed.add(candidate);
      }
      boundary.remainingSuppressions -= suppressed.size;
    } else if (
      boundary.remainingSuppressions === 2 &&
      this.#pending.length === 2 &&
      firstPending !== undefined &&
      secondPending !== undefined &&
      this.#compatible(firstPending, input, now) &&
      this.#compatible(secondPending, input, now) &&
      guardedReplayMatch(firstPending, secondPending, input)
    ) {
      suppressed.add(firstPending);
      suppressed.add(secondPending);
      boundary.remainingSuppressions = 0;
    }

    const pending = this.#pending.splice(0);
    this.#pendingBytes = 0;
    for (const candidate of pending) {
      if (!suppressed.has(candidate)) this.#capture(candidate.input);
    }

    this.#boundaries.push(boundary);
    while (this.#boundaries.length > ERROR_COORDINATION_MAX_BOUNDARIES) this.#boundaries.shift();
    this.#resolveFlushWaiters();
  }

  #compatible(
    record: {
      readonly input: CoordinatedErrorInput;
      readonly observedAt: number;
      readonly epoch: number;
    },
    input: CoordinatedErrorInput,
    now: number,
  ): boolean {
    if (record.epoch !== this.#epoch || now - record.observedAt > ERROR_COORDINATION_MAX_AGE_MS) {
      return false;
    }
    const left = record.input;
    return (
      left.context?.session?.id === input.context?.session?.id &&
      left.context?.page?.id === input.context?.page?.id &&
      isolationGeneration(left) === isolationGeneration(input)
    );
  }

  #ensureEpoch(now: number): void {
    if (this.#epochActive) return;
    this.#epochActive = true;
    this.#epoch += 1;
    this.#schedule(() => this.releaseAll(), 0);
    this.#schedule(() => this.#releaseExpired(this.#now()), ERROR_COORDINATION_MAX_AGE_MS);
    void now;
  }

  #releaseExpired(now: number): void {
    const expiredBoundaries = this.#boundaries.filter(
      (boundary) =>
        boundary.epoch !== this.#epoch || now - boundary.observedAt > ERROR_COORDINATION_MAX_AGE_MS,
    );
    if (expiredBoundaries.length > 0) {
      for (const boundary of expiredBoundaries) {
        const index = this.#boundaries.indexOf(boundary);
        if (index >= 0) this.#boundaries.splice(index, 1);
      }
    }

    const expired = this.#pending.filter(
      (candidate) =>
        candidate.epoch !== this.#epoch ||
        now - candidate.observedAt > ERROR_COORDINATION_MAX_AGE_MS,
    );
    for (const candidate of expired) {
      const index = this.#pending.indexOf(candidate);
      if (index >= 0) this.#pending.splice(index, 1);
      this.#pendingBytes -= candidate.bytes;
    }
    for (const candidate of expired) {
      this.#capture(candidate.input);
    }
    if (
      (expired.length > 0 || expiredBoundaries.length > 0) &&
      this.#pending.length === 0 &&
      this.#boundaries.length === 0
    ) {
      this.#clearTimers();
      this.#epochActive = false;
    }
    if (this.#pending.length === 0) this.#resolveFlushWaiters();
  }

  #capture(input: CoordinatedErrorInput): void {
    try {
      this.#host.capture(input);
    } catch (error) {
      this.#report(error);
    }
  }

  #report(error: unknown): void {
    try {
      this.#host.report(error);
    } catch {
      // Coordinator failures and customer error hooks stay inside the SDK.
    }
  }

  #schedule(callback: () => void, delayMs: number): void {
    const timer = this.#runtime.setTimeout(() => {
      this.#timers.delete(timer);
      try {
        callback();
      } catch (error) {
        this.failOpen();
        this.#report(error);
      }
    }, delayMs);
    this.#timers.add(timer);
  }

  #clearTimers(): void {
    for (const timer of this.#timers) {
      try {
        this.#runtime.clearTimeout(timer);
      } catch (error) {
        this.#report(error);
      }
    }
    this.#timers.clear();
  }

  #resolveFlushWaiters(): void {
    for (const resolve of this.#flushWaiters) resolve();
    this.#flushWaiters.clear();
  }

  #now(): number {
    const value = this.#runtime.now();
    return Number.isFinite(value) && value >= 0 ? value : 0;
  }
}

function isolationGeneration(input: CoordinatedErrorInput): number | undefined {
  return input.isolationGeneration;
}

function cloneInput(input: CoordinatedErrorInput): CoordinatedErrorInput {
  return JSON.parse(JSON.stringify(input)) as CoordinatedErrorInput;
}

function exactMatch(
  candidate: { readonly input: CoordinatedErrorInput; readonly identityToken: number | undefined },
  input: CoordinatedErrorInput,
  identityToken: number | undefined,
): boolean {
  if (candidate.identityToken !== undefined && candidate.identityToken === identityToken)
    return true;
  return fullStackMatch(candidate.input.payload, input.payload);
}

function fullStackMatch(left: ErrorPayload, right: ErrorPayload): boolean {
  return (
    left.name === right.name &&
    left.message === right.message &&
    left.stack !== undefined &&
    right.stack !== undefined &&
    left.stack.length > 0 &&
    framesEqual(left.stack, right.stack)
  );
}

function framesEqual(left: readonly StackFrame[], right: readonly StackFrame[]): boolean {
  return (
    left.length === right.length &&
    left.every((frame, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        frame.filename === other.filename &&
        frame.function === other.function &&
        frame.line === other.line &&
        frame.column === other.column &&
        frame.inApp === other.inApp
      );
    })
  );
}

function guardedReplayMatch(
  first: PendingRuntime | undefined,
  second: PendingRuntime | undefined,
  boundary: CoordinatedErrorInput,
): boolean {
  if (first === undefined || second === undefined) return false;
  const firstPayload = first.input.payload;
  const secondPayload = second.input.payload;
  const boundaryPayload = boundary.payload;
  const global = firstPayload.stack;
  const boundaryStack = boundaryPayload.stack;
  if (
    global === undefined ||
    secondPayload.stack === undefined ||
    boundaryStack === undefined ||
    firstPayload.name !== boundaryPayload.name ||
    secondPayload.name !== boundaryPayload.name ||
    firstPayload.message !== boundaryPayload.message ||
    secondPayload.message !== boundaryPayload.message ||
    !framesEqual(global, secondPayload.stack) ||
    global.length !== 10 ||
    boundaryStack.length !== 10
  ) {
    return false;
  }

  for (let index = 0; index < 4; index += 1) {
    const globalFrame = global[index];
    const boundaryFrame = boundaryStack[index];
    if (
      globalFrame === undefined ||
      boundaryFrame === undefined ||
      !framesEqual([globalFrame], [boundaryFrame])
    ) {
      return false;
    }
  }
  if (!functionAt(global, 1, 'renderWithHooks')) return false;
  if (!functionAt(global, 2, 'mountIndeterminateComponent')) return false;
  if (!functionAt(global, 3, 'beginWork')) return false;
  if (!functionAt(global, 4, 'HTMLUnknownElement.callCallback2')) return false;
  if (!functionAt(global, 5, 'Object.invokeGuardedCallbackDev')) return false;
  if (!functionAt(global, 6, 'invokeGuardedCallback')) return false;

  const globalAnchor = global[7];
  const boundaryAnchor = boundaryStack[4];
  if (
    globalAnchor?.function !== 'beginWork$1' ||
    boundaryAnchor?.function !== 'beginWork$1' ||
    globalAnchor.filename === undefined ||
    globalAnchor.filename.length === 0 ||
    globalAnchor.filename !== boundaryAnchor.filename ||
    globalAnchor.inApp !== boundaryAnchor.inApp
  ) {
    return false;
  }
  if (!exactFrameWithFunction(global[8], boundaryStack[5], 'performUnitOfWork')) return false;
  if (!exactFrameWithFunction(global[9], boundaryStack[6], 'workLoopSync')) return false;
  return (
    functionAt(boundaryStack, 7, 'renderRootSync') &&
    functionAt(boundaryStack, 8, 'recoverFromConcurrentError') &&
    functionAt(boundaryStack, 9, 'performConcurrentWorkOnRoot')
  );
}

function exactFrameWithFunction(
  left: StackFrame | undefined,
  right: StackFrame | undefined,
  functionName: string,
): boolean {
  if (left === undefined || right === undefined || left.function !== functionName) return false;
  return framesEqual([left], [right]);
}

function functionAt(frames: readonly StackFrame[], index: number, functionName: string): boolean {
  return frames[index]?.function === functionName;
}
