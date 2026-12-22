import { describe, expect, it } from 'vitest';

import invalidComponentEvent from './fixtures/react-component-stack.invalid.json' with { type: 'json' };
import validComponentEvent from './fixtures/react-component-stack.valid.json' with { type: 'json' };

import { serializedByteLength, validateEnvelope, validateEvent } from '../src/index.js';

const base = validComponentEvent;

function withComponentStack(componentStack: unknown): unknown {
  return { ...base, payload: { ...base.payload, componentStack } };
}

describe('React component summaries in error V1', () => {
  it('accepts absent, ordered, repeated, and bounded identifiers without changing versions', () => {
    expect(validateEvent(base)).toEqual({ success: true, data: base });
    const { componentStack: _componentStack, ...legacyPayload } = base.payload;
    expect(validateEvent({ ...base, payload: legacyPayload }).success).toBe(true);
    expect(base.version).toBe(1);
    expect(base.payload.componentStack[4]).toHaveLength(48);
    expect(
      validateEvent(withComponentStack(Array.from({ length: 16 }, () => 'Panel'))).success,
    ).toBe(true);
  });

  it('rejects malformed arrays, names, locations, markup, Unicode, and sibling fields', () => {
    const invalid = [
      [],
      Array.from({ length: 17 }, () => 'Panel'),
      [''],
      ['A'.repeat(49)],
      [null],
      [{}],
      [[]],
      [1],
      ['Checkout Form'],
      ['Checkout/Form'],
      ['Checkout:Form'],
      ['Checkout(Form)'],
      ['Checkout@Form'],
      ['https://app.example/Checkout'],
      ['CheckoutForm (app.js:1:2)'],
      ['<CheckoutForm>'],
      ['结账'],
      ['Checkout\u0000Form'],
      ['CheckoutForm\n'],
      ['CheckoutForm\r'],
      ['CheckoutForm\u2028'],
      ['CheckoutForm\u2029'],
    ];
    for (const componentStack of invalid) {
      expect(validateEvent(withComponentStack(componentStack)).success).toBe(false);
    }
    expect(
      validateEvent({ ...base, payload: { ...base.payload, components: ['CheckoutForm'] } })
        .success,
    ).toBe(false);
    expect(validateEvent(invalidComponentEvent).success).toBe(false);
  });

  it('rejects an oversized event and rejects the complete envelope atomically', () => {
    const oversized = {
      ...base,
      payload: { ...base.payload, message: 'x'.repeat(64 * 1024) },
    };
    expect(serializedByteLength(oversized)).toBeGreaterThan(64 * 1024);
    expect(validateEvent(oversized).success).toBe(false);
    expect(
      validateEnvelope({
        version: 1,
        sentAt: base.timestamp,
        items: [
          { type: 'event', payload: base },
          { type: 'event', payload: withComponentStack(['<script>']) },
        ],
      }).success,
    ).toBe(false);
  });
});
