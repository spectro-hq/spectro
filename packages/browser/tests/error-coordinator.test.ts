import { describe, expect, it } from 'vitest';

import type { ErrorPayload, StackFrame } from '@spectro/protocol';
import type { CaptureInput } from '@spectro/types';

import {
  BrowserErrorCoordinator,
  type CoordinatedErrorInput,
  type ErrorCoordinationRuntime,
} from '../src/error-coordinator.js';

class FakeCoordinationRuntime implements ErrorCoordinationRuntime {
  current = 0;
  #nextTimer = 0;
  readonly timers = new Map<number, { callback: () => void; at: number; delay: number }>();

  now(): number {
    return this.current;
  }

  setTimeout(callback: () => void, delayMs: number): number {
    const id = ++this.#nextTimer;
    this.timers.set(id, { callback, at: this.current + delayMs, delay: delayMs });
    return id;
  }

  clearTimeout(timer: unknown): void {
    this.timers.delete(timer as number);
  }

  runNext(): void {
    // oxlint-disable-next-line unicorn/no-array-sort -- the repository's ES2022 library has no toSorted.
    const next = [...this.timers.entries()].sort(
      (left, right) => left[1].at - right[1].at || left[0] - right[0],
    )[0];
    if (next === undefined) return;
    this.timers.delete(next[0]);
    this.current = Math.max(this.current, next[1].at);
    next[1].callback();
  }

  closeEpoch(): void {
    const close = [...this.timers.entries()].find(([, timer]) => timer.delay === 0);
    if (close === undefined) throw new Error('Missing zero-delay epoch close');
    this.timers.delete(close[0]);
    close[1].callback();
  }
}

function input(
  payload: ErrorPayload,
  context: { session?: string; page?: string; generation?: number } = {},
): CoordinatedErrorInput {
  return {
    type: 'error',
    name: payload.mechanism === 'runtime' ? 'runtime_error' : 'manual_error',
    timestamp: 1_789_368_123_456,
    context: {
      session: { id: context.session ?? 'ses_test', startedAt: 1_789_368_100_000 },
      page: {
        id: context.page ?? 'page_test',
        url: 'https://app.example/checkout',
        path: '/checkout',
      },
    },
    payload,
    isolationGeneration: context.generation ?? 0,
  };
}

function runtimePayload(stack?: StackFrame[], overrides: Partial<ErrorPayload> = {}): ErrorPayload {
  return {
    mechanism: 'runtime',
    name: 'CheckoutError',
    message: 'Checkout failed',
    handled: false,
    ...(stack === undefined ? {} : { stack }),
    ...overrides,
  };
}

function manual(stack?: StackFrame[], overrides: Partial<ErrorPayload> = {}): ErrorPayload {
  return { ...runtimePayload(stack, overrides), mechanism: 'manual', handled: true };
}

function frame(
  functionName: string,
  line: number,
  filename = 'https://app.example/app.js',
): StackFrame {
  return { function: functionName, filename, line, column: line + 1, inApp: true };
}

function guardedStacks(): { global: StackFrame[]; boundary: StackFrame[] } {
  const global = [
    frame('throwError', 1),
    frame('renderWithHooks', 2),
    frame('mountIndeterminateComponent', 3),
    frame('beginWork', 4),
    frame('HTMLUnknownElement.callCallback2', 5),
    frame('Object.invokeGuardedCallbackDev', 6),
    frame('invokeGuardedCallback', 7),
    frame('beginWork$1', 8),
    frame('performUnitOfWork', 9),
    frame('workLoopSync', 10),
  ];
  const boundary = [
    global[0] as StackFrame,
    global[1] as StackFrame,
    global[2] as StackFrame,
    global[3] as StackFrame,
    frame('beginWork$1', 80),
    global[8] as StackFrame,
    global[9] as StackFrame,
    frame('renderRootSync', 11),
    frame('recoverFromConcurrentError', 12),
    frame('performConcurrentWorkOnRoot', 13),
  ];
  return { global, boundary };
}

function createHarness() {
  const runtime = new FakeCoordinationRuntime();
  const captured: CaptureInput<'error'>[] = [];
  const reported: unknown[] = [];
  const coordinator = new BrowserErrorCoordinator(
    {
      capture(event) {
        captured.push(event);
        return `event_${captured.length}`;
      },
      report(error) {
        reported.push(error);
      },
    },
    runtime,
  );
  return { captured, coordinator, reported, runtime };
}

describe('BrowserErrorCoordinator exact identity and stack paths', () => {
  it('suppresses two runtime-first shared-identity observations for one accepted boundary', () => {
    const harness = createHarness();
    const event = input(runtimePayload([frame('throwError', 1)]));
    harness.coordinator.observeRuntime(event, 7);
    harness.coordinator.observeRuntime(event, 7);
    harness.coordinator.acceptBoundary(input(manual(event.payload.stack)), 7, true);
    expect(harness.captured).toEqual([]);
    harness.runtime.closeEpoch();
    expect(harness.captured).toEqual([]);
  });

  it('matches distinct objects by every normalized frame in both orders', () => {
    const runtimeFirst = createHarness();
    const stack = [frame('throwError', 1), frame('render', 2)];
    runtimeFirst.coordinator.observeRuntime(input(runtimePayload(stack)), 1);
    runtimeFirst.coordinator.acceptBoundary(
      input(manual(stack, { fingerprint: ['different'], componentStack: ['Trusted'] })),
      2,
      true,
    );
    expect(runtimeFirst.captured).toEqual([]);

    const boundaryFirst = createHarness();
    boundaryFirst.coordinator.acceptBoundary(input(manual(stack)), 3, true);
    boundaryFirst.coordinator.observeRuntime(
      input(runtimePayload(stack, { fingerprint: ['unrelated'] })),
      4,
    );
    expect(boundaryFirst.captured).toEqual([]);
  });

  it('does not match missing, changed, reordered, or truncated stacks', () => {
    for (const boundaryStack of [
      undefined,
      [frame('throwError', 2)],
      [frame('other', 1)],
      [frame('throwError', 1), frame('extra', 2)],
    ]) {
      const harness = createHarness();
      harness.coordinator.observeRuntime(input(runtimePayload([frame('throwError', 1)])), 1);
      harness.coordinator.acceptBoundary(input(manual(boundaryStack)), 2, true);
      expect(harness.captured).toHaveLength(1);
    }
  });

  it('requires an accepted boundary and releases dropped-boundary candidates', () => {
    const harness = createHarness();
    harness.coordinator.observeRuntime(input(runtimePayload([frame('throwError', 1)])), 1);
    harness.coordinator.acceptBoundary(input(manual([frame('throwError', 1)])), 1, false);
    expect(harness.captured.map((event) => event.name)).toEqual(['runtime_error']);
    harness.coordinator.observeRuntime(input(runtimePayload([frame('throwError', 1)])), 1);
    harness.runtime.closeEpoch();
    expect(harness.captured).toHaveLength(2);
  });

  it('keeps ordinary unbounded global duplicates and unrelated same-turn errors', () => {
    const harness = createHarness();
    harness.coordinator.observeRuntime(input(runtimePayload([frame('first', 1)])), 1);
    harness.coordinator.observeRuntime(input(runtimePayload([frame('first', 1)])), 1);
    harness.coordinator.observeRuntime(input(runtimePayload([frame('unrelated', 9)])), 3);
    harness.runtime.closeEpoch();
    expect(harness.captured).toHaveLength(3);
  });

  it('denies ambiguous active boundary records', () => {
    const harness = createHarness();
    const stack = [frame('throwError', 1)];
    harness.coordinator.acceptBoundary(input(manual(stack)), 1, true);
    harness.coordinator.acceptBoundary(input(manual(stack)), 2, true);
    harness.coordinator.observeRuntime(input(runtimePayload(stack)), 3);
    expect(harness.captured).toHaveLength(1);
    harness.coordinator.acceptBoundary(input(manual(stack)), 4, true);
    expect(harness.captured).toHaveLength(1);
    harness.runtime.closeEpoch();
    expect(harness.captured).toHaveLength(1);
  });

  it('shares one two-event budget across boundary-first and runtime-first phases', () => {
    const boundaryFirst = createHarness();
    const stack = [frame('throwError', 1)];
    boundaryFirst.coordinator.acceptBoundary(input(manual(stack)), 1, true);
    boundaryFirst.coordinator.observeRuntime(input(runtimePayload(stack)), 2);
    boundaryFirst.coordinator.observeRuntime(input(runtimePayload(stack)), 3);
    boundaryFirst.coordinator.observeRuntime(input(runtimePayload(stack)), 4);
    boundaryFirst.runtime.closeEpoch();
    expect(boundaryFirst.captured).toHaveLength(1);

    const runtimeFirst = createHarness();
    runtimeFirst.coordinator.observeRuntime(input(runtimePayload(stack)), 1);
    runtimeFirst.coordinator.observeRuntime(input(runtimePayload(stack)), 2);
    runtimeFirst.coordinator.acceptBoundary(input(manual(stack)), 3, true);
    runtimeFirst.coordinator.observeRuntime(input(runtimePayload(stack)), 4);
    runtimeFirst.runtime.closeEpoch();
    expect(runtimeFirst.captured).toHaveLength(1);
  });

  it('isolates sessions, pages, generations, and expired object identity', () => {
    for (const context of [{ session: 'ses_other' }, { page: 'page_other' }, { generation: 1 }]) {
      const harness = createHarness();
      const stack = [frame('throwError', 1)];
      harness.coordinator.acceptBoundary(input(manual(stack)), 1, true);
      harness.coordinator.observeRuntime(input(runtimePayload(stack), context), 1);
      harness.runtime.closeEpoch();
      expect(harness.captured).toHaveLength(1);
    }

    const expired = createHarness();
    const stack = [frame('throwError', 1)];
    expired.coordinator.acceptBoundary(input(manual(stack)), 1, true);
    expired.runtime.current = 26;
    expired.coordinator.observeRuntime(input(runtimePayload(stack)), 1);
    expect(expired.captured).toEqual([]);
    expired.runtime.closeEpoch();
    expect(expired.captured).toHaveLength(1);
  });

  it('releases capacity pressure and keeps observation-time data intact', () => {
    const harness = createHarness();
    for (let index = 0; index < 9; index += 1) {
      harness.coordinator.observeRuntime(
        input(runtimePayload([frame('throwError', index)])),
        index + 1,
      );
    }
    expect(harness.captured).toHaveLength(1);
    expect(harness.captured[0]?.timestamp).toBe(1_789_368_123_456);
    expect(harness.coordinator.pendingCount).toBe(8);
    harness.coordinator.releaseAll();
    expect(harness.captured).toHaveLength(9);
  });

  it('bounds timers independently of runtime burst size', () => {
    const harness = createHarness();
    for (let index = 0; index < 10_000; index += 1) {
      harness.coordinator.observeRuntime(
        input(runtimePayload([frame('throwError', 1)])),
        index + 1,
      );
    }
    expect(harness.runtime.timers.size).toBe(2);
    expect(harness.captured).toHaveLength(9_992);
    expect(harness.coordinator.pendingCount).toBe(8);
    harness.runtime.closeEpoch();
    expect(harness.captured).toHaveLength(10_000);
  });

  it('waits for scheduled release on ordinary flush and releases synchronously on reset', async () => {
    const harness = createHarness();
    harness.coordinator.observeRuntime(input(runtimePayload([frame('throwError', 1)])), 1);
    let completed = false;
    const waiting = harness.coordinator.waitForPending().then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    harness.runtime.closeEpoch();
    await waiting;
    expect(completed).toBe(true);

    harness.coordinator.observeRuntime(input(runtimePayload([frame('throwError', 2)])), 2);
    harness.coordinator.releaseAll();
    expect(harness.captured).toHaveLength(2);
  });
});

describe('BrowserErrorCoordinator exact React 18 guarded replay', () => {
  it('recognizes only the complete indexed ten-frame signature', () => {
    const harness = createHarness();
    const { global, boundary } = guardedStacks();
    expect(global[7]).not.toEqual(boundary[4]);
    expect(global[7]?.filename).toBe(boundary[4]?.filename);
    harness.coordinator.observeRuntime(input(runtimePayload(global)), 1);
    harness.coordinator.observeRuntime(input(runtimePayload(global)), 2);
    harness.coordinator.acceptBoundary(input(manual(boundary)), 3, true);
    expect(harness.captured).toEqual([]);
    harness.coordinator.observeRuntime(input(runtimePayload(global)), 4);
    harness.runtime.closeEpoch();
    expect(harness.captured).toHaveLength(1);
  });

  it('fails open for missing, additional, nonidentical, or boundary-first globals', () => {
    const { global, boundary } = guardedStacks();
    for (const count of [1, 3]) {
      const harness = createHarness();
      for (let index = 0; index < count; index += 1) {
        harness.coordinator.observeRuntime(input(runtimePayload(global)), index + 1);
      }
      harness.coordinator.acceptBoundary(input(manual(boundary)), 4, true);
      expect(harness.captured).toHaveLength(count);
    }

    const nonidentical = createHarness();
    nonidentical.coordinator.observeRuntime(input(runtimePayload(global)), 1);
    nonidentical.coordinator.observeRuntime(
      input(
        runtimePayload(
          global.map((item, index) => (index === 6 ? frame('invokeGuardedCallback', 70) : item)),
        ),
      ),
      2,
    );
    nonidentical.coordinator.acceptBoundary(input(manual(boundary)), 3, true);
    expect(nonidentical.captured).toHaveLength(2);

    const boundaryFirst = createHarness();
    boundaryFirst.coordinator.acceptBoundary(input(manual(boundary)), 1, true);
    boundaryFirst.coordinator.observeRuntime(input(runtimePayload(global)), 2);
    boundaryFirst.coordinator.observeRuntime(input(runtimePayload(global)), 3);
    boundaryFirst.runtime.closeEpoch();
    expect(boundaryFirst.captured).toHaveLength(2);
  });

  it('fails open for every changed anchor, guarded function, tail, length, or filename', () => {
    const original = guardedStacks();
    const mutations: Array<() => { global: StackFrame[]; boundary: StackFrame[] }> = [
      () => ({
        global: original.global.map((item, index) => (index === 1 ? frame('minified', 2) : item)),
        boundary: original.boundary,
      }),
      () => ({
        global: original.global.map((item, index) => (index === 4 ? frame('guarded', 5) : item)),
        boundary: original.boundary,
      }),
      () => ({
        global: original.global.map((item, index) =>
          index === 7 ? (({ filename: _filename, ...rest }) => rest)(item) : item,
        ),
        boundary: original.boundary,
      }),
      () => ({ global: original.global.slice(0, 9), boundary: original.boundary }),
      () => ({
        global: original.global,
        boundary: original.boundary.map((item, index) =>
          index === 8 ? frame('differentTail', 12) : item,
        ),
      }),
      () => ({
        global: original.global.map((item, index) =>
          index === 9 ? frame('workLoopSync', 100) : item,
        ),
        boundary: original.boundary,
      }),
    ];
    for (const mutate of mutations) {
      const harness = createHarness();
      const { global, boundary } = mutate();
      harness.coordinator.observeRuntime(input(runtimePayload(global)), 1);
      harness.coordinator.observeRuntime(input(runtimePayload(global)), 2);
      harness.coordinator.acceptBoundary(input(manual(boundary)), 3, true);
      expect(harness.captured).toHaveLength(2);
    }
  });
});
