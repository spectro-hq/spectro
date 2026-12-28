import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const migration014 = readFileSync(
  join(root, 'apps/api/migrations/014_quota_usage_read.sql'),
  'utf8',
).replaceAll(/--.*$/gmu, '');

test('quota PR 5 migration is purely additive, read-only, and keeps switches off', () => {
  assert.doesNotMatch(migration014, /UPDATE\s+quota\.service_switches/i);
  assert.doesNotMatch(migration014, /INSERT\s+INTO\s+quota\.service_switches/i);
  assert.doesNotMatch(migration014, /UPDATE\s+quota\./i);
  assert.doesNotMatch(migration014, /INSERT\s+INTO\s+quota\./i);
  assert.doesNotMatch(migration014, /DELETE\s+FROM/i);
  assert.doesNotMatch(migration014, /TRUNCATE\b/i);
  assert.doesNotMatch(migration014, /DROP\s+(TABLE|FUNCTION|SCHEMA|ROLE)/i);
  assert.doesNotMatch(migration014, /CREATE\s+EXTENSION/i);
  assert.doesNotMatch(migration014, /retention_mode\s*=|self_serve_mode\s*=/i);

  assert.match(migration014, /CREATE OR REPLACE FUNCTION quota\.get_project_usage\(/);
  assert.match(migration014, /\bSTABLE\b/);
  assert.match(migration014, /\bSECURITY DEFINER\b/);
  assert.match(migration014, /SET search_path = pg_catalog/);
  assert.match(migration014, /REVOKE ALL ON FUNCTION quota\.get_project_usage\(text\) FROM PUBLIC/);
  assert.match(
    migration014,
    /GRANT EXECUTE ON FUNCTION quota\.get_project_usage\(text\) TO spectro_quota_reader/,
  );
  assert.doesNotMatch(migration014, /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+quota\.operator_release/i);
  assert.doesNotMatch(migration014, /GRANT\s+(SELECT|INSERT|UPDATE|DELETE)\s+ON\s+.*quota\./i);
});

test('quota PR 5 staging scripts grant spectro_quota_reader only to spectro_api with INHERIT TRUE, SET FALSE', () => {
  for (const scriptPath of [
    'infra/staging/postgres-init.sh',
    'infra/staging/postgres-quota-preflight.sh',
  ]) {
    const script = readFileSync(join(root, scriptPath), 'utf8');
    assert.match(
      script,
      /GRANT spectro_quota_reader TO spectro_api WITH INHERIT TRUE, SET FALSE;/,
      scriptPath,
    );
    assert.doesNotMatch(script, /GRANT spectro_quota_owner TO spectro_api/, scriptPath);
    assert.doesNotMatch(script, /GRANT CREATE ON DATABASE spectro TO spectro_api/, scriptPath);
    assert.doesNotMatch(script, /GRANT spectro_quota_reader TO spectro_ingest/, scriptPath);
  }
});

test('quota PR 5 API and ingestion keep live switches off and C1-C4 open', () => {
  const ingestServer = readFileSync(join(root, 'apps/ingest/src/server.ts'), 'utf8');
  const ingestConfig = readFileSync(join(root, 'apps/ingest/src/config.ts'), 'utf8');
  assert.match(ingestServer, /resolveIngestQuotaAdmissionConfig/);
  assert.match(ingestConfig, /mode === undefined \|\| mode === 'off'/);
  assert.doesNotMatch(ingestServer, /LocalTestQuotaCustody/u);

  const usageStore = readFileSync(join(root, 'apps/api/src/postgres-project-usage.ts'), 'utf8');
  assert.match(usageStore, /quota\.get_project_usage\(/);
  assert.doesNotMatch(
    usageStore,
    /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+quota\.|FROM\s+quota\./i,
  );

  const usageRoute = readFileSync(join(root, 'apps/api/src/project-usage.ts'), 'utf8');
  assert.match(usageRoute, /app\.get\('\/v1\/projects\/:projectId\/usage'/);
  assert.doesNotMatch(usageRoute, /app\.(post|put|patch|delete)\(/i);
  assert.match(usageRoute, /reply\.header\('cache-control', 'no-store'\)/);

  const adr = readFileSync(
    join(root, 'docs/adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md'),
    'utf8',
  );
  assert.match(adr, /C1–C4 and activation remain gated/);
  assert.match(adr, /strictly disabled and gated on C1–C4/);
});

test('quota PR 5 Console Usage view uses TanStack Query, binary byte formatting, and no billing CTAs', () => {
  const usageView = readFileSync(join(root, 'apps/web/src/project-usage.tsx'), 'utf8');
  const usageClient = readFileSync(join(root, 'apps/web/src/usage-client.ts'), 'utf8');

  assert.match(usageView, /useQuery\(/);
  assert.match(usageView, /formatBinaryBytes/);
  assert.match(usageView, /Admitted events/);
  assert.match(usageView, /Admitted envelope bytes/);
  assert.match(usageView, /Pending reconciliation/);
  assert.match(usageView, /to="\/api-guide"/);
  assert.doesNotMatch(
    usageView,
    /checkout|pricing|subscribe|subscription|upgrade|credit card|invoice|queryable until physical merge/i,
  );
  assert.match(usageClient, /'MiB'/);
  assert.match(usageClient, /'KiB'/);
  assert.doesNotMatch(usageClient, /'MB'|'KB'|'GB'/);
});
