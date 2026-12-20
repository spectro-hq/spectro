import { describe, expect, it } from 'vitest';

import { CaptureIsolation } from '../src/isolation.js';

describe('CaptureIsolation', () => {
  it('uses both generation and a monotonic reset watermark', () => {
    const isolation = new CaptureIsolation(() => 100);
    const previousGeneration = isolation.generation;
    expect(isolation.accepts(undefined)).toBe(true);

    isolation.reset();

    expect(isolation.accepts({ generation: previousGeneration, occurredAt: 100 })).toBe(false);
    expect(isolation.accepts({ generation: isolation.generation, occurredAt: 100 })).toBe(true);
    expect(isolation.accepts({ occurredAt: 100 })).toBe(false);
    expect(isolation.accepts({ occurredAt: 101 })).toBe(true);
  });

  it('fails closed for initial-navigation and unknown-time callbacks after reset', () => {
    const isolation = new CaptureIsolation(() => 100);
    isolation.reset();

    expect(isolation.accepts({ initialNavigation: true, occurredAt: 200 })).toBe(false);
    expect(isolation.accepts({})).toBe(false);
    expect(isolation.accepts({ occurredAt: Number.NaN })).toBe(false);
  });
});
