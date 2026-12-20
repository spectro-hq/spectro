import { createHash, randomBytes, randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApiApp } from './app.js';
import { ApiTokenRequestError } from './api-tokens.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import type { IssueLifecycleStore } from './issue-lifecycle.js';
import { PostgresApiTokenStore } from './postgres-api-tokens.js';

const sql = postgres(
  process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
  { max: 3 },
);
const store = new PostgresApiTokenStore(sql);
const suffix = randomUUID().replaceAll('-', '');
const ownerId = `usr_owner_${suffix}`;
const memberId = `usr_member_${suffix}`;
const organizationId = `org_${suffix}`;
const otherOrganizationId = `org_other_${suffix}`;
const projectId = `prj_${suffix}`;
const otherProjectId = `prj_two_${suffix}`;
const foreignProjectId = `prj_foreign_${suffix}`;
const stagingProjectId = `prj_staging_${suffix}`;
const origin = 'https://console.spectro.example';

function sessionCookie(user: 'owner' | 'member'): string {
  return `__Host-spectro-session=${user}-session`;
}

const hostedAuth: HostedAuthOptions = {
  publicOrigin: origin,
  csrfSecret: 'a-secret-with-at-least-thirty-two-bytes',
  oidc: {
    authorizationUrl: async () => new URL('https://issuer.example.test/authorize'),
    exchange: async () => ({ issuer: 'https://issuer.example.test', subject: 'subject' }),
  },
  controlPlane: {
    createLoginAttempt: async () => {},
    consumeLoginAttempt: async () => undefined,
    findOrCreateUser: async () => ownerId,
    createSession: async () => 'owner-session',
    resolveSession: async (token) =>
      token === 'owner-session'
        ? { userId: ownerId }
        : token === 'member-session'
          ? { userId: memberId }
          : undefined,
    authorizeProject: async () => undefined,
    revokeSession: vi.fn<HostedAuthOptions['controlPlane']['revokeSession']>(async () => {}),
  },
};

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
  hostedAuth,
  apiTokenStore: store,
  machineTokenAuthorizer: store,
  eventStore: { list: async () => ({ data: [] }) },
  issueLifecycleStore,
});

async function ownerHeaders(): Promise<Record<string, string>> {
  const response = await app.inject({
    method: 'GET',
    url: '/v1/auth/session',
    headers: { cookie: sessionCookie('owner') },
  });
  return {
    cookie: sessionCookie('owner'),
    origin,
    'x-csrf-token': response.json<{ csrfToken: string }>().csrfToken,
  };
}

function eventUrl(project: string, environment = 'production'): string {
  return `/v1/projects/${project}/events?environment=${environment}&from=100&to=200`;
}

describe('Postgres API token integration', () => {
  beforeAll(async () => {
    await sql`
      INSERT INTO console_users (id, email) VALUES
      (${ownerId}, 'owner@example.test'), (${memberId}, 'member@example.test')
    `;
    await sql`
      INSERT INTO organizations (id, name) VALUES
      (${organizationId}, 'One'), (${otherOrganizationId}, 'Two')
    `;
    await sql`
      INSERT INTO organization_memberships (organization_id, user_id, role) VALUES
      (${organizationId}, ${ownerId}, 'owner'),
      (${organizationId}, ${memberId}, 'member'),
      (${otherOrganizationId}, ${ownerId}, 'owner')
    `;
    await sql`
      INSERT INTO projects (id, organization_id, name) VALUES
      (${projectId}, ${organizationId}, 'First'),
      (${otherProjectId}, ${organizationId}, 'Second'),
      (${foreignProjectId}, ${otherOrganizationId}, 'Foreign'),
      (${stagingProjectId}, ${organizationId}, 'Staging only')
    `;
    await sql`
      INSERT INTO project_environments (project_id, name) VALUES
      (${projectId}, 'production'), (${projectId}, 'staging'),
      (${otherProjectId}, 'production'), (${foreignProjectId}, 'production'),
      (${stagingProjectId}, 'staging')
    `;
  });

  afterAll(async () => {
    await app.close();
    await sql`DELETE FROM workspace_audit_log WHERE organization_id IN ${sql([organizationId, otherOrganizationId])}`;
    await sql`
      DELETE FROM api_token_environments WHERE token_id IN (
        SELECT id FROM api_tokens WHERE organization_id IN ${sql([organizationId, otherOrganizationId])}
      )
    `;
    await sql`
      DELETE FROM api_token_projects WHERE token_id IN (
        SELECT id FROM api_tokens WHERE organization_id IN ${sql([organizationId, otherOrganizationId])}
      )
    `;
    await sql`DELETE FROM api_tokens WHERE organization_id IN ${sql([organizationId, otherOrganizationId])}`;
    await sql`DELETE FROM project_environments WHERE project_id IN ${sql([projectId, otherProjectId, foreignProjectId, stagingProjectId])}`;
    await sql`DELETE FROM projects WHERE id IN ${sql([projectId, otherProjectId, foreignProjectId, stagingProjectId])}`;
    await sql`DELETE FROM organization_memberships WHERE organization_id IN ${sql([organizationId, otherOrganizationId])}`;
    await sql`DELETE FROM organizations WHERE id IN ${sql([organizationId, otherOrganizationId])}`;
    await sql`DELETE FROM console_users WHERE id IN ${sql([ownerId, memberId])}`;
    await sql.end();
  });

  it('stores only a verifier, audits transactionally, enforces allowlists, and revokes', async () => {
    const headers = await ownerHeaders();
    const path = `/v1/organizations/${organizationId}/api-tokens`;
    const created = await app.inject({
      method: 'POST',
      url: path,
      headers,
      payload: {
        label: 'CI read',
        scopes: ['telemetry:read'],
        projectIds: [projectId],
        environments: ['production'],
        expiresInDays: 90,
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const body = created.json<{ token: string; metadata: { id: string } }>();
    expect(body.token).toMatch(/^spk_[A-Za-z0-9_-]{43}$/);
    const [stored] = await sql<{ verifier: Buffer; token_hint: string; scopes: string[] }[]>`
      SELECT verifier, token_hint, scopes FROM api_tokens WHERE id = ${body.metadata.id}
    `;
    expect(stored?.verifier).toEqual(createHash('sha256').update(body.token).digest());
    expect(stored?.verifier.toString()).not.toContain(body.token);
    expect(stored?.scopes).toEqual(['telemetry:read']);

    const listed = await app.inject({
      method: 'GET',
      url: path,
      headers: { cookie: sessionCookie('owner') },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(body.token);
    expect(listed.body).not.toContain('verifier');
    expect(
      listed.json<{ data: { projectIds: string[]; environments: string[] }[] }>().data[0],
    ).toMatchObject({
      projectIds: [projectId],
      environments: ['production'],
    });

    expect(
      (
        await app.inject({
          method: 'GET',
          url: eventUrl(projectId),
          headers: { authorization: `Bearer ${body.token}` },
        })
      ).statusCode,
    ).toBe(200);
    const deniedResponses = await Promise.all(
      [eventUrl(otherProjectId), eventUrl(projectId, 'staging'), eventUrl(foreignProjectId)].map(
        (url) =>
          app.inject({
            method: 'GET',
            url,
            headers: { authorization: `Bearer ${body.token}` },
          }),
      ),
    );
    expect(deniedResponses.map((response) => response.statusCode)).toEqual([403, 403, 403]);
    await vi.waitFor(async () => {
      const [used] = await sql<{ last_used_at: Date | null }[]>`
        SELECT last_used_at FROM api_tokens WHERE id = ${body.metadata.id}
      `;
      expect(used?.last_used_at).not.toBeNull();
    });

    const memberDenied = await app.inject({
      method: 'GET',
      url: path,
      headers: { cookie: sessionCookie('member') },
    });
    expect(memberDenied.statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `${path}/tok_missing`,
          headers,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/v1/organizations/${otherOrganizationId}/api-tokens/${body.metadata.id}`,
          headers,
        })
      ).statusCode,
    ).toBe(404);
    const firstRevoke = await app.inject({
      method: 'DELETE',
      url: `${path}/${body.metadata.id}`,
      headers,
    });
    const repeatedRevoke = await app.inject({
      method: 'DELETE',
      url: `${path}/${body.metadata.id}`,
      headers,
    });
    expect(firstRevoke.statusCode).toBe(204);
    expect(repeatedRevoke.statusCode).toBe(204);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: eventUrl(projectId),
          headers: { authorization: `Bearer ${body.token}` },
        })
      ).statusCode,
    ).toBe(401);
    const audit = await sql<{ action: string; api_token_scopes: string[] }[]>`
      SELECT action, api_token_scopes FROM workspace_audit_log
      WHERE organization_id = ${organizationId} AND resource_id = ${body.metadata.id}
      ORDER BY id
    `;
    expect(audit).toEqual([
      { action: 'api_token.created', api_token_scopes: ['telemetry:read'] },
      { action: 'api_token.revoked', api_token_scopes: ['telemetry:read'] },
    ]);
  });

  it('rejects valid dual credentials on human-only routes without changing state', async () => {
    const created = await store.create({
      userId: ownerId,
      organizationId,
      label: 'Dual credential guard',
      scopes: ['telemetry:read'],
      projectIds: [],
      environments: [],
      expiresInDays: 30,
    });
    const headers = await ownerHeaders();
    const dualHeaders = { ...headers, authorization: `Bearer ${created.token}` };
    const path = `/v1/organizations/${organizationId}/api-tokens`;
    const [before] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM api_tokens WHERE organization_id = ${organizationId}
    `;
    const responses = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/issues/${'a'.repeat(32)}`,
        headers: dualHeaders,
        payload: { environment: 'production', status: 'resolved' },
      }),
      app.inject({ method: 'GET', url: path, headers: dualHeaders }),
      app.inject({
        method: 'POST',
        url: path,
        headers: dualHeaders,
        payload: { label: 'Must not exist', scopes: ['telemetry:read'] },
      }),
      app.inject({ method: 'DELETE', url: `${path}/${created.metadata.id}`, headers: dualHeaders }),
      app.inject({ method: 'GET', url: '/v1/organizations', headers: dualHeaders }),
      app.inject({
        method: 'POST',
        url: '/v1/organizations',
        headers: dualHeaders,
        payload: { name: 'Must not exist' },
      }),
      app.inject({ method: 'GET', url: '/v1/auth/session', headers: dualHeaders }),
      app.inject({ method: 'POST', url: '/v1/auth/logout', headers: dualHeaders }),
    ]);

    expect(responses.map((response) => response.statusCode)).toEqual(Array(8).fill(403));
    for (const response of responses) {
      expect(response.json()).toMatchObject({ error: { code: 'forbidden' } });
    }
    const [after] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM api_tokens WHERE organization_id = ${organizationId}
    `;
    expect(after?.count).toBe(before?.count);
    const [token] = await sql<{ revoked_at: Date | null }[]>`
      SELECT revoked_at FROM api_tokens WHERE id = ${created.metadata.id}
    `;
    expect(token?.revoked_at).toBeNull();
    expect(issueLifecycleStore.set).not.toHaveBeenCalled();
    expect(hostedAuth.controlPlane.revokeSession).not.toHaveBeenCalled();
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/v1/auth/session',
          headers: { cookie: sessionCookie('owner') },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      await store.authorize({
        token: created.token,
        projectId,
        environment: 'production',
        scope: 'telemetry:read',
      }),
    ).toMatchObject({ status: 'authorized' });
  });

  it('keeps releases:write separate and supports explicit organization-wide eligibility', async () => {
    const releaseOnly = await store.create({
      userId: ownerId,
      organizationId,
      label: 'Release CI',
      scopes: ['releases:write'],
      projectIds: [],
      environments: [],
      expiresInDays: 30,
    });
    expect(
      await store.authorize({
        token: releaseOnly.token,
        projectId,
        environment: 'production',
        scope: 'releases:write',
      }),
    ).toMatchObject({ status: 'authorized' });
    expect(
      await store.authorize({
        token: releaseOnly.token,
        projectId,
        environment: 'production',
        scope: 'telemetry:read',
      }),
    ).toEqual({ status: 'forbidden' });

    const organizationWide = await store.create({
      userId: ownerId,
      organizationId,
      label: 'Organization read',
      scopes: ['telemetry:read'],
      projectIds: [],
      environments: [],
      expiresInDays: 30,
    });
    const organizationAccess = await Promise.all(
      [projectId, otherProjectId].map((project) =>
        store.authorize({
          token: organizationWide.token,
          projectId: project,
          environment: 'production',
          scope: 'telemetry:read',
        }),
      ),
    );
    expect(organizationAccess).toEqual([
      expect.objectContaining({ status: 'authorized' }),
      expect.objectContaining({ status: 'authorized' }),
    ]);
    expect(
      await store.authorize({
        token: organizationWide.token,
        projectId: foreignProjectId,
        environment: 'production',
        scope: 'telemetry:read',
      }),
    ).toEqual({ status: 'forbidden' });
  });

  it('rejects foreign allowlists, invalid lifetimes, expired tokens, and unknown browser keys', async () => {
    await expect(
      store.create({
        userId: ownerId,
        organizationId,
        label: 'Foreign project',
        scopes: ['telemetry:read'],
        projectIds: [foreignProjectId],
        environments: [],
        expiresInDays: 90,
      }),
    ).rejects.toBeInstanceOf(ApiTokenRequestError);
    await expect(
      store.create({
        userId: ownerId,
        organizationId,
        label: 'Missing environment',
        scopes: ['telemetry:read'],
        projectIds: [projectId],
        environments: ['missing'],
        expiresInDays: 90,
      }),
    ).rejects.toBeInstanceOf(ApiTokenRequestError);
    await expect(
      store.create({
        userId: ownerId,
        organizationId,
        label: 'Too short',
        scopes: ['telemetry:read'],
        projectIds: [],
        environments: [],
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ).rejects.toBeInstanceOf(ApiTokenRequestError);

    const expired = await store.create({
      userId: ownerId,
      organizationId,
      label: 'Expired',
      scopes: ['telemetry:read'],
      projectIds: [],
      environments: [],
      expiresInDays: 30,
    });
    await sql`
      UPDATE api_tokens SET created_at = now() - interval '2 days',
        expires_at = now() - interval '1 day'
      WHERE id = ${expired.metadata.id}
    `;
    expect(
      await store.authorize({
        token: expired.token,
        projectId,
        environment: 'production',
        scope: 'telemetry:read',
      }),
    ).toEqual({ status: 'unauthorized' });
    expect(
      await store.authorize({
        token: `spk_${randomBytes(32).toString('base64url')}`,
        projectId,
        environment: 'production',
        scope: 'telemetry:read',
      }),
    ).toEqual({ status: 'unauthorized' });
  });

  it('rejects cross-organization and invalid environment allowlists through raw SQL', async () => {
    const created = await store.create({
      userId: ownerId,
      organizationId,
      label: 'Database integrity',
      scopes: ['telemetry:read'],
      projectIds: [],
      environments: ['production'],
      expiresInDays: 30,
    });

    await expect(
      sql`
        INSERT INTO api_token_projects (token_id, organization_id, project_id)
        VALUES (${created.metadata.id}, ${organizationId}, ${foreignProjectId})
      `,
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      sql`
        INSERT INTO api_token_environments (token_id, environment)
        VALUES (${created.metadata.id}, 'not-registered')
      `,
    ).rejects.toMatchObject({ code: 'P0001' });
    await expect(
      sql`
        INSERT INTO api_token_environments (token_id, environment)
        VALUES (${created.metadata.id}, ' production ')
      `,
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sql`
        INSERT INTO api_token_projects (token_id, organization_id, project_id)
        VALUES (${created.metadata.id}, ${organizationId}, ${stagingProjectId})
      `,
    ).rejects.toMatchObject({ code: 'P0001' });

    expect(
      await sql`
        SELECT project_id FROM api_token_projects WHERE token_id = ${created.metadata.id}
      `,
    ).toEqual([]);
    expect(
      await sql`
        SELECT environment FROM api_token_environments WHERE token_id = ${created.metadata.id}
      `,
    ).toEqual([{ environment: 'production' }]);
  });

  it('protects environment allowlists on project-restriction delete/reassign and environment mutations', async () => {
    const restricted = await store.create({
      userId: ownerId,
      organizationId,
      label: 'Restricted delete guard',
      scopes: ['telemetry:read'],
      projectIds: [projectId, stagingProjectId],
      environments: ['production'],
      expiresInDays: 30,
    });
    const otherToken = await store.create({
      userId: ownerId,
      organizationId,
      label: 'Reassign target',
      scopes: ['telemetry:read'],
      projectIds: [],
      environments: [],
      expiresInDays: 30,
    });

    await expect(
      sql.begin(async (tx) => {
        await tx`
          DELETE FROM api_token_projects
          WHERE token_id = ${restricted.metadata.id} AND project_id = ${projectId}
        `;
      }),
    ).rejects.toMatchObject({ code: 'P0001' });

    await expect(
      sql.begin(async (tx) => {
        await tx`
          UPDATE api_token_projects
          SET token_id = ${otherToken.metadata.id}
          WHERE token_id = ${restricted.metadata.id} AND project_id = ${projectId}
        `;
      }),
    ).rejects.toMatchObject({ code: 'P0001' });

    const remainingProjectIds = (
      await sql<{ project_id: string }[]>`
        SELECT project_id FROM api_token_projects
        WHERE token_id = ${restricted.metadata.id}
        ORDER BY project_id
      `
    ).map((row) => row.project_id);
    expect(remainingProjectIds).toHaveLength(2);
    expect(remainingProjectIds).toEqual(expect.arrayContaining([projectId, stagingProjectId]));

    const envOrgId = `org_env_${suffix}`;
    const envProjectId = `prj_env_${suffix}`;
    try {
      await sql`INSERT INTO organizations (id, name) VALUES (${envOrgId}, 'Env Guard')`;
      await sql`
        INSERT INTO organization_memberships (organization_id, user_id, role)
        VALUES (${envOrgId}, ${ownerId}, 'owner')
      `;
      await sql`
        INSERT INTO projects (id, organization_id, name)
        VALUES (${envProjectId}, ${envOrgId}, 'Sole production project')
      `;
      await sql`
        INSERT INTO project_environments (project_id, name)
        VALUES (${envProjectId}, 'production')
      `;
      const liveToken = await store.create({
        userId: ownerId,
        organizationId: envOrgId,
        label: 'Live production token',
        scopes: ['telemetry:read'],
        projectIds: [],
        environments: ['production'],
        expiresInDays: 30,
      });

      await expect(
        sql.begin(async (tx) => {
          await tx`
            DELETE FROM project_environments
            WHERE project_id = ${envProjectId} AND name = 'production'
          `;
        }),
      ).rejects.toMatchObject({ code: 'P0001' });

      await expect(
        sql.begin(async (tx) => {
          await tx`
            UPDATE project_environments
            SET name = 'prod'
            WHERE project_id = ${envProjectId} AND name = 'production'
          `;
        }),
      ).rejects.toMatchObject({ code: 'P0001' });

      expect(
        await sql<{ name: string }[]>`
          SELECT name FROM project_environments WHERE project_id = ${envProjectId}
        `,
      ).toEqual([{ name: 'production' }]);

      await sql`DELETE FROM api_tokens WHERE id = ${liveToken.metadata.id}`;
      await sql`
        DELETE FROM project_environments
        WHERE project_id = ${envProjectId} AND name = 'production'
      `;
      expect(
        await sql<{ name: string }[]>`
          SELECT name FROM project_environments WHERE project_id = ${envProjectId}
        `,
      ).toEqual([]);
    } finally {
      await sql`DELETE FROM workspace_audit_log WHERE organization_id = ${envOrgId}`;
      await sql`DELETE FROM api_tokens WHERE organization_id = ${envOrgId}`;
      await sql`DELETE FROM project_environments WHERE project_id = ${envProjectId}`;
      await sql`DELETE FROM projects WHERE id = ${envProjectId}`;
      await sql`DELETE FROM organization_memberships WHERE organization_id = ${envOrgId}`;
      await sql`DELETE FROM organizations WHERE id = ${envOrgId}`;
    }
  });

  it('serializes concurrent project_environments deletes across projects', async () => {
    const concOrgId = `org_conc_env_${suffix}`;
    const firstProjectId = `prj_conc_env_a_${suffix}`;
    const secondProjectId = `prj_conc_env_b_${suffix}`;
    try {
      await sql`INSERT INTO organizations (id, name) VALUES (${concOrgId}, 'Concurrent env guard')`;
      await sql`
        INSERT INTO organization_memberships (organization_id, user_id, role)
        VALUES (${concOrgId}, ${ownerId}, 'owner')
      `;
      await sql`
        INSERT INTO projects (id, organization_id, name) VALUES
        (${firstProjectId}, ${concOrgId}, 'Project A'),
        (${secondProjectId}, ${concOrgId}, 'Project B')
      `;
      await sql`
        INSERT INTO project_environments (project_id, name) VALUES
        (${firstProjectId}, 'production'),
        (${secondProjectId}, 'production')
      `;
      await store.create({
        userId: ownerId,
        organizationId: concOrgId,
        label: 'Concurrent production token',
        scopes: ['telemetry:read'],
        projectIds: [],
        environments: ['production'],
        expiresInDays: 30,
      });

      const results = await Promise.allSettled([
        sql.begin(async (tx) => {
          await tx`
            DELETE FROM project_environments
            WHERE project_id = ${firstProjectId} AND name = 'production'
          `;
          await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        }),
        sql.begin(async (tx) => {
          await tx`
            DELETE FROM project_environments
            WHERE project_id = ${secondProjectId} AND name = 'production'
          `;
          await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        }),
      ]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ code: 'P0001' });

      const remaining = await sql<{ project_id: string }[]>`
        SELECT project_id FROM project_environments
        WHERE project_id IN ${sql([firstProjectId, secondProjectId])}
          AND name = 'production'
      `;
      expect(remaining).toHaveLength(1);
    } finally {
      await sql`DELETE FROM workspace_audit_log WHERE organization_id = ${concOrgId}`;
      await sql`DELETE FROM api_tokens WHERE organization_id = ${concOrgId}`;
      await sql`DELETE FROM project_environments WHERE project_id IN ${sql([firstProjectId, secondProjectId])}`;
      await sql`DELETE FROM projects WHERE id IN ${sql([firstProjectId, secondProjectId])}`;
      await sql`DELETE FROM organization_memberships WHERE organization_id = ${concOrgId}`;
      await sql`DELETE FROM organizations WHERE id = ${concOrgId}`;
    }
  });

  it('serializes concurrent api_token_projects deletes for restricted tokens', async () => {
    const concOrgId = `org_conc_prj_${suffix}`;
    const firstProjectId = `prj_conc_prj_a_${suffix}`;
    const secondProjectId = `prj_conc_prj_b_${suffix}`;
    // Keep a staging-only project restricted on the token so removing both
    // production projects cannot silently widen the token to org-wide.
    const stagingOnlyProjectId = `prj_conc_prj_s_${suffix}`;
    try {
      await sql`INSERT INTO organizations (id, name) VALUES (${concOrgId}, 'Concurrent project guard')`;
      await sql`
        INSERT INTO organization_memberships (organization_id, user_id, role)
        VALUES (${concOrgId}, ${ownerId}, 'owner')
      `;
      await sql`
        INSERT INTO projects (id, organization_id, name) VALUES
        (${firstProjectId}, ${concOrgId}, 'Project A'),
        (${secondProjectId}, ${concOrgId}, 'Project B'),
        (${stagingOnlyProjectId}, ${concOrgId}, 'Project Staging Only')
      `;
      await sql`
        INSERT INTO project_environments (project_id, name) VALUES
        (${firstProjectId}, 'production'),
        (${secondProjectId}, 'production'),
        (${stagingOnlyProjectId}, 'staging')
      `;
      const restrictedToken = await store.create({
        userId: ownerId,
        organizationId: concOrgId,
        label: 'Concurrent restricted token',
        scopes: ['telemetry:read'],
        projectIds: [firstProjectId, secondProjectId, stagingOnlyProjectId],
        environments: ['production'],
        expiresInDays: 30,
      });

      const results = await Promise.allSettled([
        sql.begin(async (tx) => {
          await tx`
            DELETE FROM api_token_projects
            WHERE token_id = ${restrictedToken.metadata.id} AND project_id = ${firstProjectId}
          `;
          await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        }),
        sql.begin(async (tx) => {
          await tx`
            DELETE FROM api_token_projects
            WHERE token_id = ${restrictedToken.metadata.id} AND project_id = ${secondProjectId}
          `;
          await tx`SET CONSTRAINTS ALL IMMEDIATE`;
        }),
      ]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result) => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ code: 'P0001' });

      const remaining = (
        await sql<{ project_id: string }[]>`
          SELECT project_id FROM api_token_projects
          WHERE token_id = ${restrictedToken.metadata.id}
        `
      ).map((row) => row.project_id);
      expect(remaining).toHaveLength(2);
      expect(remaining).toContain(stagingOnlyProjectId);
      expect(
        remaining.filter((id) => id === firstProjectId || id === secondProjectId),
      ).toHaveLength(1);
    } finally {
      await sql`DELETE FROM workspace_audit_log WHERE organization_id = ${concOrgId}`;
      await sql`DELETE FROM api_tokens WHERE organization_id = ${concOrgId}`;
      await sql`DELETE FROM project_environments WHERE project_id IN ${sql([firstProjectId, secondProjectId, stagingOnlyProjectId])}`;
      await sql`DELETE FROM projects WHERE id IN ${sql([firstProjectId, secondProjectId, stagingOnlyProjectId])}`;
      await sql`DELETE FROM organization_memberships WHERE organization_id = ${concOrgId}`;
      await sql`DELETE FROM organizations WHERE id = ${concOrgId}`;
    }
  });

  it('paginates by token ID and enforces scope integrity in PostgreSQL', async () => {
    await store.create({
      userId: ownerId,
      organizationId,
      label: 'Page one',
      scopes: ['telemetry:read'],
      projectIds: [],
      environments: [],
      expiresInDays: 30,
    });
    await store.create({
      userId: ownerId,
      organizationId,
      label: 'Page two',
      scopes: ['releases:write'],
      projectIds: [],
      environments: [],
      expiresInDays: 30,
    });
    const first = await store.list({ userId: ownerId, organizationId, limit: 1 });
    expect(first.data).toHaveLength(1);
    expect(first.nextCursor).toBeDefined();
    const second = await store.list({
      userId: ownerId,
      organizationId,
      limit: 100,
      ...(first.nextCursor === undefined ? {} : { cursor: first.nextCursor }),
    });
    expect(second.data.length).toBeGreaterThan(0);
    expect(second.data.some((token) => token.id === first.data[0]?.id)).toBe(false);

    await Promise.all(
      [[], ['telemetry:read', 'telemetry:read'], ['telemetry:write']].map((scopes) =>
        expect(
          sql`
            INSERT INTO api_tokens (
              id, organization_id, label, verifier, token_hint, scopes, created_by
            ) VALUES (
              ${`tok_invalid_${randomBytes(8).toString('base64url')}`}, ${organizationId},
              'Invalid', ${randomBytes(32)}, 'spk_…invalid', ${sql.array(scopes)}::text[], ${ownerId}
            )
          `,
        ).rejects.toMatchObject({ code: '23514' }),
      ),
    );
  });
});
