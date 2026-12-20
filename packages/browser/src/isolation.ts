export interface CaptureIsolationMetadata {
  generation?: number;
  occurredAt?: number;
  initialNavigation?: boolean;
}

export class CaptureIsolation {
  readonly #clock: () => number;
  #generation = 0;
  #resetMonotonicAt: number | undefined;

  constructor(clock: () => number = monotonicNow) {
    this.#clock = clock;
  }

  get generation(): number {
    return this.#generation;
  }

  reset(): void {
    this.#generation += 1;
    this.#resetMonotonicAt = this.#clock();
  }

  accepts(metadata: CaptureIsolationMetadata | undefined): boolean {
    const resetAt = this.#resetMonotonicAt;
    if (resetAt === undefined) return true;
    if (metadata?.generation !== undefined && metadata.generation !== this.#generation) {
      return false;
    }
    if (metadata?.initialNavigation === true) return false;
    const occurredAt = metadata?.occurredAt;
    if (occurredAt === undefined || !Number.isFinite(occurredAt)) return false;
    if (metadata?.generation === this.#generation) return occurredAt >= resetAt;
    return occurredAt > resetAt;
  }
}

function monotonicNow(): number {
  try {
    const value = globalThis.performance?.now();
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}
