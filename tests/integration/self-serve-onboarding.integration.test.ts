import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createClient } from '@clickhouse/client';
import { connect } from '@nats-io/transport-node';
import postgres, { type Sql } from 'postgres';
import { v7 as uuidv7 } from 'uuid';
import { describe, expect, it } from 'vitest';

import {
  ClickHouseEventQueryStore,
  createApiApp,
  PostgresAuthControlPlane,
  PostgresProjectUsageStore,
  PostgresSelfServeStore,
  resolveSelfServeConfig,
  type BootstrapResult,
  type OidcProvider,
  type SelfServeConfig,
} from '@spectro/api';
import {
  createIngestApp,
  FencedQuotaAdmissionCoordinator,
  PostgresIngestWriteKeyAuthorizer,
  PostgresQuotaAdmissionRepository,
} from '@spectro/ingest';
import {
  deleteJetStreamStream,
  ensureJetStreamPipeline,
  JetStreamAdmissionSink,
  JetStreamAdmissionSource,
  LocalTestQuotaCustody,
} from '@spectro/pipeline';
import {
  ClickHouseProcessedEventWriter,
  EventProcessor,
  PostgresEventAdmissionRepository,
  ProcessorWorker,
} from '@spectro/processor';
import {
  ENVELOPE_VERSION,
  EVENT_VERSION,
  validateEnvelope,
  type Envelope,
} from '@spectro/protocol';

const origin = 'https://console.example';
const site = 'https://app.example';
const address = '192.0.2.64';
const environment = 'production';
const bootstrap = '/v1/onboarding/bootstrap';
const configUrl = '/v1/public/onboarding-config';
type App = ReturnType<typeof createApiApp>;
type Headers = Record<string, string>;

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function syntheticProvider(
  issuer: string,
  subject: string,
  verified: boolean,
  code: string,
): OidcProvider {
  let expected: { state: string; nonce: string; challenge: string } | undefined;
  return {
    async authorizationUrl({ state, nonce, codeVerifier }) {
      const challenge = hash(codeVerifier).toString('base64url');
      expected = { state, nonce, challenge };
      const query = new URLSearchParams({
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        response_type: 'code',
      });
      return new URL(`${issuer}/authorize?${query}`);
    },
    async exchange({ callbackUrl, state, nonce, codeVerifier }) {
      if (
        !expected ||
        callbackUrl.searchParams.get('code') !== code ||
        callbackUrl.searchParams.get('state') !== state ||
        state !== expected.state ||
        nonce !== expected.nonce ||
        hash(codeVerifier).toString('base64url') !== expected.challenge
      )
        throw new Error('Invalid synthetic code exchange');
      expected = undefined;
      return { issuer, subject, email: `${subject}@example.test`, emailVerified: verified };
    },
  };
}

async function login(app: App, code: string): Promise<{ headers: Headers; userId: string }> {
  const start = await app.inject('/v1/auth/login?returnTo=%2Fapp%2Fonboarding');
  expect(start.statusCode).toBe(302);
  const authorization = new URL(String(start.headers.location));
  const state = authorization.searchParams.get('state');
  expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
  const loginCookie = start.cookies.find((c) => c.name === '__Host-spectro-login');
  if (!state || loginCookie?.value !== state) throw new Error('Missing login binding');
  const callback = await app.inject({
    url: `/v1/auth/callback?state=${state}&code=${code}`,
    headers: { cookie: `__Host-spectro-login=${state}` },
  });
  expect(callback.headers.location).toBe('/app/onboarding');
  const session = callback.cookies.find((c) => c.name === '__Host-spectro-session');
  if (!session?.httpOnly || !session.secure) throw new Error('Missing secure session');
  const cookie = `__Host-spectro-session=${session.value}`;
  const response = await app.inject({ url: '/v1/auth/session', headers: { cookie } });
  expect(response.statusCode).toBe(200);
  const { userId, csrfToken } = response.json<{ userId: string; csrfToken: string }>();
  return {
    userId,
    headers: { cookie, origin, 'x-csrf-token': csrfToken, 'idempotency-key': randomUUID() },
  };
}

function expectError(
  response: { statusCode: number; body: string; headers: { 'retry-after'?: string | undefined } },
  status: number,
  code: string,
): void {
  expect(response.statusCode).toBe(status);
  expect(JSON.parse(response.body)).toMatchObject({ error: { code } });
  expect(/^[1-9]\d*$/u.test(response.headers['retry-after'] ?? '')).toBe(status === 429);
}

async function finishCleanup(tasks: readonly Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      'Synthetic onboarding cleanup failed',
    );
}

async function cleanup(
  sql: Sql,
  issuer: string,
  clickhouse: ReturnType<typeof createClient>,
): Promise<void> {
  // Recover IDs by the unique issuer even when the HTTP response was lost.
  const users = await sql<
    { user_id: string }[]
  >`SELECT user_id FROM external_identities WHERE issuer = ${issuer}`;
  const ids = users.map((user) => user.user_id);
  if (!ids.length) return;
  const rows = await sql<
    { project_id: string; organization_id: string }[]
  >`SELECT project_id,organization_id FROM onboarding_attempts WHERE user_id IN ${sql(ids)}`;
  const projects = rows.map((row) => row.project_id);
  const orgs = rows.map((row) => row.organization_id);
  const removeEvents = projects.length
    ? clickhouse.command({
        query: 'ALTER TABLE events_v1 DELETE WHERE project_id IN {projects:Array(String)}',
        query_params: { projects },
        clickhouse_settings: { mutations_sync: '1' },
      })
    : Promise.resolve();
  const removeControlPlane = sql.begin(async (tx) => {
    if (projects.length) {
      await tx`DELETE FROM quota.reconciliation_events WHERE cycle_id IN (SELECT cycle_id FROM quota.admission_reservations WHERE project_id IN ${tx(projects)})`;
      await tx`DELETE FROM quota.admission_attempts WHERE cycle_id IN (SELECT cycle_id FROM quota.admission_reservations WHERE project_id IN ${tx(projects)})`;
      await tx`DELETE FROM quota.event_admission_links WHERE project_id IN ${tx(projects)}`;
      await tx`UPDATE quota.admission_submissions SET latest_cycle_id = NULL WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM quota.event_admission_index WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM quota.admission_reservations WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM quota.admission_submissions WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM quota.project_usage_periods WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM quota.project_admission_policies WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM quota.admission_rate_buckets WHERE
        (scope_type = 'project' AND scope_id IN ${tx(projects)}) OR
        (scope_type = 'key' AND scope_id IN (SELECT id FROM project_write_keys WHERE project_id IN ${tx(projects)}))`;
      await tx`DELETE FROM onboarding_attempts WHERE user_id IN ${tx(ids)}`;
      await tx`DELETE FROM workspace_audit_log WHERE organization_id IN ${tx(orgs)}`;
      await tx`DELETE FROM project_write_keys WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM project_environments WHERE project_id IN ${tx(projects)}`;
      await tx`DELETE FROM projects WHERE id IN ${tx(projects)}`;
      await tx`DELETE FROM organization_memberships WHERE organization_id IN ${tx(orgs)}`;
      await tx`DELETE FROM organizations WHERE id IN ${tx(orgs)}`;
    }
    await tx`DELETE FROM console_sessions WHERE user_id IN ${tx(ids)}`;
    await tx`DELETE FROM external_identities WHERE issuer = ${issuer}`;
    await tx`DELETE FROM console_users WHERE id IN ${tx(ids)}`;
  });
  await finishCleanup([removeEvents, removeControlPlane]);
}

describe.skipIf(process.env.SPECTRO_INTEGRATION !== '1')(
  'ADR-067 PR 9 synthetic hosted onboarding',
  () => {
    it('gates signup, serializes retries, and verifies the first event through the durable pipeline and usage', async () => {
      const suffix = randomUUID().replaceAll('-', '');
      const issuer = `https://idp-${suffix}.example`;
      const code = randomUUID();
      const stream = {
        streamName: `ONB_${suffix}`,
        subject: `spectro.onboarding.${suffix}`,
        consumerName: `onb_${suffix}`,
      };
      const nats = await connect({
        servers: process.env.SPECTRO_NATS_URL ?? 'nats://localhost:4222',
      });
      const sql = postgres(
        process.env.SPECTRO_POSTGRES_URL ??
          'postgres://spectro:spectro_local@127.0.0.1:5432/spectro',
        { max: 8 },
      );
      const clickhouse = createClient({
        url: process.env.SPECTRO_CLICKHOUSE_URL ?? 'http://localhost:8123',
        username: process.env.SPECTRO_CLICKHOUSE_USER ?? 'spectro',
        password: process.env.SPECTRO_CLICKHOUSE_PASSWORD ?? 'spectro_local',
        database: process.env.SPECTRO_CLICKHOUSE_DATABASE ?? 'spectro',
      });
      const custody = LocalTestQuotaCustody.create({
        currentVersion: 1,
        keys: new Map([[1, randomBytes(32)]]),
      });
      const sink = new JetStreamAdmissionSink(nats, Date.now, stream);
      const ingest = createIngestApp({
        writeKeyAuthorizer: new PostgresIngestWriteKeyAuthorizer(sql),
        store: sink,
        quotaAdmission: new FencedQuotaAdmissionCoordinator({
          custody,
          quotaAdmission: new PostgresQuotaAdmissionRepository(sql),
          publisher: sink,
        }),
      });
      const csrfSecret = randomBytes(32).toString('hex');
      const config = resolveSelfServeConfig({
        SPECTRO_SELF_SERVE_MODE: 'oidc',
        SPECTRO_AUTH_CSRF_SECRET: csrfSecret,
      });
      const controlPlane = new PostgresAuthControlPlane(sql);
      const store = new PostgresSelfServeStore(sql);
      const apps: App[] = [];
      let enabled = false;
      let streamReady = false;
      try {
        await ensureJetStreamPipeline(nats, { ...stream, maxBytes: 25 * 1024 * 1024 });
        streamReady = true;
        const ingestionEndpoint = await ingest.listen({ host: '127.0.0.1', port: 0 });
        function api(settings: SelfServeConfig = config, subject = 'owner', verified = true): App {
          const app = createApiApp({
            hostedAuth: {
              controlPlane,
              csrfSecret,
              publicOrigin: origin,
              oidc: syntheticProvider(issuer, subject, verified, code),
            },
            selfServe: { config: settings, store },
            ingestionEndpoint,
            projectUsageStore: new PostgresProjectUsageStore(sql),
            eventStore: new ClickHouseEventQueryStore(clickhouse),
          });
          apps.push(app);
          return app;
        }
        const app = api();
        const off = api(resolveSelfServeConfig({}));
        const payload = {
          organizationName: `Synthetic ${suffix}`,
          projectName: 'Browser',
          environment,
          allowedOrigins: [site],
        };
        const post = (target: App, headers: Headers) =>
          target.inject({
            method: 'POST',
            url: bootstrap,
            headers,
            payload,
            remoteAddress: address,
          });
        expect((await off.inject(configUrl)).json()).toEqual({ mode: 'off' });
        expectError(await post(off, {}), 403, 'self_serve_disabled');
        expect((await app.inject(configUrl)).json()).toEqual({ mode: 'off' });
        expectError(await post(app, {}), 403, 'self_serve_disabled');
        // Refuse a non-default database. Only the disposable integration harness may change these switches.
        const changed =
          await sql`UPDATE quota.service_switches SET self_serve_mode = 'oidc', quota_mode = 'enforce'
        WHERE singleton AND self_serve_mode = 'off' AND quota_mode = 'off' AND retention_mode = 'off' RETURNING singleton`;
        enabled = changed.length === 1;
        expect(enabled).toBe(true);
        expect((await app.inject(configUrl)).json()).toEqual({ mode: 'oidc' });
        expectError(await post(off, {}), 403, 'self_serve_disabled');

        const other = await login(api(config, 'other', false), code);
        expectError(await post(app, other.headers), 403, 'email_verification_required');
        const { headers, userId } = await login(app, code);
        const missing = { ...headers };
        delete missing['x-csrf-token'];
        expectError(await post(app, missing), 403, 'csrf_invalid');
        expectError(await post(app, { ...headers, 'x-csrf-token': 'bad' }), 403, 'csrf_invalid');
        expectError(await post(app, { ...headers, origin: site }), 403, 'csrf_invalid');
        expectError(
          await post(app, { ...headers, authorization: 'Bearer machine' }),
          403,
          'forbidden',
        );
        const limited = api({ ...config, maxAttemptsPerIpPerHour: 1 });
        expectError(await post(limited, other.headers), 403, 'email_verification_required');
        expectError(await post(limited, headers), 429, 'rate_limited');
        await Promise.all(
          [
            'maxAutoOrgsPerUser',
            'maxProjectsPerOrg',
            'maxEnvironmentsPerProject',
            'maxActiveKeysPerScope',
          ].map(async (name) => {
            expectError(
              await post(api({ ...config, [name]: 0 }), headers),
              409,
              'onboarding_limit_reached',
            );
          }),
        );

        const pair = await Promise.all([post(app, headers), post(app, headers)]);
        const first = pair.find((response) => response.statusCode === 201);
        const retry = pair.find((response) => response.statusCode === 200);
        if (!first || !retry)
          throw new Error(
            `Expected one create and one replay, got ${pair.map((r) => r.statusCode).join(',')}`,
          );
        const result = first.json<BootstrapResult & { ingestionEndpoint: string }>();
        if (result.replayed) throw new Error('Expected one-time key');
        expect(result.ingestionEndpoint).toBe(ingestionEndpoint);
        expect(first.headers['cache-control']).toBe('no-store');
        const key = result.writeKey.key;
        expect(/^spk_[A-Za-z0-9_-]{43}$/u.test(key)).toBe(true);
        const projectId = result.project.id;
        const organizationId = result.organization.id;
        const replay = retry.json<BootstrapResult>();
        expect(replay.replayed).toBe(true);
        expect(replay.attemptId).toBe(result.attemptId);
        expect(replay.project.id).toBe(projectId);
        expect('key' in replay.writeKey).toBe(false);
        expect(retry.body.includes(key)).toBe(false);
        const newHeaders = { ...headers, 'idempotency-key': randomUUID() };
        expectError(await post(app, newHeaders), 409, 'onboarding_limit_reached');
        const daily = api({ ...config, maxAttemptsPerUserPerDay: 1 });
        expectError(await post(daily, newHeaders), 429, 'rate_limited');
        expect((await post(daily, headers)).statusCode).toBe(200);
        const [counts] = await sql`SELECT
        (SELECT count(*)::int FROM onboarding_attempts WHERE user_id = ${userId}) AS attempts,
        (SELECT count(*)::int FROM organization_memberships WHERE user_id = ${userId} AND role = 'owner') AS owners,
        (SELECT count(*)::int FROM projects WHERE organization_id = ${organizationId}) AS projects,
        (SELECT count(*)::int FROM project_environments WHERE project_id = ${projectId}) AS environments,
        (SELECT count(*)::int FROM project_write_keys WHERE created_by = ${userId}) AS keys`;
        expect(counts).toEqual({ attempts: 1, owners: 1, projects: 1, environments: 1, keys: 1 });
        const audits = await sql<
          { action: string }[]
        >`SELECT action FROM workspace_audit_log WHERE actor_id = ${userId} ORDER BY id`;
        expect(audits.map((row) => row.action)).toEqual([
          'organization.created',
          'project.created',
          'api_key.created',
          'onboarding.completed',
        ]);
        const records = await sql<{ value: string }[]>`
        SELECT row_to_json(a)::text AS value FROM onboarding_attempts a WHERE user_id = ${userId}
        UNION ALL SELECT row_to_json(k)::text FROM project_write_keys k WHERE created_by = ${userId}
        UNION ALL SELECT row_to_json(l)::text FROM workspace_audit_log l WHERE actor_id = ${userId}
      `;
        expect(records.length).toBe(6);
        for (const { value } of records) {
          for (const privateValue of [
            key,
            code,
            address,
            issuer,
            headers['idempotency-key'],
            headers['x-csrf-token'],
            headers.cookie?.split('=')[1],
          ]) {
            expect(Boolean(privateValue && value.includes(privateValue))).toBe(false);
          }
        }
        const statusUrl = `/v1/onboarding/status?projectId=${projectId}&environment=${environment}`;
        const get = (url: string) => app.inject({ url, headers });
        expectError(await app.inject({ url: statusUrl, headers: other.headers }), 403, 'forbidden');
        expectError(await get(statusUrl.replace('production', 'unknown')), 403, 'forbidden');
        expectError(
          await app.inject({
            url: statusUrl,
            headers: { ...headers, authorization: 'Bearer machine' },
          }),
          403,
          'forbidden',
        );
        await sql`UPDATE console_users SET disabled_at = now() WHERE id = ${other.userId}`;
        expectError(await post(app, other.headers), 401, 'unauthorized');
        expect((await get(statusUrl)).json()).toEqual({ firstEventReceived: false });

        await sql`INSERT INTO quota.project_admission_policies (
        project_id,mode,monthly_events,monthly_bytes,key_event_capacity,key_event_refill,
        project_event_capacity,project_event_refill,key_byte_capacity,key_byte_refill,
        project_byte_capacity,project_byte_refill,operator_audit_ref
      ) VALUES (${projectId},'enforce',0,1048576,100,20,500,100,1048576,262144,4194304,1048576,'synthetic-pr9')`;
        const timestamp = Date.now();
        const eventId = uuidv7();
        const envelope: Envelope = {
          version: ENVELOPE_VERSION,
          sentAt: timestamp,
          items: [
            {
              type: 'event',
              payload: {
                id: eventId,
                type: 'custom',
                name: 'onboarding_check',
                version: EVENT_VERSION,
                timestamp,
                context: {
                  project: { id: projectId },
                  environment,
                  sdk: { name: '@spectro/browser', version: '0.1.0' },
                },
                payload: { properties: {} },
              },
            },
          ],
        };
        expect(validateEnvelope(envelope).success).toBe(true);
        const send = (source: string) =>
          fetch(`${result.ingestionEndpoint}/v1/envelope`, {
            method: 'POST',
            headers: { origin: source, 'content-type': 'application/json', 'x-spectro-key': key },
            body: JSON.stringify(envelope),
          });
        expect((await send('https://unknown.example')).status).toBe(403);
        const exhausted = await send(site);
        expect(exhausted.status).toBe(429);
        expect(await exhausted.json()).toMatchObject({ error: { code: 'rate_limited' } });
        expect((await get(statusUrl)).json()).toEqual({ firstEventReceived: false });
        expect((await get(`/v1/projects/${projectId}/usage`)).json()).toMatchObject({
          mode: 'enforce',
          events: { confirmed: 0, pending: 0, remaining: 0 },
        });
        await sql`UPDATE quota.project_admission_policies SET revision = 2, monthly_events = 1 WHERE project_id = ${projectId}`;
        expect((await send(site)).status).toBe(202);
        expect((await get(statusUrl)).json()).toEqual({ firstEventReceived: false });
        const source = await JetStreamAdmissionSource.create(nats, stream);
        const processor = new EventProcessor(
          new ClickHouseProcessedEventWriter(clickhouse),
          Date.now,
          undefined,
          undefined,
          new PostgresEventAdmissionRepository(sql, custody),
        );
        await expect(
          new ProcessorWorker(source, processor, 100).runOnce(5_000),
        ).resolves.toMatchObject({ status: 'processed', processed: 1 });
        const status = await get(statusUrl);
        expect(status.headers['cache-control']).toBe('no-store');
        expect(status.json()).toEqual({
          firstEventReceived: true,
          latestEventId: eventId,
          latestEventName: 'onboarding_check',
          latestTimestampMs: timestamp,
        });
        expect(
          (
            await get(
              `/v1/projects/${projectId}/events?environment=${environment}&from=${timestamp - 1000}&to=${Date.now()}`,
            )
          ).json(),
        ).toMatchObject({ data: [{ event: { id: eventId } }] });
        expect((await get(`/v1/projects/${projectId}/usage`)).json()).toMatchObject({
          mode: 'enforce',
          events: { confirmed: 1, pending: 0, remaining: 0 },
        });
        await sql`UPDATE organization_memberships SET role='viewer' WHERE user_id=${userId}`;
        expectError(await post(app, headers), 403, 'forbidden');
        await controlPlane.revokeSession(String(headers.cookie?.split('=')[1]));
        expectError(await post(app, headers), 401, 'unauthorized');
      } finally {
        try {
          if (enabled)
            await sql`UPDATE quota.service_switches SET self_serve_mode = 'off', quota_mode = 'off' WHERE singleton`;
          await finishCleanup([
            ...apps.map((app) => app.close()),
            ingest.close(),
            cleanup(sql, issuer, clickhouse),
            deleteJetStreamStream(nats, stream.streamName).catch((error) => {
              // Provisioning may have failed before the isolated stream existed.
              if (streamReady) throw error;
            }),
          ]);
        } finally {
          await Promise.all([nats.drain(), clickhouse.close(), sql.end()]);
        }
      }
    }, 60_000);
  },
);
