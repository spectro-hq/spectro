import type { EmailDeliveryPort, EmailMessage } from '@spectro/pipeline';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiApp } from './app.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import type { OrganizationMemberStore } from './organization-members.js';

const apps: ReturnType<typeof createApiApp>[] = [];
afterEach(async () => Promise.all(apps.splice(0).map((app) => app.close())));

async function fixture(emailDelivery?: EmailDeliveryPort) {
  const token = `A${'a'.repeat(42)}`;
  const store: OrganizationMemberStore = {
    listMembers: async () => ({ data: [] }),
    listInvitations: async () => ({ data: [] }),
    createInvitation: vi.fn<OrganizationMemberStore['createInvitation']>(async () => ({
      id: 'inv_one',
      email: 'invitee@example.test',
      role: 'member',
      createdAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2026-12-27T00:00:00.000Z',
      status: 'pending',
      token,
    })),
    revokeInvitation: async () => {},
    changeRole: async () => {},
    removeMember: async () => {},
    claimInvitation: async () => {},
    previewInvitation: async () => {
      throw new Error('not used');
    },
    acceptInvitation: async () => {
      throw new Error('not used');
    },
  };
  const auth: HostedAuthOptions = {
    publicOrigin: 'https://console.example',
    csrfSecret: 'invitation-email-test-secret-thirty-two-bytes',
    oidc: {
      authorizationUrl: async () => new URL('https://issuer.example'),
      exchange: async () => ({ issuer: 'https://issuer.example', subject: 'one' }),
    },
    controlPlane: {
      createLoginAttempt: async () => {},
      consumeLoginAttempt: async () => undefined,
      findOrCreateUser: async () => 'usr_one',
      createSession: async () => 'session',
      resolveSession: async () => ({ userId: 'usr_one' }),
      authorizeProject: async () => undefined,
      revokeSession: async () => {},
    },
  };
  const app = createApiApp({
    hostedAuth: auth,
    organizationMemberStore: store,
    ...(emailDelivery === undefined ? {} : { emailDelivery }),
  });
  apps.push(app);
  const cookie = '__Host-spectro-session=session';
  const session = await app.inject({ url: '/v1/auth/session', headers: { cookie } });
  const headers = {
    cookie,
    origin: auth.publicOrigin,
    'x-csrf-token': session.json<{ csrfToken: string }>().csrfToken,
  };
  return { app, headers, token };
}

async function invite(app: ReturnType<typeof createApiApp>, headers: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/v1/organizations/org_one/invitations',
    headers,
    payload: { email: 'invitee@example.test', role: 'member' },
  });
}

describe('invitation EmailDeliveryPort', () => {
  it('sends the one-time link after creation while retaining manual copying', async () => {
    const messages: EmailMessage[] = [];
    const { app, headers, token } = await fixture({
      send: async (message) => {
        messages.push(message);
      },
    });
    const response = await invite(app, headers);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ emailDelivery: 'sent' });
    expect(response.json<{ link: string }>().link).toContain(`#token=${token}`);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.to).toBe('invitee@example.test');
    expect(messages[0]?.text).toContain(`#token=${token}`);
  });

  it('returns the manual link when email fails or is not configured', async () => {
    const failed = await fixture({
      send: async () => Promise.reject(new Error('provider outage')),
    });
    const failedResponse = await invite(failed.app, failed.headers);
    expect(failedResponse.statusCode).toBe(201);
    expect(failedResponse.json()).toMatchObject({ emailDelivery: 'failed' });
    expect(failedResponse.json<{ link: string }>().link).toContain('#token=');

    const unconfigured = await fixture();
    const response = await invite(unconfigured.app, unconfigured.headers);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ emailDelivery: 'not_configured' });
    expect(response.json<{ link: string }>().link).toContain('#token=');
  });
});
