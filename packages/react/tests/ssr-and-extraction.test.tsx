import { describe, expect, it, vi } from 'vitest';

import { SpectroProvider, monitorProps, useSpectroIdentity, useTrack } from '../src/index.js';
import { extractAllowedComponentStack } from '../src/error-boundary.js';
import { renderToString } from 'react-dom/server';

function HookProbe(): null {
  const track = useTrack();
  useSpectroIdentity({ userId: 'server_user' });
  expect(track('must_not_render_capture')).toBeUndefined();
  return null;
}

describe('React adapter SSR and pure helpers', () => {
  it('imports and renders without browser globals, effects, or render telemetry', () => {
    expect(typeof window).toBe('undefined');
    expect(
      renderToString(
        <SpectroProvider>
          <HookProbe />
        </SpectroProvider>,
      ),
    ).toBe('');
  });

  it('extracts only bounded exact-allowlisted component identifiers', () => {
    const canaries = [
      '    at CheckoutForm (https://user:secret@app.example/app.js:1:2)',
      '    at DynamicPrivateName (https://app.example/app.js:3:4)',
      '    at div',
      '    at Checkout Form',
      '    at <CheckoutPage>',
      '    at CheckoutPage',
      '    at CheckoutForm',
    ].join('\n');
    expect(extractAllowedComponentStack(canaries, ['CheckoutForm', 'CheckoutPage'])).toEqual([
      'CheckoutForm',
      'CheckoutPage',
      'CheckoutForm',
    ]);
    expect(extractAllowedComponentStack(canaries, [])).toEqual([]);
    expect(extractAllowedComponentStack(canaries, undefined)).toEqual([]);
    expect(
      extractAllowedComponentStack(
        '    at NotTrusted',
        Object.assign(['Trusted'], {
          filter: () => ['NotTrusted'],
        }),
      ),
    ).toEqual([]);
    for (const terminator of ['\n', '\r', '\u2028', '\u2029']) {
      expect(
        extractAllowedComponentStack(`    at CheckoutForm${terminator}`, [
          `CheckoutForm${terminator}`,
        ]),
      ).toEqual([]);
    }
    expect(JSON.stringify(extractAllowedComponentStack(canaries, ['CheckoutForm']))).not.toMatch(
      /secret|app\.example|DynamicPrivateName|div/u,
    );
  });

  it('honors the 16 KiB prefix and 16-name limit', () => {
    const lines = Array.from({ length: 20 }, () => '    at CheckoutForm').join('\n');
    expect(extractAllowedComponentStack(lines, ['CheckoutForm'])).toHaveLength(16);
    const truncated = `${'x'.repeat(16_384)}\n    at CheckoutForm`;
    expect(extractAllowedComponentStack(truncated, ['CheckoutForm'])).toEqual([]);
  });

  it('returns only valid explicit monitor attributes without logging', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(monitorProps('checkout_submit-1')).toEqual({
      'data-spectro-monitor-id': 'checkout_submit-1',
    });
    for (const invalid of [
      undefined,
      '',
      'checkout.submit',
      'two words',
      42 as unknown as string,
    ]) {
      expect(monitorProps(invalid)).toEqual({});
    }
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
