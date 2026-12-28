import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('quota PR 6 keeps ingest and processor activation switches strictly default-off', () => {
  const ingestConfig = readFileSync(join(root, 'apps/ingest/src/config.ts'), 'utf8');
  const ingestServer = readFileSync(join(root, 'apps/ingest/src/server.ts'), 'utf8');
  const processorConfig = readFileSync(join(root, 'services/processor/src/config.ts'), 'utf8');
  const processorServer = readFileSync(join(root, 'services/processor/src/server.ts'), 'utf8');

  assert.match(ingestConfig, /SPECTRO_QUOTA_ADMISSION_MODE/);
  assert.match(ingestConfig, /mode === undefined \|\| mode === 'off'/);
  assert.match(ingestConfig, /SPECTRO_QUOTA_RESERVER_POSTGRES_URL/);
  assert.match(ingestConfig, /resolveManagedQuotaCustodyConfigFromEnv/);
  assert.match(ingestServer, /quotaConfig\.enabled\s*\?\s*createManagedQuotaCustody/s);
  assert.match(
    ingestServer,
    /quotaConfig\.enabled\s*\?\s*postgres\(quotaConfig\.reserverPostgresUrl/s,
  );
  assert.doesNotMatch(ingestServer, /LocalTestQuotaCustody/);

  assert.match(processorConfig, /SPECTRO_EVENT_ADMISSION_MODE/);
  assert.match(processorConfig, /mode === undefined \|\| mode === 'off'/);
  assert.match(processorConfig, /SPECTRO_EVENT_ADMISSION_POSTGRES_URL/);
  assert.match(processorConfig, /resolveManagedQuotaCustodyConfigFromEnv/);
  assert.match(processorServer, /eventAdmissionConfig\.enabled\s*\?\s*createManagedQuotaCustody/s);
  assert.match(
    processorServer,
    /eventAdmissionConfig\.enabled\s*\?\s*postgres\(eventAdmissionConfig\.postgresUrl/s,
  );
  assert.doesNotMatch(processorServer, /LocalTestQuotaCustody/);
});

test('quota PR 6 staging compose leaves quotas, event admission, retention, and self-serve disabled', () => {
  const compose = readFileSync(join(root, 'infra/staging/compose.yaml'), 'utf8');
  assert.doesNotMatch(
    compose,
    /SPECTRO_QUOTA_ADMISSION_MODE|SPECTRO_EVENT_ADMISSION_MODE|SPECTRO_QUOTA_RESERVER_POSTGRES_URL|SPECTRO_EVENT_ADMISSION_POSTGRES_URL|SPECTRO_RETENTION_MODE|SPECTRO_SELF_SERVE_MODE/,
  );
  assert.doesNotMatch(compose, /SPECTRO_QUOTA_KMS_|SPECTRO_QUOTA_S3_|SPECTRO_QUOTA_AWS_/);
});

test('quota PR 6 leaves migrations 012/013/014 untouched as the latest migrations', () => {
  const migrations = readdirSync(join(root, 'apps/api/migrations')).filter((name) =>
    name.endsWith('.sql'),
  );
  // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
  migrations.sort();
  assert.ok(migrations.includes('012_quota_admission.sql'));
  assert.ok(migrations.includes('013_quota_fenced_publish.sql'));
  assert.equal(migrations.at(-1), '014_quota_usage_read.sql');
});

test('quota PR 6 managed AWS custody enforces Object Lock, KAT, monotonic floor, and zero AWS SDK deps', () => {
  const adapter = readFileSync(
    join(root, 'packages/pipeline/src/managed-quota-custody.ts'),
    'utf8',
  );
  assert.match(adapter, /TrentService\.GenerateMac/);
  assert.match(adapter, /TrentService\.VerifyMac/);
  assert.match(adapter, /KMSInvalidMacException/);
  assert.match(adapter, /ObjectLockEnabled/);
  assert.match(adapter, /x-amz-object-lock-mode/);
  assert.match(adapter, /x-amz-object-lock-retain-until-date/);
  assert.match(adapter, /x-amz-object-lock-legal-hold/);
  assert.match(adapter, /x-amz-version-id/);
  assert.match(adapter, /known-answer verification/);
  assert.match(adapter, /regressed below an observed value/);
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

test('quota PR 6 docs keep C1, C3, and C4 gates explicitly open', () => {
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
    assert.match(doc, /off/);
  }
  assert.match(adr, /C1–C4 and activation remain gated/);
  assert.match(adr, /strictly disabled and gated on C1–C4/);
});
