import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const migration = join(root, 'apps/api/migrations/012_quota_admission.sql');
const migrationSource = readFileSync(migration, 'utf8').replaceAll(/--.*$/gmu, '');

function sourceFiles(directory) {
  const entries = readdirSync(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(path));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      files.push(path);
    }
  }
  return files;
}

test('quota PR 2 migration is additive and keeps every activation switch off', () => {
  assert.match(migrationSource, /quota_mode text NOT NULL DEFAULT 'off'/);
  assert.match(migrationSource, /retention_mode text NOT NULL DEFAULT 'off'/);
  assert.match(migrationSource, /self_serve_mode text NOT NULL DEFAULT 'off'/);
  assert.match(migrationSource, /mode text NOT NULL DEFAULT 'off'/);
  assert.match(
    migrationSource,
    /INSERT INTO quota\.service_switches \(singleton\) VALUES \(true\);/,
  );
  assert.doesNotMatch(migrationSource, /UPDATE\s+quota\.service_switches/i);
  assert.doesNotMatch(migrationSource, /DELETE\s+FROM/i);
  assert.doesNotMatch(migrationSource, /TRUNCATE\b/i);
  assert.doesNotMatch(migrationSource, /DROP\s+(TABLE|FUNCTION|SCHEMA|ROLE)/i);
  assert.doesNotMatch(migrationSource, /CREATE\s+EXTENSION/i);
  assert.doesNotMatch(
    migrationSource,
    /finish_attempt|reconcile_ack|processor_apply|visible_count|retired_scopes|scope_recovery/,
  );
  assert.match(migrationSource, /REVOKE ALL ON ALL FUNCTIONS IN SCHEMA quota FROM PUBLIC/);
  assert.match(migrationSource, /GRANT EXECUTE ON FUNCTION quota\.admit\(/);
  assert.match(migrationSource, /TO spectro_quota_reserver/);
  assert.match(
    migrationSource,
    /CREATE SCHEMA IF NOT EXISTS quota AUTHORIZATION spectro_quota_owner/,
  );
});

test('quota PR 2 staging bootstrap provisions dedicated roles without granting the quota owner database create', () => {
  const init = readFileSync(join(root, 'infra/staging/postgres-init.sh'), 'utf8');
  for (const role of [
    'spectro_quota_owner',
    'spectro_quota_reserver',
    'spectro_quota_processor',
    'spectro_quota_reader',
  ]) {
    assert.match(
      init,
      new RegExp(
        `CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      ),
    );
  }
  assert.match(init, /GRANT CONNECT, CREATE ON DATABASE spectro TO spectro_migrator;/);
  assert.match(init, /GRANT spectro_quota_owner TO spectro_migrator WITH INHERIT FALSE, SET TRUE;/);
  assert.doesNotMatch(init, /GRANT CREATE ON DATABASE spectro TO spectro_quota_owner/);
  assert.doesNotMatch(init, /GRANT CREATE ON DATABASE spectro TO spectro_api/);
  assert.doesNotMatch(init, /GRANT spectro_quota_owner TO spectro_api/);
});

test('quota PR 2 runtime source never activates shadow, enforcement, expiry, deletion, or self-serve', () => {
  const runtimeDirectories = [
    join(root, 'apps/ingest/src'),
    join(root, 'apps/api/src'),
    join(root, 'services/processor/src'),
    join(root, 'packages/pipeline/src'),
  ];
  for (const directory of runtimeDirectories) {
    for (const file of sourceFiles(directory)) {
      const source = readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /UPDATE\s+quota\.service_switches/i, file);
      assert.doesNotMatch(source, /INSERT\s+INTO\s+quota\.service_switches/i, file);
      assert.doesNotMatch(source, /UPDATE\s+quota\.project_admission_policies/i, file);
      assert.doesNotMatch(source, /INSERT\s+INTO\s+quota\.project_admission_policies/i, file);
    }
  }

  const ingestServer = readFileSync(join(root, 'apps/ingest/src/server.ts'), 'utf8');
  const ingestApp = readFileSync(join(root, 'apps/ingest/src/app.ts'), 'utf8');
  assert.match(ingestServer, /resolveIngestQuotaAdmissionConfig/);
  assert.match(
    ingestServer,
    /if\s*\(\s*managedCustody !== undefined\s*\)\s*\{\s*await managedCustody\.verifyStartup\(\);/s,
  );
  assert.doesNotMatch(ingestServer, /LocalTestQuotaCustody/u);
  assert.doesNotMatch(
    ingestApp,
    /from\s+['"]postgres['"]|PostgresQuotaAdmissionRepository|LocalTestQuotaCustody/u,
  );

  const repositorySource = readFileSync(join(root, 'apps/ingest/src/quota-admission.ts'), 'utf8');
  assert.match(repositorySource, /quota\.admit\(/);
  assert.doesNotMatch(repositorySource, /UPDATE\s+quota\.|DELETE\s+FROM\s+quota\./i);

  const migrationNames = readdirSync(join(root, 'apps/api/migrations')).filter((name) =>
    name.endsWith('.sql'),
  );
  // oxlint-disable-next-line unicorn/no-array-sort -- configured TypeScript lib predates toSorted.
  migrationNames.sort();
  assert.ok(migrationNames.includes('012_quota_admission.sql'));
  assert.ok(migrationNames.includes('013_quota_fenced_publish.sql'));
  assert.ok(migrationNames.includes('014_quota_usage_read.sql'));
  assert.ok(migrationNames.includes('015_quota_policy_metadata.sql'));
  assert.equal(migrationNames.at(-1), '016_retention_logical_expiry.sql');
});

test('quota PR 2 custody encodes the managed target without cloud access or activation', () => {
  const custody = readFileSync(join(root, 'packages/pipeline/src/quota-custody.ts'), 'utf8');
  const managedCustody = readFileSync(
    join(root, 'packages/pipeline/src/managed-quota-custody.ts'),
    'utf8',
  );
  assert.match(custody, /aws-kms/);
  assert.match(custody, /s3-object-lock/);
  assert.match(custody, /aws-kms\+object-lock-s3/);
  assert.match(custody, /createManagedQuotaCustody/);
  assert.doesNotMatch(custody, /@aws-sdk|@smithy|node:https|node:http|fetch\(/u);
  assert.doesNotMatch(managedCustody, /@aws-sdk|@smithy/u);

  for (const manifestPath of [
    'packages/pipeline/package.json',
    'apps/ingest/package.json',
    'apps/api/package.json',
    'services/processor/package.json',
  ]) {
    const manifest = readFileSync(join(root, manifestPath), 'utf8');
    assert.doesNotMatch(manifest, /@aws-sdk|@smithy/u, manifestPath);
  }
});
