import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const physicalTtlCli = join(root, 'scripts', 'retention-physical-ttl.mjs');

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

test('quota PR 8 adds zero physical ClickHouse TTL DDL anywhere under infra/', () => {
  const infraFiles = collectFiles(join(root, 'infra'), ['.sql', '.sh']);
  assert.ok(infraFiles.length > 0);
  for (const file of infraFiles) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /\bTTL\b/i, file);
    assert.doesNotMatch(content, /MODIFY\s+TTL|MATERIALIZE\s+TTL|REMOVE\s+TTL/i, file);
  }
});

test('quota PR 8 CLI is syntactically valid and refuses unconfirmed destructive actions', () => {
  assert.equal(
    spawnSync(process.execPath, ['--check', physicalTtlCli], { encoding: 'utf8' }).status,
    0,
  );
  const help = spawnSync(process.execPath, [physicalTtlCli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--plan/);

  const apply = spawnSync(process.execPath, [physicalTtlCli, '--apply'], { encoding: 'utf8' });
  assert.notEqual(apply.status, 0);
  assert.match(apply.stderr, /--confirm-owner-c4-approval/);

  const remove = spawnSync(process.execPath, [physicalTtlCli, '--remove'], { encoding: 'utf8' });
  assert.notEqual(remove.status, 0);
  assert.match(remove.stderr, /--confirm-remove/);

  const badApplyRef = spawnSync(
    process.execPath,
    [physicalTtlCli, '--apply', '--confirm-owner-c4-approval', 'bad ref!'],
    { encoding: 'utf8' },
  );
  assert.notEqual(badApplyRef.status, 0);
  assert.match(badApplyRef.stderr, /must match/u);
});

test('quota PR 8 keeps zero AWS SDK coupling and zero forced-materialization statements', () => {
  const cliSource = readFileSync(physicalTtlCli, 'utf8');
  const pipelinePackageJson = readFileSync(
    join(root, 'packages', 'pipeline', 'package.json'),
    'utf8',
  );
  const retentionSource = readFileSync(
    join(root, 'packages', 'pipeline', 'src', 'retention.ts'),
    'utf8',
  );

  assert.doesNotMatch(cliSource, /@aws-sdk|@smithy/);
  assert.doesNotMatch(pipelinePackageJson, /@aws-sdk|@smithy/);
  assert.doesNotMatch(cliSource, /MATERIALIZE\s+TTL|OPTIMIZE\s+FINAL/i);
  assert.doesNotMatch(retentionSource, /MATERIALIZE\s+TTL|OPTIMIZE\s+FINAL/i);
});

test('quota PR 8 tooling is never wired into migrations, deploy, or staging compose', () => {
  const migrateClickHouse = readFileSync(join(root, 'scripts', 'migrate-clickhouse.mjs'), 'utf8');
  const deployStaging = readFileSync(join(root, 'scripts', 'deploy-staging.sh'), 'utf8');
  const stagingCompose = readFileSync(join(root, 'infra', 'staging', 'compose.yaml'), 'utf8');

  for (const [label, content] of [
    ['scripts/migrate-clickhouse.mjs', migrateClickHouse],
    ['scripts/deploy-staging.sh', deployStaging],
    ['infra/staging/compose.yaml', stagingCompose],
  ]) {
    assert.doesNotMatch(content, /retention-physical-ttl/, label);
    assert.doesNotMatch(content, /MODIFY\s+TTL/i, label);
  }
});

test('quota PR 8 keeps the erasure runbook draft and ADR-067 gate markers intact', () => {
  const runbook = readFileSync(
    join(root, 'docs', 'operations', 'RETENTION_AND_ERASURE_RUNBOOK.md'),
    'utf8',
  );

  assert.match(runbook, /closure is not erasure/iu);
  assert.match(runbook, /dual-party/iu);
  assert.match(runbook, /gate c4 open/iu);
  assert.match(runbook, /Object Lock/u);
  assert.match(runbook, /REMOVE TTL/u);
  assert.match(runbook, /Status: Draft/u);

  const adr = readFileSync(
    join(root, 'docs', 'adr', 'ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md'),
    'utf8',
  );
  assert.match(adr, /C1–C4 and activation remain gated/);
  assert.match(adr, /strictly disabled and gated on C1–C4/);
});
