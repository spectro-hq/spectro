import { describe, expect, it } from 'vitest';

import type { CaptureInput } from '@spectro/types';
import { SpectroClient } from '@spectro/core';

import { BrowserErrorCapture } from '../src/error.js';
import type { BrowserErrorObservation, BrowserErrorRuntime } from '../src/error-runtime.js';

class FakeErrorRuntime implements BrowserErrorRuntime {
  readonly listeners = new Set<(observation: BrowserErrorObservation) => void>();

  subscribe(listener: (observation: BrowserErrorObservation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(observation: BrowserErrorObservation): void {
    for (const listener of this.listeners) listener(observation);
  }
}

function createHarness(runtime = new FakeErrorRuntime()) {
  const captured: CaptureInput<'error'>[] = [];
  const reported: Error[] = [];
  let activityCount = 0;
  const plugin = new BrowserErrorCapture(
    {
      activity() {
        activityCount += 1;
      },
      capture(input) {
        captured.push(input);
        return `event_${captured.length}`;
      },
      report(error) {
        reported.push(error instanceof Error ? error : new Error(String(error)));
      },
    },
    runtime,
    { deduplicateErrorBoundaries: false },
  );
  return { captured, plugin, reported, runtime, activityCount: () => activityCount };
}

describe('BrowserErrorCapture', () => {
  it('normalizes runtime errors into bounded structured frames with safe URLs', () => {
    const harness = createHarness();
    harness.plugin.start();

    harness.runtime.emit({
      mechanism: 'runtime',
      value: {
        name: 'CheckoutError',
        message: 'Checkout failed',
        stack: [
          'CheckoutError: Checkout failed',
          '    at submitOrder (https://user:password@app.example/assets/app.js?token=private:12:34)',
          'load@https://cdn.example/chunk.js#secret:5:6',
          'unsupported native frame',
        ].join('\n'),
      },
      source: {
        url: 'https://user:password@app.example/assets/app.js?token=private#secret',
        line: 12,
        column: 34,
      },
    });

    expect(harness.captured).toEqual([
      {
        type: 'error',
        name: 'runtime_error',
        payload: {
          mechanism: 'runtime',
          name: 'CheckoutError',
          message: 'Checkout failed',
          stack: [
            {
              filename: 'https://app.example/assets/app.js',
              function: 'submitOrder',
              line: 12,
              column: 34,
            },
            {
              filename: 'https://cdn.example/chunk.js',
              function: 'load',
              line: 5,
              column: 6,
            },
          ],
          handled: false,
          source: { url: 'https://app.example/assets/app.js', line: 12, column: 34 },
        },
      },
    ]);
    expect(JSON.stringify(harness.captured)).not.toMatch(/password|private|secret/u);
    expect(harness.activityCount()).toBe(1);
  });

  it('uses safe stable fallbacks for opaque rejection reasons', () => {
    const harness = createHarness();
    const opaqueReason = Object.create(null);
    Object.defineProperty(opaqueReason, 'message', {
      get() {
        throw new Error('getter should stay contained');
      },
    });
    harness.plugin.start();

    expect(() => harness.runtime.emit({ mechanism: 'promise', value: opaqueReason })).not.toThrow();

    expect(harness.captured[0]).toEqual({
      type: 'error',
      name: 'unhandled_rejection',
      payload: {
        mechanism: 'promise',
        message: 'Unhandled promise rejection',
        handled: false,
      },
    });
    expect(harness.reported).toEqual([]);
  });

  it('captures only a safe resource tag and sanitized source URL', () => {
    const harness = createHarness();
    harness.plugin.start();

    harness.runtime.emit({
      mechanism: 'resource',
      tagName: 'SCRIPT<script>',
      url: 'https://user:password@cdn.example/app.js?authorization=private#secret',
    });

    expect(harness.captured[0]).toEqual({
      type: 'error',
      name: 'resource_error',
      payload: {
        mechanism: 'resource',
        name: 'ResourceLoadError',
        message: 'Failed to load resource',
        handled: false,
        source: { url: 'https://cdn.example/app.js' },
      },
    });
  });

  it('supports manual capture with bounded fingerprint hints', () => {
    const harness = createHarness();

    const eventId = harness.plugin.captureException(new Error('Manual failure'), {
      handled: false,
      fingerprint: ['x'.repeat(300), ...Array.from({ length: 11 }, (_, index) => `part-${index}`)],
    });

    expect(eventId).toBe('event_1');
    expect(harness.captured[0]).toMatchObject({
      type: 'error',
      name: 'manual_error',
      payload: {
        mechanism: 'manual',
        message: 'Manual failure',
        handled: false,
      },
    });
    expect(harness.captured[0]?.payload.fingerprint).toHaveLength(10);
    expect(harness.captured[0]?.payload.fingerprint?.[0]).toHaveLength(256);
    expect(harness.activityCount()).toBe(1);
  });

  it('emits only exact allowlisted bounded component summaries and fails closed', () => {
    const harness = createHarness();
    const error = new Error('Manual failure');
    expect(
      harness.plugin.captureException(error, {
        componentSummary: {
          names: [
            'CheckoutForm',
            'DynamicPrivateName',
            'Checkout Form',
            'https://app.example/Checkout',
            'CheckoutPage',
          ],
          allowlist: ['CheckoutForm', 'CheckoutPage'],
        },
      }),
    ).toBe('event_1');
    expect(harness.captured[0]?.payload.componentStack).toEqual(['CheckoutForm', 'CheckoutPage']);
    expect(JSON.stringify(harness.captured)).not.toContain('DynamicPrivateName');

    harness.plugin.captureException(error, {
      componentSummary: { names: ['CheckoutForm'], allowlist: [] },
    });
    expect(harness.captured[1]?.payload.componentStack).toBeUndefined();

    const hostile = Object.create(null);
    Object.defineProperty(hostile, 'names', {
      get() {
        throw new Error('hostile getter');
      },
    });
    expect(() =>
      harness.plugin.captureException(error, {
        componentSummary: hostile as { names: string[]; allowlist: string[] },
      }),
    ).not.toThrow();
    expect(harness.captured[2]?.payload.componentStack).toBeUndefined();

    const hostileNames = new Proxy([], {
      get() {
        throw new Error('hostile array proxy');
      },
    });
    harness.plugin.captureException(error, {
      componentSummary: { names: hostileNames, allowlist: ['CheckoutForm'] },
    });
    expect(harness.captured[3]?.name).toBe('manual_error');
    expect(harness.captured[3]?.payload.componentStack).toBeUndefined();

    for (const terminator of ['\n', '\r', '\u2028', '\u2029']) {
      harness.plugin.captureException(error, {
        componentSummary: {
          names: [`CheckoutForm${terminator}`],
          allowlist: [`CheckoutForm${terminator}`],
        },
      });
    }
    expect(
      harness.captured.slice(4).every((event) => event.payload.componentStack === undefined),
    ).toBe(true);

    harness.plugin.captureException(error, {
      componentSummary: {
        names: ['NotTrusted'],
        allowlist: Object.assign(['Trusted'], { filter: () => ['NotTrusted'] }),
      },
    });
    harness.plugin.captureException(error, {
      componentSummary: {
        names: Object.assign(['Trusted'], {
          slice: () => ({ filter: () => ['NotTrusted'] }),
        }),
        allowlist: ['Trusted'],
      },
    });
    expect(harness.captured.at(-2)?.payload.componentStack).toBeUndefined();
    expect(harness.captured.at(-1)?.payload.componentStack).toEqual(['Trusted']);
    expect(JSON.stringify(harness.captured.slice(-2))).not.toContain('NotTrusted');
  });

  it('buffers only sanitized independent runtime and boundary snapshots', async () => {
    const runtime = new FakeErrorRuntime();
    const bufferedCandidates: CaptureInput<'error'>[] = [];
    const captured: CaptureInput<'error'>[] = [];
    const reported: Error[] = [];
    const core = new SpectroClient(
      {
        projectId: 'prj_privacy',
        apiKey: 'sp_test',
        environment: 'test',
        endpoint: 'https://ingest.example',
        session: { id: 'ses_private' },
        page: {
          id: 'page_private',
          url: 'https://user:PENDING_CANARY@app.example/checkout?token=PENDING_QUERY#PENDING_FRAGMENT',
          path: '/checkout?token=PENDING_QUERY#PENDING_FRAGMENT',
          referrer:
            'https://user:REFERRER_CANARY@app.example/login?code=REFERRER_QUERY#REFERRER_FRAGMENT',
        },
        onError(error) {
          reported.push(error);
        },
      },
      {
        async send(envelope) {
          return { accepted: envelope.items.length };
        },
      },
    );
    const plugin = new BrowserErrorCapture(
      {
        activity() {},
        capture(input) {
          captured.push(input);
          return core.capture(input);
        },
        precheck(input) {
          const prepared = core.precheck(input);
          if (prepared !== undefined) bufferedCandidates.push(prepared);
          return prepared;
        },
        snapshot() {
          const context = core.getContext();
          return {
            context,
            timestamp: 1_789_368_123_456,
            isolationGeneration: 0,
          };
        },
        report(error) {
          reported.push(error instanceof Error ? error : new Error(String(error)));
        },
      },
      runtime,
    );
    plugin.start();
    const error = new Error('privacy failure');
    runtime.emit({ mechanism: 'runtime', value: error });
    expect(captured).toEqual([]);
    expect(plugin.captureException(error, { errorBoundary: true })).toBeDefined();

    expect(bufferedCandidates).toHaveLength(2);
    expect(bufferedCandidates[0]).not.toBe(bufferedCandidates[1]);
    expect(bufferedCandidates[0]?.context?.page).not.toBe(bufferedCandidates[1]?.context?.page);
    for (const candidate of bufferedCandidates) {
      expect(candidate.context?.page).toEqual({
        id: 'page_private',
        url: 'https://app.example/checkout',
        path: '/checkout',
        referrer: 'https://app.example/login',
      });
      expect(JSON.stringify(candidate)).not.toMatch(/CANARY|PENDING_|REFERRER_/u);
    }
    expect(core.getContext().page?.url).toContain('PENDING_CANARY');
    await plugin.prepareFlush(false);
    await core.flush();
    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured)).not.toMatch(/CANARY|PENDING_|REFERRER_/u);
    expect(JSON.stringify(reported)).not.toMatch(/CANARY|PENDING_|REFERRER_/u);
    expect(reported).toEqual([]);
    plugin.stop();
  });

  it('releases pending runtimes through hooks when sampling rejects the boundary', async () => {
    const runtime = new FakeErrorRuntime();
    const hookNames: string[] = [];
    const core = new SpectroClient(
      {
        projectId: 'prj_sampling',
        apiKey: 'sp_test',
        environment: 'test',
        endpoint: 'https://ingest.example',
        errorSampleRate: 0,
        beforeSend(event) {
          hookNames.push(event.name);
          return event;
        },
      },
      {
        async send(envelope) {
          return { accepted: envelope.items.length };
        },
      },
    );
    const plugin = new BrowserErrorCapture(
      {
        activity() {},
        capture: (input) => core.capture(input),
        precheck: (input) => core.precheck(input),
        report() {},
      },
      runtime,
    );
    plugin.start();
    const error = new Error('sampling failure');
    runtime.emit({ mechanism: 'runtime', value: error });
    runtime.emit({ mechanism: 'runtime', value: error });
    expect(plugin.captureException(error, { errorBoundary: true })).toBeUndefined();
    await plugin.prepareFlush(false);
    expect(hookNames).toEqual(['manual_error', 'runtime_error', 'runtime_error']);
    plugin.stop();
  });

  it('contains host capture and reporting failures', () => {
    const runtime = new FakeErrorRuntime();
    const plugin = new BrowserErrorCapture(
      {
        activity() {},
        capture() {
          throw new Error('capture failed');
        },
        report() {
          throw new Error('reporting failed');
        },
      },
      runtime,
    );
    plugin.start();

    expect(() => runtime.emit({ mechanism: 'runtime', value: new Error('failure') })).not.toThrow();
    expect(() => plugin.captureException(new Error('failure'))).not.toThrow();
  });

  it('honors automatic capture options and detaches cleanly', () => {
    const runtime = new FakeErrorRuntime();
    const captured: CaptureInput<'error'>[] = [];
    const plugin = new BrowserErrorCapture(
      {
        activity() {},
        capture(input) {
          captured.push(input);
          return undefined;
        },
        report() {},
      },
      runtime,
      {
        captureRuntimeErrors: false,
        captureUnhandledRejections: false,
        captureResourceErrors: true,
      },
    );
    plugin.start();

    runtime.emit({ mechanism: 'runtime', value: new Error('ignored') });
    runtime.emit({ mechanism: 'promise', value: 'ignored' });
    runtime.emit({ mechanism: 'resource', tagName: 'img' });
    expect(captured.map((event) => event.name)).toEqual(['resource_error']);

    plugin.stop();
    expect(runtime.listeners.size).toBe(0);
    runtime.emit({ mechanism: 'resource', tagName: 'script' });
    expect(captured).toHaveLength(1);
  });
});
