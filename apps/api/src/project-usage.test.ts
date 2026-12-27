import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MachineTokenAuthorizer } from './api-tokens.js';
import { createApiApp } from './app.js';
import { StaticProjectAuthorizer } from './auth.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import { parseProjectUsageRow } from './postgres-project-usage.js';
import {
  ProjectUsageAccessDeniedError,
  ProjectUsageQuotaUnavailableError,
  type ProjectUsageStore,
  type ProjectUsageSummary,
} from './project-usage.js';

const origin = 'https://console.spectro.example';
const rawMachineToken = `spk_${'M'.repeat(43)}`;
const rawSecret = `spk_${'S'.repeat(43)}`;

const sampleUsage: ProjectUsageSummary = {
  projectId: 'prj_alpha',
  policyRevision: 3,
  mode: 'enforce',
  generatedAt: '2026-12-28T06:00:00.000Z',
  periodStart: '2026-12-01T00:00:00.000Z',
  periodResetAt: '2027-01-01T00:00:00.000Z',
  events: {
    confirmed: 420,
    pending: 30,
    limit: 100_000,
    remaining: 99_550,
  },
  bytes: {
    confirmed: 256_000,
    pending: 16_384,
    limit: 262_144_000,
    remaining: 261_871_616,
    unit: 'bytes',
  },
  environments: [
    {
      environment: 'production',
      events: { confirmed: 400, pending: 20 },
      bytes: { confirmed: 240_000, pending: 10_240, unit: 'bytes' },
    },
    {
      environment: 'staging',
      events: { confirmed: 20, pending: 10 },
      bytes: { confirmed: 16_000, pending: 6_144, unit: 'bytes' },
    },
  ],
  previousPeriodsPendingCount: 1,
};

const apps: ReturnType<typeof createApiApp>[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function createHostedSetup(options?: {
  readonly machineTokenAuthorizer?: MachineTokenAuthorizer;
  readonly machineRateLimit?: { readonly limit: number; readonly windowMs: number };
  readonly store?: ProjectUsageStore;
  readonly sessionUsers?: Readonly<Record<string, string>>;
}) {
  const sessionUsers = options?.sessionUsers ?? {
    'session-owner': 'usr_owner',
    'session-admin': 'usr_admin',
    'session-member': 'usr_member',
    'session-viewer': 'usr_viewer',
    'session-outsider': 'usr_outsider',
  };
  const auth: HostedAuthOptions = {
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
      createSession: async () => 'session-owner',
      resolveSession: vi.fn<HostedAuthOptions['controlPlane']['resolveSession']>(async (token) => {
        const userId = sessionUsers[token];
        return userId === undefined ? undefined : { userId };
      }),
      authorizeProject: async () => undefined,
      revokeSession: async () => {},
    },
  };
  const store: ProjectUsageStore = options?.store ?? {
    getForUser: vi.fn<ProjectUsageStore['getForUser']>(async ({ userId, projectId }) => {
      if (userId === 'usr_outsider' || projectId !== 'prj_alpha') {
        throw new ProjectUsageAccessDeniedError();
      }
      return sampleUsage;
    }),
    getForProject: vi.fn<ProjectUsageStore['getForProject']>(async ({ projectId }) => {
      if (projectId !== 'prj_alpha') {
        throw new ProjectUsageAccessDeniedError();
      }
      return sampleUsage;
    }),
  };
  const app = createApiApp({
    hostedAuth: auth,
    projectUsageStore: store,
    ...(options?.machineTokenAuthorizer === undefined
      ? {}
      : { machineTokenAuthorizer: options.machineTokenAuthorizer }),
    ...(options?.machineRateLimit === undefined
      ? {}
      : { machineRateLimit: options.machineRateLimit }),
  });
  apps.push(app);
  return { app, auth, store };
}

describe('GET /v1/projects/:projectId/usage', () => {
  it('allows all organization roles with project:read via Console session with no-store', async () => {
    const { app, store } = createHostedSetup();
    for (const [session, userId] of [
      ['session-owner', 'usr_owner'],
      ['session-admin', 'usr_admin'],
      ['session-member', 'usr_member'],
      ['session-viewer', 'usr_viewer'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- check each role independently.
      const response = await app.inject({
        method: 'GET',
        url: '/v1/projects/prj_alpha/usage',
        headers: { cookie: `__Host-spectro-session=${session}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual(sampleUsage);
      expect(store.getForUser).toHaveBeenCalledWith({ userId, projectId: 'prj_alpha' });
      expect(response.body).not.toContain(rawSecret);
      expect(response.body).not.toContain('verifier');
    }
  });

  it('rejects missing or invalid Console sessions with 401 and no-store', async () => {
    const { app, store } = createHostedSetup();
    const missing = await app.inject({ method: 'GET', url: '/v1/projects/prj_alpha/usage' });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['cache-control']).toBe('no-store');

    const invalid = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { cookie: '__Host-spectro-session=unknown-session' },
    });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.headers['cache-control']).toBe('no-store');
    expect(store.getForUser).not.toHaveBeenCalled();
  });

  it('returns identical non-enumerating 403 responses for cross-tenant and unknown projects', async () => {
    const { app } = createHostedSetup();
    const crossTenant = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { cookie: '__Host-spectro-session=session-outsider' },
    });
    const unknown = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_nonexistent/usage',
      headers: { cookie: '__Host-spectro-session=session-outsider' },
    });
    expect(crossTenant.statusCode).toBe(403);
    expect(unknown.statusCode).toBe(403);
    expect(crossTenant.headers['cache-control']).toBe('no-store');
    expect(unknown.headers['cache-control']).toBe('no-store');
    expect(crossTenant.json()).toEqual({
      error: { code: 'forbidden', message: 'Access to this project is denied.' },
    });
    expect(unknown.json()).toEqual(crossTenant.json());
  });

  it('rejects malformed project IDs and unexpected query parameters with 400', async () => {
    const { app, store } = createHostedSetup();
    for (const url of [
      '/v1/projects/invalid-id/usage',
      '/v1/projects/prj_alpha/usage?environment=production',
      '/v1/projects/prj_alpha/usage?asOf=0',
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- exercise validation matrix sequentially.
      const response = await app.inject({
        method: 'GET',
        url,
        headers: { cookie: '__Host-spectro-session=session-owner' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toMatchObject({ error: { code: 'invalid_request' } });
    }
    expect(store.getForUser).not.toHaveBeenCalled();
  });

  it('gives Authorization headers precedence over Console cookies and enforces machine token rules', async () => {
    const touchLastUsed = vi.fn<MachineTokenAuthorizer['touchLastUsed']>(async () => {});
    const authorizeProject = vi.fn<NonNullable<MachineTokenAuthorizer['authorizeProject']>>(
      async ({ token, projectId, scope }) => {
        expect(scope).toBe('telemetry:read');
        if (token !== rawMachineToken) return { status: 'unauthorized' };
        if (projectId !== 'prj_alpha') return { status: 'forbidden' };
        return { status: 'authorized', tokenId: 'tok_usage', lastUsedAt: null };
      },
    );
    const { app, auth, store } = createHostedSetup({
      machineTokenAuthorizer: {
        authorize: async () => ({ status: 'forbidden' }),
        authorizeProject,
        touchLastUsed,
      },
      machineRateLimit: { limit: 1, windowMs: 60_000 },
    });

    // Malformed Authorization header must return 401 and never fall back to cookie.
    const malformed = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: {
        cookie: '__Host-spectro-session=session-owner',
        authorization: 'Bearer not-a-machine-token',
      },
    });
    expect(malformed.statusCode).toBe(401);
    expect(malformed.headers['cache-control']).toBe('no-store');
    expect(auth.controlPlane.resolveSession).not.toHaveBeenCalled();
    expect(store.getForUser).not.toHaveBeenCalled();

    // Valid unrestricted telemetry:read token succeeds.
    const ok = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { authorization: `Bearer ${rawMachineToken}` },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json()).toEqual(sampleUsage);
    expect(store.getForProject).toHaveBeenCalledWith({ projectId: 'prj_alpha' });
    expect(ok.body).not.toContain(rawMachineToken);

    // Rate limit enforced with Retry-After.
    const limited = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { authorization: `Bearer ${rawMachineToken}` },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['cache-control']).toBe('no-store');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.json()).toMatchObject({ error: { code: 'rate_limited' } });

    // Cross-org / unknown project returns non-enumerating 403.
    const denied = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_other/usage',
      headers: { authorization: `Bearer ${rawMachineToken}` },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toEqual({
      error: { code: 'forbidden', message: 'Access to this project is denied.' },
    });

    // Missing machineTokenAuthorizer fails closed with 503.
    const missingAuth = createHostedSetup();
    const unavailable = await missingAuth.app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { authorization: `Bearer ${rawMachineToken}` },
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ error: { code: 'authorization_unavailable' } });

    // Authorizer without authorizeProject fails closed with 403.
    const legacyAuthorizer = createHostedSetup({
      machineTokenAuthorizer: {
        authorize: async () => ({ status: 'authorized', tokenId: 'tok_legacy', lastUsedAt: null }),
        touchLastUsed: async () => {},
      },
    });
    const forbidden = await legacyAuthorizer.app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { authorization: `Bearer ${rawMachineToken}` },
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('supports local static authorization mode and rejects unauthenticated or wrong-project requests', async () => {
    const store: ProjectUsageStore = {
      getForUser: async () => sampleUsage,
      getForProject: vi.fn<ProjectUsageStore['getForProject']>(async () => sampleUsage),
    };
    const app = createApiApp({
      authorizer: new StaticProjectAuthorizer({ projectId: 'prj_alpha', token: 'local-token' }),
      projectUsageStore: store,
    });
    apps.push(app);

    const missing = await app.inject({ method: 'GET', url: '/v1/projects/prj_alpha/usage' });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['cache-control']).toBe('no-store');

    const wrongProject = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_beta/usage',
      headers: { authorization: 'Bearer local-token' },
    });
    expect(wrongProject.statusCode).toBe(403);

    const ok = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { authorization: 'Bearer local-token' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json()).toEqual(sampleUsage);
    expect(ok.body).not.toContain('local-token');
  });

  it('fails closed with sanitized 503 on store errors and exposes no mutation routes', async () => {
    const { app, store } = createHostedSetup();
    vi.mocked(store.getForUser).mockRejectedValueOnce(
      new Error(`postgres password=${rawSecret} Authorization: Bearer ${rawMachineToken}`),
    );
    const unavailable = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { cookie: '__Host-spectro-session=session-owner' },
    });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.headers['cache-control']).toBe('no-store');
    expect(unavailable.json()).toEqual({
      error: {
        code: 'control_plane_unavailable',
        message: 'Project usage is temporarily unavailable.',
      },
    });
    expect(unavailable.body).not.toContain(rawSecret);
    expect(unavailable.body).not.toContain(rawMachineToken);
    expect(unavailable.body).not.toContain('postgres');

    vi.mocked(store.getForUser).mockRejectedValueOnce(new ProjectUsageQuotaUnavailableError());
    const quotaUnavailable = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_alpha/usage',
      headers: { cookie: '__Host-spectro-session=session-owner' },
    });
    expect(quotaUnavailable.statusCode).toBe(503);
    expect(quotaUnavailable.headers['cache-control']).toBe('no-store');
    expect(quotaUnavailable.json()).toEqual({
      error: {
        code: 'quota_unavailable',
        message: 'Quota accounting is currently unavailable for this project.',
      },
    });

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      // oxlint-disable-next-line no-await-in-loop -- confirm no mutation methods exist.
      const response = await app.inject({
        method,
        url: '/v1/projects/prj_alpha/usage',
        headers: { cookie: '__Host-spectro-session=session-owner' },
      });
      expect(response.statusCode).toBe(404);
    }
  });
});

describe('parseProjectUsageRow', () => {
  it('converts epoch milliseconds to UTC ISO timestamps and validates exact integer invariants', () => {
    const parsed = parseProjectUsageRow({
      status: 'ok',
      project_id: 'prj_alpha',
      policy_revision: 2,
      mode: 'enforce',
      generated_at_ms: Date.parse('2026-12-28T06:00:00.000Z'),
      period_start_ms: Date.parse('2026-12-01T00:00:00.000Z'),
      period_reset_at_ms: Date.parse('2027-01-01T00:00:00.000Z'),
      events: { confirmed: 10, pending: 5, limit: 100, remaining: 85 },
      bytes: { confirmed: 1000, pending: 500, limit: 10_000, remaining: 8500 },
      environments: [
        {
          environment: 'production',
          events: { confirmed: 10, pending: 5 },
          bytes: { confirmed: 1000, pending: 500 },
        },
      ],
      previous_periods_pending_count: 2,
    });
    expect(parsed.bytes.unit).toBe('bytes');
    expect(parsed.environments[0]?.bytes.unit).toBe('bytes');
    expect(parsed.periodResetAt).toBe('2027-01-01T00:00:00.000Z');
  });

  it('throws ProjectUsageQuotaUnavailableError when database returns quota_unavailable', () => {
    expect(() => parseProjectUsageRow({ status: 'quota_unavailable' })).toThrow(
      ProjectUsageQuotaUnavailableError,
    );
  });

  it('rejects inconsistent remaining counts, non-null off-mode limits, and floats', () => {
    const base = {
      status: 'ok',
      project_id: 'prj_alpha',
      policy_revision: 1,
      mode: 'enforce',
      generated_at_ms: Date.parse('2026-12-28T06:00:00.000Z'),
      period_start_ms: Date.parse('2026-12-01T00:00:00.000Z'),
      period_reset_at_ms: Date.parse('2027-01-01T00:00:00.000Z'),
      events: { confirmed: 10, pending: 5, limit: 100, remaining: 80 },
      bytes: { confirmed: 0, pending: 0, limit: 1024, remaining: 1024 },
      environments: [],
      previous_periods_pending_count: 0,
    };
    expect(() => parseProjectUsageRow(base)).toThrow(/Inconsistent remaining quota/);
    expect(() =>
      parseProjectUsageRow({
        ...base,
        mode: 'off',
        events: { confirmed: 0, pending: 0, limit: 100, remaining: 100 },
      }),
    ).toThrow(/Invalid off-mode quota bounds/);
    expect(() =>
      parseProjectUsageRow({
        ...base,
        events: { confirmed: 10.5, pending: 0, limit: 100, remaining: 89.5 },
      }),
    ).toThrow(/int/i);
  });
});
