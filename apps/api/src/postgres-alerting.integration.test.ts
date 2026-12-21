import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';

import { NotificationSecretBox } from '@spectro/pipeline';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AlertingAccessDeniedError, AlertingConflictError } from './alerting.js';
import { PostgresAlertingStore } from './postgres-alerting.js';

const postgresUrl =
  process.env.SPECTRO_POSTGRES_URL ?? 'postgres://spectro:spectro_local@127.0.0.1:5432/spectro';
const sql = postgres(postgresUrl, { max: 6 });
const suffix = randomUUID().replaceAll('-', '');
const organizationId = `org_alert_${suffix}`;
const projectId = `prj_alert_${suffix}`;
const otherProjectId = `prj_alert_other_${suffix}`;
const ownerId = `usr_alert_owner_${suffix}`;
const memberId = `usr_alert_member_${suffix}`;
const environment = 'production';
const store = new PostgresAlertingStore(sql, new NotificationSecretBox('b'.repeat(64)));
let channelId = '';
let ruleId = '';

async function run(command: string, args: readonly string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else
        reject(
          new Error(`Backup command exited ${code}: ${Buffer.concat(stderr).toString('utf8')}`),
        );
    });
    child.stdin.end(input);
  });
}

async function composeDatabaseCommand(command: readonly string[], input?: Buffer): Promise<Buffer> {
  // Compose can skip reading -f when COMPOSE_PROJECT_NAME is set. Verify the file either way.
  const configuredFile = process.env.SPECTRO_INTEGRATION_COMPOSE_FILE;
  const compose =
    configuredFile === undefined
      ? await realpath(new URL('../../../infra/docker/compose.yaml', import.meta.url))
      : await realpath(configuredFile);
  const project = process.env.SPECTRO_INTEGRATION_COMPOSE_PROJECT;
  const service = process.env.SPECTRO_INTEGRATION_POSTGRES_SERVICE ?? 'postgres';
  return run(
    'docker',
    [
      'compose',
      '-f',
      compose,
      ...(project === undefined ? [] : ['-p', project]),
      'exec',
      '-T',
      '-e',
      'PGPASSWORD',
      service,
      ...command,
    ],
    input,
  );
}

beforeAll(async () => {
  const parsed = new URL(postgresUrl);
  process.env.PGPASSWORD = decodeURIComponent(parsed.password);
  await sql`INSERT INTO console_users (id, email) VALUES (${ownerId}, ${`${ownerId}@example.test`}), (${memberId}, ${`${memberId}@example.test`})`;
  await sql`INSERT INTO organizations (id, name) VALUES (${organizationId}, 'Alert integration')`;
  await sql`INSERT INTO organization_memberships (organization_id, user_id, role) VALUES
    (${organizationId}, ${ownerId}, 'owner'), (${organizationId}, ${memberId}, 'member')`;
  await sql`INSERT INTO projects (id, organization_id, name) VALUES
    (${projectId}, ${organizationId}, 'Alert project'), (${otherProjectId}, ${organizationId}, 'Other project')`;
  await sql`INSERT INTO project_environments (project_id, name) VALUES
    (${projectId}, ${environment}), (${otherProjectId}, ${environment})`;
});

afterAll(async () => {
  await sql`DELETE FROM alert_deliveries WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM alert_rule_channels WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM alert_rules WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM notification_channels WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM issue_occurrence_observations WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM issue_lifecycle_history WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM issue_lifecycle WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM workspace_audit_log WHERE organization_id = ${organizationId}`;
  await sql`DELETE FROM project_environments WHERE project_id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM projects WHERE id IN (${projectId}, ${otherProjectId})`;
  await sql`DELETE FROM organization_memberships WHERE organization_id = ${organizationId}`;
  await sql`DELETE FROM organizations WHERE id = ${organizationId}`;
  await sql`DELETE FROM console_users WHERE id IN (${ownerId}, ${memberId})`;
  await sql.end();
  delete process.env.PGPASSWORD;
});

describe('PostgresAlertingStore integration', () => {
  it('encrypts secrets, audits CRUD, enforces roles and scope, and serializes updates', async () => {
    const scope = { userId: ownerId, projectId, environment };
    const channel = await store.createChannel({
      ...scope,
      type: 'webhook',
      label: 'Signed hook',
      secret: {
        type: 'webhook',
        url: 'https://alerts.example/private-hook',
        signingSecret: 'plaintext-signing-secret',
      },
    });
    channelId = channel.id;
    expect(channel.destinationHint).toBe('alerts.example');
    expect(JSON.stringify(channel)).not.toContain('plaintext-signing-secret');
    const [stored] = await sql<{ encrypted_secret: Buffer; destination_hint: string }[]>`
      SELECT encrypted_secret, destination_hint FROM notification_channels WHERE id = ${channelId}
    `;
    expect(stored?.encrypted_secret.toString('utf8')).not.toContain('private-hook');
    expect(stored?.encrypted_secret.toString('utf8')).not.toContain('plaintext-signing-secret');

    await expect(store.listChannels({ ...scope, userId: memberId })).rejects.toBeInstanceOf(
      AlertingAccessDeniedError,
    );
    await expect(
      store.listChannels({ ...scope, userId: `usr_outside_${suffix}` }),
    ).rejects.toBeInstanceOf(AlertingAccessDeniedError);

    const rule = await store.createRule({
      ...scope,
      type: 'new_issue',
      label: 'New issues',
      channelIds: [channelId],
      config: { cooldownSeconds: 300 },
    });
    ruleId = rule.id;
    await expect(
      store.createRule({
        ...scope,
        projectId: otherProjectId,
        type: 'new_issue',
        label: 'Cross scope',
        channelIds: [channelId],
        config: { cooldownSeconds: 300 },
      }),
    ).rejects.toBeInstanceOf(AlertingConflictError);

    await Promise.all([
      store.updateRule({ ...scope, ruleId, label: 'New issues A' }),
      store.updateRule({ ...scope, ruleId, label: 'New issues B' }),
    ]);
    const [updated] = await store.listRules(scope);
    expect(updated?.revision).toBe(3);
    const audit = await sql<{ action: string; resource_id: string }[]>`
      SELECT action, resource_id FROM workspace_audit_log
      WHERE organization_id = ${organizationId} AND resource_id IN (${channelId}, ${ruleId})
      ORDER BY id
    `;
    expect(audit.map((row) => row.action)).toEqual([
      'notification_channel.created',
      'alert_rule.created',
      'alert_rule.updated',
      'alert_rule.updated',
    ]);
    expect(JSON.stringify(audit)).not.toContain('plaintext-signing-secret');
  });

  it('suppresses only detached destinations across queued, retrying, and claimed states', async () => {
    const scope = { userId: ownerId, projectId, environment };
    const retained = await store.createChannel({
      ...scope,
      type: 'email',
      label: 'Retained destination',
      secret: { type: 'email', to: 'retained@example.test' },
    });
    await store.updateRule({ ...scope, ruleId, channelIds: [channelId, retained.id] });
    const fixtures = [
      { state: 'queued', channelId, suffix: 'a-queued' },
      { state: 'retrying', channelId, suffix: 'a-retrying' },
      { state: 'sending', channelId, suffix: 'a-claimed' },
      { state: 'queued', channelId: retained.id, suffix: 'b-queued' },
    ] as const;
    const ids: string[] = [];
    for (const fixture of fixtures) {
      const id = `dlv_detach_${fixture.suffix}_${suffix}`;
      ids.push(id);
      // oxlint-disable-next-line no-await-in-loop -- each state fixture is inserted explicitly for this race matrix.
      await sql`
        INSERT INTO alert_deliveries (
          id, organization_id, project_id, environment, rule_id, rule_revision, channel_id,
          idempotency_key, rule_type, payload_json, state, attempt_count, lease_owner, lease_expires_at
        ) VALUES (
          ${id}, ${organizationId}, ${projectId}, ${environment}, ${ruleId}, 1, ${fixture.channelId},
          ${id}, 'new_issue', jsonb_build_object('bounded', true), ${fixture.state},
          ${fixture.state === 'queued' ? 0 : 1},
          ${fixture.state === 'sending' ? 'claimed-worker' : null},
          ${fixture.state === 'sending' ? new Date(Date.now() + 60_000) : null}
        )
      `;
    }
    await store.updateRule({ ...scope, ruleId, channelIds: [retained.id] });
    const deliveries = await sql<{ id: string; state: string; last_error_code: string | null }[]>`
      SELECT id, state, last_error_code FROM alert_deliveries WHERE id IN ${sql(ids)}
      ORDER BY id
    `;
    expect(deliveries).toEqual([
      { id: ids[2], state: 'suppressed', last_error_code: 'destination_detached' },
      { id: ids[0], state: 'suppressed', last_error_code: 'destination_detached' },
      { id: ids[1], state: 'suppressed', last_error_code: 'destination_detached' },
      { id: ids[3], state: 'queued', last_error_code: null },
    ]);
    const [retainedChannel] = await sql<{ enabled: boolean; deleted_at: Date | null }[]>`
      SELECT enabled, deleted_at FROM notification_channels WHERE id = ${retained.id}
    `;
    expect(retainedChannel).toMatchObject({ enabled: true, deleted_at: null });
    await sql`DELETE FROM alert_deliveries WHERE id IN ${sql(ids)}`;
    await store.updateRule({ ...scope, ruleId, channelIds: [channelId] });
  });

  it('denies alert tables to a scoped read role and restores the complete alerting schema from a real dump', async () => {
    const role = `spectro_reader_${suffix}`;
    await sql.unsafe(`CREATE ROLE "${role}" NOLOGIN`);
    try {
      await sql.unsafe(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await sql.unsafe(
        `GRANT SELECT ON projects, project_environments, organization_memberships, console_users TO "${role}"`,
      );
      for (const table of [
        'notification_channels',
        'alert_rules',
        'alert_deliveries',
        'issue_occurrence_observations',
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- each denied transaction is isolated and rolled back before the next table.
        await expect(
          sql.begin(async (transaction) => {
            await transaction.unsafe(`SET LOCAL ROLE "${role}"`);
            await transaction.unsafe(`SELECT count(*) FROM "${table}"`);
          }),
        ).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await sql.unsafe(
        `REVOKE ALL ON projects, project_environments, organization_memberships, console_users FROM "${role}"`,
      );
      await sql.unsafe(`REVOKE ALL ON SCHEMA public FROM "${role}"`);
      await sql.unsafe(`DROP ROLE "${role}"`);
    }

    await sql`
      INSERT INTO issue_occurrence_observations (
        project_id, environment, fingerprint, event_id, admitted_at_ms, event_timestamp_ms
      ) VALUES (
        ${projectId}, ${environment}, '6f87a1e0c93a4b156f87a1e0c93a4b15',
        ${randomUUID()}, 1789368124000, 1789368124000
      )
    `;
    await sql.unsafe(`
      INSERT INTO alert_deliveries (
        id, organization_id, project_id, environment, rule_id, rule_revision, channel_id,
        idempotency_key, rule_type, payload_json, state
      ) VALUES (
        'dlv_backup_${suffix}', '${organizationId}', '${projectId}', '${environment}', '${ruleId}', 1,
        '${channelId}', 'backup_${suffix}', 'new_issue', jsonb_build_object('bounded', true), 'suppressed'
      )
    `);
    const parsed = new URL(postgresUrl);
    const user = decodeURIComponent(parsed.username);
    const database = decodeURIComponent(parsed.pathname.slice(1));
    const restoredDatabase = `spectro_restore_${suffix}`;
    const dump = await composeDatabaseCommand([
      'pg_dump',
      '-U',
      user,
      '-d',
      database,
      '--format=custom',
      '--no-owner',
      '--no-privileges',
    ]);
    expect(dump.byteLength).toBeGreaterThan(1_000);
    await sql.unsafe(`CREATE DATABASE "${restoredDatabase}"`);
    const restored = postgres(postgresUrl, { database: restoredDatabase, max: 1 });
    try {
      await composeDatabaseCommand(
        [
          'pg_restore',
          '-U',
          user,
          '-d',
          restoredDatabase,
          '--no-owner',
          '--no-privileges',
          '--exit-on-error',
        ],
        dump,
      );
      const [counts] = await restored<
        {
          channels: number;
          rules: number;
          deliveries: number;
          observations: number;
          migrations: number;
        }[]
      >`
        SELECT
          (SELECT count(*)::int FROM notification_channels WHERE id = ${channelId}) AS channels,
          (SELECT count(*)::int FROM alert_rules WHERE id = ${ruleId}) AS rules,
          (SELECT count(*)::int FROM alert_deliveries WHERE rule_id = ${ruleId}) AS deliveries,
          (SELECT count(*)::int FROM issue_occurrence_observations WHERE project_id = ${projectId}) AS observations,
          (SELECT count(*)::int FROM control_plane_migrations WHERE name = '011_proactive_alerting_and_notifications.sql') AS migrations
      `;
      expect(counts).toEqual({
        channels: 1,
        rules: 1,
        deliveries: 1,
        observations: 1,
        migrations: 1,
      });
      const [sourceSecret] = await sql<{ encrypted_secret: Buffer }[]>`
        SELECT encrypted_secret FROM notification_channels WHERE id = ${channelId}
      `;
      const [restoredSecret] = await restored<{ encrypted_secret: Buffer }[]>`
        SELECT encrypted_secret FROM notification_channels WHERE id = ${channelId}
      `;
      expect(
        restoredSecret?.encrypted_secret.equals(sourceSecret?.encrypted_secret ?? Buffer.alloc(0)),
      ).toBe(true);
    } finally {
      await restored.end();
      await sql.unsafe(`DROP DATABASE IF EXISTS "${restoredDatabase}"`);
    }
  }, 30_000);
});
