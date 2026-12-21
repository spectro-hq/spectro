import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const migration = readFileSync(
  new URL(
    '../../apps/api/migrations/011_proactive_alerting_and_notifications.sql',
    import.meta.url,
  ),
  'utf8',
);
const verify = readFileSync(
  new URL('../../scripts/staging-postgres-verify.sql', import.meta.url),
  'utf8',
);
const permissions = readFileSync(
  new URL('../../scripts/staging-postgres-permissions-drill.sql', import.meta.url),
  'utf8',
);

test('ADR-062 migration and recovery checks cover every new control-plane table', () => {
  for (const table of [
    'issue_occurrence_observations',
    'notification_channels',
    'alert_rules',
    'alert_deliveries',
  ]) {
    assert.match(migration, new RegExp(`CREATE TABLE ${table}\\b`));
    assert.match(permissions, new RegExp(`public\\.${table}\\b`));
  }
  assert.match(migration, /pg_advisory|FOR UPDATE|observation_cursor/);
  assert.match(migration, /notification_channel\.created/);
  assert.match(migration, /alert_rule\.updated/);
  for (const key of [
    'notification_channels',
    'alert_rules',
    'alert_deliveries',
    'issue_observations',
  ]) {
    assert.ok(verify.includes(`'${key}'`));
  }
  assert.match(verify, /011_proactive|control_plane_migrations/);
});

test('staging Compose accepts independent alert encryption and optional SMTP configuration', () => {
  const result = spawnSync(
    'docker',
    ['compose', '-f', 'infra/staging/compose.yaml', 'config', '--quiet'],
    {
      cwd: new URL('../..', import.meta.url),
      env: {
        ...process.env,
        POSTGRES_ADMIN_PASSWORD: 'synthetic-admin',
        POSTGRES_API_PASSWORD: 'synthetic-api',
        POSTGRES_INGEST_PASSWORD: 'synthetic-ingest',
        CLICKHOUSE_ADMIN_PASSWORD: 'synthetic-clickhouse-admin',
        CLICKHOUSE_API_PASSWORD: 'synthetic-clickhouse-api',
        CLICKHOUSE_PROCESSOR_PASSWORD: 'synthetic-clickhouse-processor',
        NATS_INGEST_PASSWORD: 'synthetic-nats-ingest',
        NATS_PROCESSOR_PASSWORD: 'synthetic-nats-processor',
        CONSOLE_HOST: 'console.example.test',
        INGEST_HOST: 'ingest.example.test',
        SPECTRO_AUTH_CSRF_SECRET: 'synthetic-csrf',
        SPECTRO_ALERT_SECRET_KEY: 'c3ludGhldGljLWFsZXJ0LWtleS0zMi1ieXRlcyE=',
        SPECTRO_OIDC_ISSUER: 'https://issuer.example.test/',
        SPECTRO_OIDC_CLIENT_ID: 'synthetic-client',
        SPECTRO_OIDC_CLIENT_SECRET: 'synthetic-oidc',
      },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
});
