import { createHash, randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PostgresQuotaAdmissionRepository, type QuotaReservationRequest } from '@spectro/ingest';
import {
  LocalTestQuotaCustody,
  canonicalEnvelopeByteLength,
  createQuotaSubmissionIdentity,
  type QuotaSubmissionIdentity,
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
const sql = postgres(
  process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
  { max: 12 },
);
const repository = new PostgresQuotaAdmissionRepository(sql);

const FIXED_BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');
const FIXED_SENT_AT = FIXED_BASE_MS;
const suffix = randomUUID().replaceAll('-', '').slice(0, 24);
const userId = `usr_quota_${suffix}`;
const organizationIds: string[] = [];
const projectIds: string[] = [];

const DIGEST_KEYS = new Map([
  [1, Buffer.from('quota-integration-public-test-key-v1-0123456789')],
  [2, Buffer.from('quota-integration-public-test-key-v2-9876543210')],
]);
const custody = LocalTestQuotaCustody.create({ currentVersion: 1, keys: DIGEST_KEYS });

let nextEventNumber = 1;
function nextEventId(): string {
  const id = `019c0000-0000-7000-8000-${nextEventNumber.toString(16).padStart(12, '0')}`;
  nextEventNumber += 1;
  return id;
}

type CustomEvent = Extract<SpectroEvent, { type: 'custom' }>;

function makeEvent(
  id: string,
  projectId: string,
  environment: string,
  caseName: string,
): CustomEvent {
  return {
    id,
    type: 'custom',
    name: 'quota_integration_test',
    version: EVENT_VERSION,
    timestamp: FIXED_BASE_MS,
    context: {
      sdk: { name: '@spectro/integration-test', version: '0.1.0' },
      project: { id: projectId },
      environment,
    },
    payload: { properties: { case: caseName } },
  };
}

function makeEnvelope(events: readonly SpectroEvent[]): Envelope {
  return {
    version: ENVELOPE_VERSION,
    sentAt: FIXED_SENT_AT,
    items: events.map((payload) => ({ type: 'event' as const, payload })),
  };
}

function makeSingleEnvelope(
  projectId: string,
  environment: string,
  caseName: string,
  id: string = nextEventId(),
): Envelope {
  return makeEnvelope([makeEvent(id, projectId, environment, caseName)]);
}

function makeMaximumEnvelope(projectId: string, environment: string, caseName: string): Envelope {
  const events = Array.from({ length: 100 }, (_unused, index) => {
    const event = makeEvent(nextEventId(), projectId, environment, `${caseName}-${String(index)}`);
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
    throw new Error('Maximum envelope fixture exceeds the wire bound');
  }
  if (canonicalEnvelopeByteLength(envelope) !== MAX_ENVELOPE_BYTES) {
    throw new Error('Maximum envelope fixture is not exactly 1 MiB canonical');
  }
  return envelope;
}

type PolicyMode = 'off' | 'shadow' | 'enforce';

interface BurstProfile {
  readonly name: string;
  readonly keyEventCapacity: number;
  readonly keyEventRefill: number;
  readonly projectEventCapacity: number;
  readonly projectEventRefill: number;
  readonly keyByteCapacity: number;
  readonly keyByteRefill: number;
  readonly projectByteCapacity: number;
  readonly projectByteRefill: number;
}

const BURST_PROFILES: readonly BurstProfile[] = [
  {
    name: 'lower_cost',
    keyEventCapacity: 100,
    keyEventRefill: 10,
    projectEventCapacity: 200,
    projectEventRefill: 50,
    keyByteCapacity: 1_048_576,
    keyByteRefill: 131_072,
    projectByteCapacity: 2_097_152,
    projectByteRefill: 524_288,
  },
  {
    name: 'candidate_a',
    keyEventCapacity: 100,
    keyEventRefill: 20,
    projectEventCapacity: 500,
    projectEventRefill: 100,
    keyByteCapacity: 1_048_576,
    keyByteRefill: 262_144,
    projectByteCapacity: 4_194_304,
    projectByteRefill: 1_048_576,
  },
  {
    name: 'higher_headroom',
    keyEventCapacity: 200,
    keyEventRefill: 50,
    projectEventCapacity: 1_000,
    projectEventRefill: 250,
    keyByteCapacity: 2_097_152,
    keyByteRefill: 524_288,
    projectByteCapacity: 8_388_608,
    projectByteRefill: 2_097_152,
  },
];

interface PolicyOverrides {
  readonly mode?: PolicyMode;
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
  readonly currentDigestVersion?: number;
}

interface Fixture {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly writeKeyId: string;
}

function sanitizeLabel(label: string): string {
  return label.replaceAll(/[^A-Za-z0-9_]/gu, '_');
}

async function createFixture(
  label: string,
  environments: readonly string[] = ['production'],
): Promise<Fixture> {
  const token = `${sanitizeLabel(label)}_${suffix}`;
  const organizationId = `org_q_${token}`;
  const projectId = `prj_q_${token}`;
  const writeKeyId = `key_q_${token}`;
  const environment = 'production';
  await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, ${`Quota ${label}`})`;
  await sql`INSERT INTO projects (id, organization_id, name) VALUES (${projectId}, ${organizationId}, ${`Quota ${label}`})`;
  for (const name of environments) {
    // oxlint-disable-next-line no-await-in-loop -- fixture environments are inserted in order.
    await sql`INSERT INTO project_environments (project_id, name) VALUES (${projectId}, ${name})`;
  }
  const verifier = createHash('sha256').update(`quota-fixture-${token}`).digest();
  await sql`
    INSERT INTO project_write_keys (
      id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
    ) VALUES (
      ${writeKeyId}, ${projectId}, ${environment}, 'Quota fixture', ${verifier},
      'quota_hint', ${sql.json([])}, ${userId}
    )
  `;
  organizationIds.push(organizationId);
  projectIds.push(projectId);
  return { organizationId, projectId, environment, writeKeyId };
}

async function createAdditionalKey(fixture: Fixture, label: string): Promise<string> {
  const token = `${sanitizeLabel(label)}_${suffix}`;
  const writeKeyId = `key_q_${token}`;
  const verifier = createHash('sha256').update(`quota-fixture-${token}`).digest();
  await sql`
    INSERT INTO project_write_keys (
      id, project_id, environment, label, verifier, key_hint, allowed_origins, created_by
    ) VALUES (
      ${writeKeyId}, ${fixture.projectId}, ${fixture.environment}, 'Quota fixture extra',
      ${verifier}, 'quota_hint', ${sql.json([])}, ${userId}
    )
  `;
  return writeKeyId;
}

async function insertPolicy(projectId: string, overrides: PolicyOverrides = {}): Promise<void> {
  const candidateA = BURST_PROFILES[1]!;
  await sql`
    INSERT INTO quota.project_admission_policies (
      project_id, mode, monthly_events, monthly_bytes,
      key_event_capacity, key_event_refill,
      project_event_capacity, project_event_refill,
      key_byte_capacity, key_byte_refill,
      project_byte_capacity, project_byte_refill,
      current_digest_version, operator_audit_ref
    ) VALUES (
      ${projectId}, ${overrides.mode ?? 'enforce'},
      ${overrides.monthlyEvents ?? 100_000}, ${overrides.monthlyBytes ?? 262_144_000},
      ${overrides.keyEventCapacity ?? candidateA.keyEventCapacity},
      ${overrides.keyEventRefill ?? candidateA.keyEventRefill},
      ${overrides.projectEventCapacity ?? candidateA.projectEventCapacity},
      ${overrides.projectEventRefill ?? candidateA.projectEventRefill},
      ${overrides.keyByteCapacity ?? candidateA.keyByteCapacity},
      ${overrides.keyByteRefill ?? candidateA.keyByteRefill},
      ${overrides.projectByteCapacity ?? candidateA.projectByteCapacity},
      ${overrides.projectByteRefill ?? candidateA.projectByteRefill},
      ${overrides.currentDigestVersion ?? 1}, 'quota-integration-fixture'
    )
  `;
}

async function insertPolicyWithDefaultMode(projectId: string): Promise<void> {
  const candidateA = BURST_PROFILES[1]!;
  await sql`
    INSERT INTO quota.project_admission_policies (
      project_id, monthly_events, monthly_bytes,
      key_event_capacity, key_event_refill,
      project_event_capacity, project_event_refill,
      key_byte_capacity, key_byte_refill,
      project_byte_capacity, project_byte_refill,
      operator_audit_ref
    ) VALUES (
      ${projectId}, 100000, 262144000,
      ${candidateA.keyEventCapacity}, ${candidateA.keyEventRefill},
      ${candidateA.projectEventCapacity}, ${candidateA.projectEventRefill},
      ${candidateA.keyByteCapacity}, ${candidateA.keyByteRefill},
      ${candidateA.projectByteCapacity}, ${candidateA.projectByteRefill},
      'quota-integration-fixture'
    )
  `;
}

async function setQuotaMode(mode: PolicyMode): Promise<void> {
  await sql`
    UPDATE quota.service_switches
    SET quota_mode = ${mode}, updated_at = clock_timestamp()
    WHERE singleton
  `;
}

async function prepareIdentity(
  fixture: Fixture,
  envelope: Envelope,
  withCustody: LocalTestQuotaCustody = custody,
): Promise<QuotaSubmissionIdentity> {
  return createQuotaSubmissionIdentity(withCustody, {
    projectId: fixture.projectId,
    environment: fixture.environment,
    envelope,
  });
}

function toRequest(
  fixture: Fixture,
  identity: QuotaSubmissionIdentity,
  writeKeyId: string = fixture.writeKeyId,
): QuotaReservationRequest {
  return { writeKeyId, ...identity };
}

async function callAdmitRaw(
  request: QuotaReservationRequest,
  options: { readonly role?: string; readonly timeZone?: string } = {},
): Promise<unknown> {
  return sql.begin(async (tx) => {
    if (options.timeZone !== undefined) {
      if (!/^[A-Za-z/_]+$/u.test(options.timeZone)) throw new Error('Invalid test time zone');
      await tx.unsafe(`SET LOCAL TIME ZONE '${options.timeZone}'`);
    }
    if (options.role !== undefined) {
      if (!/^[a-z_]+$/u.test(options.role)) throw new Error('Invalid test role');
      await tx.unsafe(`SET LOCAL ROLE ${options.role}`);
    }
    const [row] = await tx<{ readonly result: unknown }[]>`
      SELECT quota.admit(
        ${request.writeKeyId}::text,
        ${request.projectId}::text,
        ${request.environment}::text,
        ${request.submissionId}::text,
        ${request.canonicalBytes}::bigint,
        ${sql.json(request.eventIds)}::jsonb,
        ${sql.json(request.batchDigests)}::jsonb,
        ${sql.json(request.eventDigests)}::jsonb
      ) AS result
    `;
    return row?.result;
  });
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

async function quotaSnapshot(fixture: Fixture): Promise<unknown> {
  const projectId = fixture.projectId;
  const [row] = await sql<{ readonly snapshot: unknown }[]>`
    SELECT jsonb_build_object(
      'usage', (
        SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY u.period_start), '[]'::jsonb)
        FROM quota.project_usage_periods u WHERE u.project_id = ${projectId}
      ),
      'buckets', (
        SELECT coalesce(jsonb_agg(to_jsonb(b) ORDER BY b.scope_type, b.scope_id, b.resource), '[]'::jsonb)
        FROM quota.admission_rate_buckets b
        WHERE (b.scope_type = 'project' AND b.scope_id = ${projectId})
           OR (
             b.scope_type = 'key'
             AND b.scope_id IN (
               SELECT id FROM public.project_write_keys WHERE project_id = ${projectId}
             )
           )
      ),
      'submissions', (
        SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.environment, s.submission_id), '[]'::jsonb)
        FROM quota.admission_submissions s WHERE s.project_id = ${projectId}
      ),
      'reservations', (
        SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.cycle_id), '[]'::jsonb)
        FROM quota.admission_reservations r WHERE r.project_id = ${projectId}
      ),
      'event_index', (
        SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.environment, i.event_id), '[]'::jsonb)
        FROM quota.event_admission_index i WHERE i.project_id = ${projectId}
      ),
      'event_links', (
        SELECT coalesce(jsonb_agg(to_jsonb(l) ORDER BY l.environment, l.event_id, l.epoch, l.cycle_id), '[]'::jsonb)
        FROM quota.event_admission_links l WHERE l.project_id = ${projectId}
      )
    ) AS snapshot
  `;
  return row?.snapshot;
}

async function projectUsage(
  projectId: string,
  periodStart?: string,
): Promise<{
  readonly rows: readonly {
    readonly period_start: string;
    readonly reserved_events: number;
    readonly reserved_bytes: number;
  }[];
}> {
  const rows =
    periodStart === undefined
      ? await sql<
          {
            readonly period_start: string;
            readonly reserved_events: number;
            readonly reserved_bytes: number;
          }[]
        >`
          SELECT period_start::text AS period_start,
            reserved_events::int AS reserved_events,
            reserved_bytes::int AS reserved_bytes
          FROM quota.project_usage_periods
          WHERE project_id = ${projectId}
          ORDER BY period_start
        `
      : await sql<
          {
            readonly period_start: string;
            readonly reserved_events: number;
            readonly reserved_bytes: number;
          }[]
        >`
          SELECT period_start::text AS period_start,
            reserved_events::int AS reserved_events,
            reserved_bytes::int AS reserved_bytes
          FROM quota.project_usage_periods
          WHERE project_id = ${projectId}
            AND period_start = ${periodStart}::timestamptz
          ORDER BY period_start
        `;
  return { rows };
}

async function projectRowCounts(projectId: string): Promise<{
  readonly submissions: number;
  readonly reservations: number;
  readonly eventIndex: number;
  readonly eventLinks: number;
  readonly keyEventTokens: number;
}> {
  const [row] = await sql<
    {
      readonly submissions: number;
      readonly reservations: number;
      readonly event_index: number;
      readonly event_links: number;
      readonly key_event_tokens: number;
    }[]
  >`
    SELECT
      (SELECT count(*)::int FROM quota.admission_submissions WHERE project_id = ${projectId}) AS submissions,
      (SELECT count(*)::int FROM quota.admission_reservations WHERE project_id = ${projectId}) AS reservations,
      (SELECT count(*)::int FROM quota.event_admission_index WHERE project_id = ${projectId}) AS event_index,
      (SELECT count(*)::int FROM quota.event_admission_links WHERE project_id = ${projectId}) AS event_links,
      coalesce((
        SELECT tokens::int FROM quota.admission_rate_buckets
        WHERE scope_type = 'key' AND resource = 'events'
          AND scope_id IN (SELECT id FROM public.project_write_keys WHERE project_id = ${projectId})
        LIMIT 1
      ), -1) AS key_event_tokens
  `;
  if (row === undefined) throw new Error('Project row counts were not returned');
  return {
    submissions: row.submissions,
    reservations: row.reservations,
    eventIndex: row.event_index,
    eventLinks: row.event_links,
    keyEventTokens: row.key_event_tokens,
  };
}

function expectedBurstRejection(burst: BurstProfile): {
  readonly retryAfter: number;
  readonly scope: 'key' | 'project';
  readonly window: 'burst';
  readonly resource: 'events' | 'bytes';
} {
  const checks = [
    {
      scope: 'project' as const,
      resource: 'events' as const,
      retryAfter: Math.max(1, Math.ceil(100 / burst.projectEventRefill)),
    },
    {
      scope: 'project' as const,
      resource: 'bytes' as const,
      retryAfter: Math.max(1, Math.ceil(MAX_ENVELOPE_BYTES / burst.projectByteRefill)),
    },
    {
      scope: 'key' as const,
      resource: 'events' as const,
      retryAfter: Math.max(1, Math.ceil(100 / burst.keyEventRefill)),
    },
    {
      scope: 'key' as const,
      resource: 'bytes' as const,
      retryAfter: Math.max(1, Math.ceil(MAX_ENVELOPE_BYTES / burst.keyByteRefill)),
    },
  ];
  let winner = checks[0]!;
  for (const check of checks) {
    if (check.retryAfter >= winner.retryAfter) winner = check;
  }
  return { ...winner, window: 'burst' };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForAdmitLockWaiter(): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- poll bounded lock state until the waiter blocks.
    const [row] = await sql<{ readonly count: number }[]>`
      SELECT count(*)::int AS count
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND query LIKE '%quota.admit(%'
    `;
    if ((row?.count ?? 0) > 0) return;
    // oxlint-disable-next-line no-await-in-loop -- bounded wait for blocked database client.
    await sleep(20);
  }
  throw new Error('Timed out waiting for the blocked quota admission client');
}

suite('quota admission schema and repository (ADR-067 default-off PR 2)', () => {
  beforeAll(async () => {
    await sql`INSERT INTO console_users (id) VALUES (${userId})`;
  });

  afterAll(async () => {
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

  it('ships all quota and retention defaults off and leaves a default policy mode off', async () => {
    const [switches] = await sql<
      {
        readonly quota_mode: string;
        readonly retention_mode: string;
        readonly self_serve_mode: string;
      }[]
    >`
      SELECT quota_mode, retention_mode, self_serve_mode
      FROM quota.service_switches
      WHERE singleton
    `;
    expect(switches).toEqual({
      quota_mode: 'off',
      retention_mode: 'off',
      self_serve_mode: 'off',
    });

    const defaults = await sql<
      {
        readonly table_name: string;
        readonly column_name: string;
        readonly column_default: string | null;
      }[]
    >`
      SELECT table_name, column_name, column_default
      FROM information_schema.columns
      WHERE table_schema = 'quota'
        AND (
          (table_name = 'service_switches' AND column_name IN (
            'quota_mode', 'retention_mode', 'self_serve_mode'
          ))
          OR (table_name = 'project_admission_policies' AND column_name = 'mode')
        )
      ORDER BY table_name, column_name
    `;
    expect(defaults).toHaveLength(4);
    for (const column of defaults) {
      expect(column.column_default).toContain("'off'");
    }

    const fixture = await createFixture('default_mode');
    await insertPolicyWithDefaultMode(fixture.projectId);
    const [policy] = await sql<{ readonly mode: string }[]>`
      SELECT mode FROM quota.project_admission_policies WHERE project_id = ${fixture.projectId}
    `;
    expect(policy?.mode).toBe('off');

    // Even an enforce-mode policy cannot activate while the global switch is off.
    const enforcedFixture = await createFixture('global_off');
    await insertPolicy(enforcedFixture.projectId, { mode: 'enforce' });
    const envelope = makeSingleEnvelope(
      enforcedFixture.projectId,
      enforcedFixture.environment,
      'global_off',
    );
    const identity = await prepareIdentity(enforcedFixture, envelope);
    const before = await quotaSnapshot(enforcedFixture);
    await expect(repository.reserve(toRequest(enforcedFixture, identity))).resolves.toEqual({
      status: 'off',
    });
    expect(await quotaSnapshot(enforcedFixture)).toEqual(before);
  });

  describe('enforced-mode repository reservation', () => {
    beforeAll(async () => {
      await setQuotaMode('enforce');
    });

    afterAll(async () => {
      await setQuotaMode('off');
    });

    it('provisions least-privilege roles and narrow function grants with PUBLIC revoked', async () => {
      const roles = await sql<
        {
          readonly rolname: string;
          readonly rolcanlogin: boolean;
          readonly rolsuper: boolean;
          readonly rolcreatedb: boolean;
          readonly rolcreaterole: boolean;
          readonly rolreplication: boolean;
          readonly rolbypassrls: boolean;
        }[]
      >`
        SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole,
          rolreplication, rolbypassrls
        FROM pg_roles
        WHERE rolname IN (
          'spectro_quota_owner', 'spectro_quota_reserver',
          'spectro_quota_processor', 'spectro_quota_reader',
          'spectro_quota_reconciler'
        )
        ORDER BY rolname
      `;
      expect(roles.map((role) => role.rolname)).toEqual([
        'spectro_quota_owner',
        'spectro_quota_processor',
        'spectro_quota_reader',
        'spectro_quota_reconciler',
        'spectro_quota_reserver',
      ]);
      for (const role of roles) {
        expect(role).toMatchObject({
          rolcanlogin: false,
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          rolreplication: false,
          rolbypassrls: false,
        });
      }
      const [memberships] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM pg_auth_members m
        JOIN pg_roles member ON member.oid = m.member
        JOIN pg_roles granted ON granted.oid = m.roleid
        WHERE member.rolname IN (
          'spectro_quota_owner', 'spectro_quota_reserver',
          'spectro_quota_processor', 'spectro_quota_reader',
          'spectro_quota_reconciler'
        )
           OR granted.rolname IN (
             'spectro_quota_owner', 'spectro_quota_reserver',
             'spectro_quota_processor', 'spectro_quota_reader',
             'spectro_quota_reconciler'
           )
      `;
      expect(memberships?.count).toBe(0);

      const functions = await sql<
        {
          readonly proname: string;
          readonly nargs: number;
          readonly public_execute: boolean;
          readonly reserver_execute: boolean;
          readonly processor_execute: boolean;
          readonly reconciler_execute: boolean;
          readonly reader_execute: boolean;
          readonly security_definer: boolean;
          readonly config: string | null;
        }[]
      >`
        SELECT p.proname,
          p.pronargs::int AS nargs,
          (
            p.proacl IS NULL
            OR EXISTS (
              SELECT 1 FROM aclexplode(p.proacl) AS a
              WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
            )
          ) AS public_execute,
          has_function_privilege('spectro_quota_reserver', p.oid, 'EXECUTE') AS reserver_execute,
          has_function_privilege('spectro_quota_processor', p.oid, 'EXECUTE') AS processor_execute,
          has_function_privilege('spectro_quota_reconciler', p.oid, 'EXECUTE') AS reconciler_execute,
          has_function_privilege('spectro_quota_reader', p.oid, 'EXECUTE') AS reader_execute,
          p.prosecdef AS security_definer,
          array_to_string(p.proconfig, ',') AS config
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'quota'
        ORDER BY p.proname, p.pronargs
      `;
      expect(functions.map((fn) => `${fn.proname}/${String(fn.nargs)}`)).toEqual([
        'admit/8',
        'admit/9',
        'admit_checked/12',
        'enforce_retention_state_monotonicity/0',
        'finish_attempt/7',
        'get_policy_metadata/1',
        'get_project_usage/1',
        'get_retention_state/0',
        'get_self_serve_mode/0',
        'list_unresolved_reservations/4',
        'operator_release/5',
        'period_for/1',
        'reconcile_ack/6',
        'refill_bucket/6',
        'resolve_event_admissions/1',
        'unresolved_reservation_metrics/0',
      ]);
      for (const fn of functions) {
        expect(fn.public_execute).toBe(false);
        expect(fn.reader_execute).toBe(
          fn.proname === 'get_project_usage' ||
            fn.proname === 'get_retention_state' ||
            fn.proname === 'get_self_serve_mode',
        );
        expect(fn.config).toContain('search_path=pg_catalog');
        expect(fn.reserver_execute).toBe(
          fn.proname === 'admit' ||
            fn.proname === 'admit_checked' ||
            fn.proname === 'finish_attempt' ||
            fn.proname === 'get_policy_metadata',
        );
        expect(fn.processor_execute).toBe(
          fn.proname === 'resolve_event_admissions' ||
            fn.proname === 'get_policy_metadata' ||
            fn.proname === 'get_retention_state',
        );
        expect(fn.reconciler_execute).toBe(
          fn.proname === 'list_unresolved_reservations' ||
            fn.proname === 'unresolved_reservation_metrics' ||
            fn.proname === 'reconcile_ack',
        );
      }
      expect(functions.find((fn) => fn.proname === 'get_retention_state')).toMatchObject({
        security_definer: true,
        public_execute: false,
        reserver_execute: false,
        processor_execute: true,
        reconciler_execute: false,
        reader_execute: true,
      });
      expect(
        functions.find((fn) => fn.proname === 'enforce_retention_state_monotonicity'),
      ).toMatchObject({
        security_definer: false,
        public_execute: false,
        reserver_execute: false,
        processor_execute: false,
        reconciler_execute: false,
        reader_execute: false,
      });
      expect(functions.find((fn) => fn.proname === 'admit_checked')).toMatchObject({
        security_definer: true,
        public_execute: false,
        reserver_execute: true,
        processor_execute: false,
        reconciler_execute: false,
        reader_execute: false,
      });
      expect(functions.find((fn) => fn.proname === 'get_policy_metadata')).toMatchObject({
        security_definer: true,
        public_execute: false,
        reserver_execute: true,
        processor_execute: true,
        reconciler_execute: false,
        reader_execute: false,
      });
      expect(functions.find((fn) => fn.proname === 'get_project_usage')).toMatchObject({
        security_definer: true,
        public_execute: false,
        reserver_execute: false,
        processor_execute: false,
        reconciler_execute: false,
        reader_execute: true,
      });
      expect(functions.find((fn) => fn.proname === 'operator_release')).toMatchObject({
        security_definer: true,
        reserver_execute: false,
        processor_execute: false,
        reconciler_execute: false,
        reader_execute: false,
      });
      expect(
        functions.find((fn) => fn.proname === 'admit' && fn.nargs === 8)?.security_definer,
      ).toBe(true);
      expect(
        functions.find((fn) => fn.proname === 'admit' && fn.nargs === 9)?.security_definer,
      ).toBe(true);
      expect(functions.find((fn) => fn.proname === 'period_for')?.security_definer).toBe(false);
      expect(functions.find((fn) => fn.proname === 'refill_bucket')?.security_definer).toBe(false);

      const [ownership] = await sql<
        {
          readonly schema_owner: string;
          readonly admit_owner: string;
          readonly policy_owner: string;
          readonly index_owner: string;
        }[]
      >`
        SELECT
          (
            SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'quota'
          ) AS schema_owner,
          (
            SELECT pg_get_userbyid(p.proowner)
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'quota' AND p.proname = 'admit' AND p.pronargs = 9
          ) AS admit_owner,
          (
            SELECT pg_get_userbyid(c.relowner)
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'quota' AND c.relname = 'project_admission_policies'
          ) AS policy_owner,
          (
            SELECT pg_get_userbyid(c.relowner)
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'quota' AND c.relname = 'event_admission_index'
          ) AS index_owner
      `;
      expect(ownership).toEqual({
        schema_owner: 'spectro_quota_owner',
        admit_owner: 'spectro_quota_owner',
        policy_owner: 'spectro_quota_owner',
        index_owner: 'spectro_quota_owner',
      });

      const [triggerFunction] = await sql<
        {
          readonly public_execute: boolean;
          readonly security_definer: boolean;
        }[]
      >`
        SELECT
          (
            p.proacl IS NULL
            OR EXISTS (
              SELECT 1 FROM aclexplode(p.proacl) AS a
              WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
            )
          ) AS public_execute,
          p.prosecdef AS security_definer
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'quota_serialize_write_key_update'
      `;
      expect(triggerFunction).toMatchObject({
        public_execute: false,
        security_definer: false,
      });

      const quotaTables = [
        'service_switches',
        'project_admission_policies',
        'admission_rate_buckets',
        'project_usage_periods',
        'admission_submissions',
        'admission_reservations',
        'admission_attempts',
        'reconciliation_events',
        'event_admission_index',
        'event_admission_links',
      ];
      for (const role of [
        'spectro_quota_reserver',
        'spectro_quota_processor',
        'spectro_quota_reconciler',
        'spectro_quota_reader',
      ]) {
        for (const table of quotaTables) {
          // oxlint-disable-next-line no-await-in-loop -- verify every role/table privilege pair.
          const [privilege] = await sql<{ readonly allowed: boolean }[]>`
            SELECT has_table_privilege(
              ${role}, ${`quota.${table}`}, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
            ) AS allowed
          `;
          expect({ role, table, allowed: privilege?.allowed }).toEqual({
            role,
            table,
            allowed: false,
          });
        }
      }

      const [ownerPrivileges] = await sql<
        {
          readonly key_select: boolean;
          readonly key_id: boolean;
          readonly key_project: boolean;
          readonly key_environment: boolean;
          readonly key_revoked_at: boolean;
          readonly key_verifier: boolean;
          readonly key_hint: boolean;
          readonly key_origins: boolean;
          readonly key_update: boolean;
          readonly console_users: boolean;
          readonly console_sessions: boolean;
          readonly organizations: boolean;
          readonly notification_channels: boolean;
          readonly alert_rules: boolean;
          readonly alert_deliveries: boolean;
          readonly issue_observations: boolean;
          readonly workspace_audit_log: boolean;
          readonly api_tokens: boolean;
          readonly release_artifacts: boolean;
          readonly organization_memberships: boolean;
        }[]
      >`
        SELECT
          has_table_privilege('spectro_quota_owner', 'public.project_write_keys', 'SELECT') AS key_select,
          has_column_privilege('spectro_quota_owner', 'public.project_write_keys', 'id', 'SELECT') AS key_id,
          has_column_privilege('spectro_quota_owner', 'public.project_write_keys', 'project_id', 'SELECT') AS key_project,
          has_column_privilege('spectro_quota_owner', 'public.project_write_keys', 'environment', 'SELECT') AS key_environment,
          has_column_privilege('spectro_quota_owner', 'public.project_write_keys', 'revoked_at', 'SELECT') AS key_revoked_at,
          has_column_privilege('spectro_quota_owner', 'public.project_write_keys', 'verifier', 'SELECT') AS key_verifier,
          has_column_privilege('spectro_quota_owner', 'public.project_write_keys', 'key_hint', 'SELECT') AS key_hint,
          has_column_privilege('spectro_quota_owner', 'public.project_write_keys', 'allowed_origins', 'SELECT') AS key_origins,
          has_table_privilege('spectro_quota_owner', 'public.project_write_keys', 'UPDATE, INSERT, DELETE') AS key_update,
          has_table_privilege('spectro_quota_owner', 'public.console_users', 'SELECT') AS console_users,
          has_table_privilege('spectro_quota_owner', 'public.console_sessions', 'SELECT') AS console_sessions,
          has_table_privilege('spectro_quota_owner', 'public.organizations', 'SELECT') AS organizations,
          has_table_privilege('spectro_quota_owner', 'public.notification_channels', 'SELECT') AS notification_channels,
          has_table_privilege('spectro_quota_owner', 'public.alert_rules', 'SELECT') AS alert_rules,
          has_table_privilege('spectro_quota_owner', 'public.alert_deliveries', 'SELECT') AS alert_deliveries,
          has_table_privilege('spectro_quota_owner', 'public.issue_occurrence_observations', 'SELECT') AS issue_observations,
          has_table_privilege('spectro_quota_owner', 'public.workspace_audit_log', 'SELECT') AS workspace_audit_log,
          has_table_privilege('spectro_quota_owner', 'public.api_tokens', 'SELECT') AS api_tokens,
          has_table_privilege('spectro_quota_owner', 'public.release_artifacts', 'SELECT') AS release_artifacts,
          has_table_privilege('spectro_quota_owner', 'public.organization_memberships', 'SELECT') AS organization_memberships
      `;
      expect(ownerPrivileges).toEqual({
        key_select: false,
        key_id: true,
        key_project: true,
        key_environment: true,
        key_revoked_at: true,
        key_verifier: false,
        key_hint: false,
        key_origins: false,
        key_update: false,
        console_users: false,
        console_sessions: false,
        organizations: false,
        notification_channels: false,
        alert_rules: false,
        alert_deliveries: false,
        issue_observations: false,
        workspace_audit_log: false,
        api_tokens: false,
        release_artifacts: false,
        organization_memberships: false,
      });
      const [ownerPublicTables] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND c.relname <> 'project_write_keys'
          AND has_table_privilege(
            'spectro_quota_owner',
            c.oid,
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
          )
      `;
      expect(ownerPublicTables?.count).toBe(0);
      const [reserverTablePrivileges] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
          AND has_table_privilege(
            'spectro_quota_reserver',
            c.oid,
            'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
          )
      `;
      expect(reserverTablePrivileges?.count).toBe(0);
      const [schemaPrivileges] = await sql<
        {
          readonly reserver_usage: boolean;
          readonly reserver_create: boolean;
          readonly processor_usage: boolean;
          readonly reconciler_usage: boolean;
          readonly reader_usage: boolean;
        }[]
      >`
        SELECT
          has_schema_privilege('spectro_quota_reserver', 'quota', 'USAGE') AS reserver_usage,
          has_schema_privilege('spectro_quota_reserver', 'quota', 'CREATE') AS reserver_create,
          has_schema_privilege('spectro_quota_processor', 'quota', 'USAGE') AS processor_usage,
          has_schema_privilege('spectro_quota_reconciler', 'quota', 'USAGE') AS reconciler_usage,
          has_schema_privilege('spectro_quota_reader', 'quota', 'USAGE') AS reader_usage
      `;
      expect(schemaPrivileges).toEqual({
        reserver_usage: true,
        reserver_create: false,
        processor_usage: true,
        reconciler_usage: true,
        reader_usage: true,
      });

      for (const statement of [
        'SELECT count(*) FROM quota.admission_reservations',
        'SELECT count(*) FROM quota.event_admission_index',
        'SELECT count(*) FROM quota.service_switches',
        'SELECT count(*) FROM public.project_write_keys',
        'SELECT count(*) FROM public.console_users',
        'SELECT count(*) FROM public.console_sessions',
        'SELECT count(*) FROM public.organizations',
        'SELECT count(*) FROM public.notification_channels',
        'SELECT count(*) FROM public.workspace_audit_log',
        'SELECT count(*) FROM public.api_tokens',
        'UPDATE quota.project_usage_periods SET reserved_events = reserved_events WHERE false',
        'INSERT INTO quota.service_switches (singleton) VALUES (true) ON CONFLICT DO NOTHING',
        'DELETE FROM quota.event_admission_links WHERE false',
        'CREATE TABLE quota.quota_acl_probe (id integer)',
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- each denied statement is isolated in its own rolled-back transaction.
        await expectPrivilegeDenied('spectro_quota_reserver', statement);
      }
      await expectPrivilegeDenied(
        'spectro_quota_reserver',
        'SELECT quota.period_for(clock_timestamp())',
      );
      await expectPrivilegeDenied(
        'spectro_quota_reserver',
        "SELECT quota.refill_bucket('key', 'key_probe', 'events', 100, 10, clock_timestamp())",
      );
      for (const role of ['spectro_quota_processor', 'spectro_quota_reader']) {
        // oxlint-disable-next-line no-await-in-loop -- check each distinct non-writing identity.
        await expectPrivilegeDenied(
          role,
          'SELECT quota.admit(NULL::text, NULL::text, NULL::text, NULL::text, NULL::bigint, NULL::jsonb, NULL::jsonb, NULL::jsonb)',
        );
        // oxlint-disable-next-line no-await-in-loop -- check each distinct non-writing identity.
        await expectPrivilegeDenied(role, 'SELECT count(*) FROM quota.event_admission_index');
      }

      const fixture = await createFixture('reserver_acl');
      await insertPolicy(fixture.projectId);
      const envelope = makeSingleEnvelope(fixture.projectId, fixture.environment, 'reserver_acl');
      const identity = await prepareIdentity(fixture, envelope);
      const raw = await callAdmitRaw(toRequest(fixture, identity), {
        role: 'spectro_quota_reserver',
      });
      expect(raw).toMatchObject({ status: 'reserved', mode: 'enforce' });
      const counts = await projectRowCounts(fixture.projectId);
      expect(counts).toMatchObject({
        submissions: 1,
        reservations: 1,
        eventIndex: 1,
        eventLinks: 1,
      });
    });

    it('accepts the maximum 100-item / 1 MiB envelope from full buckets for every candidate', async () => {
      for (const burst of BURST_PROFILES) {
        const { name, ...profile } = burst;
        // oxlint-disable-next-line no-await-in-loop -- each candidate profile is an independent fixture.
        const fixture = await createFixture(`max_full_${name}`);
        // oxlint-disable-next-line no-await-in-loop -- sequential fixture setup keeps SQL assertions deterministic.
        await insertPolicy(fixture.projectId, profile);
        const envelope = makeMaximumEnvelope(
          fixture.projectId,
          fixture.environment,
          `max_full_${name}`,
        );
        // oxlint-disable-next-line no-await-in-loop -- independent candidate digest preparation.
        const identity = await prepareIdentity(fixture, envelope);
        expect(identity.eventIds).toHaveLength(100);
        expect(identity.canonicalBytes).toBe(MAX_ENVELOPE_BYTES);
        // oxlint-disable-next-line no-await-in-loop -- independent candidate reservation.
        const result = await repository.reserve(toRequest(fixture, identity));
        expect({ candidate: name, result }).toMatchObject({
          candidate: name,
          result: { status: 'reserved', mode: 'enforce' },
        });
        // oxlint-disable-next-line no-await-in-loop -- verify candidate accounting before the next fixture.
        const usage = await projectUsage(fixture.projectId);
        expect({ candidate: name, usage: usage.rows }).toMatchObject({
          candidate: name,
          usage: [
            {
              reserved_events: 100,
              reserved_bytes: MAX_ENVELOPE_BYTES,
            },
          ],
        });
        // oxlint-disable-next-line no-await-in-loop -- verify candidate row counts before the next fixture.
        const counts = await projectRowCounts(fixture.projectId);
        expect({ candidate: name, counts }).toMatchObject({
          candidate: name,
          counts: { submissions: 1, reservations: 1, eventIndex: 100, eventLinks: 100 },
        });
      }
    }, 30_000);

    it('returns finite Retry-After from zero-token buckets for every candidate and admits after refill', async () => {
      for (const burst of BURST_PROFILES) {
        const { name, ...profile } = burst;
        // oxlint-disable-next-line no-await-in-loop -- each candidate profile is an independent fixture.
        const fixture = await createFixture(`max_refill_${name}`);
        // oxlint-disable-next-line no-await-in-loop -- sequential fixture setup keeps SQL assertions deterministic.
        await insertPolicy(fixture.projectId, profile);
        const envelope = makeMaximumEnvelope(
          fixture.projectId,
          fixture.environment,
          `max_refill_${name}`,
        );
        // oxlint-disable-next-line no-await-in-loop -- independent candidate digest preparation.
        const identity = await prepareIdentity(fixture, envelope);
        // oxlint-disable-next-line no-await-in-loop -- seed zero-token buckets for this candidate.
        await sql`
          INSERT INTO quota.admission_rate_buckets (scope_type, scope_id, resource, tokens, refilled_at)
          VALUES
            ('project', ${fixture.projectId}, 'events', 0, clock_timestamp()),
            ('project', ${fixture.projectId}, 'bytes', 0, clock_timestamp()),
            ('key', ${fixture.writeKeyId}, 'events', 0, clock_timestamp()),
            ('key', ${fixture.writeKeyId}, 'bytes', 0, clock_timestamp())
        `;
        // oxlint-disable-next-line no-await-in-loop -- snapshot before rejection.
        const before = await quotaSnapshot(fixture);
        const expected = expectedBurstRejection(burst);
        // oxlint-disable-next-line no-await-in-loop -- independent candidate rejection check.
        const limited = await repository.reserve(toRequest(fixture, identity));
        expect({ candidate: name, limited }).toMatchObject({
          candidate: name,
          limited: {
            status: 'rate_limited',
            retryAfter: expected.retryAfter,
            scope: expected.scope,
            window: 'burst',
            resource: expected.resource,
          },
        });
        expect(expected.retryAfter).toBeGreaterThan(0);
        expect(expected.retryAfter).toBeLessThan(60);
        // oxlint-disable-next-line no-await-in-loop -- rejection must roll back all bucket refill and rows.
        expect({ candidate: name, snapshot: await quotaSnapshot(fixture) }).toEqual({
          candidate: name,
          snapshot: before,
        });
        // Simulate database-time progression by exactly the returned Retry-After bound.
        // oxlint-disable-next-line no-await-in-loop -- refill simulation for this candidate only.
        await sql`
          UPDATE quota.admission_rate_buckets
          SET refilled_at = clock_timestamp() - make_interval(secs => ${expected.retryAfter})
          WHERE (scope_type = 'project' AND scope_id = ${fixture.projectId})
             OR (scope_type = 'key' AND scope_id = ${fixture.writeKeyId})
        `;
        // oxlint-disable-next-line no-await-in-loop -- independent candidate admission after finite refill.
        const admitted = await repository.reserve(toRequest(fixture, identity));
        expect({ candidate: name, admitted }).toMatchObject({
          candidate: name,
          admitted: { status: 'reserved', mode: 'enforce' },
        });
      }
    }, 30_000);

    it('enforces exact monthly event and byte boundaries and exact burst event and byte boundaries', async () => {
      const monthlyEventsFixture = await createFixture('monthly_events');
      await insertPolicy(monthlyEventsFixture.projectId, {
        monthlyEvents: 2,
        monthlyBytes: 262_144_000,
      });
      const twoEvents = makeEnvelope([
        makeEvent(nextEventId(), monthlyEventsFixture.projectId, 'production', 'monthly_one'),
        makeEvent(nextEventId(), monthlyEventsFixture.projectId, 'production', 'monthly_two'),
      ]);
      const twoIdentity = await prepareIdentity(monthlyEventsFixture, twoEvents);
      await expect(
        repository.reserve(toRequest(monthlyEventsFixture, twoIdentity)),
      ).resolves.toMatchObject({ status: 'reserved', mode: 'enforce' });
      const thirdEnvelope = makeSingleEnvelope(
        monthlyEventsFixture.projectId,
        'production',
        'monthly_three',
      );
      const thirdIdentity = await prepareIdentity(monthlyEventsFixture, thirdEnvelope);
      const beforeMonthlyReject = await quotaSnapshot(monthlyEventsFixture);
      const monthlyRejected = await repository.reserve(
        toRequest(monthlyEventsFixture, thirdIdentity),
      );
      expect(monthlyRejected).toMatchObject({
        status: 'rate_limited',
        scope: 'project',
        window: 'monthly',
        resource: 'events',
      });
      const monthlyRetryAfter =
        monthlyRejected.status === 'rate_limited' ? monthlyRejected.retryAfter : undefined;
      expect(monthlyRetryAfter).toBeGreaterThanOrEqual(1);
      expect(await quotaSnapshot(monthlyEventsFixture)).toEqual(beforeMonthlyReject);

      const monthlyBytesFixture = await createFixture('monthly_bytes');
      const byteEnvelope = makeSingleEnvelope(
        monthlyBytesFixture.projectId,
        'production',
        'monthly_bytes',
      );
      const byteIdentity = await prepareIdentity(monthlyBytesFixture, byteEnvelope);
      await insertPolicy(monthlyBytesFixture.projectId, {
        monthlyEvents: 100_000,
        monthlyBytes: byteIdentity.canonicalBytes,
      });
      await expect(
        repository.reserve(toRequest(monthlyBytesFixture, byteIdentity)),
      ).resolves.toMatchObject({ status: 'reserved', mode: 'enforce' });
      const secondByteEnvelope = makeSingleEnvelope(
        monthlyBytesFixture.projectId,
        'production',
        'monthly_bytes_second',
      );
      const secondByteIdentity = await prepareIdentity(monthlyBytesFixture, secondByteEnvelope);
      const byteRejected = await repository.reserve(
        toRequest(monthlyBytesFixture, secondByteIdentity),
      );
      expect(byteRejected).toMatchObject({
        status: 'rate_limited',
        scope: 'project',
        window: 'monthly',
        resource: 'bytes',
      });

      const burstEventFixture = await createFixture('burst_events');
      // A slow event refill keeps the exact key-event boundary independent of
      // test execution latency while preserving the candidate-A capacity.
      await insertPolicy(burstEventFixture.projectId, {
        monthlyEvents: 100_000,
        monthlyBytes: 262_144_000,
        keyEventRefill: 1,
      });
      const hundredEvents = makeEnvelope(
        Array.from({ length: 100 }, (_unused, index) =>
          makeEvent(
            nextEventId(),
            burstEventFixture.projectId,
            'production',
            `burst_events_${String(index)}`,
          ),
        ),
      );
      const hundredIdentity = await prepareIdentity(burstEventFixture, hundredEvents);
      await expect(
        repository.reserve(toRequest(burstEventFixture, hundredIdentity)),
      ).resolves.toMatchObject({ status: 'reserved', mode: 'enforce' });
      const oneMore = makeSingleEnvelope(
        burstEventFixture.projectId,
        'production',
        'burst_events_extra',
      );
      const oneMoreIdentity = await prepareIdentity(burstEventFixture, oneMore);
      const beforeBurstEventReject = await quotaSnapshot(burstEventFixture);
      const burstEventRejected = await repository.reserve(
        toRequest(burstEventFixture, oneMoreIdentity),
      );
      expect(burstEventRejected).toEqual({
        status: 'rate_limited',
        retryAfter: 1,
        scope: 'key',
        window: 'burst',
        resource: 'events',
      });
      expect(await quotaSnapshot(burstEventFixture)).toEqual(beforeBurstEventReject);

      const burstByteFixture = await createFixture('burst_bytes');
      // A slow byte refill keeps the exact key-byte boundary independent of
      // test execution latency while preserving the candidate-A capacity.
      await insertPolicy(burstByteFixture.projectId, {
        monthlyEvents: 100_000,
        monthlyBytes: 262_144_000,
        keyByteRefill: 1,
      });
      const maxEnvelope = makeMaximumEnvelope(
        burstByteFixture.projectId,
        'production',
        'burst_bytes',
      );
      const maxIdentity = await prepareIdentity(burstByteFixture, maxEnvelope);
      expect(maxIdentity.canonicalBytes).toBe(MAX_ENVELOPE_BYTES);
      await expect(
        repository.reserve(toRequest(burstByteFixture, maxIdentity)),
      ).resolves.toMatchObject({ status: 'reserved', mode: 'enforce' });
      // Remove elapsed-time refill before checking the exact byte-bucket rejection.
      await sql`
        UPDATE quota.admission_rate_buckets
        SET tokens = 0, refilled_at = clock_timestamp()
        WHERE (scope_type = 'project' AND scope_id = ${burstByteFixture.projectId})
           OR (scope_type = 'key' AND scope_id = ${burstByteFixture.writeKeyId})
      `;
      const smallEnvelope = makeSingleEnvelope(
        burstByteFixture.projectId,
        'production',
        'burst_bytes_small',
      );
      const smallIdentity = await prepareIdentity(burstByteFixture, smallEnvelope);
      const beforeBurstByteReject = await quotaSnapshot(burstByteFixture);
      const burstByteRejected = await repository.reserve(
        toRequest(burstByteFixture, smallIdentity),
      );
      expect(burstByteRejected).toEqual({
        status: 'rate_limited',
        retryAfter: smallIdentity.canonicalBytes,
        scope: 'key',
        window: 'burst',
        resource: 'bytes',
      });
      expect(await quotaSnapshot(burstByteFixture)).toEqual(beforeBurstByteReject);
    }, 20_000);

    it('serializes concurrent identical envelopes into one reservation and one charge', async () => {
      const fixture = await createFixture('same_envelope');
      await insertPolicy(fixture.projectId);
      const envelope = makeEnvelope([
        makeEvent(nextEventId(), fixture.projectId, 'production', 'same_one'),
        makeEvent(nextEventId(), fixture.projectId, 'production', 'same_two'),
      ]);
      const identity = await prepareIdentity(fixture, envelope);
      const request = toRequest(fixture, identity);
      const results = await Promise.all([
        repository.reserve(request),
        repository.reserve(request),
        repository.reserve(request),
        repository.reserve(request),
      ]);
      const reserved = results.filter((result) => result.status === 'reserved');
      const inProgress = results.filter((result) => result.status === 'admission_in_progress');
      expect(reserved).toHaveLength(1);
      expect(inProgress).toHaveLength(3);
      const reservedResult = reserved[0];
      if (reservedResult?.status !== 'reserved') throw new Error('Missing reserved result');
      for (const busy of inProgress) {
        expect(busy).toMatchObject({
          status: 'admission_in_progress',
          cycleId: reservedResult.cycleId,
          fence: reservedResult.fence,
        });
      }
      await expect(
        repository.finishAttempt({
          cycleId: reservedResult.cycleId,
          fence: reservedResult.fence,
          attemptToken: reservedResult.attemptToken,
          outcome: 'ack',
        }),
      ).resolves.toMatchObject({ status: 'confirmed', cycleId: reservedResult.cycleId });
      await expect(repository.reserve(request)).resolves.toMatchObject({
        status: 'duplicate',
        cycleId: reservedResult.cycleId,
        candidateMs: reservedResult.candidateMs,
        periodMs: reservedResult.periodMs,
        mode: 'enforce',
      });
      const counts = await projectRowCounts(fixture.projectId);
      expect(counts).toMatchObject({
        submissions: 1,
        reservations: 1,
        eventIndex: 2,
        eventLinks: 2,
      });
      const usage = await projectUsage(fixture.projectId);
      expect(usage.rows).toHaveLength(1);
      expect(usage.rows[0]).toMatchObject({
        reserved_events: 2,
        reserved_bytes: identity.canonicalBytes,
      });
    });

    it('serializes concurrent different envelopes and multiple keys against one project monthly budget', async () => {
      const fixture = await createFixture('different_envelopes');
      const secondKeyId = await createAdditionalKey(fixture, 'different_envelopes_second');
      await insertPolicy(fixture.projectId, {
        monthlyEvents: 4,
        monthlyBytes: 262_144_000,
      });
      const requests: QuotaReservationRequest[] = [];
      for (let index = 0; index < 8; index += 1) {
        const envelope = makeSingleEnvelope(
          fixture.projectId,
          'production',
          `different_${String(index)}`,
        );
        // oxlint-disable-next-line no-await-in-loop -- prepare one independent submission identity per concurrent caller.
        const identity = await prepareIdentity(fixture, envelope);
        requests.push(
          toRequest(fixture, identity, index % 2 === 0 ? fixture.writeKeyId : secondKeyId),
        );
      }
      const results = await Promise.all(requests.map((request) => repository.reserve(request)));
      const reserved = results.filter((result) => result.status === 'reserved');
      const limited = results.filter((result) => result.status === 'rate_limited');
      expect(reserved).toHaveLength(4);
      expect(limited).toHaveLength(4);
      for (const result of limited) {
        expect(result).toMatchObject({
          status: 'rate_limited',
          scope: 'project',
          window: 'monthly',
          resource: 'events',
        });
      }
      const counts = await projectRowCounts(fixture.projectId);
      expect(counts).toMatchObject({
        submissions: 4,
        reservations: 4,
        eventIndex: 4,
        eventLinks: 4,
      });
      const usage = await projectUsage(fixture.projectId);
      expect(usage.rows[0]?.reserved_events).toBe(4);
      expect(usage.rows[0]?.reserved_bytes).toBeGreaterThan(0);
    }, 15_000);

    it('locks overlapping concurrent envelopes in deterministic UUID order without deadlock', async () => {
      const fixture = await createFixture('lock_order');
      const secondKeyId = await createAdditionalKey(fixture, 'lock_order_second');
      await insertPolicy(fixture.projectId);
      const sharedEvents = Array.from({ length: 20 }, (_unused, index) =>
        makeEvent(nextEventId(), fixture.projectId, 'production', `lock_order_${String(index)}`),
      );
      const forwardIdentity = await prepareIdentity(fixture, makeEnvelope(sharedEvents));
      // oxlint-disable-next-line unicorn/no-array-reverse -- configured TypeScript lib predates toReversed.
      const reversedSharedEvents = [...sharedEvents].reverse();
      const reverseIdentity = await prepareIdentity(fixture, makeEnvelope(reversedSharedEvents));
      expect(forwardIdentity.eventIds).not.toEqual(reverseIdentity.eventIds);
      // oxlint-disable-next-line unicorn/no-array-reverse -- configured TypeScript lib predates toReversed.
      const reversedEventIds = [...reverseIdentity.eventIds].reverse();
      expect(forwardIdentity.eventIds).toEqual(reversedEventIds);

      // Six concurrent callers submit the same twenty event IDs in forward and
      // reverse order across two keys. Deterministic UUID ordering plus the
      // project usage lock must serialize them without deadlock or partial writes.
      const requests = Array.from({ length: 6 }, (_unused, index) =>
        index % 2 === 0
          ? toRequest(fixture, forwardIdentity, fixture.writeKeyId)
          : toRequest(fixture, reverseIdentity, secondKeyId),
      );
      const results = await Promise.all(requests.map((request) => repository.reserve(request)));
      const reserved = results.filter((result) => result.status === 'reserved');
      const inProgress = results.filter((result) => result.status === 'admission_in_progress');
      expect(reserved).toHaveLength(2);
      expect(inProgress).toHaveLength(4);
      for (const winner of reserved) {
        // oxlint-disable-next-line no-await-in-loop -- confirm each owned cycle sequentially.
        await expect(
          repository.finishAttempt({
            cycleId: winner.cycleId,
            fence: winner.fence,
            attemptToken: winner.attemptToken,
            outcome: 'ack',
          }),
        ).resolves.toMatchObject({ status: 'confirmed', cycleId: winner.cycleId });
      }
      await expect(
        repository.reserve(toRequest(fixture, forwardIdentity, fixture.writeKeyId)),
      ).resolves.toMatchObject({ status: 'duplicate', mode: 'enforce' });
      await expect(
        repository.reserve(toRequest(fixture, reverseIdentity, secondKeyId)),
      ).resolves.toMatchObject({ status: 'duplicate', mode: 'enforce' });

      const counts = await projectRowCounts(fixture.projectId);
      expect(counts).toMatchObject({
        submissions: 2,
        reservations: 2,
        eventIndex: 20,
        eventLinks: 40,
      });
      const usage = await projectUsage(fixture.projectId);
      expect(usage.rows[0]).toMatchObject({
        reserved_events: 40,
        reserved_bytes: forwardIdentity.canonicalBytes + reverseIdentity.canonicalBytes,
      });
      const [indexState] = await sql<
        {
          readonly identities: number;
          readonly epochs: number;
          readonly admission_times: number;
        }[]
      >`
        SELECT count(*)::int AS identities,
          count(DISTINCT epoch)::int AS epochs,
          count(DISTINCT first_admission_ms)::int AS admission_times
        FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId}
      `;
      expect(indexState).toEqual({ identities: 20, epochs: 1, admission_times: 1 });
    }, 20_000);

    it('rolls back concurrent same-ID content conflicts without partial deduction', async () => {
      const fixture = await createFixture('content_conflict');
      await insertPolicy(fixture.projectId);
      const eventId = nextEventId();
      const firstEvent = makeEvent(eventId, fixture.projectId, 'production', 'content_first');
      const secondEvent = makeEvent(eventId, fixture.projectId, 'production', 'content_second');
      const firstIdentity = await prepareIdentity(fixture, makeEnvelope([firstEvent]));
      const secondIdentity = await prepareIdentity(fixture, makeEnvelope([secondEvent]));
      expect(secondIdentity.submissionId).toBe(firstIdentity.submissionId);

      const results = await Promise.all([
        repository.reserve(toRequest(fixture, firstIdentity)),
        repository.reserve(toRequest(fixture, secondIdentity)),
      ]);
      expect(results.filter((result) => result.status === 'reserved')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'admission_conflict')).toHaveLength(1);
      const winnerIndex = results.findIndex((result) => result.status === 'reserved');
      const winnerIdentity = winnerIndex === 0 ? firstIdentity : secondIdentity;
      const counts = await projectRowCounts(fixture.projectId);
      expect(counts).toMatchObject({
        submissions: 1,
        reservations: 1,
        eventIndex: 1,
        eventLinks: 1,
      });
      const usage = await projectUsage(fixture.projectId);
      expect(usage.rows[0]).toMatchObject({
        reserved_events: 1,
        reserved_bytes: winnerIdentity.canonicalBytes,
      });
      const [stored] = await sql<{ readonly digest: string }[]>`
        SELECT digest
        FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId}
          AND environment = 'production'
          AND event_id = ${eventId}::uuid
      `;
      expect(stored?.digest).toBe(winnerIdentity.eventDigests[eventId]?.['1']);
    }, 15_000);

    it('binds event identities, links, and latest cycles to their own text scope', async () => {
      const alpha = await createFixture('scope_binding_alpha');
      const beta = await createFixture('scope_binding_beta');
      await insertPolicy(alpha.projectId);
      await insertPolicy(beta.projectId);
      const alphaIdentity = await prepareIdentity(
        alpha,
        makeSingleEnvelope(alpha.projectId, 'production', 'scope_binding_alpha'),
      );
      const betaIdentity = await prepareIdentity(
        beta,
        makeSingleEnvelope(beta.projectId, 'production', 'scope_binding_beta'),
      );
      const alphaReserved = await repository.reserve(toRequest(alpha, alphaIdentity));
      const betaReserved = await repository.reserve(toRequest(beta, betaIdentity));
      if (alphaReserved.status !== 'reserved' || betaReserved.status !== 'reserved') {
        throw new Error('Scope binding fixtures were not reserved');
      }
      const [alphaIdentityRow] = await sql<{ readonly event_id: string; readonly epoch: string }[]>`
        SELECT event_id::text AS event_id, epoch::text AS epoch
        FROM quota.event_admission_index
        WHERE project_id = ${alpha.projectId}
          AND environment = 'production'
      `;
      if (alphaIdentityRow === undefined) throw new Error('Alpha identity row is missing');

      const crossScopeEventId = nextEventId();
      await expect(sql`
        INSERT INTO quota.event_admission_index (
          project_id, environment, event_id, digest, digest_key_version, epoch,
          first_admission_ms, state, tombstone, tombstone_ms
        ) VALUES (
          ${alpha.projectId}, 'production', ${crossScopeEventId}::uuid,
          ${'a'.repeat(64)}, 1, ${betaReserved.cycleId}, 1, 'pending', false, NULL
        )
      `).rejects.toMatchObject({ code: '23503' });
      await expect(sql`
        INSERT INTO quota.event_admission_links (
          project_id, environment, event_id, epoch, cycle_id, state
        ) VALUES (
          ${alpha.projectId}, 'production', ${alphaIdentityRow.event_id}::uuid,
          ${alphaIdentityRow.epoch}::bigint, ${betaReserved.cycleId}, 'active'
        )
      `).rejects.toMatchObject({ code: '23503' });
      await expect(sql`
        UPDATE quota.admission_submissions
        SET latest_cycle_id = ${betaReserved.cycleId}
        WHERE project_id = ${alpha.projectId}
      `).rejects.toMatchObject({ code: '23503' });
    }, 15_000);

    it('serializes key revocation and key scope changes against admission without partial writes', async () => {
      const revokedFixture = await createFixture('revocation_race');
      await insertPolicy(revokedFixture.projectId);
      const revokedEnvelope = makeSingleEnvelope(
        revokedFixture.projectId,
        'production',
        'revocation_race',
      );
      const revokedIdentity = await prepareIdentity(revokedFixture, revokedEnvelope);
      const revokedBefore = await quotaSnapshot(revokedFixture);
      let releaseRevocation!: () => void;
      const revocationGate = new Promise<void>((resolve) => {
        releaseRevocation = resolve;
      });
      let revocationApplied!: () => void;
      const revokedUpdate = new Promise<void>((resolve) => {
        revocationApplied = resolve;
      });
      const revoking = sql.begin(async (tx) => {
        await tx`
          UPDATE public.project_write_keys
          SET revoked_at = clock_timestamp()
          WHERE id = ${revokedFixture.writeKeyId}
        `;
        revocationApplied();
        await revocationGate;
      });
      await revokedUpdate;
      const pending = repository.reserve(toRequest(revokedFixture, revokedIdentity));
      let settled = false;
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await waitForAdmitLockWaiter();
      expect(settled).toBe(false);
      releaseRevocation();
      await revoking;
      await expect(pending).resolves.toEqual({ status: 'permission_denied' });
      expect(await quotaSnapshot(revokedFixture)).toEqual(revokedBefore);

      const scopeFixture = await createFixture('scope_race', ['production', 'staging']);
      await insertPolicy(scopeFixture.projectId);
      const scopeEnvelope = makeSingleEnvelope(scopeFixture.projectId, 'production', 'scope_race');
      const scopeIdentity = await prepareIdentity(scopeFixture, scopeEnvelope);
      const scopeBefore = await quotaSnapshot(scopeFixture);
      let releaseScope!: () => void;
      const scopeGate = new Promise<void>((resolve) => {
        releaseScope = resolve;
      });
      let scopeApplied!: () => void;
      const scopeUpdate = new Promise<void>((resolve) => {
        scopeApplied = resolve;
      });
      const changingScope = sql.begin(async (tx) => {
        await tx`
          UPDATE public.project_write_keys
          SET environment = 'staging'
          WHERE id = ${scopeFixture.writeKeyId}
        `;
        scopeApplied();
        await scopeGate;
      });
      await scopeUpdate;
      const scopePending = repository.reserve(toRequest(scopeFixture, scopeIdentity));
      let scopeSettled = false;
      void scopePending.then(
        () => {
          scopeSettled = true;
        },
        () => {
          scopeSettled = true;
        },
      );
      await waitForAdmitLockWaiter();
      expect(scopeSettled).toBe(false);
      releaseScope();
      await changingScope;
      await expect(scopePending).resolves.toEqual({ status: 'permission_denied' });
      expect(await quotaSnapshot(scopeFixture)).toEqual(scopeBefore);

      const mismatchFixture = await createFixture('scope_mismatch');
      await insertPolicy(mismatchFixture.projectId);
      const mismatchBefore = await quotaSnapshot(mismatchFixture);
      const mismatchRequest: QuotaReservationRequest = {
        ...toRequest(mismatchFixture, scopeIdentity),
        writeKeyId: revokedFixture.writeKeyId,
      };
      await expect(repository.reserve(mismatchRequest)).resolves.toEqual({
        status: 'permission_denied',
      });
      expect(await quotaSnapshot(mismatchFixture)).toEqual(mismatchBefore);
    }, 15_000);

    it('preserves per-event first admission across overlapping and reordered batches and supports key versions', async () => {
      const fixture = await createFixture('overlap_history');
      await insertPolicy(fixture.projectId, { currentDigestVersion: 1 });
      const oldId = nextEventId();
      const newId = nextEventId();
      const oldEvent = makeEvent(oldId, fixture.projectId, 'production', 'history_old');
      const newEvent = makeEvent(newId, fixture.projectId, 'production', 'history_new');
      const firstEnvelope = makeEnvelope([oldEvent]);
      const firstIdentity = await prepareIdentity(fixture, firstEnvelope);
      const firstResult = await repository.reserve(toRequest(fixture, firstIdentity));
      if (firstResult.status !== 'reserved')
        throw new Error('First history submission was not reserved');
      const [oldIndexFirst] = await sql<
        {
          readonly first_admission_ms: string;
          readonly epoch: string;
          readonly digest_key_version: number;
          readonly digest: string;
        }[]
      >`
        SELECT first_admission_ms::text AS first_admission_ms, epoch::text AS epoch,
          digest_key_version, digest
        FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId} AND environment = 'production'
          AND event_id = ${oldId}::uuid
      `;
      expect(oldIndexFirst?.first_admission_ms).toBe(String(firstResult.candidateMs));

      // Advance the policy's digest key version; old events must verify with their stored version.
      await sql`
        UPDATE quota.project_admission_policies
        SET current_digest_version = 2, revision = revision + 1
        WHERE project_id = ${fixture.projectId}
      `;
      const mixedIdentity = await prepareIdentity(fixture, makeEnvelope([newEvent, oldEvent]));
      const mixedResult = await repository.reserve(toRequest(fixture, mixedIdentity));
      if (mixedResult.status !== 'reserved')
        throw new Error('Mixed history submission was not reserved');
      const [oldAfterMixed] = await sql<
        {
          readonly first_admission_ms: string;
          readonly epoch: string;
          readonly digest_key_version: number;
          readonly digest: string;
        }[]
      >`
        SELECT first_admission_ms::text AS first_admission_ms, epoch::text AS epoch,
          digest_key_version, digest
        FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId} AND environment = 'production'
          AND event_id = ${oldId}::uuid
      `;
      expect(oldAfterMixed).toEqual(oldIndexFirst);
      const [newAfterMixed] = await sql<
        {
          readonly first_admission_ms: string;
          readonly digest_key_version: number;
        }[]
      >`
        SELECT first_admission_ms::text AS first_admission_ms, digest_key_version
        FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId} AND environment = 'production'
          AND event_id = ${newId}::uuid
      `;
      expect(newAfterMixed).toEqual({
        first_admission_ms: String(mixedResult.candidateMs),
        digest_key_version: 2,
      });

      // Reordered identical events keep both original event-level times.
      const reorderedIdentity = await prepareIdentity(fixture, makeEnvelope([oldEvent, newEvent]));
      const reorderedResult = await repository.reserve(toRequest(fixture, reorderedIdentity));
      expect(reorderedResult).toMatchObject({ status: 'reserved', mode: 'enforce' });
      const [links] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM quota.event_admission_links
        WHERE project_id = ${fixture.projectId} AND event_id = ${oldId}::uuid
      `;
      expect(links?.count).toBe(3);

      // Same ordered event IDs with different content: same submission ID, different digest.
      const conflictEvent = makeEvent(
        oldId,
        fixture.projectId,
        'production',
        'history_old_changed',
      );
      const conflictIdentity = await prepareIdentity(fixture, makeEnvelope([conflictEvent]));
      expect(conflictIdentity.submissionId).toBe(firstIdentity.submissionId);
      const conflictBefore = await quotaSnapshot(fixture);
      await expect(repository.reserve(toRequest(fixture, conflictIdentity))).resolves.toEqual({
        status: 'admission_conflict',
      });
      expect(await quotaSnapshot(fixture)).toEqual(conflictBefore);

      // Event-level digest conflict after a new event has already been written rolls back everything.
      const conflictEarlyId = '019c0000-0000-7000-8000-0000c0000001';
      const conflictXId = '019c0000-0000-7000-8000-0000c0000002';
      const conflictFixture = await createFixture('event_conflict_rollback');
      await insertPolicy(conflictFixture.projectId);
      const originalX = makeEvent(
        conflictXId,
        conflictFixture.projectId,
        'production',
        'conflict_original',
      );
      const originalXEnvelope = makeEnvelope([originalX]);
      const originalXIdentity = await prepareIdentity(conflictFixture, originalXEnvelope);
      await expect(
        repository.reserve(toRequest(conflictFixture, originalXIdentity)),
      ).resolves.toMatchObject({ status: 'reserved' });
      const rollbackBefore = await quotaSnapshot(conflictFixture);
      const earlyNew = makeEvent(
        conflictEarlyId,
        conflictFixture.projectId,
        'production',
        'conflict_early',
      );
      const changedX = makeEvent(
        conflictXId,
        conflictFixture.projectId,
        'production',
        'conflict_changed',
      );
      const conflictBatchIdentity = await prepareIdentity(
        conflictFixture,
        makeEnvelope([earlyNew, changedX]),
      );
      await expect(
        repository.reserve(toRequest(conflictFixture, conflictBatchIdentity)),
      ).resolves.toEqual({ status: 'admission_conflict' });
      expect(await quotaSnapshot(conflictFixture)).toEqual(rollbackBefore);

      // Missing old digest version fails closed with no partial mutation.
      const onlyV2Custody = LocalTestQuotaCustody.create({
        currentVersion: 2,
        keys: new Map([[2, DIGEST_KEYS.get(2)!]]),
      });
      const missingVersionEvent = makeEvent(
        nextEventId(),
        fixture.projectId,
        'production',
        'missing_version_new',
      );
      const missingVersionIdentity = await prepareIdentity(
        fixture,
        makeEnvelope([missingVersionEvent, oldEvent]),
        onlyV2Custody,
      );
      const missingVersionBefore = await quotaSnapshot(fixture);
      await expect(repository.reserve(toRequest(fixture, missingVersionIdentity))).resolves.toEqual(
        { status: 'key_unavailable' },
      );
      expect(await quotaSnapshot(fixture)).toEqual(missingVersionBefore);

      // Repeated event IDs in one envelope are rejected before any mutation.
      const duplicateEnvelope = makeEnvelope([oldEvent, oldEvent]);
      const duplicateIdentity = await prepareIdentity(fixture, duplicateEnvelope);
      const duplicateBefore = await quotaSnapshot(fixture);
      await expect(repository.reserve(toRequest(fixture, duplicateIdentity))).resolves.toEqual({
        status: 'duplicate_event_id',
      });
      expect(await quotaSnapshot(fixture)).toEqual(duplicateBefore);
    }, 15_000);

    it('verifies every recorded event key version before a mixed-version duplicate succeeds', async () => {
      const fixture = await createFixture('mixed_version_duplicate');
      await insertPolicy(fixture.projectId, { currentDigestVersion: 1 });
      const rotatingCustody = LocalTestQuotaCustody.create({
        currentVersion: 1,
        keys: new Map([[1, DIGEST_KEYS.get(1)!]]),
      });
      const firstId = nextEventId();
      const secondId = nextEventId();
      const firstEvent = makeEvent(firstId, fixture.projectId, 'production', 'mixed_version_first');
      const secondEvent = makeEvent(
        secondId,
        fixture.projectId,
        'production',
        'mixed_version_second',
      );

      const firstIdentity = await prepareIdentity(
        fixture,
        makeEnvelope([firstEvent]),
        rotatingCustody,
      );
      await expect(repository.reserve(toRequest(fixture, firstIdentity))).resolves.toMatchObject({
        status: 'reserved',
        mode: 'enforce',
      });

      rotatingCustody.rotateKey(2, DIGEST_KEYS.get(2)!);
      await sql`
        UPDATE quota.project_admission_policies
        SET current_digest_version = 2, revision = revision + 1
        WHERE project_id = ${fixture.projectId}
      `;
      const mixedIdentity = await prepareIdentity(
        fixture,
        makeEnvelope([firstEvent, secondEvent]),
        rotatingCustody,
      );
      const mixed = await repository.reserve(toRequest(fixture, mixedIdentity));
      if (mixed.status !== 'reserved') {
        throw new Error('Mixed-version submission was not reserved');
      }
      await expect(
        repository.finishAttempt({
          cycleId: mixed.cycleId,
          fence: mixed.fence,
          attemptToken: mixed.attemptToken,
          outcome: 'ack',
        }),
      ).resolves.toMatchObject({ status: 'confirmed', cycleId: mixed.cycleId });
      const indexVersions = await sql<
        { readonly event_id: string; readonly digest_key_version: number }[]
      >`
        SELECT event_id::text AS event_id, digest_key_version
        FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId}
          AND environment = 'production'
        ORDER BY event_id::text
      `;
      expect(indexVersions).toHaveLength(2);
      expect(indexVersions.find((row) => row.event_id === firstId)?.digest_key_version).toBe(1);
      expect(indexVersions.find((row) => row.event_id === secondId)?.digest_key_version).toBe(2);
      const [linkCount] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM quota.event_admission_links
        WHERE project_id = ${fixture.projectId}
      `;
      expect(linkCount?.count).toBe(3);
      expect((await projectUsage(fixture.projectId)).rows[0]).toMatchObject({
        reserved_events: 3,
        reserved_bytes: firstIdentity.canonicalBytes + mixedIdentity.canonicalBytes,
      });

      const onlyV2Custody = LocalTestQuotaCustody.create({
        currentVersion: 2,
        keys: new Map([[2, DIGEST_KEYS.get(2)!]]),
      });
      const missingMaterialIdentity = await prepareIdentity(
        fixture,
        makeEnvelope([firstEvent, secondEvent]),
        onlyV2Custody,
      );
      expect(missingMaterialIdentity.submissionId).toBe(mixedIdentity.submissionId);
      expect(missingMaterialIdentity.batchDigests['2']).toBe(mixedIdentity.batchDigests['2']);
      const beforeDuplicateRetries = await quotaSnapshot(fixture);
      await expect(
        repository.reserve(toRequest(fixture, missingMaterialIdentity)),
      ).resolves.toEqual({ status: 'key_unavailable' });
      expect(await quotaSnapshot(fixture)).toEqual(beforeDuplicateRetries);

      await expect(repository.reserve(toRequest(fixture, mixedIdentity))).resolves.toMatchObject({
        status: 'duplicate',
        cycleId: mixed.cycleId,
        candidateMs: mixed.candidateMs,
        periodMs: mixed.periodMs,
        mode: 'enforce',
      });
      expect(await quotaSnapshot(fixture)).toEqual(beforeDuplicateRetries);
    }, 15_000);

    it('fails closed duplicate retries when identity or link evidence is missing', async () => {
      const fixture = await createFixture('missing_duplicate_evidence');
      await insertPolicy(fixture.projectId);
      const envelope = makeSingleEnvelope(
        fixture.projectId,
        'production',
        'missing_duplicate_evidence',
      );
      const identity = await prepareIdentity(fixture, envelope);
      await expect(repository.reserve(toRequest(fixture, identity))).resolves.toMatchObject({
        status: 'reserved',
        mode: 'enforce',
      });

      await sql`
        DELETE FROM quota.event_admission_links
        WHERE project_id = ${fixture.projectId}
      `;
      const afterLinkRemoval = await quotaSnapshot(fixture);
      await expect(repository.reserve(toRequest(fixture, identity))).resolves.toEqual({
        status: 'quota_unavailable',
      });
      expect(await quotaSnapshot(fixture)).toEqual(afterLinkRemoval);

      await sql`
        DELETE FROM quota.event_admission_index
        WHERE project_id = ${fixture.projectId}
      `;
      const afterIdentityRemoval = await quotaSnapshot(fixture);
      await expect(repository.reserve(toRequest(fixture, identity))).resolves.toEqual({
        status: 'quota_unavailable',
      });
      expect(await quotaSnapshot(fixture)).toEqual(afterIdentityRemoval);
    }, 15_000);

    it('rolls current-month usage over after UTC month boundaries and computes Retry-After independent of session TimeZone', async () => {
      const rolloverFixture = await createFixture('utc_rollover');
      await insertPolicy(rolloverFixture.projectId, {
        monthlyEvents: 1,
        monthlyBytes: 262_144_000,
      });
      const previousPeriod = await sql<{ readonly period: string }[]>`
        SELECT (
          (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') - interval '1 month')
          AT TIME ZONE 'UTC'
        )::text AS period
      `;
      const previousPeriodStart = previousPeriod[0]?.period;
      if (previousPeriodStart === undefined) throw new Error('Previous period was not computed');
      await sql`
        INSERT INTO quota.project_usage_periods (
          project_id, period_start, reserved_events, reserved_bytes
        ) VALUES (
          ${rolloverFixture.projectId}, ${previousPeriodStart}::timestamptz, 1, 100
        )
      `;
      const envelope = makeSingleEnvelope(rolloverFixture.projectId, 'production', 'utc_rollover');
      const identity = await prepareIdentity(rolloverFixture, envelope);
      const reserved = await repository.reserve(toRequest(rolloverFixture, identity));
      if (reserved.status !== 'reserved') throw new Error('Rollover admission was not reserved');
      const [currentPeriod] = await sql<{ readonly period_ms: string }[]>`
        SELECT (extract(epoch FROM quota.period_for(clock_timestamp())) * 1000)::bigint::text AS period_ms
      `;
      expect(String(reserved.periodMs)).toBe(currentPeriod?.period_ms);
      const priorUsage = await projectUsage(rolloverFixture.projectId, previousPeriodStart);
      expect(priorUsage.rows).toHaveLength(1);
      expect(priorUsage.rows[0]).toMatchObject({ reserved_events: 1, reserved_bytes: 100 });
      const currentUsage = await projectUsage(
        rolloverFixture.projectId,
        new Date(reserved.periodMs).toISOString(),
      );
      expect(currentUsage.rows).toHaveLength(1);
      expect(currentUsage.rows[0]).toMatchObject({
        reserved_events: 1,
        reserved_bytes: identity.canonicalBytes,
      });

      const timezoneFixture = await createFixture('timezone_retry');
      await insertPolicy(timezoneFixture.projectId, {
        monthlyEvents: 0,
        monthlyBytes: 262_144_000,
      });
      const timezoneEnvelope = makeSingleEnvelope(
        timezoneFixture.projectId,
        'production',
        'timezone_retry',
      );
      const timezoneIdentity = await prepareIdentity(timezoneFixture, timezoneEnvelope);
      const timezoneRequest = toRequest(timezoneFixture, timezoneIdentity);
      const retryAfterValues: number[] = [];
      for (const timeZone of ['UTC', 'America/New_York', 'Europe/Berlin', 'Asia/Tokyo']) {
        // oxlint-disable-next-line no-await-in-loop -- each timezone is a separate session-level check.
        const raw = await callAdmitRaw(timezoneRequest, { timeZone });
        expect(raw).toMatchObject({
          status: 'rate_limited',
          scope: 'project',
          window: 'monthly',
          resource: 'events',
        });
        if (
          typeof raw === 'object' &&
          raw !== null &&
          'retry_after' in raw &&
          typeof raw.retry_after === 'number'
        ) {
          retryAfterValues.push(raw.retry_after);
        }
      }
      expect(retryAfterValues).toHaveLength(4);
      expect(Math.max(...retryAfterValues) - Math.min(...retryAfterValues)).toBeLessThanOrEqual(2);
      for (const value of retryAfterValues) {
        expect(value).toBeGreaterThanOrEqual(1);
        expect(value).toBeLessThan(32 * 24 * 60 * 60);
      }
    }, 15_000);

    it('computes UTC month periods at exact millisecond boundaries independent of session TimeZone', async () => {
      const cases = [
        { input: '2025-12-31T23:59:59.999Z', expected: '2025-12-01T00:00:00.000Z' },
        { input: '2026-01-01T00:00:00.000Z', expected: '2026-01-01T00:00:00.000Z' },
        { input: '2026-01-31T23:59:59.999Z', expected: '2026-01-01T00:00:00.000Z' },
        { input: '2026-02-01T00:00:00.000Z', expected: '2026-02-01T00:00:00.000Z' },
        { input: '2026-03-31T23:59:59.999Z', expected: '2026-03-01T00:00:00.000Z' },
        { input: '2026-04-01T00:00:00.000Z', expected: '2026-04-01T00:00:00.000Z' },
      ];
      for (const timeZone of ['UTC', 'America/New_York', 'Europe/Berlin', 'Asia/Tokyo']) {
        for (const boundary of cases) {
          // oxlint-disable-next-line no-await-in-loop -- check each timezone/boundary pair explicitly.
          const [row] = await sql.begin(async (tx) => {
            await tx.unsafe(`SET LOCAL TIME ZONE '${timeZone}'`);
            return tx<{ readonly matches: boolean }[]>`
              SELECT quota.period_for(${boundary.input}::timestamptz) =
                ${boundary.expected}::timestamptz AS matches
            `;
          });
          expect({ timeZone, input: boundary.input, matches: row?.matches }).toEqual({
            timeZone,
            input: boundary.input,
            matches: true,
          });
        }
      }
    });

    it('requires whole refilled tokens and never moves a refill anchor backward', async () => {
      const fixture = await createFixture('fractional_refill');
      await insertPolicy(fixture.projectId, {
        monthlyEvents: 100_000,
        monthlyBytes: 262_144_000,
        keyEventRefill: 1,
        projectEventRefill: 1,
        keyByteRefill: 1,
        projectByteRefill: 1,
      });
      const envelope = makeSingleEnvelope(fixture.projectId, 'production', 'fractional_refill');
      const identity = await prepareIdentity(fixture, envelope);
      await sql`
        INSERT INTO quota.admission_rate_buckets (scope_type, scope_id, resource, tokens, refilled_at)
        VALUES
          ('project', ${fixture.projectId}, 'events', 0.9, clock_timestamp()),
          ('project', ${fixture.projectId}, 'bytes', 1048576, clock_timestamp()),
          ('key', ${fixture.writeKeyId}, 'events', 0.9, clock_timestamp()),
          ('key', ${fixture.writeKeyId}, 'bytes', 1048576, clock_timestamp())
      `;
      const rejected = await repository.reserve(toRequest(fixture, identity));
      expect(rejected).toEqual({
        status: 'rate_limited',
        retryAfter: 1,
        scope: 'key',
        window: 'burst',
        resource: 'events',
      });
      await sql`
        UPDATE quota.admission_rate_buckets
        SET refilled_at = clock_timestamp() - interval '1 second'
        WHERE (scope_type = 'project' AND scope_id = ${fixture.projectId})
           OR (scope_type = 'key' AND scope_id = ${fixture.writeKeyId})
      `;
      await expect(repository.reserve(toRequest(fixture, identity))).resolves.toMatchObject({
        status: 'reserved',
        mode: 'enforce',
      });

      const anchorFixture = await createFixture('future_refill_anchor');
      await insertPolicy(anchorFixture.projectId);
      const anchorEnvelope = makeSingleEnvelope(
        anchorFixture.projectId,
        'production',
        'future_refill_anchor',
      );
      const anchorIdentity = await prepareIdentity(anchorFixture, anchorEnvelope);
      await sql`
        INSERT INTO quota.admission_rate_buckets (scope_type, scope_id, resource, tokens, refilled_at)
        VALUES
          ('project', ${anchorFixture.projectId}, 'events', 10, clock_timestamp() + interval '1 hour'),
          ('project', ${anchorFixture.projectId}, 'bytes', 4194304, clock_timestamp() + interval '1 hour'),
          ('key', ${anchorFixture.writeKeyId}, 'events', 10, clock_timestamp() + interval '1 hour'),
          ('key', ${anchorFixture.writeKeyId}, 'bytes', 1048576, clock_timestamp() + interval '1 hour')
      `;
      await expect(
        repository.reserve(toRequest(anchorFixture, anchorIdentity)),
      ).resolves.toMatchObject({ status: 'reserved', mode: 'enforce' });
      const anchors = await sql<
        {
          readonly scope_type: string;
          readonly resource: string;
          readonly future: boolean;
          readonly tokens: string;
        }[]
      >`
        SELECT scope_type, resource,
          refilled_at > clock_timestamp() + interval '59 minutes' AS future,
          tokens::text AS tokens
        FROM quota.admission_rate_buckets
        WHERE (scope_type = 'project' AND scope_id = ${anchorFixture.projectId})
           OR (scope_type = 'key' AND scope_id = ${anchorFixture.writeKeyId})
        ORDER BY scope_type, resource
      `;
      expect(anchors).toHaveLength(4);
      for (const anchor of anchors) {
        expect({
          scope: anchor.scope_type,
          resource: anchor.resource,
          future: anchor.future,
        }).toEqual({ scope: anchor.scope_type, resource: anchor.resource, future: true });
      }
      const eventAnchors = anchors.filter((anchor) => anchor.resource === 'events');
      expect(eventAnchors.map((anchor) => Number(anchor.tokens))).toEqual([9, 9]);
    });
  });

  describe('shadow and off defaults', () => {
    beforeAll(async () => {
      await setQuotaMode('shadow');
    });

    afterAll(async () => {
      await setQuotaMode('off');
    });

    it('records shadow usage and would_reject without rejecting or creating negative debt', async () => {
      const fixture = await createFixture('shadow_counter');
      await insertPolicy(fixture.projectId, {
        mode: 'shadow',
        monthlyEvents: 1,
        monthlyBytes: 262_144_000,
      });
      const firstEnvelope = makeSingleEnvelope(fixture.projectId, 'production', 'shadow_first');
      const firstIdentity = await prepareIdentity(fixture, firstEnvelope);
      const first = await repository.reserve(toRequest(fixture, firstIdentity));
      expect(first).toMatchObject({ status: 'reserved', mode: 'shadow' });
      const firstWouldReject = first.status === 'reserved' ? first.wouldReject : 'missing';
      expect(firstWouldReject).toBeUndefined();
      const secondEnvelope = makeSingleEnvelope(fixture.projectId, 'production', 'shadow_second');
      const secondIdentity = await prepareIdentity(fixture, secondEnvelope);
      const second = await repository.reserve(toRequest(fixture, secondIdentity));
      expect(second).toMatchObject({
        status: 'reserved',
        mode: 'shadow',
        wouldReject: {
          scope: 'project',
          window: 'monthly',
          resource: 'events',
        },
      });
      const secondRetryAfter =
        second.status === 'reserved' ? second.wouldReject?.retryAfter : undefined;
      expect(secondRetryAfter).toBeGreaterThanOrEqual(1);
      const usage = await projectUsage(fixture.projectId);
      expect(usage.rows[0]).toMatchObject({ reserved_events: 2 });
      const [negativeBuckets] = await sql<{ readonly count: number }[]>`
        SELECT count(*)::int AS count
        FROM quota.admission_rate_buckets
        WHERE tokens < 0
      `;
      expect(negativeBuckets?.count).toBe(0);

      const offFixture = await createFixture('policy_off_under_enforce');
      await insertPolicy(offFixture.projectId, { mode: 'off' });
      await setQuotaMode('enforce');
      try {
        const offEnvelope = makeSingleEnvelope(offFixture.projectId, 'production', 'policy_off');
        const offIdentity = await prepareIdentity(offFixture, offEnvelope);
        const offBefore = await quotaSnapshot(offFixture);
        await expect(repository.reserve(toRequest(offFixture, offIdentity))).resolves.toEqual({
          status: 'off',
        });
        expect(await quotaSnapshot(offFixture)).toEqual(offBefore);
      } finally {
        await setQuotaMode('shadow');
      }
    }, 15_000);
  });
});
