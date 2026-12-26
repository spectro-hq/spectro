import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const experiment = join(root, 'experiments/quota-capacity');
const runScript = join(experiment, 'run.sh');
const verifyScript = join(experiment, 'verify-capacity.sh');
const generator = readFileSync(join(experiment, 'generate-workload.mjs'), 'utf8');
const model = readFileSync(join(experiment, 'model.mjs'), 'utf8');
const runner = readFileSync(runScript, 'utf8');
const verifier = readFileSync(verifyScript, 'utf8');
const evidenceDir = join(experiment, 'evidence/2026-12-26-full');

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
});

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
  assert.match(verifier, /trap cleanup EXIT HUP INT TERM/);
  assert.match(verifier, /exit_code=%s/);
  assert.match(verifier, /failure=true/);
  assert.match(verifier, /inject_failure\(\)/);
  assert.match(verifier, /QUOTA_CAPACITY_FAIL_AT/);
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
    breakdown.identities +
      breakdown.links +
      breakdown.reservations +
      breakdown.attempts +
      breakdown.policy_state,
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
