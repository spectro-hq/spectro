import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('ingest CORS exposes Retry-After while keeping quota enforcement default-off in server entrypoint', () => {
  const ingestApp = readFileSync(join(root, 'apps/ingest/src/app.ts'), 'utf8');
  const ingestServer = readFileSync(join(root, 'apps/ingest/src/server.ts'), 'utf8');
  const ingestConfig = readFileSync(join(root, 'apps/ingest/src/config.ts'), 'utf8');

  assert.match(ingestApp, /exposedHeaders:\s*\['Retry-After'\]/);
  assert.match(ingestApp, /quotaAdmission\?:\s*FencedQuotaAdmissionHandler/);
  assert.doesNotMatch(
    ingestApp,
    /new\s+PostgresQuotaAdmissionRepository|new\s+FencedQuotaAdmissionCoordinator/u,
  );
  assert.match(ingestServer, /resolveIngestQuotaAdmissionConfig/);
  assert.match(ingestConfig, /mode === undefined \|\| mode === 'off'/);
  assert.doesNotMatch(ingestServer, /LocalTestQuotaCustody/u);
});

test('staging Caddyfile proxies ingestion without stripping Retry-After or expose headers', () => {
  const caddyfile = readFileSync(join(root, 'infra/staging/Caddyfile'), 'utf8');

  assert.match(caddyfile, /\{\$INGEST_HOST\}\s*\{[^}]*reverse_proxy ingest:4401/u);
  assert.doesNotMatch(caddyfile, /header_down\s+-Retry-After/iu);
  assert.doesNotMatch(caddyfile, /header_down\s+-Access-Control-Expose-Headers/iu);
});
