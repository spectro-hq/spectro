import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function collectFiles(directory, extensions) {
  const results = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, extensions));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

test('quota PR 7 adds additive migration 016 with retention_mode defaulting to off and leaves 012-015 intact', () => {
  const migrations = new Set(
    readdirSync(join(root, 'apps/api/migrations')).filter((name) => name.endsWith('.sql')),
  );
  assert.ok(migrations.has('012_quota_admission.sql'));
  assert.ok(migrations.has('013_quota_fenced_publish.sql'));
  assert.ok(migrations.has('014_quota_usage_read.sql'));
  assert.ok(migrations.has('015_quota_policy_metadata.sql'));
  assert.ok(migrations.has('016_retention_logical_expiry.sql'));

  const migration016 = readFileSync(
    join(root, 'apps/api/migrations/016_retention_logical_expiry.sql'),
    'utf8',
  ).replaceAll(/--.*$/gmu, '');

  assert.match(migration016, /CREATE TABLE quota\.retention_state/);
  assert.match(migration016, /mode text NOT NULL DEFAULT 'off'/);
  assert.match(migration016, /recovery_floor_ms bigint NOT NULL DEFAULT 0/);
  assert.match(migration016, /coverage_verified boolean NOT NULL DEFAULT false/);
  assert.match(migration016, /'coverage_verified',\s*v_state\.coverage_verified/);
  assert.match(migration016, /'server_now_ms',\s*floor\(extract\(epoch FROM clock_timestamp\(\)\)/);
  assert.match(
    migration016,
    /CREATE OR REPLACE FUNCTION quota\.enforce_retention_state_monotonicity\(\)/,
  );
  assert.match(migration016, /recovery_floor_cannot_decrease/);
  assert.match(migration016, /retention_policy_revision_cannot_decrease/);
  assert.match(migration016, /CREATE TRIGGER retention_state_monotonicity/);
  assert.match(migration016, /CREATE OR REPLACE FUNCTION quota\.get_retention_state\(\)/);
  assert.match(migration016, /\bSTABLE\b/);
  assert.match(migration016, /\bSECURITY DEFINER\b/);
  assert.match(migration016, /SET search_path = pg_catalog/);
  assert.match(migration016, /REVOKE ALL ON TABLE quota\.retention_state FROM PUBLIC/);
  assert.match(
    migration016,
    /REVOKE ALL ON FUNCTION quota\.enforce_retention_state_monotonicity\(\) FROM PUBLIC/,
  );
  assert.match(migration016, /REVOKE ALL ON FUNCTION quota\.get_retention_state\(\) FROM PUBLIC/);
  assert.match(
    migration016,
    /GRANT EXECUTE ON FUNCTION quota\.get_retention_state\(\)\s+TO spectro_quota_reader, spectro_quota_processor;/,
  );
  assert.doesNotMatch(
    migration016,
    /UPDATE\s+quota\.service_switches|INSERT\s+INTO\s+quota\.service_switches|DELETE\s+FROM|TRUNCATE\b|\bDROP\b|CREATE\s+EXTENSION/i,
  );
  assert.doesNotMatch(
    migration016,
    /GRANT[\s\S]*?(spectro_quota_reserver|spectro_quota_reconciler)/i,
  );
});

test('quota PR 7 keeps SPECTRO_RETENTION_MODE strictly default-off, wires managed custody when enabled, and keeps staging compose disabled', () => {
  const apiRetention = readFileSync(join(root, 'apps/api/src/retention.ts'), 'utf8');
  const apiServer = readFileSync(join(root, 'apps/api/src/server.ts'), 'utf8');
  const processorConfig = readFileSync(join(root, 'services/processor/src/config.ts'), 'utf8');
  const processorServer = readFileSync(join(root, 'services/processor/src/server.ts'), 'utf8');
  const compose = readFileSync(join(root, 'infra/staging/compose.yaml'), 'utf8');

  assert.match(apiRetention, /SPECTRO_RETENTION_MODE/);
  assert.match(apiRetention, /mode === undefined \|\| mode === 'off'/);
  assert.match(apiRetention, /resolveManagedQuotaCustodyConfigFromEnv/);
  assert.match(apiServer, /createManagedQuotaCustody/);
  assert.match(apiServer, /verifyStartup\(\)/);
  assert.match(apiServer, /policyProtection:\s*retentionCustody\.policyProtection/);
  assert.doesNotMatch(apiServer, /LocalTestQuotaCustody/);

  assert.match(processorConfig, /SPECTRO_RETENTION_MODE/);
  assert.match(processorConfig, /mode === undefined \|\| mode === 'off'/);
  assert.match(processorConfig, /SPECTRO_RETENTION_MAX_CLOCK_SKEW_MS/);
  assert.match(processorServer, /createManagedQuotaCustody/);
  assert.match(processorServer, /verifyStartup\(\)/);
  assert.match(processorServer, /verifyProcessorRetentionClockSkew/);
  assert.doesNotMatch(processorServer, /LocalTestQuotaCustody/);

  assert.doesNotMatch(
    compose,
    /SPECTRO_RETENTION_MODE|SPECTRO_QUOTA_ADMISSION_MODE|SPECTRO_EVENT_ADMISSION_MODE|SPECTRO_SELF_SERVE_MODE/,
  );
});

test('quota PR 7 adds NO physical ClickHouse TTL DDL anywhere under infra/', () => {
  const infraFiles = collectFiles(join(root, 'infra'), ['.sql', '.sh']);
  assert.ok(infraFiles.length > 0);
  for (const file of infraFiles) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /\bTTL\b/i, file);
    assert.doesNotMatch(content, /MODIFY\s+TTL|MATERIALIZE\s+TTL/i, file);
  }
});

test('quota PR 7 keeps Gates C1, C3, and C4 open in ADR-067', () => {
  const adr = readFileSync(
    join(root, 'docs/adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md'),
    'utf8',
  );

  assert.match(adr, /C1–C4 and activation remain gated/);
  assert.match(adr, /strictly disabled and gated on C1–C4/);
});
