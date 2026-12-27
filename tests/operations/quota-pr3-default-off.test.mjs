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
  assert.match(migration013, /GRANT EXECUTE ON FUNCTION quota\.reconcile_ack\(/);
  assert.match(migration013, /TO spectro_quota_reconciler/);
  assert.doesNotMatch(migration013, /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+quota\.operator_release/i);
  assert.doesNotMatch(migration013, /GRANT\s+(SELECT|INSERT|UPDATE|DELETE)\s+ON\s+.*quota\./i);
});

test('quota PR 3 staging bootstrap provisions spectro_quota_reconciler without elevated privileges', () => {
  const init = readFileSync(join(root, 'infra/staging/postgres-init.sh'), 'utf8');
  assert.match(
    init,
    /CREATE ROLE spectro_quota_reconciler NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/,
  );
  assert.doesNotMatch(init, /GRANT CREATE ON DATABASE spectro TO spectro_quota_reconciler/);
});

test('quota PR 3 runtime entry points remain strictly default-off and call only narrow functions', () => {
  const ingestServer = readFileSync(join(root, 'apps/ingest/src/server.ts'), 'utf8');
  assert.doesNotMatch(ingestServer, /quota|QuotaAdmission/u);

  const processorServer = readFileSync(join(root, 'services/processor/src/server.ts'), 'utf8');
  assert.match(processorServer, /resolveProcessorEventAdmissionConfig/);
  assert.match(
    processorServer,
    /if\s*\(\s*eventAdmissionConfig\.enabled\s*\)\s*\{\s*createManagedQuotaCustody\(\);/s,
  );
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
