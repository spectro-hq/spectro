// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConsoleRouter } from './console-app.js';
import { enhanceOnboardingCtas } from './landing/enhance.js';
import { bootstrapOnboarding, onboardingIdempotencyKey } from './onboarding-client.js';
import markup from '../index.html?raw';

vi.mock('./auth-client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth-client.js')>()),
  hostedConsole: true,
}));

const key = `spk_${'a'.repeat(43)}`;
const metadata = {
  id: 'key_1',
  environment: 'production',
  label: 'Browser',
  keyHint: 'hint',
  allowedOrigins: [],
  createdAt: '2026-12-28T00:00:00.000Z',
  revokedAt: null,
};
const resources = {
  attemptId: 'onb_1',
  organization: { id: 'org_one', name: 'Test', role: 'owner' },
  project: { id: 'prj_one', organizationId: 'org_one', name: 'Site', environments: ['production'] },
};
const details = {
  organizationName: 'Test',
  projectName: 'Site',
  environment: 'production',
  allowedOrigins: [],
};
let unmount: (() => Promise<void>) | undefined;

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  sessionStorage.clear();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

const advance = async (ms: number): Promise<void> => {
  await act(async () => vi.advanceTimersByTimeAsync(ms).then(() => undefined));
};

async function mount(mode: unknown, replayed = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const requests: string[] = [];
  let polls = 0;
  let submitted: RequestInit | undefined;
  const fetcher = async (input: string, init?: RequestInit) => {
    requests.push(input);
    if (input === '/v1/auth/session') return Response.json({ userId: 'usr_1', csrfToken: 'csrf' });
    if (input === '/v1/public/onboarding-config') return Response.json(mode);
    if (input === '/v1/onboarding/bootstrap') {
      submitted = init;
      return replayed
        ? Response.json({ ...resources, replayed: true, writeKey: metadata })
        : Response.json(
            {
              ...resources,
              replayed: false,
              ingestionEndpoint: 'https://ingest.example',
              writeKey: { key, metadata },
            },
            { status: 201 },
          );
    }
    if (input === '/v1/onboarding/status?projectId=prj_one&environment=production') {
      polls++;
      return Response.json(
        polls === 1
          ? { firstEventReceived: false }
          : {
              firstEventReceived: true,
              latestEventId: 'evt',
              latestEventName: 'onboarding_check',
              latestTimestampMs: 1,
            },
      );
    }
    throw new Error('Unexpected request');
  };
  vi.stubGlobal('fetch', fetcher);
  const router = createConsoleRouter({
    history: createMemoryHistory({ initialEntries: ['/onboarding'] }),
    isServer: false,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  unmount = async () => {
    await act(async () => root.unmount());
    client.clear();
  };
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(async () => {
    await flush();
    expect(container.querySelector('h1')).not.toBeNull();
  });
  expect(requests.some((url) => url.startsWith('/v1/organizations'))).toBe(false);
  async function submit(): Promise<void> {
    const form = container.querySelector('form');
    if (!form) throw new Error('Missing setup form');
    for (const [name, value] of Object.entries(details)) {
      const input = form.querySelector(`input[name="${name}"]`);
      if (input instanceof HTMLInputElement && typeof value === 'string') input.value = value;
    }
    await act(async () => form.requestSubmit());
    const headers = new Headers(submitted?.headers);
    expect(headers.get('x-csrf-token')).toBe('csrf');
    expect(headers.get('idempotency-key')).toBe(onboardingIdempotencyKey());
    expect(JSON.parse(String(submitted?.body))).toEqual(details);
  }
  return { container, submit, client, polls: () => polls };
}

describe('self-serve onboarding', () => {
  it('uses the signed-in route before workspace selection and shows an honest disabled state', async () => {
    const { container } = await mount({ mode: 'off' });
    expect(container.textContent).toContain('unavailable');
    expect(container.querySelector('form')).toBeNull();
  });
  it('links only to a validated waitlist', async () => {
    const { container } = await mount({
      mode: 'waitlist',
      waitlistUrl: 'https://wait.example/join',
    });
    expect(container.querySelector('a[href="https://wait.example/join"]')).not.toBeNull();
    expect(container.querySelector('form')).toBeNull();
  });
  it('shows the scoped snippet once and polls every five seconds until a real signal appears', async () => {
    const { container, submit, polls, client } = await mount({ mode: 'oidc' });
    vi.useFakeTimers();
    await submit();
    await advance(10);
    expect(container.textContent).toContain('Waiting for first event…');
    expect(container.querySelector('nav')).toBeNull();
    expect(container.textContent).toContain(key);
    expect(container.textContent).toContain('https://ingest.example');
    expect(container.textContent).toContain("from '@spectro/browser'");
    expect(container.querySelectorAll('pre')[2]?.textContent).not.toContain(key);
    expect(container.querySelectorAll('button[aria-label^="Copy"]')).toHaveLength(3);
    expect(JSON.stringify(sessionStorage).includes(key)).toBe(false);
    expect(
      client
        .getMutationCache()
        .getAll()
        .every((m) => m.state.data === undefined),
    ).toBe(true);
    expect(polls()).toBe(1);
    await advance(5_000);
    await advance(10);
    expect(container.textContent).toContain('First event received');
    expect(container.querySelector('nav a')?.textContent).toBe('Event Explorer');
    expect(container.querySelector('a[href*="section=usage"]')?.getAttribute('href')).toContain(
      'project=prj_one',
    );
    await advance(10_000);
    expect(polls()).toBe(2);
  });
  it('replays metadata without rendering a credential', async () => {
    const { container, submit } = await mount({ mode: 'oidc' }, true);
    await submit();
    await flush();
    expect(container.textContent).toContain('already exist');
    expect(container.textContent).toContain('Settings → Write Keys');
    expect(container.querySelector('pre')).toBeNull();
    expect(container.textContent).not.toContain(key);
  });
  it('rejects secret-bearing replay responses and reuses an in-memory retry key when storage is blocked', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
    });
    expect(onboardingIdempotencyKey()).toBe(onboardingIdempotencyKey());
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ userId: 'usr_1', csrfToken: 'csrf' }))
        .mockResolvedValueOnce(
          Response.json({ ...resources, replayed: true, writeKey: { ...metadata, key } }),
        ),
    );
    await expect(bootstrapOnboarding(details)).rejects.toThrow(/confirm setup/u);
  });
});

describe('progressive landing CTAs', () => {
  it.each([
    [{ mode: 'off' }, null],
    [{ mode: 'oidc', extra: true }, null],
    [{ mode: 'waitlist', waitlistUrl: 'https://user:pass@example.test' }, null],
    [{ mode: 'waitlist', waitlistUrl: 'http://wait.example' }, null],
    [{ mode: 'waitlist', waitlistUrl: 'https:///wait.example' }, null],
    [null, null],
    [{ mode: 'oidc' }, '/v1/auth/login?returnTo=%2Fapp%2Fonboarding'],
    [{ mode: 'waitlist', waitlistUrl: 'https://wait.example/join' }, 'https://wait.example/join'],
  ])(
    'keeps the native links unless the configuration is strictly valid (%j)',
    async (config, destination) => {
      const page = new DOMParser().parseFromString(
        markup.replace(/<link\b[^>]*>/gu, ''),
        'text/html',
      );
      const before = page.body.innerHTML;
      const original = page.querySelector('a.button.primary')?.getAttribute('href');
      vi.stubGlobal('fetch', async () => {
        if (config === null) throw new Error('offline');
        return Response.json(config);
      });
      const cleanup = enhanceOnboardingCtas(page);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(page.body.innerHTML === before).toBe(destination === null);
      const expectedHref = destination ?? original;
      const links = page.querySelectorAll('a.button.primary');
      expect(links).toHaveLength(2);
      for (const link of links) expect(link.getAttribute('href')).toBe(expectedHref);
      expect(page.querySelector('#hero-access-note')?.textContent?.includes('GitHub')).toBe(
        destination === null,
      );
      cleanup();
      expect(page.body.innerHTML).toBe(before);
    },
  );
});
