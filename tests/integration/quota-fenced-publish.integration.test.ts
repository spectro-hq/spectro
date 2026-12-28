import { createHash, randomUUID } from 'node:crypto';

import { createClient } from '@clickhouse/client';
import { connect, type NatsConnection } from '@nats-io/transport-node';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FencedQuotaAdmissionCoordinator,
  PostgresQuotaAdmissionRepository,
  PostgresQuotaOperatorReleaseRepository,
  PostgresQuotaReconciliationRepository,
  QuotaReconciliationWorker,
  createIngestApp,
  type QuotaReservationRequest,
} from '@spectro/ingest';
import {
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  LocalTestQuotaCustody,
  createEnvelopeId,
  createQuotaSubmissionIdentity,
  deleteJetStreamStream,
  encodeEventDigestBytes,
  ensureJetStreamPipeline,
  findJetStreamSubmissionEvidence,
  readJetStreamStoredMessageSummary,
  readJetStreamStreamSummary,
  type FencedAdmissionPublisher,
} from '@spectro/pipeline';
import {
  ClickHouseProcessedEventWriter,
  EventAdmissionLookupUnavailableError,
  EventProcessor,
  PostgresEventAdmissionRepository,
  PostgresIssueOccurrenceObserver,
  ProcessorWorker,
  createErrorFingerprint,
} from '@spectro/processor';
import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  type Envelope,
  type SpectroEvent,
} from '@spectro/protocol';

const enabled = process.env.SPECTRO_INTEGRATION === '1';
const suite = enabled ? describe : describe.skip;

const POSTGRES_URL =
  process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro';
const sql = postgres(POSTGRES_URL, { max: 12 });
const clickhouse = createClient({
  url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
  username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
  password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
  database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
});

const reservationRepo = new PostgresQuotaAdmissionRepository(sql);
const reconciliationRepo = new PostgresQuotaReconciliationRepository(sql);
const operatorReleaseRepo = new PostgresQuotaOperatorReleaseRepository(sql);
const observer = new PostgresIssueOccurrenceObserver(sql, 300_000);
const clickhouseWriter = new ClickHouseProcessedEventWriter(clickhouse);

const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
const userId = `usr_qf3_${suffix}`;
const organizationIds: string[] = [];
const projectIds: string[] = [];
const createdStreams: string[] = [];

const DIGEST_KEYS = new Map<number, Buffer>([
  [1, Buffer.from('quota-pr3-integration-test-key-v1-0123456789')],
  [2, Buffer.from('quota-pr3-integration-test-key-v2-9876543210')],
]);
const custodyV1 = LocalTestQuotaCustody.create({ currentVersion: 1, keys: DIGEST_KEYS });
const custodyV2 = LocalTestQuotaCustody.create({ currentVersion: 2, keys: DIGEST_KEYS });
const custodyOnlyV2 = LocalTestQuotaCustody.create({
  currentVersion: 2,
  keys: new Map([[2, DIGEST_KEYS.get(2)!]]),
});

let nats: NatsConnection;
let nextEventNumber = 1;

function nextEventId(): string {
  const id = `019d0000-0000-7000-8000-${nextEventNumber.toString(16).padStart(12, '0')}`;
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
    // oxlint-disable-next-line no-await-in-loop -- poll pg_stat_activity sequentially until blocked.
    const [row] = await sql<{ readonly waiting: boolean }[]>`
      SELECT EXISTS (
        SELECT 1
        FROM pg_stat_activity
        WHERE wait_event_type = 'Lock'
          AND ${blockerPid}::int = ANY(pg_blocking_pids(pid))
      ) AS waiting
    `;
    if (row?.waiting) return;
    // oxlint-disable-next-line no-await-in-loop -- short backoff while waiter enters lock wait.
    await sleep(10);
  }
  throw new Error(`Timed out waiting for a backend blocked on PID ${String(blockerPid)}`);
}

function makeCustomEvent(
  id: string,
  projectId: string,
  environment: string,
  label: string,
  timestamp: number = Date.now(),
): SpectroEvent<'custom'> {
  return {
    id,
    type: 'custom',
    name: 'quota_pr3_test',
    version: EVENT_VERSION,
    timestamp,
    context: {
      sdk: { name: '@spectro/integration-test', version: '0.1.0' },
      project: { id: projectId },
      environment,
    },
    payload: { properties: { label } },
  };
}

function makeErrorEvent(
  id: string,
  projectId: string,
  environment: string,
  message: string,
  timestamp: number = Date.now(),
): SpectroEvent<'error'> {
  return {
    id,
    type: 'error',
    name: 'runtime_error',
    version: EVENT_VERSION,
    timestamp,
    context: {
      sdk: { name: '@spectro/integration-test', version: '0.1.0' },
      project: { id: projectId },
      environment,
    },
    payload: {
      mechanism: 'runtime',
      name: 'TypeError',
      message,
      handled: false,
      stack: [
        {
          filename: 'https://app.example/assets/checkout.js',
          function: 'submitOrder',
          line: 42,
          column: 7,
          inApp: true,
        },
      ],
    },
  };
}

function makeEnvelope(events: readonly SpectroEvent[], sentAt: number = Date.now()): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt,
    items: events.map((payload) => ({ type: 'event' as const, payload })),
  };
}

interface Fixture {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly writeKeyId: string;
  readonly rawWriteKey: string;
}

async function createFixture(
  label: string,
  policyOverrides: {
    readonly mode?: 'off' | 'shadow' | 'enforce';
    readonly monthlyEvents?: number;
    readonly monthlyBytes?: number;
    readonly currentDigestVersion?: number;
    readonly keyEventRefill?: number;
    readonly keyByteRefill?: number;
  } = {},
): Promise<Fixture> {
  const token = `${label.replaceAll(/[^A-Za-z0-9_]/gu, '_')}_${suffix}`;
  const organizationId = `org_qf3_${token}`;
  const projectId = `prj_qf3_${token}`;
  const writeKeyId = `key_qf3_${token}`;
  const rawWriteKey = `spk_${token.padEnd(43, 'x').slice(0, 43)}`;
  const environment = 'production';
  await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, ${`QF3 ${label}`})`;
  await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${organizationId}, ${`QF3 ${label}`})`;
  await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${environment})`;
  const verifier = createHash('sha256').update(rawWriteKey, 'utf8').digest();
  await sql`
    INSERT INTO project_write_keys (
      id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
    ) VALUES (
      ${writeKeyId}, ${projectId}, ${environment}, 'PR3 fixture', ${verifier},
      'qf3_hint', ${sql.json([])}, ${userId}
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
      ${projectId}, ${policyOverrides.mode ?? 'enforce'},
      ${policyOverrides.monthlyEvents ?? 100_000}, ${policyOverrides.monthlyBytes ?? 262_144_000},
      100, ${policyOverrides.keyEventRefill ?? 20},
      500, 100,
      1048576, ${policyOverrides.keyByteRefill ?? 262_144},
      4194304, 1048576,
      ${policyOverrides.currentDigestVersion ?? 1}, 'quota-pr3-fixture'
    )
  `;
  organizationIds.push(organizationId);
  projectIds.push(projectId);
  return { organizationId, projectId, environment, writeKeyId, rawWriteKey };
}

async function addWriteKey(
  fixture: Fixture,
  label: string,
): Promise<{
  readonly writeKeyId: string;
  readonly rawWriteKey: string;
}> {
  const token = `${label.replaceAll(/[^A-Za-z0-9_]/gu, '_')}_${suffix}`;
  const writeKeyId = `key_qf3_${token}`;
  const rawWriteKey = `spk_${token.padEnd(43, 'y').slice(0, 43)}`;
  const verifier = createHash('sha256').update(rawWriteKey, 'utf8').digest();
  await sql`
    INSERT INTO project_write_keys (
      id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
    ) VALUES (
      ${writeKeyId}, ${fixture.projectId}, ${fixture.environment}, 'PR3 rotated', ${verifier},
      'qf3_rot', ${sql.json([])}, ${userId}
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

async function createIsolatedPipeline(
  label: string,
  duplicateWindowMs: number = 120_000,
): Promise<{
  readonly streamName: string;
  readonly subject: string;
  readonly consumerName: string;
  readonly sink: JetStreamAdmissionSink;
  readonly source: JetStreamAdmissionSource;
}> {
  const id = `${label}_${suffix}`.toUpperCase().replaceAll(/[^A-Z0-9_]/gu, '_');
  const streamName = `QF3_${id}`;
  const subject = `spectro.qf3.${label.toLowerCase().replaceAll(/[^a-z0-9_]/gu, '_')}.${suffix}`;
  const consumerName = `qf3_consumer_${label.toLowerCase().replaceAll(/[^a-z0-9_]/gu, '_')}`;
  await ensureJetStreamPipeline(nats, {
    streamName,
    subject,
    consumerName,
    duplicateWindowMs,
    maxBytes: 10 * 1024 * 1024,
  });
  createdStreams.push(streamName);
  const sink = new JetStreamAdmissionSink(nats, Date.now, { streamName, subject });
  const source = await JetStreamAdmissionSource.create(nats, { streamName, consumerName });
  return { streamName, subject, consumerName, sink, source };
}

async function reserveWithIdentity(
  fixture: Fixture,
  envelope: Envelope,
  options: {
    readonly custody?: LocalTestQuotaCustody;
    readonly leaseMs?: number;
    readonly writeKeyId?: string;
  } = {},
) {
  const identity = await createQuotaSubmissionIdentity(options.custody ?? custodyV1, {
    projectId: fixture.projectId,
    environment: fixture.environment,
    envelope,
  });
  const request: QuotaReservationRequest = {
    writeKeyId: options.writeKeyId ?? fixture.writeKeyId,
    ...identity,
    ...(options.leaseMs === undefined ? {} : { leaseMs: options.leaseMs }),
  };
  const result = await reservationRepo.reserve(request);
  return { identity, request, result };
}

async function expectPrivilegeDenied(role: string, statement: string): Promise<void> {
  if (!/^[a-z_]+$/u.test(role)) throw new Error('Invalid test role');
  await expect(
    sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE ${role}`);
      await tx.unsafe(statement);
    }),
  ).rejects.toMatchObject({ code: '42501' });
}

async function projectUsageEvents(projectId: string, periodStart?: string): Promise<number> {
  const [row] =
    periodStart === undefined
      ? await sql<{ readonly total: number }[]>`
          SELECT coalesce(sum(reserved_events), 0)::int AS total
          FROM quota.project_usage_periods
          WHERE project_id = ${projectId}
        `
      : await sql<{ readonly total: number }[]>`
          SELECT coalesce(sum(reserved_events), 0)::int AS total
          FROM quota.project_usage_periods
          WHERE project_id = ${projectId}
            AND period_start = ${periodStart}::timestamptz
        `;
  return row?.total ?? 0;
}

async function queryClickHouseEvents(
  projectId: string,
  eventIds: readonly string[],
): Promise<
  readonly {
    readonly event_id: string;
    readonly admitted_at_ms: string;
    readonly error_fingerprint: string;
  }[]
> {
  if (eventIds.length === 0) return [];
  const result = await clickhouse.query({
    query: `
      SELECT event_id, toString(admitted_at_ms) AS admitted_at_ms, error_fingerprint
      FROM spectro.events_v1 FINAL
      WHERE project_id = {projectId:String}
        AND event_id IN ({eventIds:Array(UUID)})
      ORDER BY event_id
    `,
    query_params: { projectId, eventIds },
    format: 'JSONEachRow',
  });
  return result.json();
}

function makeWriteKeyAuthorizer(keys: ReadonlyMap<string, Fixture>) {
  return {
    authorize: async (submittedKey: string) => {
      const fixture = keys.get(submittedKey);
      if (fixture === undefined) return undefined;
      const [row] = await sql<{ readonly revoked_at: Date | null }[]>`
        SELECT revoked_at FROM public.project_write_keys WHERE id = ${fixture.writeKeyId}
      `;
      if (row === undefined || row.revoked_at !== null) return undefined;
      return {
        writeKeyId: fixture.writeKeyId,
        projectId: fixture.projectId,
        environment: fixture.environment,
        allowedOrigins: [] as readonly string[],
      };
    },
  };
}

suite('quota fenced publish, reconciliation, and processor verification (ADR-067 PR 3)', () => {
  beforeAll(async () => {
    await sql`INSERT INTO console_users (id) VALUES (${userId})`;
    nats = await connect({
      servers: process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222',
      name: `spectro-qf3-test-${suffix}`,
    });
    await setQuotaMode('enforce');
  });

  afterAll(async () => {
    await setQuotaMode('off');
    if (nats !== undefined) {
      for (const stream of createdStreams) {
        // oxlint-disable-next-line no-await-in-loop -- clean up isolated test streams sequentially.
        await deleteJetStreamStream(nats, stream).catch(() => undefined);
      }
      await nats.drain().catch(() => undefined);
    }
    if (projectIds.length > 0) {
      await sql`DELETE FROM issue_lifecycle_history WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM issue_occurrence_observations WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM alert_deliveries WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM issue_lifecycle WHERE project_id IN ${sql(projectIds)}`;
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
    await Promise.all([clickhouse.close(), sql.end()]);
  });

  it('enforces least-privilege role boundaries across reserver, reconciler, processor, reader, and owner', async () => {
    await expectPrivilegeDenied(
      'spectro_quota_reserver',
      "SELECT quota.reconcile_ack(1, 'actor', 'reason', 'ref', NULL, NULL)",
    );
    await expectPrivilegeDenied(
      'spectro_quota_reserver',
      "SELECT quota.operator_release(1, 'actor', 'reason', 'ref', '[]'::jsonb)",
    );
    await expectPrivilegeDenied(
      'spectro_quota_reserver',
      "SELECT quota.resolve_event_admissions('[]'::jsonb)",
    );

    await expectPrivilegeDenied(
      'spectro_quota_reconciler',
      "SELECT quota.operator_release(1, 'actor', 'reason', 'ref', '[]'::jsonb)",
    );
    await expectPrivilegeDenied(
      'spectro_quota_reconciler',
      "SELECT quota.finish_attempt(1, 1, repeat('a', 32), 'ack')",
    );
    await expectPrivilegeDenied(
      'spectro_quota_reconciler',
      'SELECT quota.admit(NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::jsonb, NULL::jsonb, NULL::jsonb, 1000)',
    );
    await expectPrivilegeDenied(
      'spectro_quota_reconciler',
      'SELECT count(*) FROM quota.admission_reservations',
    );

    await expectPrivilegeDenied(
      'spectro_quota_processor',
      'SELECT count(*) FROM quota.event_admission_index',
    );
    await expectPrivilegeDenied(
      'spectro_quota_processor',
      "SELECT quota.operator_release(1, 'actor', 'reason', 'ref', '[]'::jsonb)",
    );
    await expectPrivilegeDenied(
      'spectro_quota_processor',
      "SELECT quota.reconcile_ack(1, 'actor', 'reason', 'ref', NULL, NULL)",
    );

    await expectPrivilegeDenied(
      'spectro_quota_reader',
      'SELECT quota.list_unresolved_reservations(10)',
    );
    await expectPrivilegeDenied(
      'spectro_quota_reader',
      'SELECT quota.unresolved_reservation_metrics()',
    );
    await expectPrivilegeDenied(
      'spectro_quota_reader',
      "SELECT quota.resolve_event_admissions('[]'::jsonb)",
    );

    const [ownerExec] = await sql<{ readonly can_release: boolean }[]>`
      SELECT has_function_privilege(
        'spectro_quota_owner',
        'quota.operator_release(bigint, text, text, text, jsonb)',
        'EXECUTE'
      ) AS can_release
    `;
    expect(ownerExec?.can_release).toBe(true);

    // Positive execution under each dedicated least-privilege runtime role.
    const aclFixture = await createFixture('role_positive_surface');
    const aclEvent = makeCustomEvent(
      nextEventId(),
      aclFixture.projectId,
      aclFixture.environment,
      'role_surface',
    );
    const aclEnvelope = makeEnvelope([aclEvent]);
    const aclIdentity = await createQuotaSubmissionIdentity(custodyV1, {
      projectId: aclFixture.projectId,
      environment: aclFixture.environment,
      envelope: aclEnvelope,
    });
    const reserverReserved = await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE spectro_quota_reserver');
      const repo = new PostgresQuotaAdmissionRepository(tx);
      const reserved = await repo.reserve({
        writeKeyId: aclFixture.writeKeyId,
        ...aclIdentity,
        leaseMs: 5_000,
      });
      if (reserved.status !== 'reserved') throw new Error('Expected reserver reservation');
      const finished = await repo.finishAttempt({
        cycleId: reserved.cycleId,
        fence: reserved.fence,
        attemptToken: reserved.attemptToken,
        outcome: 'uncertain',
      });
      expect(finished).toMatchObject({ status: 'uncertain', cycleId: reserved.cycleId });
      return reserved;
    });

    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE spectro_quota_reconciler');
      const repo = new PostgresQuotaReconciliationRepository(tx);
      const page = await repo.listUnresolved(100);
      expect(page.reservations.some((item) => item.cycleId === reserverReserved.cycleId)).toBe(
        true,
      );
      const metrics = await repo.readMetrics();
      expect(metrics.totalCount).toBeGreaterThanOrEqual(1);
      const confirmed = await repo.reconcileAck({
        cycleId: reserverReserved.cycleId,
        actorId: 'reconciler-role-test',
        reason: 'verified_broker_receipt',
        evidenceRef: 'stream:SPECTRO_ADMITTED:seq:1',
        brokerStream: 'SPECTRO_ADMITTED',
        brokerSequence: 1,
      });
      expect(confirmed).toEqual({
        status: 'confirmed',
        cycleId: reserverReserved.cycleId,
        idempotent: false,
      });
    });

    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE spectro_quota_processor');
      const repo = new PostgresEventAdmissionRepository(tx, custodyV1);
      const verified = await repo.resolveAndVerify([aclEvent]);
      expect(verified).toEqual([
        expect.objectContaining({
          projectId: aclFixture.projectId,
          environment: aclFixture.environment,
          eventId: aclEvent.id,
          firstAdmissionMs: reserverReserved.candidateMs,
          state: 'confirmed',
          hasActiveLink: true,
        }),
      ]);
    });
  });

  it('allows only one active publish owner across concurrent HTTP requests and deduplicates duplicates', async () => {
    const fixture = await createFixture('single_owner');
    const pipe = await createIsolatedPipeline('single_owner');
    let publishCalls = 0;
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => {
      releasePublish = resolve;
    });
    let firstPublishEntered!: () => void;
    const publishStarted = new Promise<void>((resolve) => {
      firstPublishEntered = resolve;
    });

    const slowPublisher: FencedAdmissionPublisher = {
      async publish(envelope, options) {
        publishCalls += 1;
        firstPublishEntered();
        await publishGate;
        return pipe.sink.publish(envelope, options);
      },
    };
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody: custodyV1,
      quotaAdmission: reservationRepo,
      publisher: slowPublisher,
      leaseMs: 10_000,
      publishTimeoutMs: 5_000,
    });
    const app = createIngestApp({
      writeKeyAuthorizer: makeWriteKeyAuthorizer(new Map([[fixture.rawWriteKey, fixture]])),
      quotaAdmission: coordinator,
    });
    try {
      const event = makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'single_owner');
      const envelope = makeEnvelope([event]);
      const post = () =>
        app.inject({
          method: 'POST',
          url: '/v1/envelope',
          headers: { 'x-spectro-key': fixture.rawWriteKey },
          payload: envelope,
        });

      const first = post();
      await publishStarted;
      const concurrent = await Promise.all([post(), post(), post()]);
      for (const response of concurrent) {
        expect(response.statusCode).toBe(503);
        expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(1);
        expect(response.json()).toMatchObject({ error: { code: 'admission_in_progress' } });
      }
      releasePublish();
      const firstResponse = await first;
      expect(firstResponse.statusCode).toBe(202);
      expect(publishCalls).toBe(1);
      expect((await readJetStreamStreamSummary(nats, pipe.streamName)).messages).toBe(1);
      expect(await projectUsageEvents(fixture.projectId)).toBe(1);

      // Identical retry after confirmation returns 202 with zero publish and zero new charge.
      const duplicate = await post();
      expect(duplicate.statusCode).toBe(202);
      expect(publishCalls).toBe(1);
      expect((await readJetStreamStreamSummary(nats, pipe.streamName)).messages).toBe(1);
      expect(await projectUsageEvents(fixture.projectId)).toBe(1);
    } finally {
      await app.close();
    }
  });

  it('handles lease expiry/takeover, pre-publish timeout/crash, ACK-loss before confirmation, and broker-evidence reconciliation', async () => {
    const fixture = await createFixture('crash_points');
    const pipe = await createIsolatedPipeline('crash_points');

    // 1. Responsive timeout before publish marks uncertain + clears lease -> fence 2 takes over and confirms.
    const preTimeoutEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'pre_timeout'),
    ]);
    const failingCoordinator = new FencedQuotaAdmissionCoordinator({
      custody: custodyV1,
      quotaAdmission: reservationRepo,
      publisher: {
        async publish() {
          throw new Error('timeout before write');
        },
      },
      leaseMs: 5_000,
      publishTimeoutMs: 1_000,
    });
    await expect(
      failingCoordinator.admit({
        writeKeyId: fixture.writeKeyId,
        projectId: fixture.projectId,
        environment: fixture.environment,
        envelope: preTimeoutEnvelope,
      }),
    ).resolves.toEqual({ status: 'admission_unavailable' });
    const [afterTimeout] = await sql<
      {
        readonly state: string;
        readonly sticky_uncertainty: boolean;
        readonly candidate_ms: string;
      }[]
    >`
      SELECT state, sticky_uncertainty, candidate_ms::text AS candidate_ms
      FROM quota.admission_reservations
      WHERE project_id = ${fixture.projectId}
    `;
    expect(afterTimeout).toMatchObject({ state: 'uncertain', sticky_uncertainty: true });

    const recoveryCoordinator = new FencedQuotaAdmissionCoordinator({
      custody: custodyV1,
      quotaAdmission: reservationRepo,
      publisher: pipe.sink,
      leaseMs: 5_000,
      publishTimeoutMs: 1_000,
    });
    const retryPreTimeout = await recoveryCoordinator.admit({
      writeKeyId: fixture.writeKeyId,
      projectId: fixture.projectId,
      environment: fixture.environment,
      envelope: preTimeoutEnvelope,
    });
    expect(retryPreTimeout).toMatchObject({
      status: 'accepted',
      accepted: 1,
      accountingConfirmed: true,
    });
    const [afterRecovery] = await sql<
      { readonly state: string; readonly fence: number; readonly candidate_ms: string }[]
    >`
      SELECT state, fence::int AS fence, candidate_ms::text AS candidate_ms
      FROM quota.admission_reservations
      WHERE project_id = ${fixture.projectId}
    `;
    expect(afterRecovery).toMatchObject({
      state: 'confirmed',
      fence: 2,
      candidate_ms: afterTimeout?.candidate_ms,
    });

    // 2. Uncleaned crash before publish -> lease expires -> fence 2 takes over and confirms.
    const crashEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'crash_lease'),
    ]);
    const crashed = await reserveWithIdentity(fixture, crashEnvelope, { leaseMs: 150 });
    if (crashed.result.status !== 'reserved') throw new Error('Expected reservation');
    const busyBeforeExpiry = await reserveWithIdentity(fixture, crashEnvelope, { leaseMs: 5_000 });
    expect(busyBeforeExpiry.result).toMatchObject({
      status: 'admission_in_progress',
      cycleId: crashed.result.cycleId,
      fence: 1,
    });
    await sleep(220);
    const takenOver = await reserveWithIdentity(fixture, crashEnvelope, { leaseMs: 5_000 });
    expect(takenOver.result).toMatchObject({
      status: 'reserved',
      cycleId: crashed.result.cycleId,
      fence: 2,
      takeover: true,
      candidateMs: crashed.result.candidateMs,
    });
    if (takenOver.result.status !== 'reserved') throw new Error('Expected takeover');
    const receipt = await pipe.sink.publish(crashEnvelope, {
      msgId: takenOver.identity.submissionId,
      submissionId: takenOver.identity.submissionId,
      admittedAt: takenOver.result.candidateMs,
      timeoutMs: 2_000,
    });
    await expect(
      reservationRepo.finishAttempt({
        cycleId: takenOver.result.cycleId,
        fence: 2,
        attemptToken: takenOver.result.attemptToken,
        outcome: 'ack',
        brokerAck: receipt,
      }),
    ).resolves.toMatchObject({ status: 'confirmed' });

    // 3. After publish before ACK: message exists in JetStream, lease expires, reconciler confirms from broker evidence.
    const lostAckEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'lost_ack_broker'),
    ]);
    const lostAckReserved = await reserveWithIdentity(fixture, lostAckEnvelope, { leaseMs: 150 });
    if (lostAckReserved.result.status !== 'reserved') throw new Error('Expected reservation');
    await pipe.sink.publish(lostAckEnvelope, {
      msgId: lostAckReserved.identity.submissionId,
      submissionId: lostAckReserved.identity.submissionId,
      admittedAt: lostAckReserved.result.candidateMs,
      timeoutMs: 2_000,
    });
    await sleep(220);
    const worker = new QuotaReconciliationWorker({
      reconciliation: reconciliationRepo,
      findBrokerEvidence: (submissionId) =>
        findJetStreamSubmissionEvidence(nats, submissionId, { streamName: pipe.streamName }),
    });
    const reconciled = await worker.runOnce();
    expect(reconciled.confirmed).toBeGreaterThanOrEqual(1);
    const [reconciledRow] = await sql<
      { readonly state: string; readonly positive_evidence: boolean }[]
    >`
      SELECT state, positive_evidence
      FROM quota.admission_reservations
      WHERE cycle_id = ${lostAckReserved.result.cycleId}
    `;
    expect(reconciledRow).toEqual({ state: 'confirmed', positive_evidence: true });

    // 4. Known JetStream ACK followed by accounting confirmation failure still returns 202.
    const accountingNotices: unknown[] = [];
    const ackFailEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'ack_then_db_fail'),
    ]);
    const ackFailCoordinator = new FencedQuotaAdmissionCoordinator({
      custody: custodyV1,
      quotaAdmission: {
        reserve: (req) => reservationRepo.reserve(req),
        finishAttempt: async () => {
          throw new Error('simulated postgres blip after ack');
        },
      },
      publisher: pipe.sink,
      leaseMs: 5_000,
      publishTimeoutMs: 1_000,
      onAccountingFailure: (notice) => accountingNotices.push(notice),
    });
    const ackFailApp = createIngestApp({
      writeKeyAuthorizer: makeWriteKeyAuthorizer(new Map([[fixture.rawWriteKey, fixture]])),
      quotaAdmission: ackFailCoordinator,
    });
    try {
      const response = await ackFailApp.inject({
        method: 'POST',
        url: '/v1/envelope',
        headers: { 'x-spectro-key': fixture.rawWriteKey },
        payload: ackFailEnvelope,
      });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ accepted: 1 });
      expect(accountingNotices).toHaveLength(1);
    } finally {
      await ackFailApp.close();
    }

    // 5. Expired current-owner ACK records uncertainty + positive evidence, still returns 202, and reconciles once.
    const expiredAckNotices: unknown[] = [];
    const expiredAckEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'expired_owner_ack'),
    ]);
    let expiredFinishResult: unknown;
    const expiredAckCoordinator = new FencedQuotaAdmissionCoordinator({
      custody: custodyV1,
      quotaAdmission: {
        reserve: (req) => reservationRepo.reserve(req),
        finishAttempt: async (req) => {
          expiredFinishResult = await reservationRepo.finishAttempt(req);
          return expiredFinishResult as Awaited<ReturnType<typeof reservationRepo.finishAttempt>>;
        },
      },
      publisher: {
        async publish(envelope, options) {
          await sleep(180);
          return pipe.sink.publish(envelope, options);
        },
      },
      leaseMs: 120,
      publishTimeoutMs: 60,
      leaseSafetyMarginMs: 20,
      onAccountingFailure: (notice) => expiredAckNotices.push(notice),
    });
    const expiredAckApp = createIngestApp({
      writeKeyAuthorizer: makeWriteKeyAuthorizer(new Map([[fixture.rawWriteKey, fixture]])),
      quotaAdmission: expiredAckCoordinator,
    });
    try {
      const response = await expiredAckApp.inject({
        method: 'POST',
        url: '/v1/envelope',
        headers: { 'x-spectro-key': fixture.rawWriteKey },
        payload: expiredAckEnvelope,
      });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toEqual({ accepted: 1 });
      expect(expiredFinishResult).toMatchObject({
        status: 'uncertain',
        fence: 1,
        leaseExpired: true,
        positiveEvidence: true,
      });
      expect(expiredAckNotices).toEqual([
        expect.objectContaining({ code: 'ack_confirmation_not_confirmed', fence: 1 }),
      ]);
    } finally {
      await expiredAckApp.close();
    }
    const reconciledExpired = await worker.runOnce();
    expect(reconciledExpired.confirmed).toBeGreaterThanOrEqual(1);
    const expiredCycleId = (expiredFinishResult as { readonly cycleId: number }).cycleId;
    const [expiredCycleAfter] = await sql<
      { readonly state: string; readonly positive_evidence: boolean }[]
    >`
      SELECT state, positive_evidence
      FROM quota.admission_reservations
      WHERE cycle_id = ${expiredCycleId}
    `;
    expect(expiredCycleAfter).toEqual({ state: 'confirmed', positive_evidence: true });
    expect(await projectUsageEvents(fixture.projectId)).toBe(5);
  }, 20_000);

  it('deduplicates identical retries beyond the broker duplicate window and across write-key rotation', async () => {
    const fixture = await createFixture('beyond_window');
    const rotated = await addWriteKey(fixture, 'beyond_window_rotated');
    const pipe = await createIsolatedPipeline('beyond_window', 250);
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody: custodyV1,
      quotaAdmission: reservationRepo,
      publisher: pipe.sink,
      leaseMs: 5_000,
      publishTimeoutMs: 2_000,
    });
    const keyMap = new Map<string, Fixture>([
      [fixture.rawWriteKey, fixture],
      [rotated.rawWriteKey, { ...fixture, ...rotated }],
    ]);
    const app = createIngestApp({
      writeKeyAuthorizer: makeWriteKeyAuthorizer(keyMap),
      quotaAdmission: coordinator,
    });
    try {
      const event = makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'beyond_win');
      const originalEnvelope = makeEnvelope([event], Date.parse('2026-01-01T00:00:00.000Z'));
      const first = await app.inject({
        method: 'POST',
        url: '/v1/envelope',
        headers: { 'x-spectro-key': fixture.rawWriteKey },
        payload: originalEnvelope,
      });
      expect(first.statusCode).toBe(202);

      // Wait strictly beyond JetStream's 250 ms duplicate window.
      await sleep(450);

      // Revoke the original write key and retry with rotated key + reconstructed sentAt.
      await sql`
        UPDATE public.project_write_keys
        SET revoked_at = clock_timestamp()
        WHERE id = ${fixture.writeKeyId}
      `;
      const reconstructedEnvelope = makeEnvelope([event], Date.parse('2026-01-01T00:05:00.000Z'));
      expect(createEnvelopeId(reconstructedEnvelope)).not.toBe(createEnvelopeId(originalEnvelope));

      const retried = await app.inject({
        method: 'POST',
        url: '/v1/envelope',
        headers: { 'x-spectro-key': rotated.rawWriteKey },
        payload: reconstructedEnvelope,
      });
      expect(retried.statusCode).toBe(202);
      expect((await readJetStreamStreamSummary(nats, pipe.streamName)).messages).toBe(1);
      expect(await projectUsageEvents(fixture.projectId)).toBe(1);

      // Prove the raw broker window really had expired (raw publish with same submission msgID is NOT marked duplicate).
      const identity = await createQuotaSubmissionIdentity(custodyV1, {
        projectId: fixture.projectId,
        environment: fixture.environment,
        envelope: originalEnvelope,
      });
      const rawReceipt = await pipe.sink.publish(reconstructedEnvelope, {
        msgId: identity.submissionId,
        submissionId: identity.submissionId,
        admittedAt: Date.now(),
        timeoutMs: 2_000,
      });
      expect(rawReceipt.duplicate).toBe(false);
    } finally {
      await app.close();
    }
  }, 15_000);

  it('enforces sticky uncertainty across A-lost-ACK/B-refusal and stale fence-1/2/3 callbacks across months', async () => {
    const fixture = await createFixture('sticky_fence');
    const envelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'sticky_case'),
    ]);

    const a = await reserveWithIdentity(fixture, envelope, { leaseMs: 120 });
    if (a.result.status !== 'reserved') throw new Error('Expected fence 1');
    const priorPeriodStart = '2025-12-01T00:00:00.000Z';
    const currentPeriodStart = new Date(a.result.periodMs).toISOString();

    // Move cycle A's accounting period back to an earlier month to verify cross-month stickiness.
    await sql`
      INSERT INTO quota.project_usage_periods (project_id, period_start, reserved_events, reserved_bytes)
      VALUES (${fixture.projectId}, ${priorPeriodStart}::timestamptz, 1, ${a.identity.canonicalBytes})
      ON CONFLICT (project_id, period_start) DO NOTHING
    `;
    await sql`
      UPDATE quota.project_usage_periods
      SET reserved_events = 0, reserved_bytes = 0
      WHERE project_id = ${fixture.projectId} AND period_start = ${currentPeriodStart}::timestamptz
    `;
    await sql`
      UPDATE quota.admission_reservations
      SET period_start = ${priorPeriodStart}::timestamptz
      WHERE cycle_id = ${a.result.cycleId}
    `;

    // Fence 1 lease expires; caller B takes over fence 2.
    await sleep(180);
    const b = await reserveWithIdentity(fixture, envelope, { leaseMs: 250 });
    if (b.result.status !== 'reserved') throw new Error('Expected fence 2');
    expect(b.result.fence).toBe(2);
    expect(b.result.candidateMs).toBe(a.result.candidateMs);

    // Late fence-1 ACK is retained as attempt-local evidence only (cannot confirm cycle or alter fence 2).
    const staleAck = await reservationRepo.finishAttempt({
      cycleId: a.result.cycleId,
      fence: 1,
      attemptToken: a.result.attemptToken,
      outcome: 'ack',
      brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 101, duplicate: false },
    });
    expect(staleAck).toEqual({
      status: 'stale_recorded',
      cycleId: a.result.cycleId,
      fence: 1,
      positiveEvidence: true,
    });

    // B receives a definitive refusal; earlier uncertainty and positive evidence block release.
    const bRefused = await reservationRepo.finishAttempt({
      cycleId: b.result.cycleId,
      fence: 2,
      attemptToken: b.result.attemptToken,
      outcome: 'refused',
    });
    expect(bRefused).toEqual({
      status: 'uncertain',
      cycleId: b.result.cycleId,
      fence: 2,
    });

    // Fence 3 retries in the later month: keeps original candidateMs and original prior-month charge.
    const c = await reserveWithIdentity(fixture, envelope, { leaseMs: 2_000 });
    if (c.result.status !== 'reserved') throw new Error('Expected fence 3');
    expect(c.result.fence).toBe(3);
    expect(c.result.candidateMs).toBe(a.result.candidateMs);
    expect(await projectUsageEvents(fixture.projectId, priorPeriodStart)).toBe(1);
    expect(await projectUsageEvents(fixture.projectId, currentPeriodStart)).toBe(0);

    // Replayed stale fence-2 refusal is ignored; fence-3 refusal still retains uncertainty.
    await expect(
      reservationRepo.finishAttempt({
        cycleId: b.result.cycleId,
        fence: 2,
        attemptToken: b.result.attemptToken,
        outcome: 'refused',
      }),
    ).resolves.toMatchObject({ status: 'callback_ignored', fence: 2 });
    await expect(
      reservationRepo.finishAttempt({
        cycleId: c.result.cycleId,
        fence: 3,
        attemptToken: c.result.attemptToken,
        outcome: 'refused',
      }),
    ).resolves.toMatchObject({ status: 'uncertain', fence: 3 });

    // Valid positive evidence reconciles once idempotently; terminal confirmed rejects contradictory callbacks.
    await expect(
      reconciliationRepo.reconcileAck({
        cycleId: a.result.cycleId,
        actorId: 'reconciler-test',
        reason: 'stale_ack_positive_evidence',
        evidenceRef: 'cycle:attempt:1',
      }),
    ).resolves.toEqual({ status: 'confirmed', cycleId: a.result.cycleId, idempotent: false });
    await expect(
      reconciliationRepo.reconcileAck({
        cycleId: a.result.cycleId,
        actorId: 'reconciler-test',
        reason: 'idempotent_retry',
        evidenceRef: 'cycle:attempt:1',
      }),
    ).resolves.toEqual({ status: 'confirmed', cycleId: a.result.cycleId, idempotent: true });
    await expect(
      reservationRepo.finishAttempt({
        cycleId: c.result.cycleId,
        fence: 3,
        attemptToken: c.result.attemptToken,
        outcome: 'refused',
      }),
    ).resolves.toEqual({
      status: 'confirmed',
      cycleId: a.result.cycleId,
      callbackIgnored: true,
    });
    expect(await projectUsageEvents(fixture.projectId, priorPeriodStart)).toBe(1);
    expect(await projectUsageEvents(fixture.projectId, currentPeriodStart)).toBe(0);

    // Separate stale fence-2 refusal after fence 3 acquires an active lease records attempt-local evidence only.
    const staleBEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'stale_b_after_c'),
    ]);
    const stale1 = await reserveWithIdentity(fixture, staleBEnvelope, { leaseMs: 100 });
    if (stale1.result.status !== 'reserved') throw new Error('Expected stale1');
    await sleep(140);
    const stale2 = await reserveWithIdentity(fixture, staleBEnvelope, { leaseMs: 100 });
    if (stale2.result.status !== 'reserved') throw new Error('Expected stale2');
    await sleep(140);
    const active3 = await reserveWithIdentity(fixture, staleBEnvelope, { leaseMs: 5_000 });
    if (active3.result.status !== 'reserved') throw new Error('Expected active3');
    expect(active3.result.fence).toBe(3);

    await expect(
      reservationRepo.finishAttempt({
        cycleId: stale2.result.cycleId,
        fence: 2,
        attemptToken: stale2.result.attemptToken,
        outcome: 'refused',
      }),
    ).resolves.toEqual({
      status: 'stale_recorded',
      cycleId: stale2.result.cycleId,
      fence: 2,
      positiveEvidence: false,
    });
    const [active3Row] = await sql<
      {
        readonly state: string;
        readonly fence: number;
        readonly sticky_uncertainty: boolean;
        readonly attempt_token: string | null;
      }[]
    >`
      SELECT state, fence::int AS fence, sticky_uncertainty, attempt_token
      FROM quota.admission_reservations
      WHERE cycle_id = ${active3.result.cycleId}
    `;
    expect(active3Row).toEqual({
      state: 'uncertain',
      fence: 3,
      sticky_uncertainty: true,
      attempt_token: active3.result.attemptToken,
    });
  }, 15_000);

  it('releases only original month on clean first refusal and recharges current month on later retry', async () => {
    const fixture = await createFixture('release_recharge', {
      monthlyEvents: 1,
      keyEventRefill: 1,
    });
    const envelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'clean_release'),
    ]);

    const first = await reserveWithIdentity(fixture, envelope, { leaseMs: 5_000 });
    if (first.result.status !== 'reserved') throw new Error('Expected reservation');
    const priorPeriodStart = '2025-12-01T00:00:00.000Z';
    const currentPeriodStart = new Date(first.result.periodMs).toISOString();

    await sql`
      INSERT INTO quota.project_usage_periods (project_id, period_start, reserved_events, reserved_bytes)
      VALUES (${fixture.projectId}, ${priorPeriodStart}::timestamptz, 1, ${first.identity.canonicalBytes})
    `;
    await sql`
      UPDATE quota.project_usage_periods
      SET reserved_events = 0, reserved_bytes = 0
      WHERE project_id = ${fixture.projectId} AND period_start = ${currentPeriodStart}::timestamptz
    `;
    await sql`
      UPDATE quota.admission_reservations
      SET period_start = ${priorPeriodStart}::timestamptz
      WHERE cycle_id = ${first.result.cycleId}
    `;
    const [bucketsBeforeRelease] = await sql<{ readonly tokens: string }[]>`
      SELECT tokens::text AS tokens
      FROM quota.admission_rate_buckets
      WHERE scope_type = 'key' AND scope_id = ${fixture.writeKeyId} AND resource = 'events'
    `;

    const released = await reservationRepo.finishAttempt({
      cycleId: first.result.cycleId,
      fence: 1,
      attemptToken: first.result.attemptToken,
      outcome: 'refused',
    });
    expect(released).toEqual({
      status: 'released',
      cycleId: first.result.cycleId,
      fence: 1,
    });
    expect(await projectUsageEvents(fixture.projectId, priorPeriodStart)).toBe(0);
    expect(await projectUsageEvents(fixture.projectId, currentPeriodStart)).toBe(0);

    // Burst bucket was NOT refunded on release.
    const [bucketsAfterRelease] = await sql<{ readonly tokens: string }[]>`
      SELECT tokens::text AS tokens
      FROM quota.admission_rate_buckets
      WHERE scope_type = 'key' AND scope_id = ${fixture.writeKeyId} AND resource = 'events'
    `;
    expect(Number(bucketsAfterRelease?.tokens)).toBeLessThan(100);
    expect(Number(bucketsAfterRelease?.tokens)).toBeGreaterThanOrEqual(
      Number(bucketsBeforeRelease?.tokens),
    );

    const [releasedCycle] = await sql<{ readonly candidate_ms: string | null }[]>`
      SELECT candidate_ms::text AS candidate_ms
      FROM quota.admission_reservations
      WHERE cycle_id = ${first.result.cycleId}
    `;
    expect(releasedCycle?.candidate_ms).toBeNull();
    const [releasedEvent] = await sql<
      { readonly state: string; readonly first_admission_ms: string | null }[]
    >`
      SELECT state, first_admission_ms::text AS first_admission_ms
      FROM quota.event_admission_index
      WHERE project_id = ${fixture.projectId}
    `;
    expect(releasedEvent).toEqual({ state: 'released', first_admission_ms: null });

    // Exhausted current-month quota rejects retry of released cycle without creating a new cycle.
    await sql`
      UPDATE quota.project_admission_policies
      SET monthly_events = 0
      WHERE project_id = ${fixture.projectId}
    `;
    const exhaustedRetry = await reserveWithIdentity(fixture, envelope, { leaseMs: 5_000 });
    expect(exhaustedRetry.result).toMatchObject({
      status: 'rate_limited',
      scope: 'project',
      window: 'monthly',
      resource: 'events',
    });
    const [cycleCountAfterExhausted] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count
      FROM quota.admission_reservations
      WHERE project_id = ${fixture.projectId}
    `;
    expect(cycleCountAfterExhausted?.count).toBe(1);
    expect(await projectUsageEvents(fixture.projectId, currentPeriodStart)).toBe(0);
    await sql`
      UPDATE quota.project_admission_policies
      SET monthly_events = 1
      WHERE project_id = ${fixture.projectId}
    `;

    // Later identical retry starts a new cycle and charges current month atomically.
    const second = await reserveWithIdentity(fixture, envelope, { leaseMs: 5_000 });
    if (second.result.status !== 'reserved') throw new Error('Expected new cycle');
    expect(second.result.cycleId).toBeGreaterThan(first.result.cycleId);
    expect(second.result.fence).toBe(1);
    expect(second.result.periodMs).toBe(first.result.periodMs);
    expect(await projectUsageEvents(fixture.projectId, priorPeriodStart)).toBe(0);
    expect(await projectUsageEvents(fixture.projectId, currentPeriodStart)).toBe(1);

    // Late ACK on released cycle 1 is ignored without modifying cycle 2.
    await expect(
      reservationRepo.finishAttempt({
        cycleId: first.result.cycleId,
        fence: 1,
        attemptToken: first.result.attemptToken,
        outcome: 'ack',
      }),
    ).resolves.toEqual({
      status: 'released',
      cycleId: first.result.cycleId,
      callbackIgnored: true,
    });
  }, 15_000);

  it('never auto-releases unresolved reservations on work-queue or ClickHouse absence and requires full operator proof', async () => {
    const fixture = await createFixture('absence_operator');
    const pipe = await createIsolatedPipeline('absence_operator');
    const event = makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'absent');
    const envelope = makeEnvelope([event]);
    const reserved = await reserveWithIdentity(fixture, envelope, { leaseMs: 120 });
    if (reserved.result.status !== 'reserved') throw new Error('Expected reservation');

    // Mark uncertain without publishing (0 JetStream messages, 0 ClickHouse rows).
    await reservationRepo.finishAttempt({
      cycleId: reserved.result.cycleId,
      fence: 1,
      attemptToken: reserved.result.attemptToken,
      outcome: 'uncertain',
    });
    expect((await readJetStreamStreamSummary(nats, pipe.streamName)).messages).toBe(0);
    expect(await queryClickHouseEvents(fixture.projectId, [event.id])).toEqual([]);

    const worker = new QuotaReconciliationWorker({
      reconciliation: reconciliationRepo,
      findBrokerEvidence: (submissionId) =>
        findJetStreamSubmissionEvidence(nats, submissionId, { streamName: pipe.streamName }),
    });
    const run = await worker.runOnce();
    expect(run.skipped).toBeGreaterThanOrEqual(1);
    expect(await projectUsageEvents(fixture.projectId)).toBe(1);

    // Operator release rejects incomplete attempt-fence lists.
    await expect(
      operatorReleaseRepo.operatorRelease({
        cycleId: reserved.result.cycleId,
        actorId: 'owner-test',
        reason: 'missing_fence_proof',
        evidenceRef: 'audit:incomplete',
        verifiedAttemptFences: [],
      }),
    ).rejects.toThrow(/unverified_attempts_remain/);

    // Full attempt-fence verification releases with audit trail.
    await expect(
      operatorReleaseRepo.operatorRelease({
        cycleId: reserved.result.cycleId,
        actorId: 'owner-test',
        reason: 'verified_not_stored',
        evidenceRef: 'audit:complete',
        verifiedAttemptFences: [1],
      }),
    ).resolves.toEqual({ status: 'released', cycleId: reserved.result.cycleId, idempotent: false });
    expect(await projectUsageEvents(fixture.projectId)).toBe(0);
    const [audit] = await sql<
      { readonly action: string; readonly verified_attempt_fences: string[] }[]
    >`
      SELECT action, verified_attempt_fences::text[] AS verified_attempt_fences
      FROM quota.reconciliation_events
      WHERE cycle_id = ${reserved.result.cycleId}
    `;
    expect(audit).toEqual({ action: 'operator_release', verified_attempt_fences: ['1'] });
  }, 15_000);

  it('verifies event-level first admission in processor across mixed/reordered batches, key rotation, active links, conflicts, and outage', async () => {
    const fixture = await createFixture('processor_verify', { currentDigestVersion: 1 });
    const pipe = await createIsolatedPipeline('processor_verify');
    const eventAdmissionV1 = new PostgresEventAdmissionRepository(sql, custodyV1);
    const eventAdmissionV2 = new PostgresEventAdmissionRepository(sql, custodyV2);
    const eventAdmissionOnlyV2 = new PostgresEventAdmissionRepository(sql, custodyOnlyV2);

    const oldError = makeErrorEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'Shared checkout boom',
      Date.now() - 10_000,
    );
    const fingerprint = createErrorFingerprint(oldError.payload);
    const firstReserved = await reserveWithIdentity(fixture, makeEnvelope([oldError]), {
      custody: custodyV1,
    });
    if (firstReserved.result.status !== 'reserved') throw new Error('Expected reservation');
    await reservationRepo.finishAttempt({
      cycleId: firstReserved.result.cycleId,
      fence: 1,
      attemptToken: firstReserved.result.attemptToken,
      outcome: 'ack',
    });
    const oldAdmittedMs = firstReserved.result.candidateMs;

    // Seed resolved issue slightly AFTER oldAdmittedMs so rebatching oldError must NOT regress it.
    await sql`
      INSERT INTO issue_lifecycle (project_id, environment, fingerprint, status, resolved_at)
      VALUES (
        ${fixture.projectId}, 'production', ${fingerprint}, 'resolved',
        to_timestamp(${(oldAdmittedMs + 25) / 1000.0})
      )
    `;

    // Advance digest key version to v2 and ensure new event gets a newer admitted timestamp.
    await sleep(60);
    await sql`
      UPDATE quota.project_admission_policies
      SET current_digest_version = 2, revision = revision + 1
      WHERE project_id = ${fixture.projectId}
    `;
    const newError = makeErrorEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'Shared checkout boom',
      Date.now(),
    );
    const mixedEnvelope = makeEnvelope([oldError, newError]);
    const mixedReserved = await reserveWithIdentity(fixture, mixedEnvelope, {
      custody: custodyV2,
    });
    if (mixedReserved.result.status !== 'reserved') throw new Error('Expected mixed reservation');
    await reservationRepo.finishAttempt({
      cycleId: mixedReserved.result.cycleId,
      fence: 1,
      attemptToken: mixedReserved.result.attemptToken,
      outcome: 'ack',
    });
    const newAdmittedMs = mixedReserved.result.candidateMs;
    expect(newAdmittedMs).toBeGreaterThan(oldAdmittedMs + 25);

    // 1. Missing v1 key fails closed with zero ClickHouse writes.
    const missingKeyProcessor = new EventProcessor(
      clickhouseWriter,
      Date.now,
      undefined,
      observer,
      eventAdmissionOnlyV2,
    );
    await expect(
      missingKeyProcessor.process(mixedEnvelope, {
        admittedAt: newAdmittedMs,
        submissionId: mixedReserved.identity.submissionId,
      }),
    ).rejects.toMatchObject({ code: 'key_unavailable' });
    expect(await queryClickHouseEvents(fixture.projectId, [oldError.id, newError.id])).toEqual([]);

    // 2. Old event alone in mixed-version processor keeps oldAdmittedMs and does NOT regress resolved issue.
    const v2Processor = new EventProcessor(
      clickhouseWriter,
      Date.now,
      undefined,
      observer,
      eventAdmissionV2,
    );
    await v2Processor.process(makeEnvelope([oldError]), {
      admittedAt: newAdmittedMs + 50_000,
      submissionId: firstReserved.identity.submissionId,
    });
    const [afterOld] = await sql<{ readonly status: string }[]>`
      SELECT status FROM issue_lifecycle
      WHERE project_id = ${fixture.projectId} AND environment = 'production'
        AND fingerprint = ${fingerprint}
    `;
    expect(afterOld?.status).toBe('resolved');

    // 3. Reordered mixed batch [newError, oldError] preserves exact per-event times in ClickHouse and triggers regression only from newError.
    await v2Processor.process(makeEnvelope([newError, oldError]), {
      admittedAt: newAdmittedMs + 99_999,
      submissionId: mixedReserved.identity.submissionId,
    });
    const rows = await queryClickHouseEvents(fixture.projectId, [oldError.id, newError.id]);
    const byId = new Map(rows.map((row) => [row.event_id, row]));
    expect(byId.get(oldError.id)?.admitted_at_ms).toBe(String(oldAdmittedMs));
    expect(byId.get(newError.id)?.admitted_at_ms).toBe(String(newAdmittedMs));
    const [afterNew] = await sql<{ readonly status: string }[]>`
      SELECT status FROM issue_lifecycle
      WHERE project_id = ${fixture.projectId} AND environment = 'production'
        AND fingerprint = ${fingerprint}
    `;
    expect(afterNew?.status).toBe('open');

    // 4. Definitive release with another active link preserves shared event and releases sole-link sibling.
    const soleEvent = makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'sole');
    const sharedReleaseEnvelope = makeEnvelope([oldError, soleEvent]);
    const sharedReserved = await reserveWithIdentity(fixture, sharedReleaseEnvelope, {
      custody: custodyV2,
    });
    if (sharedReserved.result.status !== 'reserved') throw new Error('Expected reservation');
    await reservationRepo.finishAttempt({
      cycleId: sharedReserved.result.cycleId,
      fence: 1,
      attemptToken: sharedReserved.result.attemptToken,
      outcome: 'refused',
    });
    const [sharedIndex] = await sql<
      { readonly state: string; readonly first_admission_ms: string }[]
    >`
      SELECT state, first_admission_ms::text AS first_admission_ms
      FROM quota.event_admission_index
      WHERE project_id = ${fixture.projectId} AND event_id = ${oldError.id}::uuid
    `;
    expect(sharedIndex).toEqual({
      state: 'confirmed',
      first_admission_ms: String(oldAdmittedMs),
    });
    await expect(eventAdmissionV1.resolveAndVerify([soleEvent])).rejects.toMatchObject({
      code: 'released_record',
    });

    // 5. Missing index record & same-ID content conflict fail closed with zero ClickHouse writes.
    const missingEvent = makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'missing');
    await expect(
      v2Processor.process(makeEnvelope([missingEvent]), {
        admittedAt: Date.now(),
        submissionId: 'c'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'missing_record' });
    const tamperedOld = makeErrorEvent(
      oldError.id,
      fixture.projectId,
      'production',
      'Tampered message',
      oldError.timestamp,
    );
    await expect(
      v2Processor.process(makeEnvelope([tamperedOld]), {
        admittedAt: Date.now(),
        submissionId: firstReserved.identity.submissionId,
      }),
    ).rejects.toMatchObject({ code: 'digest_mismatch' });
    expect(await queryClickHouseEvents(fixture.projectId, [missingEvent.id])).toEqual([]);

    // 6. Transient lookup outage retries without ACK or ClickHouse writes, then succeeds after recovery.
    const outageEvent = makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'outage');
    const outageEnvelope = makeEnvelope([outageEvent]);
    const outageReserved = await reserveWithIdentity(fixture, outageEnvelope, {
      custody: custodyV2,
    });
    if (outageReserved.result.status !== 'reserved') throw new Error('Expected reservation');
    await pipe.sink.publish(outageEnvelope, {
      msgId: outageReserved.identity.submissionId,
      submissionId: outageReserved.identity.submissionId,
      admittedAt: outageReserved.result.candidateMs,
      timeoutMs: 2_000,
    });
    await reservationRepo.finishAttempt({
      cycleId: outageReserved.result.cycleId,
      fence: 1,
      attemptToken: outageReserved.result.attemptToken,
      outcome: 'ack',
    });

    const outageWorker = new ProcessorWorker(
      pipe.source,
      new EventProcessor(clickhouseWriter, Date.now, undefined, undefined, {
        resolveAndVerify: async () => {
          throw new EventAdmissionLookupUnavailableError();
        },
      }),
      100,
    );
    await expect(outageWorker.runOnce(2_000)).rejects.toBeInstanceOf(
      EventAdmissionLookupUnavailableError,
    );
    expect(await queryClickHouseEvents(fixture.projectId, [outageEvent.id])).toEqual([]);

    const healthyWorker = new ProcessorWorker(pipe.source, v2Processor, 100);
    await expect(healthyWorker.runOnce(2_000)).resolves.toMatchObject({
      status: 'processed',
      processed: 1,
    });
    const outageRows = await queryClickHouseEvents(fixture.projectId, [outageEvent.id]);
    expect(outageRows).toEqual([
      expect.objectContaining({
        event_id: outageEvent.id,
        admitted_at_ms: String(outageReserved.result.candidateMs),
      }),
    ]);
  }, 30_000);

  it('preserves default-off msgID and header behavior when global quota_mode is off', async () => {
    const fixture = await createFixture('default_off_mode');
    const pipe = await createIsolatedPipeline('default_off_mode');
    await setQuotaMode('off');
    try {
      const coordinator = new FencedQuotaAdmissionCoordinator({
        custody: custodyV1,
        quotaAdmission: reservationRepo,
        publisher: pipe.sink,
      });
      const event = makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'off_mode');
      const envelope = makeEnvelope([event]);
      const result = await coordinator.admit({
        writeKeyId: fixture.writeKeyId,
        projectId: fixture.projectId,
        environment: fixture.environment,
        envelope,
      });
      expect(result).toEqual({
        status: 'accepted',
        accepted: 1,
        duplicate: false,
        accountingConfirmed: true,
      });
      expect(await projectUsageEvents(fixture.projectId)).toBe(0);

      const info = await readJetStreamStreamSummary(nats, pipe.streamName);
      const stored = await readJetStreamStoredMessageSummary(
        nats,
        pipe.streamName,
        info.lastSequence,
      );
      expect(stored?.submissionId).toBe('');
      expect(stored?.envelopeId).toBe(createEnvelopeId(envelope));
    } finally {
      await setQuotaMode('enforce');
    }
  });

  it('samples lease grant and completion expiry strictly after blocking locks (P1-1)', async () => {
    const fixture = await createFixture('post_lock_clock');
    const sharedEvent = makeCustomEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'lock_shared',
    );
    const seed = await reserveWithIdentity(fixture, makeEnvelope([sharedEvent]), {
      leaseMs: 5_000,
    });
    if (seed.result.status !== 'reserved') throw new Error('Expected seed reservation');
    await reservationRepo.finishAttempt({
      cycleId: seed.result.cycleId,
      fence: 1,
      attemptToken: seed.result.attemptToken,
      outcome: 'ack',
    });

    // 1. Initial new-cycle acquisition blocked on event_admission_index past leaseMs still gets a fresh lease.
    const freshSibling = makeCustomEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'lock_sibling',
    );
    const newEnvelope = makeEnvelope([sharedEvent, freshSibling]);
    const newIdentity = await createQuotaSubmissionIdentity(custodyV1, {
      projectId: fixture.projectId,
      environment: fixture.environment,
      envelope: newEnvelope,
    });
    let releaseIndexLock!: () => void;
    const indexLockGate = new Promise<void>((resolve) => {
      releaseIndexLock = resolve;
    });
    let indexLocked!: (pid: number) => void;
    const indexLockHeld = new Promise<number>((resolve) => {
      indexLocked = resolve;
    });
    const blocker = sql.begin(async (tx) => {
      const [pidRow] = await tx<{ readonly pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`
        SELECT event_id FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId} AND event_id = ${sharedEvent.id}::uuid
        FOR UPDATE
      `;
      indexLocked(pidRow?.pid ?? -1);
      await indexLockGate;
    });
    const blockerPid = await indexLockHeld;
    const acquirePromise = reservationRepo.reserve({
      writeKeyId: fixture.writeKeyId,
      ...newIdentity,
      leaseMs: 200,
    });
    await waitForBlockedWaiter(blockerPid);
    await sleep(320);
    releaseIndexLock();
    await blocker;
    const acquired = await acquirePromise;
    if (acquired.status !== 'reserved') throw new Error('Expected post-lock reservation');
    expect(acquired.leaseDurationMs).toBe(200);
    expect(acquired.leaseExpiresAtMs).toBeGreaterThan(Date.now());
    await expect(
      reservationRepo.finishAttempt({
        cycleId: acquired.cycleId,
        fence: 1,
        attemptToken: acquired.attemptToken,
        outcome: 'ack',
      }),
    ).resolves.toMatchObject({ status: 'confirmed', cycleId: acquired.cycleId });

    // 2. Takeover blocked on event_admission_index past leaseMs still gets a fresh lease.
    const takeoverEvent = makeCustomEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'lock_takeover',
    );
    const takeoverEnvelope = makeEnvelope([takeoverEvent]);
    const initialTakeover = await reserveWithIdentity(fixture, takeoverEnvelope, { leaseMs: 100 });
    if (initialTakeover.result.status !== 'reserved') {
      throw new Error('Expected initial takeover reservation');
    }
    await sleep(160);
    let releaseTakeoverLock!: () => void;
    const takeoverGate = new Promise<void>((resolve) => {
      releaseTakeoverLock = resolve;
    });
    let takeoverLocked!: (pid: number) => void;
    const takeoverLockHeld = new Promise<number>((resolve) => {
      takeoverLocked = resolve;
    });
    const takeoverBlocker = sql.begin(async (tx) => {
      const [pidRow] = await tx<{ readonly pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`
        SELECT event_id FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId} AND event_id = ${takeoverEvent.id}::uuid
        FOR UPDATE
      `;
      takeoverLocked(pidRow?.pid ?? -1);
      await takeoverGate;
    });
    const takeoverBlockerPid = await takeoverLockHeld;
    const takeoverPromise = reserveWithIdentity(fixture, takeoverEnvelope, { leaseMs: 200 });
    await waitForBlockedWaiter(takeoverBlockerPid);
    await sleep(320);
    releaseTakeoverLock();
    await takeoverBlocker;
    const takenOver = await takeoverPromise;
    if (takenOver.result.status !== 'reserved') throw new Error('Expected post-lock takeover');
    expect(takenOver.result.fence).toBe(2);
    expect(takenOver.result.takeover).toBe(true);
    expect(takenOver.result.leaseDurationMs).toBe(200);
    expect(takenOver.result.leaseExpiresAtMs).toBeGreaterThan(Date.now());
    await expect(
      reservationRepo.finishAttempt({
        cycleId: takenOver.result.cycleId,
        fence: 2,
        attemptToken: takenOver.result.attemptToken,
        outcome: 'ack',
      }),
    ).resolves.toMatchObject({ status: 'confirmed', cycleId: takenOver.result.cycleId });

    // 3. finish_attempt blocked on reservation row past lease_expires_at sees expired lease post-lock.
    const finishEvent = makeCustomEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'lock_finish',
    );
    const finishReserved = await reserveWithIdentity(fixture, makeEnvelope([finishEvent]), {
      leaseMs: 180,
    });
    if (finishReserved.result.status !== 'reserved') {
      throw new Error('Expected finish lock-wait reservation');
    }
    const finishOwner = finishReserved.result;
    let releaseFinishLock!: () => void;
    const finishGate = new Promise<void>((resolve) => {
      releaseFinishLock = resolve;
    });
    let finishLocked!: (pid: number) => void;
    const finishLockHeld = new Promise<number>((resolve) => {
      finishLocked = resolve;
    });
    const finishBlocker = sql.begin(async (tx) => {
      const [pidRow] = await tx<{ readonly pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`
        SELECT cycle_id FROM quota.admission_reservations
        WHERE cycle_id = ${finishOwner.cycleId}
        FOR UPDATE
      `;
      finishLocked(pidRow?.pid ?? -1);
      await finishGate;
    });
    const finishBlockerPid = await finishLockHeld;
    const finishPromise = reservationRepo.finishAttempt({
      cycleId: finishOwner.cycleId,
      fence: 1,
      attemptToken: finishOwner.attemptToken,
      outcome: 'ack',
    });
    await waitForBlockedWaiter(finishBlockerPid);
    await sleep(280);
    releaseFinishLock();
    await finishBlocker;
    await expect(finishPromise).resolves.toMatchObject({
      status: 'uncertain',
      cycleId: finishOwner.cycleId,
      fence: 1,
      leaseExpired: true,
      positiveEvidence: true,
    });
  }, 20_000);

  it('upgrades stale non-positive evidence monotonically when late ACK arrives (P1-2 & A-lost-ACK/B-refusal gap)', async () => {
    const fixture = await createFixture('monotonic_stale_ack');

    // A. Exact A-lost-ACK / B-refusal sequence with ZERO positive evidence when B refuses.
    const raceEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'zero_evidence_b_refusal'),
    ]);
    const a = await reserveWithIdentity(fixture, raceEnvelope, { leaseMs: 100 });
    if (a.result.status !== 'reserved') throw new Error('Expected fence 1');
    await sleep(160);
    const b = await reserveWithIdentity(fixture, raceEnvelope, { leaseMs: 5_000 });
    if (b.result.status !== 'reserved') throw new Error('Expected fence 2');
    expect(b.result.fence).toBe(2);

    // B refuses while A has sent NO callback and zero positive evidence exists.
    await expect(
      reservationRepo.finishAttempt({
        cycleId: b.result.cycleId,
        fence: 2,
        attemptToken: b.result.attemptToken,
        outcome: 'refused',
      }),
    ).resolves.toEqual({ status: 'uncertain', cycleId: b.result.cycleId, fence: 2 });
    expect(await projectUsageEvents(fixture.projectId)).toBe(1);
    await expect(
      reconciliationRepo.reconcileAck({
        cycleId: a.result.cycleId,
        actorId: 'reconciler-test',
        reason: 'missing_evidence_attempt',
        evidenceRef: 'ref:none',
      }),
    ).rejects.toThrow(/positive_durable_evidence_required/);

    // Late A sends stale_uncertain BEFORE late ACK arrives.
    await expect(
      reservationRepo.finishAttempt({
        cycleId: a.result.cycleId,
        fence: 1,
        attemptToken: a.result.attemptToken,
        outcome: 'uncertain',
      }),
    ).resolves.toEqual({
      status: 'stale_recorded',
      cycleId: a.result.cycleId,
      fence: 1,
      positiveEvidence: false,
    });

    // Late durable ACK must monotonically upgrade stale_uncertain -> stale_ack with positiveEvidence: true.
    await expect(
      reservationRepo.finishAttempt({
        cycleId: a.result.cycleId,
        fence: 1,
        attemptToken: a.result.attemptToken,
        outcome: 'ack',
        brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 501, duplicate: false },
      }),
    ).resolves.toEqual({
      status: 'stale_recorded',
      cycleId: a.result.cycleId,
      fence: 1,
      positiveEvidence: true,
    });

    // Late refusal after stale_ack is ignored and cannot downgrade positive evidence.
    await expect(
      reservationRepo.finishAttempt({
        cycleId: a.result.cycleId,
        fence: 1,
        attemptToken: a.result.attemptToken,
        outcome: 'refused',
      }),
    ).resolves.toEqual({
      status: 'callback_ignored',
      cycleId: a.result.cycleId,
      fence: 1,
    });
    await expect(
      operatorReleaseRepo.operatorRelease({
        cycleId: a.result.cycleId,
        actorId: 'owner-test',
        reason: 'should_block_on_upgraded_ack',
        evidenceRef: 'audit:blocked',
        verifiedAttemptFences: [1, 2],
      }),
    ).rejects.toThrow(/positive_evidence_blocks_release/);
    await expect(
      reconciliationRepo.reconcileAck({
        cycleId: a.result.cycleId,
        actorId: 'reconciler-test',
        reason: 'upgraded_stale_ack',
        evidenceRef: 'stream:SPECTRO_ADMITTED:seq:501',
      }),
    ).resolves.toEqual({ status: 'confirmed', cycleId: a.result.cycleId, idempotent: false });

    // B. Expired current owner reports uncertain first, then late ACK upgrades attempt evidence and confirms.
    const expiredEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'expired_then_late_ack'),
    ]);
    const exp = await reserveWithIdentity(fixture, expiredEnvelope, { leaseMs: 100 });
    if (exp.result.status !== 'reserved') throw new Error('Expected exp reservation');
    await sleep(160);
    await expect(
      reservationRepo.finishAttempt({
        cycleId: exp.result.cycleId,
        fence: 1,
        attemptToken: exp.result.attemptToken,
        outcome: 'uncertain',
      }),
    ).resolves.toMatchObject({
      status: 'uncertain',
      fence: 1,
      leaseExpired: true,
      positiveEvidence: false,
    });
    await expect(
      reservationRepo.finishAttempt({
        cycleId: exp.result.cycleId,
        fence: 1,
        attemptToken: exp.result.attemptToken,
        outcome: 'ack',
        brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 502, duplicate: false },
      }),
    ).resolves.toEqual({
      status: 'stale_recorded',
      cycleId: exp.result.cycleId,
      fence: 1,
      positiveEvidence: true,
    });
    await expect(
      reconciliationRepo.reconcileAck({
        cycleId: exp.result.cycleId,
        actorId: 'reconciler-test',
        reason: 'expired_owner_late_ack',
        evidenceRef: 'stream:SPECTRO_ADMITTED:seq:502',
      }),
    ).resolves.toEqual({ status: 'confirmed', cycleId: exp.result.cycleId, idempotent: false });
  }, 15_000);

  it('keeps post-dispatch generic 503 uncertain and confirms via broker evidence (P1-3)', async () => {
    const fixture = await createFixture('post_dispatch_503');
    const pipe = await createIsolatedPipeline('post_dispatch_503');
    const envelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'generic_503'),
    ]);
    const coordinator = new FencedQuotaAdmissionCoordinator({
      custody: custodyV1,
      quotaAdmission: reservationRepo,
      publisher: {
        async publish(env, options) {
          await pipe.sink.publish(env, options);
          throw Object.assign(new Error('transient 503 after store'), { code: '503' });
        },
      },
      leaseMs: 5_000,
      publishTimeoutMs: 1_000,
    });

    await expect(
      coordinator.admit({
        writeKeyId: fixture.writeKeyId,
        projectId: fixture.projectId,
        environment: fixture.environment,
        envelope,
      }),
    ).resolves.toEqual({ status: 'admission_unavailable' });

    const [row] = await sql<
      { readonly cycle_id: string; readonly state: string; readonly sticky_uncertainty: boolean }[]
    >`
      SELECT cycle_id::text AS cycle_id, state, sticky_uncertainty
      FROM quota.admission_reservations
      WHERE project_id = ${fixture.projectId}
    `;
    expect(row).toMatchObject({ state: 'uncertain', sticky_uncertainty: true });
    expect(await projectUsageEvents(fixture.projectId)).toBe(1);

    const worker = new QuotaReconciliationWorker({
      reconciliation: reconciliationRepo,
      findBrokerEvidence: (submissionId) =>
        findJetStreamSubmissionEvidence(nats, submissionId, { streamName: pipe.streamName }),
    });
    const run = await worker.runOnce();
    expect(run.confirmed).toBeGreaterThanOrEqual(1);
    const [confirmed] = await sql<{ readonly state: string }[]>`
      SELECT state FROM quota.admission_reservations WHERE cycle_id = ${Number(row?.cycle_id)}
    `;
    expect(confirmed?.state).toBe('confirmed');
  }, 15_000);

  it('traverses unresolved reservations fairly without starvation across pages (P1-4)', async () => {
    const fixture = await createFixture('fair_reconcile');
    const pipe = await createIsolatedPipeline('fair_reconcile');

    const cycleIds: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const env = makeEnvelope([
        makeCustomEvent(nextEventId(), fixture.projectId, 'production', `stuck_${String(i)}`),
      ]);
      // oxlint-disable-next-line no-await-in-loop -- preserve deterministic cycle_id ordering.
      const r = await reserveWithIdentity(fixture, env, { leaseMs: 5_000 });
      if (r.result.status !== 'reserved') throw new Error('Expected stuck reservation');
      // oxlint-disable-next-line no-await-in-loop -- mark each stuck item uncertain sequentially.
      await reservationRepo.finishAttempt({
        cycleId: r.result.cycleId,
        fence: 1,
        attemptToken: r.result.attemptToken,
        outcome: 'uncertain',
      });
      cycleIds.push(r.result.cycleId);
    }

    // Cycle 4: positive attempt evidence sitting past page 1 (limit 2).
    const posReserved = await reserveWithIdentity(
      fixture,
      makeEnvelope([makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'pos_later')]),
      { leaseMs: 100 },
    );
    if (posReserved.result.status !== 'reserved') throw new Error('Expected positive reservation');
    await sleep(160);
    await reservationRepo.finishAttempt({
      cycleId: posReserved.result.cycleId,
      fence: 1,
      attemptToken: posReserved.result.attemptToken,
      outcome: 'ack',
      brokerAck: { stream: pipe.streamName, sequence: 1, duplicate: false },
    });

    // Cycle 5: broker-evidence-only row sitting past page 1 (limit 2).
    const brokerEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'broker_later'),
    ]);
    const brokerReserved = await reserveWithIdentity(fixture, brokerEnvelope, { leaseMs: 5_000 });
    if (brokerReserved.result.status !== 'reserved') {
      throw new Error('Expected broker reservation');
    }
    await pipe.sink.publish(brokerEnvelope, {
      msgId: brokerReserved.identity.submissionId,
      submissionId: brokerReserved.identity.submissionId,
      admittedAt: brokerReserved.result.candidateMs,
      timeoutMs: 2_000,
    });
    await reservationRepo.finishAttempt({
      cycleId: brokerReserved.result.cycleId,
      fence: 1,
      attemptToken: brokerReserved.result.attemptToken,
      outcome: 'uncertain',
    });

    const worker = new QuotaReconciliationWorker({
      reconciliation: reconciliationRepo,
      limit: 2,
      findBrokerEvidence: (submissionId) =>
        findJetStreamSubmissionEvidence(nats, submissionId, { streamName: pipe.streamName }),
    });

    // Bounded passes must confirm cycle 4 (priority pass) and advance cursor to confirm cycle 5
    // despite 3 permanently unresolved rows ahead of them.
    let sawPosConfirmed = false;
    let sawBrokerConfirmed = false;
    for (let step = 0; step < 6; step += 1) {
      // oxlint-disable-next-line no-await-in-loop -- advance cursor across sequential reconciliation runs.
      await worker.runOnce();
      // oxlint-disable-next-line no-await-in-loop -- check database state after each bounded run.
      const rows = await sql<{ readonly cycle_id: string; readonly state: string }[]>`
        SELECT cycle_id::text AS cycle_id, state
        FROM quota.admission_reservations
        WHERE cycle_id IN ${sql([posReserved.result.cycleId, brokerReserved.result.cycleId])}
      `;
      const stateById = new Map(rows.map((row) => [Number(row.cycle_id), row.state]));
      sawPosConfirmed = stateById.get(posReserved.result.cycleId) === 'confirmed';
      sawBrokerConfirmed = stateById.get(brokerReserved.result.cycleId) === 'confirmed';
      if (sawPosConfirmed && sawBrokerConfirmed) break;
    }
    expect(sawPosConfirmed).toBe(true);
    expect(sawBrokerConfirmed).toBe(true);

    const stuckRows = await sql<{ readonly state: string }[]>`
      SELECT state FROM quota.admission_reservations WHERE cycle_id IN ${sql(cycleIds)}
    `;
    expect(stuckRows.every((row) => row.state === 'uncertain')).toBe(true);

    // Bounded attempt fetching caps returned rows to the latest attemptLimit attempts.
    const multiFenceEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'five_fences'),
    ]);
    let lastCycleId = 0;
    for (let fence = 1; fence <= 5; fence += 1) {
      // oxlint-disable-next-line no-await-in-loop -- step through sequential lease takeovers.
      const res = await reserveWithIdentity(fixture, multiFenceEnvelope, { leaseMs: 60 });
      if (res.result.status !== 'reserved') throw new Error(`Expected fence ${String(fence)}`);
      expect(res.result.fence).toBe(fence);
      lastCycleId = res.result.cycleId;
      if (fence < 5) {
        // oxlint-disable-next-line no-await-in-loop -- wait for lease expiry before next fence takeover.
        await sleep(100);
      }
    }
    const boundedPage = await reconciliationRepo.listUnresolved({
      limit: 10,
      afterCycleId: lastCycleId - 1,
      attemptLimit: 2,
    });
    const multiFenceItem = boundedPage.reservations.find((row) => row.cycleId === lastCycleId);
    expect(multiFenceItem?.attemptsTruncated).toBe(true);
    expect(multiFenceItem?.attempts.map((att) => att.fence)).toEqual([4, 5]);
  }, 20_000);

  it('aborts and rolls back without charging old month when UTC month rolls over during bucket or event-index lock waits (P1-1a)', async () => {
    const fixture = await createFixture('month_rollover_lock_wait');
    const [origPeriodDef] = await sql<{ readonly def: string }[]>`
      SELECT pg_get_functiondef('quota.period_for(timestamptz)'::regprocedure) AS def
    `;
    if (!origPeriodDef?.def) {
      throw new Error('Could not read original quota.period_for definition');
    }

    await sql`
      CREATE TABLE public._test_quota_rollover_boundary (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        offset_months integer NOT NULL DEFAULT 0
      )
    `;
    await sql`INSERT INTO public._test_quota_rollover_boundary (singleton, offset_months) VALUES (true, 0)`;
    await sql`GRANT SELECT ON public._test_quota_rollover_boundary TO spectro_quota_owner`;
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE spectro_quota_owner');
      await tx.unsafe(`
        CREATE OR REPLACE FUNCTION quota.period_for(p_now timestamptz)
        RETURNS timestamptz
        LANGUAGE sql
        VOLATILE
        SET search_path = pg_catalog
        AS $fn$
          SELECT (
            (
              date_trunc('month', p_now AT TIME ZONE 'UTC')
              + make_interval(
                months => coalesce(
                  (SELECT offset_months FROM public._test_quota_rollover_boundary WHERE singleton),
                  0
                )
              )
            ) AT TIME ZONE 'UTC'
          );
        $fn$;
      `);
    });

    try {
      const sharedEvent = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        'production',
        'rollover_seed',
      );
      const seed = await reserveWithIdentity(fixture, makeEnvelope([sharedEvent]), {
        leaseMs: 5_000,
      });
      if (seed.result.status !== 'reserved') throw new Error('Expected seed reservation');
      const month0Iso = new Date(seed.result.periodMs).toISOString();
      await reservationRepo.finishAttempt({
        cycleId: seed.result.cycleId,
        fence: 1,
        attemptToken: seed.result.attemptToken,
        outcome: 'ack',
      });

      // Sub-case 1: month rolls over while blocked on admission_rate_buckets.
      const [bucketBefore] = await sql<{ readonly tokens: string }[]>`
        SELECT tokens::text AS tokens
        FROM quota.admission_rate_buckets
        WHERE scope_type = 'key' AND scope_id = ${fixture.writeKeyId} AND resource = 'bytes'
      `;
      const bucketEnv = makeEnvelope([
        makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'rollover_bucket'),
      ]);
      const bucketIdentity = await createQuotaSubmissionIdentity(custodyV1, {
        projectId: fixture.projectId,
        environment: fixture.environment,
        envelope: bucketEnv,
      });
      let releaseBucket!: () => void;
      const bucketGate = new Promise<void>((resolve) => {
        releaseBucket = resolve;
      });
      let bucketLocked!: (pid: number) => void;
      const bucketLockHeld = new Promise<number>((resolve) => {
        bucketLocked = resolve;
      });
      const bucketBlocker = sql.begin(async (tx) => {
        const [pidRow] = await tx<{ readonly pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx`
          SELECT tokens FROM quota.admission_rate_buckets
          WHERE scope_type = 'key' AND scope_id = ${fixture.writeKeyId} AND resource = 'bytes'
          FOR UPDATE
        `;
        bucketLocked(pidRow?.pid ?? -1);
        await bucketGate;
      });
      const bucketBlockerPid = await bucketLockHeld;
      const bucketReservePromise = reservationRepo.reserve({
        writeKeyId: fixture.writeKeyId,
        ...bucketIdentity,
        leaseMs: 5_000,
      });
      await waitForBlockedWaiter(bucketBlockerPid);
      await sql`UPDATE public._test_quota_rollover_boundary SET offset_months = 1 WHERE singleton`;
      releaseBucket();
      await bucketBlocker;

      await expect(bucketReservePromise).resolves.toEqual({ status: 'quota_unavailable' });
      expect(await projectUsageEvents(fixture.projectId, month0Iso)).toBe(1);
      const [bucketAfterAbort] = await sql<{ readonly tokens: string }[]>`
        SELECT tokens::text AS tokens
        FROM quota.admission_rate_buckets
        WHERE scope_type = 'key' AND scope_id = ${fixture.writeKeyId} AND resource = 'bytes'
      `;
      expect(bucketAfterAbort?.tokens).toBe(bucketBefore?.tokens);
      const [bucketReservations] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM quota.admission_reservations
        WHERE project_id = ${fixture.projectId} AND submission_id = ${bucketIdentity.submissionId}
      `;
      expect(bucketReservations?.count).toBe(0);

      // Immediate retry charges only the new UTC month (M+1).
      const bucketRetry = await reservationRepo.reserve({
        writeKeyId: fixture.writeKeyId,
        ...bucketIdentity,
        leaseMs: 5_000,
      });
      if (bucketRetry.status !== 'reserved') throw new Error('Expected retry reservation in M+1');
      const month1Iso = new Date(bucketRetry.periodMs).toISOString();
      expect(bucketRetry.periodMs).toBeGreaterThan(seed.result.periodMs);
      expect(await projectUsageEvents(fixture.projectId, month0Iso)).toBe(1);
      expect(await projectUsageEvents(fixture.projectId, month1Iso)).toBe(1);

      // Sub-case 2: month rolls over while blocked on event_admission_index.
      const indexSibling = makeCustomEvent(
        nextEventId(),
        fixture.projectId,
        'production',
        'rollover_index_sibling',
      );
      const indexEnv = makeEnvelope([sharedEvent, indexSibling]);
      const indexIdentity = await createQuotaSubmissionIdentity(custodyV1, {
        projectId: fixture.projectId,
        environment: fixture.environment,
        envelope: indexEnv,
      });
      let releaseIndex!: () => void;
      const indexGate = new Promise<void>((resolve) => {
        releaseIndex = resolve;
      });
      let indexLocked!: (pid: number) => void;
      const indexLockHeld = new Promise<number>((resolve) => {
        indexLocked = resolve;
      });
      const indexBlocker = sql.begin(async (tx) => {
        const [pidRow] = await tx<{ readonly pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx`
          SELECT event_id FROM quota.event_admission_index
          WHERE project_id = ${fixture.projectId} AND event_id = ${sharedEvent.id}::uuid
          FOR UPDATE
        `;
        indexLocked(pidRow?.pid ?? -1);
        await indexGate;
      });
      const indexBlockerPid = await indexLockHeld;
      const indexReservePromise = reservationRepo.reserve({
        writeKeyId: fixture.writeKeyId,
        ...indexIdentity,
        leaseMs: 5_000,
      });
      await waitForBlockedWaiter(indexBlockerPid);
      await sql`UPDATE public._test_quota_rollover_boundary SET offset_months = 2 WHERE singleton`;
      releaseIndex();
      await indexBlocker;

      await expect(indexReservePromise).resolves.toEqual({ status: 'quota_unavailable' });
      expect(await projectUsageEvents(fixture.projectId, month1Iso)).toBe(1);
      const [indexReservations] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM quota.admission_reservations
        WHERE project_id = ${fixture.projectId} AND submission_id = ${indexIdentity.submissionId}
      `;
      expect(indexReservations?.count).toBe(0);
      const [siblingRows] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId} AND event_id = ${indexSibling.id}::uuid
      `;
      expect(siblingRows?.count).toBe(0);

      // Immediate retry reserves cleanly in M+2 leaving M+1 untouched.
      const indexRetry = await reservationRepo.reserve({
        writeKeyId: fixture.writeKeyId,
        ...indexIdentity,
        leaseMs: 5_000,
      });
      if (indexRetry.status !== 'reserved') throw new Error('Expected retry reservation in M+2');
      const month2Iso = new Date(indexRetry.periodMs).toISOString();
      expect(indexRetry.periodMs).toBeGreaterThan(bucketRetry.periodMs);
      expect(await projectUsageEvents(fixture.projectId, month1Iso)).toBe(1);
      expect(await projectUsageEvents(fixture.projectId, month2Iso)).toBe(2);
    } finally {
      await sql.begin(async (tx) => {
        await tx.unsafe('SET LOCAL ROLE spectro_quota_owner');
        await tx.unsafe(origPeriodDef.def);
      });
      await sql`DROP TABLE IF EXISTS public._test_quota_rollover_boundary`;
    }
  }, 20_000);

  it('rejects fenced deliveries without EventAdmissionPort with zero writes, observations, or ACKs (P1-7)', async () => {
    const fixture = await createFixture('fenced_no_port');
    const pipe = await createIsolatedPipeline('fenced_no_port');
    const errEvent = makeErrorEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'Fenced missing port boom',
    );
    const customEvent = makeCustomEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'fenced_custom',
    );
    const mixedEnvelope = makeEnvelope([errEvent, customEvent]);
    const reserved = await reserveWithIdentity(fixture, mixedEnvelope, { leaseMs: 5_000 });
    if (reserved.result.status !== 'reserved') throw new Error('Expected reservation');
    await pipe.sink.publish(mixedEnvelope, {
      msgId: reserved.identity.submissionId,
      submissionId: reserved.identity.submissionId,
      admittedAt: reserved.result.candidateMs,
      timeoutMs: 2_000,
    });
    await reservationRepo.finishAttempt({
      cycleId: reserved.result.cycleId,
      fence: 1,
      attemptToken: reserved.result.attemptToken,
      outcome: 'ack',
    });

    const unverifiedWorker = new ProcessorWorker(
      pipe.source,
      new EventProcessor(clickhouseWriter, Date.now, undefined, observer),
      100,
    );
    await expect(unverifiedWorker.runOnce(2_000)).rejects.toMatchObject({
      name: 'EventAdmissionVerificationError',
      code: 'verification_unavailable',
    });
    expect(await queryClickHouseEvents(fixture.projectId, [errEvent.id, customEvent.id])).toEqual(
      [],
    );
    const [obsCount] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count
      FROM issue_occurrence_observations
      WHERE project_id = ${fixture.projectId}
    `;
    expect(obsCount?.count).toBe(0);

    // After attaching PostgresEventAdmissionRepository, redelivery succeeds with per-event admission time.
    const verifiedWorker = new ProcessorWorker(
      pipe.source,
      new EventProcessor(
        clickhouseWriter,
        Date.now,
        undefined,
        observer,
        new PostgresEventAdmissionRepository(sql, custodyV1),
      ),
      100,
    );
    await expect(verifiedWorker.runOnce(2_000)).resolves.toMatchObject({
      status: 'processed',
      processed: 2,
    });
    const written = await queryClickHouseEvents(fixture.projectId, [errEvent.id, customEvent.id]);
    expect(written).toHaveLength(2);
  }, 20_000);

  it('requires contiguous attempt history and exact fence proof for operator_release (P2-8)', async () => {
    const fixture = await createFixture('contiguous_fences');
    // Create a clean 3-fence cycle and delete middle fence 2 to simulate incomplete attempt history.
    const gapEnvelope = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'three_fence_gap'),
    ]);
    const g1 = await reserveWithIdentity(fixture, gapEnvelope, { leaseMs: 100 });
    if (g1.result.status !== 'reserved') throw new Error('Expected g1');
    await sleep(140);
    const g2 = await reserveWithIdentity(fixture, gapEnvelope, { leaseMs: 100 });
    if (g2.result.status !== 'reserved') throw new Error('Expected g2');
    await sleep(140);
    const g3 = await reserveWithIdentity(fixture, gapEnvelope, { leaseMs: 100 });
    if (g3.result.status !== 'reserved') throw new Error('Expected g3');
    await sleep(140);

    // Extra unexpected fence in supplied proof fails closed.
    await expect(
      operatorReleaseRepo.operatorRelease({
        cycleId: g3.result.cycleId,
        actorId: 'owner-test',
        reason: 'unexpected_extra_fence',
        evidenceRef: 'audit:extra',
        verifiedAttemptFences: [1, 2, 3, 4],
      }),
    ).rejects.toThrow(/unverified_attempts_remain/);

    // Missing middle attempt row fails closed with incomplete_attempt_history.
    await sql`
      DELETE FROM quota.admission_attempts
      WHERE cycle_id = ${g3.result.cycleId} AND fence = 2
    `;
    await expect(
      operatorReleaseRepo.operatorRelease({
        cycleId: g3.result.cycleId,
        actorId: 'owner-test',
        reason: 'missing_middle_attempt',
        evidenceRef: 'audit:gap',
        verifiedAttemptFences: [1, 3],
      }),
    ).rejects.toThrow(/incomplete_attempt_history/);
    expect(await projectUsageEvents(fixture.projectId)).toBe(1);
  }, 15_000);

  it('preserves legacy-zero first_admission_ms across rebatch, finish_attempt refusal, operator_release, and retry (P2-9)', async () => {
    const fixture = await createFixture('legacy_zero_release');
    const legacyEvent = makeCustomEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'legacy_zero',
      Date.parse('2025-01-01T00:00:00.000Z'),
    );
    const legacyDigest = await custodyV1.computeMac(1, encodeEventDigestBytes(legacyEvent));

    // Seed a real legacy-zero confirmed event identity with a synthetic legacy cycle row (no active link needed).
    const [legacyCycle] = await sql<{ readonly cycle_id: string }[]>`
      INSERT INTO quota.admission_submissions (
        project_id, environment, submission_id, batch_digest, digest_key_version
      ) VALUES (
        ${fixture.projectId}, 'production', ${'f'.repeat(64)}, ${'e'.repeat(64)}, 1
      )
      RETURNING project_id;
    `.then(async () => {
      return sql<{ readonly cycle_id: string }[]>`
        INSERT INTO quota.admission_reservations (
          project_id, environment, submission_id, cycle_seq, period_start, candidate_ms,
          reserved_events, reserved_bytes, mode, state, sticky_uncertainty, fence, positive_evidence
        ) VALUES (
          ${fixture.projectId}, 'production', ${'f'.repeat(64)}, 1,
          '2025-01-01T00:00:00.000Z'::timestamptz, 0, 1, 100, 'enforce', 'confirmed', false, 0, true
        )
        RETURNING cycle_id::text AS cycle_id
      `;
    });
    const legacyEpoch = Number(legacyCycle?.cycle_id);
    await sql`
      INSERT INTO quota.event_admission_index (
        project_id, environment, event_id, digest, digest_key_version, epoch,
        first_admission_ms, state, tombstone, tombstone_ms
      ) VALUES (
        ${fixture.projectId}, 'production', ${legacyEvent.id}::uuid, ${legacyDigest}, 1,
        ${legacyEpoch}, 0, 'confirmed', false, NULL
      )
    `;

    // Rebatch legacy-zero event with a fresh event, then refuse on fence 1 via finishAttempt.
    const freshEvent = makeCustomEvent(
      nextEventId(),
      fixture.projectId,
      'production',
      'fresh_sibling',
    );
    const rebatchEnvelope = makeEnvelope([legacyEvent, freshEvent]);
    const r1 = await reserveWithIdentity(fixture, rebatchEnvelope, { leaseMs: 5_000 });
    if (r1.result.status !== 'reserved') throw new Error('Expected r1');
    await expect(
      reservationRepo.finishAttempt({
        cycleId: r1.result.cycleId,
        fence: 1,
        attemptToken: r1.result.attemptToken,
        outcome: 'refused',
      }),
    ).resolves.toEqual({ status: 'released', cycleId: r1.result.cycleId, fence: 1 });

    const [legacyAfterRefuse] = await sql<
      { readonly state: string; readonly first_admission_ms: string | null }[]
    >`
      SELECT state, first_admission_ms::text AS first_admission_ms
      FROM quota.event_admission_index
      WHERE project_id = ${fixture.projectId} AND event_id = ${legacyEvent.id}::uuid
    `;
    const [freshAfterRefuse] = await sql<
      { readonly state: string; readonly first_admission_ms: string | null }[]
    >`
      SELECT state, first_admission_ms::text AS first_admission_ms
      FROM quota.event_admission_index
      WHERE project_id = ${fixture.projectId} AND event_id = ${freshEvent.id}::uuid
    `;
    expect(legacyAfterRefuse).toEqual({ state: 'confirmed', first_admission_ms: '0' });
    expect(freshAfterRefuse).toEqual({ state: 'released', first_admission_ms: null });

    // Rebatch again, mark uncertain, then release via operator_release.
    const r2 = await reserveWithIdentity(fixture, rebatchEnvelope, { leaseMs: 100 });
    if (r2.result.status !== 'reserved') throw new Error('Expected r2');
    await sleep(160);
    await expect(
      operatorReleaseRepo.operatorRelease({
        cycleId: r2.result.cycleId,
        actorId: 'owner-test',
        reason: 'verified_not_stored',
        evidenceRef: 'audit:legacy-zero',
        verifiedAttemptFences: [1],
      }),
    ).resolves.toEqual({ status: 'released', cycleId: r2.result.cycleId, idempotent: false });

    const [legacyAfterOpRelease] = await sql<
      { readonly state: string; readonly first_admission_ms: string | null }[]
    >`
      SELECT state, first_admission_ms::text AS first_admission_ms
      FROM quota.event_admission_index
      WHERE project_id = ${fixture.projectId} AND event_id = ${legacyEvent.id}::uuid
    `;
    expect(legacyAfterOpRelease).toEqual({ state: 'confirmed', first_admission_ms: '0' });

    // Retry assigns fresh candidate_ms only to freshEvent while preserving legacy-zero 0.
    const r3 = await reserveWithIdentity(fixture, rebatchEnvelope, { leaseMs: 5_000 });
    if (r3.result.status !== 'reserved') throw new Error('Expected r3');
    await reservationRepo.finishAttempt({
      cycleId: r3.result.cycleId,
      fence: 1,
      attemptToken: r3.result.attemptToken,
      outcome: 'ack',
    });

    const verified = await new PostgresEventAdmissionRepository(sql, custodyV1).resolveAndVerify([
      legacyEvent,
      freshEvent,
    ]);
    expect(verified.map((row) => ({ id: row.eventId, first: row.firstAdmissionMs }))).toEqual([
      { id: legacyEvent.id, first: 0 },
      { id: freshEvent.id, first: r3.result.candidateMs },
    ]);
  }, 15_000);

  it('discovers sparse unresolved positive reservations via partial index without scanning confirmed history (P2)', async () => {
    const fixture = await createFixture('sparse_positive_index');

    // 1. Seed 25 confirmed reservations.
    for (let i = 0; i < 25; i += 1) {
      const env = makeEnvelope([
        makeCustomEvent(nextEventId(), fixture.projectId, 'production', `confirmed_${String(i)}`),
      ]);
      // oxlint-disable-next-line no-await-in-loop -- deterministic cycle ordering.
      const r = await reserveWithIdentity(fixture, env, { leaseMs: 5_000 });
      if (r.result.status !== 'reserved') throw new Error('Expected confirmed reservation');
      // oxlint-disable-next-line no-await-in-loop -- confirm sequentially.
      await reservationRepo.finishAttempt({
        cycleId: r.result.cycleId,
        fence: 1,
        attemptToken: r.result.attemptToken,
        outcome: 'ack',
      });
    }

    // 2. Seed 6 unresolved non-positive uncertain reservations.
    const nonPositiveCycleIds: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const env = makeEnvelope([
        makeCustomEvent(nextEventId(), fixture.projectId, 'production', `non_pos_${String(i)}`),
      ]);
      // oxlint-disable-next-line no-await-in-loop -- deterministic cycle ordering.
      const r = await reserveWithIdentity(fixture, env, { leaseMs: 5_000 });
      if (r.result.status !== 'reserved') throw new Error('Expected non-positive reservation');
      // oxlint-disable-next-line no-await-in-loop -- mark uncertain sequentially.
      await reservationRepo.finishAttempt({
        cycleId: r.result.cycleId,
        fence: 1,
        attemptToken: r.result.attemptToken,
        outcome: 'uncertain',
      });
      nonPositiveCycleIds.push(r.result.cycleId);
    }

    // 3. Seed 3 sparse unresolved positive reservations:
    // First via stale fence-1 ACK while fence 2 still holds an active lease.
    const stalePosEnv = makeEnvelope([
      makeCustomEvent(nextEventId(), fixture.projectId, 'production', 'sparse_stale_pos'),
    ]);
    const stale1 = await reserveWithIdentity(fixture, stalePosEnv, { leaseMs: 60 });
    if (stale1.result.status !== 'reserved') throw new Error('Expected stale1');
    await sleep(100);
    const active2 = await reserveWithIdentity(fixture, stalePosEnv, { leaseMs: 5_000 });
    if (active2.result.status !== 'reserved') throw new Error('Expected active2');
    const [beforeStaleAck] = await sql<
      {
        readonly state: string;
        readonly fence: number;
        readonly attempt_token: string;
        readonly lease_expires_at: string;
      }[]
    >`
      SELECT state, fence::int AS fence, attempt_token, lease_expires_at::text AS lease_expires_at
      FROM quota.admission_reservations
      WHERE cycle_id = ${active2.result.cycleId}
    `;
    await expect(
      reservationRepo.finishAttempt({
        cycleId: stale1.result.cycleId,
        fence: 1,
        attemptToken: stale1.result.attemptToken,
        outcome: 'ack',
        brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 901, duplicate: false },
      }),
    ).resolves.toEqual({
      status: 'stale_recorded',
      cycleId: stale1.result.cycleId,
      fence: 1,
      positiveEvidence: true,
    });
    const [afterStaleAck] = await sql<
      {
        readonly state: string;
        readonly fence: number;
        readonly attempt_token: string;
        readonly lease_expires_at: string;
        readonly positive_evidence: boolean;
      }[]
    >`
      SELECT
        state,
        fence::int AS fence,
        attempt_token,
        lease_expires_at::text AS lease_expires_at,
        positive_evidence
      FROM quota.admission_reservations
      WHERE cycle_id = ${active2.result.cycleId}
    `;
    expect(afterStaleAck).toEqual({
      ...beforeStaleAck,
      positive_evidence: true,
    });

    // Next two via expired current-owner ACKs.
    const positiveCycleIds: number[] = [active2.result.cycleId];
    for (let i = 0; i < 2; i += 1) {
      const env = makeEnvelope([
        makeCustomEvent(nextEventId(), fixture.projectId, 'production', `expired_pos_${String(i)}`),
      ]);
      // oxlint-disable-next-line no-await-in-loop -- deterministic cycle ordering.
      const r = await reserveWithIdentity(fixture, env, { leaseMs: 60 });
      if (r.result.status !== 'reserved') throw new Error('Expected expired-pos reservation');
      // oxlint-disable-next-line no-await-in-loop -- wait for lease expiry.
      await sleep(100);
      // oxlint-disable-next-line no-await-in-loop -- record expired positive ACK.
      await expect(
        reservationRepo.finishAttempt({
          cycleId: r.result.cycleId,
          fence: 1,
          attemptToken: r.result.attemptToken,
          outcome: 'ack',
          brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 902 + i, duplicate: false },
        }),
      ).resolves.toMatchObject({
        status: 'uncertain',
        leaseExpired: true,
        positiveEvidence: true,
      });
      positiveCycleIds.push(r.result.cycleId);
    }

    const [indexRow] = await sql<{ readonly indexname: string }[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'quota'
        AND tablename = 'admission_reservations'
        AND indexname = 'admission_reservations_unresolved_positive_cycle_idx'
    `;
    expect(indexRow?.indexname).toBe('admission_reservations_unresolved_positive_cycle_idx');

    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL plan_cache_mode = force_generic_plan');
      await tx.unsafe('SET LOCAL enable_seqscan = off');
      await tx.unsafe(`
        PREPARE list_pos_plan (bigint, integer) AS
        SELECT r.cycle_id
        FROM quota.admission_reservations AS r
        WHERE r.state IN ('reserved', 'publishing', 'uncertain')
          AND r.positive_evidence
          AND r.cycle_id > $1
        ORDER BY r.cycle_id
        LIMIT $2
      `);
      await tx.unsafe(`
        PREPARE list_all_plan (bigint, integer) AS
        SELECT r.cycle_id
        FROM quota.admission_reservations AS r
        WHERE r.state IN ('reserved', 'publishing', 'uncertain')
          AND r.cycle_id > $1
        ORDER BY r.cycle_id
        LIMIT $2
      `);
      try {
        const posPlanRows = await tx<{ readonly 'QUERY PLAN': string }[]>`
          EXPLAIN (FORMAT TEXT) EXECUTE list_pos_plan(0, 3)
        `;
        const allPlanRows = await tx<{ readonly 'QUERY PLAN': string }[]>`
          EXPLAIN (FORMAT TEXT) EXECUTE list_all_plan(0, 3)
        `;
        const posPlan = posPlanRows.map((row) => row['QUERY PLAN']).join('\n');
        const allPlan = allPlanRows.map((row) => row['QUERY PLAN']).join('\n');
        expect(posPlan).toContain('admission_reservations_unresolved_positive_cycle_idx');
        expect(posPlan).toContain('Index Cond: (cycle_id > $1)');
        expect(posPlan).not.toMatch(/Filter:.*cycle_id/);
        expect(allPlan).toContain('admission_reservations_unresolved_cycle_idx');
        expect(allPlan).toContain('Index Cond: (cycle_id > $1)');
        expect(allPlan).not.toMatch(/Filter:.*cycle_id/);

        const genericPosPage = await new PostgresQuotaReconciliationRepository(tx).listUnresolved({
          limit: 2,
          afterCycleId: positiveCycleIds[0]! - 1,
          positiveOnly: true,
        });
        expect(genericPosPage.reservations.map((row) => row.cycleId)).toEqual(
          positiveCycleIds.slice(0, 2),
        );
      } finally {
        await tx.unsafe('DEALLOCATE list_pos_plan');
        await tx.unsafe('DEALLOCATE list_all_plan');
      }
    });

    const firstPosPage = await reconciliationRepo.listUnresolved({
      limit: 2,
      afterCycleId: positiveCycleIds[0]! - 1,
      positiveOnly: true,
    });
    expect(firstPosPage.reservations.map((row) => row.cycleId)).toEqual(
      positiveCycleIds.slice(0, 2),
    );
    expect(firstPosPage.hasMore).toBe(true);
    expect(firstPosPage.nextCursorCycleId).toBe(positiveCycleIds[1]);

    const secondPosPage = await reconciliationRepo.listUnresolved({
      limit: 2,
      afterCycleId: firstPosPage.nextCursorCycleId,
      positiveOnly: true,
    });
    expect(secondPosPage.reservations.map((row) => row.cycleId)).toEqual(positiveCycleIds.slice(2));
    expect(secondPosPage.hasMore).toBe(false);
    expect(secondPosPage.nextCursorCycleId).toBeNull();

    const worker = new QuotaReconciliationWorker({
      reconciliation: reconciliationRepo,
      limit: 2,
    });
    let allPositiveConfirmed = false;
    for (let step = 0; step < 10; step += 1) {
      // oxlint-disable-next-line no-await-in-loop -- advance worker passes sequentially.
      await worker.runOnce();
      // oxlint-disable-next-line no-await-in-loop -- verify state after each bounded pass.
      const rows = await sql<{ readonly state: string }[]>`
        SELECT state FROM quota.admission_reservations WHERE cycle_id IN ${sql(positiveCycleIds)}
      `;
      if (rows.length === 3 && rows.every((row) => row.state === 'confirmed')) {
        allPositiveConfirmed = true;
        break;
      }
    }
    expect(allPositiveConfirmed).toBe(true);

    const nonPositiveAfter = await sql<{ readonly state: string }[]>`
      SELECT state FROM quota.admission_reservations WHERE cycle_id IN ${sql(nonPositiveCycleIds)}
    `;
    expect(nonPositiveAfter.every((row) => row.state === 'uncertain')).toBe(true);
  }, 20_000);
});
