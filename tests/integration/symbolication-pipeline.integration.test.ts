import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@clickhouse/client';
import {
  DEFAULT_ARTIFACT_LIMITS,
  LocalArtifactBlobStore,
  gzipBytesWithChecksum,
  immutableBlobKey,
  stagingBlobKey,
  type ArtifactBlobStore,
} from '@spectro/artifacts';
import { PostgresApiTokenStore, PostgresReleaseArtifactStore } from '@spectro/api';
import { createAdmissionMetadata, type AdmissionDelivery } from '@spectro/pipeline';
import {
  ClickHouseProcessedEventWriter,
  EventProcessor,
  PostgresSymbolicationStore,
  ProcessorWorker,
  SymbolicationService,
} from '@spectro/processor';
import { ENVELOPE_VERSION, EVENT_VERSION, type Envelope } from '@spectro/protocol';
import postgres from 'postgres';
import { v7 as uuidv7 } from 'uuid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const describeIntegration = process.env.SPECTRO_INTEGRATION === '1' ? describe : describe.skip;

// gen line 1, col 0 -> src/checkout.ts line 42 (0-based 41), col 4 (0-based 4), submitOrder
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function vlq(n: number): string {
  let v = n < 0 ? (-n << 1) + 1 : n << 1;
  let out = '';
  do {
    let d = v & 31;
    v >>>= 5;
    if (v > 0) d |= 32;
    out += B64[d] ?? '';
  } while (v > 0);
  return out;
}

const mapJson = JSON.stringify({
  version: 3,
  file: 'app.js',
  sources: ['src/checkout.ts'],
  names: ['submitOrder'],
  mappings: `${vlq(0)}${vlq(0)}${vlq(41)}${vlq(4)}${vlq(0)}`,
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeErrorEnvelope(input: {
  readonly eventId: string;
  readonly projectId: string;
  readonly releaseVersion: string;
  readonly sentAt: number;
}): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt: input.sentAt,
    items: [
      {
        type: 'event',
        payload: {
          id: input.eventId,
          type: 'error',
          name: 'runtime_error',
          version: EVENT_VERSION,
          timestamp: input.sentAt,
          context: {
            sdk: { name: '@spectro/browser', version: '0.1.0' },
            project: { id: input.projectId },
            environment: 'production',
            release: { version: input.releaseVersion },
          },
          payload: {
            mechanism: 'runtime',
            name: 'TypeError',
            message: 'Checkout failed',
            handled: false,
            stack: [
              {
                filename: 'https://shop.example/assets/app.js',
                function: 'e',
                line: 1,
                column: 1,
                inApp: true,
              },
            ],
          },
        },
      },
    ],
  };
}

function makeDelivery(envelope: Envelope, admittedAt: number): AdmissionDelivery {
  return {
    admitted: { ...createAdmissionMetadata(envelope, admittedAt), envelope },
    acknowledge: vi.fn<AdmissionDelivery['acknowledge']>(),
    retry: vi.fn<AdmissionDelivery['retry']>(),
    terminate: vi.fn<AdmissionDelivery['terminate']>(),
  };
}

describeIntegration('symbolication ACK-loss and MVCC race matrix (ADR-059)', () => {
  const sql = postgres(
    process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
    { max: 6 },
  );
  const clickhouse = createClient({
    url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
    username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
    password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
    database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
  });
  const suffix = uuidv7().replaceAll('-', '');
  const userId = `usr_sym_${suffix}`;
  const orgId = `org_sym_${suffix}`;
  const projectId = `prj_sym_${suffix}`;
  let tokenId = '';
  let blobDir = '';
  let realBlobStore: LocalArtifactBlobStore;

  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'spectro-sym-int-'));
    realBlobStore = new LocalArtifactBlobStore({ rootDir: blobDir });
    await sql`INSERT INTO console_users (id, email) VALUES (${userId}, ${`sym_${suffix}@example.test`})`;
    await sql`INSERT INTO organizations (id, name) VALUES (${orgId}, 'Sym Org')`;
    await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'owner')`;
    await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${orgId}, 'Sym Project')`;
    await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, 'production')`;
    const tokenStore = new PostgresApiTokenStore(sql);
    const created = await tokenStore.create({
      userId,
      organizationId: orgId,
      label: 'Sym CI',
      scopes: ['releases:write'],
      projectIds: [projectId],
      environments: ['production'],
      expiresInDays: 7,
    });
    tokenId = created.metadata.id;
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
    await clickhouse.close();
    rmSync(blobDir, { recursive: true, force: true });
  });

  async function queryFinalRow(eventId: string) {
    const result = await clickhouse.query({
      query: `
        SELECT event_id, admitted_at_ms, error_fingerprint, fingerprint_version,
          symbolication_status, selected_artifact_id
        FROM spectro.events_v1 FINAL
        WHERE project_id = {projectId:String} AND event_id = {eventId:UUID}
      `,
      query_params: { projectId, eventId },
      format: 'JSONEachRow',
    });
    const rows = (await result.json()) as Array<{
      event_id: string;
      admitted_at_ms: number | string;
      error_fingerprint: string;
      fingerprint_version: number;
      symbolication_status: string;
      selected_artifact_id: string;
    }>;
    expect(rows).toHaveLength(1);
    return rows[0]!;
  }

  async function stageAndPromote(stgId: string) {
    const { compressed, sha256Checksum } = gzipBytesWithChecksum(Buffer.from(mapJson, 'utf8'));
    const stgKey = stagingBlobKey(stgId);
    const blobKey = immutableBlobKey(projectId, sha256Checksum);
    await realBlobStore.putStaging(stgKey, compressed, sha256Checksum);
    await realBlobStore.promoteToImmutable(stgKey, blobKey, sha256Checksum);
    return { compressed, sha256Checksum, blobKey };
  }

  it('Scenario 1: v2 symbolicated survives cold-cache + transient blob failure retry without fallback write or ACK', async () => {
    const artifactStore = new PostgresReleaseArtifactStore(sql);
    const { compressed, sha256Checksum, blobKey } = await stageAndPromote('stg_scn1');
    const finalized = await artifactStore.finalize({
      projectId,
      releaseVersion: '1.0.0-s1',
      environment: 'production',
      artifactPath: '/assets/app.js',
      debugId: null,
      blobKey,
      sha256Checksum,
      compressedBytes: compressed.byteLength,
      uncompressedBytes: Buffer.byteLength(mapJson),
      sourceCount: 1,
      mappingTokenCount: 1,
      tokenId,
      limits: DEFAULT_ARTIFACT_LIMITS,
    });

    let failBlob = false;
    const toggleBlobStore: ArtifactBlobStore = {
      putStaging: (k, d, c) => realBlobStore.putStaging(k, d, c),
      readStaging: (k, c) => realBlobStore.readStaging(k, c),
      promoteToImmutable: (s, i, c) => realBlobStore.promoteToImmutable(s, i, c),
      deleteStaging: (k) => realBlobStore.deleteStaging(k),
      cleanupAbandonedStaging: (o) => realBlobStore.cleanupAbandonedStaging(o),
      async readImmutable(k, c) {
        if (failBlob) throw new Error('transient blob outage');
        return realBlobStore.readImmutable(k, c);
      },
    };

    const symStore = new PostgresSymbolicationStore(sql);
    const symService = new SymbolicationService({ store: symStore, blobStore: toggleBlobStore });
    let clockMs = 1_789_368_100_000;
    const processor = new EventProcessor(
      new ClickHouseProcessedEventWriter(clickhouse),
      () => (clockMs += 1_000),
      symService,
    );

    const eventId = uuidv7();
    const admittedAt = 1_789_368_099_000;
    const envelope = makeErrorEnvelope({
      eventId,
      projectId,
      releaseVersion: '1.0.0-s1',
      sentAt: 1_789_368_098_000,
    });

    // First attempt writes v2 to ClickHouse; simulate lost JetStream ACK.
    const firstDelivery = makeDelivery(envelope, admittedAt);
    await new ProcessorWorker({ next: async () => firstDelivery }, processor).runOnce();
    const firstRow = await queryFinalRow(eventId);
    expect(firstRow.symbolication_status).toBe('symbolicated');
    expect(firstRow.fingerprint_version).toBe(2);
    expect(firstRow.selected_artifact_id).toBe(finalized.artifact.id);
    expect(Number(firstRow.admitted_at_ms)).toBe(admittedAt);

    // Clear LRU cache and inject transient storage failure -> MUST retry, no ACK, no fallback!
    symService.clearCache();
    failBlob = true;
    const failingDelivery = makeDelivery(envelope, admittedAt);
    await expect(
      new ProcessorWorker({ next: async () => failingDelivery }, processor, 1_500).runOnce(),
    ).rejects.toThrow('transient blob outage');
    expect(failingDelivery.acknowledge).not.toHaveBeenCalled();
    expect(failingDelivery.retry).toHaveBeenCalledWith(1_500);

    // Restore storage -> replay converges to identical FINAL v2 row.
    failBlob = false;
    const replayDelivery = makeDelivery(envelope, admittedAt);
    await new ProcessorWorker({ next: async () => replayDelivery }, processor).runOnce();
    expect(replayDelivery.acknowledge).toHaveBeenCalledOnce();
    expect(await queryFinalRow(eventId)).toEqual(firstRow);
  });

  it('Scenario 2: frozen v1 missing_artifact remains v1 after a later eligible source map commit', async () => {
    const symService = new SymbolicationService({
      store: new PostgresSymbolicationStore(sql),
      blobStore: realBlobStore,
    });
    let clockMs = 1_789_368_200_000;
    const processor = new EventProcessor(
      new ClickHouseProcessedEventWriter(clickhouse),
      () => (clockMs += 1_000),
      symService,
    );

    const eventId = uuidv7();
    const admittedAt = 1_789_368_199_000;
    const envelope = makeErrorEnvelope({
      eventId,
      projectId,
      releaseVersion: '1.0.0-s2',
      sentAt: 1_789_368_198_000,
    });

    const firstDelivery = makeDelivery(envelope, admittedAt);
    await new ProcessorWorker({ next: async () => firstDelivery }, processor).runOnce();
    const firstRow = await queryFinalRow(eventId);
    expect(firstRow.symbolication_status).toBe('missing_artifact');
    expect(firstRow.fingerprint_version).toBe(1);
    expect(firstRow.selected_artifact_id).toBe('');

    // Upload & finalize matching artifact AFTER first decision froze.
    const { compressed, sha256Checksum, blobKey } = await stageAndPromote('stg_scn2');
    await new PostgresReleaseArtifactStore(sql).finalize({
      projectId,
      releaseVersion: '1.0.0-s2',
      environment: 'production',
      artifactPath: '/assets/app.js',
      debugId: null,
      blobKey,
      sha256Checksum,
      compressedBytes: compressed.byteLength,
      uncompressedBytes: Buffer.byteLength(mapJson),
      sourceCount: 1,
      mappingTokenCount: 1,
      tokenId,
      limits: DEFAULT_ARTIFACT_LIMITS,
    });

    // Replay MUST reuse frozen v1 missing_artifact decision.
    const replayDelivery = makeDelivery(envelope, admittedAt);
    await new ProcessorWorker({ next: async () => replayDelivery }, processor).runOnce();
    expect(await queryFinalRow(eventId)).toEqual(firstRow);
  });

  it('Scenario 3: MVCC cross-commit race keeps frozen v1 even when upload started before admittedAt and committed before replay', async () => {
    const insideTx = createDeferred<void>();
    const releaseCommit = createDeferred<void>();
    const artifactStore = new PostgresReleaseArtifactStore(sql, {
      async beforeFinalizeCommit() {
        insideTx.resolve();
        await releaseCommit.promise;
      },
    });

    // Stage BEFORE event admittedAt.
    const { compressed, sha256Checksum, blobKey } = await stageAndPromote('stg_scn3');
    const admittedAt = Date.now() + 5_000;

    // Start finalization transaction and pause BEFORE commit.
    const finalizePromise = artifactStore.finalize({
      projectId,
      releaseVersion: '1.0.0-s3',
      environment: 'production',
      artifactPath: '/assets/app.js',
      debugId: null,
      blobKey,
      sha256Checksum,
      compressedBytes: compressed.byteLength,
      uncompressedBytes: Buffer.byteLength(mapJson),
      sourceCount: 1,
      mappingTokenCount: 1,
      tokenId,
      limits: DEFAULT_ARTIFACT_LIMITS,
    });
    await insideTx.promise;

    let firstRow;
    try {
      const symService = new SymbolicationService({
        store: new PostgresSymbolicationStore(sql),
        blobStore: realBlobStore,
      });
      let clockMs = 1_789_368_300_000;
      const processor = new EventProcessor(
        new ClickHouseProcessedEventWriter(clickhouse),
        () => (clockMs += 1_000),
        symService,
      );

      const eventId = uuidv7();
      const envelope = makeErrorEnvelope({
        eventId,
        projectId,
        releaseVersion: '1.0.0-s3',
        sentAt: admittedAt - 1_000,
      });

      // While finalization tx is uncommitted, processor sees no eligible artifact and freezes v1.
      const firstDelivery = makeDelivery(envelope, admittedAt);
      await new ProcessorWorker({ next: async () => firstDelivery }, processor).runOnce();
      firstRow = await queryFinalRow(eventId);
      expect(firstRow.symbolication_status).toBe('missing_artifact');
      expect(firstRow.fingerprint_version).toBe(1);
      expect(Number(firstRow.admitted_at_ms)).toBe(admittedAt);

      // NOW commit the finalization transaction so the artifact becomes eligible.
      releaseCommit.resolve();
      const finalized = await finalizePromise;
      expect(finalized.artifact.status).toBe('eligible');

      // Replay after lost ACK MUST STILL reuse the frozen v1 decision (zero v1 -> v2 drift!).
      const replayDelivery = makeDelivery(envelope, admittedAt);
      await new ProcessorWorker({ next: async () => replayDelivery }, processor).runOnce();
      expect(await queryFinalRow(eventId)).toEqual(firstRow);
    } finally {
      releaseCommit.resolve();
      await finalizePromise.catch(() => undefined);
    }
  });

  it('Scenario 4: mixed-bundle stack leaves unrelated bundle frames unmapped and freezes partial/v1', async () => {
    const symService = new SymbolicationService({
      store: new PostgresSymbolicationStore(sql),
      blobStore: realBlobStore,
    });
    let clockMs = 1_789_368_400_000;
    const processor = new EventProcessor(
      new ClickHouseProcessedEventWriter(clickhouse),
      () => (clockMs += 1_000),
      symService,
    );

    const eventId = uuidv7();
    const admittedAt = 1_789_368_399_000;
    const mixedEnvelope: Envelope = {
      version: ENVELOPE_VERSION,
      sentAt: 1_789_368_398_000,
      items: [
        {
          type: 'event',
          payload: {
            id: eventId,
            type: 'error',
            name: 'runtime_error',
            version: EVENT_VERSION,
            timestamp: 1_789_368_398_000,
            context: {
              sdk: { name: '@spectro/browser', version: '0.1.0' },
              project: { id: projectId },
              environment: 'production',
              release: { version: '1.0.0-s1' },
            },
            payload: {
              mechanism: 'runtime',
              name: 'TypeError',
              message: 'Mixed bundle failure',
              handled: false,
              stack: [
                {
                  filename: 'https://shop.example/assets/app.js',
                  function: 'e',
                  line: 1,
                  column: 1,
                  inApp: true,
                },
                {
                  filename: 'https://shop.example/assets/vendor.js',
                  function: 'v',
                  line: 1,
                  column: 1,
                  inApp: true,
                },
              ],
            },
          },
        },
      ],
    };

    const firstDelivery = makeDelivery(mixedEnvelope, admittedAt);
    await new ProcessorWorker({ next: async () => firstDelivery }, processor).runOnce();
    const firstRow = await queryFinalRow(eventId);
    expect(firstRow.symbolication_status).toBe('partial');
    expect(firstRow.fingerprint_version).toBe(1);

    symService.clearCache();
    const replayDelivery = makeDelivery(mixedEnvelope, admittedAt);
    await new ProcessorWorker({ next: async () => replayDelivery }, processor).runOnce();
    expect(await queryFinalRow(eventId)).toEqual(firstRow);
  });
});
