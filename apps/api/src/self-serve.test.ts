import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApiApp } from './app.js';
import type { EventQueryStore } from './events.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import {
  effectiveSelfServeMode,
  resolveSelfServeConfig,
  type SelfServeStore,
  EmailVerificationRequiredError,
  OnboardingLimitError,
  OnboardingRateLimitError,
} from './self-serve.js';

const secret = '0123456789abcdef'.repeat(2);
const config = resolveSelfServeConfig({
  SPECTRO_SELF_SERVE_MODE: 'oidc',
  SPECTRO_AUTH_CSRF_SECRET: secret,
});
const origin = 'https://console.example';
const cookie = '__Host-spectro-session=test';
const url = '/v1/onboarding/bootstrap';
const publicUrl = '/v1/public/onboarding-config';
const payload = { organizationName: 'Team', projectName: 'Web', environment: 'production' };
const auth: HostedAuthOptions = {
  publicOrigin: origin,
  csrfSecret: secret,
  oidc: {
    authorizationUrl: async () => new URL('https://idp.example'),
    exchange: async () => ({ issuer: 'test', subject: 'test' }),
  },
  controlPlane: {
    createLoginAttempt: async () => {},
    consumeLoginAttempt: async () => undefined,
    createSession: async () => 'test',
    findOrCreateUser: async () => 'usr_test',
    revokeSession: async () => {},
    resolveSession: async (token) => (token === 'test' ? { userId: 'usr_test' } : undefined),
    authorizeProject: async (input) =>
      input.projectId === 'prj_test' &&
      input.environment === 'production' &&
      input.action === 'project:read'
        ? { userId: 'usr_test' }
        : undefined,
  },
};
const apps: ReturnType<typeof createApiApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function fixture() {
  const getMode = vi.fn<SelfServeStore['getMode']>(async () => 'oidc');
  const bootstrap = vi.fn<SelfServeStore['bootstrap']>(async () => {
    throw new Error('private failure');
  });
  const list = vi.fn<EventQueryStore['list']>(async () => ({ data: [] }));
  const store = { getMode, bootstrap };
  let now = 4_000_000_000;
  function create(options: Parameters<typeof createApiApp>[0]) {
    const app = createApiApp({ clock: () => now, ...options });
    apps.push(app);
    return app;
  }
  const app = create({ hostedAuth: auth, selfServe: { config, store }, eventStore: { list } });
  async function session() {
    const response = await app.inject({ url: '/v1/auth/session', headers: { cookie } });
    return {
      cookie,
      origin,
      'x-csrf-token': response.json<{ csrfToken: string }>().csrfToken,
      'idempotency-key': 'setup:test-123456',
    };
  }
  return {
    getMode,
    bootstrap,
    list,
    store,
    app,
    create,
    session,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('self-serve configuration', () => {
  it('requires exact modes, a secure waitlist destination or a strong OIDC secret', () => {
    expect(resolveSelfServeConfig({})).toEqual({
      mode: 'off',
      maxAutoOrgsPerUser: 1,
      maxProjectsPerOrg: 3,
      maxEnvironmentsPerProject: 3,
      maxActiveKeysPerScope: 5,
      maxAttemptsPerUserPerDay: 5,
      maxAttemptsPerIpPerHour: 30,
    });
    for (const mode of ['', 'on', 'OIDC', ' oidc'])
      expect(() => resolveSelfServeConfig({ SPECTRO_SELF_SERVE_MODE: mode })).toThrow(
        /SPECTRO_SELF_SERVE_MODE/u,
      );
    for (const value of [
      '',
      'https://',
      'http://wait.example',
      'https://a:b@wait.example',
      'https://wait.example/ bad',
    ]) {
      expect(() =>
        resolveSelfServeConfig({
          SPECTRO_SELF_SERVE_MODE: 'waitlist',
          SPECTRO_WAITLIST_URL: value,
        }),
      ).toThrow(/SPECTRO_WAITLIST_URL/u);
    }
    expect(() =>
      resolveSelfServeConfig({
        SPECTRO_SELF_SERVE_MODE: 'oidc',
        SPECTRO_AUTH_CSRF_SECRET: secret.slice(1),
      }),
    ).toThrow(/32 bytes/u);
    expect(config.ipHashSecret?.length).toBe(32);
  });
  it('skips the database when omitted, unauthenticated deployment or off, and fails closed on mismatch and lookup failure', async () => {
    const { store, create, getMode, app } = fixture();
    const off = resolveSelfServeConfig({});
    await expect(effectiveSelfServeMode({ config: off, store })).resolves.toBe('off');
    await Promise.all(
      [
        create({}),
        create({ selfServe: { config, store } }),
        create({ hostedAuth: auth, selfServe: { config: off, store } }),
      ].map(async (api) => {
        const response = await api.inject(publicUrl);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.json()).toEqual({ mode: 'off' });
        expect((await api.inject({ method: 'POST', url, payload })).json()).toMatchObject({
          error: { code: 'self_serve_disabled' },
        });
      }),
    );
    expect(getMode).not.toHaveBeenCalled();
    getMode
      .mockResolvedValueOnce('waitlist')
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce('off');
    expect((await app.inject(publicUrl)).json()).toEqual({ mode: 'off' });
    expect((await app.inject(publicUrl)).json()).toEqual({ mode: 'off' });
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
    expect((await app.inject(publicUrl)).json()).toEqual({ mode: 'oidc' });
    const waitlistUrl = 'https://wait.example/join';
    const waiting = create({
      hostedAuth: auth,
      selfServe: {
        store,
        config: resolveSelfServeConfig({
          SPECTRO_SELF_SERVE_MODE: 'waitlist',
          SPECTRO_WAITLIST_URL: waitlistUrl,
        }),
      },
    });
    expect((await waiting.inject(publicUrl)).json()).toEqual({ mode: 'off' });
    getMode.mockResolvedValue('waitlist');
    expect((await waiting.inject(publicUrl)).json()).toEqual({ mode: 'waitlist', waitlistUrl });
    expect((await waiting.inject({ method: 'POST', url, payload })).statusCode).toBe(403);
  });
});

describe('onboarding routes', () => {
  it('rejects invalid sessions, cross-origin writes, oversized bodies, unexpected properties, bad origins and bad retry keys', async () => {
    const { app, session, bootstrap } = fixture();
    const headers = await session();
    const post = (values: Record<string, string>, body: object = payload) =>
      app.inject({ url, method: 'POST', headers: values, payload: body });
    expect((await post({})).statusCode).toBe(401);
    expect((await post({ ...headers, origin: 'https://another.example' })).statusCode).toBe(403);
    expect((await post({ ...headers, authorization: 'Bearer machine' })).statusCode).toBe(403);
    expect((await post(headers, { ...payload, projectName: 'a'.repeat(8192) })).statusCode).toBe(
      413,
    );
    await Promise.all(
      ['', 'short', 'a'.repeat(129), 'bad key'.repeat(3)].map(async (key) => {
        expect((await post({ ...headers, 'idempotency-key': key })).statusCode).toBe(400);
      }),
    );
    await Promise.all(
      [
        { role: 'owner' },
        { organizationName: ' ' },
        { allowedOrigins: ['not-an-origin'] },
        { allowedOrigins: ['http://app.example'] },
        { allowedOrigins: [origin, origin] },
        { allowedOrigins: ['https://a.example/path'] },
        { allowedOrigins: Array.from({ length: 21 }, (_, i) => `https://app${i}.example`) },
      ].map(async (extra) => {
        expect((await post(headers, { ...payload, ...extra })).statusCode).toBe(400);
      }),
    );
    expect(bootstrap).not.toHaveBeenCalled();
    const response = await post(headers, {
      ...payload,
      allowedOrigins: [origin, 'http://localhost:3000'],
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private');
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  it('includes the configured endpoint and credential only on the initial response', async () => {
    const { create, store, bootstrap, session } = fixture();
    const ingestionEndpoint = 'https://ingest.example/edge';
    const app = create({ hostedAuth: auth, selfServe: { store, config }, ingestionEndpoint });
    const headers = await session();
    const resources = {
      attemptId: 'onb_one',
      organization: { id: 'org_one', name: 'Team', role: 'owner' as const },
      project: {
        id: 'prj_one',
        organizationId: 'org_one',
        name: 'Web',
        environments: ['production'],
      },
    };
    const metadata = {
      id: 'key_one',
      label: 'Default',
      environment: 'production',
      allowedOrigins: [],
      createdAt: new Date().toISOString(),
      revokedAt: null,
      keyHint: 'hint',
    };
    const key = 'synthetic-credential';
    bootstrap
      .mockResolvedValueOnce({ ...resources, replayed: false, writeKey: { key, metadata } })
      .mockResolvedValueOnce({ ...resources, replayed: true, writeKey: metadata });
    const post = () => app.inject({ url, method: 'POST', headers, payload });
    const created = await post();
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.json()).toEqual({
      ...resources,
      replayed: false,
      writeKey: { key, metadata },
      ingestionEndpoint,
    });
    const replay = await post();
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ ...resources, replayed: true, writeKey: metadata });
    expect(bootstrap.mock.calls[0]?.[0]).toEqual({
      ...payload,
      userId: 'usr_test',
      idempotencyKey: headers['idempotency-key'],
      allowedOrigins: [],
    });
  });

  it('returns bounded errors and limits each source over a rolling hour', async () => {
    const { create, store, session, bootstrap, advance } = fixture();
    const app = create({
      hostedAuth: auth,
      selfServe: { config: { ...config, maxAttemptsPerIpPerHour: 2 }, store },
    });
    const headers = await session();
    const post = (remoteAddress = '192.0.2.1') =>
      app.inject({ method: 'POST', url, headers, payload, remoteAddress });
    bootstrap
      .mockRejectedValueOnce(new EmailVerificationRequiredError())
      .mockRejectedValueOnce(new OnboardingLimitError())
      .mockRejectedValueOnce(new OnboardingRateLimitError(45));
    expect((await post()).json()).toMatchObject({ error: { code: 'email_verification_required' } });
    advance(1000);
    expect((await post()).statusCode).toBe(409);
    const blocked = await post();
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBe('3599');
    expect((await post('192.0.2.2')).headers['retry-after']).toBe('45');
    advance(3_599_000);
    expect((await post()).statusCode).toBe(503);
    expect(bootstrap).toHaveBeenCalledTimes(4);
  });

  it('checks project and environment before a bounded read and never returns raw events or errors', async () => {
    const { app, list } = fixture();
    const get = (environment: string, headers: Record<string, string> = { cookie }) =>
      app.inject({
        url: `/v1/onboarding/status?projectId=prj_test&environment=${environment}`,
        headers,
      });
    expect((await get('staging')).statusCode).toBe(403);
    expect((await get('production', { cookie, authorization: 'Bearer machine' })).statusCode).toBe(
      403,
    );
    expect(list).not.toHaveBeenCalled();
    expect((await get('production')).json()).toEqual({ firstEventReceived: false });
    expect(list).toHaveBeenCalledWith({
      projectId: 'prj_test',
      environment: 'production',
      limit: 1,
      to: 4_000_000_000,
      from: 4_000_000_000 - 31 * 86_400_000,
    });
    list.mockRejectedValueOnce(new Error('private'));
    const failure = await get('production');
    expect(failure.statusCode).toBe(503);
    expect(failure.json()).toMatchObject({ error: { code: 'onboarding_status_unavailable' } });
    expect(failure.body).not.toContain('private');
  });
});
