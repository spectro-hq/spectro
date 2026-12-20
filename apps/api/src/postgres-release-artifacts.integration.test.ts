import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  DEFAULT_ARTIFACT_LIMITS,
  LocalArtifactBlobStore,
  immutableBlobKey,
  sha256Hex,
} from '@spectro/artifacts';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApiApp } from './app.js';
import type { HostedAuthOptions } from './hosted-auth.js';
import { PostgresApiTokenStore } from './postgres-api-tokens.js';
import { PostgresReleaseArtifactStore } from './postgres-release-artifacts.js';
import {
  ArtifactConflictError,
  ArtifactQuotaExceededError,
  type ReleaseArtifactMetadata,
} from './release-artifacts.js';

const describeIntegration = process.env.SPECTRO_INTEGRATION === '1' ? describe : describe.skip;

describeIntegration('PostgreSQL release artifacts and decision ledger', () => {
  const sql = postgres(
    process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
    { max: 6 },
  );
  const tokenStore = new PostgresApiTokenStore(sql);
  const artifactStore = new PostgresReleaseArtifactStore(sql);
  const suffix = randomUUID().replaceAll('-', '');
  const userId = `usr_art_${suffix}`;
  const orgId = `org_art_${suffix}`;
  const projectId = `prj_art_${suffix}`;
  let tokenId = '';
  let tokenPlaintext = '';
  let blobDir = '';
  let blobStore: LocalArtifactBlobStore;

  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'spectro-pg-art-'));
    blobStore = new LocalArtifactBlobStore({ rootDir: blobDir });
    await sql`INSERT INTO console_users (id, email) VALUES (${userId}, ${`art_${suffix}@example.test`})`;
    await sql`INSERT INTO organizations (id, name) VALUES (${orgId}, 'Artifacts Org')`;
    await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'owner')`;
    await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${orgId}, 'Web')`;
    await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, 'production')`;
    const created = await tokenStore.create({
      userId,
      organizationId: orgId,
      label: 'CI uploader',
      scopes: ['releases:write'],
      projectIds: [projectId],
      environments: ['production'],
      expiresInDays: 7,
    });
    tokenId = created.metadata.id;
    tokenPlaintext = created.token;
  });

  afterAll(async () => {
    await sql`DELETE FROM error_symbolication_decisions WHERE project_id = ${projectId}`;
    await sql`DELETE FROM release_artifacts WHERE project_id = ${projectId}`;
    await sql`DELETE FROM releases WHERE project_id = ${projectId}`;
    await sql`DELETE FROM workspace_audit_log WHERE organization_id = ${orgId}`;
    await sql`
      DELETE FROM api_token_environments WHERE token_id IN (
        SELECT id FROM api_tokens WHERE organization_id = ${orgId}
      )
    `;
    await sql`
      DELETE FROM api_token_projects WHERE token_id IN (
        SELECT id FROM api_tokens WHERE organization_id = ${orgId}
      )
    `;
    await sql`DELETE FROM api_tokens WHERE organization_id = ${orgId}`;
    await sql`DELETE FROM project_environments WHERE project_id = ${projectId}`;
    await sql`DELETE FROM projects WHERE id = ${projectId}`;
    await sql`DELETE FROM organization_memberships WHERE organization_id = ${orgId}`;
    await sql`DELETE FROM organizations WHERE id = ${orgId}`;
    await sql`DELETE FROM console_users WHERE id = ${userId}`;
    await sql.end();
    rmSync(blobDir, { recursive: true, force: true });
  });

  it('finalizes eligible metadata with clock_timestamp, enforces idempotency and conflict rules, and serializes quotas', async () => {
    const mapBytes = gzipSync(
      Buffer.from(
        JSON.stringify({ version: 3, sources: ['a.ts'], names: ['f'], mappings: 'AAAA' }),
      ),
    );
    const checksum = sha256Hex(mapBytes);
    const blobKey = immutableBlobKey(projectId, checksum);
    await blobStore.putStaging('staging/stg_pg_1.map.gz', mapBytes, checksum);
    await blobStore.promoteToImmutable('staging/stg_pg_1.map.gz', blobKey, checksum);

    const beforeMs = Date.now();
    const first = await artifactStore.finalize({
      projectId,
      releaseVersion: '1.0.0',
      environment: 'production',
      artifactPath: '/assets/a.js',
      debugId: '550e8400-e29b-41d4-a716-446655440000',
      blobKey,
      sha256Checksum: checksum,
      compressedBytes: mapBytes.byteLength,
      uncompressedBytes: 64,
      sourceCount: 1,
      mappingTokenCount: 1,
      tokenId,
      limits: DEFAULT_ARTIFACT_LIMITS,
    });
    expect(first.outcome).toBe('created');
    expect(new Date(first.artifact.finalizedAt).getTime()).toBeGreaterThanOrEqual(beforeMs - 1_000);

    // Idempotent retry returns existing row.
    const retry = await artifactStore.finalize({
      projectId,
      releaseVersion: '1.0.0',
      environment: 'production',
      artifactPath: '/assets/a.js',
      debugId: '550e8400-e29b-41d4-a716-446655440000',
      blobKey,
      sha256Checksum: checksum,
      compressedBytes: mapBytes.byteLength,
      uncompressedBytes: 64,
      sourceCount: 1,
      mappingTokenCount: 1,
      tokenId,
      limits: DEFAULT_ARTIFACT_LIMITS,
    });
    expect(retry.outcome).toBe('existing');
    expect(retry.artifact.id).toBe(first.artifact.id);

    // Different checksum with same debugId is rejected.
    await expect(
      artifactStore.finalize({
        projectId,
        releaseVersion: '1.0.1',
        environment: 'production',
        artifactPath: '/assets/other.js',
        debugId: '550e8400-e29b-41d4-a716-446655440000',
        blobKey: immutableBlobKey(projectId, '1'.repeat(64)),
        sha256Checksum: '1'.repeat(64),
        compressedBytes: 100,
        uncompressedBytes: 200,
        sourceCount: 1,
        mappingTokenCount: 1,
        tokenId,
        limits: DEFAULT_ARTIFACT_LIMITS,
      }),
    ).rejects.toThrow(ArtifactConflictError);

    // Concurrent quota enforcement under pg_advisory_xact_lock allows only 1 additional artifact.
    const tightLimits = {
      maxArtifactsPerRelease: 2,
      maxBytesPerRelease: 100 * 1024 * 1024,
      maxArtifactsPerProject: 2,
      maxBytesPerProject: 100 * 1024 * 1024,
    };
    const outcomes = await Promise.allSettled([
      artifactStore.finalize({
        projectId,
        releaseVersion: '1.0.0',
        environment: 'production',
        artifactPath: '/assets/b.js',
        debugId: null,
        blobKey: immutableBlobKey(projectId, '2'.repeat(64)),
        sha256Checksum: '2'.repeat(64),
        compressedBytes: 100,
        uncompressedBytes: 200,
        sourceCount: 1,
        mappingTokenCount: 1,
        tokenId,
        limits: tightLimits,
      }),
      artifactStore.finalize({
        projectId,
        releaseVersion: '1.0.0',
        environment: 'production',
        artifactPath: '/assets/c.js',
        debugId: null,
        blobKey: immutableBlobKey(projectId, '3'.repeat(64)),
        sha256Checksum: '3'.repeat(64),
        compressedBytes: 100,
        uncompressedBytes: 200,
        sourceCount: 1,
        mappingTokenCount: 1,
        tokenId,
        limits: tightLimits,
      }),
    ]);
    const fulfilled = outcomes.filter((item) => item.status === 'fulfilled');
    const rejected = outcomes.filter((item) => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ArtifactQuotaExceededError,
    );

    // ON DELETE RESTRICT protects referenced artifacts from deletion.
    const decisionEventId = randomUUID();
    await sql`
      INSERT INTO error_symbolication_decisions (
        event_id, project_id, selected_artifact_id, symbolication_status,
        fingerprint_version, error_fingerprint
      ) VALUES (
        ${decisionEventId}, ${projectId}, ${first.artifact.id}, 'symbolicated', 2, ${'a'.repeat(32)}
      )
    `;
    await expect(
      sql`DELETE FROM release_artifacts WHERE id = ${first.artifact.id}`,
    ).rejects.toThrow(/foreign key|error_symbolication_decisions|violates/i);

    // Concurrent INSERT ... ON CONFLICT (event_id) DO NOTHING converges to one decision.
    const raceEventId = randomUUID();
    const [r1, r2] = await Promise.all([
      sql<{ readonly error_fingerprint: string }[]>`
        INSERT INTO error_symbolication_decisions (
          event_id, project_id, selected_artifact_id, symbolication_status,
          fingerprint_version, error_fingerprint
        ) VALUES (
          ${raceEventId}, ${projectId}, NULL, 'missing_artifact', 1, ${'b'.repeat(32)}
        ) ON CONFLICT (event_id) DO NOTHING RETURNING error_fingerprint
      `,
      sql<{ readonly error_fingerprint: string }[]>`
        INSERT INTO error_symbolication_decisions (
          event_id, project_id, selected_artifact_id, symbolication_status,
          fingerprint_version, error_fingerprint
        ) VALUES (
          ${raceEventId}, ${projectId}, ${first.artifact.id}, 'symbolicated', 2, ${'c'.repeat(32)}
        ) ON CONFLICT (event_id) DO NOTHING RETURNING error_fingerprint
      `,
    ]);
    expect(r1.length + r2.length).toBe(1);
  });

  it('keeps /finalize and stage -> finalize HTTP retries idempotent against live PostgreSQL at exact quota capacity', async () => {
    const mapBytes = gzipSync(
      Buffer.from(
        JSON.stringify({
          version: 3,
          debugId: '660e8400-e29b-41d4-a716-446655440000',
          sources: ['src/retry.ts'],
          names: ['retryFn'],
          mappings: 'AAAAA',
        }),
      ),
    );
    const checksum = sha256Hex(mapBytes);
    const existingRows = await sql<{ readonly count: number; readonly bytes: string }[]>`
      SELECT count(*)::int AS count, coalesce(sum(compressed_bytes), 0)::bigint AS bytes
      FROM release_artifacts WHERE project_id = ${projectId} AND status = 'eligible'
    `;
    const baseCount = existingRows[0]?.count ?? 0;
    const baseBytes = Number(existingRows[0]?.bytes ?? 0);

    const hostedAuth: HostedAuthOptions = {
      publicOrigin: 'https://console.spectro.example',
      csrfSecret: 'secret-with-more-than-thirty-two-bytes-length',
      oidc: {
        authorizationUrl: async () => new URL('https://issuer.example/authorize'),
        exchange: async () => ({ issuer: 'https://issuer.example', subject: 'sub_retry' }),
      },
      controlPlane: {
        createLoginAttempt: async () => {},
        consumeLoginAttempt: async () => undefined,
        findOrCreateUser: async () => userId,
        createSession: async () => 'unused',
        resolveSession: async () => undefined,
        authorizeProject: async () => undefined,
        revokeSession: async () => {},
      },
    };
    const app = createApiApp({
      hostedAuth,
      machineTokenAuthorizer: tokenStore,
      releaseArtifactStore: artifactStore,
      artifactBlobStore: blobStore,
      artifactLimits: {
        maxArtifactsPerRelease: 1,
        maxBytesPerRelease: mapBytes.byteLength,
        maxArtifactsPerProject: baseCount + 1,
        maxBytesPerProject: baseBytes + mapBytes.byteLength,
      },
    });

    try {
      const stageRes = await app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/releases/2.0.0/artifacts/stage?environment=production`,
        headers: {
          authorization: `Bearer ${tokenPlaintext}`,
          'content-type': 'application/gzip',
          'x-spectro-artifact-path': '/assets/retry.js',
          'x-spectro-checksum-sha256': checksum,
        },
        payload: mapBytes,
      });
      expect(stageRes.statusCode).toBe(201);
      const stagingId = stageRes.json<{ stagingId: string }>().stagingId;

      const finalizeRes = await app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/releases/2.0.0/artifacts/${stagingId}/finalize`,
        headers: {
          authorization: `Bearer ${tokenPlaintext}`,
          'content-type': 'application/json',
        },
        payload: { environment: 'production', sha256Checksum: checksum },
      });
      expect(finalizeRes.statusCode).toBe(201);
      const artifact = finalizeRes.json<{ artifact: ReleaseArtifactMetadata }>().artifact;

      // Repeated /finalize after staged payload removal returns 200.
      const repeatedFinalize = await app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/releases/2.0.0/artifacts/${stagingId}/finalize`,
        headers: {
          authorization: `Bearer ${tokenPlaintext}`,
          'content-type': 'application/json',
        },
        payload: { environment: 'production', sha256Checksum: checksum },
      });
      expect(repeatedFinalize.statusCode).toBe(200);
      expect(repeatedFinalize.json()).toEqual({ artifact });

      // Wrong checksum -> 400; wrong release -> 403.
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/v1/projects/${projectId}/releases/2.0.0/artifacts/${stagingId}/finalize`,
            headers: {
              authorization: `Bearer ${tokenPlaintext}`,
              'content-type': 'application/json',
            },
            payload: { environment: 'production', sha256Checksum: '0'.repeat(64) },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/v1/projects/${projectId}/releases/9.9.9/artifacts/${stagingId}/finalize`,
            headers: {
              authorization: `Bearer ${tokenPlaintext}`,
              'content-type': 'application/json',
            },
            payload: { environment: 'production', sha256Checksum: checksum },
          })
        ).statusCode,
      ).toBe(403);

      // Re-running stage -> finalize at exact quota capacity succeeds with 200.
      const restage = await app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/releases/2.0.0/artifacts/stage?environment=production`,
        headers: {
          authorization: `Bearer ${tokenPlaintext}`,
          'content-type': 'application/gzip',
          'x-spectro-artifact-path': '/assets/retry.js',
          'x-spectro-checksum-sha256': checksum,
        },
        payload: mapBytes,
      });
      expect(restage.statusCode).toBe(201);
      const refinalize = await app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/releases/2.0.0/artifacts/${restage.json<{ stagingId: string }>().stagingId}/finalize`,
        headers: {
          authorization: `Bearer ${tokenPlaintext}`,
          'content-type': 'application/json',
        },
        payload: { environment: 'production', sha256Checksum: checksum },
      });
      expect(refinalize.statusCode).toBe(200);
      expect(refinalize.json()).toEqual({ artifact });

      // A different extra artifact at exact quota capacity is still rejected.
      const extraBytes = gzipSync(
        Buffer.from(
          JSON.stringify({ version: 3, sources: ['src/extra.ts'], names: ['x'], mappings: 'AAAA' }),
        ),
      );
      const overQuota = await app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/releases/2.0.0/artifacts/stage?environment=production`,
        headers: {
          authorization: `Bearer ${tokenPlaintext}`,
          'content-type': 'application/gzip',
          'x-spectro-artifact-path': '/assets/extra.js',
        },
        payload: extraBytes,
      });
      expect(overQuota.statusCode).toBe(409);
      expect(overQuota.json().error.code).toBe('quota_exceeded');
    } finally {
      await app.close();
    }
  });
});
