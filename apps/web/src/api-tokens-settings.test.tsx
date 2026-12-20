// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createApiToken,
  fetchApiTokens,
  revokeApiToken,
  type CreatedApiToken,
} from './api-token-client.js';
import {
  ApiTokensSettings,
  apiTokenStatus,
  environmentsForProjects,
} from './api-tokens-settings.js';
import type { SettingsSearch } from './settings-navigation.js';
import { WorkspaceContext } from './workspace-context.js';

vi.mock('./auth-client.js', () => ({ hostedConsole: true }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...props }: { children?: React.ReactNode }) => <a {...props}>{children}</a>,
}));
vi.mock('./api-token-client.js', () => ({
  createApiToken: vi.fn<typeof createApiToken>(),
  fetchApiTokens: vi.fn<typeof fetchApiTokens>(),
  revokeApiToken: vi.fn<typeof revokeApiToken>(),
}));

const rawToken = `spk_${'S'.repeat(43)}`;
const created: CreatedApiToken = {
  token: rawToken,
  metadata: {
    id: 'tok_once',
    organizationId: 'org_one',
    label: 'CI automation',
    tokenHint: 'spk_SSSSSSSS…SSSS',
    scopes: ['telemetry:read'],
    projectIds: [],
    environments: [],
    createdBy: 'usr_owner',
    createdAt: '2026-12-20T00:00:00.000Z',
    expiresAt: '2027-03-20T00:00:00.000Z',
    revokedAt: null,
    lastUsedAt: null,
  },
};
const search: SettingsSearch = {
  organization: 'org_one',
  project: 'prj_one',
  environment: 'production',
  range: '24h',
  source: 'live',
  section: 'tokens',
};
const roots: { root: Root; container: HTMLElement; client: QueryClient }[] = [];
const workspaceProjects = [
  {
    id: 'prj_one',
    organizationId: 'org_one',
    name: 'Storefront',
    environments: ['production', 'staging'],
  },
];
const workspaceFixtures = {
  owner: {
    organizations: [{ id: 'org_one', name: 'Example', role: 'owner' }],
    projects: workspaceProjects,
  },
  viewer: {
    organizations: [{ id: 'org_one', name: 'Example', role: 'viewer' }],
    projects: workspaceProjects,
  },
} as const;

async function mount(role: 'owner' | 'viewer') {
  vi.mocked(fetchApiTokens).mockResolvedValue({ data: [] });
  vi.mocked(createApiToken).mockResolvedValue(created);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push({ root, container, client });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider value={workspaceFixtures[role]}>
          <ApiTokensSettings search={search} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return container;
}

afterEach(async () => {
  for (const { root, container, client } of roots.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- each mounted root must be disposed before storage cleanup.
    await act(async () => root.unmount());
    container.remove();
    client.clear();
  }
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('API token settings', () => {
  it('shows plaintext once, acknowledges its removal, and never persists it', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = await mount('owner');
    await act(async () => {
      await vi.waitFor(() => expect(container.textContent).toContain('Create token'));
    });
    const createButton = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Create token',
    );
    expect(createButton).toBeDefined();
    await act(async () => createButton?.click());
    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(createApiToken).toHaveBeenCalledWith(
      {
        organizationId: 'org_one',
        label: 'CI automation',
        scopes: ['telemetry:read'],
        projectIds: [],
        environments: [],
        expiresInDays: 90,
      },
      expect.objectContaining({ client: expect.anything() }),
    );
    expect(container.textContent).toContain(rawToken);
    expect(container.textContent).toContain('cannot show this token again');
    expect(localStorage.getItem(rawToken)).toBeNull();
    expect(sessionStorage.getItem(rawToken)).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(window.location.href).not.toContain(rawToken);

    const acknowledge = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'I have saved this token',
    );
    expect(acknowledge).toBeDefined();
    await act(async () => acknowledge?.click());
    expect(container.textContent).not.toContain(rawToken);
  });

  it('keeps non-admin token settings read-only', async () => {
    const container = await mount('viewer');
    expect(container.textContent).toContain('Read-only access');
    expect(container.textContent).toContain('Only organization Owners and Admins');
    expect(container.textContent).not.toContain('Create token');
    expect(fetchApiTokens).not.toHaveBeenCalled();
  });

  it('derives environment allowlists and lifecycle status deterministically', () => {
    const projectFixtures = [
      {
        id: 'prj_one',
        organizationId: 'org_one',
        name: 'One',
        environments: ['staging', 'production'],
      },
      {
        id: 'prj_two',
        organizationId: 'org_one',
        name: 'Two',
        environments: ['production', 'development'],
      },
    ];
    expect(environmentsForProjects(projectFixtures, [])).toEqual([
      'development',
      'production',
      'staging',
    ]);
    expect(environmentsForProjects(projectFixtures, ['prj_two'])).toEqual([
      'development',
      'production',
    ]);
    expect(apiTokenStatus({ expiresAt: '2027-01-01T00:00:00.000Z', revokedAt: null }, 0)).toBe(
      'Active',
    );
    expect(apiTokenStatus({ expiresAt: '1970-01-01T00:00:00.000Z', revokedAt: null }, 1)).toBe(
      'Expired',
    );
    expect(
      apiTokenStatus(
        { expiresAt: '2027-01-01T00:00:00.000Z', revokedAt: '2026-12-20T00:00:00.000Z' },
        0,
      ),
    ).toBe('Revoked');
  });
});
