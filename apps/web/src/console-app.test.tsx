// @vitest-environment happy-dom
import { createMemoryHistory } from '@tanstack/react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildWorkspaceSelectionHref, createConsoleRouter } from './console-app.js';
import type { ProjectSummary } from './workspace-client.js';

const liveScope =
  'organization=org_one&project=prj_one&environment=production&range=24h&source=live';

function createTestRouter(initialEntry = `/?${liveScope}`) {
  return createConsoleRouter({
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
    // Vitest runs in Node without `document`; force the client navigation path.
    isServer: false,
  });
}

const projectFixture: ProjectSummary = {
  id: 'prj_one',
  organizationId: 'org_one',
  name: 'Storefront',
  environments: ['staging', 'production'],
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

// Mounts the hosted (PROD) console against a stubbed fetch so gate behavior —
// session load, workspace resolution, scope normalization — runs for real.
async function mountHostedConsole(initialEntry: string, projects: ProjectSummary[]) {
  vi.stubEnv('PROD', true);
  vi.resetModules();

  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
    requests.push(url);
    const invitation = {
      organizationId: 'org_one',
      organizationName: 'Org One',
      role: 'member',
      expiresAt: '2026-10-20T00:00:00.000Z',
    };
    const body = url.includes('/v1/auth/session')
      ? { userId: 'usr_1', csrfToken: 'csrf_1' }
      : url.includes('/v1/invitations/preview') || url.includes('/v1/invitations/accept')
        ? invitation
        : url.includes('/v1/organizations?')
          ? { data: [{ id: 'org_one', name: 'Org One', role: 'owner' }] }
          : url.includes('/projects?')
            ? { data: projects }
            : { data: [] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const [
    { createConsoleRouter: freshCreateRouter },
    { RouterProvider, createMemoryHistory: freshMemoryHistory },
    { QueryClient, QueryClientProvider },
    { act },
    { createRoot },
  ] = await Promise.all([
    import('./console-app.js'),
    import('@tanstack/react-router'),
    import('@tanstack/react-query'),
    import('react'),
    import('react-dom/client'),
  ]);

  const router = freshCreateRouter({
    history: freshMemoryHistory({ initialEntries: [initialEntry] }),
    isServer: false,
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  const teardown = async (): Promise<void> => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  };
  return { router, requests, container, teardown };
}

describe('console router navigation', () => {
  it('navigates across pages client-side while preserving workspace scope', async () => {
    const router = createTestRouter();
    await router.load();
    expect(router.state.location.pathname).toBe('/');
    expect(router.state.location.search).toMatchObject({
      organization: 'org_one',
      project: 'prj_one',
      environment: 'production',
      range: '24h',
      source: 'live',
    });

    const initialLength = router.history.length;
    await router.navigate({ href: `/issues?${liveScope}` });
    expect(router.state.location.pathname).toBe('/issues');
    expect(router.state.location.search).toMatchObject({
      organization: 'org_one',
      project: 'prj_one',
      environment: 'production',
      source: 'live',
    });
    expect(router.history.length).toBe(initialLength + 1);

    await router.navigate({ href: `/settings?${liveScope}&section=tokens` });
    expect(router.state.location.pathname).toBe('/settings');
    expect(router.state.location.search).toMatchObject({ section: 'tokens' });

    await router.navigate({ href: `/api-guide?${liveScope}` });
    expect(router.state.location.pathname).toBe('/api-guide');
    expect(router.state.location.search).toMatchObject({
      project: 'prj_one',
      environment: 'production',
      source: 'live',
    });
  });

  it('resolves session deep links and validated search params', async () => {
    const router = createTestRouter();
    await router.load();
    await router.navigate({ href: `/sessions/sess_42?${liveScope}` });
    expect(router.state.location.pathname).toBe('/sessions/sess_42');
    expect(router.state.location.search).toMatchObject({
      project: 'prj_one',
      environment: 'production',
      source: 'live',
    });
  });

  it('applies route search validators during client-side navigation', async () => {
    const router = createTestRouter();
    await router.load();
    await router.navigate({ href: '/issues?project=invalid&range=bogus&source=live' });
    const search = router.state.location.search as Record<string, unknown>;
    expect(search.project).toBe('prj_checkout');
    expect(search.range).toBe('24h');
    expect(search.source).toBe('live');
  });

  it('normalizes workspace scope through history replace, not a document reload', async () => {
    const router = createTestRouter();
    await router.load();
    const before = router.history.length;
    await router.navigate({
      href: buildWorkspaceSelectionHref({
        pathname: '/settings',
        searchStr: '?section=members&range=6h',
        project: projectFixture,
        environment: 'staging',
        range: '6h',
        resetRouteState: false,
      }),
      replace: true,
    });
    expect(router.history.length).toBe(before);
    expect(router.state.location.pathname).toBe('/settings');
    expect(router.state.location.search).toMatchObject({
      organization: 'org_one',
      project: 'prj_one',
      environment: 'staging',
      source: 'live',
      section: 'members',
    });
  });

  it('never issues content requests for a scope that is still being normalized', async () => {
    const mounted = await mountHostedConsole(
      '/issues?project=prj_ghost&environment=production&range=24h&source=live&organization=org_one',
      [projectFixture],
    );

    expect(mounted.router.state.location.pathname).toBe('/issues');
    expect(mounted.router.state.location.search).toMatchObject({ project: 'prj_one' });
    expect(mounted.requests.some((url) => url.includes('prj_ghost'))).toBe(false);

    await mounted.teardown();
  });

  it('reaches organization members from a deep link when no project exists', async () => {
    const mounted = await mountHostedConsole('/settings?section=members&organization=org_one', []);

    expect(mounted.container.textContent).toContain('Members');
    expect(mounted.container.querySelector('.workspace-setup-panel')).toBeNull();
    expect(mounted.router.state.location.pathname).toBe('/settings');

    await mounted.teardown();
  });

  it('reaches organization token settings from a deep link when no project exists', async () => {
    const mounted = await mountHostedConsole('/settings?section=tokens&organization=org_one', []);

    expect(mounted.container.textContent).toContain('Machine API tokens');
    expect(mounted.container.querySelector('.workspace-setup-panel')).toBeNull();
    expect(mounted.router.state.location.pathname).toBe('/settings');

    await mounted.teardown();
  });

  it('replaces the unnormalized entry so history back skips it', async () => {
    const mounted = await mountHostedConsole(`/issues?${liveScope}`, [projectFixture]);
    const { act } = await import('react');

    await act(async () => {
      await mounted.router.navigate({ href: `/settings?${liveScope}&section=project` });
    });
    await act(async () => {
      await mounted.router.navigate({
        href: '/issues?project=prj_ghost&environment=production&range=24h&source=live&organization=org_one',
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mounted.router.state.location.search).toMatchObject({ project: 'prj_one' });
    expect(mounted.requests.some((url) => url.includes('prj_ghost'))).toBe(false);

    await act(async () => {
      mounted.router.history.back();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(mounted.router.state.location.pathname).toBe('/settings');
    expect(mounted.router.state.location.search).toMatchObject({
      project: 'prj_one',
      section: 'project',
    });

    await mounted.teardown();
  });

  it('routes a rendered shell link through the router without a document reload', async () => {
    const mounted = await mountHostedConsole(`/issues?${liveScope}`, [projectFixture]);
    const { act } = await import('react');

    const settingsLink = mounted.container.querySelector('a[href^="/app/settings"]');
    expect(settingsLink).not.toBeNull();
    await act(async () => {
      settingsLink?.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(mounted.router.state.location.pathname).toBe('/settings');
    expect(mounted.router.state.location.search).toMatchObject({
      organization: 'org_one',
      project: 'prj_one',
      environment: 'production',
      source: 'live',
      section: 'project',
    });
    expect(mounted.container.textContent).toContain('Settings');

    await mounted.teardown();
  });

  it('accepts an invitation and lands on members without a document reload', async () => {
    const mounted = await mountHostedConsole('/invite', []);
    const { act } = await import('react');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const accept = mounted.container.querySelector('button.primary-button');
    expect(accept?.textContent).toBe('Accept invitation');
    const organizationsBefore = mounted.requests.filter((url) =>
      url.includes('/v1/organizations?'),
    ).length;

    await act(async () => {
      accept?.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(mounted.requests.some((url) => url.includes('/v1/invitations/accept'))).toBe(true);
    // Accepting invalidates the organizations query before navigating.
    expect(
      mounted.requests.filter((url) => url.includes('/v1/organizations?')).length,
    ).toBeGreaterThan(organizationsBefore);
    expect(mounted.router.state.location.pathname).toBe('/settings');
    expect(mounted.router.state.location.search).toMatchObject({
      organization: 'org_one',
      section: 'members',
      source: 'live',
    });
    expect(mounted.container.textContent).toContain('Members');

    await mounted.teardown();
  });
});

describe('buildWorkspaceSelectionHref', () => {
  it('writes the resolved organization, project, environment, and live source', () => {
    const href = buildWorkspaceSelectionHref({
      pathname: '/issues',
      searchStr: '?name=runtime_error&range=6h',
      project: projectFixture,
      environment: 'staging',
      range: '6h',
      resetRouteState: false,
    });
    const [path, query] = href.split('?');
    expect(path).toBe('/issues');
    const parameters = new URLSearchParams(query);
    expect(parameters.get('organization')).toBe('org_one');
    expect(parameters.get('project')).toBe('prj_one');
    expect(parameters.get('environment')).toBe('staging');
    expect(parameters.get('source')).toBe('live');
    expect(parameters.get('name')).toBe('runtime_error');
    expect(parameters.get('range')).toBe('6h');
  });

  it('keeps the members section only when staying on settings', () => {
    const href = buildWorkspaceSelectionHref({
      pathname: '/settings',
      searchStr: '?section=members&range=6h',
      project: projectFixture,
      environment: 'staging',
      range: '6h',
      resetRouteState: false,
    });
    expect(new URLSearchParams(href.split('?')[1]).get('section')).toBe('members');
  });

  it('resets page state and leaves session pages when scope is invalid', () => {
    const href = buildWorkspaceSelectionHref({
      pathname: '/sessions/sess_9',
      searchStr: '?event=evt_1&range=6h',
      project: projectFixture,
      environment: 'staging',
      range: '6h',
      resetRouteState: true,
    });
    const [path, query] = href.split('?');
    expect(path).toBe('/');
    const parameters = new URLSearchParams(query);
    expect(parameters.get('event')).toBeNull();
    expect(parameters.get('range')).toBe('6h');
    expect(parameters.get('source')).toBe('live');
  });
});

describe('custom from/to window preservation across session drill-down', () => {
  it('forwards custom historical from/to from Events to SessionExplorer, queries those exact bounds, and preserves them back to Events', async () => {
    vi.stubEnv('PROD', true);
    vi.resetModules();

    const customFrom = Date.UTC(2026, 10, 1, 10, 0, 0);
    const customTo = Date.UTC(2026, 10, 1, 10, 30, 0);
    const historicalEvent = {
      event: {
        id: '01994f36-0188-7450-a24f-7bbed18796a1',
        type: 'error',
        name: 'runtime_error',
        version: 1,
        timestamp: customFrom + 60_000,
        context: {
          sdk: { name: '@spectro/browser', version: '0.1.0' },
          project: { id: 'prj_one' },
          environment: 'production',
          session: { id: 'ses_hist_42' },
          page: {
            id: 'page_checkout',
            url: 'https://shop.example/checkout',
            path: '/checkout',
          },
        },
        payload: {
          mechanism: 'runtime',
          message: 'Historical timeout',
          handled: false,
        },
      },
      processing: {
        version: 1,
        envelopeSentAt: customFrom + 60_100,
        processedAt: customFrom + 60_200,
        errorFingerprint: '6f87a1e0c93a4b156f87a1e0c93a4b15',
      },
    };

    const eventRequests: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      if (url.includes('/v1/projects/prj_one/events?')) {
        eventRequests.push(url);
        const params = new URL(url, 'https://console.test').searchParams;
        const reqFrom = Number(params.get('from'));
        const reqTo = Number(params.get('to'));
        const matched = reqFrom === customFrom && reqTo === customTo ? [historicalEvent] : [];
        return new Response(JSON.stringify({ data: matched }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const body = url.includes('/v1/auth/session')
        ? { userId: 'usr_1', csrfToken: 'csrf_1' }
        : url.includes('/v1/organizations?')
          ? { data: [{ id: 'org_one', name: 'Org One', role: 'owner' }] }
          : url.includes('/projects?')
            ? { data: [projectFixture] }
            : url.includes('/events/timeseries')
              ? {
                  interval: '5m',
                  from: customFrom,
                  to: customTo,
                  requestedFrom: customFrom,
                  requestedTo: customTo,
                  timezone: 'UTC',
                  units: { count: 'events', affectedSessionCount: 'sessions' },
                  buckets: [],
                }
              : { data: [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const [
      { createConsoleRouter: freshCreateRouter },
      { RouterProvider, createMemoryHistory: freshMemoryHistory },
      { QueryClient, QueryClientProvider },
      { act },
      { createRoot },
    ] = await Promise.all([
      import('./console-app.js'),
      import('@tanstack/react-router'),
      import('@tanstack/react-query'),
      import('react'),
      import('react-dom/client'),
    ]);

    const router = freshCreateRouter({
      history: freshMemoryHistory({
        initialEntries: [`/?${liveScope}&from=${customFrom}&to=${customTo}`],
      }),
      isServer: false,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

      const sessionLink = container.querySelector('a.session-link') as HTMLAnchorElement | null;
      expect(sessionLink).not.toBeNull();
      expect(sessionLink?.textContent).toBe('ses_hist_42');

      eventRequests.length = 0;
      await act(async () => {
        sessionLink?.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

      expect(router.state.location.pathname).toBe('/sessions/ses_hist_42');
      expect(router.state.location.search).toMatchObject({
        from: customFrom,
        to: customTo,
      });
      expect(eventRequests.length).toBeGreaterThanOrEqual(1);
      const sessionParams = new URL(eventRequests[0]!, 'https://console.test').searchParams;
      expect(sessionParams.get('from')).toBe(String(customFrom));
      expect(sessionParams.get('to')).toBe(String(customTo));
      expect(sessionParams.get('sessionId')).toBe('ses_hist_42');
      expect(container.textContent).toContain('Historical timeout');

      const backLink = container.querySelector('a.back-link') as HTMLAnchorElement | null;
      expect(backLink).not.toBeNull();
      await act(async () => {
        backLink?.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });

      expect(router.state.location.pathname).toBe('/');
      expect(router.state.location.search).toMatchObject({
        from: customFrom,
        to: customTo,
        sessionId: 'ses_hist_42',
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      queryClient.clear();
    }
  });

  it('preserves active issue and enriched filters when drilling from Issues to Events', async () => {
    vi.stubEnv('PROD', true);
    vi.resetModules();

    const fingerprint = '6f87a1e0c93a4b156f87a1e0c93a4b15';
    const customFrom = Date.UTC(2026, 10, 1, 10, 0, 0);
    const customTo = Date.UTC(2026, 10, 1, 11, 0, 0);
    const eventRequests: string[] = [];

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
      if (url.includes('/v1/projects/prj_one/events?')) {
        eventRequests.push(url);
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const body = url.includes('/v1/auth/session')
        ? { userId: 'usr_1', csrfToken: 'csrf_1' }
        : url.includes('/v1/organizations?')
          ? { data: [{ id: 'org_one', name: 'Org One', role: 'owner' }] }
          : url.includes('/projects?')
            ? { data: [projectFixture] }
            : url.includes('/v1/projects/prj_one/issues?')
              ? {
                  data: [
                    {
                      fingerprint,
                      name: 'CheckoutError',
                      message: 'checkout timeout',
                      occurrenceCount: 2,
                      affectedSessionCount: 1,
                      affectedUserCount: 1,
                      firstSeen: customFrom + 1_000,
                      lastSeen: customFrom + 60_000,
                      latestEventId: '01994f36-0188-7450-a24f-7bbed18796a1',
                      latestPagePath: '/checkout',
                      latestRelease: 'web@2.0.0',
                      status: 'open',
                    },
                  ],
                }
              : url.includes('/timeseries')
                ? {
                    interval: '5m',
                    from: customFrom,
                    to: customTo,
                    requestedFrom: customFrom,
                    requestedTo: customTo,
                    timezone: 'UTC',
                    units: {
                      count: 'events',
                      occurrenceCount: 'errors',
                      issueCount: 'issues',
                      affectedSessionCount: 'sessions',
                    },
                    buckets: [],
                  }
                : { data: [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const [
      { createConsoleRouter: freshCreateRouter },
      { RouterProvider, createMemoryHistory: freshMemoryHistory },
      { QueryClient, QueryClientProvider },
      { act },
      { createRoot },
    ] = await Promise.all([
      import('./console-app.js'),
      import('@tanstack/react-router'),
      import('@tanstack/react-query'),
      import('react'),
      import('react-dom/client'),
    ]);

    const params = new URLSearchParams({
      organization: 'org_one',
      project: 'prj_one',
      environment: 'production',
      range: '24h',
      source: 'live',
      from: String(customFrom),
      to: String(customTo),
      name: 'runtime_error',
      release: 'web@2.0.0',
      userId: 'alice',
      anonymousId: 'anon_alice',
      pagePath: '/checkout',
      traceId: 'trace_1',
      tagKey: 'region',
      tagValue: 'us-west',
      browserName: 'Chrome',
      osName: 'macOS',
      deviceType: 'desktop',
      query: 'checkout',
    });
    const router = freshCreateRouter({
      history: freshMemoryHistory({ initialEntries: [`/issues?${params.toString()}`] }),
      isServer: false,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

      const drillLink = container.querySelector('a.occurrence-link') as HTMLAnchorElement | null;
      expect(drillLink).not.toBeNull();
      expect(drillLink?.textContent).toContain('View matching events');

      await act(async () => {
        drillLink?.click();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
      });

      expect(router.state.location.pathname).toBe('/');
      expect(router.state.location.search).toMatchObject({
        type: 'error',
        fingerprint,
        from: customFrom,
        to: customTo,
        name: 'runtime_error',
        release: 'web@2.0.0',
        userId: 'alice',
        anonymousId: 'anon_alice',
        pagePath: '/checkout',
        traceId: 'trace_1',
        tagKey: 'region',
        tagValue: 'us-west',
        browserName: 'Chrome',
        osName: 'macOS',
        deviceType: 'desktop',
        query: 'checkout',
      });
      expect(eventRequests.length).toBeGreaterThanOrEqual(1);
      const requestParams = new URL(eventRequests[0]!, 'https://console.test').searchParams;
      expect(requestParams.get('type')).toBe('error');
      expect(requestParams.get('fingerprint')).toBe(fingerprint);
      expect(requestParams.get('from')).toBe(String(customFrom));
      expect(requestParams.get('to')).toBe(String(customTo));
      expect(requestParams.get('name')).toBe('runtime_error');
      expect(requestParams.get('release')).toBe('web@2.0.0');
      expect(requestParams.get('userId')).toBe('alice');
      expect(requestParams.get('anonymousId')).toBe('anon_alice');
      expect(requestParams.get('pagePath')).toBe('/checkout');
      expect(requestParams.get('traceId')).toBe('trace_1');
      expect(requestParams.get('tagKey')).toBe('region');
      expect(requestParams.get('tagValue')).toBe('us-west');
      expect(requestParams.get('browserName')).toBe('Chrome');
      expect(requestParams.get('osName')).toBe('macOS');
      expect(requestParams.get('deviceType')).toBe('desktop');
      expect(requestParams.get('query')).toBe('checkout');
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      queryClient.clear();
    }
  });
});
