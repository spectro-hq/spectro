import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const migration013 = readFileSync(
  join(root, 'apps/api/migrations/013_quota_fenced_publish.sql'),
  'utf8',
).replaceAll(/--.*$/gmu, '');

test('quota PR 3 migration is purely additive, keeps switches off, and protects runtime privileges', () => {
  assert.doesNotMatch(migration013, /UPDATE\s+quota\.service_switches/i);
  assert.doesNotMatch(migration013, /INSERT\s+INTO\s+quota\.service_switches/i);
  assert.doesNotMatch(migration013, /DELETE\s+FROM/i);
  assert.doesNotMatch(migration013, /TRUNCATE\b/i);
  assert.doesNotMatch(migration013, /DROP\s+(TABLE|FUNCTION|SCHEMA|ROLE)/i);
  assert.doesNotMatch(migration013, /CREATE\s+EXTENSION/i);
  assert.doesNotMatch(migration013, /retention_mode\s*=|self_serve_mode\s*=/i);

  assert.match(migration013, /REVOKE ALL ON ALL TABLES IN SCHEMA quota FROM PUBLIC/);
  assert.match(migration013, /REVOKE ALL ON ALL SEQUENCES IN SCHEMA quota FROM PUBLIC/);
  assert.match(migration013, /REVOKE ALL ON ALL FUNCTIONS IN SCHEMA quota FROM PUBLIC/);
  assert.match(migration013, /GRANT EXECUTE ON FUNCTION quota\.finish_attempt\(/);
  assert.match(migration013, /TO spectro_quota_reserver/);
  assert.match(migration013, /GRANT EXECUTE ON FUNCTION quota\.resolve_event_admissions\(/);
  assert.match(migration013, /TO spectro_quota_processor/);
  assert.match(migration013, /GRANT EXECUTE ON FUNCTION quota\.list_unresolved_reservations\(/);
  assert.match(migration013, /GRANT EXECUTE ON FUNCTION quota\.unresolved_reservation_metrics\(\)/);
  assert.match(migration013, /GRANT EXECUTE ON FUNCTION quota\.reconcile_ack\(/);
  assert.match(migration013, /TO spectro_quota_reconciler/);
  assert.doesNotMatch(migration013, /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+quota\.operator_release/i);
  assert.doesNotMatch(migration013, /GRANT\s+(SELECT|INSERT|UPDATE|DELETE)\s+ON\s+.*quota\./i);
});

test('quota PR 3 staging bootstrap provisions spectro_quota_reconciler and separates migrator from runtime', () => {
  const init = readFileSync(join(root, 'infra/staging/postgres-init.sh'), 'utf8');
  assert.match(
    init,
    /CREATE ROLE spectro_quota_reconciler NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/,
  );
  assert.doesNotMatch(init, /GRANT CREATE ON DATABASE spectro TO spectro_quota_reconciler/);
  assert.match(init, /CREATE ROLE spectro_migrator LOGIN PASSWORD :'migrator_password'/);
  assert.match(init, /^BEGIN;$/mu);
  assert.match(init, /^COMMIT;$/mu);
  assert.match(init, /CREATE TABLE public\.control_plane_migrations/);
  assert.match(
    init,
    /REVOKE ALL ON TABLE public\.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest;/,
  );
  assert.match(init, /GRANT CONNECT, CREATE ON DATABASE spectro TO spectro_migrator;/);
  assert.match(init, /GRANT spectro_quota_owner TO spectro_migrator WITH INHERIT FALSE, SET TRUE;/);
  assert.match(init, /ALTER SCHEMA public OWNER TO spectro_migrator;/);
  assert.match(init, /GRANT USAGE ON SCHEMA public TO spectro_api, spectro_ingest;/);
  assert.doesNotMatch(init, /GRANT spectro_api TO spectro_migrator/);
  assert.doesNotMatch(init, /GRANT spectro_quota_owner TO spectro_api/);
  assert.doesNotMatch(init, /GRANT spectro_quota_owner TO spectro_ingest/);
  assert.doesNotMatch(init, /GRANT CREATE ON DATABASE spectro TO spectro_api/);

  const grantIngest = readFileSync(join(root, 'infra/staging/grant-ingest.sh'), 'utf8');
  assert.match(grantIngest, /^BEGIN;$/mu);
  assert.match(grantIngest, /^COMMIT;$/mu);
  assert.doesNotMatch(grantIngest, /GRANT\s+[^;]*ON\s+ALL\s+TABLES\s+IN\s+SCHEMA\s+public/i);
  assert.match(
    grantIngest,
    /REVOKE ALL ON TABLE public\.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest;/,
  );

  const compose = readFileSync(join(root, 'infra/staging/compose.yaml'), 'utf8');
  assert.match(compose, /postgres:\/\/spectro_migrator:\$\{POSTGRES_MIGRATOR_PASSWORD:\?\}/);
  assert.match(compose, /PGPASSWORD: \$\{POSTGRES_MIGRATOR_PASSWORD:\?\}/);
  assert.match(compose, /postgres:\/\/spectro_api:\$\{POSTGRES_API_PASSWORD:\?\}/);

  const preflight = readFileSync(join(root, 'infra/staging/postgres-quota-preflight.sh'), 'utf8');
  assert.match(preflight, /IFS= read -r migrator_password/);
  assert.match(preflight, /^BEGIN;$/mu);
  assert.match(preflight, /^COMMIT;$/mu);
  assert.doesNotMatch(preflight, /GRANT\s+[^;]*ON\s+ALL\s+TABLES\s+IN\s+SCHEMA\s+public/i);
  assert.match(preflight, /ALTER SCHEMA public OWNER TO spectro_migrator;/);
  assert.match(preflight, /REVOKE CREATE ON DATABASE spectro FROM spectro_api, spectro_ingest;/);
  assert.match(preflight, /REVOKE spectro_quota_owner FROM spectro_api;/);
  assert.match(
    preflight,
    /REVOKE ALL ON TABLE public\.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest;/,
  );
});

test('quota PR 3 runtime entry points remain strictly default-off and call only narrow functions', () => {
  const ingestServer = readFileSync(join(root, 'apps/ingest/src/server.ts'), 'utf8');
  assert.match(ingestServer, /resolveIngestQuotaAdmissionConfig/);
  assert.match(ingestServer, /quotaConfig\.enabled\s*\?\s*createManagedQuotaCustody/s);
  assert.match(ingestServer, /await managedCustody\.verifyStartup\(\)/);
  assert.doesNotMatch(ingestServer, /LocalTestQuotaCustody/);

  const ingestConfig = readFileSync(join(root, 'apps/ingest/src/config.ts'), 'utf8');
  assert.match(ingestConfig, /mode === undefined \|\| mode === 'off'/);

  const processorServer = readFileSync(join(root, 'services/processor/src/server.ts'), 'utf8');
  assert.match(processorServer, /resolveProcessorEventAdmissionConfig/);
  assert.match(processorServer, /eventAdmissionConfig\.enabled\s*\?\s*createManagedQuotaCustody/s);
  assert.match(processorServer, /await managedCustody\.verifyStartup\(\)/);
  assert.doesNotMatch(processorServer, /LocalTestQuotaCustody/);

  const processorConfig = readFileSync(join(root, 'services/processor/src/config.ts'), 'utf8');
  assert.match(processorConfig, /mode === undefined \|\| mode === 'off'/);

  for (const relativePath of [
    'apps/ingest/src/quota-admission.ts',
    'apps/ingest/src/quota-reconciliation.ts',
    'apps/ingest/src/fenced-admission.ts',
    'services/processor/src/event-admission.ts',
  ]) {
    const source = readFileSync(join(root, relativePath), 'utf8');
    assert.doesNotMatch(source, /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+quota\./i, relativePath);
  }
});
