// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writeSessionToken } from './console-shared.js';
import type { ExplorerSearch } from './event-query.js';
import { ProjectUsage } from './project-usage.js';
import {
  fetchProjectUsage,
  ProjectUsageRequestError,
  type ProjectUsageSummary,
} from './usage-client.js';
import { WorkspaceContext, type WorkspaceSnapshot } from './workspace-context.js';

vi.mock('./auth-client.js', () => ({ hostedConsole: false }));
vi.mock('./usage-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./usage-client.js')>();
  return {
    ...actual,
    fetchProjectUsage: vi.fn<typeof fetchProjectUsage>(),
  };
});

const routerMock = vi.hoisted(() => ({
  hrefFor(to: string, search?: Record<string, unknown>): string {
    const query = new URLSearchParams(
      Object.entries(search ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ).toString();
    return query === '' ? to : `${to}?${query}`;
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    search,
    children,
    ...rest
  }: {
    to: string;
    search?: Record<string, unknown>;
    children?: ReactNode;
  }) => (
    <a href={routerMock.hrefFor(to, search)} {...rest}>
      {children}
    </a>
  ),
}));

const search: ExplorerSearch = {
  project: 'prj_local',
  environment: 'production',
  range: '24h',
  source: 'live',
};

const workspaceFixture: WorkspaceSnapshot = {
  organizations: [{ id: 'org_local', name: 'Local Org', role: 'owner' }],
  projects: [
    {
      id: 'prj_local',
      organizationId: 'org_local',
      name: 'Local App',
      environments: ['production'],
    },
  ],
};

const usageFixture: ProjectUsageSummary = {
  projectId: 'prj_local',
  policyRevision: 1,
  mode: 'enforce',
  generatedAt: '2026-12-28T06:00:00.000Z',
  periodStart: '2026-12-01T00:00:00.000Z',
  periodResetAt: '2027-01-01T00:00:00.000Z',
  events: { confirmed: 77_321, pending: 0, limit: 100_000, remaining: 22_679 },
  bytes: {
    confirmed: 5_242_880,
    pending: 0,
    limit: 262_144_000,
    remaining: 256_901_120,
    unit: 'bytes',
  },
  environments: [
    {
      environment: 'production',
      events: { confirmed: 77_321, pending: 0 },
      bytes: { confirmed: 5_242_880, pending: 0, unit: 'bytes' },
    },
  ],
  previousPeriodsPendingCount: 0,
};

const mountedRoots: { root: Root; container: HTMLElement }[] = [];

async function mountWithClient(client: QueryClient) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider value={workspaceFixture}>
          <ProjectUsage search={search} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>,
    );
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

beforeEach(() => {
  sessionStorage.clear();
  writeSessionToken('');
  vi.clearAllMocks();
});

afterEach(async () => {
  for (const { root, container } of mountedRoots.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- unmount sequentially before cleanup.
    await act(async () => root.unmount());
    container.remove();
  }
  sessionStorage.clear();
  writeSessionToken('');
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('ProjectUsage local credential cache isolation', () => {
  it('never renders stale cached usage or status pill after disconnecting across remounts', async () => {
    const sharedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15_000 } },
    });

    writeSessionToken('valid-local-token');
    vi.mocked(fetchProjectUsage).mockResolvedValueOnce(usageFixture);
    const firstMount = await mountWithClient(sharedClient);
    await act(async () => {
      await vi.waitFor(() => expect(firstMount.container.textContent).toContain('77,321'));
    });
    expect(firstMount.container.textContent).toContain('Within limits');
    await firstMount.unmount();

    // Simulate disconnecting on another Console page (e.g., Events).
    writeSessionToken('');
    const secondMount = await mountWithClient(sharedClient);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const text = secondMount.container.textContent ?? '';
    expect(text).toContain('Connect local API to inspect admission usage');
    expect(text).not.toContain('77,321');
    expect(text).not.toContain('5 MiB');
    expect(text).not.toContain('Within limits');
    expect(secondMount.container.querySelector('.usage-status-pill')).toBeNull();
    expect(fetchProjectUsage).toHaveBeenCalledTimes(1);
    sharedClient.clear();
  });

  it('bypasses staleTime and clears prior usage when remounted with an invalid credential', async () => {
    const sharedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15_000 } },
    });

    writeSessionToken('valid-local-token');
    vi.mocked(fetchProjectUsage).mockResolvedValueOnce(usageFixture);
    const firstMount = await mountWithClient(sharedClient);
    await act(async () => {
      await vi.waitFor(() => expect(firstMount.container.textContent).toContain('77,321'));
    });
    await firstMount.unmount();

    // Switch to an invalid credential well within the global 15s staleTime window.
    writeSessionToken('invalid-local-token');
    vi.mocked(fetchProjectUsage).mockRejectedValueOnce(
      new ProjectUsageRequestError('Access to this project is denied.', 403),
    );
    const secondMount = await mountWithClient(sharedClient);
    await act(async () => {
      await vi.waitFor(() =>
        expect(secondMount.container.textContent).toContain('Admission usage could not be loaded'),
      );
    });
    expect(fetchProjectUsage).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetchProjectUsage).mock.calls[1]?.[0]).toMatchObject({
      projectId: 'prj_local',
      token: 'invalid-local-token',
    });
    const text = secondMount.container.textContent ?? '';
    expect(text).toContain('Access to this project is denied.');
    expect(text).not.toContain('77,321');
    expect(text).not.toContain('5 MiB');
    expect(text).not.toContain('Within limits');
    expect(secondMount.container.querySelector('.usage-status-pill')).toBeNull();
    sharedClient.clear();
  });
});
