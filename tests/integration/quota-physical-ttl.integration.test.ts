import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@clickhouse/client';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import {
  PostgresAlertingStore,
  PostgresIssueLifecycleStore,
  PostgresRetentionPolicyRepository,
} from '@spectro/api';
import { LocalArtifactBlobStore } from '@spectro/artifacts';
import { PostgresQuotaAdmissionRepository } from '@spectro/ingest';
import {
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  LocalTestQuotaCustody,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  RETENTION_POLICY_CUSTODY_SCOPE,
  buildClickHouseModifyTtlSql,
  buildClickHouseRemoveTtlSql,
  buildRetentionCheckpointManifest,
  createManagedQuotaCustody,
  createQuotaSubmissionIdentity,
  deleteJetStreamStream,
  encodeQuotaPolicyProtectionPayload,
  ensureJetStreamPipeline,
  isLogicallyExpired,
  knownAnswerInputForVersion,
  prepareKmsMacMessage,
  readJetStreamStreamSummary,
  validateRetentionCheckpointManifest,
} from '@spectro/pipeline';
import {
  AlertDeliveryWorker,
  EventProcessor,
  PostgresEventAdmissionRepository,
  PostgresIssueOccurrenceObserver,
  PostgresProcessorRetentionPolicyRepository,
  PostgresSymbolicationStore,
  ProcessorWorker,
  SymbolicationService,
  createErrorFingerprint,
  toClickHouseEventRow,
  type ClickHouseEventRow,
  type ClickHouseInsertClient,
  type ProcessedEvent,
  type ProcessedEventWriter,
} from '@spectro/processor';
import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  type Envelope,
  type SpectroEvent,
} from '@spectro/protocol';
import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const enabled = process.env.SPECTRO_INTEGRATION === '1';
const suite = enabled ? describe : describe.skip;

const POSTGRES_URL =
  process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro';
const NATS_URL = process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222';
const CLICKHOUSE_URL = process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123';
const CLICKHOUSE_USER = process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro';
const CLICKHOUSE_PASSWORD = process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local';
const CLICKHOUSE_DATABASE = process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro';

const sql = postgres(POSTGRES_URL, { max: 12 });
const clickhouse = createClient({
  url: CLICKHOUSE_URL,
  username: CLICKHOUSE_USER,
  password: CLICKHOUSE_PASSWORD,
  database: CLICKHOUSE_DATABASE,
});
const secretBox = new NotificationSecretBox('d'.repeat(64));

const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
const userId = `usr_qpr8_${suffix}`;
const orgId = `org_qpr8_${suffix}`;
const projectId = `prj_qpr8_${suffix}`;
const writeKeyId = `key_qpr8_${suffix}`;
const rawWriteKey = `spk_qpr8_${suffix.padEnd(36, 'x').slice(0, 36)}`;
const environment = 'production';
const readerRole = `qpr8_rdr_${suffix}`;
const processorRole = `qpr8_prc_${suffix}`;
const reserverRole = `qpr8_res_${suffix}`;
const rolePassword = randomBytes(16).toString('hex');

const TTL_TABLE = `spectro.events_v1_pr8_ttl_${suffix}`;
const RESTORE_TABLE = `spectro.events_v1_pr8_restore_${suffix}`;

const DIGEST_KEY_V1 = Buffer.from('quota-pr8-integration-test-key-v1-0123456789');
const custody = LocalTestQuotaCustody.create({
  currentVersion: 1,
  keys: new Map([[1, DIGEST_KEY_V1]]),
});

const INTERVAL_MS = 30 * 24 * 60 * 60 * 1_000;
const CUTOVER_MS = 1_790_000_000_000;
const CREATED_STREAMS: string[] = [];

let nats: NatsConnection;
let readerSql: Sql;
let processorSql: Sql;
let reserverSql: Sql;
let blobDir = '';
let nextEventSeq = 1;

function nextEventId(): string {
  const id = `019e0000-0000-7000-8000-${nextEventSeq.toString(16).padStart(12, '0')}`;
  nextEventSeq += 1;
  return id;
}

function buildRoleUrl(username: string): string {
  const url = new URL(POSTGRES_URL);
  url.username = username;
  url.password = rolePassword;
  return url.toString();
}

function baseContext(
  overrides: {
    readonly sessionId?: string;
    readonly release?: string;
    readonly pagePath?: string;
  } = {},
) {
  return {
    sdk: { name: '@spectro/integration-test', version: '0.1.0' },
    project: { id: projectId },
    environment,
    ...(overrides.sessionId === undefined ? {} : { session: { id: overrides.sessionId } }),
    ...(overrides.release === undefined ? {} : { release: { version: overrides.release } }),
    ...(overrides.pagePath === undefined
      ? {}
      : {
          page: {
            id: `pg_${suffix}`,
            url: `https://app.example.test${overrides.pagePath}`,
            path: overrides.pagePath,
          },
        }),
  };
}

function makeErrorEvent(input: {
  readonly id?: string;
  readonly timestamp: number;
  readonly message: string;
  readonly release?: string;
}): SpectroEvent<'error'> {
  return {
    id: input.id ?? nextEventId(),
    type: 'error',
    name: 'runtime_error',
    version: EVENT_VERSION,
    timestamp: input.timestamp,
    context: baseContext(input.release === undefined ? {} : { release: input.release }),
    payload: {
      mechanism: 'runtime',
      name: 'TypeError',
      message: input.message,
      handled: false,
      stack: [
        {
          filename: 'https://app.example.test/assets/app.js',
          function: 'run',
          line: 10,
          column: 2,
          inApp: true,
        },
      ],
    },
  };
}

function makeCustomEvent(input: {
  readonly id?: string;
  readonly timestamp: number;
  readonly label: string;
}): SpectroEvent<'custom'> {
  return {
    id: input.id ?? nextEventId(),
    type: 'custom',
    name: 'quota_pr8_event',
    version: EVENT_VERSION,
    timestamp: input.timestamp,
    context: baseContext(),
    payload: { properties: { label: input.label } },
  };
}

function makeProcessed(
  event: SpectroEvent,
  admittedAt: number,
  processedAt: number,
): ProcessedEvent {
  return {
    event,
    processing: {
      version: 2,
      envelopeSentAt: event.timestamp,
      admittedAt,
      processedAt,
      ...(event.type === 'error'
        ? {
            errorFingerprint: createErrorFingerprint(event.payload),
            fingerprintVersion: 1 as const,
            symbolication: { status: 'missing_artifact' as const },
          }
        : {}),
    },
  };
}

function makeEnvelope(events: readonly SpectroEvent[], sentAt: number): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt,
    items: events.map((payload) => ({ type: 'event' as const, payload })),
  };
}

const MOCK_KMS_KEY_ID =
  'arn:aws:kms:us-east-1:111122223333:key/11111111-1111-1111-1111-111111111111';
const MOCK_KMS_SECRET = Buffer.from('qpr8-int-mock-kms-key-v1-0123456789abcdef');
const MOCK_KAT_HEX = createHmac('sha256', MOCK_KMS_SECRET)
  .update(prepareKmsMacMessage(knownAnswerInputForVersion(1)))
  .digest('hex');

function createMockCustodyFetch(floorProvider: () => number | 'outage') {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const headers = new Headers(init?.headers);
    const kmsTarget = headers.get('x-amz-target');
    const bodyText =
      init?.body instanceof Uint8Array
        ? Buffer.from(init.body).toString('utf8')
        : typeof init?.body === 'string'
          ? init.body
          : '';

    if (kmsTarget !== null) {
      const payload = JSON.parse(bodyText) as { Message?: string; Mac?: string; KeyId?: string };
      const message = Buffer.from(payload.Message ?? '', 'base64');
      const expected = createHmac('sha256', MOCK_KMS_SECRET).update(message).digest();
      if (kmsTarget === 'TrentService.GenerateMac') {
        return new Response(
          JSON.stringify({
            KeyId: payload.KeyId,
            Mac: expected.toString('base64'),
            MacAlgorithm: 'HMAC_SHA_256',
          }),
          { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
        );
      }
      const provided = Buffer.from(payload.Mac ?? '', 'base64');
      if (provided.byteLength !== expected.byteLength || !provided.equals(expected)) {
        return new Response(JSON.stringify({ __type: 'KMSInvalidMacException' }), {
          status: 400,
          headers: { 'x-amzn-errortype': 'KMSInvalidMacException' },
        });
      }
      return new Response(
        JSON.stringify({ KeyId: payload.KeyId, MacAlgorithm: 'HMAC_SHA_256', MacValid: true }),
        { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
      );
    }

    const floor = floorProvider();
    if (floor === 'outage') {
      return new Response('s3 unavailable', { status: 503 });
    }
    if (url.searchParams.has('object-lock')) {
      return new Response(
        '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>',
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }
    if (url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      return new Response(
        `<ListVersionsResult><IsTruncated>false</IsTruncated><Version><Key>${prefix}</Key><VersionId>ver_1</VersionId><IsLatest>true</IsLatest></Version></ListVersionsResult>`,
        { status: 200, headers: { 'content-type': 'application/xml' } },
      );
    }
    const payload = encodeQuotaPolicyProtectionPayload({
      schemaVersion: 1,
      projectId: RETENTION_POLICY_CUSTODY_SCOPE.projectId,
      environment: RETENTION_POLICY_CUSTODY_SCOPE.environment,
      minimumTrustedPolicyRevision: floor,
    });
    const mac = createHmac('sha256', MOCK_KMS_SECRET)
      .update(prepareKmsMacMessage(payload))
      .digest('hex');
    return new Response(
      JSON.stringify({
        schemaVersion: 1,
        projectId: RETENTION_POLICY_CUSTODY_SCOPE.projectId,
        environment: RETENTION_POLICY_CUSTODY_SCOPE.environment,
        minimumTrustedPolicyRevision: floor,
        digestKeyVersion: 1,
        mac,
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-amz-version-id': 'ver_1',
          'x-amz-object-lock-mode': 'COMPLIANCE',
          'x-amz-object-lock-retain-until-date': '2028-01-01T00:00:00.000Z',
        },
      },
    );
  };
}

/** Lightweight writer targeting a disposable table instead of spectro.events_v1. */
class DisposableTableWriter implements ProcessedEventWriter {
  readonly #client: ClickHouseInsertClient;
  readonly #table: string;

  constructor(client: ClickHouseInsertClient, table: string) {
    this.#client = client;
    this.#table = table;
  }

  async append(events: readonly ProcessedEvent[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    await this.#client.insert({
      table: this.#table,
      values: events.map(toClickHouseEventRow),
      format: 'JSONEachRow',
      clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
    });
  }
}

async function createDisposableTable(table: string): Promise<void> {
  await clickhouse.command({
    query: `
      CREATE TABLE ${table}
      (
          event_id UUID,
          event_version UInt16,
          event_type LowCardinality(String),
          event_name LowCardinality(String),
          timestamp_ms UInt64,
          event_time DateTime64(3, 'UTC') MATERIALIZED fromUnixTimestamp64Milli(timestamp_ms),
          envelope_sent_at_ms UInt64,
          admitted_at_ms UInt64 DEFAULT 0,
          processed_at_ms UInt64,
          processed_at DateTime64(3, 'UTC') MATERIALIZED fromUnixTimestamp64Milli(processed_at_ms),
          processing_version UInt16,
          project_id String,
          environment LowCardinality(String),
          sdk_name LowCardinality(String),
          sdk_version String,
          session_id String,
          user_id String,
          anonymous_id String,
          page_id String,
          page_url String,
          page_path String,
          release_version String,
          trace_id String,
          tags Map(String, String),
          error_fingerprint String,
          fingerprint_version UInt16 DEFAULT 1,
          symbolication_status LowCardinality(String) DEFAULT '',
          selected_artifact_id String DEFAULT '',
          symbolicated_frames_json String DEFAULT '' CODEC(ZSTD(3)),
          context_json String CODEC(ZSTD(3)),
          payload_json String CODEC(ZSTD(3)),
          browser_name LowCardinality(String) MATERIALIZED JSONExtractString(context_json, 'browser', 'name'),
          os_name LowCardinality(String) MATERIALIZED JSONExtractString(context_json, 'os', 'name'),
          device_type LowCardinality(String) MATERIALIZED JSONExtractString(context_json, 'device', 'type')
      )
      ENGINE = ReplacingMergeTree(processed_at_ms)
      PARTITION BY toYYYYMM(event_time)
      ORDER BY
      (
          project_id,
          environment,
          toDate(event_time),
          event_type,
          event_name,
          event_id
      )
    `,
  });
}

function makeSeededRow(input: {
  readonly eventId: string;
  readonly timestampMs: number;
  readonly admittedAtMs: number;
  readonly label?: string;
}): ClickHouseEventRow {
  return {
    event_id: input.eventId,
    event_version: EVENT_VERSION,
    event_type: 'custom',
    event_name: 'quota_pr8_event',
    timestamp_ms: String(input.timestampMs),
    envelope_sent_at_ms: String(input.timestampMs),
    admitted_at_ms: String(input.admittedAtMs),
    processed_at_ms: String(input.timestampMs + 1),
    processing_version: 2,
    project_id: projectId,
    environment,
    sdk_name: '@spectro/integration-test',
    sdk_version: '0.1.0',
    session_id: '',
    user_id: '',
    anonymous_id: '',
    page_id: '',
    page_url: '',
    page_path: '',
    release_version: '',
    trace_id: '',
    tags: {},
    error_fingerprint: '',
    fingerprint_version: 1,
    symbolication_status: '',
    selected_artifact_id: '',
    symbolicated_frames_json: '',
    context_json: '{}',
    payload_json: JSON.stringify({ properties: { label: input.label ?? 'seeded' } }),
  };
}

async function insertRows(table: string, rows: readonly ClickHouseEventRow[]): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  await clickhouse.insert({
    table,
    values: [...rows],
    format: 'JSONEachRow',
    clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 },
  });
}

async function rawCountByEventIds(table: string, eventIds: readonly string[]): Promise<number> {
  if (eventIds.length === 0) return 0;
  const res = await clickhouse.query({
    query: `SELECT count() AS count FROM ${table} FINAL WHERE event_id IN ({eventIds:Array(UUID)})`,
    query_params: { eventIds: [...eventIds] },
    format: 'JSONEachRow',
  });
  const rows = (await res.json()) as { count: string }[];
  return Number(rows[0]?.count ?? 0);
}

async function storedAdmittedAtMs(table: string, eventId: string): Promise<string | undefined> {
  const res = await clickhouse.query({
    query: `SELECT toString(admitted_at_ms) AS admitted_at_ms FROM ${table} FINAL WHERE event_id = {eventId:UUID}`,
    query_params: { eventId },
    format: 'JSONEachRow',
  });
  const rows = (await res.json()) as { admitted_at_ms: string }[];
  return rows[0]?.admitted_at_ms;
}

async function logicallyVisibleCount(
  table: string,
  input: { readonly trustedNowMs: number; readonly intervalMs: number; readonly cutoverMs: number },
): Promise<number> {
  const res = await clickhouse.query({
    query: `SELECT count() AS count FROM ${table} FINAL WHERE ${CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE}`,
    query_params: {
      retentionTrustedNowMs: String(input.trustedNowMs),
      retentionIntervalMs: String(input.intervalMs),
      retentionLegacyCutoverMs: String(input.cutoverMs),
    },
    format: 'JSONEachRow',
  });
  const rows = (await res.json()) as { count: string }[];
  return Number(rows[0]?.count ?? 0);
}

function splitTableRef(table: string): { readonly database: string; readonly table: string } {
  const [database, tableName] = table.split('.');
  if (database === undefined || tableName === undefined) {
    throw new Error(`Invalid ClickHouse table reference: ${table}`);
  }
  return { database, table: tableName };
}

async function ttlClausePresent(table: string): Promise<boolean> {
  const ref = splitTableRef(table);
  const res = await clickhouse.query({
    query: `
      SELECT create_table_query FROM system.tables
      WHERE database = {database:String} AND name = {tableName:String}
    `,
    query_params: { database: ref.database, tableName: ref.table },
    format: 'JSONEachRow',
  });
  const rows = (await res.json()) as { create_table_query: string }[];
  return /\bTTL\b/u.test(rows[0]?.create_table_query ?? '');
}

async function applyModifyTtl(
  table: string,
  policy: { readonly retentionIntervalMs: number; readonly legacyCutoverMs: number },
): Promise<void> {
  const ref = splitTableRef(table);
  await clickhouse.command({
    query: buildClickHouseModifyTtlSql({ database: ref.database, table: ref.table, policy }),
  });
}

async function applyRemoveTtl(table: string): Promise<void> {
  const ref = splitTableRef(table);
  await clickhouse.command({
    query: buildClickHouseRemoveTtlSql({ database: ref.database, table: ref.table }),
  });
}

async function forceMergeForTtlTest(table: string): Promise<void> {
  await clickhouse.command({ query: `OPTIMIZE TABLE ${table} FINAL` });
}

async function readDbNowMs(): Promise<number> {
  const [row] = await sql<{ readonly now_ms: string }[]>`
    SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms
  `;
  return Number(row?.now_ms);
}

async function setRetentionState(input: {
  readonly switchMode: 'off' | 'logical' | 'physical';
  readonly stateMode: 'off' | 'logical' | 'physical';
  readonly policyRevision: number;
  readonly intervalMs: number | null;
  readonly cutoverMs: number | null;
  readonly recoveryFloorMs: number;
  readonly coverageVerified?: boolean;
}): Promise<void> {
  const coverageVerified = input.coverageVerified ?? input.stateMode !== 'off';
  await sql.begin(async (tx) => {
    await tx`
      UPDATE quota.service_switches
      SET retention_mode = ${input.switchMode}, updated_at = now()
      WHERE singleton
    `;
    await tx`
      UPDATE quota.retention_state
      SET policy_revision = ${input.policyRevision},
          mode = ${input.stateMode},
          retention_interval_ms = ${input.intervalMs},
          legacy_cutover_ms = ${input.cutoverMs},
          recovery_floor_ms = ${input.recoveryFloorMs},
          coverage_verified = ${coverageVerified},
          updated_at = now()
      WHERE singleton
    `;
  });
}

async function resetRetentionDefaults(): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`UPDATE quota.service_switches SET retention_mode = 'off', updated_at = now() WHERE singleton`;
    await tx`DELETE FROM quota.retention_state`;
    await tx`INSERT INTO quota.retention_state (singleton) VALUES (true)`;
  });
}

async function reserveAndConfirm(input: {
  readonly envelope: Envelope;
  readonly streamName: string;
  readonly sequence: number;
}): Promise<string> {
  const identity = await createQuotaSubmissionIdentity(custody, {
    projectId,
    environment,
    envelope: input.envelope,
  });
  const reserverRepo = new PostgresQuotaAdmissionRepository(reserverSql);
  const reserved = await reserverRepo.reserve({
    writeKeyId,
    projectId,
    environment,
    submissionId: identity.submissionId,
    canonicalBytes: identity.canonicalBytes,
    eventIds: identity.eventIds,
    batchDigests: identity.batchDigests,
    eventDigests: identity.eventDigests,
    leaseMs: 60_000,
  });
  if (reserved.status !== 'reserved') {
    throw new Error(`Expected reserved, got ${reserved.status}`);
  }
  await reserverRepo.finishAttempt({
    cycleId: reserved.cycleId,
    fence: reserved.fence,
    attemptToken: reserved.attemptToken,
    outcome: 'ack',
    brokerAck: { stream: input.streamName, sequence: input.sequence, duplicate: false },
  });
  return identity.submissionId;
}

async function backdateAdmission(eventId: string, firstAdmissionMs: number): Promise<void> {
  await sql`
    UPDATE quota.event_admission_index
    SET first_admission_ms = ${firstAdmissionMs}
    WHERE project_id = ${projectId} AND environment = ${environment} AND event_id = ${eventId}
  `;
}

async function buildProcessorFor(
  table: string,
  dbNowMs: number,
  retentionRepo: PostgresProcessorRetentionPolicyRepository,
): Promise<EventProcessor> {
  const eventAdmission = new PostgresEventAdmissionRepository(processorSql, custody);
  const symbolication = new SymbolicationService({
    store: new PostgresSymbolicationStore(sql),
    blobStore: new LocalArtifactBlobStore({ rootDir: blobDir }),
  });
  const observer = new PostgresIssueOccurrenceObserver(sql, 300_000);
  return new EventProcessor(
    new DisposableTableWriter(clickhouse, table),
    () => dbNowMs,
    symbolication,
    observer,
    eventAdmission,
    retentionRepo,
  );
}

suite(
  'ADR-067 PR 8 physical TTL, C3 cross-store restore, and erasure guardrails (default-off)',
  () => {
    beforeAll(async () => {
      blobDir = mkdtempSync(join(tmpdir(), 'spectro-qpr8-'));
      nats = await connect({ servers: NATS_URL, name: `qpr8-${suffix}` });

      await resetRetentionDefaults();
      await sql`UPDATE quota.service_switches SET quota_mode = 'enforce' WHERE singleton`;

      for (const [loginRole, capabilityRole] of [
        [readerRole, 'spectro_quota_reader'],
        [processorRole, 'spectro_quota_processor'],
        [reserverRole, 'spectro_quota_reserver'],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- create isolated login roles sequentially.
        await sql.unsafe(
          `CREATE ROLE ${loginRole} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
        );
        // oxlint-disable-next-line no-await-in-loop -- grant capability role sequentially.
        await sql.unsafe(`GRANT ${capabilityRole} TO ${loginRole} WITH INHERIT TRUE, SET FALSE`);
      }
      readerSql = postgres(buildRoleUrl(readerRole), { max: 4 });
      processorSql = postgres(buildRoleUrl(processorRole), { max: 4 });
      reserverSql = postgres(buildRoleUrl(reserverRole), { max: 4 });

      await sql`INSERT INTO console_users (id, email) VALUES (${userId}, ${`qpr8_${suffix}@example.test`})`;
      await sql`INSERT INTO organizations (id, name) VALUES (${orgId}, 'PR8 Org')`;
      await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'owner')`;
      await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${orgId}, 'PR8 Project')`;
      await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${environment})`;
      const verifier = createHash('sha256').update(rawWriteKey, 'utf8').digest();
      await sql`
      INSERT INTO project_write_keys (
        id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
      ) VALUES (
        ${writeKeyId}, ${projectId}, ${environment}, 'PR8 key', ${verifier},
        'qpr8_hnt', ${sql.json([])}, ${userId}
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
        ${projectId}, 'enforce', 100000, 262144000,
        100, 100, 500, 500,
        1048576, 1048576, 4194304, 4194304,
        1, 'quota-pr8-fixture'
      )
    `;

      await createDisposableTable(TTL_TABLE);
      await createDisposableTable(RESTORE_TABLE);
    }, 60_000);

    afterAll(async () => {
      await resetRetentionDefaults();
      await sql`UPDATE quota.service_switches SET quota_mode = 'off' WHERE singleton`;
      for (const stream of CREATED_STREAMS) {
        // oxlint-disable-next-line no-await-in-loop -- clean up disposable streams sequentially.
        await deleteJetStreamStream(nats, stream).catch(() => undefined);
      }
      await nats?.close();
      await Promise.allSettled([
        sql`DELETE FROM alert_deliveries WHERE project_id = ${projectId}`,
        sql`DELETE FROM alert_rule_channels WHERE project_id = ${projectId}`,
        sql`DELETE FROM alert_rules WHERE project_id = ${projectId}`,
        sql`DELETE FROM notification_channels WHERE project_id = ${projectId}`,
        sql`DELETE FROM issue_occurrence_observations WHERE project_id = ${projectId}`,
        sql`DELETE FROM issue_lifecycle_history WHERE project_id = ${projectId}`,
        sql`DELETE FROM issue_lifecycle WHERE project_id = ${projectId}`,
        sql`DELETE FROM error_symbolication_decisions WHERE project_id = ${projectId}`,
      ]);
      await sql`DELETE FROM quota.event_admission_links WHERE project_id = ${projectId}`;
      await sql`DELETE FROM quota.event_admission_index WHERE project_id = ${projectId}`;
      await sql`DELETE FROM quota.admission_attempts WHERE cycle_id IN (SELECT cycle_id FROM quota.admission_reservations WHERE project_id = ${projectId})`;
      await sql`UPDATE quota.admission_submissions SET latest_cycle_id = NULL WHERE project_id = ${projectId}`;
      await sql`DELETE FROM quota.admission_reservations WHERE project_id = ${projectId}`;
      await sql`DELETE FROM quota.admission_submissions WHERE project_id = ${projectId}`;
      await sql`DELETE FROM quota.project_usage_periods WHERE project_id = ${projectId}`;
      await sql`DELETE FROM quota.admission_rate_buckets WHERE scope_id IN ${sql([projectId, writeKeyId])}`;
      await sql`DELETE FROM quota.project_admission_policies WHERE project_id = ${projectId}`;
      await sql`DELETE FROM project_write_keys WHERE project_id = ${projectId}`;
      await sql`DELETE FROM workspace_audit_log WHERE organization_id = ${orgId}`;
      await sql`DELETE FROM project_environments WHERE project_id = ${projectId}`;
      await sql`DELETE FROM projects WHERE id = ${projectId}`;
      await sql`DELETE FROM organization_memberships WHERE organization_id = ${orgId}`;
      await sql`DELETE FROM organizations WHERE id = ${orgId}`;
      await sql`DELETE FROM console_users WHERE id = ${userId}`;

      await clickhouse.command({ query: `DROP TABLE IF EXISTS ${TTL_TABLE} SYNC` });
      await clickhouse.command({ query: `DROP TABLE IF EXISTS ${RESTORE_TABLE} SYNC` });

      await Promise.allSettled([readerSql?.end(), processorSql?.end(), reserverSql?.end()]);
      for (const loginRole of [readerRole, processorRole, reserverRole]) {
        // oxlint-disable-next-line no-await-in-loop -- drop isolated login roles after closing pools.
        await sql.unsafe(`DROP ROLE IF EXISTS ${loginRole}`).catch(() => undefined);
      }
      if (blobDir) rmSync(blobDir, { recursive: true, force: true });
      await Promise.allSettled([clickhouse.close(), sql.end()]);
    }, 60_000);

    it('accepts MODIFY TTL / REMOVE TTL on the disposable table with exact logical-expiry parity', async () => {
      const nowMs = Date.now();
      const expiredPolicy = {
        retentionIntervalMs: INTERVAL_MS,
        legacyCutoverMs: nowMs - INTERVAL_MS - 120_000,
      };
      const expiredAdmitted = nowMs - INTERVAL_MS - 120_000;
      const liveAdmitted = nowMs - 60_000;

      // Client timestamps are deliberately adversarial (old 2020, future 2099)
      // while admitted_at_ms decides retention, proving client time is ignored.
      const expiredPositive = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2026, 1, 15),
        admittedAtMs: expiredAdmitted,
        label: 'expired_positive',
      });
      const expiredAdversarialOld = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2020, 2, 1),
        admittedAtMs: expiredAdmitted,
        label: 'expired_old_client_ts',
      });
      const expiredAdversarialFuture = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2099, 5, 1),
        admittedAtMs: expiredAdmitted,
        label: 'expired_future_client_ts',
      });
      const expiredLegacyZero = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2026, 1, 16),
        admittedAtMs: 0,
        label: 'expired_legacy_zero',
      });
      const livePositive = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2026, 1, 20),
        admittedAtMs: liveAdmitted,
        label: 'live_positive',
      });
      const liveAdversarialFuture = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2099, 5, 2),
        admittedAtMs: liveAdmitted,
        label: 'live_future_client_ts',
      });

      const allRows = [
        expiredPositive,
        expiredAdversarialOld,
        expiredAdversarialFuture,
        expiredLegacyZero,
        livePositive,
        liveAdversarialFuture,
      ];
      await insertRows(TTL_TABLE, allRows);

      // ClickHouse 26.3.33.24 must accept the exact emitted DDL.
      await applyModifyTtl(TTL_TABLE, expiredPolicy);
      expect(await ttlClausePresent(TTL_TABLE)).toBe(true);
      await forceMergeForTtlTest(TTL_TABLE);

      const observedNowMs = Date.now();
      const presence = await Promise.all(
        allRows.map((row) => rawCountByEventIds(TTL_TABLE, [row.event_id])),
      );
      for (const [index, row] of allRows.entries()) {
        const expectedPresent = !isLogicallyExpired(
          Number(row.admitted_at_ms),
          expiredPolicy,
          observedNowMs,
        );
        expect(presence[index]).toBe(expectedPresent ? 1 : 0);
      }
      expect(await rawCountByEventIds(TTL_TABLE, [expiredLegacyZero.event_id])).toBe(0);

      // Round 2: a live legacy-zero policy keeps stored admitted_at_ms = 0.
      const liveCutoverPolicy = {
        retentionIntervalMs: INTERVAL_MS,
        legacyCutoverMs: nowMs - INTERVAL_MS + 120_000,
      };
      const liveLegacyZero = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2026, 1, 17),
        admittedAtMs: 0,
        label: 'live_legacy_zero',
      });
      await insertRows(TTL_TABLE, [liveLegacyZero]);
      await applyModifyTtl(TTL_TABLE, liveCutoverPolicy);
      await forceMergeForTtlTest(TTL_TABLE);
      expect(await rawCountByEventIds(TTL_TABLE, [liveLegacyZero.event_id])).toBe(1);
      expect(await storedAdmittedAtMs(TTL_TABLE, liveLegacyZero.event_id)).toBe('0');

      // REMOVE TTL is accepted and clears the clause.
      await applyRemoveTtl(TTL_TABLE);
      expect(await ttlClausePresent(TTL_TABLE)).toBe(false);
    });

    it('physically deletes expired rows in a mixed toYYYYMM partition while unexpired rows survive', async () => {
      const nowMs = Date.now();
      const policy = {
        retentionIntervalMs: INTERVAL_MS,
        legacyCutoverMs: nowMs - INTERVAL_MS - 120_000,
      };
      const monthTs = Date.UTC(2026, 8, 15); // partition 202609
      const expiredInPartition = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: monthTs,
        admittedAtMs: nowMs - INTERVAL_MS - 120_000,
        label: 'mixed_partition_expired',
      });
      const liveInPartition = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: monthTs + 60_000,
        admittedAtMs: nowMs - 60_000,
        label: 'mixed_partition_live',
      });
      await insertRows(TTL_TABLE, [expiredInPartition, liveInPartition]);

      await applyModifyTtl(TTL_TABLE, policy);
      await forceMergeForTtlTest(TTL_TABLE);

      expect(await rawCountByEventIds(TTL_TABLE, [expiredInPartition.event_id])).toBe(0);
      expect(await rawCountByEventIds(TTL_TABLE, [liveInPartition.event_id])).toBe(1);

      const res = await clickhouse.query({
        query: `SELECT count() AS count FROM ${TTL_TABLE} WHERE toYYYYMM(event_time) = 202609`,
        format: 'JSONEachRow',
      });
      const rows = (await res.json()) as { count: string }[];
      expect(Number(rows[0]?.count ?? 0)).toBe(1);

      const partsRes = await clickhouse.query({
        query: `
        SELECT count() AS parts, sum(bytes_on_disk) AS bytes
        FROM system.parts
        WHERE active AND database = 'spectro' AND table = {tableName:String}
      `,
        query_params: { tableName: TTL_TABLE.split('.')[1] },
        format: 'JSONEachRow',
      });
      const parts = (await partsRes.json()) as { parts: string; bytes: string }[];
      expect(Number(parts[0]?.parts ?? 0)).toBeGreaterThanOrEqual(1);
      expect(Number(parts[0]?.bytes ?? 0)).toBeGreaterThan(0);

      await applyRemoveTtl(TTL_TABLE);
    });

    it('rebatch after physical deletion keeps the expired tombstone and never resurrects the row', async () => {
      const streamName = `SPECTRO_PR8C_${suffix.toUpperCase()}`;
      const subject = `spectro.pr8c.${suffix}`;
      const consumerName = `pr8c-proc-${suffix}`;
      CREATED_STREAMS.push(streamName);
      await ensureJetStreamPipeline(nats, { streamName, subject, consumerName });
      const sink = new JetStreamAdmissionSink(nats, Date.now, { streamName, subject });
      const source = await JetStreamAdmissionSource.create(nats, { streamName, consumerName });

      const dbNowMs = await readDbNowMs();
      const procCutoverMs = dbNowMs - INTERVAL_MS - 60_000;
      const oldAdmissionMs = procCutoverMs + 100;
      const freshAdmissionMs = dbNowMs - 10_000;

      const oldExpiredError = makeErrorEvent({
        timestamp: dbNowMs - 40_000,
        message: `PR8 old expired rebatch ${suffix}`,
        release: '1.0.0-pr8',
      });
      const brandNewError = makeErrorEvent({
        timestamp: dbNowMs - 30_000,
        message: `PR8 brand new sibling ${suffix}`,
        release: '2.0.0-pr8',
      });
      const oldFingerprint = createErrorFingerprint(oldExpiredError.payload);

      // 1. Fenced first admission for the old event only, then backdate it to expired.
      await reserveAndConfirm({
        envelope: makeEnvelope([oldExpiredError], dbNowMs - 50_000),
        streamName,
        sequence: 1,
      });
      await backdateAdmission(oldExpiredError.id, oldAdmissionMs);

      // 2. Original processed row (as it existed before physical deletion).
      const writer = new DisposableTableWriter(clickhouse, TTL_TABLE);
      await writer.append([makeProcessed(oldExpiredError, oldAdmissionMs, dbNowMs - 45_000)]);
      const lifecycle = new PostgresIssueLifecycleStore(sql);
      await lifecycle.set({
        projectId,
        environment,
        fingerprint: oldFingerprint,
        status: 'resolved',
        actorId: userId,
      });

      // 3. Physical deletion removes the row while the index tombstone stays.
      await setRetentionState({
        switchMode: 'physical',
        stateMode: 'physical',
        policyRevision: 2,
        intervalMs: INTERVAL_MS,
        cutoverMs: procCutoverMs,
        recoveryFloorMs: 0,
      });
      await applyModifyTtl(TTL_TABLE, {
        retentionIntervalMs: INTERVAL_MS,
        legacyCutoverMs: procCutoverMs,
      });
      await forceMergeForTtlTest(TTL_TABLE);
      expect(await rawCountByEventIds(TTL_TABLE, [oldExpiredError.id])).toBe(0);
      const [tombstone] = await sql<{ readonly first_admission_ms: string }[]>`
      SELECT first_admission_ms::text AS first_admission_ms
      FROM quota.event_admission_index
      WHERE project_id = ${projectId} AND environment = ${environment} AND event_id = ${oldExpiredError.id}
    `;
      expect(tombstone?.first_admission_ms).toBe(String(oldAdmissionMs));

      // 4. Mixed [oldExpired, brandNew] rebatch through fenced admission.
      const mixedEnvelope = makeEnvelope([oldExpiredError, brandNewError], dbNowMs);
      const mixedSubId = await reserveAndConfirm({
        envelope: mixedEnvelope,
        streamName,
        sequence: 2,
      });
      await backdateAdmission(brandNewError.id, freshAdmissionMs);

      await sink.append(mixedEnvelope, {
        msgId: mixedSubId,
        submissionId: mixedSubId,
        admittedAt: dbNowMs,
      });

      // 5. Real processor writes to the disposable table and skips the expired event.
      const retentionRepo = new PostgresProcessorRetentionPolicyRepository(processorSql);
      const processor = await buildProcessorFor(TTL_TABLE, dbNowMs, retentionRepo);
      const worker = new ProcessorWorker(source, processor, 1_000);
      expect(await worker.runOnce(5_000)).toMatchObject({
        status: 'processed',
        processed: 1,
        expiredSkipped: 1,
      });
      expect((await readJetStreamStreamSummary(nats, streamName)).messages).toBe(0);

      // 6. Zero resurrection: the old row stays physically gone and unobserved.
      expect(await rawCountByEventIds(TTL_TABLE, [oldExpiredError.id])).toBe(0);
      expect(await rawCountByEventIds(TTL_TABLE, [brandNewError.id])).toBe(1);
      expect(await storedAdmittedAtMs(TTL_TABLE, brandNewError.id)).toBe(String(freshAdmissionMs));
      const [oldDecision] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM error_symbolication_decisions WHERE event_id = ${oldExpiredError.id}
    `;
      const [newDecision] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM error_symbolication_decisions WHERE event_id = ${brandNewError.id}
    `;
      expect(oldDecision?.count).toBe(0);
      expect(newDecision?.count).toBe(1);
      const [oldObservation] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM issue_occurrence_observations WHERE event_id = ${oldExpiredError.id}
    `;
      expect(oldObservation?.count).toBe(0);
      const [regressionAlerts] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM alert_deliveries
      WHERE project_id = ${projectId} AND rule_type = 'issue_regression' AND source_event_id = ${oldExpiredError.id}
    `;
      expect(regressionAlerts?.count).toBe(0);
      const lifecycleAfter = await lifecycle.getMany({
        projectId,
        environment,
        fingerprints: [oldFingerprint],
      });
      expect(lifecycleAfter.get(oldFingerprint)?.status).toBe('resolved');

      await setRetentionState({
        switchMode: 'off',
        stateMode: 'off',
        policyRevision: 3,
        intervalMs: null,
        cutoverMs: null,
        recoveryFloorMs: 0,
      });
      await deleteJetStreamStream(nats, streamName).catch(() => undefined);
      await applyRemoveTtl(TTL_TABLE);
    });

    it('preserves ADR-059, ADR-062, and quota ledger rows after physical row deletion', async () => {
      const dbNowMs = await readDbNowMs();
      const liveError = makeErrorEvent({
        timestamp: dbNowMs - 10_000,
        message: `PR8 preserved error ${suffix}`,
      });

      // Full pipeline for a live error: decision + observation + index + usage.
      const streamName = `SPECTRO_PR8D_${suffix.toUpperCase()}`;
      const subject = `spectro.pr8d.${suffix}`;
      const consumerName = `pr8d-proc-${suffix}`;
      CREATED_STREAMS.push(streamName);
      await ensureJetStreamPipeline(nats, { streamName, subject, consumerName });
      const sink = new JetStreamAdmissionSink(nats, Date.now, { streamName, subject });
      const source = await JetStreamAdmissionSource.create(nats, { streamName, consumerName });

      await setRetentionState({
        switchMode: 'logical',
        stateMode: 'logical',
        policyRevision: 4,
        intervalMs: INTERVAL_MS,
        cutoverMs: dbNowMs - INTERVAL_MS - 60_000,
        recoveryFloorMs: 0,
      });
      const envelope = makeEnvelope([liveError], dbNowMs);
      const submissionId = await reserveAndConfirm({ envelope, streamName, sequence: 1 });
      await sink.append(envelope, {
        msgId: submissionId,
        submissionId,
        admittedAt: dbNowMs,
      });
      const retentionRepo = new PostgresProcessorRetentionPolicyRepository(processorSql);
      const processor = await buildProcessorFor(TTL_TABLE, dbNowMs, retentionRepo);
      expect(await new ProcessorWorker(source, processor, 1_000).runOnce(5_000)).toMatchObject({
        status: 'processed',
        processed: 1,
      });
      expect(await rawCountByEventIds(TTL_TABLE, [liveError.id])).toBe(1);

      // Queued alert delivery for the ADR-062 surface.
      const alerting = new PostgresAlertingStore(sql, secretBox);
      const channel = await alerting.createChannel({
        userId,
        projectId,
        environment,
        type: 'email',
        label: 'PR8 preservation alert',
        secret: { type: 'email', to: 'pr8@example.test' },
      });
      const rule = await alerting.createRule({
        userId,
        projectId,
        environment,
        type: 'threshold',
        label: 'PR8 preservation rule',
        channelIds: [channel.id],
        config: {
          metric: 'error_count',
          comparison: 'gt',
          threshold: 0,
          minimumSamples: 1,
          windowSeconds: 60,
          cadenceSeconds: 60,
          cooldownSeconds: 300,
        },
      });
      const pendingDeliveryId = `dlv_qpr8_${suffix}`;
      const deliveryWindowEnd = new Date(Math.floor(dbNowMs / 60_000) * 60_000);
      const deliveryWindowStart = new Date(deliveryWindowEnd.getTime() - 60_000);
      await sql`
      INSERT INTO alert_deliveries (
        id, organization_id, project_id, environment, rule_id, rule_revision, channel_id,
        idempotency_key, rule_type, window_start, window_end, payload_json, state, next_attempt_at
      ) VALUES (
        ${pendingDeliveryId}, ${orgId}, ${projectId}, ${environment}, ${rule.id}, 1, ${channel.id},
        ${`qpr8-preserve-${suffix}`}, 'threshold', ${deliveryWindowStart}, ${deliveryWindowEnd},
        ${sql.json({
          deliveryId: pendingDeliveryId,
          ruleId: rule.id,
          ruleRevision: 1,
          ruleType: 'threshold',
          projectId,
          environment,
          windowStart: deliveryWindowStart.toISOString(),
          windowEnd: deliveryWindowEnd.toISOString(),
          metric: 'error_count',
          value: 1,
          sampleCount: 1,
          evidencePath: `/app/?project=${projectId}&environment=${environment}&range=1h&source=live`,
        })},
        'queued', now() - interval '1 minute'
      )
    `;
      const usageBefore = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM quota.project_usage_periods WHERE project_id = ${projectId}
    `;

      // Seed an expired row and physically delete it while the live row survives.
      const expiredRow = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: dbNowMs - 30_000,
        admittedAtMs: dbNowMs - INTERVAL_MS - 120_000,
        label: 'deleted_but_indexed',
      });
      await insertRows(TTL_TABLE, [expiredRow]);
      await applyModifyTtl(TTL_TABLE, {
        retentionIntervalMs: INTERVAL_MS,
        legacyCutoverMs: dbNowMs - INTERVAL_MS - 60_000,
      });
      await forceMergeForTtlTest(TTL_TABLE);
      expect(await rawCountByEventIds(TTL_TABLE, [expiredRow.event_id])).toBe(0);
      expect(await rawCountByEventIds(TTL_TABLE, [liveError.id])).toBe(1);

      // ADR-059 decisions, ADR-062 observations/lifecycle/deliveries, and the
      // quota identity ledger all remain intact.
      const [decision] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM error_symbolication_decisions WHERE event_id = ${liveError.id}
    `;
      expect(decision?.count).toBe(1);
      const [observation] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM issue_occurrence_observations WHERE event_id = ${liveError.id}
    `;
      expect(observation?.count ?? 0).toBeGreaterThanOrEqual(1);
      const [liveIndex] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM quota.event_admission_index
      WHERE project_id = ${projectId} AND environment = ${environment} AND event_id = ${liveError.id}
    `;
      expect(liveIndex?.count).toBe(1);
      const usageAfter = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM quota.project_usage_periods WHERE project_id = ${projectId}
    `;
      expect(usageAfter?.count).toBe(usageBefore?.count);

      // AlertDeliveryWorker keeps working after physical deletion.
      let emailSendCount = 0;
      const alertWorker = new AlertDeliveryWorker({
        sql,
        clickhouse,
        gateway: new NotificationDeliveryGateway({
          publicOrigin: 'https://console.pr8.test',
          email: {
            send: async () => {
              emailSendCount += 1;
            },
          },
        }),
        secrets: secretBox,
        clock: () => dbNowMs,
        retentionPolicy: new PostgresProcessorRetentionPolicyRepository(processorSql),
      });
      await expect(alertWorker.deliverPending()).resolves.toMatchObject({ delivered: 1 });
      expect(emailSendCount).toBe(1);
      const [delivery] = await sql<{ readonly state: string }[]>`
      SELECT state FROM alert_deliveries WHERE id = ${pendingDeliveryId}
    `;
      expect(delivery?.state).toBe('delivered');

      await setRetentionState({
        switchMode: 'off',
        stateMode: 'off',
        policyRevision: 5,
        intervalMs: null,
        cutoverMs: null,
        recoveryFloorMs: 0,
      });
      await deleteJetStreamStream(nats, streamName).catch(() => undefined);
      await applyRemoveTtl(TTL_TABLE);
    });

    it('C3: builds checkpoints, restores expired cohorts, and fails closed on stale floors and incomplete coverage', async () => {
      // 1. Section 11.2 checkpoint manifest build + strict validation.
      const dbNowMs = await readDbNowMs();
      const manifestInput = {
        createdAtMs: dbNowMs,
        sourceRevision: 'feat/quota-pr8-physical-ttl-c3-and-erasure',
        imageVersions: { api: 'sha256:pr8-api', processor: 'sha256:pr8-proc' },
        migrationVersions: { postgres: 16, clickHouse: 7 },
        quota: {
          policyRevision: 3,
          reservationsByStateAndPeriod: [
            {
              periodStart: Math.floor(dbNowMs / 3_600_000) * 3_600_000,
              state: 'uncertain',
              count: 1,
            },
          ],
        },
        retention: {
          mode: 'logical' as const,
          policyRevision: 4,
          retentionIntervalMs: INTERVAL_MS,
          legacyCutoverMs: CUTOVER_MS,
          coverageVerified: true,
        },
        backupCutoffMs: dbNowMs - 120_000,
        recoveryFloorMs: dbNowMs - 60_000,
        minimumTrustedPolicyRevision: 3,
        jetstream: {
          stream: 'SPECTRO_ADMITTED',
          consumer: 'spectro-processor',
          streamStoredMessages: 2,
          streamBytes: 4_096,
          consumerPending: 1,
          consumerAckPending: 1,
          consumerDeliveredSequence: 2,
          consumerAcknowledgedSequence: 1,
          lostBytes: 0,
        },
        clickhouse: { logicalFinalCount: 1, physicalRawCount: 2, activePartCount: 2 },
        eventIndex: {
          totalIdentities: 2,
          totalLinks: 2,
          highWatermarkAdmittedAtMs: dbNowMs - 60_000,
          replaySourcesCovered: ['jetstream:SPECTRO_ADMITTED', `clickhouse:${RESTORE_TABLE}`],
          coverageAttested: true,
        },
        custody: {
          digestKeyVersions: [1],
          knownAnswerRefs: ['s3://spectro-custody/kats/kat-v1.json'],
          externalFloorRef: 's3://spectro-custody/retention/policy-floor-v4.json',
        },
        protectedRefs: {
          artifactLedgerRef: 'pg://spectro/error_symbolication_decisions',
          alertLedgerRef: 'pg://spectro/alert_deliveries',
        },
      };
      const builtManifest = buildRetentionCheckpointManifest(manifestInput);
      expect(validateRetentionCheckpointManifest(builtManifest)).toEqual(builtManifest);
      expect(builtManifest.schemaVersion).toBe(1);
      expect(() =>
        buildRetentionCheckpointManifest({
          ...manifestInput,
          recoveryFloorMs: manifestInput.backupCutoffMs - 1,
        }),
      ).toThrow(/recoveryFloorMs/u);
      expect(() =>
        validateRetentionCheckpointManifest({
          ...builtManifest,
          custody: {
            ...builtManifest.custody,
            externalFloorRef: `spk_${suffix}000000000000000000000`,
          },
        }),
      ).toThrow(/forbidden secret material/u);
      expect(() =>
        validateRetentionCheckpointManifest({ ...builtManifest, extraField: true }),
      ).toThrow(/unknown key/u);

      // 2. Restore an expired cohort into the fresh restore table alongside
      // retention state; logical expiry hides it before any physical TTL.
      const restoreCutoverMs = dbNowMs - INTERVAL_MS - 120_000;
      const expiredCohortAdmitted = restoreCutoverMs + 20_000;
      const backupCutoffFloor = expiredCohortAdmitted + INTERVAL_MS + 1;
      const cohortEvents = [
        makeCustomEvent({ timestamp: dbNowMs - 120_000, label: 'restored_expired_a' }),
        makeCustomEvent({ timestamp: dbNowMs - 120_000, label: 'restored_expired_b' }),
      ];
      const cohortIds = cohortEvents.map((event) => event.id);
      await insertRows(
        RESTORE_TABLE,
        cohortEvents.map((event) =>
          makeSeededRow({
            eventId: event.id,
            timestampMs: event.timestamp,
            admittedAtMs: expiredCohortAdmitted,
            label: 'restored_expired',
          }),
        ),
      );
      expect(await rawCountByEventIds(RESTORE_TABLE, cohortIds)).toBe(2);
      expect(await ttlClausePresent(RESTORE_TABLE)).toBe(false);

      await setRetentionState({
        switchMode: 'logical',
        stateMode: 'logical',
        policyRevision: 10,
        intervalMs: INTERVAL_MS,
        cutoverMs: restoreCutoverMs,
        recoveryFloorMs: backupCutoffFloor,
      });
      expect(
        await logicallyVisibleCount(RESTORE_TABLE, {
          trustedNowMs: dbNowMs,
          intervalMs: INTERVAL_MS,
          cutoverMs: restoreCutoverMs,
        }),
      ).toBe(0);

      // 3. Non-empty JetStream replay converges without resurrection: the
      // restored cohort is skipped, ACKed, and never reinserted.
      const restoreStream = `SPECTRO_PR8E_${suffix.toUpperCase()}`;
      const restoreSubject = `spectro.pr8e.${suffix}`;
      const restoreConsumer = `pr8e-proc-${suffix}`;
      CREATED_STREAMS.push(restoreStream);
      await ensureJetStreamPipeline(nats, {
        streamName: restoreStream,
        subject: restoreSubject,
        consumerName: restoreConsumer,
      });
      const rSink = new JetStreamAdmissionSink(nats, Date.now, {
        streamName: restoreStream,
        subject: restoreSubject,
      });
      const rSource = await JetStreamAdmissionSource.create(nats, {
        streamName: restoreStream,
        consumerName: restoreConsumer,
      });

      // A pending/uncertain reservation must survive the replay without auto-release.
      const uncertainEvent = makeCustomEvent({ timestamp: dbNowMs - 90_000, label: 'uncertain' });
      const uncertainEnv = makeEnvelope([uncertainEvent], dbNowMs);
      const uncertainIdentity = await createQuotaSubmissionIdentity(custody, {
        projectId,
        environment,
        envelope: uncertainEnv,
      });
      const reserverRepo = new PostgresQuotaAdmissionRepository(reserverSql);
      const uncertainReserved = await reserverRepo.reserve({
        writeKeyId,
        projectId,
        environment,
        submissionId: uncertainIdentity.submissionId,
        canonicalBytes: uncertainIdentity.canonicalBytes,
        eventIds: uncertainIdentity.eventIds,
        batchDigests: uncertainIdentity.batchDigests,
        eventDigests: uncertainIdentity.eventDigests,
        leaseMs: 60_000,
      });
      if (uncertainReserved.status !== 'reserved') {
        throw new Error(`Expected reserved, got ${uncertainReserved.status}`);
      }
      await reserverRepo.finishAttempt({
        cycleId: uncertainReserved.cycleId,
        fence: uncertainReserved.fence,
        attemptToken: uncertainReserved.attemptToken,
        outcome: 'uncertain',
      });
      const reservationCountBefore = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM quota.admission_reservations WHERE project_id = ${projectId}
    `;

      const cohortEnvelope = makeEnvelope(cohortEvents, dbNowMs);
      const cohortSubId = await reserveAndConfirm({
        envelope: cohortEnvelope,
        streamName: restoreStream,
        sequence: 1,
      });
      await rSink.append(cohortEnvelope, {
        msgId: cohortSubId,
        submissionId: cohortSubId,
        admittedAt: dbNowMs,
      });
      const restoreRetention = new PostgresProcessorRetentionPolicyRepository(processorSql);
      const restoreProcessor = await buildProcessorFor(RESTORE_TABLE, dbNowMs, restoreRetention);
      expect(
        await new ProcessorWorker(rSource, restoreProcessor, 1_000).runOnce(5_000),
      ).toMatchObject({
        status: 'processed',
        processed: 0,
        expiredSkipped: 2,
      });
      expect((await readJetStreamStreamSummary(nats, restoreStream)).messages).toBe(0);
      expect(await rawCountByEventIds(RESTORE_TABLE, cohortIds)).toBe(2);
      expect(
        await logicallyVisibleCount(RESTORE_TABLE, {
          trustedNowMs: dbNowMs,
          intervalMs: INTERVAL_MS,
          cutoverMs: restoreCutoverMs,
        }),
      ).toBe(0);
      const reservationCountAfter = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM quota.admission_reservations WHERE project_id = ${projectId}
    `;
      expect(reservationCountAfter?.count).toBe(reservationCountBefore?.count);
      const [uncertainRow] = await sql<{ readonly state: string }[]>`
      SELECT state FROM quota.admission_reservations WHERE cycle_id = ${uncertainReserved.cycleId}
    `;
      expect(uncertainRow?.state).toBe('uncertain');

      // 4. Stale PostgreSQL policy_revision below the external policy-protection
      // floor fails closed across API, processor, and alert worker.
      let floorMode: number | 'outage' = 20;
      const managedCustody = createManagedQuotaCustody({
        region: 'us-east-1',
        credentials: { accessKeyId: 'AKIAFAKEKEY', secretAccessKey: 'FAKESECRET' },
        currentVersion: 1,
        keyVersions: [{ version: 1, kmsKeyId: MOCK_KMS_KEY_ID, knownAnswerMacHex: MOCK_KAT_HEX }],
        s3: { bucket: 'spectro-quota-custody-qpr8-int' },
        now: () => new Date('2026-12-29T00:00:00.000Z'),
        fetchImpl: createMockCustodyFetch(() => floorMode),
      });
      await expect(managedCustody.verifyStartup()).resolves.toBeUndefined();

      const guardedApiRepo = new PostgresRetentionPolicyRepository(readerSql, {
        policyProtection: managedCustody.policyProtection,
      });
      const guardedProcRepo = new PostgresProcessorRetentionPolicyRepository(processorSql, {
        policyProtection: managedCustody.policyProtection,
      });
      const guardedProc = new EventProcessor(
        new DisposableTableWriter(clickhouse, RESTORE_TABLE),
        () => dbNowMs,
        undefined,
        undefined,
        undefined,
        guardedProcRepo,
      );
      const alerting2 = new PostgresAlertingStore(sql, secretBox);
      const ch2 = await alerting2.createChannel({
        userId,
        projectId,
        environment,
        type: 'email',
        label: 'PR8 floor alert',
        secret: { type: 'email', to: 'floor@example.test' },
      });
      const rule2 = await alerting2.createRule({
        userId,
        projectId,
        environment,
        type: 'threshold',
        label: 'PR8 floor rule',
        channelIds: [ch2.id],
        config: {
          metric: 'error_count',
          comparison: 'gt',
          threshold: 0,
          minimumSamples: 1,
          windowSeconds: 60,
          cadenceSeconds: 60,
          cooldownSeconds: 300,
        },
      });
      const guardedAlert = new AlertDeliveryWorker({
        sql,
        clickhouse,
        gateway: new NotificationDeliveryGateway({
          publicOrigin: 'https://console.pr8.test',
          email: { send: async () => {} },
        }),
        secrets: secretBox,
        clock: () => dbNowMs,
        retentionPolicy: guardedProcRepo,
      });
      const readWatermark = async (): Promise<number | undefined> => {
        const [row] = await sql<{ readonly last_evaluated_window_end: Date | null }[]>`
        SELECT last_evaluated_window_end FROM alert_rules WHERE id = ${rule2.id}
      `;
        return row?.last_evaluated_window_end?.getTime();
      };
      const wmBefore = await readWatermark();

      // DB revision 10 < S3 floor 20: everything fails closed.
      await expect(guardedApiRepo.getRetentionState()).rejects.toMatchObject({
        code: 'stale_retention_policy_floor',
      });
      await expect(
        guardedProc.process(makeEnvelope([cohortEvents[0]!], dbNowMs), {
          admittedAt: dbNowMs,
        }),
      ).rejects.toMatchObject({ code: 'stale_retention_policy_floor' });
      expect((await guardedAlert.evaluateThresholds()).evaluationErrors).toBeGreaterThan(0);
      expect(await readWatermark()).toBe(wmBefore);

      // External floor outage: fail closed with retention_unavailable.
      floorMode = 'outage';
      await expect(guardedApiRepo.getRetentionState()).rejects.toMatchObject({
        code: 'retention_unavailable',
      });
      expect((await guardedAlert.evaluateThresholds()).evaluationErrors).toBeGreaterThan(0);
      expect(await readWatermark()).toBe(wmBefore);
      floorMode = 10;

      // 5. coverage_verified = false fails closed even with a valid floor.
      await setRetentionState({
        switchMode: 'logical',
        stateMode: 'logical',
        policyRevision: 10,
        intervalMs: INTERVAL_MS,
        cutoverMs: restoreCutoverMs,
        recoveryFloorMs: backupCutoffFloor,
        coverageVerified: false,
      });
      await expect(
        guardedProc.process(makeEnvelope([cohortEvents[0]!], dbNowMs), {
          admittedAt: dbNowMs,
        }),
      ).rejects.toMatchObject({ code: 'coverage_unverified' });
      expect(await rawCountByEventIds(RESTORE_TABLE, cohortIds)).toBe(2);

      await setRetentionState({
        switchMode: 'off',
        stateMode: 'off',
        policyRevision: 11,
        intervalMs: null,
        cutoverMs: null,
        recoveryFloorMs: backupCutoffFloor,
      });
      await deleteJetStreamStream(nats, restoreStream).catch(() => undefined);
    });

    it('REMOVE TTL rollback stops future deletion while previously reclaimed rows stay deleted', async () => {
      const nowMs = Date.now();
      const policy = {
        retentionIntervalMs: INTERVAL_MS,
        legacyCutoverMs: nowMs - INTERVAL_MS - 120_000,
      };
      const reclaimedRow = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2026, 9, 15),
        admittedAtMs: nowMs - INTERVAL_MS - 120_000,
        label: 'reclaimed_before_remove',
      });
      await insertRows(TTL_TABLE, [reclaimedRow]);
      await applyModifyTtl(TTL_TABLE, policy);
      await forceMergeForTtlTest(TTL_TABLE);
      expect(await rawCountByEventIds(TTL_TABLE, [reclaimedRow.event_id])).toBe(0);

      await applyRemoveTtl(TTL_TABLE);
      expect(await ttlClausePresent(TTL_TABLE)).toBe(false);

      // A row that would have expired under the removed policy now survives.
      const postRemoveRow = makeSeededRow({
        eventId: nextEventId(),
        timestampMs: Date.UTC(2026, 9, 16),
        admittedAtMs: nowMs - INTERVAL_MS - 120_000,
        label: 'inserted_after_remove',
      });
      await insertRows(TTL_TABLE, [postRemoveRow]);
      await forceMergeForTtlTest(TTL_TABLE);
      expect(await rawCountByEventIds(TTL_TABLE, [postRemoveRow.event_id])).toBe(1);
      expect(await rawCountByEventIds(TTL_TABLE, [reclaimedRow.event_id])).toBe(0);
    });
  },
);
