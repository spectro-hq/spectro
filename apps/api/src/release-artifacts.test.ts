import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { LocalArtifactBlobStore, sha256Hex } from '@spectro/artifacts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiApp } from './app.js';
import type { MachineTokenAuthorizer } from './api-tokens.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import {
  ArtifactConflictError,
  ArtifactQuotaExceededError,
  type FinalizeArtifactInput,
  type ReleaseArtifactMetadata,
  type ReleaseArtifactStore,
} from './release-artifacts.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-api-artifacts-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const WRITE_TOKEN = 'spk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const READ_TOKEN = 'spk_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SESSION_COOKIE = '__Host-spectro-session=human-session';

const validMap = JSON.stringify({
  version: 3,
  file: 'app.js',
  debugId: '550e8400-e29b-41d4-a716-446655440000',
  sources: ['src/app.ts'],
  sourcesContent: ['const SECRET_SOURCE = "never-return";'],
  names: ['boom'],
  mappings: 'AAAA',
});

function createInMemoryStore(): ReleaseArtifactStore & { items: ReleaseArtifactMetadata[] } {
  const items: ReleaseArtifactMetadata[] = [];
  let seq = 0;

  return {
    items,
    async precheckQuota(input, limits) {
      const existingByPath = items.find(
        (item) =>
          item.projectId === input.projectId &&
          item.releaseVersion === input.releaseVersion &&
          item.artifactPath === input.artifactPath,
      );
      const existingByDebug =
        input.debugId === null
          ? undefined
          : items.find(
              (item) => item.projectId === input.projectId && item.debugId === input.debugId,
            );
      const conflict = existingByPath ?? existingByDebug;
      if (conflict !== undefined) {
        if (
          existingByPath !== undefined &&
          existingByDebug !== undefined &&
          existingByPath.id !== existingByDebug.id
        ) {
          throw new ArtifactConflictError();
        }
        if (
          conflict.releaseVersion === input.releaseVersion &&
          conflict.artifactPath === input.artifactPath &&
          conflict.debugId === input.debugId &&
          conflict.sha256Checksum === input.sha256Checksum
        ) {
          return;
        }
        throw new ArtifactConflictError();
      }
      const releaseItems = items.filter((item) => item.releaseVersion === input.releaseVersion);
      if (releaseItems.length + 1 > limits.maxArtifactsPerRelease) {
        throw new ArtifactQuotaExceededError('Release artifact count quota exceeded.');
      }
      if (items.length + 1 > limits.maxArtifactsPerProject) {
        throw new ArtifactQuotaExceededError('Project artifact count quota exceeded.');
      }
      const releaseBytes = releaseItems.reduce((sum, item) => sum + item.compressedBytes, 0);
      if (releaseBytes + input.additionalCompressedBytes > limits.maxBytesPerRelease) {
        throw new ArtifactQuotaExceededError('Release artifact byte quota exceeded.');
      }
      const projectBytes = items.reduce((sum, item) => sum + item.compressedBytes, 0);
      if (projectBytes + input.additionalCompressedBytes > limits.maxBytesPerProject) {
        throw new ArtifactQuotaExceededError('Project artifact byte quota exceeded.');
      }
    },
    async finalize(input: FinalizeArtifactInput) {
      const existingByPath = items.find(
        (item) =>
          item.projectId === input.projectId &&
          item.releaseVersion === input.releaseVersion &&
          item.artifactPath === input.artifactPath,
      );
      const existingByDebug =
        input.debugId === null
          ? undefined
          : items.find(
              (item) => item.projectId === input.projectId && item.debugId === input.debugId,
            );
      const conflict = existingByPath ?? existingByDebug;
      if (conflict !== undefined) {
        if (
          conflict.releaseVersion === input.releaseVersion &&
          conflict.artifactPath === input.artifactPath &&
          conflict.debugId === input.debugId &&
          conflict.sha256Checksum === input.sha256Checksum
        ) {
          return { outcome: 'existing', artifact: conflict };
        }
        throw new ArtifactConflictError();
      }
      if (items.length + 1 > input.limits.maxArtifactsPerProject) {
        throw new ArtifactQuotaExceededError();
      }
      seq += 1;
      const now = new Date().toISOString();
      const created: ReleaseArtifactMetadata = {
        id: `art_${seq}`,
        projectId: input.projectId,
        releaseVersion: input.releaseVersion,
        artifactPath: input.artifactPath,
        debugId: input.debugId,
        sha256Checksum: input.sha256Checksum,
        compressedBytes: input.compressedBytes,
        uncompressedBytes: input.uncompressedBytes,
        sourceCount: input.sourceCount,
        mappingTokenCount: input.mappingTokenCount,
        status: 'eligible',
        uploadedByTokenId: input.tokenId,
        createdAt: now,
        finalizedAt: now,
      };
      items.push(created);
      return { outcome: 'created', artifact: created };
    },
    async list(input) {
      const filtered = items.filter(
        (item) =>
          item.projectId === input.projectId && item.releaseVersion === input.releaseVersion,
      );
      return { data: filtered.slice(0, input.limit) };
    },
  };
}

function buildTestApp(limits?: {
  maxCompressedBytes?: number;
  maxUncompressedBytes?: number;
  maxArtifactsPerRelease?: number;
  maxArtifactsPerProject?: number;
  maxBytesPerRelease?: number;
  maxBytesPerProject?: number;
}) {
  const dir = makeTempDir();
  const blobStore = new LocalArtifactBlobStore({ rootDir: dir });
  const store = createInMemoryStore();
  const authorizer: MachineTokenAuthorizer = {
    async authorize({ token, projectId, environment, scope }) {
      if (projectId !== 'prj_checkout' || environment !== 'production') {
        return { status: 'forbidden' };
      }
      if (token === WRITE_TOKEN) {
        return scope === 'releases:write'
          ? { status: 'authorized', tokenId: 'tok_write', lastUsedAt: new Date() }
          : { status: 'forbidden' };
      }
      if (token === READ_TOKEN) {
        return scope === 'telemetry:read'
          ? { status: 'authorized', tokenId: 'tok_read', lastUsedAt: new Date() }
          : { status: 'forbidden' };
      }
      return { status: 'unauthorized' };
    },
    touchLastUsed: vi.fn<MachineTokenAuthorizer['touchLastUsed']>(async () => {}),
  };

  const hostedAuth: HostedAuthOptions = {
    publicOrigin: 'https://console.spectro.example',
    csrfSecret: 'secret-with-more-than-thirty-two-bytes-length',
    oidc: {
      authorizationUrl: async () => new URL('https://issuer.example/authorize'),
      exchange: async () => ({ issuer: 'https://issuer.example', subject: 'sub_1' }),
    },
    controlPlane: {
      createLoginAttempt: async () => {},
      consumeLoginAttempt: async () => undefined,
      findOrCreateUser: async () => 'usr_1',
      createSession: async () => 'human-session',
      resolveSession: async (tok) => (tok === 'human-session' ? { userId: 'usr_1' } : undefined),
      authorizeProject: async ({ projectId, environment }) =>
        projectId === 'prj_checkout' && environment === 'production'
          ? { userId: 'usr_1' }
          : undefined,
      revokeSession: async () => {},
    },
  };

  const app = createApiApp({
    hostedAuth,
    machineTokenAuthorizer: authorizer,
    releaseArtifactStore: store,
    artifactBlobStore: blobStore,
    ...(limits === undefined ? {} : { artifactLimits: limits }),
  });

  return { app, store, blobStore };
}

describe('release artifact two-phase upload routes', () => {
  it('completes gzip stage -> finalize -> list without exposing raw map or credentials', async () => {
    const { app, store } = buildTestApp();
    const compressed = gzipSync(Buffer.from(validMap, 'utf8'));
    const checksum = sha256Hex(compressed);

    const stageRes = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
        'x-spectro-checksum-sha256': checksum,
      },
      payload: compressed,
    });
    expect(stageRes.statusCode).toBe(201);
    const staged = stageRes.json();
    expect(staged.stagingId).toMatch(/^stg_/);
    expect(staged.debugId).toBe('550e8400-e29b-41d4-a716-446655440000');
    // Staged artifact is NOT visible as eligible yet.
    expect(store.items).toHaveLength(0);

    const finalizeRes = await app.inject({
      method: 'POST',
      url: `/v1/projects/prj_checkout/releases/1.2.3/artifacts/${staged.stagingId}/finalize`,
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
      payload: { environment: 'production', sha256Checksum: checksum },
    });
    expect(finalizeRes.statusCode).toBe(201);
    const finalized = finalizeRes.json();
    expect(finalized.artifact.status).toBe('eligible');
    expect(finalizeRes.body).not.toContain('SECRET_SOURCE');
    expect(finalizeRes.body).not.toContain(WRITE_TOKEN);

    // Console session, releases:write, and telemetry:read can all list metadata only.
    const listResponses = await Promise.all(
      [
        { cookie: SESSION_COOKIE },
        { authorization: `Bearer ${WRITE_TOKEN}` },
        { authorization: `Bearer ${READ_TOKEN}` },
      ].map((headers) =>
        app.inject({
          method: 'GET',
          url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts?environment=production',
          headers,
        }),
      ),
    );
    for (const listRes of listResponses) {
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().data).toHaveLength(1);
      expect(listRes.body).not.toContain('SECRET_SOURCE');
    }

    await app.close();
  });

  it('rejects browser write keys, Console cookies, and telemetry:read tokens on upload routes', async () => {
    const { app } = buildTestApp();
    const compressed = gzipSync(Buffer.from(validMap, 'utf8'));

    const writeKeyRes = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        'x-spectro-key': 'sp_browser_key',
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
      },
      payload: compressed,
    });
    expect(writeKeyRes.statusCode).toBe(401);

    const cookieRes = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        cookie: SESSION_COOKIE,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
      },
      payload: compressed,
    });
    expect(cookieRes.statusCode).toBe(403);

    const readScopeRes = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${READ_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
      },
      payload: compressed,
    });
    expect(readScopeRes.statusCode).toBe(403);

    await app.close();
  });

  it('rejects gzip bombs, checksum mismatches, invalid paths, and conflicting overwrites', async () => {
    const { app } = buildTestApp({ maxUncompressedBytes: 32 * 1024 });

    const bomb = gzipSync(Buffer.alloc(512 * 1024, 0x41));
    const bombRes = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/bomb.js',
      },
      payload: bomb,
    });
    expect(bombRes.statusCode).toBe(413);
    expect(bombRes.json().error.code).toBe('artifact_too_large');

    const mapOne = gzipSync(Buffer.from(validMap, 'utf8'));
    const badChecksum = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
        'x-spectro-checksum-sha256': '0'.repeat(64),
      },
      payload: mapOne,
    });
    expect(badChecksum.statusCode).toBe(400);
    expect(badChecksum.json().error.code).toBe('checksum_mismatch');

    const traversal = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/../secret.js',
      },
      payload: mapOne,
    });
    expect(traversal.statusCode).toBe(400);

    // Stage and finalize first version.
    const stage1 = (
      await app.inject({
        method: 'POST',
        url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
        headers: {
          authorization: `Bearer ${WRITE_TOKEN}`,
          'content-type': 'application/gzip',
          'x-spectro-artifact-path': '/assets/app.js',
        },
        payload: mapOne,
      })
    ).json();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/v1/projects/prj_checkout/releases/1.2.3/artifacts/${stage1.stagingId}/finalize`,
          headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
          payload: { environment: 'production' },
        })
      ).statusCode,
    ).toBe(201);

    // Idempotent retry with identical map returns 200.
    const stage1Retry = (
      await app.inject({
        method: 'POST',
        url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
        headers: {
          authorization: `Bearer ${WRITE_TOKEN}`,
          'content-type': 'application/gzip',
          'x-spectro-artifact-path': '/assets/app.js',
        },
        payload: mapOne,
      })
    ).json();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/v1/projects/prj_checkout/releases/1.2.3/artifacts/${stage1Retry.stagingId}/finalize`,
          headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
          payload: { environment: 'production' },
        })
      ).statusCode,
    ).toBe(200);

    // Different bytes behind the same path/debugId fail closed with 409 artifact_conflict at stage precheck.
    const modifiedMap = gzipSync(
      Buffer.from(JSON.stringify({ ...JSON.parse(validMap), names: ['changedName'] }), 'utf8'),
    );
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
      },
      payload: modifiedMap,
    });
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.json().error.code).toBe('artifact_conflict');

    // Truncated VLQ, invalid field count, out-of-range indices, sparse DoS offsets,
    // overlapping section extents, and oversized strings are rejected at stage time.
    const invalidMaps = [
      { version: 3, sources: ['a.ts'], names: [], mappings: 'g' },
      { version: 3, sources: ['a.ts'], names: [], mappings: 'AA' },
      { version: 3, sources: ['a.ts'], names: [], mappings: 'AAA' },
      { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAAAA' },
      { version: 3, sources: ['a.ts'], names: [], mappings: 'ACAA' },
      { version: 3, sources: ['a.ts'], names: ['n'], mappings: 'AAAAC' },
      {
        version: 3,
        sections: [
          {
            offset: { line: 4_294_967_294, column: 0 },
            map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA' },
          },
        ],
      },
      {
        version: 3,
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;AACA;AACA' },
          },
          {
            offset: { line: 1, column: 0 },
            map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
          },
        ],
      },
      { version: 3, sources: ['a.ts'], names: ['x'.repeat(513)], mappings: 'AAAAA' },
      {
        version: 3,
        sourceRoot: `${'r'.repeat(1_023)}/`,
        sources: [`${'s'.repeat(1_024)}.ts`],
        names: [],
        mappings: 'AAAA',
      },
      {
        version: 3,
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;' },
          },
          {
            offset: { line: 0, column: 5 },
            map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
          },
        ],
      },
      {
        version: 3,
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;;' },
          },
          {
            offset: { line: 1, column: 0 },
            map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
          },
        ],
      },
    ];
    const invalidResponses = await Promise.all(
      invalidMaps.map((badMap, idx) =>
        app.inject({
          method: 'POST',
          url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
          headers: {
            authorization: `Bearer ${WRITE_TOKEN}`,
            'content-type': 'application/gzip',
            'x-spectro-artifact-path': `/assets/bad-${idx}.js`,
          },
          payload: gzipSync(Buffer.from(JSON.stringify(badMap), 'utf8')),
        }),
      ),
    );
    for (const res of invalidResponses) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('invalid_source_map');
    }

    // Valid adjacent section after trailing semicolon is accepted at stage time.
    const trailingSemiStage = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/trailing-semi.js',
      },
      payload: gzipSync(
        Buffer.from(
          JSON.stringify({
            version: 3,
            sections: [
              {
                offset: { line: 0, column: 0 },
                map: { version: 3, sources: ['a.ts'], names: [], mappings: 'AAAA;' },
              },
              {
                offset: { line: 1, column: 0 },
                map: { version: 3, sources: ['b.ts'], names: [], mappings: 'AAAA' },
              },
            ],
          }),
          'utf8',
        ),
      ),
    });
    expect(trailingSemiStage.statusCode).toBe(201);

    await app.close();
  });

  it('keeps /finalize and stage -> finalize retries idempotent after staging cleanup and at exact quota capacity', async () => {
    const compressed = gzipSync(Buffer.from(validMap, 'utf8'));
    const checksum = sha256Hex(compressed);
    const { app, blobStore } = buildTestApp({
      maxArtifactsPerRelease: 1,
      maxArtifactsPerProject: 1,
      maxBytesPerRelease: compressed.byteLength,
      maxBytesPerProject: compressed.byteLength,
    });

    const stageRes = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
        'x-spectro-checksum-sha256': checksum,
      },
      payload: compressed,
    });
    expect(stageRes.statusCode).toBe(201);
    const stagingId = stageRes.json<{ stagingId: string }>().stagingId;

    const firstFinalize = await app.inject({
      method: 'POST',
      url: `/v1/projects/prj_checkout/releases/1.2.3/artifacts/${stagingId}/finalize`,
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
      payload: { environment: 'production', sha256Checksum: checksum },
    });
    expect(firstFinalize.statusCode).toBe(201);
    const firstArtifact = firstFinalize.json<{ artifact: ReleaseArtifactMetadata }>().artifact;

    // Large staged .map.gz payload was removed immediately after commit.
    await expect(blobStore.readStaging(`staging/${stagingId}.map.gz`)).rejects.toThrow(
      /not found/i,
    );

    // Repeated POST /finalize returns 200 with the exact same artifact metadata.
    const retryFinalize = await app.inject({
      method: 'POST',
      url: `/v1/projects/prj_checkout/releases/1.2.3/artifacts/${stagingId}/finalize`,
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
      payload: { environment: 'production', sha256Checksum: checksum },
    });
    expect(retryFinalize.statusCode).toBe(200);
    expect(retryFinalize.json()).toEqual({ artifact: firstArtifact });

    // Retry with wrong checksum returns 400 checksum_mismatch.
    const badChecksumRetry = await app.inject({
      method: 'POST',
      url: `/v1/projects/prj_checkout/releases/1.2.3/artifacts/${stagingId}/finalize`,
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
      payload: { environment: 'production', sha256Checksum: '0'.repeat(64) },
    });
    expect(badChecksumRetry.statusCode).toBe(400);
    expect(badChecksumRetry.json().error.code).toBe('checksum_mismatch');

    // Retry with wrong release returns 403 forbidden.
    const badReleaseRetry = await app.inject({
      method: 'POST',
      url: `/v1/projects/prj_checkout/releases/9.9.9/artifacts/${stagingId}/finalize`,
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
      payload: { environment: 'production', sha256Checksum: checksum },
    });
    expect(badReleaseRetry.statusCode).toBe(403);

    // Retrying stage -> finalize from scratch for the identical artifact succeeds at exact quota capacity.
    const restageSame = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/app.js',
        'x-spectro-checksum-sha256': checksum,
      },
      payload: compressed,
    });
    expect(restageSame.statusCode).toBe(201);
    const refinalizeSame = await app.inject({
      method: 'POST',
      url: `/v1/projects/prj_checkout/releases/1.2.3/artifacts/${restageSame.json<{ stagingId: string }>().stagingId}/finalize`,
      headers: { authorization: `Bearer ${WRITE_TOKEN}`, 'content-type': 'application/json' },
      payload: { environment: 'production', sha256Checksum: checksum },
    });
    expect(refinalizeSame.statusCode).toBe(200);
    expect(refinalizeSame.json()).toEqual({ artifact: firstArtifact });

    // A different extra artifact at exact quota capacity is still rejected with 409 quota_exceeded.
    const differentMap = gzipSync(
      Buffer.from(
        JSON.stringify({ version: 3, sources: ['other.ts'], names: ['fn'], mappings: 'AAAA' }),
        'utf8',
      ),
    );
    const overQuota = await app.inject({
      method: 'POST',
      url: '/v1/projects/prj_checkout/releases/1.2.3/artifacts/stage?environment=production',
      headers: {
        authorization: `Bearer ${WRITE_TOKEN}`,
        'content-type': 'application/gzip',
        'x-spectro-artifact-path': '/assets/other.js',
      },
      payload: differentMap,
    });
    expect(overQuota.statusCode).toBe(409);
    expect(overQuota.json().error.code).toBe('quota_exceeded');

    await app.close();
  });
});
