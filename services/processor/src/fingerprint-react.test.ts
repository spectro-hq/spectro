import { describe, expect, it } from 'vitest';

import type { ErrorPayload } from '@spectro/protocol';

import { createErrorFingerprint, createSymbolicatedErrorFingerprint } from './fingerprint.js';

const base: ErrorPayload = {
  mechanism: 'manual',
  name: 'CheckoutError',
  message: 'Checkout failed',
  handled: true,
  stack: [
    {
      filename: 'https://app.example/assets/app.js',
      function: 'submitOrder',
      line: 12,
      column: 34,
      inApp: true,
    },
  ],
};

describe('React component summary fingerprint isolation', () => {
  it('keeps V1 and V2 byte-identical with absent or different component summaries', () => {
    const variants = [
      base,
      { ...base, componentStack: ['CheckoutForm', 'CheckoutPage'] },
      { ...base, componentStack: ['CompletelyDifferent'] },
    ];
    expect(new Set(variants.map(createErrorFingerprint)).size).toBe(1);

    const mapped = [
      {
        originalFilename: 'src/checkout.ts',
        originalFunction: 'submitOrder',
        originalLineno: 8,
        originalColno: 4,
        mapped: true,
      },
    ];
    expect(
      new Set(variants.map((payload) => createSymbolicatedErrorFingerprint(payload, mapped))).size,
    ).toBe(1);
  });
});
