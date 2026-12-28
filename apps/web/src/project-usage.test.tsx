// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ExplorerSearch } from './event-query.js';
import { ProjectUsage } from './project-usage.js';
import { fetchProjectUsage, type ProjectUsageSummary } from './usage-client.js';
import { WorkspaceContext, type WorkspaceSnapshot } from './workspace-context.js';

vi.mock('./auth-client.js', () => ({ hostedConsole: true }));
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
  organization: 'org_one',
  project: 'prj_one',
  environment: 'production',
  range: '24h',
  source: 'live',
};

const baseUsage: ProjectUsageSummary = {
  projectId: 'prj_one',
  policyRevision: 2,
  mode: 'enforce',
  generatedAt: '2026-12-28T06:00:00.000Z',
  periodStart: '2026-12-01T00:00:00.000Z',
  periodResetAt: '2027-01-01T00:00:00.000Z',
  events: {
    confirmed: 12_500,
    pending: 250,
    limit: 100_000,
    remaining: 87_250,
  },
  bytes: {
    confirmed: 10_485_760,
    pending: 524_288,
    limit: 262_144_000,
    remaining: 251_133_952,
    unit: 'bytes',
  },
  environments: [
    {
      environment: 'production',
      events: { confirmed: 12_000, pending: 200 },
      bytes: { confirmed: 9_961_472, pending: 393_216, unit: 'bytes' },
    },
    {
      environment: 'staging',
      events: { confirmed: 500, pending: 50 },
      bytes: { confirmed: 524_288, pending: 131_072, unit: 'bytes' },
    },
  ],
  previousPeriodsPendingCount: 0,
};

const workspaceProjects = [
  {
    id: 'prj_one',
    organizationId: 'org_one',
    name: 'Storefront',
    environments: ['production', 'staging'],
  },
];

const workspaceFixtures: Record<'owner' | 'admin' | 'member' | 'viewer', WorkspaceSnapshot> = {
  owner: {
    organizations: [{ id: 'org_one', name: 'Observatory', role: 'owner' }],
    projects: workspaceProjects,
  },
  admin: {
    organizations: [{ id: 'org_one', name: 'Observatory', role: 'admin' }],
    projects: workspaceProjects,
  },
  member: {
    organizations: [{ id: 'org_one', name: 'Observatory', role: 'member' }],
    projects: workspaceProjects,
  },
  viewer: {
    organizations: [{ id: 'org_one', name: 'Observatory', role: 'viewer' }],
    projects: workspaceProjects,
  },
};

const roots: { root: Root; container: HTMLElement; client: QueryClient }[] = [];

async function mount(role: 'owner' | 'admin' | 'member' | 'viewer' = 'owner') {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container, client });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider value={workspaceFixtures[role]}>
          <ProjectUsage search={search} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>,
    );
  });
  return { container, client };
}

afterEach(async () => {
  for (const { root, container, client } of roots.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- unmount sequentially before clearing mocks.
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  }
  vi.clearAllMocks();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('ProjectUsage Console view', () => {
  it('renders loading state without zero totals and recovers on error retry', async () => {
    let rejectFirst: ((error: Error) => void) | undefined;
    vi.mocked(fetchProjectUsage).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    const { container } = await mount('viewer');
    expect(container.textContent).toContain('Loading admission usage…');
    expect(container.querySelector('progress')).toBeNull();

    await act(async () => {
      rejectFirst?.(new Error('Usage temporarily unavailable.'));
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
    });
    expect(container.textContent).toContain('Admission usage could not be loaded');
    expect(container.textContent).toContain('Usage temporarily unavailable.');

    vi.mocked(fetchProjectUsage).mockResolvedValueOnce(baseUsage);
    const retryButton = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Try again',
    );
    expect(retryButton).not.toBeUndefined();
    await act(async () => {
      retryButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
    });
    expect(container.textContent).toContain('12,500');
    expect(fetchProjectUsage).toHaveBeenCalledTimes(2);
  });

  it('shows honest binary MiB labels, progress ARIA, environment table, API guide link, and no billing CTAs', async () => {
    vi.mocked(fetchProjectUsage).mockResolvedValueOnce(baseUsage);
    const { container } = await mount('owner');
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('12,500'));
    });

    const text = container.textContent ?? '';
    expect(text).toContain('Admitted events');
    expect(text).toContain('Admitted envelope bytes');
    expect(text).toContain('Pending reconciliation');
    expect(text).toContain('10 MiB');
    expect(text).toContain('512 KiB');
    expect(text).toContain('250 MiB');
    expect(text).toContain('00:00 UTC');
    expect(text).toContain('not unique stored events');
    expect(text).toContain('ClickHouse disk bytes');
    expect(text).toContain('billable usage');
    expect(text).toContain('production');
    expect(text).toContain('staging');
    // No decimal MB mixed with binary MiB, and no billing / upgrade / physical-merge claims.
    expect(text).not.toMatch(/\b\d+(?:\.\d+)?\s*MB\b/);
    expect(text.toLowerCase()).not.toMatch(
      /checkout|pricing|subscribe|subscription|upgrade|credit card|invoice|increase limit|queryable until physical merge/,
    );
    // Previous periods pending callout hidden when 0.
    expect(text).not.toContain('earlier UTC periods');

    // Keyboard & semantic accessibility checks.
    expect(container.querySelector('h1')?.textContent).toBe('Admission usage');
    const progressBars = container.querySelectorAll('progress');
    expect(progressBars.length).toBe(2);
    expect(progressBars[0]?.getAttribute('max')).toBe('100000');
    expect(progressBars[0]?.getAttribute('value')).toBe('12750');
    expect(progressBars[1]?.getAttribute('aria-valuetext')).toContain('MiB');
    expect(container.querySelector('table caption')).not.toBeNull();
    expect(container.querySelectorAll('thead th[scope="col"]').length).toBe(5);
    expect(container.querySelector('a[href^="/api-guide"]')).not.toBeNull();
    expect(container.querySelector('a[href^="/settings"][href*="section=project"]')).not.toBeNull();
  });

  it('displays confirmed limit-reached alerts distinctly from pending-occupied exhaustion', async () => {
    vi.mocked(fetchProjectUsage).mockResolvedValueOnce({
      ...baseUsage,
      events: { confirmed: 100_000, pending: 0, limit: 100_000, remaining: 0 },
      previousPeriodsPendingCount: 3,
    });
    const confirmedView = await mount('admin');
    await act(async () => {
      await vi.waitFor(() =>
        expect(confirmedView.container.textContent).toContain('Limit reached'),
      );
    });
    const confirmedAlert =
      confirmedView.container.querySelector('[role="alert"]')?.textContent ?? '';
    expect(confirmedAlert).toContain('Monthly limit reached (admitted events)');
    expect(confirmedAlert).toContain('Confirmed admission usage has exhausted');
    expect(confirmedAlert).toContain('429');
    expect(confirmedAlert).toContain('rate_limited');
    expect(confirmedAlert).toContain('Retry-After');
    expect(confirmedAlert).not.toContain('may release allowance earlier');
    expect(confirmedView.container.textContent).toContain(
      '3 unresolved reservations from earlier UTC periods',
    );
    expect(
      confirmedView.container.querySelector('a[href^="/settings"][href*="section=project"]'),
    ).not.toBeNull();

    vi.mocked(fetchProjectUsage).mockResolvedValueOnce({
      ...baseUsage,
      events: { confirmed: 99_900, pending: 100, limit: 100_000, remaining: 0 },
      previousPeriodsPendingCount: 0,
    });
    const pendingView = await mount('admin');
    await act(async () => {
      await vi.waitFor(() =>
        expect(pendingView.container.textContent).toContain('Available allowance is currently 0'),
      );
    });
    const pendingAlert = pendingView.container.querySelector('[role="alert"]')?.textContent ?? '';
    expect(pendingAlert).toContain('Available allowance is currently 0 (admitted events)');
    expect(pendingAlert).toContain('pending reservations occupy the remaining capacity');
    expect(pendingAlert).toContain(
      'Pending reservations may release allowance earlier if definitively refused or reconciled',
    );
    expect(pendingAlert).toContain('Next UTC reset:');
    expect(pendingAlert).not.toContain('rejected with HTTP 429');
  });

  it('keeps all usage table columns visible and untruncated across narrow viewports', async () => {
    vi.mocked(fetchProjectUsage).mockResolvedValueOnce(baseUsage);
    const { container } = await mount('owner');
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('12,000'));
    });

    const cells = container.querySelectorAll('.usage-table tbody tr:first-child td');
    expect(cells.length).toBe(4);
    expect(
      Array.from(cells).map((cell) => cell.querySelector('.usage-mobile-label')?.textContent),
    ).toEqual(['Admitted events', 'Pending events', 'Admitted envelope bytes', 'Pending bytes']);
    expect(cells[2]?.textContent).toContain('9,961,472 B');
    expect(cells[3]?.textContent).toContain('393,216 B');

    const css = readFileSync(resolve(process.cwd(), 'src/styles.css'), 'utf8');
    const lastGlobalHide = css.lastIndexOf('th:nth-child(5),\n  td:nth-child(5)');
    const usageTableStart = css.indexOf('.usage-table {');
    expect(lastGlobalHide).toBeGreaterThan(-1);
    expect(usageTableStart).toBeGreaterThan(lastGlobalHide);
    const usageCss = css.slice(usageTableStart);
    expect(usageCss).toContain('table-layout: auto;');
    expect(usageCss).toContain(
      ':is(:first-child, :nth-child(2), :nth-child(3), :nth-child(4), :nth-child(5))',
    );
    expect(usageCss).toContain('display: table-cell;');
    expect(usageCss).toContain('overflow: visible;');
    expect(usageCss).toContain('text-overflow: clip;');
    expect(usageCss).toContain('@media (max-width: 640px)');
    expect(usageCss).toContain('display: block;');
    expect(usageCss).not.toMatch(/\.usage-table[^{]*\{[^}]*display:\s*none/);
  });

  it('renders off mode and shadow mode honestly', async () => {
    vi.mocked(fetchProjectUsage).mockResolvedValueOnce({
      ...baseUsage,
      policyRevision: null,
      mode: 'off',
      events: { confirmed: 0, pending: 0, limit: null, remaining: null },
      bytes: { confirmed: 0, pending: 0, limit: null, remaining: null, unit: 'bytes' },
      environments: [],
    });
    const offView = await mount('owner');
    await act(async () => {
      await vi.waitFor(() => expect(offView.container.textContent).toContain('Quotas off'));
    });
    expect(offView.container.textContent).toContain('Not configured (quotas off)');
    expect(offView.container.textContent).toContain('None configured');
    expect(offView.container.querySelector('[role="alert"]')).toBeNull();
    expect(offView.container.querySelector('progress')).toBeNull();

    vi.mocked(fetchProjectUsage).mockResolvedValueOnce({
      ...baseUsage,
      mode: 'shadow',
      events: { confirmed: 100_050, pending: 0, limit: 100_000, remaining: 0 },
    });
    const shadowView = await mount('owner');
    await act(async () => {
      await vi.waitFor(() =>
        expect(shadowView.container.textContent).toContain('Shadow observation'),
      );
    });
    expect(shadowView.container.textContent).toContain('Shadow threshold reached');
    expect(shadowView.container.textContent).toContain('envelopes continue to be admitted');
    expect(shadowView.container.querySelector('[role="alert"]')).toBeNull();
  });

  it('hides key management and mutation controls from Member and Viewer roles', async () => {
    for (const role of ['member', 'viewer'] as const) {
      vi.mocked(fetchProjectUsage).mockResolvedValueOnce(baseUsage);
      // oxlint-disable-next-line no-await-in-loop -- mount each role independently.
      const { container } = await mount(role);
      // oxlint-disable-next-line no-await-in-loop -- wait for each role's query render.
      await act(async () => {
        await vi.waitFor(() => expect(container.textContent).toContain('12,500'));
      });
      expect(container.querySelector('a[href*="section=project"]')).toBeNull();
      expect(container.querySelector('form')).toBeNull();
      expect(container.textContent).not.toContain('Manage browser write keys');
    }
  });
});
