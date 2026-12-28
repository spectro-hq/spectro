import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createClient } from '@clickhouse/client';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FencedQuotaAdmissionCoordinator,
  PostgresIngestWriteKeyAuthorizer,
  PostgresQuotaAdmissionRepository,
  createIngestApp,
  verifyQuotaReserverPrivileges,
  type QuotaWouldRejectNotice,
} from '@spectro/ingest';
import {
  AwsManagedQuotaCustody,
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  LocalTestQuotaCustody,
  MAX_JETSTREAM_MESSAGE_BYTES,
  canonicalEnvelopeByteLength,
  deleteJetStreamStream,
  encodeQuotaPolicyProtectionPayload,
  ensureJetStreamPipeline,
  knownAnswerInputForVersion,
  prepareKmsMacMessage,
  readJetStreamStreamSummary,
  upgradeJetStreamMaxMsgSize,
  type FencedAdmissionPublisher,
  type QuotaCustodyPort,
} from '@spectro/pipeline';
import {
  ClickHouseProcessedEventWriter,
  EventProcessor,
  PostgresEventAdmissionRepository,
  ProcessorWorker,
  verifyEventAdmissionProcessorPrivileges,
} from '@spectro/processor';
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
const clickhouse = createClient({
  url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
  password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
  database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
});
const clickhouseWriter = new ClickHouseProcessedEventWriter(clickhouse);

const sql = postgres(POSTGRES_URL, { max: 12 });
const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
const userId = `usr_qc2_${suffix}`;
const reserverLoginRole = `qc2_res_${suffix}`;
const processorLoginRole = `qc2_proc_${suffix}`;
const ownerMemberLoginRole = `qc2_own_${suffix}`;
const rolePassword = randomBytes(16).toString('hex');

const organizationIds: string[] = [];
const projectIds: string[] = [];
const createdStreams: string[] = [];

const DIGEST_KEY_V1 = Buffer.from('quota-c2-integration-test-key-v1-0123456789');
const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const stagingNatsConfPath = join(repoRoot, 'infra/staging/nats.conf');
const stagingUpgradeWrapperPath = join(
  repoRoot,
  'infra/staging/upgrade-jetstream-max-msg-size.mjs',
);
const pipelineUpgradeCliPath = join(repoRoot, 'packages/pipeline/dist/upgrade-jetstream.js');

function runProcess(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({
        code: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}
const KMS_KEY_ID_V1 = 'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111';
const custody = LocalTestQuotaCustody.create({
  currentVersion: 1,
  keys: new Map([[1, DIGEST_KEY_V1]]),
});

let nats: NatsConnection;
let reserverUrl = '';
let processorUrl = '';
let ownerMemberUrl = '';
let nextEventNumber = 1;

function nextEventId(): string {
  const id = `019e0000-0000-7000-8000-${nextEventNumber.toString(16).padStart(12, '0')}`;
  nextEventNumber += 1;
  return id;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function buildRoleUrl(roleName: string, password: string): string {
  const url = new URL(POSTGRES_URL);
  url.username = roleName;
  url.password = password;
  return url.toString();
}

function computeKmsMac(bytes: Uint8Array): Buffer {
  return createHmac('sha256', DIGEST_KEY_V1).update(prepareKmsMacMessage(bytes)).digest();
}

interface MockManagedState {
  floorRevision: number;
  floorStatus: 'ok' | 'missing' | 'outage';
  kmsDelayMs: number;
  maxKmsInFlight: number;
}

function createMockManagedCustody(
  scope: { readonly projectId: string; readonly environment: string },
  state: MockManagedState,
  options: { readonly maxConcurrentKmsCalls?: number; readonly maxQueuedKmsCalls?: number } = {},
): AwsManagedQuotaCustody {
  let kmsInFlight = 0;
  const katHex = computeKmsMac(knownAnswerInputForVersion(1)).toString('hex');

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const target = headers['x-amz-target'];
    if (target !== undefined) {
      const bodyText =
        init?.body instanceof Uint8Array
          ? Buffer.from(init.body).toString('utf8')
          : String(init?.body ?? '');
      const payload = JSON.parse(bodyText) as Record<string, unknown>;
      kmsInFlight += 1;
      try {
        if (kmsInFlight > state.maxKmsInFlight) {
          return new Response(JSON.stringify({ __type: 'ThrottlingException' }), {
            status: 429,
          });
        }
        if (state.kmsDelayMs > 0) {
          await sleep(state.kmsDelayMs);
        }
        const message = Buffer.from(String(payload.Message ?? ''), 'base64');
        const expected = createHmac('sha256', DIGEST_KEY_V1).update(message).digest();
        if (target === 'TrentService.GenerateMac') {
          return new Response(
            JSON.stringify({
              KeyId: KMS_KEY_ID_V1,
              Mac: expected.toString('base64'),
              MacAlgorithm: 'HMAC_SHA_256',
            }),
            { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
          );
        }
        const provided = Buffer.from(String(payload.Mac ?? ''), 'base64');
        const valid = provided.byteLength === expected.byteLength && provided.equals(expected);
        if (!valid) {
          return new Response(
            JSON.stringify({ __type: 'com.amazonaws.kms#KMSInvalidMacException' }),
            {
              status: 400,
              headers: { 'x-amzn-errortype': 'KMSInvalidMacException' },
            },
          );
        }
        return new Response(
          JSON.stringify({
            KeyId: KMS_KEY_ID_V1,
            MacAlgorithm: 'HMAC_SHA_256',
            MacValid: true,
          }),
          { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
        );
      } finally {
        kmsInFlight -= 1;
      }
    }

    if (url.searchParams.has('object-lock')) {
      return new Response(
        '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>',
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }

    if (state.floorStatus === 'outage') {
      return new Response('service unavailable', { status: 503 });
    }
    if (url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      if (state.floorStatus === 'missing') {
        return new Response(
          '<ListVersionsResult><IsTruncated>false</IsTruncated></ListVersionsResult>',
          { status: 200, headers: { 'content-type': 'application/xml' } },
        );
      }
      return new Response(
        `<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>${prefix}</Key><VersionId>ver_1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }

    const recordPayload = encodeQuotaPolicyProtectionPayload({
      schemaVersion: 1,
      projectId: scope.projectId,
      environment: scope.environment,
      minimumTrustedPolicyRevision: state.floorRevision,
    });
    const record = {
      schemaVersion: 1,
      projectId: scope.projectId,
      environment: scope.environment,
      minimumTrustedPolicyRevision: state.floorRevision,
      digestKeyVersion: 1,
      mac: computeKmsMac(recordPayload).toString('hex'),
    };
    return new Response(JSON.stringify(record), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-amz-version-id': 'ver_1',
        'x-amz-object-lock-mode': 'COMPLIANCE',
        'x-amz-object-lock-retain-until-date': '2030-01-01T00:00:00.000Z',
      },
    });
  };

  return new AwsManagedQuotaCustody({
    region: 'us-east-1',
    credentials: {
      accessKeyId: 'AKIAFAKESC2TEST',
      secretAccessKey: 'FAKE_C2_SECRET_KEY_DO_NOT_LEAK',
    },
    currentVersion: 1,
    keyVersions: [{ version: 1, kmsKeyId: KMS_KEY_ID_V1, knownAnswerMacHex: katHex }],
    s3: { bucket: 'spectro-c2-test-bucket', region: 'us-east-1' },
    timeoutMs: 2_000,
    ...(options.maxConcurrentKmsCalls === undefined
      ? {}
      : { maxConcurrentKmsCalls: options.maxConcurrentKmsCalls }),
    ...(options.maxQueuedKmsCalls === undefined
      ? {}
      : { maxQueuedKmsCalls: options.maxQueuedKmsCalls }),
    fetchImpl,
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
  readonly revision?: number;
  readonly currentDigestVersion?: number;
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
      project_id, revision, mode, monthly_events, monthly_bytes,
      key_event_capacity, key_event_refill,
      project_event_capacity, project_event_refill,
      key_byte_capacity, key_byte_refill,
      project_byte_capacity, project_byte_refill,
      current_digest_version, operator_audit_ref
    ) VALUES (
      ${projectId}, ${policy.revision ?? 1}, ${policy.mode ?? 'enforce'},
      ${policy.monthlyEvents ?? 100_000}, ${policy.monthlyBytes ?? 262_144_000},
      ${policy.keyEventCapacity ?? 100}, ${policy.keyEventRefill ?? 20},
      ${policy.projectEventCapacity ?? 500}, ${policy.projectEventRefill ?? 100},
      ${policy.keyByteCapacity ?? 1_048_576}, ${policy.keyByteRefill ?? 262_144},
      ${policy.projectByteCapacity ?? 4_194_304}, ${policy.projectByteRefill ?? 1_048_576},
      ${policy.currentDigestVersion ?? 1}, 'quota-c2-fixture'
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
  readonly consumerName: string;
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
  return { streamName, subject, consumerName };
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
    readonly custodyOverride?: QuotaCustodyPort;
    readonly policyFloorCacheTtlMs?: number;
    readonly maxConcurrentPerProject?: number;
    readonly maxQueuedPerProject?: number;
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
    // Run every replica's quota admission through the real restricted LOGIN role inheriting spectro_quota_reserver.
    const quotaSql: Sql = postgres(reserverUrl, { max: 8, prepare: false });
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
      custody: options.custodyOverride ?? custody,
      ...(options.policyFloorCacheTtlMs === undefined
        ? {}
        : { policyFloorCacheTtlMs: options.policyFloorCacheTtlMs }),
      ...(options.maxConcurrentPerProject === undefined
        ? {}
        : { maxConcurrentPerProject: options.maxConcurrentPerProject }),
      ...(options.maxQueuedPerProject === undefined
        ? {}
        : { maxQueuedPerProject: options.maxQueuedPerProject }),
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

async function queryClickHouseEvents(
  projectId: string,
): Promise<readonly { readonly event_id: string; readonly admitted_at_ms: string }[]> {
  const result = await clickhouse.query({
    query: `
      SELECT event_id, toString(admitted_at_ms) AS admitted_at_ms
      FROM spectro.events_v1 FINAL
      WHERE project_id = {projectId:String}
      ORDER BY admitted_at_ms, event_id
    `,
    query_params: { projectId },
    format: 'JSONEachRow',
  });
  return result.json();
}

suite('Gate C2 multi-replica quota enforcement, flood isolation, and rollback matrix', () => {
  beforeAll(async () => {
    await sql`INSERT INTO console_users (id) VALUES (${userId})`;
    await sql.unsafe(
      `CREATE ROLE ${reserverLoginRole} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await sql.unsafe(
      `CREATE ROLE ${processorLoginRole} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await sql.unsafe(
      `CREATE ROLE ${ownerMemberLoginRole} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
    );
    await sql.unsafe(
      `GRANT spectro_quota_reserver TO ${reserverLoginRole} WITH INHERIT TRUE, SET FALSE`,
    );
    await sql.unsafe(
      `GRANT spectro_quota_processor TO ${processorLoginRole} WITH INHERIT TRUE, SET FALSE`,
    );
    await sql.unsafe(
      `GRANT spectro_quota_owner TO ${ownerMemberLoginRole} WITH INHERIT FALSE, SET TRUE`,
    );
    reserverUrl = buildRoleUrl(reserverLoginRole, rolePassword);
    processorUrl = buildRoleUrl(processorLoginRole, rolePassword);
    ownerMemberUrl = buildRoleUrl(ownerMemberLoginRole, rolePassword);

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
    for (const role of [reserverLoginRole, processorLoginRole, ownerMemberLoginRole]) {
      // oxlint-disable-next-line no-await-in-loop -- drop disposable test LOGIN roles sequentially.
      await sql.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
    await Promise.all([clickhouse.close(), sql.end()]);
  });

  it('verifies real restricted LOGIN role privileges at startup and rejects superuser, owner member, swapped, and over-privileged roles (P1-4, P2-4)', async () => {
    const badProcRole = `qc2_pbad_${suffix}`;
    const badResRole = `qc2_rbad_${suffix}`;
    const resSql = postgres(reserverUrl, { max: 2 });
    const procSql = postgres(processorUrl, { max: 2 });
    const ownSql = postgres(ownerMemberUrl, { max: 2 });
    let badProcSql: Sql | undefined;
    let badResSql: Sql | undefined;
    try {
      await expect(verifyQuotaReserverPrivileges(resSql)).resolves.toBeUndefined();
      await expect(verifyEventAdmissionProcessorPrivileges(procSql)).resolves.toBeUndefined();

      await expect(verifyQuotaReserverPrivileges(sql)).rejects.toThrow(/must not be a superuser/u);
      await expect(verifyQuotaReserverPrivileges(ownSql)).rejects.toThrow(
        /must not be a superuser or hold spectro_quota_owner/u,
      );
      await expect(verifyQuotaReserverPrivileges(procSql)).rejects.toThrow(
        /missing required EXECUTE privileges/u,
      );

      await expect(verifyEventAdmissionProcessorPrivileges(sql)).rejects.toThrow(
        /must not be a superuser/u,
      );
      await expect(verifyEventAdmissionProcessorPrivileges(ownSql)).rejects.toThrow(
        /must not be a superuser or hold spectro_quota_owner/u,
      );
      await expect(verifyEventAdmissionProcessorPrivileges(resSql)).rejects.toThrow(
        /missing required EXECUTE privileges/u,
      );

      await sql.unsafe(
        `CREATE ROLE ${badProcRole} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      );
      await sql.unsafe(
        `GRANT spectro_quota_processor TO ${badProcRole} WITH INHERIT TRUE, SET FALSE`,
      );
      await sql.unsafe(
        `CREATE ROLE ${badResRole} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      );
      await sql.unsafe(
        `GRANT spectro_quota_reserver TO ${badResRole} WITH INHERIT TRUE, SET FALSE`,
      );

      badProcSql = postgres(buildRoleUrl(badProcRole, rolePassword), { max: 2 });
      badResSql = postgres(buildRoleUrl(badResRole, rolePassword), { max: 2 });
      await expect(verifyEventAdmissionProcessorPrivileges(badProcSql)).resolves.toBeUndefined();
      await expect(verifyQuotaReserverPrivileges(badResSql)).resolves.toBeUndefined();

      const procGrants = [
        'EXECUTE ON FUNCTION quota.admit(text, text, text, text, bigint, jsonb, jsonb, jsonb)',
        'EXECUTE ON FUNCTION quota.finish_attempt(bigint, bigint, text, text, text, bigint, boolean)',
        'EXECUTE ON FUNCTION quota.admit_checked(text, text, text, text, bigint, jsonb, jsonb, jsonb, integer, text, bigint, integer)',
        'EXECUTE ON FUNCTION quota.period_for(timestamptz)',
        'EXECUTE ON FUNCTION quota.refill_bucket(text, text, text, numeric, numeric, timestamptz)',
        'UPDATE ON TABLE quota.project_admission_policies',
      ];
      for (const privilege of procGrants) {
        // oxlint-disable-next-line no-await-in-loop -- grant, verify rejection, and revoke sequentially per privilege.
        await sql.unsafe(`GRANT ${privilege} TO ${badProcRole}`);
        try {
          // oxlint-disable-next-line no-await-in-loop -- assert startup rejects this exact excess grant.
          await expect(verifyEventAdmissionProcessorPrivileges(badProcSql)).rejects.toThrow(
            /forbidden quota function, schema CREATE, or direct table write/u,
          );
        } finally {
          // oxlint-disable-next-line no-await-in-loop -- revoke immediately so next iteration tests one grant in isolation.
          await sql.unsafe(`REVOKE ${privilege} FROM ${badProcRole}`);
        }
      }

      const resGrants = [
        'EXECUTE ON FUNCTION quota.reconcile_ack(bigint, text, text, text, text, bigint)',
        'EXECUTE ON FUNCTION quota.period_for(timestamptz)',
        'EXECUTE ON FUNCTION quota.refill_bucket(text, text, text, numeric, numeric, timestamptz)',
        'UPDATE ON TABLE quota.service_switches',
      ];
      for (const privilege of resGrants) {
        // oxlint-disable-next-line no-await-in-loop -- grant, verify rejection, and revoke sequentially per privilege.
        await sql.unsafe(`GRANT ${privilege} TO ${badResRole}`);
        try {
          // oxlint-disable-next-line no-await-in-loop -- assert startup rejects this exact excess grant.
          await expect(verifyQuotaReserverPrivileges(badResSql)).rejects.toThrow(
            /forbidden quota function, schema CREATE, or direct table write/u,
          );
        } finally {
          // oxlint-disable-next-line no-await-in-loop -- revoke immediately so DROP ROLE succeeds cleanly.
          await sql.unsafe(`REVOKE ${privilege} FROM ${badResRole}`);
        }
      }
    } finally {
      await Promise.all([
        resSql.end(),
        procSql.end(),
        ownSql.end(),
        badProcSql?.end(),
        badResSql?.end(),
      ]);
      await sql.unsafe(`DROP ROLE IF EXISTS ${badProcRole}`).catch(() => undefined);
      await sql.unsafe(`DROP ROLE IF EXISTS ${badResRole}`).catch(() => undefined);
    }
  });

  it('enforces live S3 Object Lock policy floor and current_digest_version matching under default cache settings (P1-1, P2-7)', async () => {
    const stream = await createIsolatedStream('live_floor');
    const fixture = await createFixture('live_floor', { revision: 3, currentDigestVersion: 1 });
    const mockState: MockManagedState = {
      floorRevision: 3,
      floorStatus: 'ok',
      kmsDelayMs: 0,
      maxKmsInFlight: 32,
    };
    const managedCustody = createMockManagedCustody(
      { projectId: fixture.projectId, environment: fixture.environment },
      mockState,
    );
    await managedCustody.verifyStartup();

    const replicas = await startReplicaCluster(1, {
      streamName: stream.streamName,
      subject: stream.subject,
      custodyOverride: managedCustody,
    });
    const procSql = postgres(processorUrl, { max: 4, prepare: false });
    try {
      const eventAdmission = new PostgresEventAdmissionRepository(procSql, managedCustody);
      const source = await JetStreamAdmissionSource.create(nats, stream);
      const worker = new ProcessorWorker(
        source,
        new EventProcessor(clickhouseWriter, Date.now, undefined, undefined, eventAdmission),
        100,
      );

      // 1. Healthy scope (DB rev 3 >= S3 floor 3, current_digest_version 1 === custody 1) succeeds end-to-end.
      const okEvent = makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'ok');
      const okRes = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([okEvent]),
      );
      expect(okRes.status).toBe(202);
      await expect(worker.runOnce(2_000)).resolves.toMatchObject({
        status: 'processed',
        processed: 1,
      });
      expect(await queryClickHouseEvents(fixture.projectId)).toHaveLength(1);

      // 2. Stale DB policy (S3 floor raised to 5 > DB rev 3) fails closed on ingest even if DB policy rolls back to off.
      mockState.floorRevision = 5;
      const staleEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        fixture.environment,
        'stale',
      );
      const staleRes = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([staleEvent]),
      );
      expect(staleRes.status).toBe(503);
      expect(staleRes.body).toMatchObject({ error: { code: 'quota_unavailable' } });
      await expect(eventAdmission.resolveAndVerify([okEvent])).rejects.toMatchObject({
        code: 'stale_policy_floor',
      });

      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'off', updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      const staleOffRes = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([staleEvent]),
      );
      expect(staleOffRes.status).toBe(503);
      await expect(eventAdmission.verifyPolicyFloor([okEvent])).rejects.toMatchObject({
        code: 'stale_policy_floor',
      });

      // 3. Missing S3 floor record and transient S3 outage both fail closed.
      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'enforce', revision = 5, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      mockState.floorStatus = 'missing';
      expect(
        (await postEnvelope(replicas[0]!.baseUrl, fixture.rawWriteKey, makeEnvelope([staleEvent])))
          .status,
      ).toBe(503);
      await expect(eventAdmission.resolveAndVerify([okEvent])).rejects.toMatchObject({
        code: 'policy_floor_unavailable',
      });

      mockState.floorStatus = 'outage';
      expect(
        (await postEnvelope(replicas[0]!.baseUrl, fixture.rawWriteKey, makeEnvelope([staleEvent])))
          .status,
      ).toBe(503);
      await expect(eventAdmission.resolveAndVerify([okEvent])).rejects.toMatchObject({
        code: 'policy_floor_unavailable',
      });

      // 4. current_digest_version mismatch fails closed on ingest without publishing.
      mockState.floorStatus = 'ok';
      await sql`
        UPDATE quota.project_admission_policies
        SET current_digest_version = 2, revision = 6, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      const mismatchRes = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([staleEvent]),
      );
      expect(mismatchRes.status).toBe(503);
      expect(mismatchRes.body).toMatchObject({ error: { code: 'quota_unavailable' } });
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(0);
    } finally {
      await procSql.end();
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('rejects concurrent policy-mutation and rollback TOCTOU races atomically via quota.admit_checked (P1-3)', async () => {
    const stream = await createIsolatedStream('toctou');
    const fixture = await createFixture('toctou_proj', { revision: 3, currentDigestVersion: 1 });
    const mockState: MockManagedState = {
      floorRevision: 3,
      floorStatus: 'ok',
      kmsDelayMs: 0,
      maxKmsInFlight: 16,
    };
    const managedCustody = createMockManagedCustody(
      { projectId: fixture.projectId, environment: fixture.environment },
      mockState,
    );
    await managedCustody.verifyStartup();

    let beforeReserveChecked: (() => Promise<void>) | undefined;
    const replicas = await startReplicaCluster(1, {
      streamName: stream.streamName,
      subject: stream.subject,
      custodyOverride: managedCustody,
      quotaAdmissionWrapper: (inner) =>
        ({
          getPolicyMetadata: (projectId: string) => inner.getPolicyMetadata(projectId),
          reserve: (req: Parameters<PostgresQuotaAdmissionRepository['reserve']>[0]) =>
            inner.reserve(req),
          reserveChecked: async (
            req: Parameters<PostgresQuotaAdmissionRepository['reserveChecked']>[0],
          ) => {
            if (beforeReserveChecked !== undefined) {
              const hook = beforeReserveChecked;
              beforeReserveChecked = undefined;
              await hook();
            }
            return inner.reserveChecked(req);
          },
          finishAttempt: (req: Parameters<PostgresQuotaAdmissionRepository['finishAttempt']>[0]) =>
            inner.finishAttempt(req),
        }) as unknown as PostgresQuotaAdmissionRepository,
    });
    try {
      // 1. Revision rollback between get_policy_metadata and admit_checked.
      beforeReserveChecked = async () => {
        await sql`
          UPDATE quota.project_admission_policies
          SET revision = 2, updated_at = clock_timestamp()
          WHERE project_id = ${fixture.projectId}
        `;
      };
      const r1 = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'toctou-rev'),
        ]),
      );
      expect(r1.status).toBe(503);
      expect(r1.body).toMatchObject({ error: { code: 'quota_unavailable' } });

      // 2. enforce -> off mode flip between metadata check and reservation.
      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'enforce', revision = 4, current_digest_version = 1, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      mockState.floorRevision = 4;
      beforeReserveChecked = async () => {
        await sql`
          UPDATE quota.project_admission_policies
          SET mode = 'off', revision = 5, updated_at = clock_timestamp()
          WHERE project_id = ${fixture.projectId}
        `;
      };
      const r2 = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'toctou-off'),
        ]),
      );
      expect(r2.status).toBe(503);

      // 3. current_digest_version drift with same revision.
      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'enforce', revision = 5, current_digest_version = 1, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      mockState.floorRevision = 5;
      beforeReserveChecked = async () => {
        await sql`
          UPDATE quota.project_admission_policies
          SET current_digest_version = 2, updated_at = clock_timestamp()
          WHERE project_id = ${fixture.projectId}
        `;
      };
      const r3 = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'toctou-ver'),
        ]),
      );
      expect(r3.status).toBe(503);

      // 4. off -> enforce flip between metadata check and checked off verification.
      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'off', revision = 6, current_digest_version = 1, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      mockState.floorRevision = 6;
      beforeReserveChecked = async () => {
        await sql`
          UPDATE quota.project_admission_policies
          SET mode = 'enforce', revision = 7, updated_at = clock_timestamp()
          WHERE project_id = ${fixture.projectId}
        `;
      };
      const r4 = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'toctou-on'),
        ]),
      );
      expect(r4.status).toBe(503);

      expect(await projectUsageEvents(fixture.projectId)).toBe(0);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(0);

      // 5. Unmutated enforce request succeeds cleanly through admit_checked.
      mockState.floorRevision = 7;
      const ok = await postEnvelope(
        replicas[0]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(nextEventId(), fixture.projectId, fixture.environment, 'toctou-ok'),
        ]),
      );
      expect(ok.status).toBe(202);
      expect(await projectUsageEvents(fixture.projectId)).toBe(1);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(1);
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('enforces atomic monthly, per-key burst, cross-key project burst, byte burst, and latest-constraint Retry-After across 3 replicas', async () => {
    const stream = await createIsolatedStream('atomic');
    const replicas = await startReplicaCluster(3, stream);
    try {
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
      expect(monthlyResults.filter((res) => res.status === 202)).toHaveLength(15);
      const monthlyRejected = monthlyResults.filter((res) => res.status === 429);
      expect(monthlyRejected).toHaveLength(15);
      expect(await projectUsageEvents(monthlyFixture.projectId)).toBe(15);
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(15);

      for (const rejected of monthlyRejected) {
        expect(rejected.exposeHeaders?.toLowerCase()).toContain('retry-after');
        const retryAfter = Number(rejected.retryAfter);
        expect(Number.isInteger(retryAfter)).toBe(true);
        expect(retryAfter).toBeGreaterThanOrEqual(1);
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
        expect(Number(keyLimited.retryAfter)).toBeGreaterThanOrEqual(19);
        expect(await projectUsageEvents(burstFixture.projectId)).toBe(60);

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
      } finally {
        await Promise.all(burstReplicas.map((r) => r.close()));
      }
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('upgrades an existing 1 MiB JetStream stream idempotently, accepts 100-item / 1 MiB envelopes, and rejects 1 MiB + 1 byte with 413 (P1-3)', async () => {
    const id = `UPG_${suffix}`.toUpperCase();
    const streamName = `QC2_${id}`;
    const subject = `spectro.qc2.upg.${suffix}`;
    const consumerName = `qc2_consumer_upg_${suffix}`;
    const createReply = await nats.request(
      `$JS.API.STREAM.CREATE.${streamName}`,
      new TextEncoder().encode(
        JSON.stringify({
          name: streamName,
          subjects: [subject],
          retention: 'workqueue',
          storage: 'file',
          discard: 'new',
          max_bytes: 25 * 1024 * 1024,
          max_msg_size: MAX_ENVELOPE_BYTES,
        }),
      ),
    );
    const createBody = JSON.parse(new TextDecoder().decode(createReply.data)) as {
      error?: unknown;
    };
    expect(createBody.error).toBeUndefined();
    createdStreams.push(streamName);

    const legacyFixture = await createFixture('legacy_upgrade');
    const preUpgradeSink = new JetStreamAdmissionSink(nats, Date.now, { streamName, subject });
    const preEvent = makeCustomEvent(
      nextEventId(),
      legacyFixture.projectId,
      legacyFixture.environment,
      'pre-upgrade',
    );
    await preUpgradeSink.publish(makeEnvelope([preEvent]));

    await expect(
      ensureJetStreamPipeline(nats, { streamName, subject, consumerName }),
    ).rejects.toThrow(/upgrade-jetstream-max-msg-size\.mjs/u);

    // Execute the real staging CLI wrapper end-to-end (proves module resolution works).
    const cliFirst = await runProcess(process.execPath, [stagingUpgradeWrapperPath], {
      ...process.env,
      SPECTRO_NATS_URL: NATS_URL,
      SPECTRO_JETSTREAM_STREAM: streamName,
    });
    expect(cliFirst.code).toBe(0);
    expect(JSON.parse(cliFirst.stdout.trim())).toEqual({
      streamName,
      previousMaxMsgSize: MAX_ENVELOPE_BYTES,
      currentMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES,
      upgraded: true,
    });

    const cliSecond = await runProcess(process.execPath, [pipelineUpgradeCliPath], {
      ...process.env,
      SPECTRO_NATS_URL: NATS_URL,
      SPECTRO_JETSTREAM_STREAM: streamName,
    });
    expect(cliSecond.code).toBe(0);
    expect(JSON.parse(cliSecond.stdout.trim())).toEqual({
      streamName,
      previousMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES,
      currentMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES,
      upgraded: false,
    });
    await ensureJetStreamPipeline(nats, { streamName, subject, consumerName });
    expect((await readJetStreamStreamSummary(nats, streamName)).messages).toBe(1);

    // Verify staging nats.conf least-privilege jetstream_admin upgrades SPECTRO_ADMITTED while ingest cannot.
    const stagingNatsName = `spectro-qc2-staging-nats-${suffix}`;
    const ingestPw = `pw_${randomBytes(16).toString('hex')}`;
    const procPw = `pw_${randomBytes(16).toString('hex')}`;
    const adminPw = `pw_${randomBytes(16).toString('hex')}`;
    const started = await runProcess('docker', [
      'run',
      '-d',
      '--name',
      stagingNatsName,
      '-p',
      '127.0.0.1:0:4222',
      '-e',
      `NATS_INGEST_PASSWORD=${ingestPw}`,
      '-e',
      `NATS_PROCESSOR_PASSWORD=${procPw}`,
      '-e',
      `NATS_ADMIN_PASSWORD=${adminPw}`,
      '-v',
      `${stagingNatsConfPath}:/etc/nats/staging.conf:ro`,
      'nats:2.14.6-alpine',
      '--config',
      '/etc/nats/staging.conf',
    ]);
    expect(started.code).toBe(0);
    let stagingIngestConn: NatsConnection | undefined;
    try {
      let portRes = await runProcess('docker', ['port', stagingNatsName, '4222/tcp']);
      const portDeadline = Date.now() + 5_000;
      while (portRes.code !== 0 && Date.now() < portDeadline) {
        // oxlint-disable-next-line no-await-in-loop -- poll container port readiness sequentially.
        await sleep(100);
        // oxlint-disable-next-line no-await-in-loop -- poll container port readiness sequentially.
        portRes = await runProcess('docker', ['port', stagingNatsName, '4222/tcp']);
      }
      if (portRes.code !== 0) {
        const inspectRes = await runProcess('docker', [
          'inspect',
          '--format',
          '{{.State.Status}} exit={{.State.ExitCode}} err={{.State.Error}}',
          stagingNatsName,
        ]);
        const logsRes = await runProcess('docker', ['logs', stagingNatsName]);
        throw new Error(
          `docker port failed (code=${String(portRes.code)}): ${portRes.stderr.trim()} | state=${inspectRes.stdout.trim()} | logs=${logsRes.stdout.trim()} ${logsRes.stderr.trim()}`,
        );
      }
      const mappedPort = Number(/:(\d+)\s*$/mu.exec(portRes.stdout.trim())?.[1]);
      expect(Number.isInteger(mappedPort) && mappedPort > 0).toBe(true);
      const stagingNatsUrl = `nats://127.0.0.1:${String(mappedPort)}`;

      const deadline = Date.now() + 15_000;
      for (;;) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- poll disposable NATS readiness sequentially.
          stagingIngestConn = await connect({
            servers: stagingNatsUrl,
            user: 'ingest',
            pass: ingestPw,
            reconnect: false,
            timeout: 1_000,
          });
          break;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          // oxlint-disable-next-line no-await-in-loop -- brief backoff between readiness checks.
          await sleep(150);
        }
      }

      const stagingCreateReply = await stagingIngestConn.request(
        '$JS.API.STREAM.CREATE.SPECTRO_ADMITTED',
        new TextEncoder().encode(
          JSON.stringify({
            name: 'SPECTRO_ADMITTED',
            subjects: ['spectro.admitted.v1'],
            retention: 'workqueue',
            storage: 'file',
            discard: 'new',
            max_bytes: 10 * 1024 * 1024,
            max_msg_size: MAX_ENVELOPE_BYTES,
          }),
        ),
      );
      expect(
        (JSON.parse(new TextDecoder().decode(stagingCreateReply.data)) as { error?: unknown })
          .error,
      ).toBeUndefined();

      const stagingSink = new JetStreamAdmissionSink(stagingIngestConn);
      await stagingSink.publish(makeEnvelope([preEvent]));

      // Runtime ingest account intentionally lacks STREAM.UPDATE.
      const ingestAttempt = await runProcess(process.execPath, [stagingUpgradeWrapperPath], {
        ...process.env,
        SPECTRO_NATS_URL: stagingNatsUrl,
        SPECTRO_NATS_USER: 'ingest',
        SPECTRO_NATS_PASSWORD: ingestPw,
        SPECTRO_JETSTREAM_STREAM: 'SPECTRO_ADMITTED',
      });
      expect(ingestAttempt.code).toBe(1);
      expect(ingestAttempt.stderr).not.toContain(ingestPw);

      // Least-privilege jetstream_admin account upgrades cleanly and preserves queued messages.
      const adminUpgrade = await runProcess(process.execPath, [stagingUpgradeWrapperPath], {
        ...process.env,
        SPECTRO_NATS_URL: stagingNatsUrl,
        SPECTRO_NATS_USER: 'jetstream_admin',
        SPECTRO_NATS_PASSWORD: adminPw,
        SPECTRO_JETSTREAM_STREAM: 'SPECTRO_ADMITTED',
      });
      expect(adminUpgrade.code).toBe(0);
      expect(JSON.parse(adminUpgrade.stdout.trim())).toEqual({
        streamName: 'SPECTRO_ADMITTED',
        previousMaxMsgSize: MAX_ENVELOPE_BYTES,
        currentMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES,
        upgraded: true,
      });

      const adminRerun = await runProcess(process.execPath, [pipelineUpgradeCliPath], {
        ...process.env,
        SPECTRO_NATS_URL: stagingNatsUrl,
        SPECTRO_NATS_USER: 'jetstream_admin',
        SPECTRO_NATS_PASSWORD: adminPw,
        SPECTRO_JETSTREAM_STREAM: 'SPECTRO_ADMITTED',
      });
      expect(adminRerun.code).toBe(0);
      expect(JSON.parse(adminRerun.stdout.trim())).toMatchObject({ upgraded: false });
      expect(
        (await readJetStreamStreamSummary(stagingIngestConn, 'SPECTRO_ADMITTED')).messages,
      ).toBe(1);
      await ensureJetStreamPipeline(stagingIngestConn);
      await expect(
        upgradeJetStreamMaxMsgSize(stagingIngestConn, {
          minMaxMsgSize: MAX_JETSTREAM_MESSAGE_BYTES + 1,
        }),
      ).rejects.toThrow(Error);
    } finally {
      await stagingIngestConn?.close().catch(() => undefined);
      await runProcess('docker', ['rm', '-f', stagingNatsName]);
    }

    const replicas = await startReplicaCluster(2, { streamName, subject });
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

      // Oversized 1 MiB + 1 byte HTTP body is still rejected with 413.
      const tooLarge = await fetch(`${replicas[0]!.baseUrl}/v1/envelope`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-spectro-key': fixture.rawWriteKey,
        },
        body: ' '.repeat(MAX_ENVELOPE_BYTES + 1),
      });
      expect(tooLarge.status).toBe(413);

      const secondMax = makeMaximumEnvelope(fixture.projectId, fixture.environment, 'max-2');
      const limitedRes = await postEnvelope(replicas[1]!.baseUrl, fixture.rawWriteKey, secondMax);
      expect(limitedRes.status).toBe(429);
      const retryAfter = Number(limitedRes.retryAfter);
      expect(retryAfter).toBe(1);
      await sleep(retryAfter * 1_000 + 150);
      const retriedRes = await postEnvelope(replicas[1]!.baseUrl, fixture.rawWriteKey, secondMax);
      expect(retriedRes.status).toBe(202);
      expect((await readJetStreamStreamSummary(nats, streamName)).messages).toBe(3);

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
      const cand1 = await postEnvelope(
        replicas[0]!.baseUrl,
        candidateA.rawWriteKey,
        makeMaximumEnvelope(candidateA.projectId, candidateA.environment, 'cand-a-1'),
      );
      expect(cand1.status).toBe(202);
      const candLimited = await postEnvelope(
        replicas[1]!.baseUrl,
        candidateA.rawWriteKey,
        makeMaximumEnvelope(candidateA.projectId, candidateA.environment, 'cand-a-2'),
      );
      expect(candLimited.status).toBe(429);
      expect(Number(candLimited.retryAfter)).toBe(5);
      expect(candLimited.body).toMatchObject({
        error: { code: 'rate_limited', scope: 'key', window: 'burst', resource: 'events' },
      });
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('isolates healthy tenants during rejected-request and slow/faulty managed KMS floods (P2-9)', async () => {
    const stream = await createIsolatedStream('flood');
    const replicas = await startReplicaCluster(3, stream);
    try {
      const tenantA = await createFixture('tenant_a', { monthlyEvents: 2 });
      const tenantB = await createFixture('tenant_b', { monthlyEvents: 100 });

      for (let i = 0; i < 2; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- exhaust Tenant A deterministically.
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
      const [floodResults, healthyResults] = await Promise.all([
        Promise.all(
          Array.from({ length: 60 }, (_unused, index) =>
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
          ),
        ),
        Promise.all(
          Array.from({ length: 12 }, (_unused, index) =>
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
          ),
        ),
      ]);
      expect(floodResults.every((res) => res.status === 429)).toBe(true);
      expect(healthyResults.every((res) => res.status === 202)).toBe(true);
      for (const replica of replicas) {
        const joinedLogs = replica.logLines.join('');
        expect(joinedLogs).not.toContain(tenantA.rawWriteKey);
        expect(joinedLogs).not.toContain(tenantB.rawWriteKey);
        expect(joinedLogs).not.toContain(secretCanary);
      }
    } finally {
      await Promise.all(replicas.map((r) => r.close()));
    }

    // Managed KMS latency/concurrency flood isolation with per-project admission gating.
    const kmsStream = await createIsolatedStream('kms_flood');
    const floodTenant = await createFixture('kms_flood_a', { monthlyEvents: 100 });
    const quietTenant = await createFixture('kms_flood_b', { monthlyEvents: 100 });
    const sharedState: MockManagedState = {
      floorRevision: 1,
      floorStatus: 'ok',
      kmsDelayMs: 15,
      maxKmsInFlight: 8,
    };
    const kmsCustody = createMockManagedCustody(
      { projectId: quietTenant.projectId, environment: quietTenant.environment },
      sharedState,
      { maxConcurrentKmsCalls: 6, maxQueuedKmsCalls: 32 },
    );
    await kmsCustody.verifyStartup();
    const multiScopeManagedCustody: QuotaCustodyPort = {
      target: kmsCustody.target,
      digestKeys: kmsCustody.digestKeys,
      policyProtection: {
        target: kmsCustody.target,
        readMinimumTrustedPolicyRevision: async () => 1,
        readCheckpointDigest: async () => undefined,
      },
    };
    const kmsReplicas = await startReplicaCluster(2, {
      streamName: kmsStream.streamName,
      subject: kmsStream.subject,
      custodyOverride: multiScopeManagedCustody,
      maxConcurrentPerProject: 2,
      maxQueuedPerProject: 4,
    });
    try {
      const [aResults, bResults] = await Promise.all([
        Promise.all(
          Array.from({ length: 40 }, (_u, idx) =>
            postEnvelope(
              kmsReplicas[idx % kmsReplicas.length]!.baseUrl,
              floodTenant.rawWriteKey,
              makeEnvelope([
                makeCustomEvent(
                  nextEventId(),
                  floodTenant.projectId,
                  floodTenant.environment,
                  `ka-${String(idx)}`,
                ),
              ]),
            ),
          ),
        ),
        Promise.all(
          Array.from({ length: 10 }, (_u, idx) =>
            postEnvelope(
              kmsReplicas[idx % kmsReplicas.length]!.baseUrl,
              quietTenant.rawWriteKey,
              makeEnvelope([
                makeCustomEvent(
                  nextEventId(),
                  quietTenant.projectId,
                  quietTenant.environment,
                  `kb-${String(idx)}`,
                ),
              ]),
            ),
          ),
        ),
      ]);
      expect(aResults.some((r) => r.status === 503)).toBe(true);
      expect(bResults.every((r) => r.status === 202)).toBe(true);
    } finally {
      await Promise.all(kmsReplicas.map((r) => r.close()));
    }
  });

  it('preserves ledgers and processes both fenced and off-mode messages through EventProcessor during enforce -> shadow -> off rollback (P1-2)', async () => {
    const stream = await createIsolatedStream('rollback');
    let failPublish = false;
    const realSink = new JetStreamAdmissionSink(nats, Date.now, stream);
    const togglePublisher: FencedAdmissionPublisher = {
      publish: async (envelope, options) => {
        if (failPublish) throw new Error('simulated broker timeout after write');
        return realSink.publish(envelope, options);
      },
    };
    const replicas = await startReplicaCluster(2, {
      ...stream,
      publisherOverride: togglePublisher,
    });
    const procSql = postgres(processorUrl, { max: 4, prepare: false });
    try {
      const fixture = await createFixture('rollback_proj', { mode: 'enforce', monthlyEvents: 2 });

      const confirmedEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        fixture.environment,
        'rb-confirmed',
      );
      expect(
        (
          await postEnvelope(
            replicas[0]!.baseUrl,
            fixture.rawWriteKey,
            makeEnvelope([confirmedEvent]),
          )
        ).status,
      ).toBe(202);

      failPublish = true;
      const uncertainEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        fixture.environment,
        'rb-uncertain',
      );
      const uncertainRes = await postEnvelope(
        replicas[1]!.baseUrl,
        fixture.rawWriteKey,
        makeEnvelope([uncertainEvent]),
      );
      expect(uncertainRes.status).toBe(503);
      failPublish = false;

      const blockedEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        fixture.environment,
        'rb-blocked',
      );
      expect(
        (
          await postEnvelope(
            replicas[0]!.baseUrl,
            fixture.rawWriteKey,
            makeEnvelope([blockedEvent]),
          )
        ).status,
      ).toBe(429);

      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'shadow', revision = revision + 1, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      const shadowEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        fixture.environment,
        `rb-shadow-secret-${suffix}`,
      );
      expect(
        (await postEnvelope(replicas[0]!.baseUrl, fixture.rawWriteKey, makeEnvelope([shadowEvent])))
          .status,
      ).toBe(202);
      expect(replicas[0]!.wouldRejectNotices).toHaveLength(1);
      expect(replicas[0]!.logLines.join('')).toContain('"code":"would_reject"');

      await sql`
        UPDATE quota.project_admission_policies
        SET mode = 'off', revision = revision + 1, updated_at = clock_timestamp()
        WHERE project_id = ${fixture.projectId}
      `;
      const offEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        fixture.environment,
        'rb-off',
      );
      expect(
        (await postEnvelope(replicas[1]!.baseUrl, fixture.rawWriteKey, makeEnvelope([offEvent])))
          .status,
      ).toBe(202);

      // Consume all 3 JetStream messages (enforce, shadow, off) through real EventProcessor + restricted processor role.
      const source = await JetStreamAdmissionSource.create(nats, stream);
      const processor = new EventProcessor(
        clickhouseWriter,
        Date.now,
        undefined,
        undefined,
        new PostgresEventAdmissionRepository(procSql, custody),
      );
      const worker = new ProcessorWorker(source, processor, 100);
      for (let i = 0; i < 3; i += 1) {
        // oxlint-disable-next-line no-await-in-loop -- consume work-queue deliveries sequentially.
        await expect(worker.runOnce(2_000)).resolves.toMatchObject({
          status: 'processed',
          processed: 1,
        });
      }
      expect((await readJetStreamStreamSummary(nats, stream.streamName)).messages).toBe(0);
      const chRows = await queryClickHouseEvents(fixture.projectId);
      // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
      const actualIds = chRows.map((row) => row.event_id).sort();
      // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
      const expectedIds = [confirmedEvent.id, shadowEvent.id, offEvent.id].sort();
      expect(actualIds).toEqual(expectedIds);

      // A fenced message missing its event_admission_index row MUST still fail closed.
      const orphanEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        fixture.environment,
        'rb-orphan-fenced',
      );
      await realSink.publish(makeEnvelope([orphanEvent]), {
        msgId: 'd'.repeat(64),
        submissionId: 'd'.repeat(64),
        admittedAt: Date.now(),
      });
      await expect(worker.runOnce(2_000)).rejects.toMatchObject({ code: 'missing_record' });
      expect(await queryClickHouseEvents(fixture.projectId)).toHaveLength(3);

      const [resCounts] = await sql<
        {
          readonly confirmed: number;
          readonly uncertain: number;
        }[]
      >`
        SELECT
          count(*) FILTER (WHERE state = 'confirmed')::int AS confirmed,
          count(*) FILTER (WHERE state = 'uncertain' AND sticky_uncertainty)::int AS uncertain
        FROM quota.admission_reservations
        WHERE project_id = ${fixture.projectId}
      `;
      expect(resCounts).toEqual({ confirmed: 2, uncertain: 1 });
      expect(await projectUsageEvents(fixture.projectId)).toBe(3);
    } finally {
      await procSql.end();
      await Promise.all(replicas.map((r) => r.close()));
    }
  });

  it('fails closed on concurrent write-key revocation race, quota-store outage, and pre/post-ACK crash points', async () => {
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
      expect(await projectUsageEvents(revFixture.projectId)).toBe(0);
      expect((await readJetStreamStreamSummary(nats, revStream.streamName)).messages).toBe(0);
    } finally {
      await lockSql.end();
      await Promise.all(revReplicas.map((r) => r.close()));
    }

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

    const crashStream = await createIsolatedStream('crash');
    const realCrashSink = new JetStreamAdmissionSink(nats, Date.now, crashStream);
    let dropBeforeAck = false;
    let dropAfterAckConfirm = false;
    const crashPublisher: FencedAdmissionPublisher = {
      publish: async (envelope, options) => {
        if (dropBeforeAck) throw new Error('simulated crash before ack');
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

      dropBeforeAck = true;
      expect(
        (await postEnvelope(crashReplicas[0]!.baseUrl, crashFixture.rawWriteKey, uncertainEnvelope))
          .status,
      ).toBe(503);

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

      await sleep(1_150);
      dropBeforeAck = false;
      expect(
        (await postEnvelope(crashReplicas[1]!.baseUrl, crashFixture.rawWriteKey, uncertainEnvelope))
          .status,
      ).toBe(202);
      expect(await projectUsageEvents(crashFixture.projectId)).toBe(1);
      expect((await readJetStreamStreamSummary(nats, crashStream.streamName)).messages).toBe(1);

      dropAfterAckConfirm = true;
      const postAckRes = await postEnvelope(
        crashReplicas[0]!.baseUrl,
        crashFixture.rawWriteKey,
        makeEnvelope([
          makeCustomEvent(
            nextEventId(),
            crashFixture.projectId,
            crashFixture.environment,
            'crash-2',
          ),
        ]),
      );
      expect(postAckRes.status).toBe(202);
      expect(await projectUsageEvents(crashFixture.projectId)).toBe(2);
      expect((await readJetStreamStreamSummary(nats, crashStream.streamName)).messages).toBe(2);
    } finally {
      await Promise.all(crashReplicas.map((r) => r.close()));
    }
  });
});
