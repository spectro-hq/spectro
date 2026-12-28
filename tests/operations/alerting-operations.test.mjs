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

test('staging grants only event-table SELECT to the processor and upgrades existing volumes', () => {
  const bootstrap = readFileSync(
    new URL('../../infra/staging/clickhouse-init.sh', import.meta.url),
    'utf8',
  );
  const grants = readFileSync(
    new URL('../../infra/staging/clickhouse-alert-grants.sql', import.meta.url),
    'utf8',
  );
  const deploy = readFileSync(new URL('../../scripts/deploy-staging.sh', import.meta.url), 'utf8');
  assert.match(bootstrap, /GRANT INSERT, SELECT ON spectro\.events_v1 TO spectro_processor/);
  assert.match(grants, /^GRANT SELECT ON spectro\.events_v1 TO spectro_processor;/m);
  assert.doesNotMatch(grants, /GRANT SELECT ON \*\.\*/);
  assert.ok(deploy.includes('infra/staging/clickhouse-alert-grants.sql'));
  assert.ok(deploy.indexOf('clickhouse-alert-grants.sql') < deploy.indexOf('Rolling %s'));
});

test('minimal Compose SMTP environment starts with blank optional port and credentials', () => {
  const environment = {
    ...process.env,
    POSTGRES_ADMIN_PASSWORD: 'synthetic-admin',
    POSTGRES_MIGRATOR_PASSWORD: 'synthetic-migrator',
    POSTGRES_API_PASSWORD: 'synthetic-api',
    POSTGRES_INGEST_PASSWORD: 'synthetic-ingest',
    CLICKHOUSE_ADMIN_PASSWORD: 'synthetic-clickhouse-admin',
    CLICKHOUSE_API_PASSWORD: 'synthetic-clickhouse-api',
    CLICKHOUSE_PROCESSOR_PASSWORD: 'synthetic-clickhouse-processor',
    NATS_INGEST_PASSWORD: 'synthetic-nats-ingest',
    NATS_PROCESSOR_PASSWORD: 'synthetic-nats-processor',
    NATS_ADMIN_PASSWORD: 'synthetic-nats-admin',
    CONSOLE_HOST: 'console.example.test',
    INGEST_HOST: 'ingest.example.test',
    SPECTRO_AUTH_CSRF_SECRET: 'synthetic-csrf',
    SPECTRO_ALERT_SECRET_KEY: 'c3ludGhldGljLWFsZXJ0LWtleS0zMi1ieXRlcyE=',
    SPECTRO_OIDC_ISSUER: 'https://issuer.example.test/',
    SPECTRO_OIDC_CLIENT_ID: 'synthetic-client',
    SPECTRO_OIDC_CLIENT_SECRET: 'synthetic-oidc',
    SPECTRO_SMTP_PORT: '',
    SPECTRO_SMTP_USERNAME: '',
    SPECTRO_SMTP_PASSWORD: '',
    SPECTRO_SMTP_TOTAL_TIMEOUT_MS: '',
    SPECTRO_SMTP_HOST: 'smtp.example.test',
    SPECTRO_EMAIL_FROM: 'alerts@example.test',
  };
  const config = spawnSync(
    'docker',
    ['compose', '-f', 'infra/staging/compose.yaml', 'config', '--format', 'json'],
    { cwd: new URL('../..', import.meta.url), env: environment, encoding: 'utf8' },
  );
  assert.equal(config.status, 0, config.stderr);
  const processorEnvironment = JSON.parse(config.stdout).services.processor.environment;
  assert.equal(processorEnvironment.SPECTRO_SMTP_PORT, '');
  assert.equal(processorEnvironment.SPECTRO_SMTP_USERNAME, '');
  assert.equal(processorEnvironment.SPECTRO_SMTP_PASSWORD, '');
  assert.equal(processorEnvironment.SPECTRO_SMTP_TOTAL_TIMEOUT_MS, '');
  // Exercise the same built entry point as the services, without global CLI tools.
  const startup = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import { createSmtpEmailDeliveryPortFromEnv } from '@spectro/pipeline';
        const port = createSmtpEmailDeliveryPortFromEnv(process.env);
        if (!port) throw new Error('missing adapter');
        await port.close();
      `,
    ],
    {
      cwd: new URL('../../packages/pipeline/', import.meta.url),
      env: {
        PATH: '',
        ...Object.fromEntries(
          Object.entries(processorEnvironment).filter(
            ([key]) =>
              key.startsWith('SPECTRO_SMTP_') || key === 'SPECTRO_EMAIL_FROM' || key === 'NODE_ENV',
          ),
        ),
      },
      encoding: 'utf8',
    },
  );
  if (startup.error) throw startup.error;
  assert.equal(startup.status, 0, [startup.stdout, startup.stderr].join('\n'));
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
        POSTGRES_MIGRATOR_PASSWORD: 'synthetic-migrator',
        POSTGRES_API_PASSWORD: 'synthetic-api',
        POSTGRES_INGEST_PASSWORD: 'synthetic-ingest',
        CLICKHOUSE_ADMIN_PASSWORD: 'synthetic-clickhouse-admin',
        CLICKHOUSE_API_PASSWORD: 'synthetic-clickhouse-api',
        CLICKHOUSE_PROCESSOR_PASSWORD: 'synthetic-clickhouse-processor',
        NATS_INGEST_PASSWORD: 'synthetic-nats-ingest',
        NATS_PROCESSOR_PASSWORD: 'synthetic-nats-processor',
        NATS_ADMIN_PASSWORD: 'synthetic-nats-admin',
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
