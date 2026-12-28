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

test('quota PR 8 CLI refuses option-shaped confirmations, duplicate flags, and conflicting actions', () => {
  const cases = [
    {
      label: 'apply approval swallows --help',
      argv: [physicalTtlCli, '--apply', '--confirm-owner-c4-approval', '--help'],
      expect: /non-option value/u,
    },
    {
      label: 'remove reason swallows --status',
      argv: [physicalTtlCli, '--remove', '--confirm-remove', '--status'],
      expect: /non-option value/u,
    },
    {
      label: 'duplicate action flag',
      argv: [physicalTtlCli, '--plan', '--plan'],
      expect: /Duplicate option/u,
    },
    {
      label: 'conflicting actions',
      argv: [physicalTtlCli, '--plan', '--apply'],
      expect: /Conflicting actions/u,
    },
    {
      label: 'duplicate database option',
      argv: [physicalTtlCli, '--status', '--database', 'spectro', '--database', 'spectro'],
      expect: /Duplicate option/u,
    },
    {
      label: 'help combined with an action',
      argv: [physicalTtlCli, '--plan', '--help'],
      expect: /cannot be combined/u,
    },
    {
      label: 'hyphen-leading approval reference',
      argv: [physicalTtlCli, '--apply', '--confirm-owner-c4-approval', '-ref123'],
      expect: /non-option value|must match/u,
    },
    {
      label: 'SDK-key-shaped approval reference',
      argv: [physicalTtlCli, '--apply', '--confirm-owner-c4-approval', 'spk_test1234567890'],
      expect: /secret-shaped material/u,
    },
    {
      label: 'AWS-key-shaped remove reason',
      argv: [physicalTtlCli, '--remove', '--confirm-remove', 'AKIAIOSFODNN7EXAMPLE'],
      expect: /secret-shaped material/u,
    },
    {
      label: 'underscore-prefixed embedded AWS key approval reference',
      argv: [
        physicalTtlCli,
        '--apply',
        '--confirm-owner-c4-approval',
        'prefix_AKIAIOSFODNN7EXAMPLE',
      ],
      expect: /secret-shaped material/u,
    },
  ];
  for (const c of cases) {
    const result = spawnSync(process.execPath, c.argv, { encoding: 'utf8' });
    assert.equal(result.status, 2, c.label);
    assert.match(result.stderr, c.expect, c.label);
  }
});

test('quota PR 8 keeps zero AWS SDK coupling and zero forced-materialization statements', () => {
  const cliSource = readFileSync(physicalTtlCli, 'utf8');
  const pipelinePackageJson = readFileSync(
    join(root, 'packages', 'pipeline', 'package.json'),
    'utf8',
  );
  const lockfile = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');
  const retentionSource = readFileSync(
    join(root, 'packages', 'pipeline', 'src', 'retention.ts'),
    'utf8',
  );

  assert.doesNotMatch(cliSource, /@aws-sdk|@smithy/);
  assert.doesNotMatch(pipelinePackageJson, /@aws-sdk|@smithy/);
  assert.doesNotMatch(lockfile, /@aws-sdk|@smithy/);
  // No forced merges or materialization in the CLI or the SQL builders,
  // including the OPTIMIZE TABLE ... FINAL spelling.
  assert.doesNotMatch(cliSource, /MATERIALIZE\s+TTL|OPTIMIZE\s+FINAL|OPTIMIZE\s+TABLE/i);
  assert.doesNotMatch(retentionSource, /MATERIALIZE\s+TTL|OPTIMIZE\s+FINAL|OPTIMIZE\s+TABLE/i);
  // Implicit TTL materialization on MODIFY is explicitly disabled.
  assert.match(retentionSource, /materialize_ttl_after_modify\s*=\s*0/u);
  assert.match(cliSource, /materialize_ttl_after_modify\s*=\s*0/u);
  assert.match(cliSource, /materialize_ttl_after_modify: 0/u);
  // The physical TTL deadline is buffered by the permitted clock skew and
  // the CLI passes it through to the reviewed SQL on plan and apply.
  assert.match(cliSource, /clockSkewBufferMs:\s*maxClockSkewMs/u);
  assert.match(cliSource, /clock skew buffer ms:/u);
  assert.match(retentionSource, /clockSkewBufferMs/u);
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
