// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createAlertChannel,
  createAlertRule,
  fetchAlertChannels,
  fetchAlertDeliveries,
  fetchAlertRules,
  updateAlertChannel,
  updateAlertRule,
} from './alert-client.js';
import { AlertSettings } from './alert-settings.js';
import type { ExplorerSearch } from './event-query.js';
import { WorkspaceContext, type WorkspaceSnapshot } from './workspace-context.js';

vi.mock('./auth-client.js', () => ({ hostedConsole: true }));
vi.mock('./alert-client.js', () => ({
  createAlertChannel: vi.fn<typeof createAlertChannel>(),
  createAlertRule: vi.fn<typeof createAlertRule>(),
  fetchAlertChannels: vi.fn<typeof fetchAlertChannels>(),
  fetchAlertDeliveries: vi.fn<typeof fetchAlertDeliveries>(),
  fetchAlertRules: vi.fn<typeof fetchAlertRules>(),
  updateAlertChannel: vi.fn<typeof updateAlertChannel>(),
  updateAlertRule: vi.fn<typeof updateAlertRule>(),
}));

const search: ExplorerSearch = {
  organization: 'org_one',
  project: 'prj_one',
  environment: 'production',
  range: '24h',
  source: 'live',
};
const workspaceProjects = [
  { id: 'prj_one', organizationId: 'org_one', name: 'Storefront', environments: ['production'] },
];
const workspaceFixtures: Record<'owner' | 'viewer', WorkspaceSnapshot> = {
  owner: {
    organizations: [{ id: 'org_one', name: 'Example', role: 'owner' }],
    projects: workspaceProjects,
  },
  viewer: {
    organizations: [{ id: 'org_one', name: 'Example', role: 'viewer' }],
    projects: workspaceProjects,
  },
};
const roots: { root: Root; container: HTMLElement; client: QueryClient }[] = [];

async function mount(role: 'owner' | 'viewer' = 'owner') {
  vi.mocked(fetchAlertChannels).mockResolvedValue([
    {
      id: 'nch_one',
      type: 'webhook',
      label: 'On call',
      destinationHint: 'alerts.example',
      enabled: true,
      revision: 1,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ]);
  vi.mocked(fetchAlertRules).mockResolvedValue([
    {
      id: 'alr_one',
      type: 'new_issue',
      label: 'New issue',
      config: { cooldownSeconds: 300 },
      channelIds: ['nch_one'],
      enabled: true,
      revision: 1,
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
  ]);
  vi.mocked(fetchAlertDeliveries).mockResolvedValue({
    data: [
      {
        id: 'dlv_one',
        sequence: 1,
        ruleId: 'alr_one',
        ruleLabel: 'New issue',
        channelId: 'nch_one',
        channelLabel: 'On call',
        ruleType: 'new_issue',
        state: 'retrying',
        attemptCount: 2,
        nextAttemptAt: '2026-12-20T00:01:00.000Z',
        lastErrorCode: 'timeout',
        createdAt: '2026-12-20T00:00:00.000Z',
        deliveredAt: null,
      },
    ],
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container, client });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider value={workspaceFixtures[role]}>
          <AlertSettings search={search} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return container;
}

afterEach(async () => {
  for (const { root, container, client } of roots.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- dispose each mounted root before resetting mocks.
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  }
  vi.clearAllMocks();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('AlertSettings', () => {
  it('shows redacted channels, rule controls, and recent delivery status', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = await mount();
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('alerts.example'));
    });
    expect(container.textContent).toContain('Notification channels');
    expect(container.textContent).toContain('New issue');
    expect(container.textContent).toContain('retrying');
    expect(container.textContent).toContain('timeout');
    expect(container.textContent).not.toContain('signing-secret-value');

    vi.mocked(updateAlertChannel).mockResolvedValue(undefined);
    const channelRow = Array.from(container.querySelectorAll('article')).find((row) =>
      row.textContent?.includes('alerts.example'),
    );
    const toggle = channelRow?.querySelector('input[type="checkbox"]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(updateAlertChannel).toHaveBeenCalledWith(
      { projectId: 'prj_one', environment: 'production' },
      'nch_one',
      { enabled: false },
    );
  });

  it('denies management controls to Viewers without issuing alert queries', async () => {
    const container = await mount('viewer');
    expect(container.textContent).toContain('Only organization Owners and Admins');
    expect(container.querySelector('form')).toBeNull();
    expect(fetchAlertChannels).not.toHaveBeenCalled();
    expect(fetchAlertRules).not.toHaveBeenCalled();
    expect(fetchAlertDeliveries).not.toHaveBeenCalled();
  });
});
