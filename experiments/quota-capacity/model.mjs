import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { validateSamplerRows, validateStorageSnapshotOrder } from './model-validation.mjs';

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new Error(`missing value for --${name}`);
    args[name] = value;
    index += 1;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
for (const required of ['evidence-dir', 'workload-dir', 'host-meta', 'cleanup', 'out-dir']) {
  if (!args[required]) throw new Error(`missing required argument --${required}`);
}
const evidenceDir = args['evidence-dir'];
const workloadDir = args['workload-dir'];
const outDir = args['out-dir'];

function readText(path) {
  return readFileSync(path, 'utf8');
}

function readJson(path) {
  assert(existsSync(path), `missing evidence file: ${path}`);
  return JSON.parse(readText(path));
}

function readTsv(path) {
  const lines = readText(path)
    .split('\n')
    .filter((line) => line.length > 0);
  return lines.map((line) => line.split('\t'));
}

function parseKeyValues(path) {
  return Object.fromEntries(readTsv(path).map(([key, value]) => [key, value]));
}

function parseExpectations(path) {
  const result = {};
  for (const [name, value] of readTsv(path)) result[name] = JSON.parse(value);
  return result;
}

function parseCsv(path) {
  return readText(path)
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split(','));
}

function round(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, fraction) {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function stats(values) {
  assert(values.length > 0, 'latency sample set must not be empty');
  const sorted = [...values].toSorted((a, b) => a - b);
  const sum = sorted.reduce((total, value) => total + value, 0);
  const zeroCount = sorted.filter((value) => value === 0).length;
  return {
    count: sorted.length,
    min_us: sorted[0],
    mean_us: round(sum / sorted.length, 2),
    p50_us: percentile(sorted, 0.5),
    p95_us: percentile(sorted, 0.95),
    p99_us: percentile(sorted, 0.99),
    max_us: sorted[sorted.length - 1],
    zero_us_count: zeroCount,
    zero_us_fraction: round(zeroCount / sorted.length, 4),
  };
}

function groupStats(samples, keyFn) {
  const groups = new Map();
  for (const sample of samples) {
    const key = keyFn(sample);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sample.latency_us);
  }
  return Object.fromEntries(
    [...groups.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([key, values]) => [key, stats(values)]),
  );
}

function assertPbenchSummary(path, expectedTransactions) {
  const text = readText(path);
  const processed = text.match(/number of transactions actually processed: (\d+)\/(\d+)/);
  const failed = text.match(/number of failed transactions: (\d+)/);
  assert(processed, `${basename(path)}: missing processed transaction summary`);
  assert(failed, `${basename(path)}: missing failed transaction summary`);
  assert.equal(Number(processed[1]), expectedTransactions, `${basename(path)}: processed mismatch`);
  assert.equal(Number(processed[2]), expectedTransactions, `${basename(path)}: total mismatch`);
  assert.equal(Number(failed[1]), 0, `${basename(path)}: failed transactions`);
  return {
    processed: Number(processed[1]),
    total: Number(processed[2]),
    failed: Number(failed[1]),
    tps: Number(text.match(/tps = ([0-9.]+)/)?.[1] ?? NaN),
    latency_average_ms: Number(text.match(/latency average = ([0-9.]+) ms/)?.[1] ?? NaN),
  };
}

function readPgbenchRows(directory, label) {
  const prefix = `pgbench-${label}.`;
  const files = readdirSync(directory)
    .filter(
      (name) => name.startsWith(prefix) && !name.endsWith('.pgbench.txt') && !name.endsWith('.err'),
    )
    .toSorted();
  assert(files.length > 0, `no pgbench log files for ${label}`);
  const rows = [];
  for (const file of files) {
    const lines = readText(join(directory, file))
      .split('\n')
      .filter((line) => line.trim().length > 0);
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      assert.equal(fields.length, 6, `${file}: unexpected pgbench log line`);
      rows.push({
        client_id: Number(fields[0]),
        transaction_no: Number(fields[1]),
        latency_us: Number(fields[2]),
        script_no: Number(fields[3]),
        end_epoch_s: Number(fields[4]) + Number(fields[5]) / 1_000_000,
      });
    }
  }
  return rows;
}

const raw = readJson(join(evidenceDir, 'meta.json'));
const expectations = parseExpectations(join(evidenceDir, 'expectations.tsv'));
const hostMeta = readJson(args['host-meta']);
const cleanup = readJson(args['cleanup']);
assert(existsSync(join(evidenceDir, 'PASS')), 'container success marker missing');
assert.equal(raw.seed, hostMeta.seed);
assert.equal(raw.profile, hostMeta.profile);

const workloadMeta = readJson(join(workloadDir, 'meta.json'));
const workloadExpectations = parseExpectations(join(workloadDir, 'expectations.tsv'));
assert.deepEqual(
  workloadExpectations,
  expectations,
  'workload expectations differ from raw evidence',
);
for (const file of Object.keys(workloadMeta.files)) {
  if (file === 'meta.json') continue;
  const rawPath = join(evidenceDir, file);
  if (existsSync(rawPath)) {
    assert.equal(readText(rawPath).length > 0, true, `copied raw workload file is empty: ${file}`);
  }
}

const timingsRows = readTsv(join(evidenceDir, 'timings.tsv')).slice(1);
const timings = Object.fromEntries(
  timingsRows.map(([label, startMono, endMono, durationS, wall]) => {
    const [startWall, endWall] = wall.split('|');
    return [
      label,
      {
        label,
        start_mono: Number(startMono),
        end_mono: Number(endMono),
        duration_s: Number(durationS),
        start_wall_utc: startWall,
        end_wall_utc: endWall,
      },
    ];
  }),
);

const stateStorageBreakdown = readJson(join(evidenceDir, 'state-storage-breakdown.json'));
const operationsRows = readTsv(join(workloadDir, 'operations.tsv'));
const lookupsRows = readTsv(join(workloadDir, 'lookups.tsv'));
const operationsByClient = new Map();
for (const row of operationsRows) {
  const op = {
    client_id: Number(row[0]),
    seq: Number(row[1]),
    op_kind: row[2],
    request_id: Number(row[3]),
    target_request_id: Number(row[4]),
    now_ms: Number(row[5]),
    expected_status: row[6],
    is_warmup: row[7] === 'true',
    project: row[8],
    environment: row[9],
  };
  if (!operationsByClient.has(op.client_id)) operationsByClient.set(op.client_id, new Map());
  operationsByClient.get(op.client_id).set(op.seq, op);
}
const lookupsByClient = new Map();
for (const row of lookupsRows) {
  const lookup = {
    client_id: Number(row[0]),
    seq: Number(row[1]),
    source_request_id: Number(row[2]),
    is_warmup: row[3] === 'true',
    project: row[4],
    environment: row[5],
  };
  if (!lookupsByClient.has(lookup.client_id)) lookupsByClient.set(lookup.client_id, new Map());
  lookupsByClient.get(lookup.client_id).set(lookup.seq, lookup);
}

const outcomes = new Map();
for (const row of parseCsv(join(evidenceDir, 'outcomes.csv'))) {
  assert.equal(row.length, 10, 'unexpected outcomes.csv row');
  const outcome = {
    client_id: Number(row[0]),
    seq: Number(row[1]),
    op_kind: row[2],
    request_id: Number(row[3]),
    project: row[4],
    environment: row[5],
    expected_status: row[6],
    actual_status: row[7],
    op_now_ms: Number(row[8]),
    duration_us: Number(row[9]),
  };
  assert.equal(outcome.expected_status, outcome.actual_status, 'outcome status mismatch');
  outcomes.set(`${outcome.client_id}:${outcome.seq}`, outcome);
}
assert.equal(outcomes.size, expectations.admission.total_ops, 'outcome count mismatch');

const clients = expectations.admission.clients;
const admissionWarmupPerClient = expectations.admission.warmup_ops_per_client;
const admissionMeasuredPerClient = expectations.admission.ops_per_client - admissionWarmupPerClient;
const admissionSummary = {
  warmup: assertPbenchSummary(
    join(evidenceDir, 'admission-warmup.pgbench.txt'),
    clients * admissionWarmupPerClient,
  ),
  measured: assertPbenchSummary(
    join(evidenceDir, 'admission-measured.pgbench.txt'),
    clients * admissionMeasuredPerClient,
  ),
};
const admissionWarmupRows = readPgbenchRows(evidenceDir, 'admission-warmup');
assert.equal(admissionWarmupRows.length, clients * admissionWarmupPerClient);

const admissionSamples = [];
for (const row of readPgbenchRows(evidenceDir, 'admission-measured')) {
  const seq = admissionWarmupPerClient + row.transaction_no - 1;
  const op = operationsByClient.get(row.client_id)?.get(seq);
  assert(op, `missing admission operation for client ${row.client_id} seq ${seq}`);
  assert.equal(op.is_warmup, false);
  const outcome = outcomes.get(`${row.client_id}:${seq}`);
  assert(outcome, `missing outcome for client ${row.client_id} seq ${seq}`);
  assert.equal(outcome.op_kind, op.op_kind);
  admissionSamples.push({
    client_id: row.client_id,
    seq,
    op_kind: op.op_kind,
    project: op.project,
    environment: op.environment,
    latency_us: row.latency_us,
    server_internal_us: outcome.duration_us,
  });
}
assert.equal(
  admissionSamples.length,
  expectations.admission.measured_total,
  'admission measured sample count mismatch',
);

const lookupWarmupPerClient = expectations.lookup.warmup_ops_per_client;
const lookupMeasuredPerClient = expectations.lookup.ops_per_client - lookupWarmupPerClient;
const lookupSummary = {
  warmup: assertPbenchSummary(
    join(evidenceDir, 'lookup-warmup.pgbench.txt'),
    clients * lookupWarmupPerClient,
  ),
  measured: assertPbenchSummary(
    join(evidenceDir, 'lookup-measured.pgbench.txt'),
    clients * lookupMeasuredPerClient,
  ),
};
assert.equal(readPgbenchRows(evidenceDir, 'lookup-warmup').length, clients * lookupWarmupPerClient);

const lookupSamples = [];
for (const row of readPgbenchRows(evidenceDir, 'lookup-measured')) {
  const seq = lookupWarmupPerClient + row.transaction_no - 1;
  const lookup = lookupsByClient.get(row.client_id)?.get(seq);
  assert(lookup, `missing lookup operation for client ${row.client_id} seq ${seq}`);
  assert.equal(lookup.is_warmup, false);
  lookupSamples.push({
    client_id: row.client_id,
    seq,
    project: lookup.project,
    environment: lookup.environment,
    latency_us: row.latency_us,
  });
}
assert.equal(
  lookupSamples.length,
  expectations.lookup.measured_total,
  'lookup sample count mismatch',
);

const latency = {
  method: {
    clock: 'pgbench client transaction latency over Unix socket (microseconds)',
    percentile: 'nearest-rank: sorted[ceil(p*n)-1]',
    zero_us_note:
      'pgbench logs integer-microsecond transaction latency; fast samples can round to 0 us at the clock-resolution floor. Zero samples are retained as valid lower-bound observations; min/mean can be slightly understated and sub-millisecond percentiles are resolution-limited. They are wall-clock local-socket measurements, not CPU time.',
    admission_internal_clock:
      'capacity.outcomes duration_us around quota.admit/finish_attempt only',
    concurrency: { clients, threads: 2 },
    warmup: {
      admission_ops: clients * admissionWarmupPerClient,
      lookup_ops: clients * lookupWarmupPerClient,
    },
  },
  admission: {
    ...admissionSummary,
    sample_size: admissionSamples.length,
    warmup_ops: clients * admissionWarmupPerClient,
    measured_duration_s: timings.admission_measured?.duration_s ?? null,
    warmup_duration_s: timings.admission_warmup?.duration_s ?? null,
    throughput_measured_per_s:
      timings.admission_measured?.duration_s > 0
        ? round(admissionSamples.length / timings.admission_measured.duration_s, 3)
        : null,
    latency_overall: stats(admissionSamples.map((sample) => sample.latency_us)),
    latency_by_op_kind: groupStats(admissionSamples, (sample) => sample.op_kind),
    latency_by_project: groupStats(admissionSamples, (sample) => sample.project),
    server_internal_overall: stats(admissionSamples.map((sample) => sample.server_internal_us)),
  },
  lookup: {
    ...lookupSummary,
    sample_size: lookupSamples.length,
    warmup_ops: clients * lookupWarmupPerClient,
    measured_duration_s: timings.lookup_measured?.duration_s ?? null,
    warmup_duration_s: timings.lookup_warmup?.duration_s ?? null,
    throughput_measured_per_s:
      timings.lookup_measured?.duration_s > 0
        ? round(lookupSamples.length / timings.lookup_measured.duration_s, 3)
        : null,
    latency_overall: stats(lookupSamples.map((sample) => sample.latency_us)),
    latency_by_project: groupStats(lookupSamples, (sample) => sample.project),
  },
};

function parseSampler(name) {
  const path = join(evidenceDir, `sampler-${name}.tsv`);
  const errorPath = join(evidenceDir, `sampler-${name}.err`);
  const errorBytes = existsSync(errorPath) ? readText(errorPath).length : 0;
  assert(existsSync(path), `missing sampler ${name}: ${path} (sampler_err=${errorPath})`);
  const rows = readTsv(path);
  validateSamplerRows({ name, path, rows, errorPath, errorBytes });
  const byTimestamp = new Map();
  for (const [timestamp, app, state, waitType, waitEvent, countText] of rows) {
    const count = Number(countText);
    if (!byTimestamp.has(timestamp)) {
      byTimestamp.set(timestamp, {
        active: 0,
        total: 0,
        lock_waiters: 0,
        lwlock_waiters: 0,
        wait_events: {},
      });
    }
    const entry = byTimestamp.get(timestamp);
    if (app !== 'quota_capacity_pgbench') continue;
    entry.total += count;
    if (state === 'active') entry.active += count;
    if (waitType === 'Lock') {
      entry.lock_waiters += count;
      const key = `${waitType}:${waitEvent || '<none>'}`;
      entry.wait_events[key] = (entry.wait_events[key] ?? 0) + count;
    }
    if (waitType === 'LWLock') {
      entry.lwlock_waiters += count;
      const key = `${waitType}:${waitEvent || '<none>'}`;
      entry.wait_events[key] = (entry.wait_events[key] ?? 0) + count;
    }
  }
  const samples = [...byTimestamp.values()];
  const waitEventTotals = {};
  for (const sample of samples) {
    for (const [key, value] of Object.entries(sample.wait_events)) {
      waitEventTotals[key] = (waitEventTotals[key] ?? 0) + value;
    }
  }
  return {
    sample_count: samples.length,
    samples_with_active_clients: samples.filter((sample) => sample.active > 0).length,
    max_active_pgbench_sessions: Math.max(...samples.map((sample) => sample.active)),
    max_pgbench_backends: Math.max(...samples.map((sample) => sample.total)),
    samples_with_lock_waiters: samples.filter((sample) => sample.lock_waiters > 0).length,
    max_lock_waiters: Math.max(...samples.map((sample) => sample.lock_waiters)),
    samples_with_lwlock_waiters: samples.filter((sample) => sample.lwlock_waiters > 0).length,
    max_lwlock_waiters: Math.max(...samples.map((sample) => sample.lwlock_waiters)),
    wait_event_observations: waitEventTotals,
    sampler_error_bytes: errorBytes,
  };
}

const tableGroups = {
  identities: ['event_index'],
  links: ['event_links'],
  reservations: ['cycles', 'submissions'],
  attempts: ['attempts'],
  policy_state: [
    'write_keys',
    'policies',
    'project_usage',
    'rate_buckets',
    'scope_recovery',
    'retention_state',
    'retired_scopes',
  ],
  event_store: ['event_store'],
};

function parseStorageSnapshot(label) {
  const snapshot = readJson(join(evidenceDir, `storage-${label}.json`));
  const tables = {};
  for (const relation of snapshot.relations) {
    tables[relation.name] = {
      heap_bytes: Number(relation.heap_bytes),
      table_bytes: Number(relation.table_bytes),
      index_bytes: Number(relation.index_bytes),
      total_bytes: Number(relation.total_bytes),
      live_tuples: Number(relation.live_tuples),
      dead_tuples: Number(relation.dead_tuples),
      mod_since_analyze: Number(relation.mod_since_analyze),
      seq_scan: Number(relation.seq_scan),
      idx_scan: Number(relation.idx_scan),
      last_vacuum: relation.last_vacuum,
      last_autovacuum: relation.last_autovacuum,
      last_analyze: relation.last_analyze,
      last_autoanalyze: relation.last_autoanalyze,
    };
  }
  const groups = {};
  for (const [group, names] of Object.entries(tableGroups)) {
    const members = {};
    let tableBytes = 0;
    let indexBytes = 0;
    let totalBytes = 0;
    for (const name of names) {
      assert(tables[name], `${label}: missing table ${name}`);
      members[name] = tables[name];
      tableBytes += tables[name].table_bytes;
      indexBytes += tables[name].index_bytes;
      totalBytes += tables[name].total_bytes;
    }
    groups[group] = {
      tables: names,
      table_bytes: tableBytes,
      index_bytes: indexBytes,
      total_bytes: totalBytes,
      members,
    };
  }
  const totalBytes = Object.values(tables).reduce((sum, table) => sum + table.total_bytes, 0);
  const groupTotal = Object.values(groups).reduce((sum, group) => sum + group.total_bytes, 0);
  assert.equal(groupTotal, totalBytes, `${label}: table groups must cover all quota tables`);
  return {
    label,
    captured_at: snapshot.captured_at,
    server_version: snapshot.server_version,
    database_size_bytes: Number(snapshot.database_size_bytes),
    wal_dir_bytes: Number(snapshot.wal_dir_bytes),
    settings: snapshot.settings,
    row_counts: snapshot.row_counts,
    quota_schema_total_bytes: totalBytes,
    quota_schema_table_bytes: Object.values(tables).reduce(
      (sum, table) => sum + table.table_bytes,
      0,
    ),
    quota_schema_index_bytes: Object.values(tables).reduce(
      (sum, table) => sum + table.index_bytes,
      0,
    ),
    tables,
    groups,
    indexes: snapshot.indexes,
    pg_stat_database: snapshot.pg_stat_database,
    pg_stat_wal: snapshot.pg_stat_wal,
    pg_stat_checkpointer: snapshot.pg_stat_checkpointer,
    pg_stat_bgwriter: snapshot.pg_stat_bgwriter,
  };
}

const storageLabels = [
  'after-load',
  'after-lookup',
  'after-churn',
  'after-vacuum',
  'after-vacuum-full',
  'after-backup',
  'restored-target',
];
const storage = Object.fromEntries(
  storageLabels.map((label) => [label, parseStorageSnapshot(label)]),
);
function storageComparisonShape(snapshot) {
  return {
    row_counts: snapshot.row_counts,
    tables: Object.fromEntries(
      Object.entries(snapshot.tables).map(([name, table]) => [
        name,
        {
          heap_bytes: table.heap_bytes,
          table_bytes: table.table_bytes,
          index_bytes: table.index_bytes,
          total_bytes: table.total_bytes,
        },
      ]),
    ),
    groups: Object.fromEntries(
      Object.entries(snapshot.groups).map(([group, value]) => [
        group,
        {
          table_bytes: value.table_bytes,
          index_bytes: value.index_bytes,
          total_bytes: value.total_bytes,
        },
      ]),
    ),
  };
}
assert.deepEqual(
  storageComparisonShape(storage['after-lookup']),
  storageComparisonShape(storage['after-load']),
  'after-load and after-lookup storage snapshots differ',
);

function parseWalSnapshot(name, prefix = 'wal') {
  return readJson(join(evidenceDir, `${prefix}-${name}.json`));
}

const walSnapshots = {};
for (const name of [
  'before-admission-warmup',
  'after-admission-warmup',
  'after-admission-measured',
  'after-load-storage',
  'before-lookup-warmup',
  'after-lookup-warmup',
  'after-lookup-measured',
  'before-churn',
  'after-churn',
  'before-vacuum',
  'after-vacuum',
  'before-vacuum-full',
  'after-vacuum-full',
  'before-backup',
  'after-backup',
]) {
  walSnapshots[name] = parseWalSnapshot(name);
}
const targetWalSnapshots = {
  before_restore: parseWalSnapshot('before-restore', 'target-wal'),
  after_restore: parseWalSnapshot('after-restore', 'target-wal'),
};

const storageSnapshotOrder = {
  ...validateStorageSnapshotOrder({
    afterAdmissionMeasuredCapturedAt: walSnapshots['after-admission-measured'].captured_at,
    afterLoadCapturedAt: storage['after-load'].captured_at,
    afterLoadStorageBoundaryCapturedAt: walSnapshots['after-load-storage'].captured_at,
    beforeLookupWarmupCapturedAt: walSnapshots['before-lookup-warmup'].captured_at,
    afterLookupMeasuredCapturedAt: walSnapshots['after-lookup-measured'].captured_at,
    afterLookupCapturedAt: storage['after-lookup'].captured_at,
  }),
  shapes_equal: true,
};

function walInterval(label, from, to, durationLabel = label) {
  const delta = (key) => Number(to.pg_stat_wal[key]) - Number(from.pg_stat_wal[key]);
  const dbDelta = (key) =>
    Number(to.pg_stat_database[key] ?? 0) - Number(from.pg_stat_database[key] ?? 0);
  const lsnDelta = Number(BigInt(to.lsn_offset_bytes) - BigInt(from.lsn_offset_bytes));
  const duration = timings[durationLabel]?.duration_s ?? null;
  const walBytes = delta('wal_bytes');
  return {
    label,
    from_captured_at: from.captured_at,
    to_captured_at: to.captured_at,
    duration_s: duration,
    wal_bytes: walBytes,
    wal_lsn_bytes: lsnDelta,
    wal_lsn_minus_stat_bytes: lsnDelta - walBytes,
    wal_records: delta('wal_records'),
    wal_fpi: delta('wal_fpi'),
    wal_bytes_per_s: duration > 0 ? round(walBytes / duration, 1) : null,
    wal_lsn_bytes_per_s: duration > 0 ? round(lsnDelta / duration, 1) : null,
    database_deltas: {
      xact_commit: dbDelta('xact_commit'),
      xact_rollback: dbDelta('xact_rollback'),
      deadlocks: dbDelta('deadlocks'),
      temp_files: dbDelta('temp_files'),
      temp_bytes: dbDelta('temp_bytes'),
      sessions: dbDelta('sessions'),
      blks_read: dbDelta('blks_read'),
      blks_hit: dbDelta('blks_hit'),
      tup_inserted: dbDelta('tup_inserted'),
      tup_updated: dbDelta('tup_updated'),
      tup_deleted: dbDelta('tup_deleted'),
    },
  };
}

function intervalFromSnapshots(label, fromName, toName, durationLabel = label) {
  return walInterval(label, walSnapshots[fromName], walSnapshots[toName], durationLabel);
}

function recomputeIntervalRates(interval) {
  interval.wal_bytes_per_s =
    interval.duration_s > 0 ? round(interval.wal_bytes / interval.duration_s, 1) : null;
  interval.wal_lsn_bytes_per_s =
    interval.duration_s > 0 ? round(interval.wal_lsn_bytes / interval.duration_s, 1) : null;
}

const admissionWarmupInterval = intervalFromSnapshots(
  'admission_warmup',
  'before-admission-warmup',
  'after-admission-warmup',
);
const admissionMeasuredInterval = intervalFromSnapshots(
  'admission_measured',
  'after-admission-warmup',
  'after-admission-measured',
);
const admissionTotalInterval = intervalFromSnapshots(
  'admission_total',
  'before-admission-warmup',
  'after-admission-measured',
  'admission_measured',
);
admissionTotalInterval.duration_s = round(
  (timings.admission_warmup?.duration_s ?? 0) + (timings.admission_measured?.duration_s ?? 0),
  3,
);
recomputeIntervalRates(admissionTotalInterval);

const storageAfterLoadInspectionInterval = intervalFromSnapshots(
  'storage_after_load_inspection',
  'after-admission-measured',
  'after-load-storage',
);
const analyzeBeforeLookupInterval = intervalFromSnapshots(
  'analyze_before_lookup',
  'after-load-storage',
  'before-lookup-warmup',
);
const lookupWarmupInterval = intervalFromSnapshots(
  'lookup_warmup',
  'before-lookup-warmup',
  'after-lookup-warmup',
);
const lookupMeasuredInterval = intervalFromSnapshots(
  'lookup_measured',
  'after-lookup-warmup',
  'after-lookup-measured',
);
const lookupTotalInterval = intervalFromSnapshots(
  'lookup_total',
  'before-lookup-warmup',
  'after-lookup-measured',
  'lookup_measured',
);
lookupTotalInterval.duration_s = round(
  (timings.lookup_warmup?.duration_s ?? 0) + (timings.lookup_measured?.duration_s ?? 0),
  3,
);
recomputeIntervalRates(lookupTotalInterval);

const verificationOverheadInterval = intervalFromSnapshots(
  'verification_overhead',
  'after-lookup-measured',
  'before-churn',
);
const churnInterval = intervalFromSnapshots('churn', 'before-churn', 'after-churn');
const vacuumAnalyzeInterval = intervalFromSnapshots(
  'vacuum_analyze',
  'before-vacuum',
  'after-vacuum',
);
const vacuumFullInterval = intervalFromSnapshots(
  'vacuum_full',
  'before-vacuum-full',
  'after-vacuum-full',
);
const backupDumpInterval = intervalFromSnapshots('backup_dump', 'before-backup', 'after-backup');
const targetRestoreInterval = walInterval(
  'target_restore',
  targetWalSnapshots.before_restore,
  targetWalSnapshots.after_restore,
  'restore_parallel',
);

const sourceWorkloadIntervals = [
  admissionWarmupInterval,
  admissionMeasuredInterval,
  storageAfterLoadInspectionInterval,
  analyzeBeforeLookupInterval,
  lookupWarmupInterval,
  lookupMeasuredInterval,
  verificationOverheadInterval,
  churnInterval,
  vacuumAnalyzeInterval,
  vacuumFullInterval,
  backupDumpInterval,
];
const sourceTotalLsnAdvance = Number(
  BigInt(walSnapshots['after-backup'].lsn_offset_bytes) -
    BigInt(walSnapshots['before-admission-warmup'].lsn_offset_bytes),
);
const attributedSourceLsnAdvance = sourceWorkloadIntervals.reduce(
  (sum, interval) => sum + interval.wal_lsn_bytes,
  0,
);
const wal = {
  source_total_lsn_advance_bytes: sourceTotalLsnAdvance,
  attributed_source_lsn_advance_bytes: attributedSourceLsnAdvance,
  unattributed_source_gap_bytes: sourceTotalLsnAdvance - attributedSourceLsnAdvance,
  caveats: [
    'pg_stat_wal is cluster-wide; each measurement ran in a fresh single-database cluster with no other workload, but includes background checkpointer, autovacuum, hint-bit, and catalog activity.',
    'Intervals are bounded by snapshot statements, so small boundary effects are possible; both pg_stat_wal.wal_bytes and pg_current_wal_lsn() offsets are reported.',
    'Harness progress/outcome tables are UNLOGGED and excluded from quota backup, so they contribute no row WAL; lookup progress updates still emit small transaction commit WAL.',
    'pg_stat_wal counters are flushed asynchronously and can lag short intervals; the LSN advance is the primary WAL-generated measure and pg_stat_wal bytes are reported alongside for comparison.',
    'Exact row-count storage snapshots scan every table and can set hint bits; post-load inspection is attributed to storage_after_load_inspection and post-lookup inspection/verification to verification_overhead rather than to measured workload intervals.',
    'WAL archiving, replication slots, synchronous standbys, and production traffic are not present; these totals are not production WAL budgets.',
    'The restore target is a second fresh initdb cluster in the same container and same host, not an independent failure domain.',
  ],
  intervals: [
    admissionWarmupInterval,
    admissionMeasuredInterval,
    admissionTotalInterval,
    storageAfterLoadInspectionInterval,
    analyzeBeforeLookupInterval,
    lookupWarmupInterval,
    lookupMeasuredInterval,
    lookupTotalInterval,
    verificationOverheadInterval,
    churnInterval,
    vacuumAnalyzeInterval,
    vacuumFullInterval,
    backupDumpInterval,
    targetRestoreInterval,
  ],
};

for (const interval of wal.intervals) {
  const expectedLsnRate =
    interval.duration_s > 0 ? round(interval.wal_lsn_bytes / interval.duration_s, 1) : null;
  const expectedStatRate =
    interval.duration_s > 0 ? round(interval.wal_bytes / interval.duration_s, 1) : null;
  assert.equal(
    interval.wal_lsn_bytes_per_s,
    expectedLsnRate,
    `${interval.label}: wal_lsn_bytes_per_s must match duration`,
  );
  assert.equal(
    interval.wal_bytes_per_s,
    expectedStatRate,
    `${interval.label}: wal_bytes_per_s must match duration`,
  );
}
const admissionTotal = wal.intervals.find((interval) => interval.label === 'admission_total');
const lookupTotal = wal.intervals.find((interval) => interval.label === 'lookup_total');
assert(admissionTotal && lookupTotal, 'missing combined WAL intervals');

const backupBytes = Number(readText(join(evidenceDir, 'backup-size.txt')).trim());
const backupSha256 = readText(join(evidenceDir, 'backup-sha256.txt')).trim().split(/\s+/)[0];
const backupStat = readText(join(evidenceDir, 'backup-stat.txt')).trim();
const [backupMode, backupOwner, backupGroup, backupStatBytes] = backupStat.split(/\s+/);
const backupToc = readText(join(evidenceDir, 'backup-toc.txt'));
const tocLines = backupToc.split('\n').filter((line) => line.trim().length > 0);
const tocHasCapacitySchema = tocLines.some((line) =>
  /(^|[[:space:]])capacity([[:space:].]|$)/.test(line.replace(/capacity_runner/g, 'runner')),
);
assert.equal(tocHasCapacitySchema, false, 'backup TOC unexpectedly contains capacity schema');

const restoreSamplerRows = readTsv(join(evidenceDir, 'restore-storage-sampler.tsv')).map((row) => {
  assert.equal(row.length, 7, 'unexpected restore storage sampler row');
  return {
    mono: Number(row[0]),
    source_kb: Number(row[1]),
    target_kb: Number(row[2]),
    backup_kb: Number(row[3]),
    scratch_kb: Number(row[4]),
    total_kb: Number(row[5]),
    tmpfs_used_kb: Number(row[6]),
  };
});
assert(restoreSamplerRows.length > 0, 'restore storage sampler captured no samples');
const peakRestoreSample = restoreSamplerRows.reduce((best, row) =>
  row.total_kb > best.total_kb ? row : best,
);
const sourceFinalState = readJson(join(evidenceDir, 'source-final-state.json'));
const restoredState = readJson(join(evidenceDir, 'restored-state.json'));
const manifestSource = readText(join(evidenceDir, 'manifest-source.sha256')).trim();
const manifestRestored = readText(join(evidenceDir, 'manifest-restored.sha256')).trim();
assert.equal(manifestSource, manifestRestored, 'manifest hash mismatch after restore');
assert.deepEqual(sourceFinalState, restoredState, 'restored state summary mismatch');
const backupDiskUsage = parseKeyValues(join(evidenceDir, 'backup-disk-usage.tsv'));
const restoreFinalDiskUsage = parseKeyValues(join(evidenceDir, 'restore-final-disk-usage.tsv'));
const restoredStorage = storage['restored-target'];
const sourceFinalStorage = storage['after-backup'];
const restoreScratchPeakBytes = Math.max(...restoreSamplerRows.map((row) => row.scratch_kb)) * 1024;
const backupRestore = {
  backup: {
    format: 'pg_dump -Fc -n quota',
    archive_bytes: backupBytes,
    sha256: backupSha256,
    file_mode: backupMode,
    owner: `${backupOwner}:${backupGroup}`,
    stat_bytes: Number(backupStatBytes),
    toc_line_count: tocLines.length,
    toc_contains_capacity_schema: tocHasCapacitySchema,
    disk_usage_kb: Object.fromEntries(
      Object.entries(backupDiskUsage).map(([key, value]) => [key, Number(value)]),
    ),
    archive_to_quota_schema_ratio: round(
      backupBytes / sourceFinalStorage.quota_schema_total_bytes,
      4,
    ),
    temp_file_delta: backupDumpInterval.database_deltas.temp_files,
    temp_bytes_delta: backupDumpInterval.database_deltas.temp_bytes,
  },
  restore: {
    method: 'pg_restore --exit-on-error -j 2 into a fresh initdb cluster in the same container',
    duration_s: timings.restore_parallel?.duration_s ?? null,
    sampler_sample_count: restoreSamplerRows.length,
    peak_combined_kb: peakRestoreSample.total_kb,
    peak_combined_bytes: peakRestoreSample.total_kb * 1024,
    peak_components_kb: {
      source_pgdata: peakRestoreSample.source_kb,
      target_pgdata: peakRestoreSample.target_kb,
      backup_archive: peakRestoreSample.backup_kb,
      restore_scratch: peakRestoreSample.scratch_kb,
      tmpfs_used: peakRestoreSample.tmpfs_used_kb,
    },
    final_components_kb: Object.fromEntries(
      Object.entries(restoreFinalDiskUsage).map(([key, value]) => [key, Number(value)]),
    ),
    scratch_space: {
      final_scratch_kb: Number(restoreFinalDiskUsage.final_scratch_kb ?? 0),
      peak_scratch_kb: Math.max(...restoreSamplerRows.map((row) => row.scratch_kb)),
    },
    restored_quota_schema_bytes: restoredStorage.quota_schema_total_bytes,
    restored_database_size_bytes: restoredStorage.database_size_bytes,
    restored_to_source_quota_schema_ratio: round(
      restoredStorage.quota_schema_total_bytes / sourceFinalStorage.quota_schema_total_bytes,
      4,
    ),
    restored_to_source_database_size_ratio: round(
      restoredStorage.database_size_bytes / sourceFinalStorage.database_size_bytes,
      4,
    ),
    measured_quota_archive_restore_target_bytes:
      sourceFinalStorage.quota_schema_total_bytes +
      backupBytes +
      restoredStorage.quota_schema_total_bytes +
      restoreScratchPeakBytes,
    target_wal_dir_bytes: restoredStorage.wal_dir_bytes,
    target_restore_wal: targetRestoreInterval,
    manifest_source_sha256: manifestSource,
    manifest_restored_sha256: manifestRestored,
    manifest_equal: manifestSource === manifestRestored,
    state_summary_equal: true,
    restored_state_summary: restoredState,
  },
};

const sampler = {
  admission_measured: parseSampler('admission-measured'),
  lookup_measured: parseSampler('lookup-measured'),
};
for (const phase of ['admission_measured', 'lookup_measured']) {
  sampler[phase].max_connections = Number(storage['after-load'].settings.max_connections);
  sampler[phase].connection_utilization =
    sampler[phase].max_connections > 0
      ? round(sampler[phase].max_active_pgbench_sessions / sampler[phase].max_connections, 4)
      : null;
  sampler[phase].connection_saturated =
    sampler[phase].max_active_pgbench_sessions >= sampler[phase].max_connections;
}

const totalsExpected = expectations.totals;
const finalStorage = storage['after-vacuum-full'];
const finalGroups = finalStorage.groups;
const finalSourcePgdataBytes = Number(restoreFinalDiskUsage.final_source_data_kb ?? 0) * 1024;
const finalTargetPgdataBytes = Number(restoreFinalDiskUsage.final_target_data_kb ?? 0) * 1024;
const sourceFixedOverheadBytes = Math.max(
  0,
  finalSourcePgdataBytes - finalStorage.quota_schema_total_bytes,
);
const targetFixedOverheadBytes = Math.max(
  0,
  finalTargetPgdataBytes - restoredStorage.quota_schema_total_bytes,
);
const measured = {
  identities: totalsExpected.identities_total,
  links: totalsExpected.links_total,
  cycles: totalsExpected.cycles_total,
  attempts: totalsExpected.attempts_total,
  submissions: totalsExpected.submissions,
  charged_events: totalsExpected.usage_events,
  charged_bytes: totalsExpected.usage_bytes,
  quota_schema_bytes: finalStorage.quota_schema_total_bytes,
  quota_schema_table_bytes: finalStorage.quota_schema_table_bytes,
  quota_schema_index_bytes: finalStorage.quota_schema_index_bytes,
  database_size_bytes: finalStorage.database_size_bytes,
  source_pgdata_bytes: finalSourcePgdataBytes,
  target_pgdata_bytes: finalTargetPgdataBytes,
  source_fixed_overhead_bytes: sourceFixedOverheadBytes,
  target_fixed_overhead_bytes: targetFixedOverheadBytes,
  backup_archive_bytes: backupRestore.backup.archive_bytes,
  restore_peak_combined_bytes: backupRestore.restore.peak_combined_bytes,
  restore_scratch_peak_bytes: restoreScratchPeakBytes,
  restore_target_quota_schema_bytes: restoredStorage.quota_schema_total_bytes,
  admission_total_wal_bytes: admissionTotalInterval.wal_lsn_bytes,
  admission_total_pg_stat_wal_bytes: admissionTotalInterval.wal_bytes,
  analyze_before_lookup_wal_bytes: analyzeBeforeLookupInterval.wal_lsn_bytes,
  churn_wal_bytes: churnInterval.wal_lsn_bytes,
  vacuum_analyze_wal_bytes: vacuumAnalyzeInterval.wal_lsn_bytes,
  vacuum_full_wal_bytes: vacuumFullInterval.wal_lsn_bytes,
};

const recurringBytesMeasured =
  finalGroups.identities.total_bytes +
  finalGroups.links.total_bytes +
  finalGroups.reservations.total_bytes +
  finalGroups.attempts.total_bytes;
const policyStateBytes = finalGroups.policy_state.total_bytes;
assert.equal(
  recurringBytesMeasured + policyStateBytes + finalGroups.event_store.total_bytes,
  finalStorage.quota_schema_total_bytes,
);
const perRowBytes = {
  identities: round(finalGroups.identities.total_bytes / measured.identities, 3),
  links: round(finalGroups.links.total_bytes / measured.links, 3),
  cycles: round(finalGroups.reservations.members.cycles.total_bytes / measured.cycles, 3),
  submissions: round(
    finalGroups.reservations.members.submissions.total_bytes / measured.submissions,
    3,
  ),
  attempts: round(finalGroups.attempts.total_bytes / measured.attempts, 3),
  policy_state_fixed: policyStateBytes,
  event_store_fixed: finalGroups.event_store.total_bytes,
};
const linkRatio = measured.links / measured.identities;
const cycleRatio = measured.cycles / measured.identities;
const submissionRatio = measured.submissions / measured.identities;
const attemptRatio = measured.attempts / measured.identities;

function buildScenario(label, identityCount, measuredDirect = null) {
  if (measuredDirect) {
    return { label, basis: 'measured workload', ...measuredDirect };
  }
  const links = Math.round(identityCount * linkRatio);
  const cycles = Math.round(identityCount * cycleRatio);
  const submissions = Math.round(identityCount * submissionRatio);
  const attempts = Math.round(identityCount * attemptRatio);
  const identitiesBytes = identityCount * perRowBytes.identities;
  const linksBytes = links * perRowBytes.links;
  const cyclesBytes = cycles * perRowBytes.cycles;
  const submissionsBytes = submissions * perRowBytes.submissions;
  const attemptsBytes = attempts * perRowBytes.attempts;
  const breakdownBytes = {
    identities: Math.round(identitiesBytes),
    links: Math.round(linksBytes),
    reservations: Math.round(cyclesBytes + submissionsBytes),
    attempts: Math.round(attemptsBytes),
    policy_state: policyStateBytes,
    event_store: finalGroups.event_store.total_bytes,
  };
  const ledgerBytes = Object.values(breakdownBytes).reduce((sum, value) => sum + value, 0);
  const walPerIdentity = measured.admission_total_wal_bytes / measured.identities;
  const backupPerSchemaByte = measured.backup_archive_bytes / measured.quota_schema_bytes;
  const restoredSchemaRatio =
    measured.restore_target_quota_schema_bytes / measured.quota_schema_bytes;
  const targetQuotaSchemaBytes = ledgerBytes * restoredSchemaRatio;
  const backupArchiveBytes = ledgerBytes * backupPerSchemaByte;
  const restoreSourcePgdataBytes = measured.source_fixed_overhead_bytes + ledgerBytes;
  const restoreTargetPgdataBytes = measured.target_fixed_overhead_bytes + targetQuotaSchemaBytes;
  const restorePeakCombinedBytes =
    restoreSourcePgdataBytes +
    restoreTargetPgdataBytes +
    backupArchiveBytes +
    measured.restore_scratch_peak_bytes;
  return {
    label,
    basis: 'arithmetic extrapolation from measured per-row rates',
    identities: identityCount,
    links,
    cycles,
    submissions,
    attempts,
    ledger_bytes: ledgerBytes,
    breakdown_bytes: breakdownBytes,
    wal_bytes: Math.round(identityCount * walPerIdentity),
    backup_archive_bytes: Math.round(backupArchiveBytes),
    restore_target_quota_schema_bytes: Math.round(targetQuotaSchemaBytes),
    restore_peak_combined_bytes: Math.round(restorePeakCombinedBytes),
    fixed_policy_state_bytes_assumption:
      'Policy/bucket/scope state and the empty event_store placeholder are treated as one fixed copy each; extra monthly project_usage rows are not separately measured.',
    restore_peak_assumption:
      'Source/target PGDATA retain measured fixed initdb/catalog/WAL overhead once; quota schema and archive scale with ledger bytes; scratch stays at measured peak.',
  };
}

const oneMonthActual = buildScenario('measured_workload_month_actual', measured.identities, {
  identities: measured.identities,
  links: measured.links,
  cycles: measured.cycles,
  submissions: measured.submissions,
  attempts: measured.attempts,
  ledger_bytes: measured.quota_schema_bytes,
  breakdown_bytes: {
    identities: finalGroups.identities.total_bytes,
    links: finalGroups.links.total_bytes,
    reservations: finalGroups.reservations.total_bytes,
    attempts: finalGroups.attempts.total_bytes,
    policy_state: policyStateBytes,
    event_store: finalGroups.event_store.total_bytes,
  },
  wal_bytes: measured.admission_total_wal_bytes,
  backup_archive_bytes: measured.backup_archive_bytes,
  restore_target_quota_schema_bytes: measured.restore_target_quota_schema_bytes,
  restore_peak_combined_bytes: measured.restore_peak_combined_bytes,
  source_pgdata_bytes: measured.source_pgdata_bytes,
  target_pgdata_bytes: measured.target_pgdata_bytes,
});
const scenarios = {
  one_month_actual: oneMonthActual,
  twelve_month_x12: buildScenario('twelve_month_x12', measured.identities * 12),
  one_month_100k: buildScenario('one_month_100k', 100_000),
  twelve_month_100k: buildScenario('twelve_month_100k', 1_200_000),
};
for (const [scenarioName, scenario] of Object.entries(scenarios)) {
  const breakdownSum = Object.values(scenario.breakdown_bytes).reduce(
    (sum, value) => sum + value,
    0,
  );
  assert.equal(
    breakdownSum,
    scenario.ledger_bytes,
    `${scenarioName}: breakdown_bytes must sum to ledger_bytes`,
  );
}
assert.equal(
  scenarios.one_month_actual.breakdown_bytes.event_store,
  finalGroups.event_store.total_bytes,
  'one_month_actual must include the event_store placeholder bytes',
);
const model = {
  method: {
    ledger_formula:
      'ledger_bytes = identities * B_identity + links * B_link + cycles * B_cycle + submissions * B_submission + attempts * B_attempt + fixed_policy_state + fixed_event_store_placeholder',
    wal_formula:
      'wal_bytes = identity_count * (measured admission_total LSN advance / measured identities); LSN advance includes WAL headers/padding and excludes later churn/vacuum/backup/restore WAL',
    backup_formula:
      'backup_archive_bytes = ledger_bytes * (measured archive bytes / measured quota schema bytes); assumes unchanged compression ratio',
    restore_formula:
      'restore_peak_combined = measured source fixed PGDATA overhead + ledger + measured target fixed PGDATA overhead + ledger * measured restored/source schema ratio + backup_archive + measured scratch peak; assumes fixed initdb/catalog/WAL overhead and schema scaling on same host class',
    caveat:
      'Arithmetic extrapolation only; not a capacity ceiling, production budget, or forecast. All measured inputs are single-host synthetic offline data.',
  },
  measured_inputs: measured,
  per_row_bytes: perRowBytes,
  ratios: {
    links_per_identity: round(linkRatio, 6),
    cycles_per_identity: round(cycleRatio, 6),
    submissions_per_identity: round(submissionRatio, 6),
    attempts_per_identity: round(attemptRatio, 6),
    archive_to_schema: round(backupBytes / finalStorage.quota_schema_total_bytes, 4),
  },
  scenarios,
  retention_note:
    'The 30-day model applies to event payload visibility only. Identity, link, reservation, attempt and tombstone rows have no approved automatic deletion horizon here; the twelve-month arithmetic assumes no deletion of them and is not an identity-retention policy.',
  missing_inputs: [
    'Representative ClickHouse payload storage and merge/TTL behavior; event_store is a synthetic empty placeholder in this schema.',
    'WAL archiving, replication, synchronous standbys, and backup-version retention copies.',
    'Managed-key custody copies, recovery materials, and independent key-service storage.',
    'Catalog/system-schema overhead, bloat/page density over twelve real maintenance cycles, and compression-ratio drift.',
    'Intended-host C1 hardware/filesystem/network characteristics, multi-replica contention, and connection-pool behavior.',
    'Cross-store PostgreSQL/ClickHouse/JetStream checkpoint recovery (C3) and independent failure-domain RPO/RTO.',
    'Production burst profile and enforcement behavior; this measurement uses a synthetic wide-burst profile with approved monthly inputs.',
  ],
};

const evidence = {
  generated_at_utc: new Date().toISOString(),
  host_meta: hostMeta,
  cleanup,
  workload_meta: workloadMeta,
  expectations,
  state_storage_breakdown: stateStorageBreakdown,
  storage_snapshot_order: storageSnapshotOrder,
  latency,
  sampler,
  storage: Object.fromEntries(
    storageLabels.map((label) => [
      label,
      {
        captured_at: storage[label].captured_at,
        database_size_bytes: storage[label].database_size_bytes,
        wal_dir_bytes: storage[label].wal_dir_bytes,
        quota_schema_table_bytes: storage[label].quota_schema_table_bytes,
        quota_schema_index_bytes: storage[label].quota_schema_index_bytes,
        quota_schema_total_bytes: storage[label].quota_schema_total_bytes,
        row_counts: storage[label].row_counts,
        groups: storage[label].groups,
        tables: storage[label].tables,
      },
    ]),
  ),
  wal,
  backup_restore: backupRestore,
  model,
};
writeFileSync(join(outDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
writeFileSync(join(outDir, 'model.json'), `${JSON.stringify(model, null, 2)}\n`);

const fmtBytes = (bytes) => {
  if (bytes === null || bytes === undefined) return 'n/a';
  const abs = Math.abs(bytes);
  if (abs >= 1024 ** 3) return `${round(bytes / 1024 ** 3, 3)} GiB`;
  if (abs >= 1024 ** 2) return `${round(bytes / 1024 ** 2, 3)} MiB`;
  if (abs >= 1024) return `${round(bytes / 1024, 2)} KiB`;
  return `${bytes} B`;
};
const fmtMs = (us) => `${round(us / 1000, 3)} ms`;
const tableRows = (rows) =>
  [
    `| ${rows[0].join(' | ')} |`,
    `| ${rows[0].map(() => '---').join(' | ')} |`,
    ...rows.slice(1).map((row) => `| ${row.join(' | ')} |`),
  ].join('\n');

const summary = [];
summary.push('# Quota capacity measurement summary');
summary.push('');
summary.push(
  `- Source revision: \`${hostMeta.sourceRevision}\` (worktree dirty: \`${hostMeta.worktreeDirty}\`)`,
);
summary.push(`- Image: \`${hostMeta.image.reference}\` \`${hostMeta.image.id}\``);
summary.push(`- Generator seed: \`${hostMeta.seed}\`; profile: \`${hostMeta.profile}\``);
summary.push(`- Container: \`--network none --read-only\`, 2 CPUs, 4 GiB memory, tmpfs 6g`);
summary.push(
  `- Host: ${hostMeta.host.platform} ${hostMeta.host.arch}, ${hostMeta.host.cpus} CPUs, ${hostMeta.host.memoryBytes} bytes memory`,
);
summary.push('');
summary.push('## Admission workload latency (measured phase, warm-up excluded)');
summary.push('');
summary.push(
  tableRows([
    ['Workload', 'Samples', 'Duration s', 'Throughput /s', 'p50', 'p95', 'p99', 'max'],
    [
      'admission',
      String(latency.admission.sample_size),
      String(latency.admission.measured_duration_s),
      String(latency.admission.throughput_measured_per_s),
      fmtMs(latency.admission.latency_overall.p50_us),
      fmtMs(latency.admission.latency_overall.p95_us),
      fmtMs(latency.admission.latency_overall.p99_us),
      fmtMs(latency.admission.latency_overall.max_us),
    ],
    [
      'processor identity lookup',
      String(latency.lookup.sample_size),
      String(latency.lookup.measured_duration_s),
      String(latency.lookup.throughput_measured_per_s),
      fmtMs(latency.lookup.latency_overall.p50_us),
      fmtMs(latency.lookup.latency_overall.p95_us),
      fmtMs(latency.lookup.latency_overall.p99_us),
      fmtMs(latency.lookup.latency_overall.max_us),
    ],
  ]),
);
summary.push('');
summary.push(
  `- Zero-microsecond samples (pgbench integer-microsecond clock-resolution floor): admission ${latency.admission.latency_overall.zero_us_count}/${latency.admission.sample_size}, lookup ${latency.lookup.latency_overall.zero_us_count}/${latency.lookup.sample_size}. They remain in the sample set as valid lower-bound observations; min/mean can be slightly understated and sub-millisecond percentiles are resolution-limited.`,
);
summary.push('');
summary.push('## Lock waits and connection saturation');
summary.push('');
summary.push(
  tableRows([
    [
      'Phase',
      'Samples',
      'Max active clients',
      'Max connections',
      'Utilization',
      'Lock-wait samples',
      'Max lock waiters',
    ],
    [
      'admission measured',
      String(sampler.admission_measured.sample_count),
      String(sampler.admission_measured.max_active_pgbench_sessions),
      String(sampler.admission_measured.max_connections),
      String(sampler.admission_measured.connection_utilization),
      String(sampler.admission_measured.samples_with_lock_waiters),
      String(sampler.admission_measured.max_lock_waiters),
    ],
    [
      'lookup measured',
      String(sampler.lookup_measured.sample_count),
      String(sampler.lookup_measured.max_active_pgbench_sessions),
      String(sampler.lookup_measured.max_connections),
      String(sampler.lookup_measured.connection_utilization),
      String(sampler.lookup_measured.samples_with_lock_waiters),
      String(sampler.lookup_measured.max_lock_waiters),
    ],
  ]),
);
summary.push('');
summary.push('## Quota table storage (final post-maintenance, table bytes + index bytes = total)');
summary.push('');
const finalRows = [['Group', 'Table bytes', 'Index bytes', 'Total bytes']];
for (const [group, value] of Object.entries(finalStorage.groups)) {
  finalRows.push([
    group,
    fmtBytes(value.table_bytes),
    fmtBytes(value.index_bytes),
    fmtBytes(value.total_bytes),
  ]);
}
finalRows.push([
  'quota schema total',
  fmtBytes(finalStorage.quota_schema_table_bytes),
  fmtBytes(finalStorage.quota_schema_index_bytes),
  fmtBytes(finalStorage.quota_schema_total_bytes),
]);
finalRows.push([
  'database size (incl. catalog, WAL dir separate)',
  '-',
  '-',
  fmtBytes(finalStorage.database_size_bytes),
]);
summary.push(tableRows(finalRows));
summary.push('');
summary.push('## Churn and maintenance size trace');
summary.push('');
const traceRows = [
  ['Snapshot', 'Quota schema bytes', 'Identities', 'Links', 'Dead tuples (all quota tables)'],
];
for (const label of [
  'after-load',
  'after-churn',
  'after-vacuum',
  'after-vacuum-full',
  'after-backup',
]) {
  const snap = storage[label];
  const dead = Object.values(snap.tables).reduce((sum, table) => sum + table.dead_tuples, 0);
  traceRows.push([
    label,
    fmtBytes(snap.quota_schema_total_bytes),
    fmtBytes(snap.groups.identities.total_bytes),
    fmtBytes(snap.groups.links.total_bytes),
    String(dead),
  ]);
}
summary.push(tableRows(traceRows));
summary.push('');
summary.push('## WAL intervals (cluster-wide isolated database statistics)');
summary.push('');
const walRows = [
  [
    'Interval',
    'Duration s',
    'LSN advance bytes',
    'LSN MB',
    'LSN/s',
    'pg_stat_wal bytes',
    'LSN-stat delta',
  ],
];
for (const interval of wal.intervals) {
  walRows.push([
    interval.label,
    String(interval.duration_s),
    String(interval.wal_lsn_bytes),
    round(interval.wal_lsn_bytes / 1024 ** 2, 3).toString(),
    interval.wal_lsn_bytes_per_s === null
      ? 'n/a'
      : `${round(interval.wal_lsn_bytes_per_s / 1024 ** 2, 3)} MiB/s`,
    String(interval.wal_bytes),
    String(interval.wal_lsn_minus_stat_bytes),
  ]);
}
summary.push(tableRows(walRows));
summary.push('');
summary.push(
  `- Source LSN advance from before-admission-warmup to after-backup: ${wal.source_total_lsn_advance_bytes} bytes; attributed intervals: ${wal.attributed_source_lsn_advance_bytes} bytes; unattributed storage/snapshot gaps: ${wal.unattributed_source_gap_bytes} bytes.`,
);
summary.push(
  '- Lookup latency was measured after the explicit analyze_before_lookup interval; without planner statistics an earlier exploratory run showed much slower scans (see RESULTS.md retained development failures).',
);
summary.push('');
summary.push('## Backup and parallel restore');
summary.push('');
summary.push(
  tableRows([
    ['Metric', 'Value'],
    ['Backup archive', `${backupBytes} bytes (${fmtBytes(backupBytes)}), mode ${backupMode}`],
    ['Backup sha256', `\`${backupSha256}\``],
    ['Backup TOC lines', String(tocLines.length)],
    ['Archive / quota schema ratio', String(backupRestore.backup.archive_to_quota_schema_ratio)],
    ['Restore duration (parallel jobs=2)', `${backupRestore.restore.duration_s} s`],
    [
      'Restore peak combined storage',
      `${backupRestore.restore.peak_combined_bytes} bytes (${fmtBytes(backupRestore.restore.peak_combined_bytes)})`,
    ],
    [
      'Quota schema + archive + restored quota schema',
      `${backupRestore.restore.measured_quota_archive_restore_target_bytes} bytes (${fmtBytes(backupRestore.restore.measured_quota_archive_restore_target_bytes)})`,
    ],
    ['Restore peak components (KiB)', JSON.stringify(backupRestore.restore.peak_components_kb)],
    ['Restore scratch space', JSON.stringify(backupRestore.restore.scratch_space)],
    [
      'Restored quota schema bytes',
      `${restoredStorage.quota_schema_total_bytes} (${fmtBytes(restoredStorage.quota_schema_total_bytes)})`,
    ],
    ['Manifest equal', String(backupRestore.restore.manifest_equal)],
    [
      'Restore verification',
      `pending=${restoredState.identities_by_state.pending}, uncertain=${restoredState.identities_by_state.uncertain}, tombstones=${restoredState.tombstones}, open scopes=${restoredState.open_scopes}`,
    ],
  ]),
);
summary.push('');
const pendingBreakdown = (group, key, value) =>
  stateStorageBreakdown[group].find((item) => item[key] === value);
summary.push(
  `- Pending/uncertain records included in measured table/index sizes: identities pending=${pendingBreakdown('identities', 'state', 'pending')?.rows ?? 0} (${pendingBreakdown('identities', 'state', 'pending')?.tuple_bytes_sum ?? 0} tuple bytes), uncertain=${pendingBreakdown('identities', 'state', 'uncertain')?.rows ?? 0} (${pendingBreakdown('identities', 'state', 'uncertain')?.tuple_bytes_sum ?? 0} tuple bytes); cycles publishing=${pendingBreakdown('cycles', 'state', 'publishing')?.rows ?? 0}, uncertain=${pendingBreakdown('cycles', 'state', 'uncertain')?.rows ?? 0}; attempts publishing=${pendingBreakdown('attempts', 'outcome', 'publishing')?.rows ?? 0}, uncertain=${pendingBreakdown('attempts', 'outcome', 'uncertain')?.rows ?? 0}, stale_ack=${pendingBreakdown('attempts', 'outcome', 'stale_ack')?.rows ?? 0}.`,
);
summary.push('');
summary.push('## One-month measured and twelve-month arithmetic scenarios');
summary.push('');
const scenarioRows = [
  [
    'Scenario',
    'Identities',
    'Links',
    'Ledger bytes',
    'WAL LSN bytes',
    'Backup bytes',
    'Restore target',
    'Restore peak combined',
  ],
];
for (const scenario of Object.values(scenarios)) {
  scenarioRows.push([
    scenario.label,
    String(scenario.identities),
    String(scenario.links),
    `${scenario.ledger_bytes} (${fmtBytes(scenario.ledger_bytes)})`,
    `${scenario.wal_bytes} (${fmtBytes(scenario.wal_bytes)})`,
    `${scenario.backup_archive_bytes} (${fmtBytes(scenario.backup_archive_bytes)})`,
    fmtBytes(scenario.restore_target_quota_schema_bytes),
    fmtBytes(scenario.restore_peak_combined_bytes),
  ]);
}
summary.push(tableRows(scenarioRows));
summary.push('');
summary.push(
  `- Per-row measured bytes: identities ${perRowBytes.identities}, links ${perRowBytes.links}, cycles ${perRowBytes.cycles}, submissions ${perRowBytes.submissions}, attempts ${perRowBytes.attempts}; fixed policy state ${policyStateBytes} bytes; fixed empty event_store placeholder ${perRowBytes.event_store_fixed} bytes.`,
);
summary.push(`- ${model.retention_note}`);
summary.push('- Missing inputs: ' + model.missing_inputs.join(' '));
summary.push('');
summary.push('## Boundary');
summary.push('');
summary.push(
  'This is isolated synthetic offline PostgreSQL prototype evidence only. It does not establish production capacity, C0 completion, intended-host C1 behavior, cross-store C3 recovery, RPO/RTO, or deployment approval. Raw evidence is retained alongside this summary.',
);
writeFileSync(join(outDir, 'summary.md'), `${summary.join('\n')}\n`);

process.stdout.write(`wrote ${join(outDir, 'evidence.json')}, model.json, summary.md\n`);
