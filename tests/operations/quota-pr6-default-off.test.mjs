import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('quota PR 6 keeps ingest and processor activation switches strictly default-off with startup privilege checks', () => {
  const ingestConfig = readFileSync(join(root, 'apps/ingest/src/config.ts'), 'utf8');
  const ingestServer = readFileSync(join(root, 'apps/ingest/src/server.ts'), 'utf8');
  const processorConfig = readFileSync(join(root, 'services/processor/src/config.ts'), 'utf8');
  const processorServer = readFileSync(join(root, 'services/processor/src/server.ts'), 'utf8');

  assert.match(ingestConfig, /SPECTRO_QUOTA_ADMISSION_MODE/);
  assert.match(ingestConfig, /mode === undefined \|\| mode === 'off'/);
  assert.match(ingestConfig, /SPECTRO_QUOTA_RESERVER_POSTGRES_URL/);
  assert.match(ingestConfig, /resolveManagedQuotaCustodyConfigFromEnv/);
  assert.match(ingestServer, /quotaConfig\.enabled\s*\?\s*createManagedQuotaCustody/s);
  assert.match(ingestServer, /verifyQuotaReserverPrivileges\(quotaSql\)/);
  assert.match(ingestServer, /custody:\s*managedCustody,/);
  assert.doesNotMatch(ingestServer, /LocalTestQuotaCustody/);

  assert.match(processorConfig, /SPECTRO_EVENT_ADMISSION_MODE/);
  assert.match(processorConfig, /mode === undefined \|\| mode === 'off'/);
  assert.match(processorConfig, /SPECTRO_EVENT_ADMISSION_POSTGRES_URL/);
  assert.match(processorConfig, /SPECTRO_INGEST_KEY_POSTGRES_URL/);
  assert.match(processorConfig, /resolveManagedQuotaCustodyConfigFromEnv/);
  assert.match(processorServer, /eventAdmissionConfig\.enabled\s*\?\s*createManagedQuotaCustody/s);
  assert.match(processorServer, /verifyEventAdmissionProcessorPrivileges\(eventAdmissionSql\)/);
  assert.match(
    processorServer,
    /new PostgresEventAdmissionRepository\(eventAdmissionSql,\s*managedCustody\)/,
  );
  assert.match(processorServer, /connection\.close\(\)/);
  assert.doesNotMatch(processorServer, /LocalTestQuotaCustody/);

  const fencedAdmission = readFileSync(join(root, 'apps/ingest/src/fenced-admission.ts'), 'utf8');
  const eventAdmission = readFileSync(
    join(root, 'services/processor/src/event-admission.ts'),
    'utf8',
  );
  assert.match(fencedAdmission, /const DEFAULT_POLICY_FLOOR_CACHE_TTL_MS = 0;/);
  assert.match(eventAdmission, /const DEFAULT_POLICY_FLOOR_CACHE_TTL_MS = 0;/);
  assert.match(fencedAdmission, /reserveChecked/);
});

test('quota PR 6 staging compose leaves quotas, event admission, retention, and self-serve disabled', () => {
  const compose = readFileSync(join(root, 'infra/staging/compose.yaml'), 'utf8');
  assert.doesNotMatch(
    compose,
    /SPECTRO_QUOTA_ADMISSION_MODE|SPECTRO_EVENT_ADMISSION_MODE|SPECTRO_QUOTA_RESERVER_POSTGRES_URL|SPECTRO_EVENT_ADMISSION_POSTGRES_URL|SPECTRO_RETENTION_MODE|SPECTRO_SELF_SERVE_MODE/,
  );
  assert.doesNotMatch(compose, /SPECTRO_QUOTA_KMS_|SPECTRO_QUOTA_S3_|SPECTRO_QUOTA_AWS_/);
  // NATS_ADMIN_PASSWORD belongs strictly on the nats service, never on runtime apps.
  assert.equal([...compose.matchAll(/NATS_ADMIN_PASSWORD/g)].length, 2);

  const stagingNatsConf = readFileSync(join(root, 'infra/staging/nats.conf'), 'utf8');
  assert.match(stagingNatsConf, /user:\s*jetstream_admin/);
  assert.match(stagingNatsConf, /\$JS\.API\.STREAM\.UPDATE\.SPECTRO_ADMITTED/);
  assert.doesNotMatch(stagingNatsConf, /STREAM\.DELETE|STREAM\.PURGE/);
});

test('quota PR 6 adds additive migration 015 while keeping 012/013/014 intact', () => {
  const migrations = readdirSync(join(root, 'apps/api/migrations')).filter((name) =>
    name.endsWith('.sql'),
  );
  // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
  migrations.sort();
  assert.ok(migrations.includes('012_quota_admission.sql'));
  assert.ok(migrations.includes('013_quota_fenced_publish.sql'));
  assert.ok(migrations.includes('014_quota_usage_read.sql'));
  assert.ok(migrations.includes('015_quota_policy_metadata.sql'));
  assert.equal(migrations.at(-1), '016_retention_logical_expiry.sql');

  const migration015 = readFileSync(
    join(root, 'apps/api/migrations/015_quota_policy_metadata.sql'),
    'utf8',
  ).replaceAll(/--.*$/gmu, '');
  assert.match(migration015, /CREATE OR REPLACE FUNCTION quota\.get_policy_metadata\(/);
  assert.match(migration015, /CREATE OR REPLACE FUNCTION quota\.admit_checked\(/);
  assert.match(migration015, /\bSTABLE\b/);
  assert.match(migration015, /\bSECURITY DEFINER\b/);
  assert.match(migration015, /SET search_path = pg_catalog/);
  assert.match(
    migration015,
    /REVOKE ALL ON FUNCTION quota\.get_policy_metadata\(text\) FROM PUBLIC/,
  );
  assert.match(
    migration015,
    /GRANT EXECUTE ON FUNCTION quota\.get_policy_metadata\(text\)\s+TO spectro_quota_reserver, spectro_quota_processor/,
  );
  assert.match(migration015, /REVOKE ALL ON FUNCTION quota\.admit_checked\([\s\S]*?\) FROM PUBLIC/);
  assert.match(
    migration015,
    /GRANT EXECUTE ON FUNCTION quota\.admit_checked\([\s\S]*?\) TO spectro_quota_reserver;/,
  );
  assert.doesNotMatch(
    migration015,
    /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+quota\.|\bDROP\b|\bTRUNCATE\b/i,
  );
});

test('quota PR 6 managed AWS custody enforces Object Lock versions, redirects, streaming bounds, immutable keys, and zero AWS SDK deps', () => {
  const adapter = readFileSync(
    join(root, 'packages/pipeline/src/managed-quota-custody.ts'),
    'utf8',
  );
  assert.match(adapter, /TrentService\.GenerateMac/);
  assert.match(adapter, /TrentService\.VerifyMac/);
  assert.match(adapter, /KMSInvalidMacException/);
  assert.match(adapter, /ObjectLockEnabled/);
  assert.match(adapter, /ListVersionsResult/);
  assert.match(adapter, /delete marker/i);
  assert.match(adapter, /redirect:\s*'error'/);
  assert.match(adapter, /getReader\(\)/);
  assert.doesNotMatch(adapter, /response\.arrayBuffer\(\)/);
  assert.match(adapter, /forbids mutable KMS aliases/);
  assert.match(adapter, /x-amz-object-lock-mode/);
  assert.match(adapter, /x-amz-object-lock-retain-until-date/);
  assert.match(adapter, /x-amz-object-lock-legal-hold/);
  assert.match(adapter, /x-amz-version-id/);
  assert.match(adapter, /known-answer verification/);
  assert.match(adapter, /COMPLIANCE/);
  assert.doesNotMatch(adapter, /@aws-sdk|@smithy/);

  for (const manifestPath of [
    'packages/pipeline/package.json',
    'apps/ingest/package.json',
    'services/processor/package.json',
  ]) {
    const manifest = readFileSync(join(root, manifestPath), 'utf8');
    assert.doesNotMatch(manifest, /@aws-sdk|@smithy/, manifestPath);
  }
});

test('quota PR 6 JetStream upgrade script is valid syntax and docs keep C1, C3, and C4 gates open', () => {
  const check = spawnSync(
    process.execPath,
    ['--check', join(root, 'infra/staging/upgrade-jetstream-max-msg-size.mjs')],
    { encoding: 'utf8' },
  );
  assert.equal(check.status, 0, check.stderr);
  const upgradeWrapper = readFileSync(
    join(root, 'infra/staging/upgrade-jetstream-max-msg-size.mjs'),
    'utf8',
  );
  assert.doesNotMatch(upgradeWrapper, /@nats-io\//);
  assert.match(upgradeWrapper, /packages\/pipeline\/dist\/index\.js/);

  const ingestReadme = readFileSync(join(root, 'apps/ingest/README.md'), 'utf8');
  const processorReadme = readFileSync(join(root, 'services/processor/README.md'), 'utf8');
  const adr = readFileSync(
    join(root, 'docs/adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md'),
    'utf8',
  );

  for (const doc of [ingestReadme, processorReadme]) {
    assert.match(doc, /C1/);
    assert.match(doc, /C3/);
    assert.match(doc, /C4/);
    assert.match(doc, /NOLOGIN/);
    assert.match(doc, /INHERIT TRUE, SET FALSE/);
    assert.match(doc, /off/);
  }
  assert.match(adr, /C1–C4 and activation remain gated/);
  assert.match(adr, /strictly disabled and gated on C1–C4/);
});
