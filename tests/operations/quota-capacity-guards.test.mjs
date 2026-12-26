import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  validateSamplerRows,
  validateStorageSnapshotOrder,
} from '../../experiments/quota-capacity/model-validation.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const experiment = join(root, 'experiments/quota-capacity');
const runScript = join(experiment, 'run.sh');
const verifyScript = join(experiment, 'verify-capacity.sh');
const generator = readFileSync(join(experiment, 'generate-workload.mjs'), 'utf8');
const model = readFileSync(join(experiment, 'model.mjs'), 'utf8');
const runner = readFileSync(runScript, 'utf8');
const verifier = readFileSync(verifyScript, 'utf8');
const evidenceDir = join(experiment, 'evidence/2026-12-27-sampler-lifecycle');

test('quota capacity runner rejects Docker endpoint overrides before any Docker call', () => {
  for (const variable of ['DOCKER_HOST', 'DOCKER_CONTEXT']) {
    const result = spawnSync('/bin/bash', [runScript], {
      encoding: 'utf8',
      env: { ...process.env, PATH: '/nonexistent', [variable]: 'sentinel-private-endpoint' },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unset Docker endpoint overrides/);
    assert.doesNotMatch(result.stderr, /sentinel-private-endpoint/);
  }
});

test('quota capacity runner uses fresh offline containers and never pulls or mutates host state', () => {
  assert.match(runner, /--network none/);
  assert.match(runner, /--read-only/);
  assert.match(runner, /--cap-drop ALL/);
  assert.match(runner, /no-new-privileges/);
  assert.match(runner, /docker image inspect postgres:18-alpine/);
  assert.match(runner, /postgres:18-alpine/);
  assert.doesNotMatch(runner, /docker pull|docker compose|system prune|volume prune|network prune/);
  assert.doesNotMatch(runner, /--volume|--mount|--publish|\s-v\s/);
  assert.doesNotMatch(runner, /docker stop|pkill|orbctl|orb stop/);
  assert.doesNotMatch(runner, /https?:\/\//);
  assert.match(
    runner,
    /container_leftover=\$\(docker ps -a --filter "name=\^\/\$\{container_name\}\$"/,
  );
  assert.match(runner, /container_removed/);
  assert.match(runner, /docker_prune_or_stop_used": false/);
  assert.match(runner, /failure\.json/);
  assert.match(runner, /archive_extracted/);
  assert.match(runner, /QUOTA_CAPACITY_FAIL_AT/);
  assert.match(runner, /model_rc=\$\?/);
  assert.match(runner, /"stage": "model"/);
  assert.match(runner, /"model_exit_code": \$model_rc/);
  assert.match(runner, /cat "\$evidence\/model\.stderr\.log" >&2/);
  assert.match(runner, /print_failure_diagnostics\(\)/);
  assert.match(runner, /\/raw\/sampler-\*\.failure/);
  assert.match(runner, /--- raw\/FAILURE/);
  assert.doesNotMatch(runner, /tail -n 80 "\$evidence\/container\.log"/);
  assert.match(runner, /Refusing to reuse non-empty QUOTA_CAPACITY_OUT/);
  assert.match(runner, /has_any_entries\(\)/);
  assert.match(runner, /\.quota-capacity-run-claim/);
  assert.match(runner, /mkdir "\$candidate\/\$claim_name" 2>\/dev\/null/);
  assert.match(runner, /mkdir "\$candidate" 2>\/dev\/null/);
  assert.match(runner, /mkdir "\$evidence\/raw"/);
  assert.match(runner, /release_claim/);
  assert.match(runner, /mktemp -d "\$output_base\/\$stamp-XXXXXX"/);
  assert.doesNotMatch(runner, /rm -rf "\$evidence"|rm -rf "\$QUOTA_CAPACITY_OUT"/);
});

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function snapshotTree(dir, relative = '') {
  const result = {};
  const entries = readdirSync(join(dir, relative), { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const child = relative ? join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      result[`${child}/`] = 'dir';
      Object.assign(result, snapshotTree(dir, child));
    } else {
      result[child] = hashFile(join(dir, child));
    }
  }
  return result;
}

function runCapacity(envOverrides) {
  return spawnSync('/bin/bash', [runScript], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180_000,
    env: {
      ...process.env,
      QUOTA_CAPACITY_PROFILE: 'smoke',
      ...envOverrides,
    },
  });
}

function runCapacityAsync(envOverrides) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('/bin/bash', [runScript], {
      cwd: root,
      env: {
        ...process.env,
        QUOTA_CAPACITY_PROFILE: 'smoke',
        ...envOverrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 180_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolvePromise({ status, signal, stdout, stderr, timedOut });
    });
  });
}

async function waitFor(predicate, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return false;
}

function skipWithoutPostgresImage(t) {
  const image = spawnSync('docker', ['image', 'inspect', 'postgres:18-alpine'], {
    encoding: 'utf8',
  });
  if (image.status !== 0) {
    t.skip('local postgres:18-alpine image unavailable');
    return true;
  }
  return false;
}

test('quota capacity SQL stays synthetic and non-destructive', () => {
  for (const [name, patterns] of [
    ['schema.sql', []],
    ['capacity_setup.sql', [/synthetic/, /capacity_runner/, /wide-burst/]],
    [
      'capacity_state.sql',
      [/cross-tenant lookup returns zero matches/, /scope integrity faults are empty/],
    ],
    ['capacity_churn.sql', [/tombstone = true/]],
    [
      'capacity_verify_restore.sql',
      [/restored database retains pending, uncertain and tombstoned quota state/],
    ],
  ]) {
    const path =
      name === 'schema.sql'
        ? join(root, 'experiments/quota-admission', name)
        : join(experiment, name);
    const source = readFileSync(path, 'utf8');
    for (const pattern of patterns) assert.match(source, pattern);
  }
  for (const name of [
    'capacity_setup.sql',
    'capacity_load.sql',
    'capacity_precheck.sql',
    'capacity_state.sql',
    'capacity_churn.sql',
    'capacity_churn_check.sql',
    'capacity_verify_restore.sql',
    'manifest.sql',
    'restored_state.sql',
    'snapshot_storage.sql',
    'state_breakdown.sql',
    'wal_snapshot.sql',
  ]) {
    const source = readFileSync(join(experiment, name), 'utf8');
    assert.doesNotMatch(source, /\b(?:DELETE\s+FROM|TRUNCATE|DROP\s+TABLE|ALTER\s+TABLE)\b/i, name);
  }
});

test('quota capacity generator validates synthetic protocol envelopes and keeps deterministic seed', () => {
  assert.match(generator, /validateEvent/);
  assert.match(generator, /validateEnvelope/);
  assert.match(generator, /MAX_ENVELOPE_BYTES/);
  assert.match(generator, /MAX_EVENT_BYTES/);
  assert.match(generator, /DEFAULT_SEED = 20261226/);
  assert.match(generator, /spectro-submission-v1/);
  assert.match(generator, /spectro-event-batch-v1/);
  assert.match(generator, /quota-prototype-public-dummy-v1/);
  assert.match(generator, /beta_overlap/);
  assert.match(generator, /gamma_uncertain/);
  assert.match(generator, /gamma_release_retry/);
  assert.match(generator, /is_warmup/);
  assert.doesNotMatch(generator, /https?:\/\//);
});

test('quota capacity verifier checks state before churn, backup, restore and evidence emission', () => {
  const stateAt = verifier.indexOf('capacity_state.sql');
  const churnAt = verifier.indexOf('capacity_churn.sql');
  const backupAt = verifier.indexOf('pg_dump -Fc -d capacity_source -n quota');
  const restoreAt = verifier.indexOf('pg_restore --exit-on-error -j 2');
  const manifestAt = verifier.indexOf('manifest.sql');
  const tarAt = verifier.lastIndexOf('tar -czf - -C "$evidence"');
  assert(
    stateAt > 0 &&
      stateAt < churnAt &&
      churnAt < backupAt &&
      backupAt < restoreAt &&
      restoreAt < manifestAt &&
      manifestAt < tarAt,
  );
  assert.match(verifier, /chmod 700 "\$run\/backup"/);
  assert.match(verifier, /umask 077/);
  assert.match(verifier, /pg_dump -Fc -d capacity_source -n quota/);
  assert.match(verifier, /pg_restore --exit-on-error -j 2 -d capacity_restored/);
  assert.match(verifier, /capacity_churn_check\.sql/);
  assert.match(verifier, /state_breakdown\.sql/);
  assert.match(verifier, /analyze_before_lookup/);
  assert.match(verifier, /pg_stat_force_next_flush/);
  assert.match(verifier, /sampler_wait_ready/);
  assert.match(verifier, /sampler_start 'lookup-measured' 0\.002/);
  assert.match(verifier, /sampler_start 'admission-measured' 0\.02/);
  assert.match(verifier, /\\watch/);
  assert.match(verifier, /trap cleanup EXIT HUP INT TERM/);
  assert.match(verifier, /exit_code=%s/);
  assert.match(verifier, /failure=true/);
  assert.match(verifier, /inject_failure\(\)/);
  assert.match(verifier, /QUOTA_CAPACITY_FAIL_AT/);
  assert.match(verifier, /sampler_process_alive\(\)/);
  assert.match(verifier, /sampler_fail\(\)/);
  assert.match(verifier, /sampler_lifecycle\(\)/);
  assert.match(verifier, /state=stopped\\tintentional_stop=true/);
  assert.match(verifier, /if \[ "\$sampler_exit_code" -ne 143 \]/);
  assert.match(verifier, /sampler_err_bytes/);
  assert.match(verifier, /inject_sampler_early_exit\(\)/);
  assert.match(verifier, /QUOTA_CAPACITY_SAMPLER_FAIL_AT/);
  assert.match(runner, /-e QUOTA_CAPACITY_SAMPLER_FAIL_AT/);
  assert.match(verifier, /exited before intentional stop; sampling is incomplete/);
  assert.match(
    verifier,
    /tar -czf - -C "\$evidence" \. \|\| log 'failed to export failure evidence archive'/,
  );
  assert.match(verifier, /archive_started=false/);
  assert.doesNotMatch(verifier, /https?:\/\//);
  assert.doesNotMatch(verifier, /\bDELETE\s+FROM\b/i);
});

test('quota capacity model requires PASS and reports arithmetic, WAL and missing-input boundaries', () => {
  assert.match(model, /container success marker missing/);
  assert.match(model, /manifest hash mismatch after restore/);
  assert.match(model, /restored state summary mismatch/);
  assert.match(model, /nearest-rank/);
  assert.match(model, /twelve_month_100k/);
  assert.match(model, /one_month_100k/);
  assert.match(model, /retention_note/);
  assert.match(model, /missing_inputs/);
  assert.match(
    model,
    /not a capacity ceiling|not a production budget|not establish production capacity/,
  );
  assert.match(model, /recomputeIntervalRates/);
  assert.match(model, /storageComparisonShape/);
  assert.match(model, /validateStorageSnapshotOrder/);
  assert.match(model, /validateSamplerRows/);
  assert.match(model, /after-load and after-lookup storage snapshots differ/);
  assert.match(model, /breakdown_bytes must sum to ledger_bytes/);
  assert.match(model, /fixed_event_store_placeholder/);
  assert.match(model, /zero_us_note/);
  assert.match(runner, /model\.mjs/);
});

test('committed full capacity evidence is internally consistent', () => {
  for (const file of [
    'summary.md',
    'evidence.json',
    'model.json',
    'host-meta.json',
    'cleanup.json',
    'commands.txt',
  ]) {
    assert(existsSync(join(evidenceDir, file)), `missing committed evidence file ${file}`);
  }
  const evidence = JSON.parse(readFileSync(join(evidenceDir, 'evidence.json'), 'utf8'));
  const modelJson = JSON.parse(readFileSync(join(evidenceDir, 'model.json'), 'utf8'));
  const cleanup = JSON.parse(readFileSync(join(evidenceDir, 'cleanup.json'), 'utf8'));
  assert.equal(cleanup.container_removed, true);
  assert.equal(cleanup.host_bind_mounts, 0);
  assert.equal(cleanup.network_mode, 'none');
  assert.equal(cleanup.work_dir_removed, true);
  assert.equal(evidence.host_meta.container.network, 'none');
  assert.equal(evidence.host_meta.image.reference, 'postgres:18-alpine');
  assert.equal(
    evidence.expectations.totals.identities_total,
    modelJson.scenarios.one_month_actual.identities,
  );
  assert.equal(
    evidence.expectations.totals.links_total,
    modelJson.scenarios.one_month_actual.links,
  );
  assert.equal(
    modelJson.scenarios.twelve_month_x12.identities,
    modelJson.scenarios.one_month_actual.identities * 12,
  );
  assert.equal(modelJson.scenarios.one_month_100k.identities, 100_000);
  assert.equal(modelJson.scenarios.twelve_month_100k.identities, 1_200_000);
  const breakdown = modelJson.scenarios.one_month_100k.breakdown_bytes;
  assert.equal(
    Object.values(breakdown).reduce((total, value) => total + value, 0),
    modelJson.scenarios.one_month_100k.ledger_bytes,
  );
  assert.equal(evidence.backup_restore.restore.manifest_equal, true);
  assert.equal(evidence.backup_restore.restore.state_summary_equal, true);
  assert.equal(evidence.backup_restore.backup.toc_contains_capacity_schema, false);
  assert.equal(
    evidence.latency.admission.sample_size,
    evidence.expectations.admission.measured_total,
  );
  assert.equal(evidence.latency.lookup.sample_size, evidence.expectations.lookup.measured_total);
  assert.equal(evidence.sampler.admission_measured.max_connections, 100);
  assert(evidence.sampler.admission_measured.max_active_pgbench_sessions > 0);
  assert(evidence.wal.unattributed_source_gap_bytes >= 0);
  assert(evidence.wal.intervals.every((interval) => interval.wal_lsn_bytes >= 0));
  assert(
    evidence.state_storage_breakdown.identities.some(
      (item) => item.state === 'pending' && item.rows > 0,
    ),
  );
  assert(
    evidence.state_storage_breakdown.identities.some(
      (item) => item.state === 'uncertain' && item.rows > 0,
    ),
  );
});

test('quota capacity mid-run failure exports raw samples, snapshots and failure marker to host', (t) => {
  const image = spawnSync('docker', ['image', 'inspect', 'postgres:18-alpine'], {
    encoding: 'utf8',
  });
  if (image.status !== 0) {
    t.skip('local postgres:18-alpine image unavailable');
    return;
  }
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-failure-'));
  try {
    const result = spawnSync('/bin/bash', [runScript], {
      cwd: root,
      encoding: 'utf8',
      timeout: 180_000,
      env: {
        ...process.env,
        QUOTA_CAPACITY_PROFILE: 'smoke',
        QUOTA_CAPACITY_FAIL_AT: 'before_churn',
        QUOTA_CAPACITY_OUT: out,
      },
    });
    assert.equal(result.status, 42, `${result.stderr}\n${result.stdout}`);
    const raw = join(out, 'raw');
    const failureText = readFileSync(join(raw, 'FAILURE'), 'utf8');
    assert.match(failureText, /^failure=true$/m);
    assert.match(failureText, /^status=failed$/m);
    assert.match(failureText, /^exit_code=42$/m);
    assert.match(failureText, /^stage=before_churn$/m);
    assert.equal(existsSync(join(raw, 'PASS')), false);

    const failure = JSON.parse(readFileSync(join(out, 'failure.json'), 'utf8'));
    assert.equal(failure.status, 'failed');
    assert.equal(failure.container_exit_code, 42);
    assert.equal(failure.archive_available, true);
    assert.equal(failure.archive_extracted, true);
    assert.equal(failure.failure_marker_present, true);

    const cleanup = JSON.parse(readFileSync(join(out, 'cleanup.json'), 'utf8'));
    assert.equal(cleanup.container_removed, true);
    assert.equal(cleanup.work_dir_removed, true);
    assert.equal(cleanup.host_bind_mounts, 0);
    assert.equal(cleanup.network_mode, 'none');

    const files = readdirSync(raw);
    const pgbenchLogs = files.filter(
      (name) =>
        /^pgbench-(?:admission|lookup)-(?:warmup|measured)\./.test(name) &&
        !name.endsWith('.pgbench.txt') &&
        !name.endsWith('.err'),
    );
    assert(pgbenchLogs.length >= 4, `raw pgbench logs missing: ${files.join(', ')}`);
    for (const name of pgbenchLogs) {
      assert(readFileSync(join(raw, name), 'utf8').trim().length > 0, name);
    }
    assert(files.includes('outcomes.csv'));
    assert(readFileSync(join(raw, 'outcomes.csv'), 'utf8').trim().length > 0);
    assert(files.includes('sampler-admission-measured.tsv'));
    assert(readFileSync(join(raw, 'sampler-admission-measured.tsv'), 'utf8').trim().length > 0);
    assert(files.includes('sampler-lookup-measured.tsv'));
    const lookupSamplerRows = readFileSync(join(raw, 'sampler-lookup-measured.tsv'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    assert(lookupSamplerRows.length > 0, 'lookup sampler captured no real observations');
    for (const row of lookupSamplerRows) assert.equal(row.split('\t').length, 6);
    assert(lookupSamplerRows.some((row) => row.includes('quota_capacity_pgbench')));
    const timings = readFileSync(join(raw, 'timings.tsv'), 'utf8');
    assert.match(timings, /admission_measured/);
    assert.match(timings, /lookup_measured/);

    for (const name of [
      'wal-before-admission-warmup.json',
      'wal-after-admission-measured.json',
      'wal-after-lookup-measured.json',
      'wal-before-churn.json',
    ]) {
      const wal = JSON.parse(readFileSync(join(raw, name), 'utf8'));
      assert.equal(typeof wal.lsn_offset_bytes, 'string', name);
      assert.equal(typeof wal.pg_stat_wal.wal_bytes, 'number', name);
    }
    for (const name of ['storage-after-load.json', 'storage-after-lookup.json']) {
      const snapshot = JSON.parse(readFileSync(join(raw, name), 'utf8'));
      assert(Array.isArray(snapshot.relations), name);
      assert.equal(snapshot.relations.length, 13, name);
      assert(snapshot.row_counts.event_index > 0, name);
    }
    assert.match(
      readFileSync(join(raw, 'assertions-state.log'), 'utf8'),
      /PASS - all isolated synthetic quota capacity state checks passed/,
    );
    assert.match(
      readFileSync(join(out, 'container.log'), 'utf8'),
      /injected failure at before_churn/,
    );
    const leftover = spawnSync(
      'docker',
      ['ps', '-a', '--filter', `name=^/${cleanup.container_name}$`, '--format', '{{.ID}}'],
      { encoding: 'utf8' },
    );
    if (leftover.status === 0) assert.equal(leftover.stdout.trim(), '');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('quota capacity sampler early exit after readiness and partial output fails and retains evidence', (t) => {
  if (skipWithoutPostgresImage(t)) return;
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-sampler-early-exit-'));
  try {
    const result = runCapacity({
      QUOTA_CAPACITY_OUT: out,
      QUOTA_CAPACITY_FAIL_AT: '',
      QUOTA_CAPACITY_SAMPLER_FAIL_AT: 'admission-measured',
    });
    assert.equal(result.status, 1, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stderr, /container measurement failed/);
    const raw = join(out, 'raw');
    const failureText = readFileSync(join(raw, 'FAILURE'), 'utf8');
    assert.match(failureText, /^failure=true$/m);
    assert.match(failureText, /^status=failed$/m);
    assert.match(failureText, /^exit_code=1$/m);
    assert.match(failureText, /^stage=admission_measured$/m);
    assert.equal(existsSync(join(raw, 'PASS')), false);

    const failure = JSON.parse(readFileSync(join(out, 'failure.json'), 'utf8'));
    assert.equal(failure.status, 'failed');
    assert.equal(failure.container_exit_code, 1);
    assert.equal(failure.archive_available, true);
    assert.equal(failure.archive_extracted, true);
    assert.equal(failure.failure_marker_present, true);

    const cleanup = JSON.parse(readFileSync(join(out, 'cleanup.json'), 'utf8'));
    assert.equal(cleanup.container_removed, true);
    assert.equal(cleanup.work_dir_removed, true);
    assert.equal(cleanup.host_bind_mounts, 0);
    assert.equal(cleanup.network_mode, 'none');

    const partialRows = readFileSync(join(raw, 'sampler-admission-measured.tsv'), 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0);
    assert(partialRows.length >= 2, 'expected partial real sampler observations');
    for (const row of partialRows) assert.equal(row.split('\t').length, 6);
    assert(partialRows.some((row) => row.includes('quota_capacity_pgbench')));

    const samplerError = readFileSync(join(raw, 'sampler-admission-measured.err'), 'utf8');
    assert.match(
      samplerError,
      /FATAL:  terminating connection due to administrator command|server closed the connection unexpectedly|connection to server was lost/,
    );
    const lifecycle = readFileSync(join(raw, 'sampler-admission-measured.lifecycle.log'), 'utf8');
    assert.match(lifecycle, /state=started\tpid=\d+\tinterval=0\.02/);
    assert.match(lifecycle, /state=ready/);
    assert.match(
      lifecycle,
      /state=failed\treason=exited before intentional stop; sampling is incomplete\texit_code=2\terr_bytes=[1-9]\d*/,
    );

    const samplerFailure = readFileSync(join(raw, 'sampler-admission-measured.failure'), 'utf8');
    assert.match(samplerFailure, /^sampler=admission-measured$/m);
    assert.match(samplerFailure, /^state=failed$/m);
    assert.match(
      samplerFailure,
      /^reason=exited before intentional stop; sampling is incomplete$/m,
    );
    assert.match(samplerFailure, /^exit_code=2$/m);
    assert.match(samplerFailure, /^error_file=sampler-admission-measured\.err$/m);
    assert.match(
      samplerFailure,
      new RegExp(`^error_bytes=${Buffer.byteLength(samplerError)}$`, 'm'),
    );
    assert.match(
      readFileSync(join(raw, 'sampler-admission-measured.injection.log'), 'utf8'),
      /^t$/m,
    );
    assert.match(
      readFileSync(join(out, 'container.log'), 'utf8'),
      /scheduling injected sampler early exit after readiness and partial output: admission-measured/,
    );
    assert.match(
      readFileSync(join(out, 'container.log'), 'utf8'),
      /sampler admission-measured failed: exited before intentional stop; sampling is incomplete \(exit_code=2, err_bytes=\d+\)/,
    );
    assert(existsSync(join(raw, 'admission-measured.pgbench.txt')));
    for (const file of ['summary.md', 'model.json', 'evidence.json']) {
      assert.equal(existsSync(join(out, file)), false, `unexpected success artifact ${file}`);
    }
    const leftover = spawnSync(
      'docker',
      ['ps', '-a', '--filter', `name=^/${cleanup.container_name}$`, '--format', '{{.ID}}'],
      { encoding: 'utf8' },
    );
    if (leftover.status === 0) assert.equal(leftover.stdout.trim(), '');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('quota capacity failure terminal shows sampler failure headline without unrelated log tail', (t) => {
  if (skipWithoutPostgresImage(t)) return;
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-failure-terminal-'));
  try {
    const result = runCapacity({
      QUOTA_CAPACITY_OUT: out,
      QUOTA_CAPACITY_FAIL_AT: '',
      QUOTA_CAPACITY_SAMPLER_FAIL_AT: 'admission-measured',
    });
    assert.equal(result.status, 1, `${result.stderr}\n${result.stdout}`);
    const raw = join(out, 'raw');
    const rawFailure = readFileSync(join(raw, 'FAILURE'), 'utf8');
    const samplerFailure = readFileSync(join(raw, 'sampler-admission-measured.failure'), 'utf8');
    const rawContainerLog = readFileSync(join(out, 'container.log'), 'utf8');
    assert.match(rawContainerLog, /The files belonging to this database system/);
    assert.match(rawContainerLog, /--- .*initdb-source\.log/);
    assert.match(rawContainerLog, /sampler admission-measured failed/);

    assert.match(result.stderr, /^container measurement failed$/m);
    assert.match(result.stderr, /^--- raw\/FAILURE$/m);
    assert(result.stderr.includes(rawFailure.trim()), 'terminal omitted raw/FAILURE contents');
    assert.match(result.stderr, /^--- raw\/sampler-admission-measured\.failure$/m);
    assert(
      result.stderr.includes(samplerFailure.trim()),
      'terminal omitted sampler failure headline',
    );
    assert.match(result.stderr, /^reason=exited before intentional stop; sampling is incomplete$/m);
    assert.match(result.stderr, /^exit_code=2$/m);
    assert.match(result.stderr, /^Failure evidence retained at: /m);

    for (const forbidden of [
      /The files belonging to this database system/,
      /Success\. You can now start the database server/,
      /ok - expectations seed matches workload/,
      /--- .*initdb-source\.log/,
      /--- .*apply-capacity\.log/,
      /--- .*assertions-precheck\.log/,
    ]) {
      assert.doesNotMatch(result.stderr, forbidden);
    }

    for (const file of [
      'raw/FAILURE',
      'raw/sampler-admission-measured.failure',
      'raw/sampler-admission-measured.err',
      'raw/sampler-admission-measured.tsv',
      'raw/sampler-admission-measured.lifecycle.log',
      'container.log',
      'failure.json',
    ]) {
      assert(existsSync(join(out, file)), `missing retained raw evidence ${file}`);
    }
    assert.match(
      readFileSync(join(raw, 'sampler-admission-measured.tsv'), 'utf8'),
      /quota_capacity_pgbench/,
    );
    assert.match(
      readFileSync(join(raw, 'sampler-admission-measured.err'), 'utf8'),
      /terminating connection due to administrator command/,
    );
    assert.equal(existsSync(join(raw, 'PASS')), false);
    for (const file of ['summary.md', 'model.json', 'evidence.json']) {
      assert.equal(existsSync(join(out, file)), false, `unexpected success artifact ${file}`);
    }
    const cleanup = JSON.parse(readFileSync(join(out, 'cleanup.json'), 'utf8'));
    assert.equal(cleanup.container_removed, true);
    assert.equal(cleanup.work_dir_removed, true);
    const leftover = spawnSync(
      'docker',
      ['ps', '-a', '--filter', `name=^/${cleanup.container_name}$`, '--format', '{{.ID}}'],
      { encoding: 'utf8' },
    );
    if (leftover.status === 0) assert.equal(leftover.stdout.trim(), '');
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('quota capacity refuses non-empty output directories with unrelated user files without deleting them', () => {
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-user-dir-'));
  try {
    writeFileSync(join(out, 'keep.txt'), 'precious-user-data\n');
    writeFileSync(join(out, '.hidden-keep'), 'hidden-user-data\n');
    mkdirSync(join(out, 'nested'));
    writeFileSync(join(out, 'nested/nested.txt'), 'nested-user-data\n');
    const before = snapshotTree(out);
    const result = runCapacity({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: '' });
    assert.equal(result.status, 2, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stderr, /Refusing to reuse non-empty QUOTA_CAPACITY_OUT/);
    assert.deepEqual(snapshotTree(out), before);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('quota capacity refuses to reuse a successful output directory for a later failing run without altering it', (t) => {
  if (skipWithoutPostgresImage(t)) return;
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-reuse-success-'));
  try {
    const first = runCapacity({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: '' });
    assert.equal(first.status, 0, `${first.stderr}\n${first.stdout}`);
    for (const file of ['summary.md', 'model.json', 'evidence.json', 'cleanup.json']) {
      assert(existsSync(join(out, file)), `missing success artifact ${file}`);
    }
    assert(existsSync(join(out, 'raw/PASS')));
    assert.equal(existsSync(join(out, 'raw/FAILURE')), false);
    assert.equal(existsSync(join(out, 'failure.json')), false);
    const before = snapshotTree(out);

    const reused = runCapacity({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: 'before_churn' });
    assert.equal(reused.status, 2, `${reused.stderr}\n${reused.stdout}`);
    assert.match(reused.stderr, /Refusing to reuse non-empty QUOTA_CAPACITY_OUT/);
    assert.deepEqual(snapshotTree(out), before);
    assert.equal(existsSync(join(out, 'raw/FAILURE')), false);
    assert.equal(existsSync(join(out, 'failure.json')), false);
    assert(existsSync(join(out, 'raw/PASS')));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('quota capacity refuses to reuse a failed output directory for a later successful run without altering it', (t) => {
  if (skipWithoutPostgresImage(t)) return;
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-reuse-failure-'));
  try {
    const first = runCapacity({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: 'before_churn' });
    assert.equal(first.status, 42, `${first.stderr}\n${first.stdout}`);
    assert(existsSync(join(out, 'raw/FAILURE')));
    assert(existsSync(join(out, 'failure.json')));
    assert.equal(existsSync(join(out, 'raw/PASS')), false);
    assert.equal(existsSync(join(out, 'summary.md')), false);
    assert.equal(existsSync(join(out, 'model.json')), false);
    assert.equal(existsSync(join(out, 'evidence.json')), false);
    const before = snapshotTree(out);

    const reused = runCapacity({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: '' });
    assert.equal(reused.status, 2, `${reused.stderr}\n${reused.stdout}`);
    assert.match(reused.stderr, /Refusing to reuse non-empty QUOTA_CAPACITY_OUT/);
    assert.deepEqual(snapshotTree(out), before);
    assert.equal(existsSync(join(out, 'summary.md')), false);
    assert.equal(existsSync(join(out, 'model.json')), false);
    assert.equal(existsSync(join(out, 'evidence.json')), false);
    assert(existsSync(join(out, 'raw/FAILURE')));
    assert(existsSync(join(out, 'failure.json')));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('quota capacity concurrent runs on one new output path allow only one writer and reject the loser', async (t) => {
  if (skipWithoutPostgresImage(t)) return;
  const parent = mkdtempSync(join(tmpdir(), 'quota-capacity-concurrent-parent-'));
  const out = join(parent, 'new-output-path');
  try {
    const [first, second] = await Promise.all([
      runCapacityAsync({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: '' }),
      runCapacityAsync({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: '' }),
    ]);
    assert.deepEqual(
      [first.status, second.status].toSorted((a, b) => a - b),
      [0, 2],
      `first=${first.status}\n${first.stderr}\nsecond=${second.status}\n${second.stderr}`,
    );
    const winner = first.status === 0 ? first : second;
    const loser = first.status === 2 ? first : second;
    assert.equal(winner.timedOut, false);
    assert.equal(loser.timedOut, false);
    assert.match(loser.stderr, /Refusing to reuse non-empty QUOTA_CAPACITY_OUT/);
    assert.doesNotMatch(winner.stderr, /Refusing to reuse non-empty QUOTA_CAPACITY_OUT/);
    for (const file of ['summary.md', 'model.json', 'evidence.json', 'cleanup.json', 'raw/PASS']) {
      assert(existsSync(join(out, file)), `missing winner artifact ${file}`);
    }
    for (const file of ['failure.json', 'raw/FAILURE']) {
      assert.equal(existsSync(join(out, file)), false, `unexpected loser artifact ${file}`);
    }
    const files = readdirSync(out);
    assert.equal(files.includes('.quota-capacity-run-claim'), false);
    assert.equal(files.filter((name) => name === 'summary.md').length, 1);
    const cleanup = JSON.parse(readFileSync(join(out, 'cleanup.json'), 'utf8'));
    assert.equal(cleanup.container_removed, true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('quota capacity rejects a concurrent loser while winner is writing without altering winner evidence', async (t) => {
  if (skipWithoutPostgresImage(t)) return;
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-concurrent-writer-'));
  try {
    const winnerPromise = runCapacityAsync({ QUOTA_CAPACITY_OUT: out, QUOTA_CAPACITY_FAIL_AT: '' });
    const started = await waitFor(
      () =>
        existsSync(join(out, '.quota-capacity-run-claim')) &&
        existsSync(join(out, 'host-meta.json')) &&
        existsSync(join(out, 'commands.txt')) &&
        existsSync(join(out, 'raw')),
    );
    assert(started, 'winner did not start writing evidence before the concurrent loser');
    const stableFiles = [
      'host-meta.json',
      'commands.txt',
      'workload-map/meta.json',
      'workload-map/operations.tsv',
      'workload-map/lookups.tsv',
      'workload-map/expectations.tsv',
      'workload-map/manifest.sha256',
    ].filter((file) => existsSync(join(out, file)));
    const beforeLoser = Object.fromEntries(
      stableFiles.map((file) => [file, hashFile(join(out, file))]),
    );
    assert(beforeLoser['host-meta.json']);
    assert(beforeLoser['commands.txt']);

    const loser = await runCapacityAsync({
      QUOTA_CAPACITY_OUT: out,
      QUOTA_CAPACITY_FAIL_AT: 'before_churn',
    });
    assert.equal(loser.status, 2, `${loser.stderr}\n${loser.stdout}`);
    assert.match(loser.stderr, /Refusing to reuse non-empty QUOTA_CAPACITY_OUT/);

    const winner = await winnerPromise;
    assert.equal(winner.status, 0, `${winner.stderr}\n${winner.stdout}`);
    assert.equal(winner.timedOut, false);
    for (const [file, hash] of Object.entries(beforeLoser)) {
      assert.equal(hashFile(join(out, file)), hash, `winner file changed: ${file}`);
    }
    for (const file of ['summary.md', 'model.json', 'evidence.json', 'cleanup.json', 'raw/PASS']) {
      assert(existsSync(join(out, file)), `missing winner artifact ${file}`);
    }
    for (const file of ['failure.json', 'raw/FAILURE']) {
      assert.equal(existsSync(join(out, file)), false, `unexpected failure artifact ${file}`);
    }
    assert.match(readFileSync(join(out, 'container.log'), 'utf8'), /starting source cluster/);
    assert.doesNotMatch(
      readFileSync(join(out, 'container.log'), 'utf8'),
      /injected failure at before_churn/,
    );
    assert.equal(readdirSync(out).includes('.quota-capacity-run-claim'), false);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test('quota capacity WAL interval rates are recomputed from the adjusted durations', () => {
  const evidence = JSON.parse(readFileSync(join(evidenceDir, 'evidence.json'), 'utf8'));
  const round1 = (value) => Math.round(value * 10) / 10;
  const round3 = (value) => Math.round(value * 1000) / 1000;
  for (const interval of evidence.wal.intervals) {
    const expectedLsnRate =
      interval.duration_s > 0 ? round1(interval.wal_lsn_bytes / interval.duration_s) : null;
    const expectedStatRate =
      interval.duration_s > 0 ? round1(interval.wal_bytes / interval.duration_s) : null;
    assert.equal(interval.wal_lsn_bytes_per_s, expectedLsnRate, interval.label);
    assert.equal(interval.wal_bytes_per_s, expectedStatRate, interval.label);
  }
  const combined = [
    ['admission_total', evidence.latency.admission],
    ['lookup_total', evidence.latency.lookup],
  ];
  for (const [label, latency] of combined) {
    const interval = evidence.wal.intervals.find((item) => item.label === label);
    assert(interval, `missing combined interval ${label}`);
    const expectedDuration = round3(latency.warmup_duration_s + latency.measured_duration_s);
    assert.equal(interval.duration_s, expectedDuration, `${label} duration`);
    assert.equal(
      interval.wal_lsn_bytes_per_s,
      round1(interval.wal_lsn_bytes / interval.duration_s),
      `${label} WAL LSN rate`,
    );
    assert.equal(
      interval.wal_bytes_per_s,
      round1(interval.wal_bytes / interval.duration_s),
      `${label} WAL stat rate`,
    );
  }
});

test('quota capacity after-load storage snapshot precedes lookup and matches after-lookup', () => {
  const evidence = JSON.parse(readFileSync(join(evidenceDir, 'evidence.json'), 'utf8'));
  const order = evidence.storage_snapshot_order;
  assert(order, 'missing storage snapshot ordering evidence');
  assert.equal(order.after_load_before_lookup, true);
  assert.equal(order.load_boundary_before_lookup, true);
  assert.equal(order.after_lookup_after_measurement, true);
  assert.equal(order.shapes_equal, true);
  const afterAdmission = Date.parse(order.after_admission_measured_captured_at);
  const afterLoad = Date.parse(order.after_load_captured_at);
  const loadBoundary = Date.parse(order.after_load_storage_boundary_captured_at);
  const beforeLookup = Date.parse(order.before_lookup_warmup_captured_at);
  const afterLookupMeasured = Date.parse(order.after_lookup_measured_captured_at);
  const afterLookup = Date.parse(order.after_lookup_captured_at);
  assert(afterAdmission <= afterLoad && afterLoad <= loadBoundary && loadBoundary <= beforeLookup);
  assert(afterLookupMeasured <= afterLookup);

  const load = evidence.storage['after-load'];
  const lookup = evidence.storage['after-lookup'];
  assert.deepEqual(lookup.row_counts, load.row_counts);
  for (const group of Object.keys(load.groups)) {
    assert.equal(lookup.groups[group].table_bytes, load.groups[group].table_bytes, group);
    assert.equal(lookup.groups[group].index_bytes, load.groups[group].index_bytes, group);
    assert.equal(lookup.groups[group].total_bytes, load.groups[group].total_bytes, group);
  }
  for (const table of Object.keys(load.tables)) {
    for (const field of ['heap_bytes', 'table_bytes', 'index_bytes', 'total_bytes']) {
      assert.equal(lookup.tables[table][field], load.tables[table][field], `${table}.${field}`);
    }
  }
  assert(existsSync(join(evidenceDir, 'raw/wal-after-load-storage.json')));

  const afterLoadAt = verifier.indexOf("source_storage_snapshot 'after-load'");
  const analyzeAt = verifier.indexOf("begin_interval 'analyze_before_lookup'");
  const lookupAt = verifier.indexOf("begin_interval 'lookup_warmup'");
  const afterLookupAt = verifier.indexOf("source_storage_snapshot 'after-lookup'");
  assert(
    afterLoadAt > 0 && afterLoadAt < analyzeAt && analyzeAt < lookupAt && lookupAt < afterLookupAt,
    'verifier must capture after-load before analyze/lookup and after-lookup after lookup',
  );
});

test('quota capacity scenario breakdowns sum to ledger bytes including event_store placeholder', () => {
  const evidence = JSON.parse(readFileSync(join(evidenceDir, 'evidence.json'), 'utf8'));
  const modelJson = JSON.parse(readFileSync(join(evidenceDir, 'model.json'), 'utf8'));
  const eventStoreBytes = evidence.storage['after-vacuum-full'].groups.event_store.total_bytes;
  assert(eventStoreBytes > 0);
  const summary = readFileSync(join(evidenceDir, 'summary.md'), 'utf8');
  assert.equal(modelJson.per_row_bytes.event_store_fixed, eventStoreBytes);
  assert.equal(modelJson.per_row_bytes.policy_state_fixed, 204_800);
  assert.match(
    summary,
    /fixed policy state 204800 bytes; fixed empty event_store placeholder 16384 bytes/,
  );
  for (const [name, scenario] of Object.entries(modelJson.scenarios)) {
    assert.equal(
      scenario.breakdown_bytes.event_store,
      eventStoreBytes,
      `${name} event_store breakdown`,
    );
    const sum = Object.values(scenario.breakdown_bytes).reduce((total, value) => total + value, 0);
    assert.equal(sum, scenario.ledger_bytes, `${name} breakdown sum`);
  }
  assert.equal(
    modelJson.scenarios.one_month_actual.ledger_bytes,
    evidence.storage['after-vacuum-full'].quota_schema_total_bytes,
  );
});

test('quota capacity reports zero-microsecond latency sample limitations', () => {
  const evidence = JSON.parse(readFileSync(join(evidenceDir, 'evidence.json'), 'utf8'));
  const summary = readFileSync(join(evidenceDir, 'summary.md'), 'utf8');
  assert.match(evidence.latency.method.zero_us_note, /microsecond|clock-resolution floor/i);
  assert.match(summary, /Zero-microsecond samples/);
  for (const stats of [
    evidence.latency.admission.latency_overall,
    evidence.latency.lookup.latency_overall,
  ]) {
    assert(Number.isInteger(stats.zero_us_count));
    assert(stats.zero_us_count >= 0 && stats.zero_us_count <= stats.count);
    assert.equal(
      stats.zero_us_fraction,
      Math.round((stats.zero_us_count / stats.count) * 10000) / 10000,
    );
    if (stats.min_us === 0) assert(stats.zero_us_count > 0);
  }
  assert.equal(evidence.latency.lookup.latency_overall.zero_us_count > 0, true);
});

test('quota capacity rejects an after-load timestamp tampered into the ANALYZE window', () => {
  const raw = join(evidenceDir, 'raw');
  const readSnapshot = (name) => JSON.parse(readFileSync(join(raw, name), 'utf8'));
  const timestamps = {
    afterAdmissionMeasuredCapturedAt: readSnapshot('wal-after-admission-measured.json').captured_at,
    afterLoadCapturedAt: readSnapshot('storage-after-load.json').captured_at,
    afterLoadStorageBoundaryCapturedAt: readSnapshot('wal-after-load-storage.json').captured_at,
    beforeLookupWarmupCapturedAt: readSnapshot('wal-before-lookup-warmup.json').captured_at,
    afterLookupMeasuredCapturedAt: readSnapshot('wal-after-lookup-measured.json').captured_at,
    afterLookupCapturedAt: readSnapshot('storage-after-lookup.json').captured_at,
  };
  const valid = validateStorageSnapshotOrder(timestamps);
  assert.equal(valid.after_load_before_lookup, true);
  assert.equal(valid.load_boundary_before_lookup, true);
  assert.equal(valid.after_lookup_after_measurement, true);

  const boundary = Date.parse(timestamps.afterLoadStorageBoundaryCapturedAt);
  const beforeLookup = Date.parse(timestamps.beforeLookupWarmupCapturedAt);
  assert(boundary < beforeLookup);
  const analyzeWindow = new Date(boundary + Math.max(1, Math.floor((beforeLookup - boundary) / 2)));
  assert(analyzeWindow.getTime() > boundary && analyzeWindow.getTime() < beforeLookup);
  assert.throws(
    () =>
      validateStorageSnapshotOrder({
        ...timestamps,
        afterLoadCapturedAt: analyzeWindow.toISOString(),
      }),
    /must not follow wal-after-load-storage boundary \(upper bound\)/,
  );
  const beforeAdmission = new Date(
    Date.parse(timestamps.afterAdmissionMeasuredCapturedAt) - 1,
  ).toISOString();
  assert.throws(
    () =>
      validateStorageSnapshotOrder({
        ...timestamps,
        afterLoadCapturedAt: beforeAdmission,
      }),
    /must not precede after-admission-measured snapshot \(lower bound\)/,
  );
  const boundaryAfterLookupWindow = new Date(
    Date.parse(timestamps.beforeLookupWarmupCapturedAt) + 1,
  ).toISOString();
  assert.throws(
    () =>
      validateStorageSnapshotOrder({
        ...timestamps,
        afterLoadStorageBoundaryCapturedAt: boundaryAfterLookupWindow,
      }),
    /wal-after-load-storage boundary must not follow before-lookup-warmup snapshot/,
  );
  const afterLookupBeforeMeasurement = new Date(
    Date.parse(timestamps.afterLookupMeasuredCapturedAt) - 1,
  ).toISOString();
  assert.throws(
    () =>
      validateStorageSnapshotOrder({
        ...timestamps,
        afterLookupCapturedAt: afterLookupBeforeMeasurement,
      }),
    /after-lookup storage snapshot must not precede after-lookup-measured snapshot \(lower bound\)/,
  );
});

test('quota capacity model rejects empty or malformed sampler rows with file diagnostics', () => {
  const emptyError = (() => {
    try {
      validateSamplerRows({
        name: 'lookup-measured',
        path: '/tmp/example/evidence/sampler-lookup-measured.tsv',
        rows: [],
        errorPath: '/tmp/example/evidence/sampler-lookup-measured.err',
        errorBytes: 42,
      });
      return null;
    } catch (error) {
      return error;
    }
  })();
  assert(emptyError);
  assert.match(emptyError.message, /empty sampler lookup-measured/);
  assert.match(emptyError.message, /\/tmp\/example\/evidence\/sampler-lookup-measured\.tsv/);
  assert.match(emptyError.message, /sampler_err=.*sampler-lookup-measured\.err/);
  assert.match(emptyError.message, /error_bytes=42/);

  assert.throws(
    () =>
      validateSamplerRows({
        name: 'lookup-measured',
        path: '/tmp/example/sampler-lookup-measured.tsv',
        rows: [['only', 'five', 'fields', 'here', 'x']],
        errorPath: '/tmp/example/sampler-lookup-measured.err',
        errorBytes: 0,
      }),
    /malformed sampler lookup-measured row 1 .* expected 6 columns, got 5/,
  );
  assert.throws(
    () =>
      validateSamplerRows({
        name: 'lookup-measured',
        path: '/tmp/example/sampler-lookup-measured.tsv',
        rows: [['ts', 'app', 'active', '', '', 'not-a-number']],
        errorPath: '/tmp/example/sampler-lookup-measured.err',
        errorBytes: 0,
      }),
    /invalid sampler lookup-measured row count/,
  );
});

test('quota capacity runner surfaces model failure stderr and failure.json deterministically', async (t) => {
  if (skipWithoutPostgresImage(t)) return;
  const out = mkdtempSync(join(tmpdir(), 'quota-capacity-model-failure-'));
  const bin = mkdtempSync(join(tmpdir(), 'quota-capacity-fake-node-'));
  try {
    const realNode = process.execPath.replaceAll("'", "'\\''");
    writeFileSync(
      join(bin, 'node'),
      `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    */model.mjs)
      printf '%s\n' 'simulated model failure: empty sampler lookup-measured' >&2
      exit 9
      ;;
  esac
done
exec '${realNode}' "$@"
`,
      { mode: 0o755 },
    );
    const result = await runCapacityAsync({
      QUOTA_CAPACITY_OUT: out,
      QUOTA_CAPACITY_FAIL_AT: '',
      PATH: `${bin}:${process.env.PATH}`,
    });
    assert.equal(result.status, 9, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stderr, /model failed to interpret container evidence \(exit 9\)/);
    assert.match(result.stderr, /simulated model failure: empty sampler lookup-measured/);
    assert.match(result.stderr, /Model failure evidence retained at:/);
    assert.match(
      readFileSync(join(out, 'model.stderr.log'), 'utf8'),
      /simulated model failure: empty sampler lookup-measured/,
    );
    const failure = JSON.parse(readFileSync(join(out, 'failure.json'), 'utf8'));
    assert.equal(failure.status, 'failed');
    assert.equal(failure.stage, 'model');
    assert.equal(failure.model_exit_code, 9);
    assert.equal(failure.model_stderr_log, 'model.stderr.log');
    assert.equal(failure.model_stdout_log, 'model.stdout.log');
    assert.match(failure.message, /model failed to interpret container evidence/);
    assert(existsSync(join(out, 'raw/PASS')));
    assert.equal(existsSync(join(out, 'summary.md')), false);
    assert.equal(existsSync(join(out, 'model.json')), false);
    assert.equal(existsSync(join(out, 'evidence.json')), false);
    const cleanup = JSON.parse(readFileSync(join(out, 'cleanup.json'), 'utf8'));
    assert.equal(cleanup.container_removed, true);
    assert.equal(cleanup.work_dir_removed, true);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});
