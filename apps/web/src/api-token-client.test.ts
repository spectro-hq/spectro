import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiToken, fetchApiTokens, revokeApiToken } from './api-token-client.js';

const metadata = {
  id: 'tok_ci',
  organizationId: 'org_one',
  label: 'CI',
  tokenHint: 'spk_…hint',
  scopes: ['telemetry:read'],
  projectIds: [],
  environments: [],
  createdBy: 'usr_owner',
  createdAt: '2026-12-20T00:00:00.000Z',
  expiresAt: '2027-03-20T00:00:00.000Z',
  revokedAt: null,
  lastUsedAt: null,
} as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('API token client', () => {
  it('fetches cursor pages and creates/revokes through same-origin CSRF requests', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const rawToken = `spk_${'A'.repeat(43)}`;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          input instanceof URL ? input.href : typeof input === 'string' ? input : input.url;
        const method = init?.method ?? 'GET';
        calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
        if (url === '/v1/auth/session') return json({ userId: 'usr_owner', csrfToken: 'csrf' });
        if (method === 'POST') return json({ token: rawToken, metadata }, 201);
        if (method === 'DELETE') return new Response(undefined, { status: 204 });
        return json({ data: [metadata], nextCursor: 'tok_ci' });
      }),
    );

    await expect(fetchApiTokens({ organizationId: 'org_one', limit: 100 })).resolves.toEqual({
      data: [metadata],
      nextCursor: 'tok_ci',
    });
    await expect(
      createApiToken({
        organizationId: 'org_one',
        label: 'CI',
        scopes: ['telemetry:read'],
        projectIds: [],
        environments: [],
        expiresInDays: 90,
      }),
    ).resolves.toEqual({ token: rawToken, metadata });
    await expect(
      revokeApiToken({ organizationId: 'org_one', tokenId: 'tok_ci' }),
    ).resolves.toBeUndefined();

    expect(calls[0]?.url).toBe('/v1/organizations/org_one/api-tokens?limit=100');
    const creation = calls.find((call) => call.method === 'POST');
    expect(creation?.url).toBe('/v1/organizations/org_one/api-tokens');
    expect(creation?.body).not.toContain(rawToken);
    expect(JSON.parse(creation?.body ?? '{}')).toEqual({
      label: 'CI',
      scopes: ['telemetry:read'],
      projectIds: [],
      environments: [],
      expiresInDays: 90,
    });
    expect(calls.some((call) => call.method === 'DELETE' && call.url.endsWith('/tok_ci'))).toBe(
      true,
    );
  });

  it('returns a rejected Promise for malformed URI input', async () => {
    await expect(fetchApiTokens({ organizationId: '\uD800' })).rejects.toBeInstanceOf(URIError);
  });
});
