import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiApp } from './app.js';
import {
  ApiTokenAccessDeniedError,
  ApiTokenNotFoundError,
  createMachineRateLimiter,
  type ApiTokenStore,
  type ApiTokenSummary,
  type MachineTokenAuthorizer,
} from './api-tokens.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import type { IssueLifecycleStore } from './issue-lifecycle.js';
import type { WorkspaceStore } from './workspaces.js';

const origin = 'https://console.spectro.example';
const cookie = '__Host-spectro-session=test-session';
const rawToken = `spk_${'A'.repeat(43)}`;
const metadata: ApiTokenSummary = {
  id: 'tok_ci',
  organizationId: 'org_one',
  label: 'CI investigation',
  tokenHint: 'spk_AAAAAAAA…AAAA',
  scopes: ['telemetry:read'],
  projectIds: ['prj_checkout'],
  environments: ['production'],
  createdBy: 'usr_owner',
  createdAt: '2026-12-20T00:00:00.000Z',
  expiresAt: '2027-03-20T00:00:00.000Z',
  revokedAt: null,
  lastUsedAt: null,
};
const apps: ReturnType<typeof createApiApp>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function hostedAuth(overrides: Partial<HostedAuthOptions['controlPlane']> = {}): HostedAuthOptions {
  return {
    publicOrigin: origin,
    csrfSecret: 'a-secret-with-at-least-thirty-two-bytes',
    oidc: {
      authorizationUrl: async () => new URL('https://issuer.example/authorize'),
      exchange: async () => ({ issuer: 'https://issuer.example', subject: 'test' }),
    },
    controlPlane: {
      createLoginAttempt: async () => {},
      consumeLoginAttempt: async () => undefined,
      findOrCreateUser: async () => 'usr_owner',
      createSession: async () => 'test-session',
      resolveSession: vi.fn<HostedAuthOptions['controlPlane']['resolveSession']>(async (token) =>
        token === 'test-session' ? { userId: 'usr_owner' } : undefined,
      ),
      authorizeProject: vi.fn<HostedAuthOptions['controlPlane']['authorizeProject']>(async () => ({
        userId: 'usr_owner',
      })),
      revokeSession: vi.fn<HostedAuthOptions['controlPlane']['revokeSession']>(async () => {}),
      ...overrides,
    },
  };
}

async function setup() {
  const auth = hostedAuth();
  const store: ApiTokenStore = {
    list: vi.fn<ApiTokenStore['list']>(async () => ({ data: [metadata] })),
    create: vi.fn<ApiTokenStore['create']>(async () => ({ token: rawToken, metadata })),
    revoke: vi.fn<ApiTokenStore['revoke']>(async () => {}),
  };
  const workspaceStore: WorkspaceStore = {
    listOrganizations: vi.fn<WorkspaceStore['listOrganizations']>(async () => ({ data: [] })),
    createOrganization: vi.fn<WorkspaceStore['createOrganization']>(async () => ({
      id: 'org_new',
      name: 'New',
      role: 'owner',
    })),
    listProjects: vi.fn<WorkspaceStore['listProjects']>(async () => ({ data: [] })),
    createProject: vi.fn<WorkspaceStore['createProject']>(async () => {
      throw new Error('not used');
    }),
  };
  const machineTokenAuthorizer = authorizedAuthorizer();
  const app = createApiApp({
    hostedAuth: auth,
    apiTokenStore: store,
    machineTokenAuthorizer,
    workspaceStore,
  });
  apps.push(app);
  const session = await app.inject({ method: 'GET', url: '/v1/auth/session', headers: { cookie } });
  const csrf = session.json<{ csrfToken: string }>().csrfToken;
  return {
    app,
    auth,
    store,
    workspaceStore,
    machineTokenAuthorizer,
    headers: { cookie, origin, 'x-csrf-token': csrf },
    path: '/v1/organizations/org_one/api-tokens',
  };
}

describe('organization API token management', () => {
  it('returns plaintext once and lists only bounded metadata', async () => {
    const { app, store, headers, path } = await setup();
    const created = await app.inject({
      method: 'POST',
      url: path,
      headers,
      payload: {
        label: ' CI investigation ',
        scopes: ['telemetry:read'],
        projectIds: ['prj_checkout'],
        environments: ['production'],
        expiresInDays: 90,
      },
    });

    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.json()).toEqual({ token: rawToken, metadata });
    expect(store.create).toHaveBeenCalledWith({
      userId: 'usr_owner',
      organizationId: 'org_one',
      label: 'CI investigation',
      scopes: ['telemetry:read'],
      projectIds: ['prj_checkout'],
      environments: ['production'],
      expiresInDays: 90,
    });

    const listed = await app.inject({ method: 'GET', url: `${path}?limit=1`, headers: { cookie } });
    expect(listed.statusCode).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.json()).toEqual({ data: [metadata] });
    expect(listed.body).not.toContain(rawToken);
    expect(listed.body).not.toContain('verifier');
  });

  it('requires a human session and same-origin CSRF for create and revoke', async () => {
    const { app, store, headers, path } = await setup();
    const payload = { label: 'CI', scopes: ['telemetry:read'] };
    expect((await app.inject({ method: 'POST', url: path, payload })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `${path}/tok_ci`,
          headers: { authorization: `Bearer ${rawToken}` },
        })
      ).statusCode,
    ).toBe(403);
    for (const invalidHeaders of [
      { cookie, origin },
      { ...headers, origin: 'https://attacker.example' },
      { ...headers, 'x-csrf-token': 'wrong-token' },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- exercise independent CSRF variants.
      const response = await app.inject({
        method: 'POST',
        url: path,
        headers: invalidHeaders,
        payload,
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'csrf_invalid' } });
    }
    expect(store.create).not.toHaveBeenCalled();
    expect(store.revoke).not.toHaveBeenCalled();
  });

  it('rejects dual credentials on token, organization, and session routes without mutations', async () => {
    const { app, auth, store, workspaceStore, machineTokenAuthorizer, headers, path } =
      await setup();
    const dualHeaders = { ...headers, authorization: `Bearer ${rawToken}` };
    const responses = await Promise.all([
      app.inject({ method: 'GET', url: path, headers: dualHeaders }),
      app.inject({
        method: 'POST',
        url: path,
        headers: dualHeaders,
        payload: { label: 'Unauthorized creation', scopes: ['telemetry:read'] },
      }),
      app.inject({ method: 'DELETE', url: `${path}/tok_ci`, headers: dualHeaders }),
      app.inject({ method: 'GET', url: '/v1/organizations', headers: dualHeaders }),
      app.inject({
        method: 'POST',
        url: '/v1/organizations',
        headers: dualHeaders,
        payload: { name: 'Unauthorized organization' },
      }),
      app.inject({ method: 'GET', url: '/v1/auth/session', headers: dualHeaders }),
      app.inject({ method: 'POST', url: '/v1/auth/logout', headers: dualHeaders }),
    ]);

    expect(responses.map((response) => response.statusCode)).toEqual(Array(7).fill(403));
    for (const response of responses) {
      expect(response.json()).toEqual({
        error: {
          code: 'forbidden',
          message: 'Machine credentials are not accepted on this endpoint.',
        },
      });
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(store.list).not.toHaveBeenCalled();
    expect(store.create).not.toHaveBeenCalled();
    expect(store.revoke).not.toHaveBeenCalled();
    expect(workspaceStore.listOrganizations).not.toHaveBeenCalled();
    expect(workspaceStore.createOrganization).not.toHaveBeenCalled();
    expect(auth.controlPlane.revokeSession).not.toHaveBeenCalled();
    expect(machineTokenAuthorizer.authorize).not.toHaveBeenCalled();
  });

  it('rejects unknown, duplicate, unbounded, and authority-bearing fields', async () => {
    const { app, store, headers, path } = await setup();
    const payloads = [
      { label: 'CI', scopes: [] },
      { label: 'CI', scopes: ['telemetry:write'] },
      { label: 'CI', scopes: ['telemetry:read', 'telemetry:read'] },
      { label: 'CI', scopes: ['telemetry:read'], projectIds: ['prj_one', 'prj_one'] },
      { label: 'CI', scopes: ['telemetry:read'], environments: [''] },
      { label: 'CI', scopes: ['telemetry:read'], expiresInDays: 0 },
      { label: 'CI', scopes: ['telemetry:read'], expiresInDays: 366 },
      {
        label: 'CI',
        scopes: ['telemetry:read'],
        expiresInDays: 30,
        expiresAt: '2027-01-20T00:00:00.000Z',
      },
      { label: 'CI', scopes: ['telemetry:read'], createdBy: 'usr_other' },
    ];
    for (const payload of payloads) {
      // oxlint-disable-next-line no-await-in-loop -- invalid request matrix.
      expect((await app.inject({ method: 'POST', url: path, headers, payload })).statusCode).toBe(
        400,
      );
    }
    expect(store.create).not.toHaveBeenCalled();
  });

  it('supports idempotent revocation, organization 404s, and stable role failures', async () => {
    const { app, store, headers, path } = await setup();
    expect(
      (await app.inject({ method: 'DELETE', url: `${path}/tok_ci`, headers })).statusCode,
    ).toBe(204);
    expect(
      (await app.inject({ method: 'DELETE', url: `${path}/tok_ci`, headers })).statusCode,
    ).toBe(204);
    vi.mocked(store.revoke).mockRejectedValueOnce(new ApiTokenNotFoundError());
    expect(
      (await app.inject({ method: 'DELETE', url: `${path}/tok_other`, headers })).statusCode,
    ).toBe(404);
    vi.mocked(store.list).mockRejectedValueOnce(new ApiTokenAccessDeniedError());
    const denied = await app.inject({ method: 'GET', url: path, headers: { cookie } });
    expect(denied.statusCode).toBe(403);
  });

  it('fails closed without exposing private storage diagnostics', async () => {
    const { app, store, headers, path } = await setup();
    vi.mocked(store.create).mockRejectedValueOnce(new Error('private verifier details'));
    const response = await app.inject({
      method: 'POST',
      url: path,
      headers,
      payload: { label: 'CI', scopes: ['telemetry:read'] },
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private');
    expect(response.json()).toMatchObject({ error: { code: 'control_plane_unavailable' } });
  });
});

function machineApp(
  authorizer: MachineTokenAuthorizer | undefined,
  options: { readonly rateLimit?: { limit: number; windowMs: number; now?: () => number } } = {},
) {
  const auth = hostedAuth();
  const issueLifecycleStore: IssueLifecycleStore = {
    getMany: async () => new Map(),
    history: async () => [],
    set: vi.fn<IssueLifecycleStore['set']>(async (input) => ({
      fingerprint: input.fingerprint,
      status: input.status,
      updatedAt: '2026-12-20T00:00:00.000Z',
    })),
  };
  const app = createApiApp({
    hostedAuth: auth,
    ...(authorizer === undefined ? {} : { machineTokenAuthorizer: authorizer }),
    ...(options.rateLimit === undefined ? {} : { machineRateLimit: options.rateLimit }),
    eventStore: { list: async () => ({ data: [] }) },
    liveStore: { list: async (query) => ({ data: [], from: query.from, to: query.to }) },
    issueStore: { list: async () => ({ data: [] }) },
    performanceStore: { list: async () => ({ data: [] }) },
    networkStore: { list: async () => ({ data: [] }) },
    releaseStore: { list: async () => ({ data: [] }) },
    issueLifecycleStore,
  });
  apps.push(app);
  return { app, auth, issueLifecycleStore };
}

function authorizedAuthorizer(): MachineTokenAuthorizer {
  return {
    authorize: vi.fn<MachineTokenAuthorizer['authorize']>(async () => ({
      status: 'authorized' as const,
      tokenId: 'tok_ci',
      lastUsedAt: new Date(),
    })),
    touchLastUsed: vi.fn<MachineTokenAuthorizer['touchLastUsed']>(async () => {}),
  };
}

const eventTelemetryPath =
  '/v1/projects/prj_checkout/events?environment=production&from=100&to=200';
const telemetryPaths = [
  eventTelemetryPath,
  '/v1/projects/prj_checkout/issues?environment=production&from=100&to=200',
  `/v1/projects/prj_checkout/issues/${'a'.repeat(32)}/history?environment=production`,
  '/v1/projects/prj_checkout/performance?environment=production&from=100&to=200',
  '/v1/projects/prj_checkout/network?environment=production&from=100&to=200',
  '/v1/projects/prj_checkout/releases?environment=production&from=100&to=200',
  '/v1/projects/prj_checkout/live?environment=production',
];

describe('machine Product API authentication', () => {
  it('declares telemetry:read on every read-only telemetry route', async () => {
    const authorizer = authorizedAuthorizer();
    const { app } = machineApp(authorizer);
    for (const url of telemetryPaths) {
      // oxlint-disable-next-line no-await-in-loop -- verify each explicit route declaration.
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${rawToken}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
    }
    expect(authorizer.authorize).toHaveBeenCalledTimes(telemetryPaths.length);
    expect(authorizer.authorize).toHaveBeenCalledWith({
      token: rawToken,
      projectId: 'prj_checkout',
      environment: 'production',
      scope: 'telemetry:read',
    });
  });

  it('never falls back to a Console cookie for a malformed, revoked, or expired header', async () => {
    const authorizer = authorizedAuthorizer();
    vi.mocked(authorizer.authorize).mockResolvedValue({ status: 'unauthorized' });
    const { app, auth } = machineApp(authorizer);
    for (const authorization of ['Bearer malformed', `Bearer ${rawToken}`]) {
      // oxlint-disable-next-line no-await-in-loop -- malformed and unresolved credentials share precedence.
      const response = await app.inject({
        method: 'GET',
        url: eventTelemetryPath,
        headers: { authorization, cookie },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_token' } });
      expect(response.body).not.toContain(rawToken);
    }
    expect(auth.controlPlane.resolveSession).not.toHaveBeenCalled();
    expect(auth.controlPlane.authorizeProject).not.toHaveBeenCalled();
  });

  it('keeps the existing cookie flow when no Authorization header is present', async () => {
    const authorizer = authorizedAuthorizer();
    const { app, auth } = machineApp(authorizer);
    const response = await app.inject({
      method: 'GET',
      url: eventTelemetryPath,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(authorizer.authorize).not.toHaveBeenCalled();
    expect(auth.controlPlane.authorizeProject).toHaveBeenCalled();
  });

  it('rejects releases:write-only credentials on telemetry and all machine credentials on mutations', async () => {
    const authorizer = authorizedAuthorizer();
    vi.mocked(authorizer.authorize).mockResolvedValue({ status: 'forbidden' });
    const { app } = machineApp(authorizer);
    const denied = await app.inject({
      method: 'GET',
      url: eventTelemetryPath,
      headers: { authorization: `Bearer ${rawToken}` },
    });
    expect(denied.statusCode).toBe(403);
    const mutation = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/prj_checkout/issues/${'a'.repeat(32)}`,
      headers: { authorization: `Bearer ${rawToken}` },
      payload: { environment: 'production', status: 'resolved' },
    });
    expect(mutation.statusCode).toBe(403);
    expect(authorizer.authorize).toHaveBeenCalledTimes(1);
  });

  it('rejects dual credentials on issue mutations without changing lifecycle state', async () => {
    const authorizer = authorizedAuthorizer();
    const { app, auth, issueLifecycleStore } = machineApp(authorizer);
    const session = await app.inject({
      method: 'GET',
      url: '/v1/auth/session',
      headers: { cookie },
    });
    const csrf = session.json<{ csrfToken: string }>().csrfToken;
    const response = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/prj_checkout/issues/${'a'.repeat(32)}`,
      headers: {
        cookie,
        origin,
        'x-csrf-token': csrf,
        authorization: `Bearer ${rawToken}`,
      },
      payload: { environment: 'production', status: 'resolved' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: {
        code: 'forbidden',
        message: 'Machine credentials are not accepted on this endpoint.',
      },
    });
    expect(issueLifecycleStore.set).not.toHaveBeenCalled();
    expect(authorizer.authorize).not.toHaveBeenCalled();
    expect(auth.controlPlane.authorizeProject).not.toHaveBeenCalled();
  });

  it('fails closed when machine configuration or its lookup is unavailable', async () => {
    const missing = machineApp(undefined);
    const missingResponse = await missing.app.inject({
      method: 'GET',
      url: eventTelemetryPath,
      headers: { authorization: `Bearer ${rawToken}` },
    });
    expect(missingResponse.statusCode).toBe(503);

    const authorizer = authorizedAuthorizer();
    vi.mocked(authorizer.authorize).mockRejectedValue(new Error(`private ${rawToken}`));
    const failing = machineApp(authorizer);
    const response = await failing.app.inject({
      method: 'GET',
      url: eventTelemetryPath,
      headers: { authorization: `Bearer ${rawToken}` },
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: { code: 'authorization_unavailable' } });
    expect(response.body).not.toContain(rawToken);
  });

  it('rate-limits each token with Retry-After and without credential disclosure', async () => {
    const authorizer = authorizedAuthorizer();
    const { app } = machineApp(authorizer, {
      rateLimit: { limit: 2, windowMs: 60_000, now: () => 0 },
    });
    const responses = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- deterministic token-bucket sequence.
      const response = await app.inject({
        method: 'GET',
        url: eventTelemetryPath,
        headers: { authorization: `Bearer ${rawToken}` },
      });
      responses.push(response);
    }
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 429]);
    const limited = responses[2];
    expect(limited?.headers['retry-after']).toBe('30');
    expect(limited?.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect(limited?.body).not.toContain(rawToken);
  });

  it('touches stale last-used bookkeeping without awaiting its failure or latency', async () => {
    const authorizer = authorizedAuthorizer();
    vi.mocked(authorizer.authorize).mockResolvedValue({
      status: 'authorized',
      tokenId: 'tok_ci',
      lastUsedAt: null,
    });
    vi.mocked(authorizer.touchLastUsed).mockRejectedValue(new Error('bookkeeping unavailable'));
    const { app } = machineApp(authorizer);
    const response = await app.inject({
      method: 'GET',
      url: eventTelemetryPath,
      headers: { authorization: `Bearer ${rawToken}` },
    });
    expect(response.statusCode).toBe(200);
    await Promise.resolve();
    expect(authorizer.touchLastUsed).toHaveBeenCalledWith('tok_ci');
  });
});

describe('bounded in-memory machine rate limiter', () => {
  it('refills over time and bounds token entries', () => {
    let now = 0;
    const limit = createMachineRateLimiter({
      limit: 1,
      windowMs: 1_000,
      maxEntries: 1,
      now: () => now,
    });
    expect(limit('tok_one')).toEqual({ allowed: true });
    expect(limit('tok_one')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    expect(limit('tok_two')).toEqual({ allowed: true });
    now = 1_000;
    expect(limit('tok_two')).toEqual({ allowed: true });
  });
});
