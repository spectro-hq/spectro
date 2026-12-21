export interface ProcessorEventLoopWorker {
  runOnce(expiresMs?: number): Promise<unknown>;
}

export interface ProcessorAlertLoopWorker {
  runOnce(): Promise<unknown>;
}

export type ProcessorLoopErrorCode = 'processor_iteration_failed' | 'alert_worker_iteration_failed';

function waitForDelay(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted || delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Runs ingestion and alert work independently and resolves only after both stop. */
export async function runProcessorServiceLoops(input: {
  readonly eventWorker: ProcessorEventLoopWorker;
  readonly alertWorker?: ProcessorAlertLoopWorker;
  readonly signal: AbortSignal;
  readonly onError: (code: ProcessorLoopErrorCode) => void;
  readonly alertIntervalMs?: number;
  readonly eventRetryDelayMs?: number;
}): Promise<void> {
  const alertIntervalMs = input.alertIntervalMs ?? 1_000;
  const eventRetryDelayMs = input.eventRetryDelayMs ?? 1_000;
  if (
    !Number.isFinite(alertIntervalMs) ||
    alertIntervalMs < 1 ||
    alertIntervalMs > 60_000 ||
    !Number.isFinite(eventRetryDelayMs) ||
    eventRetryDelayMs < 1 ||
    eventRetryDelayMs > 60_000
  ) {
    throw new Error('Processor loop delays are invalid.');
  }
  const report = (code: ProcessorLoopErrorCode): void => {
    try {
      input.onError(code);
    } catch {
      // Diagnostics cannot stop either processing loop.
    }
  };
  const eventLoop = async (): Promise<void> => {
    while (!input.signal.aborted) {
      let failed = false;
      try {
        // oxlint-disable-next-line no-await-in-loop -- durable admission is intentionally sequential per worker.
        await input.eventWorker.runOnce(1_000);
      } catch {
        failed = true;
        report('processor_iteration_failed');
      }
      if (failed) {
        // oxlint-disable-next-line no-await-in-loop -- persistent failures must not create a hot retry loop.
        await waitForDelay(input.signal, eventRetryDelayMs);
      }
    }
  };
  const alertLoop = async (): Promise<void> => {
    const worker = input.alertWorker;
    if (worker === undefined) return;
    while (!input.signal.aborted) {
      const startedAt = Date.now();
      try {
        // Alert delivery and threshold reads never block the independent event loop.
        // oxlint-disable-next-line no-await-in-loop -- iterations do not overlap within this worker.
        await worker.runOnce();
      } catch {
        report('alert_worker_iteration_failed');
      }
      const remaining = Math.max(0, alertIntervalMs - (Date.now() - startedAt));
      // Even an idle or failed iteration waits, preventing a busy alert loop.
      // oxlint-disable-next-line no-await-in-loop -- the next schedule follows completion plus bounded cadence.
      await waitForDelay(input.signal, remaining);
    }
  };
  // Shutdown waits for an in-flight outbound call and the current event pull;
  // it never abandons one loop just because the other has already stopped.
  await Promise.all([eventLoop(), alertLoop()]);
}
