import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiApp } from './app.js';
import type { AlertingStore, NotificationChannelSummary } from './alerting.js';
import type { HostedAuthOptions } from './hosted-auth.js';

const apps: ReturnType<typeof createApiApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const channel: NotificationChannelSummary = {
  id: 'nch_test',
  type: 'webhook',
  label: 'On call',
  destinationHint: 'alerts.example',
  enabled: true,
  revision: 1,
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
};

async function fixture() {
  const store: AlertingStore = {
    listChannels: vi.fn<AlertingStore['listChannels']>(async () => [channel]),
    createChannel: vi.fn<AlertingStore['createChannel']>(async () => channel),
    updateChannel: vi.fn<AlertingStore['updateChannel']>(async () => channel),
    deleteChannel: vi.fn<AlertingStore['deleteChannel']>(async () => {}),
    listRules: vi.fn<AlertingStore['listRules']>(async () => []),
    createRule: vi.fn<AlertingStore['createRule']>(async () => {
      throw new Error('not used');
    }),
    updateRule: vi.fn<AlertingStore['updateRule']>(async () => {
      throw new Error('not used');
    }),
    deleteRule: vi.fn<AlertingStore['deleteRule']>(async () => {}),
    listDeliveries: vi.fn<AlertingStore['listDeliveries']>(async () => ({ data: [] })),
  };
  const auth: HostedAuthOptions = {
    publicOrigin: 'https://console.example',
    csrfSecret: 'alert-test-secret-with-at-least-thirty-two-bytes',
    oidc: {
      authorizationUrl: async () => new URL('https://issuer.example'),
      exchange: async () => ({ issuer: 'https://issuer.example', subject: 'one' }),
    },
    controlPlane: {
      createLoginAttempt: async () => {},
      consumeLoginAttempt: async () => undefined,
      findOrCreateUser: async () => 'usr_one',
      createSession: async () => 'session',
      resolveSession: async (token) => (token === 'session' ? { userId: 'usr_one' } : undefined),
      authorizeProject: async () => undefined,
      revokeSession: async () => {},
    },
  };
  const app = createApiApp({ hostedAuth: auth, alertingStore: store });
  apps.push(app);
  const cookie = '__Host-spectro-session=session';
  const session = await app.inject({ url: '/v1/auth/session', headers: { cookie } });
  return {
    app,
    store,
    headers: {
      cookie,
      origin: auth.publicOrigin,
      'x-csrf-token': session.json<{ csrfToken: string }>().csrfToken,
    },
  };
}

const path = '/v1/projects/prj_one/environments/production/alert-channels';

describe('alert management HTTP boundary', () => {
  it('accepts a secret only for writing and returns a redacted channel', async () => {
    const { app, store, headers } = await fixture();
    const response = await app.inject({
      method: 'POST',
      url: path,
      headers,
      payload: {
        type: 'webhook',
        label: 'On call',
        secret: { url: 'https://alerts.example/hook', signingSecret: 'sixteen-byte-secret' },
      },
    });
    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(channel);
    expect(response.body).not.toContain('sixteen-byte-secret');
    expect(store.createChannel).toHaveBeenCalledWith({
      userId: 'usr_one',
      projectId: 'prj_one',
      environment: 'production',
      type: 'webhook',
      label: 'On call',
      secret: {
        type: 'webhook',
        url: 'https://alerts.example/hook',
        signingSecret: 'sixteen-byte-secret',
      },
    });
    const listed = await app.inject({ url: path, headers: { cookie: headers.cookie } });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain('signingSecret');
    expect(listed.body).not.toContain('encrypted');
  });

  it('requires same-origin CSRF for every channel mutation', async () => {
    const { app, store, headers } = await fixture();
    const payload = {
      type: 'email',
      label: 'Email',
      secret: { to: 'on-call@example.test' },
    };
    expect((await app.inject({ method: 'POST', url: path, payload })).statusCode).toBe(401);
    for (const invalid of [
      { ...headers, origin: 'https://attacker.example' },
      { ...headers, 'x-csrf-token': 'forged' },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- independent CSRF failure variants.
      const response = await app.inject({ method: 'POST', url: path, headers: invalid, payload });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'csrf_invalid' } });
    }
    expect(store.createChannel).not.toHaveBeenCalled();
  });

  it('rejects arbitrary Slack destinations and malformed rules before storage', async () => {
    const { app, store, headers } = await fixture();
    const slack = await app.inject({
      method: 'POST',
      url: path,
      headers,
      payload: { type: 'slack', label: 'Slack', secret: { url: 'https://slack.example/hook' } },
    });
    expect(slack.statusCode).toBe(400);
    const rule = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_one/environments/production/alert-rules',
      headers,
      payload: {
        type: 'threshold',
        label: 'Too noisy',
        channelIds: ['nch_test'],
        config: {
          metric: 'error_count',
          comparison: 'gt',
          threshold: 1,
          windowSeconds: 30,
          minimumSamples: 1,
          cadenceSeconds: 60,
          cooldownSeconds: 300,
        },
      },
    });
    expect(rule.statusCode).toBe(400);
    expect(store.createChannel).not.toHaveBeenCalled();
    expect(store.createRule).not.toHaveBeenCalled();
  });
});
