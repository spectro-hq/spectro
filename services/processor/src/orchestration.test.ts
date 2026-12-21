import { describe, expect, it, vi } from 'vitest';

import { runProcessorServiceLoops } from './orchestration.js';

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('runProcessorServiceLoops', () => {
  it('continues event processing during blocked outbound work and waits for both loops on shutdown', async () => {
    const controller = new AbortController();
    const alertStarted = deferred();
    const releaseAlert = deferred();
    const processedTwice = deferred();
    let processed = 0;
    let settled = false;
    const running = runProcessorServiceLoops({
      eventWorker: {
        runOnce: async () => {
          processed += 1;
          if (processed === 2) processedTwice.resolve();
          await new Promise((resolve) => setTimeout(resolve, 2));
        },
      },
      alertWorker: {
        runOnce: () => {
          alertStarted.resolve();
          return releaseAlert.promise;
        },
      },
      signal: controller.signal,
      onError: () => undefined,
      alertIntervalMs: 5,
    }).then(() => {
      settled = true;
    });

    await alertStarted.promise;
    await processedTwice.promise;
    expect(processed).toBeGreaterThanOrEqual(2);
    expect(settled).toBe(false);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    releaseAlert.resolve();
    await running;
    expect(settled).toBe(true);
  });

  it('uses a bounded completion-plus-cadence schedule instead of a busy alert loop', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let alerts = 0;
      let events = 0;
      const running = runProcessorServiceLoops({
        eventWorker: {
          runOnce: () =>
            new Promise((resolve) => {
              setTimeout(() => {
                events += 1;
                resolve(undefined);
              }, 1_000);
            }),
        },
        alertWorker: {
          runOnce: async () => {
            alerts += 1;
          },
        },
        signal: controller.signal,
        onError: () => undefined,
        alertIntervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(alerts).toBe(1);
      expect(events).toBe(0);
      await vi.advanceTimersByTimeAsync(999);
      expect(alerts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(alerts).toBe(2);
      expect(events).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(alerts).toBe(3);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1_000);
      await running;
      expect(alerts).toBe(3);
      expect(events).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
