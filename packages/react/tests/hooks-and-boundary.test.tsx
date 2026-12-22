// @vitest-environment happy-dom

import type { BrowserClientPublic } from '@spectro/browser';
import { act, createElement, StrictMode, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SpectroErrorBoundary,
  SpectroProvider,
  useIdentify,
  useSpectro,
  useSpectroIdentity,
  useSpectroRouteSync,
  useTrack,
  type SpectroErrorBoundaryProps,
  type SpectroHooks,
} from '../src/index.js';

function fakeClient(): BrowserClientPublic {
  return {
    track: vi.fn<BrowserClientPublic['track']>(() => 'event_track'),
    identify: vi.fn<BrowserClientPublic['identify']>(() => 'event_identity'),
    resetUser: vi.fn<BrowserClientPublic['resetUser']>(),
    captureException: vi.fn<BrowserClientPublic['captureException']>(() => 'event_error'),
    flush: vi.fn<BrowserClientPublic['flush']>(async () => ({ sent: 0, remaining: 0 })),
    notifyRouteChange: vi.fn<BrowserClientPublic['notifyRouteChange']>(() => 'event_route'),
    destroy: vi.fn<BrowserClientPublic['destroy']>(),
    getContext: vi.fn<BrowserClientPublic['getContext']>(() => ({
      sdk: { name: '@spectro/browser', version: 'test' },
      project: { id: 'prj_test' },
      environment: 'test',
    })),
  };
}

function withClient(client: BrowserClientPublic, children: ReactNode): ReactNode {
  return <SpectroProvider client={client}>{children}</SpectroProvider>;
}

function boundary(
  props: Omit<SpectroErrorBoundaryProps, 'children'>,
  children: ReactNode,
): ReactNode {
  return <SpectroErrorBoundary {...props}>{children}</SpectroErrorBoundary>;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function render(element: Parameters<Root['render']>[0]): void {
  act(() => root.render(element));
}

describe('Provider and delegating hooks', () => {
  it('keeps stable explicit-client delegates and never captures during render', () => {
    const client = fakeClient();
    const snapshots: SpectroHooks[] = [];
    let track: ReturnType<typeof useTrack>;
    function Probe(): null {
      snapshots.push(useSpectro());
      const delegate = useTrack();
      useEffect(() => {
        track = delegate;
      }, [delegate]);
      return null;
    }
    const element = withClient(client, createElement(Probe));
    render(element);
    render(withClient(client, createElement(Probe)));
    expect(snapshots[0]).toBe(snapshots[1]);
    expect(client.track).not.toHaveBeenCalled();
    expect(track!('checkout_started', { safe: true })).toBe('event_track');
    expect(client.track).toHaveBeenCalledWith('checkout_started', { safe: true });
  });

  it('identifies known users in effects but never resets on null, cleanup, or unmount', async () => {
    const client = fakeClient();
    const traits = { plan: 'pro' };
    function Probe({ userId }: { userId?: string | null }): null {
      useSpectroIdentity({ userId, traits });
      return null;
    }
    render(
      createElement(StrictMode, null, withClient(client, createElement(Probe, { userId: null }))),
    );
    expect(client.identify).not.toHaveBeenCalled();
    render(
      createElement(
        StrictMode,
        null,
        withClient(client, createElement(Probe, { userId: ' user_123 ' })),
      ),
    );
    expect(client.identify).toHaveBeenCalledWith(' user_123 ', traits);
    expect(client.resetUser).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    expect(client.resetUser).not.toHaveBeenCalled();
    expect(client.destroy).not.toHaveBeenCalled();
    root = createRoot(container);
  });

  it('uses location signals only as effect dependencies and passes no route payload', () => {
    const client = fakeClient();
    const signal = { href: 'https://private.example/?secret=must_not_ship' };
    function Probe(): null {
      useSpectroRouteSync(signal);
      return null;
    }
    render(withClient(client, createElement(Probe)));
    expect(client.notifyRouteChange).toHaveBeenCalledWith();
    expect(client.notifyRouteChange).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(client.notifyRouteChange).mock.calls)).not.toContain(
      'must_not_ship',
    );
  });

  it('exposes identify/reset delegates without owning lifecycle cleanup', () => {
    const client = fakeClient();
    let identify: ReturnType<typeof useIdentify>;
    function Probe(): null {
      const delegates = useIdentify();
      useEffect(() => {
        identify = delegates;
      }, [delegates]);
      return null;
    }
    render(withClient(client, createElement(Probe)));
    identify!.identify('user_123');
    identify!.resetUser();
    expect(client.identify).toHaveBeenCalledWith('user_123', undefined);
    expect(client.resetUser).toHaveBeenCalledTimes(1);
  });
});

function NestedChild(): null {
  throw new Error('nested failure');
}

describe('SpectroErrorBoundary', () => {
  it('captures once per occurrence, renders fallback, and permits a new error after reset', () => {
    const client = fakeClient();
    let shouldThrow = true;
    function Child(): null {
      if (shouldThrow) throw new Error('checkout failed');
      return null;
    }
    const element = () =>
      withClient(
        client,
        boundary(
          {
            fallback: ({ reset }) =>
              createElement('button', { id: 'reset', onClick: reset }, 'Retry'),
            componentAllowlist: ['Child', 'TrustedPage'],
          },
          createElement(Child),
        ),
      );
    render(element());
    expect(container.textContent).toBe('Retry');
    expect(client.captureException).toHaveBeenCalledTimes(1);
    const [error, options] = vi.mocked(client.captureException).mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(Error);
    expect(options).toMatchObject({ errorBoundary: true, handled: true });
    expect(JSON.stringify(options)).not.toMatch(/app\.js|:\d+:\d+/u);

    shouldThrow = false;
    act(() => container.querySelector<HTMLButtonElement>('#reset')?.click());
    expect(container.textContent).toBe('');
    shouldThrow = true;
    render(element());
    expect(client.captureException).toHaveBeenCalledTimes(2);
  });

  it('supports capture=false, contains local callback failures, and leaves nesting to the nearest boundary', () => {
    const outer = fakeClient();
    const inner = fakeClient();
    const onError = vi.fn<(error: unknown) => void>(() => {
      throw new Error('application callback failed');
    });
    render(
      withClient(
        outer,
        boundary(
          { fallback: createElement('p', null, 'outer') },
          withClient(
            inner,
            boundary(
              { fallback: createElement('p', null, 'inner'), capture: false, onError },
              createElement(NestedChild),
            ),
          ),
        ),
      ),
    );
    expect(container.textContent).toBe('inner');
    expect(inner.captureException).not.toHaveBeenCalled();
    expect(outer.captureException).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
