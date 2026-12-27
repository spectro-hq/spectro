import { createHash, randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createApiApp,
  PostgresApiTokenStore,
  PostgresAuthControlPlane,
  PostgresProjectUsageStore,
  type HostedAuthOptions,
  type ProjectUsageSummary,
} from '@spectro/api';
import {
  PostgresQuotaAdmissionRepository,
  PostgresQuotaOperatorReleaseRepository,
  PostgresQuotaReconciliationRepository,
} from '@spectro/ingest';
import { LocalTestQuotaCustody, createQuotaSubmissionIdentity } from '@spectro/pipeline';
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
const sql = postgres(POSTGRES_URL, { max: 10 });

const controlPlane = new PostgresAuthControlPlane(sql);
const apiTokens = new PostgresApiTokenStore(sql);
const usageStore = new PostgresProjectUsageStore(sql);
const admissionRepo = new PostgresQuotaAdmissionRepository(sql);
const reconciliationRepo = new PostgresQuotaReconciliationRepository(sql);

const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
const custody = LocalTestQuotaCustody.create({
  currentVersion: 1,
  keys: new Map([[1, Buffer.from('quota-pr5-usage-integration-key-v1-0123456789')]]),
});

const organizationIds: string[] = [];
const projectIds: string[] = [];
const userIds: string[] = [];
let nextEventNumber = 1;

function nextEventId(): string {
  const id = `019e0000-0000-7000-8000-${nextEventNumber.toString(16).padStart(12, '0')}`;
  nextEventNumber += 1;
  return id;
}

function makeEnvelope(projectId: string, environment: string, label: string): Envelope {
  const event: SpectroEvent<'custom'> = {
    id: nextEventId(),
    type: 'custom',
    name: 'quota_usage_test',
    version: EVENT_VERSION,
    timestamp: Date.now(),
    context: {
      sdk: { name: '@spectro/integration-test', version: '0.1.0' },
      project: { id: projectId },
      environment,
    },
    payload: { properties: { label } },
  };
  return {
    version: ENVELOPE_VERSION,
    sentAt: Date.now(),
    items: [{ type: 'event', payload: event }],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function setQuotaMode(mode: 'off' | 'shadow' | 'enforce'): Promise<void> {
  await sql`
    UPDATE quota.service_switches
    SET quota_mode = ${mode}, updated_at = clock_timestamp()
    WHERE singleton
  `;
}

async function createOrgAndProject(
  label: string,
  environments: readonly string[] = ['production', 'staging'],
): Promise<{
  readonly organizationId: string;
  readonly projectId: string;
  readonly writeKeys: Readonly<Record<string, string>>;
}> {
  const token = `${label}_${suffix}`;
  const organizationId = `org_u5_${token}`;
  const projectId = `prj_u5_${token}`;
  const ownerId = userIds[0];
  if (ownerId === undefined) throw new Error('Owner fixture user not initialized');
  await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, ${`Usage ${label}`})`;
  await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${organizationId}, ${`Usage ${label}`})`;
  const writeKeys: Record<string, string> = {};
  for (const environment of environments) {
    // oxlint-disable-next-line no-await-in-loop -- sequential fixture inserts.
    await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${environment})`;
    const keyId = `key_u5_${token}_${environment}`;
    const verifier = createHash('sha256').update(`usage-fixture-${keyId}`).digest();
    // oxlint-disable-next-line no-await-in-loop -- sequential fixture inserts.
    await sql`
      INSERT INTO project_write_keys (
        id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
      ) VALUES (
        ${keyId}, ${projectId}, ${environment}, ${`Key ${environment}`}, ${verifier},
        'usage_hint', ${sql.json([])}, ${ownerId}
      )
    `;
    writeKeys[environment] = keyId;
  }
  organizationIds.push(organizationId);
  projectIds.push(projectId);
  return { organizationId, projectId, writeKeys };
}

async function insertPolicy(
  projectId: string,
  options: {
    readonly mode: 'off' | 'shadow' | 'enforce';
    readonly monthlyEvents: number;
    readonly monthlyBytes: number;
    readonly revision?: number;
  },
): Promise<void> {
  await sql`
    INSERT INTO quota.project_admission_policies (
      project_id, revision, mode, monthly_events, monthly_bytes,
      key_event_capacity, key_event_refill,
      project_event_capacity, project_event_refill,
      key_byte_capacity, key_byte_refill,
      project_byte_capacity, project_byte_refill,
      current_digest_version, operator_audit_ref
    ) VALUES (
      ${projectId}, ${options.revision ?? 1}, ${options.mode},
      ${options.monthlyEvents}, ${options.monthlyBytes},
      100, 20, 500, 100, 1048576, 262144, 4194304, 1048576,
      1, 'quota-pr5-usage-fixture'
    )
  `;
}

async function createSessionCookie(userId: string): Promise<string> {
  const session = await controlPlane.createSession({
    userId,
    expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
  });
  return `__Host-spectro-session=${session}`;
}

suite('quota usage read function, API authorization, and lifecycle accuracy (ADR-067 PR 5)', () => {
  const hostedAuth: HostedAuthOptions = {
    publicOrigin: 'https://console.spectro.example',
    csrfSecret: 'a-secret-with-at-least-thirty-two-bytes',
    oidc: {
      authorizationUrl: async () => new URL('https://issuer.example/authorize'),
      exchange: async () => ({ issuer: 'https://issuer.example', subject: 'usage-test' }),
    },
    controlPlane,
  };
  const app = createApiApp({
    hostedAuth,
    projectUsageStore: usageStore,
    machineTokenAuthorizer: apiTokens,
  });

  const ownerUserId = `usr_u5_owner_${suffix}`;
  const adminUserId = `usr_u5_admin_${suffix}`;
  const memberUserId = `usr_u5_member_${suffix}`;
  const viewerUserId = `usr_u5_viewer_${suffix}`;
  const outsiderUserId = `usr_u5_outsider_${suffix}`;
  const disabledUserId = `usr_u5_disabled_${suffix}`;

  beforeAll(async () => {
    for (const id of [
      ownerUserId,
      adminUserId,
      memberUserId,
      viewerUserId,
      outsiderUserId,
      disabledUserId,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- create users sequentially.
      await sql`INSERT INTO console_users (id) VALUES (${id})`;
      userIds.push(id);
    }
    await sql`UPDATE console_users SET disabled_at = now() WHERE id = ${disabledUserId}`;
  });

  afterAll(async () => {
    await app.close();
    await setQuotaMode('off');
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
               SELECT id FROM public.project_write_keys
               WHERE project_id IN ${sql(projectIds)}
             )
           )
      `;
    }
    if (organizationIds.length > 0) {
      await sql`DELETE FROM api_token_environments WHERE token_id IN (SELECT id FROM api_tokens WHERE organization_id IN ${sql(organizationIds)})`;
      await sql`DELETE FROM api_token_projects WHERE token_id IN (SELECT id FROM api_tokens WHERE organization_id IN ${sql(organizationIds)})`;
      await sql`DELETE FROM api_tokens WHERE organization_id IN ${sql(organizationIds)}`;
    }
    if (projectIds.length > 0) {
      await sql`DELETE FROM project_write_keys WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM project_environments WHERE project_id IN ${sql(projectIds)}`;
      await sql`DELETE FROM projects WHERE id IN ${sql(projectIds)}`;
    }
    if (organizationIds.length > 0) {
      await sql`DELETE FROM workspace_audit_log WHERE organization_id IN ${sql(organizationIds)}`;
      await sql`DELETE FROM organization_memberships WHERE organization_id IN ${sql(organizationIds)}`;
      await sql`DELETE FROM organizations WHERE id IN ${sql(organizationIds)}`;
    }
    if (userIds.length > 0) {
      await sql`DELETE FROM console_sessions WHERE user_id IN ${sql(userIds)}`;
      await sql`DELETE FROM console_users WHERE id IN ${sql(userIds)}`;
    }
    await sql.end({ timeout: 2 });
  });

  it('handles no policy row, off-mode policy, and shadow over-limit usage cleanly', async () => {
    const noPolicy = await createOrgAndProject('nopol');
    const offPolicy = await createOrgAndProject('offpol');
    await insertPolicy(offPolicy.projectId, {
      mode: 'off',
      monthlyEvents: 100,
      monthlyBytes: 1_048_576,
      revision: 2,
    });
    const shadow = await createOrgAndProject('shadow');
    await insertPolicy(shadow.projectId, {
      mode: 'shadow',
      monthlyEvents: 1,
      monthlyBytes: 1_024,
      revision: 4,
    });

    await setQuotaMode('off');
    const noPolicyCookie = await createSessionCookie(ownerUserId);
    await sql`
      INSERT INTO organization_memberships (organization_id, user_id, role)
      VALUES (${noPolicy.organizationId}, ${ownerUserId}, 'owner')
    `;
    const noPolicyOffRes = await app.inject({
      method: 'GET',
      url: `/v1/projects/${noPolicy.projectId}/usage`,
      headers: { cookie: noPolicyCookie },
    });
    expect(noPolicyOffRes.statusCode).toBe(200);
    expect(noPolicyOffRes.headers['cache-control']).toBe('no-store');
    expect(noPolicyOffRes.json<ProjectUsageSummary>()).toMatchObject({
      projectId: noPolicy.projectId,
      policyRevision: null,
      mode: 'off',
      events: { confirmed: 0, pending: 0, limit: null, remaining: null },
      bytes: { confirmed: 0, pending: 0, limit: null, remaining: null, unit: 'bytes' },
      environments: [],
      previousPeriodsPendingCount: 0,
    });

    await sql`
      INSERT INTO organization_memberships (organization_id, user_id, role)
      VALUES (${offPolicy.organizationId}, ${ownerUserId}, 'owner')
    `;
    const offPolicyUsage = await usageStore.getForProject({ projectId: offPolicy.projectId });
    expect(offPolicyUsage).toMatchObject({
      projectId: offPolicy.projectId,
      policyRevision: 2,
      mode: 'off',
      events: { confirmed: 0, pending: 0, limit: null, remaining: null },
      bytes: { confirmed: 0, pending: 0, limit: null, remaining: null, unit: 'bytes' },
    });

    // When global quota_mode is shadow or enforce, a missing project policy row
    // must fail closed with quota_unavailable (matching quota.admit()).
    for (const activeMode of ['shadow', 'enforce'] as const) {
      // oxlint-disable-next-line no-await-in-loop -- toggle global mode sequentially.
      await setQuotaMode(activeMode);
      // oxlint-disable-next-line no-await-in-loop -- inspect raw DB payload per mode.
      const [rawNoPolicy] = await sql<{ readonly usage: unknown }[]>`
        SELECT quota.get_project_usage(${noPolicy.projectId}) AS usage
      `;
      expect(rawNoPolicy?.usage).toEqual({ status: 'quota_unavailable' });

      // oxlint-disable-next-line no-await-in-loop -- verify HTTP 503 mapping per mode.
      const missingPolicyRes = await app.inject({
        method: 'GET',
        url: `/v1/projects/${noPolicy.projectId}/usage`,
        headers: { cookie: noPolicyCookie },
      });
      expect(missingPolicyRes.statusCode).toBe(503);
      expect(missingPolicyRes.headers['cache-control']).toBe('no-store');
      expect(missingPolicyRes.json()).toEqual({
        error: {
          code: 'quota_unavailable',
          message: 'Quota accounting is currently unavailable for this project.',
        },
      });

      // An explicit project policy row with mode = 'off' remains a valid 'off' response.
      // oxlint-disable-next-line no-await-in-loop -- verify explicit off override per mode.
      const explicitOffRes = await app.inject({
        method: 'GET',
        url: `/v1/projects/${offPolicy.projectId}/usage`,
        headers: { cookie: noPolicyCookie },
      });
      expect(explicitOffRes.statusCode).toBe(200);
      expect(explicitOffRes.json<ProjectUsageSummary>()).toMatchObject({
        projectId: offPolicy.projectId,
        policyRevision: 2,
        mode: 'off',
        events: { confirmed: 0, pending: 0, limit: null, remaining: null },
        bytes: { confirmed: 0, pending: 0, limit: null, remaining: null, unit: 'bytes' },
      });
    }

    await setQuotaMode('shadow');
    const shadowIdentity1 = await createQuotaSubmissionIdentity(custody, {
      projectId: shadow.projectId,
      environment: 'production',
      envelope: makeEnvelope(shadow.projectId, 'production', 'shadow-1'),
    });
    const shadowIdentity2 = await createQuotaSubmissionIdentity(custody, {
      projectId: shadow.projectId,
      environment: 'production',
      envelope: makeEnvelope(shadow.projectId, 'production', 'shadow-2'),
    });
    const r1 = await admissionRepo.reserve({
      writeKeyId: shadow.writeKeys.production!,
      ...shadowIdentity1,
      leaseMs: 5_000,
    });
    const r2 = await admissionRepo.reserve({
      writeKeyId: shadow.writeKeys.production!,
      ...shadowIdentity2,
      leaseMs: 5_000,
    });
    if (r1.status !== 'reserved' || r2.status !== 'reserved') {
      throw new Error('Expected shadow reservations');
    }
    await admissionRepo.finishAttempt({
      cycleId: r1.cycleId,
      fence: r1.fence,
      attemptToken: r1.attemptToken,
      outcome: 'ack',
      brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 1, duplicate: false },
    });
    await admissionRepo.finishAttempt({
      cycleId: r2.cycleId,
      fence: r2.fence,
      attemptToken: r2.attemptToken,
      outcome: 'ack',
      brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 2, duplicate: false },
    });

    const shadowUsage = await usageStore.getForProject({ projectId: shadow.projectId });
    expect(shadowUsage).toMatchObject({
      projectId: shadow.projectId,
      policyRevision: 4,
      mode: 'shadow',
      events: { confirmed: 2, pending: 0, limit: 1, remaining: 0 },
      bytes: {
        confirmed: shadowIdentity1.canonicalBytes + shadowIdentity2.canonicalBytes,
        pending: 0,
        limit: 1_024,
        remaining: Math.max(
          1_024 - shadowIdentity1.canonicalBytes - shadowIdentity2.canonicalBytes,
          0,
        ),
        unit: 'bytes',
      },
      previousPeriodsPendingCount: 0,
    });
  });

  it('tracks reserve, duplicate, ACK, release, uncertainty takeover, reconcileAck, UTC rollover, and operator release accurately', async () => {
    await setQuotaMode('enforce');
    const fixture = await createOrgAndProject('lifecycle', ['production', 'staging']);
    await insertPolicy(fixture.projectId, {
      mode: 'enforce',
      monthlyEvents: 10,
      monthlyBytes: 100_000,
      revision: 3,
    });

    // 1. Reserve in production (publishing -> pending)
    const id1 = await createQuotaSubmissionIdentity(custody, {
      projectId: fixture.projectId,
      environment: 'production',
      envelope: makeEnvelope(fixture.projectId, 'production', 'ack-cycle'),
    });
    const r1 = await admissionRepo.reserve({
      writeKeyId: fixture.writeKeys.production!,
      ...id1,
      leaseMs: 5_000,
    });
    if (r1.status !== 'reserved') throw new Error('Expected r1 reserved');
    expect(await usageStore.getForProject({ projectId: fixture.projectId })).toMatchObject({
      events: { confirmed: 0, pending: 1, limit: 10, remaining: 9 },
      bytes: {
        confirmed: 0,
        pending: id1.canonicalBytes,
        limit: 100_000,
        remaining: 100_000 - id1.canonicalBytes,
        unit: 'bytes',
      },
      environments: [
        {
          environment: 'production',
          events: { confirmed: 0, pending: 1 },
          bytes: { confirmed: 0, pending: id1.canonicalBytes, unit: 'bytes' },
        },
      ],
    });

    // 2. ACK moves pending -> confirmed; duplicate retry does not double count
    await admissionRepo.finishAttempt({
      cycleId: r1.cycleId,
      fence: r1.fence,
      attemptToken: r1.attemptToken,
      outcome: 'ack',
      brokerAck: { stream: 'SPECTRO_ADMITTED', sequence: 10, duplicate: false },
    });
    const dup = await admissionRepo.reserve({
      writeKeyId: fixture.writeKeys.production!,
      ...id1,
      leaseMs: 5_000,
    });
    expect(dup.status).toBe('duplicate');
    expect(await usageStore.getForProject({ projectId: fixture.projectId })).toMatchObject({
      events: { confirmed: 1, pending: 0, limit: 10, remaining: 9 },
      bytes: { confirmed: id1.canonicalBytes, pending: 0, unit: 'bytes' },
    });

    // 3. Reserve in staging then clean refusal releases allowance and removes empty environment row
    const id2 = await createQuotaSubmissionIdentity(custody, {
      projectId: fixture.projectId,
      environment: 'staging',
      envelope: makeEnvelope(fixture.projectId, 'staging', 'refused-cycle'),
    });
    const r2 = await admissionRepo.reserve({
      writeKeyId: fixture.writeKeys.staging!,
      ...id2,
      leaseMs: 5_000,
    });
    if (r2.status !== 'reserved') throw new Error('Expected r2 reserved');
    expect((await usageStore.getForProject({ projectId: fixture.projectId })).environments).toEqual(
      [
        {
          environment: 'production',
          events: { confirmed: 1, pending: 0 },
          bytes: { confirmed: id1.canonicalBytes, pending: 0, unit: 'bytes' },
        },
        {
          environment: 'staging',
          events: { confirmed: 0, pending: 1 },
          bytes: { confirmed: 0, pending: id2.canonicalBytes, unit: 'bytes' },
        },
      ],
    );
    await admissionRepo.finishAttempt({
      cycleId: r2.cycleId,
      fence: r2.fence,
      attemptToken: r2.attemptToken,
      outcome: 'refused',
    });
    expect(await usageStore.getForProject({ projectId: fixture.projectId })).toMatchObject({
      events: { confirmed: 1, pending: 0, limit: 10, remaining: 9 },
      bytes: { confirmed: id1.canonicalBytes, pending: 0, unit: 'bytes' },
      environments: [
        {
          environment: 'production',
          events: { confirmed: 1, pending: 0 },
          bytes: { confirmed: id1.canonicalBytes, pending: 0, unit: 'bytes' },
        },
      ],
    });

    // 4. Reserve -> lease expiry -> takeover (uncertain) stays pending and is not double-counted
    const id3 = await createQuotaSubmissionIdentity(custody, {
      projectId: fixture.projectId,
      environment: 'staging',
      envelope: makeEnvelope(fixture.projectId, 'staging', 'uncertain-cycle'),
    });
    const r3 = await admissionRepo.reserve({
      writeKeyId: fixture.writeKeys.staging!,
      ...id3,
      leaseMs: 50,
    });
    if (r3.status !== 'reserved') throw new Error('Expected r3 reserved');
    await sleep(90);
    const r3Takeover = await admissionRepo.reserve({
      writeKeyId: fixture.writeKeys.staging!,
      ...id3,
      leaseMs: 5_000,
    });
    if (r3Takeover.status !== 'reserved') throw new Error('Expected r3 takeover reserved');
    expect(r3Takeover.takeover).toBe(true);
    expect(await usageStore.getForProject({ projectId: fixture.projectId })).toMatchObject({
      events: { confirmed: 1, pending: 1, limit: 10, remaining: 8 },
      bytes: {
        confirmed: id1.canonicalBytes,
        pending: id3.canonicalBytes,
        limit: 100_000,
        remaining: 100_000 - id1.canonicalBytes - id3.canonicalBytes,
        unit: 'bytes',
      },
    });
    await reconciliationRepo.reconcileAck({
      cycleId: r3.cycleId,
      actorId: 'usage-test-reconciler',
      reason: 'verified_broker_receipt',
      evidenceRef: 'stream:SPECTRO_ADMITTED:seq:30',
      brokerStream: 'SPECTRO_ADMITTED',
      brokerSequence: 30,
    });
    expect(await usageStore.getForProject({ projectId: fixture.projectId })).toMatchObject({
      events: { confirmed: 2, pending: 0, limit: 10, remaining: 8 },
      bytes: { confirmed: id1.canonicalBytes + id3.canonicalBytes, pending: 0, unit: 'bytes' },
    });

    // 5. Prior UTC period unresolved reservation shows up in previousPeriodsPendingCount only
    const id4 = await createQuotaSubmissionIdentity(custody, {
      projectId: fixture.projectId,
      environment: 'production',
      envelope: makeEnvelope(fixture.projectId, 'production', 'prior-month-uncertain'),
    });
    const r4 = await admissionRepo.reserve({
      writeKeyId: fixture.writeKeys.production!,
      ...id4,
      leaseMs: 5_000,
    });
    if (r4.status !== 'reserved') throw new Error('Expected r4 reserved');
    await admissionRepo.finishAttempt({
      cycleId: r4.cycleId,
      fence: r4.fence,
      attemptToken: r4.attemptToken,
      outcome: 'uncertain',
    });
    const [priorPeriod] = await sql<{ readonly period: string }[]>`
      SELECT (
        (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') - interval '1 month')
        AT TIME ZONE 'UTC'
      )::text AS period
    `;
    if (!priorPeriod) throw new Error('Failed to compute prior UTC period');
    await sql`
      INSERT INTO quota.project_usage_periods (project_id, period_start, reserved_events, reserved_bytes)
      VALUES (${fixture.projectId}, ${priorPeriod.period}::timestamptz, 1, ${id4.canonicalBytes})
      ON CONFLICT (project_id, period_start)
      DO UPDATE SET
        reserved_events = quota.project_usage_periods.reserved_events + 1,
        reserved_bytes = quota.project_usage_periods.reserved_bytes + ${id4.canonicalBytes}
    `;
    await sql`
      UPDATE quota.project_usage_periods
      SET reserved_events = reserved_events - 1,
          reserved_bytes = reserved_bytes - ${id4.canonicalBytes}
      WHERE project_id = ${fixture.projectId}
        AND period_start = quota.period_for(clock_timestamp())
    `;
    await sql`
      UPDATE quota.admission_reservations
      SET period_start = ${priorPeriod.period}::timestamptz
      WHERE cycle_id = ${r4.cycleId}
    `;

    const rolled = await usageStore.getForProject({ projectId: fixture.projectId });
    expect(rolled).toMatchObject({
      events: { confirmed: 2, pending: 0, limit: 10, remaining: 8 },
      bytes: { confirmed: id1.canonicalBytes + id3.canonicalBytes, pending: 0, unit: 'bytes' },
      previousPeriodsPendingCount: 1,
    });

    // Session TimeZone independence check.
    for (const tz of ['America/New_York', 'Pacific/Kiritimati', 'UTC']) {
      // oxlint-disable-next-line no-await-in-loop -- check each timezone sequentially.
      const tzRow = await sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL TIME ZONE '${tz}'`);
        const [row] = await tx<
          { readonly usage: { period_start_ms: number; period_reset_at_ms: number } }[]
        >`
          SELECT quota.get_project_usage(${fixture.projectId}) AS usage
        `;
        return row?.usage;
      });
      expect(tzRow?.period_start_ms).toBe(Date.parse(rolled.periodStart));
      expect(tzRow?.period_reset_at_ms).toBe(Date.parse(rolled.periodResetAt));
    }

    // Operator release clears prior-period unresolved count.
    await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE spectro_quota_owner');
      const rel = new PostgresQuotaOperatorReleaseRepository(tx);
      await rel.operatorRelease({
        cycleId: r4.cycleId,
        actorId: 'operator-usage-test',
        reason: 'verified_not_stored',
        evidenceRef: 'audit:ref-4',
        verifiedAttemptFences: [1],
      });
    });
    expect(
      (await usageStore.getForProject({ projectId: fixture.projectId }))
        .previousPeriodsPendingCount,
    ).toBe(0);
  });

  it('enforces full HTTP RBAC, non-enumeration, machine token scoping, and spectro_quota_reader boundaries', async () => {
    await setQuotaMode('enforce');
    const orgA = await createOrgAndProject('rbac_a', ['production', 'staging']);
    const orgB = await createOrgAndProject('rbac_b', ['production']);
    await insertPolicy(orgA.projectId, {
      mode: 'enforce',
      monthlyEvents: 100,
      monthlyBytes: 1_048_576,
      revision: 1,
    });

    await sql`
      INSERT INTO organization_memberships (organization_id, user_id, role) VALUES
        (${orgA.organizationId}, ${ownerUserId}, 'owner'),
        (${orgA.organizationId}, ${adminUserId}, 'admin'),
        (${orgA.organizationId}, ${memberUserId}, 'member'),
        (${orgA.organizationId}, ${viewerUserId}, 'viewer'),
        (${orgA.organizationId}, ${disabledUserId}, 'owner'),
        (${orgB.organizationId}, ${outsiderUserId}, 'owner')
    `;

    for (const userId of [ownerUserId, adminUserId, memberUserId, viewerUserId]) {
      // oxlint-disable-next-line no-await-in-loop -- test each role session sequentially.
      const cookie = await createSessionCookie(userId);
      // oxlint-disable-next-line no-await-in-loop -- test each role session sequentially.
      const response = await app.inject({
        method: 'GET',
        url: `/v1/projects/${orgA.projectId}/usage`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json<ProjectUsageSummary>()).toMatchObject({
        projectId: orgA.projectId,
        mode: 'enforce',
        events: { confirmed: 0, pending: 0, limit: 100, remaining: 100 },
        bytes: { confirmed: 0, pending: 0, limit: 1_048_576, remaining: 1_048_576, unit: 'bytes' },
      });
      expect(response.body).not.toContain('verifier');
      expect(response.body).not.toContain(orgA.writeKeys.production!);
    }

    // Outsider gets identical non-enumerating 403 for Org A project and nonexistent project.
    const outsiderCookie = await createSessionCookie(outsiderUserId);
    const crossTenant = await app.inject({
      method: 'GET',
      url: `/v1/projects/${orgA.projectId}/usage`,
      headers: { cookie: outsiderCookie },
    });
    const nonexistent = await app.inject({
      method: 'GET',
      url: '/v1/projects/prj_does_not_exist_u5/usage',
      headers: { cookie: outsiderCookie },
    });
    expect(crossTenant.statusCode).toBe(403);
    expect(nonexistent.statusCode).toBe(403);
    expect(nonexistent.json()).toEqual(crossTenant.json());

    // Disabled user session is rejected with 401.
    await sql`UPDATE console_users SET disabled_at = NULL WHERE id = ${disabledUserId}`;
    const disabledSession = await controlPlane.createSession({
      userId: disabledUserId,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await sql`UPDATE console_users SET disabled_at = now() WHERE id = ${disabledUserId}`;
    const disabledRes = await app.inject({
      method: 'GET',
      url: `/v1/projects/${orgA.projectId}/usage`,
      headers: { cookie: `__Host-spectro-session=${disabledSession}` },
    });
    expect(disabledRes.statusCode).toBe(401);

    // Machine tokens: unrestricted telemetry:read succeeds; env-restricted, releases:write, and cross-org fail.
    const unrestricted = await apiTokens.create({
      userId: ownerUserId,
      organizationId: orgA.organizationId,
      label: 'Usage reader',
      scopes: ['telemetry:read'],
      projectIds: [orgA.projectId],
      environments: [],
      expiresInDays: 7,
    });
    const envRestricted = await apiTokens.create({
      userId: ownerUserId,
      organizationId: orgA.organizationId,
      label: 'Prod-only reader',
      scopes: ['telemetry:read'],
      projectIds: [orgA.projectId],
      environments: ['production'],
      expiresInDays: 7,
    });
    const releasesOnly = await apiTokens.create({
      userId: ownerUserId,
      organizationId: orgA.organizationId,
      label: 'Releases only',
      scopes: ['releases:write'],
      projectIds: [orgA.projectId],
      environments: [],
      expiresInDays: 7,
    });

    const tokenOk = await app.inject({
      method: 'GET',
      url: `/v1/projects/${orgA.projectId}/usage`,
      headers: { authorization: `Bearer ${unrestricted.token}` },
    });
    expect(tokenOk.statusCode).toBe(200);
    expect(tokenOk.headers['cache-control']).toBe('no-store');
    expect(tokenOk.body).not.toContain(unrestricted.token);

    for (const [token, projectId] of [
      [envRestricted.token, orgA.projectId],
      [releasesOnly.token, orgA.projectId],
      [unrestricted.token, orgB.projectId],
      [unrestricted.token, 'prj_does_not_exist_u5'],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- test each denied machine token case sequentially.
      const res = await app.inject({
        method: 'GET',
        url: `/v1/projects/${projectId}/usage`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({
        error: { code: 'forbidden', message: 'Access to this project is denied.' },
      });
    }

    // Raw write-key-shaped unknown credential fails with 401.
    const unknownKey = await app.inject({
      method: 'GET',
      url: `/v1/projects/${orgA.projectId}/usage`,
      headers: { authorization: `Bearer spk_${'Z'.repeat(43)}` },
    });
    expect(unknownKey.statusCode).toBe(401);

    // Same-org project allowlist exclusion returns non-enumerating 403.
    const secondProjectId = `prj_u5_other_${suffix}`;
    await sql`
      INSERT INTO projects (id, organization_id, name)
      VALUES (${secondProjectId}, ${orgA.organizationId}, 'Usage Other Project')
    `;
    projectIds.push(secondProjectId);
    const otherProjectToken = await apiTokens.create({
      userId: ownerUserId,
      organizationId: orgA.organizationId,
      label: 'Other project only',
      scopes: ['telemetry:read'],
      projectIds: [secondProjectId],
      environments: [],
      expiresInDays: 7,
    });
    const excludedProjectRes = await app.inject({
      method: 'GET',
      url: `/v1/projects/${orgA.projectId}/usage`,
      headers: { authorization: `Bearer ${otherProjectToken.token}` },
    });
    expect(excludedProjectRes.statusCode).toBe(403);
    expect(excludedProjectRes.headers['cache-control']).toBe('no-store');
    expect(excludedProjectRes.json()).toEqual({
      error: { code: 'forbidden', message: 'Access to this project is denied.' },
    });

    // Revoked unrestricted telemetry:read token fails with 401.
    const revokedToken = await apiTokens.create({
      userId: ownerUserId,
      organizationId: orgA.organizationId,
      label: 'Revoked usage reader',
      scopes: ['telemetry:read'],
      projectIds: [orgA.projectId],
      environments: [],
      expiresInDays: 7,
    });
    await apiTokens.revoke({
      userId: ownerUserId,
      organizationId: orgA.organizationId,
      tokenId: revokedToken.metadata.id,
    });
    const revokedRes = await app.inject({
      method: 'GET',
      url: `/v1/projects/${orgA.projectId}/usage`,
      headers: { authorization: `Bearer ${revokedToken.token}` },
    });
    expect(revokedRes.statusCode).toBe(401);
    expect(revokedRes.headers['cache-control']).toBe('no-store');
    expect(revokedRes.json()).toMatchObject({ error: { code: 'invalid_token' } });

    // Expired unrestricted telemetry:read token fails with 401.
    const expiredToken = await apiTokens.create({
      userId: ownerUserId,
      organizationId: orgA.organizationId,
      label: 'Expired usage reader',
      scopes: ['telemetry:read'],
      projectIds: [orgA.projectId],
      environments: [],
      expiresInDays: 7,
    });
    await sql`
      UPDATE api_tokens
      SET created_at = now() - interval '2 days',
          expires_at = now() - interval '1 minute'
      WHERE id = ${expiredToken.metadata.id}
    `;
    const expiredRes = await app.inject({
      method: 'GET',
      url: `/v1/projects/${orgA.projectId}/usage`,
      headers: { authorization: `Bearer ${expiredToken.token}` },
    });
    expect(expiredRes.statusCode).toBe(401);
    expect(expiredRes.headers['cache-control']).toBe('no-store');
    expect(expiredRes.json()).toMatchObject({ error: { code: 'invalid_token' } });

    // Direct spectro_quota_reader execution works for get_project_usage and denies everything else.
    const readerUsage = await sql.begin(async (tx) => {
      await tx.unsafe('SET LOCAL ROLE spectro_quota_reader');
      const [row] = await tx<{ readonly usage: unknown }[]>`
        SELECT quota.get_project_usage(${orgA.projectId}) AS usage
      `;
      return row?.usage;
    });
    expect(readerUsage).toMatchObject({ project_id: orgA.projectId, mode: 'enforce' });

    for (const denied of [
      'SELECT count(*) FROM quota.admission_reservations',
      'SELECT count(*) FROM quota.project_admission_policies',
      'SELECT quota.admit(NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::jsonb, NULL::jsonb, NULL::jsonb, 1000)',
      "SELECT quota.operator_release(1, 'actor', 'reason', 'ref', '[]'::jsonb)",
      'SELECT quota.list_unresolved_reservations(10)',
      "SELECT quota.resolve_event_admissions('[]'::jsonb)",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- isolate each denied statement in its own rolled-back tx.
      await expect(
        sql.begin(async (tx) => {
          await tx.unsafe('SET LOCAL ROLE spectro_quota_reader');
          await tx.unsafe(denied);
        }),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });
});
