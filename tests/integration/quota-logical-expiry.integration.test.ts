import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@clickhouse/client';
import { connect, headers as natsHeaders, type NatsConnection } from '@nats-io/transport-node';
import {
  ClickHouseEventQueryStore,
  ClickHouseIssueQueryStore,
  ClickHouseLiveEventStore,
  ClickHouseNetworkQueryStore,
  ClickHousePerformanceQueryStore,
  ClickHouseReleaseQueryStore,
  ClickHouseTimeseriesQueryStore,
  PostgresAlertingStore,
  PostgresApiTokenStore,
  PostgresIssueLifecycleStore,
  PostgresRetentionPolicyRepository,
  createApiApp,
  verifyApiRetentionPrivileges,
  type HostedAuthOptions,
} from '@spectro/api';
import { LocalArtifactBlobStore } from '@spectro/artifacts';
import { PostgresQuotaAdmissionRepository } from '@spectro/ingest';
import { executeTool } from '@spectro/mcp';
import {
  ADMITTED_AT_HEADER,
  CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE,
  ENVELOPE_ID_HEADER,
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  LocalTestQuotaCustody,
  NotificationDeliveryGateway,
  NotificationSecretBox,
  RETENTION_POLICY_CUSTODY_SCOPE,
  createEnvelopeId,
  createManagedQuotaCustody,
  createQuotaSubmissionIdentity,
  deleteJetStreamStream,
  encodeEnvelope,
  encodeEventDigestBytes,
  encodeQuotaPolicyProtectionPayload,
  ensureJetStreamPipeline,
  isLogicallyExpired,
  knownAnswerInputForVersion,
  prepareKmsMacMessage,
  readJetStreamStreamSummary,
} from '@spectro/pipeline';
import {
  AlertDeliveryWorker,
  ClickHouseProcessedEventWriter,
  EventProcessor,
  PostgresEventAdmissionRepository,
  PostgresIssueOccurrenceObserver,
  PostgresProcessorRetentionPolicyRepository,
  PostgresSymbolicationStore,
  ProcessorWorker,
  SymbolicationService,
  createErrorFingerprint,
  verifyEventAdmissionProcessorPrivileges,
  verifyProcessorRetentionClockSkew,
  type ProcessedEvent,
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
const writer = new ClickHouseProcessedEventWriter(clickhouse);
const secretBox = new NotificationSecretBox('d'.repeat(64));

const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
const userId = `usr_qpr7_${suffix}`;
const orgId = `org_qpr7_${suffix}`;
const projectId = `prj_qpr7_${suffix}`;
const writeKeyId = `key_qpr7_${suffix}`;
const rawWriteKey = `spk_qpr7_${suffix.padEnd(36, 'x').slice(0, 36)}`;
const environment = 'production';
const readerRole = `qpr7_rdr_${suffix}`;
const processorRole = `qpr7_prc_${suffix}`;
const reserverRole = `qpr7_res_${suffix}`;
const rolePassword = randomBytes(16).toString('hex');

const DIGEST_KEY_V1 = Buffer.from('quota-pr7-integration-test-key-v1-0123456789');
const custody = LocalTestQuotaCustody.create({
  currentVersion: 1,
  keys: new Map([[1, DIGEST_KEY_V1]]),
});

const INTERVAL_MS = 30 * 24 * 60 * 60 * 1_000;
const CUTOVER_MS = 1_790_000_000_000;
const BASE_EVENT_TS = Math.floor((CUTOVER_MS + 120_000) / 60_000) * 60_000;
const CREATED_STREAMS: string[] = [];

let nats: NatsConnection;
let readerSql: Sql;
let processorSql: Sql;
let reserverSql: Sql;
let blobDir = '';
let apiUrl = '';
let readToken = '';
let apiApp: ReturnType<typeof createApiApp> | undefined;
let virtualClock = BASE_EVENT_TS + 120_000;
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

function encodeRaw(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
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
  readonly sessionId?: string;
  readonly release?: string;
  readonly pagePath?: string;
}): SpectroEvent<'error'> {
  return {
    id: input.id ?? nextEventId(),
    type: 'error',
    name: 'runtime_error',
    version: EVENT_VERSION,
    timestamp: input.timestamp,
    context: baseContext({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.pagePath === undefined ? {} : { pagePath: input.pagePath }),
    }),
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

function makePerformanceEvent(input: {
  readonly timestamp: number;
  readonly rating: 'good' | 'poor';
  readonly value: number;
  readonly unit?: 'ms' | 'score';
  readonly sessionId?: string;
  readonly release?: string;
  readonly pagePath?: string;
}): SpectroEvent<'performance'> {
  return {
    id: nextEventId(),
    type: 'performance',
    name: 'web_vital_lcp',
    version: EVENT_VERSION,
    timestamp: input.timestamp,
    context: baseContext({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.pagePath === undefined ? {} : { pagePath: input.pagePath }),
    }),
    payload: {
      metric: 'lcp',
      unit: input.unit ?? 'ms',
      value: input.value,
      rating: input.rating,
    },
  };
}

function makeNetworkEvent(input: {
  readonly timestamp: number;
  readonly status: number;
  readonly success: boolean;
  readonly url: string;
  readonly sessionId?: string;
  readonly release?: string;
  readonly pagePath?: string;
}): SpectroEvent<'network'> {
  return {
    id: nextEventId(),
    type: 'network',
    name: 'fetch_request',
    version: EVENT_VERSION,
    timestamp: input.timestamp,
    context: baseContext({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.pagePath === undefined ? {} : { pagePath: input.pagePath }),
    }),
    payload: {
      initiator: 'fetch',
      request: { method: 'POST', url: input.url },
      response: { status: input.status },
      timing: { start: 0, duration: 120 },
      success: input.success,
    },
  };
}

function makeCustomEvent(input: {
  readonly id?: string;
  readonly timestamp: number;
  readonly label: string;
  readonly sessionId?: string;
  readonly release?: string;
  readonly pagePath?: string;
}): SpectroEvent<'custom'> {
  return {
    id: input.id ?? nextEventId(),
    type: 'custom',
    name: 'quota_pr7_event',
    version: EVENT_VERSION,
    timestamp: input.timestamp,
    context: baseContext({
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.pagePath === undefined ? {} : { pagePath: input.pagePath }),
    }),
    payload: { properties: { label: input.label } },
  };
}

function makeProcessed(
  event: SpectroEvent,
  admittedAt: number,
  processedAt: number = BASE_EVENT_TS,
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
const MOCK_KMS_SECRET = Buffer.from('qpr7-int-mock-kms-key-v1-0123456789abcdef');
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

async function queryClickHouseRawRows(eventIds: readonly string[]): Promise<
  readonly {
    readonly event_id: string;
    readonly admitted_at_ms: string;
    readonly processed_at_ms: string;
  }[]
> {
  if (eventIds.length === 0) return [];
  const res = await clickhouse.query({
    query: `
      SELECT event_id, toString(admitted_at_ms) AS admitted_at_ms, toString(processed_at_ms) AS processed_at_ms
      FROM spectro.events_v1 FINAL
      WHERE project_id = {projectId:String}
        AND environment = {environment:String}
        AND event_id IN ({eventIds:Array(UUID)})
      ORDER BY event_id
    `,
    query_params: { projectId, environment, eventIds: [...eventIds] },
    format: 'JSONEachRow',
  });
  return res.json();
}

async function apiGet(
  pathAndQuery: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await fetch(`${apiUrl}${pathAndQuery}`, {
    headers: { authorization: `Bearer ${readToken}` },
  });
  return { status: response.status, body: await response.json() };
}

suite('ADR-067 PR 7 logical expiry and legacy cutover (default-off)', () => {
  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'spectro-qpr7-'));
    nats = await connect({ servers: NATS_URL, name: `qpr7-${suffix}` });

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

    await sql`INSERT INTO console_users (id, email) VALUES (${userId}, ${`qpr7_${suffix}@example.test`})`;
    await sql`INSERT INTO organizations (id, name) VALUES (${orgId}, 'PR7 Org')`;
    await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES (${orgId}, ${userId}, 'owner')`;
    await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${orgId}, 'PR7 Project')`;
    await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${environment})`;
    const verifier = createHash('sha256').update(rawWriteKey, 'utf8').digest();
    await sql`
      INSERT INTO project_write_keys (
        id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
      ) VALUES (
        ${writeKeyId}, ${projectId}, ${environment}, 'PR7 key', ${verifier},
        'qpr7_hnt', ${sql.json([])}, ${userId}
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
        1, 'quota-pr7-fixture'
      )
    `;

    const tokenStore = new PostgresApiTokenStore(sql);
    const created = await tokenStore.create({
      userId,
      organizationId: orgId,
      label: 'PR7 read token',
      scopes: ['telemetry:read'],
      projectIds: [projectId],
      environments: [environment],
      expiresInDays: 7,
    });
    readToken = created.token;

    const retentionPolicy = new PostgresRetentionPolicyRepository(readerSql);
    const retentionOptions = { retentionPolicy, clock: () => virtualClock };
    const hostedAuth: HostedAuthOptions = {
      publicOrigin: 'https://console.pr7.test',
      csrfSecret: 'a-pr7-csrf-secret-with-at-least-32-bytes',
      oidc: {
        authorizationUrl: async () => new URL('https://issuer.pr7.test/authorize'),
        exchange: async () => ({ issuer: 'https://issuer.pr7.test', subject: 'sub' }),
      },
      controlPlane: {
        createLoginAttempt: async () => {},
        consumeLoginAttempt: async () => undefined,
        findOrCreateUser: async () => userId,
        createSession: async () => 'sess',
        resolveSession: async () => undefined,
        authorizeProject: async () => undefined,
        revokeSession: async () => {},
      },
    };
    apiApp = createApiApp({
      hostedAuth,
      clock: () => virtualClock,
      apiTokenStore: tokenStore,
      machineTokenAuthorizer: tokenStore,
      eventStore: new ClickHouseEventQueryStore(clickhouse, {}, retentionOptions),
      liveStore: new ClickHouseLiveEventStore(clickhouse, retentionOptions),
      issueStore: new ClickHouseIssueQueryStore(clickhouse, {}, retentionOptions),
      performanceStore: new ClickHousePerformanceQueryStore(clickhouse, {}, retentionOptions),
      networkStore: new ClickHouseNetworkQueryStore(clickhouse, {}, retentionOptions),
      releaseStore: new ClickHouseReleaseQueryStore(clickhouse, retentionOptions),
      timeseriesStore: new ClickHouseTimeseriesQueryStore(clickhouse, {}, retentionOptions),
      issueLifecycleStore: new PostgresIssueLifecycleStore(sql),
    });
    apiUrl = await apiApp.listen({ host: '127.0.0.1', port: 0 });
  }, 60_000);

  afterAll(async () => {
    await resetRetentionDefaults();
    await sql`UPDATE quota.service_switches SET quota_mode = 'off' WHERE singleton`;
    await apiApp?.close();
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
    await sql`DELETE FROM api_token_environments WHERE token_id IN (SELECT id FROM api_tokens WHERE organization_id = ${orgId})`;
    await sql`DELETE FROM api_token_projects WHERE token_id IN (SELECT id FROM api_tokens WHERE organization_id = ${orgId})`;
    await sql`DELETE FROM api_tokens WHERE organization_id = ${orgId}`;
    await sql`DELETE FROM project_environments WHERE project_id = ${projectId}`;
    await sql`DELETE FROM projects WHERE id = ${projectId}`;
    await sql`DELETE FROM organization_memberships WHERE organization_id = ${orgId}`;
    await sql`DELETE FROM organizations WHERE id = ${orgId}`;
    await sql`DELETE FROM console_users WHERE id = ${userId}`;

    await Promise.allSettled([readerSql?.end(), processorSql?.end(), reserverSql?.end()]);
    for (const loginRole of [readerRole, processorRole, reserverRole]) {
      // oxlint-disable-next-line no-await-in-loop -- drop isolated login roles after closing pools.
      await sql.unsafe(`DROP ROLE IF EXISTS ${loginRole}`).catch(() => undefined);
    }
    if (blobDir) rmSync(blobDir, { recursive: true, force: true });
    await Promise.allSettled([clickhouse.close(), sql.end()]);
  }, 60_000);

  it('keeps default-off baseline, enforces least privilege, and makes recovery_floor_ms / policy_revision monotonic', async () => {
    await expect(verifyApiRetentionPrivileges(readerSql)).resolves.toBeUndefined();
    await expect(verifyEventAdmissionProcessorPrivileges(processorSql)).resolves.toBeUndefined();
    await expect(verifyApiRetentionPrivileges(reserverSql)).rejects.toThrow(
      /quota\.get_retention_state/u,
    );

    const [defaultState] = await readerSql<{ readonly state: unknown }[]>`
      SELECT quota.get_retention_state() AS state
    `;
    expect(defaultState?.state).toMatchObject({
      status: 'ok',
      policy_revision: 1,
      switch_mode: 'off',
      state_mode: 'off',
      mode: 'off',
      recovery_floor_ms: 0,
      coverage_verified: false,
    });
    const defaultServerNow = (defaultState?.state as Record<string, unknown> | undefined)
      ?.server_now_ms;
    expect(typeof defaultServerNow).toBe('number');
    expect(Number.isSafeInteger(defaultServerNow) && (defaultServerNow as number) > 0).toBe(true);

    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 2,
      intervalMs: INTERVAL_MS,
      cutoverMs: CUTOVER_MS,
      recoveryFloorMs: CUTOVER_MS + 10_000,
    });
    await expect(
      sql`UPDATE quota.retention_state SET recovery_floor_ms = ${CUTOVER_MS + 9_999} WHERE singleton`,
    ).rejects.toThrow(/recovery_floor_cannot_decrease/u);
    await expect(
      sql`UPDATE quota.retention_state SET policy_revision = 1 WHERE singleton`,
    ).rejects.toThrow(/retention_policy_revision_cannot_decrease/u);

    // Reset back to default off for clean next suite.
    await resetRetentionDefaults();
  });

  it('enforces exact deadline, legacy zero cutover (preserving stored 0), adversarial timestamps, offline retry, and replay non-renewal', async () => {
    const legacyEvent = makeCustomEvent({ timestamp: BASE_EVENT_TS + 1_000, label: 'legacy_zero' });
    const exactBoundaryEvent = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 2_000,
      label: 'exact_boundary',
    });
    const offlineRetryEvent = makeCustomEvent({
      // Very old client timestamp far outside retention interval
      timestamp: BASE_EVENT_TS - INTERVAL_MS * 2,
      label: 'offline_retry',
    });
    const futureAdversarialEvent = makeCustomEvent({
      // Adversarial future client timestamp far in the future
      timestamp: BASE_EVENT_TS + INTERVAL_MS * 2,
      label: 'future_adversarial',
    });
    const replayEvent = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 3_000,
      label: 'replayed_old',
    });

    const exactAdmitted = CUTOVER_MS + 5_000;
    const offlineAdmitted = CUTOVER_MS + 500_000;
    const futureAdmitted = CUTOVER_MS + 1_000;
    const replayAdmitted = CUTOVER_MS + 2_000;

    await writer.append([
      makeProcessed(legacyEvent, 0, BASE_EVENT_TS),
      makeProcessed(exactBoundaryEvent, exactAdmitted, BASE_EVENT_TS),
      makeProcessed(offlineRetryEvent, offlineAdmitted, BASE_EVENT_TS),
      makeProcessed(futureAdversarialEvent, futureAdmitted, BASE_EVENT_TS),
      makeProcessed(replayEvent, replayAdmitted, BASE_EVENT_TS),
    ]);
    // Replaying with a much newer processed_at_ms while preserving original firstAdmissionMs must NOT extend deadline.
    await writer.append([makeProcessed(replayEvent, replayAdmitted, BASE_EVENT_TS + INTERVAL_MS)]);

    const listIds = async (from: number, to: number): Promise<string[]> => {
      const qs = new URLSearchParams({
        environment,
        from: String(from),
        to: String(to),
        limit: '100',
      });
      const res = await apiGet(`/v1/projects/${projectId}/events?${qs.toString()}`);
      expect(res.status).toBe(200);
      const data = (res.body as { data: { event: { id: string } }[] }).data;
      return data.map((item) => item.event.id);
    };

    const baseFrom = BASE_EVENT_TS - 60_000;
    const baseTo = BASE_EVENT_TS + 60_000;
    const pastFrom = offlineRetryEvent.timestamp - 60_000;
    const pastTo = offlineRetryEvent.timestamp + 60_000;
    const futureFrom = futureAdversarialEvent.timestamp - 60_000;
    const futureTo = futureAdversarialEvent.timestamp + 60_000;

    // Default off: all rows visible within their respective bounded windows.
    await resetRetentionDefaults();
    expect(await listIds(baseFrom, baseTo)).toEqual(
      expect.arrayContaining([legacyEvent.id, exactBoundaryEvent.id, replayEvent.id]),
    );
    expect(await listIds(pastFrom, pastTo)).toContain(offlineRetryEvent.id);
    expect(await listIds(futureFrom, futureTo)).toContain(futureAdversarialEvent.id);

    // Activate logical expiry.
    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 2,
      intervalMs: INTERVAL_MS,
      cutoverMs: CUTOVER_MS,
      recoveryFloorMs: 0,
    });

    // At legacy deadline - 1: legacy zero is still visible.
    virtualClock = CUTOVER_MS + INTERVAL_MS - 1;
    expect(await listIds(baseFrom, baseTo)).toContain(legacyEvent.id);

    // At legacy deadline: legacy zero expires, stored admitted_at_ms stays 0!
    virtualClock = CUTOVER_MS + INTERVAL_MS;
    expect(await listIds(baseFrom, baseTo)).not.toContain(legacyEvent.id);
    const legacyStored = await queryClickHouseRawRows([legacyEvent.id]);
    expect(legacyStored[0]?.admitted_at_ms).toBe('0');

    // Exact deadline checks for positive admitted_at_ms (deadline - 1 vs deadline).
    virtualClock = exactAdmitted + INTERVAL_MS - 1;
    const beforeExactBase = await listIds(baseFrom, baseTo);
    expect(beforeExactBase).toContain(exactBoundaryEvent.id);
    expect(beforeExactBase).not.toContain(replayEvent.id);
    expect(await listIds(pastFrom, pastTo)).toContain(offlineRetryEvent.id);
    expect(await listIds(futureFrom, futureTo)).not.toContain(futureAdversarialEvent.id);

    virtualClock = exactAdmitted + INTERVAL_MS;
    expect(await listIds(baseFrom, baseTo)).not.toContain(exactBoundaryEvent.id);
    // Stored offline retry stays visible even with client timestamp far in the past.
    expect(await listIds(pastFrom, pastTo)).toEqual([offlineRetryEvent.id]);
  });

  it('guards mixed [oldExpired, newUnexpired] fenced envelopes before symbolication, ClickHouse append, and ADR-062 regression', async () => {
    const streamName = `SPECTRO_PR7_${suffix.toUpperCase()}`;
    const subject = `spectro.pr7.${suffix}`;
    const consumerName = `pr7-proc-${suffix}`;
    CREATED_STREAMS.push(streamName);
    await ensureJetStreamPipeline(nats, { streamName, subject, consumerName });
    const sink = new JetStreamAdmissionSink(nats, Date.now, { streamName, subject });
    const source = await JetStreamAdmissionSource.create(nats, { streamName, consumerName });

    const oldExpiredError = makeErrorEvent({
      timestamp: BASE_EVENT_TS + 10_000,
      message: `PR7 old expired regression ${suffix}`,
      release: '1.0.0-pr7',
    });
    const newUnexpiredError = makeErrorEvent({
      timestamp: BASE_EVENT_TS + 11_000,
      message: `PR7 new unexpired error ${suffix}`,
      release: '2.0.0-pr7',
    });
    const oldFingerprint = createErrorFingerprint(oldExpiredError.payload);
    const oldOriginalProcessedAt = BASE_EVENT_TS;

    // Seed original expired row and resolve its issue lifecycle.
    await writer.append([makeProcessed(oldExpiredError, CUTOVER_MS + 100, oldOriginalProcessedAt)]);
    const lifecycle = new PostgresIssueLifecycleStore(sql);
    await lifecycle.set({
      projectId,
      environment,
      fingerprint: oldFingerprint,
      status: 'resolved',
      actorId: userId,
    });

    // Reserve and confirm mixed envelope via real quota.admit + reserver role.
    const mixedEnvelope = makeEnvelope(
      [oldExpiredError, newUnexpiredError],
      BASE_EVENT_TS + 12_000,
    );
    const identity = await createQuotaSubmissionIdentity(custody, {
      projectId,
      environment,
      envelope: mixedEnvelope,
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
      brokerAck: { stream: streamName, sequence: 1, duplicate: false },
    });

    // Anchor retention cutover relative to real DB clock_timestamp() so P1-5 clock-skew gate passes.
    const dbNowMs = await readDbNowMs();
    const procCutoverMs = dbNowMs - INTERVAL_MS - 60_000;
    const oldAdmissionMs = procCutoverMs + 100;
    const unexpiredAdmissionMs = dbNowMs - 10_000;

    // Backdate ONLY oldExpiredError's immutable first_admission_ms to expired, keeping newUnexpiredError fresh.
    await sql`
      UPDATE quota.event_admission_index
      SET first_admission_ms = ${oldAdmissionMs}
      WHERE project_id = ${projectId} AND environment = ${environment} AND event_id = ${oldExpiredError.id}
    `;
    await sql`
      UPDATE quota.event_admission_index
      SET first_admission_ms = ${unexpiredAdmissionMs}
      WHERE project_id = ${projectId} AND environment = ${environment} AND event_id = ${newUnexpiredError.id}
    `;

    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 3,
      intervalMs: INTERVAL_MS,
      cutoverMs: procCutoverMs,
      recoveryFloorMs: 0,
    });

    await sink.append(mixedEnvelope, {
      msgId: identity.submissionId,
      submissionId: identity.submissionId,
      admittedAt: dbNowMs,
    });

    const eventAdmission = new PostgresEventAdmissionRepository(processorSql, custody);
    const retentionPolicy = new PostgresProcessorRetentionPolicyRepository(processorSql);
    const symbolication = new SymbolicationService({
      store: new PostgresSymbolicationStore(sql),
      blobStore: new LocalArtifactBlobStore({ rootDir: blobDir }),
    });
    const observer = new PostgresIssueOccurrenceObserver(sql, 300_000);
    const processor = new EventProcessor(
      writer,
      () => dbNowMs,
      symbolication,
      observer,
      eventAdmission,
      retentionPolicy,
    );
    const worker = new ProcessorWorker(source, processor, 1_000);
    const work = await worker.runOnce(5_000);
    expect(work).toMatchObject({ status: 'processed', processed: 1, expiredSkipped: 1 });

    // Stream message must be ACKed after durable unexpired processing.
    const streamSummary = await readJetStreamStreamSummary(nats, streamName);
    expect(streamSummary.messages).toBe(0);

    // oldExpiredError skipped BEFORE symbolication, ClickHouse append, and ADR-062 observation.
    const [oldDecision] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM error_symbolication_decisions WHERE event_id = ${oldExpiredError.id}
    `;
    const [newDecision] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM error_symbolication_decisions WHERE event_id = ${newUnexpiredError.id}
    `;
    expect(oldDecision?.count).toBe(0);
    expect(newDecision?.count).toBe(1);

    const rows = await queryClickHouseRawRows([oldExpiredError.id, newUnexpiredError.id]);
    const oldRow = rows.find((r) => r.event_id === oldExpiredError.id);
    const newRow = rows.find((r) => r.event_id === newUnexpiredError.id);
    expect(oldRow?.processed_at_ms).toBe(String(oldOriginalProcessedAt));
    expect(newRow?.admitted_at_ms).toBe(String(unexpiredAdmissionMs));

    const lifecycleAfter = await lifecycle.getMany({
      projectId,
      environment,
      fingerprints: [oldFingerprint],
    });
    expect(lifecycleAfter.get(oldFingerprint)?.status).toBe('resolved');
    const [regressionAlerts] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count FROM alert_deliveries
      WHERE project_id = ${projectId} AND rule_type = 'issue_regression' AND source_event_id = ${oldExpiredError.id}
    `;
    expect(regressionAlerts?.count).toBe(0);

    // P1-2: Quota rollback to `off` while retention is active must NOT let non-fenced
    // mixed [oldExpired, newUnexpired] rebatch messages renew oldExpired.
    const rollbackExpiredEvent = makeErrorEvent({
      timestamp: BASE_EVENT_TS + 15_000,
      message: `PR7 rollback expired ${suffix}`,
    });
    const rollbackFreshEvent = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 16_000,
      label: 'rollback_fresh',
    });
    await sql`UPDATE quota.service_switches SET quota_mode = 'off' WHERE singleton`;
    try {
      await sink.append(makeEnvelope([rollbackExpiredEvent, rollbackFreshEvent], dbNowMs), {
        msgId: createHash('sha256').update(`${suffix}:rb:1`).digest('hex'),
        admittedAt: dbNowMs,
      });
      await expect(worker.runOnce(5_000)).rejects.toMatchObject({
        name: 'EventAdmissionVerificationError',
        code: 'verification_unavailable',
      });
      expect(
        await queryClickHouseRawRows([rollbackExpiredEvent.id, rollbackFreshEvent.id]),
      ).toHaveLength(0);
      const [rbDecision] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count FROM error_symbolication_decisions WHERE event_id = ${rollbackExpiredEvent.id}
      `;
      expect(rbDecision?.count).toBe(0);
      expect((await readJetStreamStreamSummary(nats, streamName)).messages).toBe(1);
    } finally {
      await sql`UPDATE quota.service_switches SET quota_mode = 'enforce' WHERE singleton`;
      await deleteJetStreamStream(nats, streamName).catch(() => undefined);
    }

    // P1-3: Fenced mixed [legacyZero, freshSibling] with real confirmed legacy-zero index record.
    const lzStream = `SPECTRO_PR7LZ_${suffix.toUpperCase()}`;
    const lzSubject = `spectro.pr7lz.${suffix}`;
    const lzConsumer = `pr7lz-proc-${suffix}`;
    CREATED_STREAMS.push(lzStream);
    await ensureJetStreamPipeline(nats, {
      streamName: lzStream,
      subject: lzSubject,
      consumerName: lzConsumer,
    });
    const lzSink = new JetStreamAdmissionSink(nats, Date.now, {
      streamName: lzStream,
      subject: lzSubject,
    });
    const lzSource = await JetStreamAdmissionSource.create(nats, {
      streamName: lzStream,
      consumerName: lzConsumer,
    });

    const legacyUnexpiredEvt = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 20_000,
      label: 'legacy_zero_unexpired',
    });
    const freshSibling1 = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 21_000,
      label: 'fresh_sibling_1',
    });
    const legacyExpiredEvt = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 22_000,
      label: 'legacy_zero_expired',
    });
    const freshSibling2 = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 23_000,
      label: 'fresh_sibling_2',
    });

    for (const [tag, evt] of [
      ['1', legacyUnexpiredEvt],
      ['2', legacyExpiredEvt],
    ] as const) {
      const subId = createHash('sha256').update(`${suffix}:lz:${tag}`).digest('hex');
      const batchDigest = createHash('sha256').update(`${suffix}:lzbatch:${tag}`).digest('hex');
      // oxlint-disable-next-line no-await-in-loop -- seed each legacy-zero row sequentially.
      const digest = await custody.computeMac(1, encodeEventDigestBytes(evt));
      // oxlint-disable-next-line no-await-in-loop -- insert submission before reservation FK.
      await sql`
        INSERT INTO quota.admission_submissions (
          project_id, environment, submission_id, batch_digest, digest_key_version
        ) VALUES (
          ${projectId}, ${environment}, ${subId}, ${batchDigest}, 1
        )
      `;
      // oxlint-disable-next-line no-await-in-loop -- insert reservation to obtain cycle_id.
      const [legacyCycle] = await sql<{ readonly cycle_id: string }[]>`
        INSERT INTO quota.admission_reservations (
          project_id, environment, submission_id, cycle_seq, period_start, candidate_ms,
          reserved_events, reserved_bytes, mode, state, sticky_uncertainty, fence, positive_evidence
        ) VALUES (
          ${projectId}, ${environment}, ${subId}, 1,
          '2025-01-01T00:00:00.000Z'::timestamptz, 0, 1, 100, 'enforce', 'confirmed', false, 0, true
        )
        RETURNING cycle_id::text AS cycle_id
      `;
      // oxlint-disable-next-line no-await-in-loop -- insert confirmed legacy-zero index entry.
      await sql`
        INSERT INTO quota.event_admission_index (
          project_id, environment, event_id, digest, digest_key_version, epoch,
          first_admission_ms, state, tombstone, tombstone_ms
        ) VALUES (
          ${projectId}, ${environment}, ${evt.id}::uuid, ${digest}, 1,
          ${Number(legacyCycle?.cycle_id)}, 0, 'confirmed', false, NULL
        )
      `;
    }

    const lzEnv1 = makeEnvelope([legacyUnexpiredEvt, freshSibling1], dbNowMs);
    const lzId1 = await createQuotaSubmissionIdentity(custody, {
      projectId,
      environment,
      envelope: lzEnv1,
    });
    const lzRes1 = await reserverRepo.reserve({
      writeKeyId,
      projectId,
      environment,
      submissionId: lzId1.submissionId,
      canonicalBytes: lzId1.canonicalBytes,
      eventIds: lzId1.eventIds,
      batchDigests: lzId1.batchDigests,
      eventDigests: lzId1.eventDigests,
      leaseMs: 60_000,
    });
    if (lzRes1.status !== 'reserved') throw new Error(`Expected reserved, got ${lzRes1.status}`);
    await reserverRepo.finishAttempt({
      cycleId: lzRes1.cycleId,
      fence: lzRes1.fence,
      attemptToken: lzRes1.attemptToken,
      outcome: 'ack',
      brokerAck: { stream: lzStream, sequence: 1, duplicate: false },
    });

    // Unexpired legacy-zero (cutover + interval > dbNowMs): both written, admitted_at_ms preserved as 0, ACKed.
    const lzWorker = new ProcessorWorker(lzSource, processor, 1_000);
    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 4,
      intervalMs: INTERVAL_MS,
      cutoverMs: dbNowMs - INTERVAL_MS + 60_000,
      recoveryFloorMs: 0,
    });
    await lzSink.append(lzEnv1, {
      msgId: lzId1.submissionId,
      submissionId: lzId1.submissionId,
      admittedAt: dbNowMs,
    });
    expect(await lzWorker.runOnce(5_000)).toMatchObject({ status: 'processed', processed: 2 });
    const lzRows1 = await queryClickHouseRawRows([legacyUnexpiredEvt.id, freshSibling1.id]);
    expect(lzRows1.find((r) => r.event_id === legacyUnexpiredEvt.id)?.admitted_at_ms).toBe('0');
    expect(lzRows1.find((r) => r.event_id === freshSibling1.id)).toBeDefined();
    expect((await readJetStreamStreamSummary(nats, lzStream)).messages).toBe(0);

    // Expired legacy-zero (cutover + interval <= dbNowMs): skipped before ClickHouse, freshSibling2 written, ACKed.
    const lzEnv2 = makeEnvelope([legacyExpiredEvt, freshSibling2], dbNowMs);
    const lzId2 = await createQuotaSubmissionIdentity(custody, {
      projectId,
      environment,
      envelope: lzEnv2,
    });
    const lzRes2 = await reserverRepo.reserve({
      writeKeyId,
      projectId,
      environment,
      submissionId: lzId2.submissionId,
      canonicalBytes: lzId2.canonicalBytes,
      eventIds: lzId2.eventIds,
      batchDigests: lzId2.batchDigests,
      eventDigests: lzId2.eventDigests,
      leaseMs: 60_000,
    });
    if (lzRes2.status !== 'reserved') throw new Error(`Expected reserved, got ${lzRes2.status}`);
    await reserverRepo.finishAttempt({
      cycleId: lzRes2.cycleId,
      fence: lzRes2.fence,
      attemptToken: lzRes2.attemptToken,
      outcome: 'ack',
      brokerAck: { stream: lzStream, sequence: 2, duplicate: false },
    });
    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 5,
      intervalMs: INTERVAL_MS,
      cutoverMs: dbNowMs - INTERVAL_MS - 60_000,
      recoveryFloorMs: 0,
    });
    await lzSink.append(lzEnv2, {
      msgId: lzId2.submissionId,
      submissionId: lzId2.submissionId,
      admittedAt: dbNowMs,
    });
    expect(await lzWorker.runOnce(5_000)).toMatchObject({
      status: 'processed',
      processed: 1,
      expiredSkipped: 1,
    });
    const lzRows2 = await queryClickHouseRawRows([legacyExpiredEvt.id, freshSibling2.id]);
    expect(lzRows2.find((r) => r.event_id === legacyExpiredEvt.id)).toBeUndefined();
    expect(lzRows2.find((r) => r.event_id === freshSibling2.id)).toBeDefined();
    expect((await readJetStreamStreamSummary(nats, lzStream)).messages).toBe(0);

    // Non-confirmed zero firstAdmissionMs on fenced delivery still fails closed without writing or ACKing.
    const pendingZeroEvent = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 24_000,
      label: 'pending_zero_fenced',
    });
    await lzSink.append(makeEnvelope([pendingZeroEvent], dbNowMs), {
      msgId: createHash('sha256').update(`${suffix}:pz:1`).digest('hex'),
      submissionId: 'a'.repeat(64),
      admittedAt: dbNowMs,
    });
    const pendingZeroProcessor = new EventProcessor(
      writer,
      () => dbNowMs,
      undefined,
      undefined,
      {
        resolveAndVerify: async () => [
          {
            projectId,
            environment,
            eventId: pendingZeroEvent.id,
            firstAdmissionMs: 0,
            epoch: 1,
            digestKeyVersion: 1,
            state: 'pending',
            tombstone: false,
            tombstoneMs: null,
            hasActiveLink: true,
          },
        ],
      },
      retentionPolicy,
    );
    await expect(
      new ProcessorWorker(lzSource, pendingZeroProcessor, 1_000).runOnce(5_000),
    ).rejects.toMatchObject({
      code: 'missing_admission_metadata',
    });
    expect(await queryClickHouseRawRows([pendingZeroEvent.id])).toHaveLength(0);
    expect((await readJetStreamStreamSummary(nats, lzStream)).messages).toBe(1);

    // Item 1 (P1): Missing Spectro-Admitted-At header (NATS headers.get returns '')
    // produces undefined and fails closed under active retention, distinct from explicit '0'.
    const hdrStream = `SPECTRO_PR7HDR_${suffix.toUpperCase()}`;
    const hdrSubject = `spectro.pr7hdr.${suffix}`;
    const hdrConsumer = `pr7hdr-proc-${suffix}`;
    CREATED_STREAMS.push(hdrStream);
    await ensureJetStreamPipeline(nats, {
      streamName: hdrStream,
      subject: hdrSubject,
      consumerName: hdrConsumer,
    });
    const hdrSource = await JetStreamAdmissionSource.create(nats, {
      streamName: hdrStream,
      consumerName: hdrConsumer,
    });
    const missingHeaderEvent = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 25_000,
      label: 'missing_admitted_at_header',
    });
    const missingHeaderEnv = makeEnvelope([missingHeaderEvent], dbNowMs);
    const missingHeaders = natsHeaders();
    missingHeaders.set(ENVELOPE_ID_HEADER, createEnvelopeId(missingHeaderEnv));
    const missingAck = await nats.request(hdrSubject, encodeEnvelope(missingHeaderEnv), {
      headers: missingHeaders,
      timeout: 5_000,
    });
    expect(JSON.parse(missingAck.string())).toMatchObject({ stream: hdrStream });
    const hdrWorker = new ProcessorWorker(
      hdrSource,
      new EventProcessor(writer, () => dbNowMs, undefined, undefined, undefined, retentionPolicy),
      1_000,
    );
    await expect(hdrWorker.runOnce(5_000)).rejects.toMatchObject({
      name: 'RetentionPolicyError',
      code: 'missing_admission_metadata',
    });
    expect(await queryClickHouseRawRows([missingHeaderEvent.id])).toHaveLength(0);
    expect((await readJetStreamStreamSummary(nats, hdrStream)).messages).toBe(1);
    await deleteJetStreamStream(nats, hdrStream).catch(() => undefined);

    // Contrast with explicit Spectro-Admitted-At: '0' under unexpired cutover -> succeeds and writes 0.
    const explicitZeroStream = `SPECTRO_PR7EZ_${suffix.toUpperCase()}`;
    const explicitZeroSubject = `spectro.pr7ez.${suffix}`;
    const explicitZeroConsumer = `pr7ez-proc-${suffix}`;
    CREATED_STREAMS.push(explicitZeroStream);
    await ensureJetStreamPipeline(nats, {
      streamName: explicitZeroStream,
      subject: explicitZeroSubject,
      consumerName: explicitZeroConsumer,
    });
    const ezSource = await JetStreamAdmissionSource.create(nats, {
      streamName: explicitZeroStream,
      consumerName: explicitZeroConsumer,
    });
    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 6,
      intervalMs: INTERVAL_MS,
      cutoverMs: dbNowMs - INTERVAL_MS + 60_000,
      recoveryFloorMs: 0,
    });
    const explicitZeroEvent = makeCustomEvent({
      timestamp: BASE_EVENT_TS + 26_000,
      label: 'explicit_zero_header',
    });
    const explicitZeroEnv = makeEnvelope([explicitZeroEvent], dbNowMs);
    const ezHeaders = natsHeaders();
    ezHeaders.set(ENVELOPE_ID_HEADER, createEnvelopeId(explicitZeroEnv));
    ezHeaders.set(ADMITTED_AT_HEADER, '0');
    const ezAck = await nats.request(explicitZeroSubject, encodeEnvelope(explicitZeroEnv), {
      headers: ezHeaders,
      timeout: 5_000,
    });
    expect(JSON.parse(ezAck.string())).toMatchObject({ stream: explicitZeroStream });
    const ezWorker = new ProcessorWorker(
      ezSource,
      new EventProcessor(writer, () => dbNowMs, undefined, undefined, undefined, retentionPolicy),
      1_000,
    );
    expect(await ezWorker.runOnce(5_000)).toMatchObject({ status: 'processed', processed: 1 });
    const ezRows = await queryClickHouseRawRows([explicitZeroEvent.id]);
    expect(ezRows[0]?.admitted_at_ms).toBe('0');
    expect((await readJetStreamStreamSummary(nats, explicitZeroStream)).messages).toBe(0);
  });

  it('filters expired rows across all 10 Product API, alert, and MCP read surfaces with fresh-clock pagination and cursor anti-forgery', async () => {
    const dbNowMs = await readDbNowMs();
    const windowStart = Math.floor((dbNowMs - 120_000) / 60_000) * 60_000;
    const surfaceTs = windowStart + 30_000;
    const windowFrom = windowStart;
    const windowTo = windowStart + 60_000;
    const liveFrom = windowStart - 30_000;
    const liveTo = windowStart + 60_000;
    const sessionId = `ses_qpr7_${suffix}`;
    const expiredRelease = `expired-rel-${suffix}`;
    const liveRelease = `live-rel-${suffix}`;

    const expiredAdmitted = dbNowMs - INTERVAL_MS - 15_000;
    const testCutoverMs = expiredAdmitted - 10_000;
    const midExpireAdmitted = dbNowMs - INTERVAL_MS + 10_000;
    const liveAdmitted = dbNowMs - 30_000;

    const expiredError = makeErrorEvent({
      timestamp: surfaceTs,
      message: `Expired surface error ${suffix}`,
      sessionId,
      release: expiredRelease,
      pagePath: '/expired',
    });
    const liveError = makeErrorEvent({
      timestamp: surfaceTs + 1_000,
      message: `Live surface error ${suffix}`,
      sessionId,
      release: liveRelease,
      pagePath: '/live',
    });
    const midPageEvent = makeCustomEvent({
      timestamp: surfaceTs + 500,
      label: 'mid_page_expire',
      sessionId,
      release: liveRelease,
      pagePath: '/mid',
    });
    const expiredPerf = makePerformanceEvent({
      timestamp: surfaceTs,
      rating: 'poor',
      value: 4500,
      sessionId,
      release: expiredRelease,
      pagePath: '/expired',
    });
    const livePerf = makePerformanceEvent({
      timestamp: surfaceTs + 1_000,
      rating: 'good',
      value: 1100,
      sessionId,
      release: liveRelease,
      pagePath: '/live',
    });
    const expiredNet = makeNetworkEvent({
      timestamp: surfaceTs,
      status: 503,
      success: false,
      url: 'https://api.example.test/expired',
      sessionId,
      release: expiredRelease,
      pagePath: '/expired',
    });
    const liveNet = makeNetworkEvent({
      timestamp: surfaceTs + 1_000,
      status: 200,
      success: true,
      url: 'https://api.example.test/live',
      sessionId,
      release: liveRelease,
      pagePath: '/live',
    });

    const expiredFingerprint = createErrorFingerprint(expiredError.payload);
    const liveFingerprint = createErrorFingerprint(liveError.payload);

    await writer.append([
      makeProcessed(expiredError, expiredAdmitted, surfaceTs),
      makeProcessed(expiredPerf, expiredAdmitted, surfaceTs),
      makeProcessed(expiredNet, expiredAdmitted, surfaceTs),
      makeProcessed(midPageEvent, midExpireAdmitted, surfaceTs),
      makeProcessed(liveError, liveAdmitted, surfaceTs),
      makeProcessed(livePerf, liveAdmitted, surfaceTs),
      makeProcessed(liveNet, liveAdmitted, surfaceTs),
    ]);

    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 7,
      intervalMs: INTERVAL_MS,
      cutoverMs: testCutoverMs,
      recoveryFloorMs: 0,
    });
    virtualClock = expiredAdmitted + INTERVAL_MS + 1;

    const baseQs = new URLSearchParams({
      environment,
      from: String(windowFrom),
      to: String(windowTo),
    });

    // 1. Event explorer & 2. Session drill-down & 3. Issues / occurrences
    const eventsRes = await apiGet(`/v1/projects/${projectId}/events?${baseQs.toString()}`);
    expect(eventsRes.status).toBe(200);
    const eventIds = (eventsRes.body as { data: { event: { id: string } }[] }).data.map(
      (i) => i.event.id,
    );
    expect(eventIds).toEqual(
      expect.arrayContaining([liveError.id, livePerf.id, liveNet.id, midPageEvent.id]),
    );
    expect(eventIds).not.toContain(expiredError.id);

    const sessionRes = await apiGet(
      `/v1/projects/${projectId}/events?${baseQs.toString()}&sessionId=${sessionId}`,
    );
    expect(sessionRes.status).toBe(200);
    expect(
      (sessionRes.body as { data: { event: { id: string } }[] }).data.map((i) => i.event.id),
    ).not.toContain(expiredError.id);

    const issuesRes = await apiGet(`/v1/projects/${projectId}/issues?${baseQs.toString()}`);
    expect(issuesRes.status).toBe(200);
    const fingerprints = (issuesRes.body as { data: { fingerprint: string }[] }).data.map(
      (i) => i.fingerprint,
    );
    expect(fingerprints).toContain(liveFingerprint);
    expect(fingerprints).not.toContain(expiredFingerprint);

    const expiredOccRes = await apiGet(
      `/v1/projects/${projectId}/events?${baseQs.toString()}&fingerprint=${expiredFingerprint}`,
    );
    expect(expiredOccRes.status).toBe(200);
    expect((expiredOccRes.body as { data: unknown[] }).data).toHaveLength(0);

    // 4. Performance & 5. Network & 6. Releases & 7. Live
    const perfRes = await apiGet(`/v1/projects/${projectId}/performance?${baseQs.toString()}`);
    expect(perfRes.status).toBe(200);
    expect((perfRes.body as { data: { pagePath?: string }[] }).data.map((g) => g.pagePath)).toEqual(
      ['/live'],
    );

    const netRes = await apiGet(`/v1/projects/${projectId}/network?${baseQs.toString()}`);
    expect(netRes.status).toBe(200);
    expect((netRes.body as { data: { url: string }[] }).data.map((g) => g.url)).toEqual([
      'https://api.example.test/live',
    ]);

    const relRes = await apiGet(`/v1/projects/${projectId}/releases?${baseQs.toString()}`);
    expect(relRes.status).toBe(200);
    expect((relRes.body as { data: { release: string }[] }).data.map((r) => r.release)).toEqual([
      liveRelease,
    ]);

    const liveRes = await apiGet(
      `/v1/projects/${projectId}/live?environment=${environment}&from=${String(liveFrom)}&to=${String(liveTo)}`,
    );
    expect(liveRes.status).toBe(200);
    const liveIds = (liveRes.body as { data: { event: { id: string } }[] }).data.map(
      (i) => i.event.id,
    );
    expect(liveIds).toContain(liveError.id);
    expect(liveIds).not.toContain(expiredError.id);

    // 8. All 4 time-series endpoints (including groupBy=type and groupBy=release)
    type TsBody = {
      buckets: Record<string, number>[];
      series?: { key: string; totalCount: number }[];
    };
    const evTypeTs = await apiGet(
      `/v1/projects/${projectId}/events/timeseries?${baseQs.toString()}&groupBy=type`,
    );
    expect(evTypeTs.status).toBe(200);
    expect((evTypeTs.body as TsBody).buckets.length).toBeGreaterThan(0);

    const evRelTs = await apiGet(
      `/v1/projects/${projectId}/events/timeseries?${baseQs.toString()}&groupBy=release`,
    );
    expect(evRelTs.status).toBe(200);
    expect((evRelTs.body as TsBody).series?.map((s) => s.key)).toEqual([liveRelease]);

    const issuesTs = await apiGet(
      `/v1/projects/${projectId}/issues/timeseries?${baseQs.toString()}`,
    );
    expect(issuesTs.status).toBe(200);
    expect(
      (issuesTs.body as TsBody).buckets.reduce((acc, b) => acc + (b.occurrenceCount ?? 0), 0),
    ).toBe(1);

    const perfTs = await apiGet(
      `/v1/projects/${projectId}/performance/timeseries?${baseQs.toString()}`,
    );
    expect(perfTs.status).toBe(200);
    expect((perfTs.body as TsBody).buckets.reduce((acc, b) => acc + (b.poorCount ?? 0), 0)).toBe(0);
    expect((perfTs.body as TsBody).buckets.reduce((acc, b) => acc + (b.goodCount ?? 0), 0)).toBe(1);

    const netTs = await apiGet(`/v1/projects/${projectId}/network/timeseries?${baseQs.toString()}`);
    expect(netTs.status).toBe(200);
    expect((netTs.body as TsBody).buckets.reduce((acc, b) => acc + (b.failureCount ?? 0), 0)).toBe(
      0,
    );
    expect((netTs.body as TsBody).buckets.reduce((acc, b) => acc + (b.requestCount ?? 0), 0)).toBe(
      1,
    );

    // 9. Alert threshold queries (all 3 metrics): expired events do NOT breach; unexpired do.
    const alerting = new PostgresAlertingStore(sql, secretBox);
    const channel = await alerting.createChannel({
      userId,
      projectId,
      environment,
      type: 'email',
      label: 'PR7 alerts',
      secret: { type: 'email', to: 'pr7@example.test' },
    });
    const errorRule = await alerting.createRule({
      userId,
      projectId,
      environment,
      type: 'threshold',
      label: 'PR7 error count',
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
    const netRule = await alerting.createRule({
      userId,
      projectId,
      environment,
      type: 'threshold',
      label: 'PR7 5xx',
      channelIds: [channel.id],
      config: {
        metric: 'http_5xx_failure_rate',
        comparison: 'gt',
        threshold: 0.4,
        minimumSamples: 1,
        windowSeconds: 60,
        cadenceSeconds: 60,
        cooldownSeconds: 300,
      },
    });
    const perfRule = await alerting.createRule({
      userId,
      projectId,
      environment,
      type: 'threshold',
      label: 'PR7 poor lcp',
      channelIds: [channel.id],
      config: {
        metric: 'web_vital_poor_ratio',
        webVital: 'lcp',
        comparison: 'gt',
        threshold: 0.4,
        minimumSamples: 1,
        windowSeconds: 60,
        cadenceSeconds: 60,
        cooldownSeconds: 300,
      },
    });
    const alertWindowEnd = Math.floor(surfaceTs / 60_000) * 60_000 + 60_000;
    const alertWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.pr7.test',
        email: { send: async () => {} },
      }),
      secrets: secretBox,
      clock: () => alertWindowEnd,
      retentionPolicy: new PostgresProcessorRetentionPolicyRepository(processorSql),
    });
    // Server clock is alertWindowEnd (< expired deadline), so push recovery floor past expiredAdmitted.
    await sql`
      UPDATE quota.retention_state
      SET policy_revision = 8, recovery_floor_ms = ${expiredAdmitted + INTERVAL_MS + 1}
      WHERE singleton
    `;
    expect(await alertWorker.evaluateThresholds()).toEqual({ evaluated: 3, evaluationErrors: 0 });
    const queuedAlerts = await sql<{ readonly rule_id: string }[]>`
      SELECT rule_id FROM alert_deliveries
      WHERE project_id = ${projectId} AND rule_id IN ${sql([errorRule.id, netRule.id, perfRule.id])}
    `;
    // Only liveError breaches error_count; expired 5xx and expired poor LCP must NOT fire!
    expect(queuedAlerts.map((r) => r.rule_id)).toEqual([errorRule.id]);

    // 10. Real MCP calls backed by live Product API.
    const mcpEnv = {
      SPECTRO_API_ORIGIN: apiUrl,
      SPECTRO_API_TOKEN: readToken,
      SPECTRO_CONSOLE_ORIGIN: 'https://console.pr7.test',
    };
    const mcpScope = { projectId, environment, from: windowFrom, to: windowTo };
    const mcpIssues = await executeTool('list_issues', mcpScope, { env: mcpEnv });
    expect((mcpIssues.issues as { fingerprint: string }[]).map((i) => i.fingerprint)).toEqual([
      liveFingerprint,
    ]);
    const mcpEvidence = await executeTool(
      'get_issue_evidence',
      { ...mcpScope, fingerprint: expiredFingerprint },
      { env: mcpEnv },
    );
    expect(mcpEvidence.evidenceFound).toBe(false);
    const mcpTimeline = await executeTool(
      'get_session_timeline',
      { ...mcpScope, sessionId, limit: 20 },
      { env: mcpEnv },
    );
    expect((mcpTimeline.events as { eventId: string }[]).map((e) => e.eventId)).not.toContain(
      expiredError.id,
    );
    const mcpReleases = await executeTool(
      'get_release_health',
      { ...mcpScope, releases: [expiredRelease, liveRelease] },
      { env: mcpEnv },
    );
    expect(mcpReleases.releases).toMatchObject([
      { requestedRelease: expiredRelease, status: 'not_found_in_window' },
      { requestedRelease: liveRelease, status: 'found' },
    ]);
    const mcpPerf = await executeTool('list_performance_groups', mcpScope, { env: mcpEnv });
    expect((mcpPerf.groups as { pagePath?: string }[]).map((g) => g.pagePath)).toEqual(['/live']);
    const mcpNet = await executeTool('list_network_groups', mcpScope, { env: mcpEnv });
    expect((mcpNet.groups as { url: string }[]).map((g) => g.url)).toEqual([
      'https://api.example.test/live',
    ]);

    // Mid-pagination expiry: page 1 sees liveError (ts+1000); advance clock so midPageEvent (ts+500) expires before page 2!
    const page1Res = await apiGet(`/v1/projects/${projectId}/events?${baseQs.toString()}&limit=1`);
    expect(page1Res.status).toBe(200);
    const page1 = page1Res.body as { data: { event: { id: string } }[]; nextCursor?: string };
    expect(page1.data).toHaveLength(1);
    expect(page1.nextCursor).toBeDefined();
    virtualClock = midExpireAdmitted + INTERVAL_MS;
    const page2Res = await apiGet(
      `/v1/projects/${projectId}/events?${baseQs.toString()}&limit=10&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2Res.status).toBe(200);
    const page2Ids = (page2Res.body as { data: { event: { id: string } }[] }).data.map(
      (i) => i.event.id,
    );
    expect(page2Ids).not.toContain(midPageEvent.id);
    expect(page2Ids).not.toContain(page1.data[0]?.event.id);

    // Forged past/future cursor metadata rejected with 400.
    const forgedCursor = encodeRaw({
      timestamp: surfaceTs + 1_000,
      eventId: liveError.id,
      asOf: 0,
      trustedNowMs: 0,
      recoveryFloorMs: 0,
    });
    const forgedRes = await apiGet(
      `/v1/projects/${projectId}/events?${baseQs.toString()}&cursor=${encodeURIComponent(forgedCursor)}`,
    );
    expect(forgedRes.status).toBe(400);
    expect(forgedRes.body).toMatchObject({ error: { code: 'invalid_query' } });

    // Misconfigured state while active fails closed (503) without querying or exposing expired rows.
    await sql`UPDATE quota.retention_state SET mode = 'off' WHERE singleton`;
    const misconfigRes = await apiGet(`/v1/projects/${projectId}/events?${baseQs.toString()}`);
    expect(misconfigRes.status).toBe(503);
    expect(misconfigRes.body).toMatchObject({ error: { code: 'query_unavailable' } });

    // Alert worker also fails closed without advancing watermark.
    const [beforeWatermark] = await sql<{ readonly last_evaluated_window_end: Date | null }[]>`
      SELECT last_evaluated_window_end FROM alert_rules WHERE id = ${errorRule.id}
    `;
    const failAlertWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.pr7.test',
        email: { send: async () => {} },
      }),
      secrets: secretBox,
      clock: () => alertWindowEnd + 120_000,
      retentionPolicy: new PostgresProcessorRetentionPolicyRepository(processorSql),
    });
    expect(await failAlertWorker.evaluateThresholds()).toMatchObject({
      evaluated: 0,
      evaluationErrors: 3,
    });
    const [afterWatermark] = await sql<{ readonly last_evaluated_window_end: Date | null }[]>`
      SELECT last_evaluated_window_end FROM alert_rules WHERE id = ${errorRule.id}
    `;
    expect(afterWatermark?.last_evaluated_window_end?.getTime()).toBe(
      beforeWatermark?.last_evaluated_window_end?.getTime(),
    );
  });

  it('prevents duplicate groups across aggregate pagination when a group newest event expires (P2-6)', async () => {
    const p26Ts = CUTOVER_MS + 45 * 60_000;
    const p26From = p26Ts - 10_000;
    const p26To = p26Ts + 10_000;
    const soonExpiringAdmitted = CUTOVER_MS + 1_000_000;
    const survivingAdmitted = CUTOVER_MS + 2_000_000;

    // Seed two distinct issue groups, picking whichever fingerprint sorts higher as Group 1.
    const issueCandidateA = makeErrorEvent({
      timestamp: p26Ts + 2_000,
      message: `P26 issue alpha ${suffix}`,
      release: `z-rel-p26-${suffix}`,
      pagePath: '/z-p26',
    });
    const issueCandidateB = makeErrorEvent({
      timestamp: p26Ts + 1_000,
      message: `P26 issue beta ${suffix}`,
      release: `a-rel-p26-${suffix}`,
      pagePath: '/a-p26',
    });
    const fpA = createErrorFingerprint(issueCandidateA.payload);
    const fpB = createErrorFingerprint(issueCandidateB.payload);
    const [highMsg, lowMsg, highFp, lowFp] =
      fpA > fpB
        ? [issueCandidateA.payload.message, issueCandidateB.payload.message, fpA, fpB]
        : [issueCandidateB.payload.message, issueCandidateA.payload.message, fpB, fpA];

    const issueHighNew = makeErrorEvent({
      timestamp: p26Ts + 3_000,
      message: highMsg,
      release: `z-rel-p26-${suffix}`,
      pagePath: '/z-p26',
    });
    const issueHighOld = makeErrorEvent({
      timestamp: p26Ts - 1_000,
      message: highMsg,
      release: `z-rel-p26-${suffix}`,
      pagePath: '/z-p26',
    });
    const issueLow = makeErrorEvent({
      timestamp: p26Ts + 2_000,
      message: lowMsg,
      release: `a-rel-p26-${suffix}`,
      pagePath: '/a-p26',
    });

    const perfHighNew = makePerformanceEvent({
      timestamp: p26Ts + 3_000,
      rating: 'good',
      value: 0.25,
      unit: 'score',
      pagePath: '/z-p26',
      release: `z-rel-p26-${suffix}`,
    });
    const perfHighOld = makePerformanceEvent({
      timestamp: p26Ts - 1_000,
      rating: 'good',
      value: 0.15,
      unit: 'score',
      pagePath: '/z-p26',
      release: `z-rel-p26-${suffix}`,
    });
    const perfMsHigh = makePerformanceEvent({
      timestamp: p26Ts + 2_000,
      rating: 'good',
      value: 950,
      unit: 'ms',
      pagePath: '/z-p26',
      release: `z-rel-p26-${suffix}`,
    });
    const perfLow = makePerformanceEvent({
      timestamp: p26Ts + 2_000,
      rating: 'good',
      value: 1000,
      unit: 'ms',
      pagePath: '/a-p26',
      release: `a-rel-p26-${suffix}`,
    });

    const netHighNew = makeNetworkEvent({
      timestamp: p26Ts + 3_000,
      status: 200,
      success: true,
      url: 'https://api.example.test/z-p26',
      pagePath: '/p26',
      release: `z-rel-p26-${suffix}`,
    });
    const netHighOld = makeNetworkEvent({
      timestamp: p26Ts - 1_000,
      status: 200,
      success: true,
      url: 'https://api.example.test/z-p26',
      pagePath: '/p26',
      release: `z-rel-p26-${suffix}`,
    });
    const netLow = makeNetworkEvent({
      timestamp: p26Ts + 2_000,
      status: 200,
      success: true,
      url: 'https://api.example.test/a-p26',
      pagePath: '/p26',
      release: `a-rel-p26-${suffix}`,
    });

    await writer.append([
      makeProcessed(issueHighNew, soonExpiringAdmitted, p26Ts),
      makeProcessed(issueHighOld, survivingAdmitted, p26Ts),
      makeProcessed(issueLow, survivingAdmitted, p26Ts),
      makeProcessed(perfHighNew, soonExpiringAdmitted, p26Ts),
      makeProcessed(perfHighOld, survivingAdmitted, p26Ts),
      makeProcessed(perfMsHigh, survivingAdmitted, p26Ts),
      makeProcessed(perfLow, survivingAdmitted, p26Ts),
      makeProcessed(netHighNew, soonExpiringAdmitted, p26Ts),
      makeProcessed(netHighOld, survivingAdmitted, p26Ts),
      makeProcessed(netLow, survivingAdmitted, p26Ts),
    ]);

    // Previous test raised recovery_floor_ms; reset cleanly to isolate P2-6 pagination test.
    await resetRetentionDefaults();
    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 8,
      intervalMs: INTERVAL_MS,
      cutoverMs: CUTOVER_MS,
      recoveryFloorMs: 0,
    });

    const qs = new URLSearchParams({
      environment,
      from: String(p26From),
      to: String(p26To),
      limit: '1',
    });

    // Fetch page 1 while soonExpiringAdmitted is still alive.
    virtualClock = soonExpiringAdmitted + INTERVAL_MS - 1;
    const iss1 = await apiGet(`/v1/projects/${projectId}/issues?${qs.toString()}`);
    const prf1 = await apiGet(`/v1/projects/${projectId}/performance?${qs.toString()}`);
    const net1 = await apiGet(`/v1/projects/${projectId}/network?${qs.toString()}`);
    const rel1 = await apiGet(`/v1/projects/${projectId}/releases?${qs.toString()}`);
    expect(iss1.status).toBe(200);
    expect(prf1.status).toBe(200);
    expect(net1.status).toBe(200);
    expect(rel1.status).toBe(200);

    const issBody1 = iss1.body as { data: { fingerprint: string }[]; nextCursor?: string };
    const prfBody1 = prf1.body as {
      data: { unit: string; pagePath?: string }[];
      nextCursor?: string;
    };
    const netBody1 = net1.body as { data: { url: string }[]; nextCursor?: string };
    const relBody1 = rel1.body as { data: { release: string }[]; nextCursor?: string };

    expect(issBody1.data.map((r) => r.fingerprint)).toEqual([highFp]);
    expect(prfBody1.data.map((r) => ({ unit: r.unit, pagePath: r.pagePath }))).toEqual([
      { unit: 'score', pagePath: '/z-p26' },
    ]);
    expect(netBody1.data.map((r) => r.url)).toEqual(['https://api.example.test/z-p26']);
    expect(relBody1.data.map((r) => r.release)).toEqual([`z-rel-p26-${suffix}`]);

    // Expire Group 1's newest event between page 1 and page 2 while its older event survives.
    virtualClock = soonExpiringAdmitted + INTERVAL_MS;
    const page2Qs = (cursor: string | undefined, limit = '10'): string => {
      const next = new URLSearchParams({
        environment,
        from: String(p26From),
        to: String(p26To),
        limit,
        cursor: cursor ?? '',
      });
      return next.toString();
    };
    const iss2 = await apiGet(`/v1/projects/${projectId}/issues?${page2Qs(issBody1.nextCursor)}`);
    const prf2 = await apiGet(
      `/v1/projects/${projectId}/performance?${page2Qs(prfBody1.nextCursor, '1')}`,
    );
    const prfBody2 = prf2.body as {
      data: { unit: string; pagePath?: string }[];
      nextCursor?: string;
    };
    const prf3 = await apiGet(
      `/v1/projects/${projectId}/performance?${page2Qs(prfBody2.nextCursor, '10')}`,
    );
    const net2 = await apiGet(`/v1/projects/${projectId}/network?${page2Qs(netBody1.nextCursor)}`);
    const rel2 = await apiGet(`/v1/projects/${projectId}/releases?${page2Qs(relBody1.nextCursor)}`);
    expect(
      (iss2.body as { data: { fingerprint: string }[] }).data.map((r) => r.fingerprint),
    ).toEqual([lowFp]);
    expect(prfBody2.data.map((r) => ({ unit: r.unit, pagePath: r.pagePath }))).toEqual([
      { unit: 'ms', pagePath: '/z-p26' },
    ]);
    expect(
      (prf3.body as { data: { unit: string; pagePath?: string }[] }).data.map((r) => ({
        unit: r.unit,
        pagePath: r.pagePath,
      })),
    ).toEqual([{ unit: 'ms', pagePath: '/a-p26' }]);
    expect((net2.body as { data: { url: string }[] }).data.map((r) => r.url)).toEqual([
      'https://api.example.test/a-p26',
    ]);
    expect((rel2.body as { data: { release: string }[] }).data.map((r) => r.release)).toEqual([
      `a-rel-p26-${suffix}`,
    ]);
  });

  it('enforces coverage gate, real JetStream restore replay, managed S3 floor, and clock-skew gate (P1-1, P1-4, P1-5)', async () => {
    const dbNowMs = await readDbNowMs();
    const restoreTs = Math.floor((CUTOVER_MS + 60 * 60_000) / 60_000) * 60_000;
    const restoreStream = `SPECTRO_PR7R_${suffix.toUpperCase()}`;
    const restoreSubject = `spectro.pr7r.${suffix}`;
    const restoreConsumer = `pr7r-proc-${suffix}`;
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

    const expiredCohortEvent = makeCustomEvent({
      timestamp: restoreTs,
      label: 'restored_expired_cohort',
    });
    const controlLiveEvent = makeCustomEvent({
      timestamp: restoreTs + 1_000,
      label: 'restored_control_live',
    });
    const unindexedEvent = makeCustomEvent({ timestamp: restoreTs, label: 'unindexed_replay' });
    const reserverRepo = new PostgresQuotaAdmissionRepository(reserverSql);
    const reserveAndBackdate = async (
      evt: SpectroEvent,
      firstAdmissionMs: number,
      seq: number,
    ): Promise<string> => {
      const env = makeEnvelope([evt], dbNowMs);
      const id = await createQuotaSubmissionIdentity(custody, {
        projectId,
        environment,
        envelope: env,
      });
      const res = await reserverRepo.reserve({
        writeKeyId,
        projectId,
        environment,
        submissionId: id.submissionId,
        canonicalBytes: id.canonicalBytes,
        eventIds: id.eventIds,
        batchDigests: id.batchDigests,
        eventDigests: id.eventDigests,
        leaseMs: 60_000,
      });
      if (res.status !== 'reserved') throw new Error(`Expected reserved, got ${res.status}`);
      await reserverRepo.finishAttempt({
        cycleId: res.cycleId,
        fence: res.fence,
        attemptToken: res.attemptToken,
        outcome: 'ack',
        brokerAck: { stream: restoreStream, sequence: seq, duplicate: false },
      });
      await sql`
        UPDATE quota.event_admission_index
        SET first_admission_ms = ${firstAdmissionMs}
        WHERE project_id = ${projectId} AND environment = ${environment} AND event_id = ${evt.id}
      `;
      return id.submissionId;
    };

    const restoreCutoverMs = dbNowMs - INTERVAL_MS - 120_000;
    const expiredCohortAdmitted = restoreCutoverMs + 20_000;
    const controlLiveAdmitted = dbNowMs - 10_000;
    const expiredSubId = await reserveAndBackdate(expiredCohortEvent, expiredCohortAdmitted, 1);
    const controlSubId = await reserveAndBackdate(controlLiveEvent, controlLiveAdmitted, 2);

    const backupCutoffFloor = expiredCohortAdmitted + INTERVAL_MS + 1;

    // Seed an alert rule so AlertDeliveryWorker watermark safety is tested too.
    const alerting = new PostgresAlertingStore(sql, secretBox);
    const ch = await alerting.createChannel({
      userId,
      projectId,
      environment,
      type: 'email',
      label: 'PR7 restore alert',
      secret: { type: 'email', to: 'restore@example.test' },
    });
    const rule = await alerting.createRule({
      userId,
      projectId,
      environment,
      type: 'threshold',
      label: 'PR7 restore rule',
      channelIds: [ch.id],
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
    const readWatermark = async (): Promise<number | undefined> => {
      const [row] = await sql<{ readonly last_evaluated_window_end: Date | null }[]>`
        SELECT last_evaluated_window_end FROM alert_rules WHERE id = ${rule.id}
      `;
      return row?.last_evaluated_window_end?.getTime();
    };
    const qs = new URLSearchParams({
      environment,
      from: String(restoreTs - 10_000),
      to: String(restoreTs + 10_000),
    });

    // P1-4a: Incomplete coverage (coverage_verified = false) fails closed on API, Processor, and AlertWorker.
    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 9,
      intervalMs: INTERVAL_MS,
      cutoverMs: restoreCutoverMs,
      recoveryFloorMs: backupCutoffFloor,
      coverageVerified: false,
    });
    const unverifiedApi = await apiGet(`/v1/projects/${projectId}/events?${qs.toString()}`);
    expect(unverifiedApi.status).toBe(503);
    expect(unverifiedApi.body).toMatchObject({ error: { code: 'query_unavailable' } });

    const eventAdmission = new PostgresEventAdmissionRepository(processorSql, custody);
    const plainProcRetention = new PostgresProcessorRetentionPolicyRepository(processorSql);
    const unverifiedProcessor = new EventProcessor(
      writer,
      () => dbNowMs,
      undefined,
      undefined,
      eventAdmission,
      plainProcRetention,
    );
    await rSink.append(makeEnvelope([controlLiveEvent], dbNowMs), {
      msgId: controlSubId,
      submissionId: controlSubId,
      admittedAt: dbNowMs,
    });
    await expect(
      new ProcessorWorker(rSource, unverifiedProcessor, 1_000).runOnce(5_000),
    ).rejects.toMatchObject({ code: 'coverage_unverified' });
    expect(await queryClickHouseRawRows([controlLiveEvent.id])).toHaveLength(0);
    expect((await readJetStreamStreamSummary(nats, restoreStream)).messages).toBe(1);

    const wmBefore = await readWatermark();
    const pendingDeliveryId = `dlv_qpr7_${suffix}`;
    const deliveryWindowEnd = new Date(Math.floor(dbNowMs / 60_000) * 60_000);
    const deliveryWindowStart = new Date(deliveryWindowEnd.getTime() - 60_000);
    await sql`
      INSERT INTO alert_deliveries (
        id, organization_id, project_id, environment, rule_id, rule_revision, channel_id,
        idempotency_key, rule_type, window_start, window_end, payload_json, state, next_attempt_at
      ) VALUES (
        ${pendingDeliveryId}, ${orgId}, ${projectId}, ${environment}, ${rule.id}, 1, ${ch.id},
        ${`qpr7-restore-pending-${suffix}`}, 'threshold', ${deliveryWindowStart}, ${deliveryWindowEnd},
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
    let emailSendCount = 0;
    const unverifiedAlertWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.pr7.test',
        email: {
          send: async () => {
            emailSendCount += 1;
          },
        },
      }),
      secrets: secretBox,
      clock: () => dbNowMs,
      retentionPolicy: plainProcRetention,
    });
    await expect(unverifiedAlertWorker.runOnce()).rejects.toMatchObject({
      code: 'coverage_unverified',
    });
    expect(emailSendCount).toBe(0);
    const [pendingRow] = await sql<{ readonly state: string }[]>`
      SELECT state FROM alert_deliveries WHERE id = ${pendingDeliveryId}
    `;
    expect(pendingRow?.state).toBe('queued');
    expect(await unverifiedAlertWorker.evaluateThresholds()).toMatchObject({
      evaluated: 0,
    });
    expect(await readWatermark()).toBe(wmBefore);

    // P1-4b: Complete coverage (coverage_verified = true) + real non-empty JetStream replay.
    await setRetentionState({
      switchMode: 'logical',
      stateMode: 'logical',
      policyRevision: 10,
      intervalMs: INTERVAL_MS,
      cutoverMs: restoreCutoverMs,
      recoveryFloorMs: backupCutoffFloor,
      coverageVerified: true,
    });
    const rWorker = new ProcessorWorker(rSource, unverifiedProcessor, 1_000);
    // Replay controlLiveEvent (already queued) -> processed, written, ACKed.
    expect(await rWorker.runOnce(5_000)).toMatchObject({ status: 'processed', processed: 1 });
    // Replay expiredCohortEvent -> skipped before ClickHouse append, ACKed, never resurrected.
    await rSink.append(makeEnvelope([expiredCohortEvent], dbNowMs), {
      msgId: expiredSubId,
      submissionId: expiredSubId,
      admittedAt: dbNowMs,
    });
    expect(await rWorker.runOnce(5_000)).toMatchObject({
      status: 'processed',
      processed: 0,
      expiredSkipped: 1,
    });
    expect(await queryClickHouseRawRows([expiredCohortEvent.id])).toHaveLength(0);
    expect((await readJetStreamStreamSummary(nats, restoreStream)).messages).toBe(0);

    // API server clock lagging behind recovery_floor_ms still hides expiredCohortEvent and serves controlLiveEvent.
    await writer.append([makeProcessed(expiredCohortEvent, expiredCohortAdmitted, restoreTs)]);
    virtualClock = restoreTs;
    const restoredRes = await apiGet(`/v1/projects/${projectId}/events?${qs.toString()}`);
    expect(restoredRes.status).toBe(200);
    const ids = (restoredRes.body as { data: { event: { id: string } }[] }).data.map(
      (i) => i.event.id,
    );
    expect(ids).toContain(controlLiveEvent.id);
    expect(ids).not.toContain(expiredCohortEvent.id);

    // Missing event-index coverage (unindexed replay) still fails closed.
    await expect(
      unverifiedProcessor.process(makeEnvelope([unindexedEvent], dbNowMs), {
        admittedAt: dbNowMs,
        submissionId: 'e'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'missing_record' });
    expect(await queryClickHouseRawRows([unindexedEvent.id])).toHaveLength(0);

    // P1-5: Real PostgreSQL clock_timestamp() skew startup & consumption gate.
    const liveDbNow = await readDbNowMs();
    await expect(
      verifyProcessorRetentionClockSkew(plainProcRetention, {
        maxClockSkewMs: 5_000,
        clock: () => liveDbNow + 10_000,
      }),
    ).rejects.toMatchObject({ code: 'clock_skew_exceeded' });
    await expect(
      verifyProcessorRetentionClockSkew(plainProcRetention, {
        maxClockSkewMs: 5_000,
        clock: () => liveDbNow - 120_000,
      }),
    ).resolves.toBeUndefined();

    const fastClockProcessor = new EventProcessor(
      writer,
      () => liveDbNow + 10_000,
      undefined,
      undefined,
      eventAdmission,
      plainProcRetention,
      5_000,
    );
    await expect(
      fastClockProcessor.process(makeEnvelope([controlLiveEvent], liveDbNow), {
        admittedAt: controlLiveAdmitted,
        submissionId: controlSubId,
      }),
    ).rejects.toMatchObject({ code: 'clock_skew_exceeded' });

    // Item 3 (P1): AlertDeliveryWorker blocks outbound sends and threshold evaluation when host clock is ahead.
    const skewedAlertWorker = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.pr7.test',
        email: {
          send: async () => {
            emailSendCount += 1;
          },
        },
      }),
      secrets: secretBox,
      clock: () => liveDbNow + 10_000,
      retentionPolicy: plainProcRetention,
      maxClockSkewMs: 5_000,
    });
    await expect(skewedAlertWorker.runOnce()).rejects.toMatchObject({
      code: 'clock_skew_exceeded',
    });
    expect(emailSendCount).toBe(0);
    expect((await skewedAlertWorker.evaluateThresholds()).evaluationErrors).toBeGreaterThan(0);
    expect(await readWatermark()).toBe(wmBefore);

    // P1-1: Real AwsManagedQuotaCustody (mock HTTP fetch) wired into API, Processor, and AlertWorker.
    let floorMode: number | 'outage' = 20;
    const managedCustody = createManagedQuotaCustody({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIAFAKEKEY', secretAccessKey: 'FAKESECRET' },
      currentVersion: 1,
      keyVersions: [{ version: 1, kmsKeyId: MOCK_KMS_KEY_ID, knownAnswerMacHex: MOCK_KAT_HEX }],
      s3: { bucket: 'spectro-quota-custody-qpr7-int' },
      now: () => new Date('2026-12-28T03:00:00.000Z'),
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
      writer,
      () => liveDbNow,
      undefined,
      undefined,
      undefined,
      guardedProcRepo,
    );
    const guardedAlert = new AlertDeliveryWorker({
      sql,
      clickhouse,
      gateway: new NotificationDeliveryGateway({
        publicOrigin: 'https://console.pr7.test',
        email: { send: async () => {} },
      }),
      secrets: secretBox,
      clock: () => liveDbNow,
      retentionPolicy: guardedProcRepo,
    });
    const wmGuarded = await readWatermark();

    // Case 1: DB revision below S3 floor.
    await expect(guardedApiRepo.getRetentionState()).rejects.toMatchObject({
      code: 'stale_retention_policy_floor',
    });
    await expect(
      guardedProc.process(makeEnvelope([controlLiveEvent], liveDbNow), {
        admittedAt: restoreCutoverMs - 1,
      }),
    ).rejects.toMatchObject({ code: 'stale_retention_policy_floor' });
    expect((await guardedAlert.evaluateThresholds()).evaluationErrors).toBeGreaterThan(0);
    expect(await readWatermark()).toBe(wmGuarded);

    // Case 2: External S3 unavailable.
    floorMode = 'outage';
    await expect(guardedApiRepo.getRetentionState()).rejects.toMatchObject({
      code: 'retention_unavailable',
    });
    await expect(
      guardedProc.process(makeEnvelope([controlLiveEvent], liveDbNow), {
        admittedAt: restoreCutoverMs - 1,
      }),
    ).rejects.toMatchObject({ code: 'retention_unavailable' });
    expect((await guardedAlert.evaluateThresholds()).evaluationErrors).toBeGreaterThan(0);
    expect(await readWatermark()).toBe(wmGuarded);

    // Case 3: DB rolled back to mode = 'off' below S3 floor (keep S3 floor monotonic at 20).
    floorMode = 20;
    await sql.begin(async (tx) => {
      await tx`UPDATE quota.service_switches SET retention_mode = 'off' WHERE singleton`;
      await tx`DELETE FROM quota.retention_state`;
      await tx`INSERT INTO quota.retention_state (singleton) VALUES (true)`;
    });
    await expect(guardedApiRepo.getRetentionState()).rejects.toMatchObject({
      code: 'stale_retention_policy_floor',
    });
    await expect(
      guardedProc.process(makeEnvelope([controlLiveEvent], liveDbNow), {
        admittedAt: restoreCutoverMs - 1,
      }),
    ).rejects.toMatchObject({ code: 'stale_retention_policy_floor' });
    expect((await guardedAlert.evaluateThresholds()).evaluationErrors).toBeGreaterThan(0);
    expect(await readWatermark()).toBe(wmGuarded);
  });

  it('evaluates overflow-free UInt64 logical-expiry predicate identically in live ClickHouse (P2-7)', async () => {
    const cases = [
      {
        label: 'uint64_near_max_unexpired',
        admittedAt: '18446744073709551610',
        cutover: '18446744073709551600',
        interval: '1000',
        trustedNow: '18446744073709551615',
        expectedKeep: 1,
      },
      {
        label: 'uint64_near_max_exact_expired',
        admittedAt: '18446744073709550615',
        cutover: '18446744073709550600',
        interval: '1000',
        trustedNow: '18446744073709551615',
        expectedKeep: 0,
      },
      {
        label: 'uint64_max_interval_max_unexpired',
        admittedAt: '1',
        cutover: '1',
        interval: '18446744073709551615',
        trustedNow: '18446744073709551615',
        expectedKeep: 1,
      },
      {
        label: 'uint64_max_interval_max_expired',
        admittedAt: '0',
        cutover: '0',
        interval: '18446744073709551615',
        trustedNow: '18446744073709551615',
        expectedKeep: 0,
      },
      {
        label: 'max_safe_int_unexpired',
        admittedAt: '9007199254740990',
        cutover: '9007199254740900',
        interval: '1000',
        trustedNow: '9007199254740991',
        expectedKeep: 1,
      },
      {
        label: 'max_safe_int_expired',
        admittedAt: '9007199254739991',
        cutover: '9007199254739900',
        interval: '1000',
        trustedNow: '9007199254740991',
        expectedKeep: 0,
      },
      {
        label: 'trusted_now_lt_interval',
        admittedAt: '0',
        cutover: '50',
        interval: '1000',
        trustedNow: '100',
        expectedKeep: 1,
      },
    ] as const;

    for (const c of cases) {
      // oxlint-disable-next-line no-await-in-loop -- isolate each UInt64 boundary query sequentially.
      const res = await clickhouse.query({
        query: `
          SELECT toUInt8(${CLICKHOUSE_LOGICAL_EXPIRY_PREDICATE}) AS keep
          FROM (SELECT toUInt64({admittedAt:String}) AS admitted_at_ms)
        `,
        query_params: {
          admittedAt: c.admittedAt,
          retentionLegacyCutoverMs: c.cutover,
          retentionIntervalMs: c.interval,
          retentionTrustedNowMs: c.trustedNow,
        },
        format: 'JSONEachRow',
      });
      // oxlint-disable-next-line no-await-in-loop -- parse each boundary response.
      const rows = (await res.json()) as { keep: number }[];
      expect(rows[0]?.keep).toBe(c.expectedKeep);
    }

    // Cross-check safe-integer cases directly against TypeScript isLogicallyExpired.
    expect(
      isLogicallyExpired(
        9_007_199_254_740_990,
        { retentionIntervalMs: 1_000, legacyCutoverMs: 9_007_199_254_740_900 },
        9_007_199_254_740_991,
      ),
    ).toBe(false);
    expect(
      isLogicallyExpired(
        9_007_199_254_739_991,
        { retentionIntervalMs: 1_000, legacyCutoverMs: 9_007_199_254_739_900 },
        9_007_199_254_740_991,
      ),
    ).toBe(true);
    expect(isLogicallyExpired(0, { retentionIntervalMs: 1_000, legacyCutoverMs: 50 }, 100)).toBe(
      false,
    );
  });
});
