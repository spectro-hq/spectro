import { createHash, randomUUID } from 'node:crypto';

import { connect, type NatsConnection } from '@nats-io/transport-node';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FencedQuotaAdmissionCoordinator,
  PostgresIngestWriteKeyAuthorizer,
  PostgresQuotaAdmissionRepository,
  createIngestApp,
  type QuotaWouldRejectNotice,
} from '@spectro/ingest';
import {
  JetStreamAdmissionSink,
  LocalTestQuotaCustody,
  canonicalEnvelopeByteLength,
  deleteJetStreamStream,
  ensureJetStreamPipeline,
  readJetStreamStreamSummary,
  type FencedAdmissionPublisher,
} from '@spectro/pipeline';
import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  MAX_ENVELOPE_BYTES,
  serializedByteLength,
  validateEnvelope,
  type Envelope,
  type SpectroEvent,
} from '@spectro/protocol';

const enabled = process.env.SPECTRO_INTEGRATION === '1';
const suite = enabled ? describe : describe.skip;

const POSTGRES_URL =
  process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro';
const NATS_URL = process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222';

const sql = postgres(POSTGRES_URL, { max: 12 });
const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
const userId = `usr_qc2_${suffix}`;
const organizationIds: string[] = [];
const projectIds: string[] = [];
const createdStreams: string[] = [];

const DIGEST_KEY_V1 = Buffer.from('quota-c2-integration-test-key-v1-0123456789');
const custody = LocalTestQuotaCustody.create({
  currentVersion: 1,
  keys: new Map([[1, DIGEST_KEY_V1]]),
});

let nats: NatsConnection;
let nextEventNumber = 1;

function nextEventId(): string {
  const id = `019e0000-0000-7000-8000-${nextEventNumber.toString(16).padStart(12, '0')}`;
  nextEventNumber += 1;
  return id;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForBlockedWaiter(blockerPid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- poll pg_stat_activity until waiter blocks.
    const [row] = await sql<{ readonly waiting: boolean }[]>`
      SELECT EXISTS (
        SELECT 1
        FROM pg_stat_activity
        WHERE wait_event_type = 'Lock'
          AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
      ) AS waiting
    `;
    if (row?.waiting) return;
    // oxlint-disable-next-line no-await-in-loop -- short backoff between lock-wait polls.
    await sleep(10);
  }
  throw new Error(`Timed out waiting for backend blocked on PID ${String(blockerPid)}`);
}

function makeCustomEvent(
  id: string,
  projectId: string,
  environment: string,
  label: string,
): SpectroEvent<'custom'> {
  return {
    id,
    type: 'custom',
    name: 'quota_c2_event',
    version: EVENT_VERSION,
    timestamp: Date.now(),
    context: {
      sdk: { name: '@spectro/integration-test', version: '0.1.0' },
      project: { id: projectId },
      environment,
    },
    payload: { properties: { label } },
  };
}

function makeEnvelope(events: readonly SpectroEvent[], sentAt: number = Date.now()): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt,
    items: events.map((payload) => ({ type: 'event' as const, payload })),
  };
}

function makeMaximumEnvelope(projectId: string, environment: string, caseName: string): Envelope {
  const events = Array.from({ length: 100 }, (_unused, index) => {
    const event = makeCustomEvent(
      nextEventId(),
      projectId,
      environment,
      `${caseName}-${String(index)}`,
    );
    event.payload.properties = Object.fromEntries(
      Array.from({ length: 6 }, (_item, property) => [`p${String(property)}`, '']),
    );
    return event;
  });
  const envelope = makeEnvelope(events);
  const baseBytes = canonicalEnvelopeByteLength(envelope);
  const extra = MAX_ENVELOPE_BYTES - baseBytes;
  if (extra < 0) throw new Error('Maximum envelope fixture underflow');
  for (const [eventIndex, event] of events.entries()) {
    for (let property = 0; property < 6; property += 1) {
      const slot = eventIndex * 6 + property;
      const length = Math.floor(extra / 600) + (slot < extra % 600 ? 1 : 0);
      event.payload.properties[`p${String(property)}`] = 'x'.repeat(length);
    }
  }
  const validation = validateEnvelope(envelope);
  if (!validation.success) {
    throw new Error(`Maximum envelope fixture is invalid: ${JSON.stringify(validation.issues)}`);
  }
  if (serializedByteLength(envelope) > MAX_ENVELOPE_BYTES) {
    throw new Error('Maximum envelope fixture exceeds 1 MiB wire bound');
  }
  if (canonicalEnvelopeByteLength(envelope) !== MAX_ENVELOPE_BYTES) {
    throw new Error('Maximum envelope fixture is not exactly 1 MiB canonical');
  }
  return envelope;
}

interface Fixture {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly writeKeyId: string;
  readonly rawWriteKey: string;
}

interface PolicyOptions {
  readonly mode?: 'off' | 'shadow' | 'enforce';
  readonly monthlyEvents?: number;
  readonly monthlyBytes?: number;
  readonly keyEventCapacity?: number;
  readonly keyEventRefill?: number;
  readonly projectEventCapacity?: number;
  readonly projectEventRefill?: number;
  readonly keyByteCapacity?: number;
  readonly keyByteRefill?: number;
  readonly projectByteCapacity?: number;
  readonly projectByteRefill?: number;
}

async function createFixture(label: string, policy: PolicyOptions = {}): Promise<Fixture> {
  const token = `${label.replaceAll(/[^A-Za-z0-9_]/gu, '_')}_${suffix}`;
  const organizationId = `org_qc2_${token}`;
  const projectId = `prj_qc2_${token}`;
  const writeKeyId = `key_qc2_${token}`;
  const rawWriteKey = `spk_${token.padEnd(43, 'a').slice(0, 43)}`;
  const environment = 'production';
  await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, ${`QC2 ${label}`})`;
  await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${organizationId}, ${`QC2 ${label}`})`;
  await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${environment})`;
  const verifier = createHash('sha256').update(rawWriteKey, 'utf8').digest();
  await sql`
    INSERT INTO project_write_keys (
      id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
    ) VALUES (
      ${writeKeyId}, ${projectId}, ${environment}, 'C2 fixture', ${verifier},
      'qc2_hint', ${sql.json([])}, ${userId}
    )
  `;
  await sql`
    INSERT INTO quota.project_admission_policies (
      project_id, mode, monthly_events, monthly_bytes,
      key_event_capacity, key_event_refill,
      project_event_capacity, project_event_refill,
      key_byte_capacity, key_byte_refill,
      project_byte_capacity, project_byte_refill,
      current_digest_version, operator_audit_ref
    ) VALUES (
      ${projectId}, ${policy.mode ?? 'enforce'},
      ${policy.monthlyEvents ?? 100_000}, ${policy.monthlyBytes ?? 262_144_000},
      ${policy.keyEventCapacity ?? 100}, ${policy.keyEventRefill ?? 20},
      ${policy.projectEventCapacity ?? 500}, ${policy.projectEventRefill ?? 100},
      ${policy.keyByteCapacity ?? 1_048_576}, ${policy.keyByteRefill ?? 262_144},
      ${policy.projectByteCapacity ?? 4_194_304}, ${policy.projectByteRefill ?? 1_048_576},
      1, 'quota-c2-fixture'
    )
  `;
  organizationIds.push(organizationId);
  projectIds.push(projectId);
  return { organizationId, projectId, environment, writeKeyId, rawWriteKey };
}

async function addWriteKey(
  fixture: Fixture,
  label: string,
): Promise<{ readonly writeKeyId: string; readonly rawWriteKey: string }> {
  const token = `${label.replaceAll(/[^A-Za-z0-9_]/gu, '_')}_${suffix}`;
  const writeKeyId = `key_qc2_${token}`;
  const rawWriteKey = `spk_${token.padEnd(43, 'b').slice(0, 43)}`;
  const verifier = createHash('sha256').update(rawWriteKey, 'utf8').digest();
  await sql`
    INSERT INTO project_write_keys (
      id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
    ) VALUES (
      ${writeKeyId}, ${fixture.projectId}, ${fixture.environment}, 'C2 extra key', ${verifier},
      'qc2_ext', ${sql.json([])}, ${userId}
    )
  `;
  return { writeKeyId, rawWriteKey };
}

async function setQuotaMode(mode: 'off' | 'shadow' | 'enforce'): Promise<void> {
  await sql`
    UPDATE quota.service_switches
    SET quota_mode = ${mode}, updated_at = clock_timestamp()
    WHERE singleton
  `;
}

async function createIsolatedStream(label: string): Promise<{
  readonly streamName: string;
  readonly subject: string;
}> {
  const id = `${label}_${suffix}`.toUpperCase().replaceAll(/[^A-Z0-9_]/gu, '_');
  const streamName = `QC2_${id}`;
  const subject = `spectro.qc2.${label.toLowerCase().replaceAll(/[^a-z0-9_]/gu, '_')}.${suffix}`;
  const consumerName = `qc2_consumer_${label.toLowerCase().replaceAll(/[^a-z0-9_]/gu, '_')}`;
  await ensureJetStreamPipeline(nats, {
    streamName,
    subject,
    consumerName,
    maxBytes: 25 * 1024 * 1024,
  });
  createdStreams.push(streamName);
  return { streamName, subject };
}

interface ReplicaInstance {
  readonly baseUrl: string;
  readonly logLines: string[];
  readonly wouldRejectNotices: QuotaWouldRejectNotice[];
  close(): Promise<void>;
}

async function startReplicaCluster(
  count: number,
  options: {
    readonly streamName: string;
    readonly subject: string;
    readonly publisherOverride?: FencedAdmissionPublisher;
    readonly quotaAdmissionWrapper?: (
      inner: PostgresQuotaAdmissionRepository,
    ) => PostgresQuotaAdmissionRepository;
    readonly leaseMs?: number;
    readonly publishTimeoutMs?: number;
    readonly leaseSafetyMarginMs?: number;
  },
): Promise<readonly ReplicaInstance[]> {
  const replicas: ReplicaInstance[] = [];
  for (let index = 0; index < count; index += 1) {
    const authSql: Sql = postgres(POSTGRES_URL, { max: 8, prepare: false });
    const quotaSql: Sql = postgres(POSTGRES_URL, { max: 8, prepare: false });
    const logLines: string[] = [];
    const wouldRejectNotices: QuotaWouldRejectNotice[] = [];
    const sink = new JetStreamAdmissionSink(nats, Date.now, {
      streamName: options.streamName,
      subject: options.subject,
    });
    const innerRepo = new PostgresQuotaAdmissionRepository(quotaSql);
    const repo = options.quotaAdmissionWrapper
      ? options.quotaAdmissionWrapper(innerRepo)
      : innerRepo;
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody,
      quotaAdmission: repo,
      publisher: options.publisherOverride ?? sink,
      ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
      ...(options.publishTimeoutMs === undefined
        ? {}
        : { publishTimeoutMs: options.publishTimeoutMs }),
      ...(options.leaseSafetyMarginMs === undefined
        ? {}
        : { leaseSafetyMarginMs: options.leaseSafetyMarginMs }),
      onWouldReject: (notice) => {
        wouldRejectNotices.push(notice);
      },
    });
    const app = createIngestApp({
      writeKeyAuthorizer: new PostgresIngestWriteKeyAuthorizer(authSql),
      quotaAdmission: coordinator,
      store: sink,
      logger: {
        level: 'info',
        stream: {
          write(chunk: string) {
            logLines.push(chunk);
          },
        },
      },
    });
    // oxlint-disable-next-line no-await-in-loop -- start each replica sequentially on ephemeral localhost port.
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    replicas.push({
      baseUrl: address,
      logLines,
      wouldRejectNotices,
      close: async () => {
        await app.close();
        await Promise.all([authSql.end(), quotaSql.end()]);
      },
    });
  }
  return replicas;
}

async function postEnvelope(
  baseUrl: string,
  rawWriteKey: string,
  envelope: Envelope,
): Promise<{
  readonly status: number;
  readonly retryAfter: string | null;
  readonly exposeHeaders: string | null;
  readonly body: unknown;
  readonly rawBody: string;
}> {
  const response = await fetch(`${baseUrl}/v1/envelope`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-spectro-key': rawWriteKey,
      origin: 'https://app.example.test',
    },
    body: JSON.stringify(envelope),
  });
  const rawBody = await response.text();
  let body: unknown = rawBody;
  try {
    body = JSON.parse(rawBody);
  } catch {
    body = rawBody;
  }
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    exposeHeaders: response.headers.get('access-control-expose-headers'),
    body,
    rawBody,
  };
}

async function projectUsageEvents(projectId: string): Promise<number> {
  const [row] = await sql<{ readonly total: number }[]>`
    SELECT coalesce(sum(reserved_events), 0)::int AS total
    FROM quota.project_usage_periods
    WHERE project_id = ${projectId}
  `;
  return row?.total ?? 0;
}

async function projectUsageBytes(projectId: string): Promise<number> {
  const [row] = await sql<{ readonly total: number }[]>`
    SELECT coalesce(sum(reserved_bytes), 0)::bigint AS total
    FROM quota.project_usage_periods
    WHERE project_id = ${projectId}
  `;
  return Number(row?.total ?? 0);
}

suite('Gate C2 multi-replica quota enforcement, flood isolation, and rollback matrix', () => {
  beforeAll(async () => {
    await sql`INSERT INTO console_users (id) VALUES (${userId})`;
    nats = await connect({ servers: NATS_URL, name: `spectro-qc2-test-${suffix}` });
    await setQuotaMode('enforce');
  });

  afterAll(async () => {
    await setQuotaMode('off');
    if (nats !== undefined) {
      for (const stream of createdStreams) {
        // oxlint-disable-next-line no-await-in-loop -- delete isolated JetStream streams sequentially.
        await deleteJetStreamStream(nats, stream).catch(() => undefined);
      }
      await nats.drain().catch(() => undefined);
    }
    if (projectIds.length > 0) {
      await sql`DELETE FROM quota.reconciliation_events WHERE cycle_id IN (SELECT cycle_id FROM quota.admission_reservations WHERE project_id IN ${sql(projectIds)})`;
      await sql`DELETE FROM quota.admission_attempts WHERE cycle_id IN (SELECT cycle_id FROM quota.admission_reservations WHERE project_id IN ${sql(projectIds)})`;
      await sql`DELETE FROM quota.event_admission_links WHERE project_id IN ${sql(projectIds)}`;
      await sql`UPDATE quota.admission_submissions SET latest_cycle_id = NULL WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM quota.event_admission_index WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM quota.admission_reservations WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM quota.admission_submissions WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM quota.project_usage_periods WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM quota.project_admission_policies WHERE project_id IN ${sql(projectIds)}`;
      await sql`
        DELETE FROM quota.admission_rate_buckets
        WHERE (scope_type = 'project' AND scope_id IN ${sql(projectIds)})
           OR (
             scope_type = 'key'
             AND scope_id IN (
               SELECT id FROM public.project_write_keys WHERE project_id IN ${sql(projectIds)}
             )
           )
      `;
      await sql`DELETE FROM project_write_keys WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM project_environments WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM projects WHERE id IN ${sql(projectIds)}`;
    }
    if (organizationIds.length > 0) {
      await sql`DELETE FROM organizations WHERE id IN ${sql(organizationIds)}`;
    }
    await sql`DELETE FROM console_users WHERE id = ${userId}`;
    await sql.end();
  });

  it('enforces atomic monthly, per-key burst, and cross-key project burst limits across 3 replicas with exact latest-constraint Retry-After', async () => {
    const stream = await createIsolatedStream('atomic');
    const replicas = await startReplicaCluster(3, stream);
    try {
      // 1. Monthly allowance across 3 replicas: 30 concurrent requests against limit 15.
      const monthlyFixture = await createFixture('monthly_atomic', {
        monthlyEvents: 15,
        monthlyBytes: 262_144_000,
      });
      const monthlyResults = await Promise.all(
        Array.from({ length: 30 }, (_unused, index) => {
          const replica = replicas[index % replicas.length]!;
          const env = makeEnvelope([
            makeCustomEvent(
              nextEventId(),
              monthlyFixture.projectId,
              monthlyFixture.environment,
              `m-${String(index)}`,
            ),
          ]);
          return postEnvelope(replica.baseUrl, monthlyFixture.rawWriteKey, env);
        }),
      );
      const monthlyAccepted = monthlyResults.filter((res) => res.status === 202);
      const monthlyRejected = monthlyResults.filter((res) => res.status === 429);
      expect(monthlyAccepted).toHaveLength(15);
      expect(monthlyRejected).toHaveLength(15);
      expect(await projectUsageEvents(monthlyFixture.projectId)).toBe(15);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(15);

      for (const rejected of monthlyRejected) {
        expect(rejected.exposeHeaders?.toLowerCase()).toContain('retry-after');
        const retryAfter = Number(rejected.retryAfter);
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
        expect(retryAfter).toBeLessThanOrEqual(32 * 24 * 3600);
        expect(rejected.body).toEqual({
          error: {
            code: 'rate_limited',
            message: 'The project admission limit has been reached.',
            scope: 'project',
            window: 'monthly',
            resource: 'events',
          },
        });
      }

      // 2. Per-key burst vs project burst across 2 keys and 3 replicas.
      const burstStream = await createIsolatedStream('burst');
      const burstReplicas = await startReplicaCluster(3, burstStream);
      try {
        const burstFixture = await createFixture('burst_atomic', {
          monthlyEvents: 100_000,
          keyEventCapacity: 100,
          keyEventRefill: 1,
          projectEventCapacity: 120,
          projectEventRefill: 1,
          keyByteCapacity: 1_048_576,
          keyByteRefill: 100_000,
          projectByteCapacity: 4_194_304,
          projectByteRefill: 100_000,
        });
        const secondKey = await addWriteKey(burstFixture, 'burst_k2');

        // Send 2 envelopes of 60 events each concurrently on key1 across replicas -> only 1 succeeds (key capacity 100).
        const keyBurstResults = await Promise.all(
          [0, 1].map((idx) => {
            const events = Array.from({ length: 60 }, (_u, itemIdx) =>
              makeCustomEvent(
                nextEventId(),
                burstFixture.projectId,
                burstFixture.environment,
                `kb-${String(idx)}-${String(itemIdx)}`,
              ),
            );
            return postEnvelope(
              burstReplicas[idx % burstReplicas.length]!.baseUrl,
              burstFixture.rawWriteKey,
              makeEnvelope(events),
            );
          }),
        );
        expect(keyBurstResults.filter((r) => r.status === 202)).toHaveLength(1);
        const keyLimited = keyBurstResults.find((r) => r.status === 429)!;
        expect(keyLimited.body).toMatchObject({
          error: { code: 'rate_limited', scope: 'key', window: 'burst', resource: 'events' },
        });
        // Wait for 20 events at 1 event/sec => Retry-After >= 20.
        expect(Number(keyLimited.retryAfter)).toBeGreaterThanOrEqual(19);
        expect(await projectUsageEvents(burstFixture.projectId)).toBe(60);
        expect((await readJetStreamStreamSummary(nats, burstStream.streamName)).messages).toBe(1);

        // Sending 70 events on key2 fits key2 (capacity 100) but exceeds project remaining (60).
        const projectLimited = await postEnvelope(
          burstReplicas[2]!.baseUrl,
          secondKey.rawWriteKey,
          makeEnvelope(
            Array.from({ length: 70 }, (_u, itemIdx) =>
              makeCustomEvent(
                nextEventId(),
                burstFixture.projectId,
                burstFixture.environment,
                `pb-${String(itemIdx)}`,
              ),
            ),
          ),
        );
        expect(projectLimited.status).toBe(429);
        expect(projectLimited.body).toMatchObject({
          error: { code: 'rate_limited', scope: 'project', window: 'burst', resource: 'events' },
        });
        expect(Number(projectLimited.retryAfter)).toBeGreaterThanOrEqual(9);
        expect(await projectUsageEvents(burstFixture.projectId)).toBe(60);
        expect((await readJetStreamStreamSummary(nats, burstStream.streamName)).messages).toBe(1);

        // 3. Byte burst limit and latest-constraint dominance (bytes burst -> monthly reset).
        const byteFixture = await createFixture('byte_dominance', {
          monthlyEvents: 100,
          monthlyBytes: 262_144_000,
          keyEventCapacity: 100,
          keyEventRefill: 100,
          projectEventCapacity: 500,
          projectEventRefill: 500,
          keyByteCapacity: 1_048_576,
          keyByteRefill: 2_048,
          projectByteCapacity: 4_194_304,
          projectByteRefill: 1_048_576,
        });
        await sql`
          INSERT INTO quota.admission_rate_buckets (scope_type, scope_id, resource, tokens, refilled_at)
          VALUES
            ('key', ${byteFixture.writeKeyId}, 'events', 0, clock_timestamp()),
            ('key', ${byteFixture.writeKeyId}, 'bytes', 0, clock_timestamp())
        `;
        const tenKiBEvent = makeCustomEvent(
          nextEventId(),
          byteFixture.projectId,
          byteFixture.environment,
          'byte-dominance',
        );
        tenKiBEvent.payload.properties = Object.fromEntries(
          Array.from({ length: 10 }, (_item, property) => [
            `p${String(property)}`,
            'x'.repeat(1_024),
          ]),
        );
        const byteLimited = await postEnvelope(
          burstReplicas[0]!.baseUrl,
          byteFixture.rawWriteKey,
          makeEnvelope([tenKiBEvent]),
        );
        expect(byteLimited.status).toBe(429);
        expect(byteLimited.body).toMatchObject({
          error: { code: 'rate_limited', scope: 'key', window: 'burst', resource: 'bytes' },
        });
        expect(Number(byteLimited.retryAfter)).toBeGreaterThanOrEqual(4);
        expect(await projectUsageEvents(byteFixture.projectId)).toBe(0);
        expect((await readJetStreamStreamSummary(nats, burstStream.streamName)).messages).toBe(1);

        // Exhausting monthly allowance makes monthly reset dominate the shorter burst wait.
        await sql`
          UPDATE quota.project_admission_policies
          SET monthly_events = 0, revision = revision + 1, updated_at = clock_timestamp()
          WHERE project_id = ${byteFixture.projectId}
        `;
        const monthlyDominates = await postEnvelope(
          burstReplicas[1]!.baseUrl,
          byteFixture.rawWriteKey,
          makeEnvelope([tenKiBEvent]),
        );
        expect(monthlyDominates.status).toBe(429);
        expect(monthlyDominates.body).toMatchObject({
          error: { code: 'rate_limited', scope: 'project', window: 'monthly', resource: 'events' },
        });
        expect(Number(monthlyDominates.retryAfter)).toBeGreaterThan(Number(byteLimited.retryAfter));
        expect(await projectUsageEvents(byteFixture.projectId)).toBe(0);
        expect((await readJetStreamStreamSummary(nats, burstStream.streamName)).messages).toBe(1);
      } finally {
        await Promise.all(burstReplicas.map((r) => r.close()));
      }
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('accepts maximum legal 100-item / 1 MiB envelope immediately from full buckets and after finite Retry-After refill from empty buckets', async () => {
    const stream = await createIsolatedStream('max_envelope');
    const replicas = await startReplicaCluster(2, stream);
    try {
      const fixture = await createFixture('max_env', {
        keyEventCapacity: 100,
        keyEventRefill: 100,
        projectEventCapacity: 500,
        projectEventRefill: 500,
        keyByteCapacity: 1_048_576,
        keyByteRefill: 1_048_576,
        projectByteCapacity: 4_194_304,
        projectByteRefill: 4_194_304,
      });

      const firstMax = makeMaximumEnvelope(fixture.projectId, fixture.environment, 'max-1');
      const firstRes = await postEnvelope(replicas[0]!.baseUrl, fixture.rawWriteKey, firstMax);
      expect(firstRes.status).toBe(202);
      expect(firstRes.body).toEqual({ accepted: 100 });
      expect(await projectUsageEvents(fixture.projectId)).toBe(100);
      expect(await projectUsageBytes(fixture.projectId)).toBe(MAX_ENVELOPE_BYTES);

      // Immediately sending a second 1 MiB envelope hits emptied key buckets -> finite Retry-After (1s).
      const secondMax = makeMaximumEnvelope(fixture.projectId, fixture.environment, 'max-2');
      const limitedRes = await postEnvelope(replicas[1]!.baseUrl, fixture.rawWriteKey, secondMax);
      expect(limitedRes.status).toBe(429);
      const retryAfter = Number(limitedRes.retryAfter);
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBe(1);
      expect(limitedRes.body).toMatchObject({
        error: { code: 'rate_limited', scope: 'key', window: 'burst' },
      });
      expect(await projectUsageEvents(fixture.projectId)).toBe(100);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(1);

      // Waiting slightly past Retry-After allows the exact same 100-item / 1 MiB envelope to succeed.
      await sleep(retryAfter * 1_000 + 150);
      const retriedRes = await postEnvelope(replicas[1]!.baseUrl, fixture.rawWriteKey, secondMax);
      expect(retriedRes.status).toBe(202);
      expect(retriedRes.body).toEqual({ accepted: 100 });
      expect(await projectUsageEvents(fixture.projectId)).toBe(200);
      expect(await projectUsageBytes(fixture.projectId)).toBe(MAX_ENVELOPE_BYTES * 2);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(2);

      // Candidate A (100/20s events, 1 MiB/256 KiB/s bytes): accepts immediately from full buckets
      // and reports finite Retry-After: 5 (events dominates bytes' 4s) from empty buckets.
      const candidateA = await createFixture('max_env_candidate_a', {
        keyEventCapacity: 100,
        keyEventRefill: 20,
        projectEventCapacity: 500,
        projectEventRefill: 100,
        keyByteCapacity: 1_048_576,
        keyByteRefill: 262_144,
        projectByteCapacity: 4_194_304,
        projectByteRefill: 1_048_576,
      });
      const candidateAMax1 = makeMaximumEnvelope(
        candidateA.projectId,
        candidateA.environment,
        'cand-a-1',
      );
      const candidateARes1 = await postEnvelope(
        replicas[0]!.baseUrl,
        candidateA.rawWriteKey,
        candidateAMax1,
      );
      expect(candidateARes1.status).toBe(202);
      expect(candidateARes1.body).toEqual({ accepted: 100 });
      const candidateAMax2 = makeMaximumEnvelope(
        candidateA.projectId,
        candidateA.environment,
        'cand-a-2',
      );
      const candidateALimited = await postEnvelope(
        replicas[1]!.baseUrl,
        candidateA.rawWriteKey,
        candidateAMax2,
      );
      expect(candidateALimited.status).toBe(429);
      expect(Number(candidateALimited.retryAfter)).toBe(5);
      expect(candidateALimited.body).toMatchObject({
        error: { code: 'rate_limited', scope: 'key', window: 'burst', resource: 'events' },
      });
      expect(await projectUsageEvents(candidateA.projectId)).toBe(100);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(3);
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('isolates healthy tenants during a rejected-request flood and never logs raw keys or rejected payloads', async () => {
    const stream = await createIsolatedStream('flood');
    const replicas = await startReplicaCluster(3, stream);
    try {
      const tenantA = await createFixture('tenant_a', { monthlyEvents: 2 });
      const tenantB = await createFixture('tenant_b', { monthlyEvents: 100 });

      // Exhaust Tenant A.
      for (let i = 0; i < 2; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- consume Tenant A allowance deterministically.
        const res = await postEnvelope(
          replicas[i % replicas.length]!.baseUrl,
          tenantA.rawWriteKey,
          makeEnvelope([
            makeCustomEvent(
              nextEventId(),
              tenantA.projectId,
              tenantA.environment,
              `seed-${String(i)}`,
            ),
          ]),
        );
        expect(res.status).toBe(202);
      }

      const secretCanary = `PRIVATE_PAYLOAD_CANARY_${suffix}`;
      const floodRequests = Array.from({ length: 60 }, (_unused, index) =>
        postEnvelope(
          replicas[index % replicas.length]!.baseUrl,
          tenantA.rawWriteKey,
          makeEnvelope([
            makeCustomEvent(
              nextEventId(),
              tenantA.projectId,
              tenantA.environment,
              `${secretCanary}-${String(index)}`,
            ),
          ]),
        ),
      );
      const healthyRequests = Array.from({ length: 12 }, (_unused, index) =>
        postEnvelope(
          replicas[(index + 1) % replicas.length]!.baseUrl,
          tenantB.rawWriteKey,
          makeEnvelope([
            makeCustomEvent(
              nextEventId(),
              tenantB.projectId,
              tenantB.environment,
              `healthy-${String(index)}`,
            ),
          ]),
        ),
      );

      const [floodResults, healthyResults] = await Promise.all([
        Promise.all(floodRequests),
        Promise.all(healthyRequests),
      ]);

      expect(floodResults.every((res) => res.status === 429)).toBe(true);
      expect(healthyResults.every((res) => res.status === 202)).toBe(true);
      expect(await projectUsageEvents(tenantA.projectId)).toBe(2);
      expect(await projectUsageEvents(tenantB.projectId)).toBe(12);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(14);

      for (const res of floodResults) {
        expect(res.rawBody).not.toContain(tenantA.rawWriteKey);
        expect(res.rawBody).not.toContain(secretCanary);
      }
      for (const replica of replicas) {
        const joinedLogs = replica.logLines.join('');
        expect(joinedLogs).not.toContain(tenantA.rawWriteKey);
        expect(joinedLogs).not.toContain(tenantB.rawWriteKey);
        expect(joinedLogs).not.toContain(secretCanary);
      }
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('preserves all ledgers, usage periods, and uncertain reservations during enforce -> shadow -> off rollback', async () => {
    const stream = await createIsolatedStream('rollback');
    let failPublish = false;
    const realSink = new JetStreamAdmissionSink(nats, Date.now, stream);
    const togglePublisher: FencedAdmissionPublisher = {
      publish: async (envelope, options) => {
        if (failPublish) {
          throw new Error('simulated broker timeout after write');
        }
        return realSink.publish(envelope, options);
      },
    };
    const replicas = await startReplicaCluster(2, {
      ...stream,
      publisherOverride: togglePublisher,
    });
    try {
      const fixture = await createFixture('rollback_proj', {
        mode: 'enforce',
        monthlyEvents: 2,
      });

      // 1. Confirmed reservation (event 1/2).
      const confirmedRes = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'rb-confirmed'),
        ]),
      );
      expect(confirmedRes.status).toBe(202);

      // 2. Uncertain reservation (event 2/2).
      failPublish = true;
      const uncertainRes = await postEnvelope(
        replicas[1]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'rb-uncertain'),
        ]),
      );
      expect(uncertainRes.status).toBe(503);
      expect(uncertainRes.body).toMatchObject({ error: { code: 'admission_unavailable' } });
      failPublish = false;

      // 3. Enforce mode rejects event 3/2.
      const rejectedRes = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'rb-blocked'),
        ]),
      );
      expect(rejectedRes.status).toBe(429);

      // Snapshot ledger counts before rollback.
      const countLedgers = async () => {
        const [resRow] = await sql<
          {
            readonly total: number;
            readonly confirmed: number;
            readonly uncertain: number;
          }[]
        >`
          SELECT
            count(*)::int AS total,
            count(*) FILTER (WHERE state = 'confirmed')::int AS confirmed,
            count(*) FILTER (WHERE state = 'uncertain' AND sticky_uncertainty)::int AS uncertain
          FROM quota.admission_reservations
          WHERE project_id = ${fixture.projectId}
        `;
        const [idxRow] = await sql<{ readonly total: number }[]>`
          SELECT count(*)::int AS total
          FROM quota.event_admission_index
          WHERE project_id = ${fixture.projectId}
        `;
        const [linkRow] = await sql<{ readonly total: number }[]>`
          SELECT count(*)::int AS total
          FROM quota.event_admission_links
          WHERE project_id = ${fixture.projectId}
        `;
        return {
          reservations: resRow?.total ?? 0,
          confirmed: resRow?.confirmed ?? 0,
          uncertain: resRow?.uncertain ?? 0,
          identities: idxRow?.total ?? 0,
          links: linkRow?.total ?? 0,
          usageEvents: await projectUsageEvents(fixture.projectId),
        };
      };
      const beforeRollback = await countLedgers();
      expect(beforeRollback).toEqual({
        reservations: 2,
        confirmed: 1,
        uncertain: 1,
        identities: 2,
        links: 2,
        usageEvents: 2,
      });

      // 4. Rollback enforce -> shadow: admits event, emits bounded would_reject, preserves all prior ledgers.
      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'shadow', revision = revision + 1, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      const shadowPayloadLabel = `rb-shadow-secret-${suffix}`;
      const shadowRes = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(
            nextEventId(),
            fixture.projectId,
            fixture.environment,
            shadowPayloadLabel,
          ),
        ]),
      );
      expect(shadowRes.status).toBe(202);
      expect(replicas[0]!.wouldRejectNotices).toHaveLength(1);
      expect(replicas[0]!.wouldRejectNotices[0]).toMatchObject({
        projectId: fixture.projectId,
        environment: fixture.environment,
        scope: 'project',
        window: 'monthly',
        resource: 'events',
      });
      const shadowLogs = replicas[0]!.logLines.join('');
      expect(shadowLogs).toContain('"code":"would_reject"');
      expect(shadowLogs).not.toContain(fixture.rawWriteKey);
      expect(shadowLogs).not.toContain(shadowPayloadLabel);

      const afterShadow = await countLedgers();
      expect(afterShadow.confirmed).toBe(2);
      expect(afterShadow.uncertain).toBe(1);
      expect(afterShadow.identities).toBe(3);
      expect(afterShadow.links).toBe(3);
      expect(afterShadow.usageEvents).toBe(3);

      // 5. Rollback shadow -> off: admits event without rejecting, preserves all prior ledgers and uncertain holds.
      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'off', revision = revision + 1, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      const offRes = await postEnvelope(
        replicas[1]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'rb-off'),
        ]),
      );
      expect(offRes.status).toBe(202);
      const afterOff = await countLedgers();
      expect(afterOff).toEqual(afterShadow);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(3);
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('fails closed on concurrent write-key revocation race, quota-store outage, and pre/post-ACK crash points', async () => {
    // 1. Deterministic write-key revocation race across HTTP admission.
    const revStream = await createIsolatedStream('revocation');
    const revReplicas = await startReplicaCluster(2, revStream);
    const revFixture = await createFixture('rev_race');
    const lockSql = postgres(POSTGRES_URL, { max: 2 });
    try {
      const [pidRow] = await lockSql<{ readonly pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const blockerPid = pidRow!.pid;

      const blockerDone = lockSql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`spectro-write-key:${revFixture.writeKeyId}`}, 0))`;
        await waitForBlockedWaiter(blockerPid);
        await tx`
          UPDATE public.project_write_keys
          SET revoked_at = clock_timestamp()
          WHERE id = ${revFixture.writeKeyId}
        `;
      });

      const racedRequest = postEnvelope(
        revReplicas[0]!.baseUrl,
        revFixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), revFixture.projectId, revFixture.environment, 'raced'),
        ]),
      );
      const [_, racedRes] = await Promise.all([blockerDone, racedRequest]);
      expect(racedRes.status).toBe(401);
      expect(racedRes.body).toMatchObject({ error: { code: 'unauthorized' } });
      expect(await projectUsageEvents(revFixture.projectId)).toBe(0);
      expect((await readJetStreamStreamSummary(nats, revStream.streamName)).messages).toBe(0);
    } finally {
      await lockSql.end();
      await Promise.all(revReplicas.map((r) => r.close()));
    }

    // 2. Quota-store outage fails closed with 503 quota_unavailable (zero publish, no secret leak).
    const outageStream = await createIsolatedStream('outage');
    const outageReplicas = await startReplicaCluster(1, {
      ...outageStream,
      quotaAdmissionWrapper: () =>
        ({
          reserve: async () => {
            throw new Error('pg-outage-secret-password');
          },
          finishAttempt: async () => {
            throw new Error('pg-outage-secret-password');
          },
        }) as unknown as PostgresQuotaAdmissionRepository,
    });
    try {
      const outageFixture = await createFixture('outage_proj');
      const res = await postEnvelope(
        outageReplicas[0]!.baseUrl,
        outageFixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), outageFixture.projectId, outageFixture.environment, 'out'),
        ]),
      );
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ error: { code: 'quota_unavailable' } });
      expect(res.rawBody).not.toContain('pg-outage-secret-password');
      expect((await readJetStreamStreamSummary(nats, outageStream.streamName)).messages).toBe(0);
    } finally {
      await Promise.all(outageReplicas.map((r) => r.close()));
    }

    // 3. Crash before ACK -> active lease blocks Replica B -> post-expiry takeover confirms once;
    //    post-ACK finishAttempt crash still returns 202 with durable JetStream message.
    const crashStream = await createIsolatedStream('crash');
    const realCrashSink = new JetStreamAdmissionSink(nats, Date.now, crashStream);
    let dropBeforeAck = false;
    let dropAfterAckConfirm = false;
    const crashPublisher: FencedAdmissionPublisher = {
      publish: async (envelope, options) => {
        if (dropBeforeAck) {
          throw new Error('simulated crash before ack');
        }
        return realCrashSink.publish(envelope, options);
      },
    };
    const crashReplicas = await startReplicaCluster(2, {
      ...crashStream,
      publisherOverride: crashPublisher,
      leaseMs: 1_500,
      publishTimeoutMs: 400,
      leaseSafetyMarginMs: 100,
      quotaAdmissionWrapper: (inner) =>
        ({
          reserve: (req: Parameters<PostgresQuotaAdmissionRepository['reserve']>[0]) =>
            inner.reserve(req),
          finishAttempt: async (
            req: Parameters<PostgresQuotaAdmissionRepository['finishAttempt']>[0],
          ) => {
            if (dropAfterAckConfirm && req.outcome === 'ack') {
              throw new Error('simulated crash after ack before confirmation');
            }
            return inner.finishAttempt(req);
          },
        }) as unknown as PostgresQuotaAdmissionRepository,
    });
    try {
      const crashFixture = await createFixture('crash_proj', { monthlyEvents: 10 });
      const uncertainEnvelope = makeEnvelope([
        makeCustomEvent(nextEventId(), crashFixture.projectId, crashFixture.environment, 'crash-1'),
      ]);

      // Crash before ACK leaves reservation uncertain with cleared lease -> immediate retry can take over.
      dropBeforeAck = true;
      const firstCrash = await postEnvelope(
        crashReplicas[0]!.baseUrl,
        crashFixture.rawWriteKey,
        uncertainEnvelope,
      );
      expect(firstCrash.status).toBe(503);
      expect(firstCrash.body).toMatchObject({ error: { code: 'admission_unavailable' } });

      // Simulate an active crashed-owner lease on Replica A so Replica B gets 503 admission_in_progress.
      await sql`
        UPDATE quota.admission_reservations
        SET attempt_token = ${'f'.repeat(32)},
            lease_expires_at = clock_timestamp() + interval '1 second'
        WHERE project_id = ${crashFixture.projectId}
      `;
      const blockedRetry = await postEnvelope(
        crashReplicas[1]!.baseUrl,
        crashFixture.rawWriteKey,
        uncertainEnvelope,
      );
      expect(blockedRetry.status).toBe(503);
      expect(blockedRetry.body).toMatchObject({ error: { code: 'admission_in_progress' } });
      expect(Number(blockedRetry.retryAfter)).toBeGreaterThanOrEqual(1);

      // Once lease expires, Replica B takes over and confirms once without double-charging.
      await sleep(1_150);
      dropBeforeAck = false;
      const takeoverRes = await postEnvelope(
        crashReplicas[1]!.baseUrl,
        crashFixture.rawWriteKey,
        uncertainEnvelope,
      );
      expect(takeoverRes.status).toBe(202);
      expect(await projectUsageEvents(crashFixture.projectId)).toBe(1);
      expect((await readJetStreamStreamSummary(nats, crashStream.streamName)).messages).toBe(1);

      // Post-ACK accounting failure still returns 202 and preserves conservative state for reconciliation.
      dropAfterAckConfirm = true;
      const postAckEnvelope = makeEnvelope([
        makeCustomEvent(nextEventId(), crashFixture.projectId, crashFixture.environment, 'crash-2'),
      ]);
      const postAckRes = await postEnvelope(
        crashReplicas[0]!.baseUrl,
        crashFixture.rawWriteKey,
        postAckEnvelope,
      );
      expect(postAckRes.status).toBe(202);
      expect(await projectUsageEvents(crashFixture.projectId)).toBe(2);
      expect((await readJetStreamStreamSummary(nats, crashStream.streamName)).messages).toBe(2);

      const [postAckRow] = await sql<{ readonly state: string }[]>`
        SELECT state
        FROM quota.admission_reservations
        WHERE project_id = ${crashFixture.projectId}
        ORDER BY cycle_id DESC
        LIMIT 1
      `;
      expect(postAckRow?.state).toBe('publishing');
    } finally {
      await Promise.all(crashReplicas.map((r) => r.close()));
    }
  });
});
