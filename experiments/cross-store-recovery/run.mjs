// Offline synthetic cross-store checkpoint validation orchestrator.
// Creates only freshly named, labeled internal-network Docker resources and
// removes only its own resources. Never touches existing containers, volumes,
// networks, credentials, or the OrbStack application itself.
/* eslint-disable no-await-in-loop -- ordered Docker lifecycle and recovery cases are intentional. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const experimentDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(experimentDir, '../..');
const runId = randomUUID().slice(0, 8);
const purpose = 'cross-store-recovery';
const reportDir = resolve(root, '.local', `cross-store-recovery-${runId}`);
const checkpointDir = join(reportDir, 'checkpoint');
const casesDir = join(reportDir, 'cases');
const IMAGES = {
  postgres: 'postgres:18-alpine',
  clickhouse: 'clickhouse/clickhouse-server:26.3.33.24-alpine',
  nats: 'nats:2.14.6-alpine',
  node: 'node:24.22.3-bookworm-slim',
};
const CASE_NAMES = [
  'complete',
  'manifest_mismatch_missing_ch_cut',
  'mismatched_cut_old_pg_new_ch_broker',
  'mismatched_cut_old_broker',
  'ch_anchor_mismatch',
  'incomplete_index_missing_identity',
  'broker_unknown_event',
  'broker_digest_conflict',
  'hold_state_tampered',
  'missing_old_key_version',
];
const OBSERVATION_NAMES = [
  'expired_single',
  'mixed_old_new',
  'unexpired_duplicate',
  'missing_identity',
];
const DEFAULT_CASE_ARTIFACTS = {
  postgres: 'postgres.dump',
  clickhouse: 'events.native',
  jetstream: 'jetstream.snapshot',
};
const CASE_ARTIFACT_OVERRIDES = {
  manifest_mismatch_missing_ch_cut: { clickhouse: 'early-events.native' },
  mismatched_cut_old_pg_new_ch_broker: { postgres: 'early-postgres.dump' },
  mismatched_cut_old_broker: {
    jetstream: 'early-jetstream.snapshot',
    jetstreamMeta: 'early-jetstream-meta.json',
  },
};
function artifactsForCase(caseName) {
  return { ...DEFAULT_CASE_ARTIFACTS, ...CASE_ARTIFACT_OVERRIDES[caseName] };
}
function keyVersionsForCase(caseName) {
  return caseName === 'missing_old_key_version' ? [2] : [1, 2];
}

const containers = [];
const volumes = [];
const networks = [];
let nextSubnetOctet = 20 + (randomBytes(1)[0] % 100);
let currentPhase = 'preflight';
let failed = false;
const removedResources = { containers: [], volumes: [], networks: [] };

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function docker(args, options = {}) {
  const { input, buffer = false, timeout = 120_000, label = 'docker inspection' } = options;
  const result = spawnSync('docker', args, {
    input,
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error(`${label} failed: ${result.error.message}`);
  if (result.status !== 0) {
    const stderr = String(result.stderr ?? '').slice(0, 2_000);
    throw new Error(`${label} failed (exit ${result.status}): ${stderr}`);
  }
  return result.stdout;
}

function dockerText(args, options = {}) {
  return String(docker(args, options)).trim();
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function writeReport(name, value) {
  writeFileSync(join(reportDir, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function writeResources() {
  writeReport('resources.json', {
    purpose,
    runId,
    reportDir,
    containers,
    volumes,
    networks,
    labels: { purpose: `spectro.purpose=${purpose}`, run: `spectro.run=${runId}` },
  });
}

function existingSubnets() {
  const ids = dockerText(['network', 'ls', '-q']).split('\n').filter(Boolean);
  const found = [];
  for (const id of ids) {
    const line = dockerText([
      'network',
      'inspect',
      id,
      '--format',
      '{{range .IPAM.Config}}{{.Subnet}} {{end}}',
    ]);
    for (const subnet of line.split(/\s+/).filter(Boolean)) found.push(subnet);
  }
  return found;
}

function createInternalNetwork(label) {
  const used = existingSubnets();
  let subnet;
  for (;;) {
    if (nextSubnetOctet > 254) throw new Error('No free synthetic subnet octet remained');
    const candidate = `10.251.${nextSubnetOctet}.0/24`;
    nextSubnetOctet += 1;
    if (!used.includes(candidate)) {
      subnet = candidate;
      break;
    }
  }
  const name = `spectro-c3-${runId}-${label}-internal`;
  docker(
    [
      'network',
      'create',
      '--internal',
      '--subnet',
      subnet,
      '--label',
      `spectro.purpose=${purpose}`,
      '--label',
      `spectro.run=${runId}`,
      name,
    ],
    { label: 'create internal network' },
  );
  networks.push(name);
  writeResources();
  const internal = dockerText(['network', 'inspect', name, '--format', '{{.Internal}}']);
  assert.equal(internal, 'true', 'Fresh synthetic network must be internal');
  return { name, subnet, prefix: subnet.replace(/\.0\/24$/, '') };
}

function createVolume(name) {
  docker(
    [
      'volume',
      'create',
      '--label',
      `spectro.purpose=${purpose}`,
      '--label',
      `spectro.run=${runId}`,
      name,
    ],
    { label: 'create fresh volume' },
  );
  volumes.push(name);
  writeResources();
}

function startStores({ tag, network, prefix, passwords }) {
  const names = {
    pg: `spectro-c3-${runId}-${tag}-pg`,
    ch: `spectro-c3-${runId}-${tag}-ch`,
    nats: `spectro-c3-${runId}-${tag}-nats`,
  };
  const ips = { pg: `${prefix}.11`, ch: `${prefix}.12`, nats: `${prefix}.13` };
  const dataVolumes = {
    pg: `${names.pg}-data`,
    ch: `${names.ch}-data`,
    nats: `${names.nats}-data`,
  };
  for (const volume of Object.values(dataVolumes)) createVolume(volume);
  const common = [
    '-d',
    '--restart',
    'no',
    '--network',
    network,
    '--label',
    `spectro.purpose=${purpose}`,
    '--label',
    `spectro.run=${runId}`,
  ];
  containers.push(names.pg, names.ch, names.nats);
  writeResources();
  docker(
    [
      'run',
      ...common,
      '--name',
      names.pg,
      '--hostname',
      'postgres',
      '--ip',
      ips.pg,
      '--memory',
      '1g',
      '--cpus',
      '2',
      '--pids-limit',
      '1024',
      '-e',
      'POSTGRES_USER=spectro_c3',
      '-e',
      `POSTGRES_PASSWORD=${passwords.pg}`,
      '-e',
      'POSTGRES_DB=spectro_c3',
      '-v',
      `${dataVolumes.pg}:/var/lib/postgresql`,
      IMAGES.postgres,
    ],
    { label: 'start fresh PostgreSQL' },
  );
  docker(
    [
      'run',
      ...common,
      '--name',
      names.ch,
      '--hostname',
      'clickhouse',
      '--ip',
      ips.ch,
      '--memory',
      '2g',
      '--cpus',
      '2',
      '--pids-limit',
      '1024',
      '-e',
      'CLICKHOUSE_DB=spectro',
      '-e',
      'CLICKHOUSE_USER=c3_offline',
      '-e',
      `CLICKHOUSE_PASSWORD=${passwords.ch}`,
      '-e',
      'CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1',
      '-v',
      `${dataVolumes.ch}:/var/lib/clickhouse`,
      IMAGES.clickhouse,
    ],
    { label: 'start fresh ClickHouse' },
  );
  docker(
    [
      'run',
      ...common,
      '--name',
      names.nats,
      '--hostname',
      'nats',
      '--ip',
      ips.nats,
      '--memory',
      '256m',
      '--cpus',
      '1',
      '--pids-limit',
      '512',
      '-v',
      `${dataVolumes.nats}:/data`,
      IMAGES.nats,
      '--jetstream',
      '--store_dir',
      '/data',
      '--http_port',
      '8222',
    ],
    { label: 'start fresh NATS JetStream' },
  );
  return { names, ips, dataVolumes };
}

async function waitStoresReady(store, passwords) {
  const deadline = Date.now() + 90_000;
  const ready = { pg: false, ch: false, nats: false };
  while (Date.now() < deadline && !Object.values(ready).every(Boolean)) {
    if (!ready.pg) {
      try {
        docker(
          [
            'exec',
            store.names.pg,
            'pg_isready',
            '-h',
            '127.0.0.1',
            '-U',
            'spectro_c3',
            '-d',
            'spectro_c3',
          ],
          { label: 'PostgreSQL readiness', timeout: 10_000 },
        );
        ready.pg = true;
      } catch {
        // Not ready yet.
      }
    }
    if (!ready.ch) {
      try {
        docker(
          [
            'exec',
            store.names.ch,
            'clickhouse-client',
            '--host',
            store.ips.ch,
            '--user',
            'c3_offline',
            '--password',
            passwords.ch,
            '--query',
            'SELECT 1',
          ],
          { label: 'ClickHouse readiness', timeout: 10_000 },
        );
        ready.ch = true;
      } catch {
        // Not ready yet.
      }
    }
    if (!ready.nats) {
      try {
        docker(
          ['exec', store.names.nats, 'wget', '-q', '-O', '-', 'http://127.0.0.1:8222/healthz'],
          { label: 'NATS readiness', timeout: 10_000 },
        );
        ready.nats = true;
      } catch {
        // Not ready yet.
      }
    }
    if (!Object.values(ready).every(Boolean)) await delay(500);
  }
  if (!Object.values(ready).every(Boolean)) {
    throw new Error(`Store readiness timeout: ${JSON.stringify(ready)}`);
  }
}

function psql(pgContainer, sqlText, label = 'psql statement') {
  return docker(
    [
      'exec',
      '-i',
      pgContainer,
      'psql',
      '-X',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      'spectro_c3',
      '-d',
      'spectro_c3',
      '-f',
      '-',
    ],
    { input: sqlText, label },
  );
}

function applyMigrations(pgContainer) {
  psql(
    pgContainer,
    'CREATE TABLE IF NOT EXISTS control_plane_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());',
    'create migration ledger',
  );
  const migrationsDir = join(root, 'apps/api/migrations');
  const names = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .toSorted();
  assert(names.length === 11, `Expected 11 control-plane migrations, found ${names.length}`);
  for (const name of names) {
    const source = readFileSync(join(migrationsDir, name), 'utf8');
    const nameLiteral = name.replaceAll("'", "''");
    psql(
      pgContainer,
      `BEGIN;\n${source}\nINSERT INTO control_plane_migrations(name) VALUES ('${nameLiteral}');\nCOMMIT;\n`,
      `migration ${name}`,
    );
  }
  return names;
}

function applyPrototypeSchema(pgContainer) {
  const files = [
    join(root, 'experiments/quota-admission/schema.sql'),
    join(root, 'experiments/quota-admission/admission.sql'),
    join(root, 'experiments/quota-admission/recovery.sql'),
    join(experimentDir, 'experiment.sql'),
  ];
  for (const file of files) {
    psql(pgContainer, readFileSync(file, 'utf8'), `prototype SQL ${file.split('/').at(-1)}`);
  }
}

function chExec(chContainer, chPassword, query, options = {}) {
  const { input, buffer = false, label = 'clickhouse-client', multiquery = false } = options;
  const args = [
    'exec',
    ...(input === undefined ? [] : ['-i']),
    chContainer,
    'clickhouse-client',
    '--user',
    'c3_offline',
    '--password',
    chPassword,
  ];
  if (multiquery) args.push('--multiquery');
  args.push('--query', query);
  return docker(args, { input, buffer, label });
}

function chText(chContainer, chPassword, query) {
  return String(chExec(chContainer, chPassword, query)).trim();
}

function storedColumns(chContainer, chPassword) {
  const output = chText(
    chContainer,
    chPassword,
    "SELECT name FROM system.columns WHERE database = 'spectro' AND table = 'events_v1' AND default_kind NOT IN ('MATERIALIZED', 'ALIAS') ORDER BY position FORMAT TSVRaw",
  );
  const columns = output.split('\n').filter(Boolean);
  assert(columns.length > 0, 'Expected stored ClickHouse columns');
  return columns;
}

function exportChNative(chContainer, chPassword, columns) {
  const query = `SELECT ${columns.map((column) => `\`${column}\``).join(', ')} FROM spectro.events_v1 ORDER BY project_id, environment, event_id FORMAT Native`;
  return chExec(chContainer, chPassword, query, {
    buffer: true,
    label: 'export ClickHouse Native rows',
  });
}

function chCreateTableQuery(chContainer, chPassword) {
  return chText(
    chContainer,
    chPassword,
    "SELECT create_table_query FROM system.tables WHERE database = 'spectro' AND name = 'events_v1' FORMAT TSVRaw",
  ).trim();
}

function chInsertNative(chContainer, chPassword, columns, nativeBuffer) {
  const query = `INSERT INTO spectro.events_v1 (${columns.map((column) => `\`${column}\``).join(', ')}) FORMAT Native`;
  chExec(chContainer, chPassword, query, {
    input: nativeBuffer,
    label: 'restore ClickHouse Native rows',
  });
}

function applyClickHouseInit(chContainer, chPassword) {
  const initSQL = readFileSync(
    join(root, 'infra/docker/clickhouse/init/001_events_v1.sql'),
    'utf8',
  );
  docker(
    [
      'exec',
      '-i',
      chContainer,
      'clickhouse-client',
      '--user',
      'c3_offline',
      '--password',
      chPassword,
      '--multiquery',
    ],
    { input: initSQL, label: 'apply ClickHouse events_v1 DDL' },
  );
}

function pgDump(pgContainer) {
  return docker(['exec', pgContainer, 'pg_dump', '-Fc', '-U', 'spectro_c3', '-d', 'spectro_c3'], {
    buffer: true,
    label: 'pg_dump synthetic database',
  });
}

function pgRestore(pgContainer, dumpBuffer) {
  docker(
    [
      'exec',
      '-i',
      pgContainer,
      'pg_restore',
      '--exit-on-error',
      '--single-transaction',
      '-U',
      'spectro_c3',
      '-d',
      'spectro_c3',
    ],
    { input: dumpBuffer, label: 'pg_restore synthetic checkpoint' },
  );
}

function runDriver({ network, env, args, label, script = 'driver.mjs' }) {
  const driverArgs = [
    'run',
    '--rm',
    '--network',
    network,
    '--user',
    '0:0',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--tmpfs',
    '/tmp:rw,nosuid,mode=1777,size=64m',
    '--memory',
    '512m',
    '--cpus',
    '2',
    '--pids-limit',
    '256',
    '--label',
    `spectro.purpose=${purpose}`,
    '--label',
    `spectro.run=${runId}`,
    '-v',
    `${root}:/repo:ro`,
    '-v',
    `${reportDir}/fixtures.json:/input/fixtures.json:ro`,
    '-v',
    `${checkpointDir}:/checkpoint:ro`,
    '-v',
    `${reportDir}/resolv.conf:/etc/resolv.conf:ro`,
  ];
  for (const [key, value] of Object.entries(env)) {
    driverArgs.push('-e', `${key}=${value}`);
  }
  driverArgs.push(IMAGES.node, 'node', `/repo/experiments/cross-store-recovery/${script}`, ...args);
  const result = spawnSync('docker', driverArgs, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 240_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout = String(result.stdout ?? '').trim();
  const stderr = String(result.stderr ?? '').trim();
  let parsed;
  try {
    parsed = JSON.parse(stdout.split('\n').at(-1));
  } catch {
    parsed = undefined;
  }
  return {
    exitCode: result.status,
    error: result.error,
    parsed,
    stdout,
    stderr,
    label,
  };
}

function requireDriverPass(result, reportName) {
  if (result.parsed !== undefined) writeReport(`cases/${reportName}.json`, result.parsed);
  if (result.error) throw new Error(`${result.label} failed: ${result.error.message}`);
  if (result.exitCode !== 0 || result.parsed?.status !== 'PASS') {
    throw new Error(
      `${result.label} failed: ${result.parsed?.error ?? result.stderr.slice(0, 1000) ?? 'unknown driver error'}`,
    );
  }
  return result.parsed;
}

function driverEnv({ store, passwords }) {
  return {
    C3_PG_URL: `postgres://spectro_c3:${encodeURIComponent(passwords.pg)}@${store.ips.pg}:5432/spectro_c3`,
    C3_CH_URL: `http://${store.ips.ch}:8123`,
    C3_CH_USER: 'c3_offline',
    C3_CH_PASSWORD: passwords.ch,
    C3_NATS_URL: `nats://${store.ips.nats}:4222`,
    C3_NATS_MONITOR: `${store.ips.nats}:8222`,
    C3_FIXTURE_FILE: '/input/fixtures.json',
    C3_CHECKPOINT_DIR: '/checkpoint',
  };
}

function inspectIsolation({ store, network, label, driverEvidence }) {
  const networkInfo = JSON.parse(
    dockerText(['network', 'inspect', network, '--format', '{{json .}}']),
  );
  assert.equal(networkInfo.Internal, true, `${label}: network must be internal`);
  assert.equal(
    Object.keys(networkInfo.Containers ?? {}).length,
    3,
    `${label}: only our 3 store containers share the network`,
  );
  const checks = {};
  for (const role of ['pg', 'ch', 'nats']) {
    const container = store.names[role];
    const hostConfig = JSON.parse(
      dockerText(['inspect', container, '--format', '{{json .HostConfig}}']),
    );
    const mounts = JSON.parse(dockerText(['inspect', container, '--format', '{{json .Mounts}}']));
    const bindings = hostConfig.PortBindings ?? {};
    assert.equal(Object.keys(bindings).length, 0, `${label}: ${role} must publish no ports`);
    assert.equal(hostConfig.PublishAllPorts, false, `${label}: ${role} must not publish all ports`);
    assert.equal(
      hostConfig.NetworkMode,
      network,
      `${label}: ${role} network must be our internal network`,
    );
    for (const mount of mounts) {
      assert.notEqual(mount.Type, 'bind', `${label}: ${role} must have no host bind mount`);
      assertTrueOurVolume(mount.Name, `${label}: ${role} mount ${mount.Name}`);
    }
    const ipRoute = dockerText(['exec', container, 'cat', '/proc/net/route']);
    const routeLines = ipRoute
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length > 1);
    const defaultV4 = routeLines.some((parts) => parts[1] === '00000000');
    assert.equal(defaultV4, false, `${label}: ${role} must have no IPv4 default route`);
    const v6Interfaces = dockerText(['exec', container, 'cat', '/proc/net/if_inet6'])
      .split('\n')
      .filter(Boolean);
    assert(
      v6Interfaces.every((line) => line.trim().split(/\s+/).at(-1) === 'lo'),
      `${label}: ${role} must have no non-loopback IPv6 interface`,
    );
    checks[role] = {
      portBindings: bindings,
      mounts: mounts.map((mount) => ({
        type: mount.Type,
        name: mount.Name,
        destination: mount.Destination,
      })),
      ipv4DefaultRoute: defaultV4,
      nonLoopbackIpv6Interfaces: v6Interfaces.filter(
        (line) => line.trim().split(/\s+/).at(-1) !== 'lo',
      ),
      routes: routeLines.map((parts) => ({ destination: parts[1], gateway: parts[2] })),
    };
  }
  return {
    networkInternal: networkInfo.Internal,
    networkName: network,
    publishedPorts: {},
    storeContainers: checks,
    driver: driverEvidence ?? null,
    driverResolvConf: readFileSync(join(reportDir, 'resolv.conf'), 'utf8').trim(),
  };
}

function assertTrueOurVolume(volumeName, message) {
  assert(volumes.includes(volumeName), message);
}

function removeNames(list, names, kind) {
  const removed = [];
  for (const name of [...names].toReversed()) {
    const args =
      kind === 'container'
        ? ['rm', '-f', name]
        : kind === 'volume'
          ? ['volume', 'rm', name]
          : ['network', 'rm', name];
    try {
      docker(args, { label: `remove self-created ${kind}` });
      removed.push(name);
    } catch {
      // Already removed or intentionally not present.
    }
    const index = list.indexOf(name);
    if (index >= 0) list.splice(index, 1);
  }
  writeResources();
  for (const name of removed) {
    if (!removedResources[`${kind}s`].includes(name)) removedResources[`${kind}s`].push(name);
  }
  return removed;
}

function removeStoreResources(store, network) {
  removeNames(containers, Object.values(store.names), 'container');
  removeNames(volumes, Object.values(store.dataVolumes), 'volume');
  removeNames(networks, [network], 'network');
}

async function runCase(caseName, checkpoint) {
  currentPhase = `restore case ${caseName}`;
  const passwords = {
    pg: randomBytes(24).toString('hex'),
    ch: randomBytes(24).toString('hex'),
  };
  const net = createInternalNetwork(`r-${caseName.replaceAll('_', '-')}`);
  let store;
  try {
    store = startStores({
      tag: `r-${caseName}`,
      network: net.name,
      prefix: net.prefix,
      passwords,
    });
    await waitStoresReady(store, passwords);
    currentPhase = `restore PostgreSQL for ${caseName}`;
    const artifacts = artifactsForCase(caseName);
    const postgresDumpBuffer = readFileSync(join(checkpointDir, artifacts.postgres));
    pgRestore(store.names.pg, postgresDumpBuffer);
    currentPhase = `restore ClickHouse schema and rows for ${caseName}`;
    const schemaSQL = readFileSync(join(checkpointDir, 'events-schema.sql'), 'utf8').trim();
    chExec(
      store.names.ch,
      passwords.ch,
      `CREATE DATABASE IF NOT EXISTS spectro;\n${schemaSQL};\n`,
      { multiquery: true, label: 'restore ClickHouse schema' },
    );
    const nativeFileBuffer = readFileSync(join(checkpointDir, artifacts.clickhouse));
    const snapshotBuffer = readFileSync(join(checkpointDir, artifacts.jetstream));
    chInsertNative(store.names.ch, passwords.ch, checkpoint.columns, nativeFileBuffer);
    const actualArtifacts = {
      postgres: sha256(postgresDumpBuffer),
      clickhouse: sha256(nativeFileBuffer),
      clickhouseSchema: checkpoint.schemaSHA256,
      jetstream: sha256(snapshotBuffer),
    };
    currentPhase = `run driver restore for ${caseName}`;
    const env = {
      ...driverEnv({ store, passwords }),
      C3_CASE: caseName,
      C3_ACTUAL_ARTIFACTS: JSON.stringify(actualArtifacts),
      C3_AVAILABLE_KEY_VERSIONS: JSON.stringify(keyVersionsForCase(caseName)),
      C3_JETSTREAM_SNAPSHOT_FILE: artifacts.jetstream,
      ...(artifacts.jetstreamMeta === undefined
        ? {}
        : { C3_JETSTREAM_META_FILE: artifacts.jetstreamMeta }),
    };
    const driverResult = runDriver({
      network: net.name,
      env,
      args: ['restore', '--case', caseName],
      label: `restore ${caseName}`,
    });
    const parsed = requireDriverPass(driverResult, caseName);
    const isolation = inspectIsolation({
      store,
      network: net.name,
      label: caseName,
      driverEvidence: parsed.evidence?.isolation ?? null,
    });
    const summary = {
      case: caseName,
      status: parsed.status,
      assertions: parsed.assertions?.length ?? 0,
      keyVersions: keyVersionsForCase(caseName),
      artifacts: { ...artifacts },
      preflight: parsed.evidence?.preflight
        ? {
            globalFaults: parsed.evidence.preflight.globalFaults,
            scopeFaults: parsed.evidence.preflight.scopeFaults,
            opening: parsed.evidence.preflight.opening,
          }
        : undefined,
      mutations: parsed.evidence?.mutations,
      isolation,
    };
    writeReport(`cases/${caseName}-summary.json`, summary);
    return summary;
  } catch (error) {
    try {
      const logs = {};
      for (const container of Object.values(store.names)) {
        try {
          logs[container] = dockerText(['logs', '--tail', '40', container]);
        } catch {
          // Container may already be absent.
        }
      }
      writeReport(`cases/${caseName}-failure-logs.json`, logs);
    } catch {
      // Diagnostics must never mask the primary failure.
    }
    throw error;
  } finally {
    if (store) {
      removeStoreResources(store, net.name);
    } else {
      removeNames(networks, [net.name], 'network');
    }
  }
}

async function runObservation(observationName) {
  currentPhase = `observation ${observationName}`;
  const passwords = {
    pg: randomBytes(24).toString('hex'),
    ch: randomBytes(24).toString('hex'),
  };
  const net = createInternalNetwork(`o-${observationName.replaceAll('_', '-')}`);
  let store;
  try {
    store = startStores({
      tag: `o-${observationName}`,
      network: net.name,
      prefix: net.prefix,
      passwords,
    });
    await waitStoresReady(store, passwords);
    currentPhase = `apply synthetic database schemas for observation ${observationName}`;
    applyMigrations(store.names.pg);
    applyPrototypeSchema(store.names.pg);
    applyClickHouseInit(store.names.ch, passwords.ch);
    currentPhase = `run driver observation for ${observationName}`;
    const driverResult = runDriver({
      network: net.name,
      env: driverEnv({ store, passwords }),
      args: ['observe', '--scenario', observationName],
      label: `observe ${observationName}`,
      script: 'observe.mjs',
    });
    const parsed = requireDriverPass(driverResult, `observation-${observationName}`);
    const isolation = inspectIsolation({
      store,
      network: net.name,
      label: `observation ${observationName}`,
      driverEvidence: parsed.evidence?.isolation ?? null,
    });
    const summary = {
      scenario: observationName,
      status: parsed.status,
      assertions: parsed.assertions?.length ?? 0,
      versions: parsed.evidence?.versions,
      driverIsolation: parsed.evidence?.isolation,
      isolation,
    };
    writeReport(`cases/observation-${observationName}-summary.json`, summary);
    return summary;
  } catch (error) {
    try {
      const logs = {};
      for (const container of Object.values(store.names)) {
        try {
          logs[container] = dockerText(['logs', '--tail', '40', container]);
        } catch {
          // Container may already be absent.
        }
      }
      writeReport(`cases/observation-${observationName}-failure-logs.json`, logs);
    } catch {
      // Diagnostics must never mask the primary failure.
    }
    throw error;
  } finally {
    if (store) {
      removeStoreResources(store, net.name);
    } else {
      removeNames(networks, [net.name], 'network');
    }
  }
}

function cleanupAll() {
  removeNames(containers, [...containers], 'container');
  removeNames(volumes, [...volumes], 'volume');
  removeNames(networks, [...networks], 'network');
  const leftovers = {
    containers: dockerText([
      'ps',
      '-a',
      '--filter',
      `label=spectro.run=${runId}`,
      '--format',
      '{{.Names}}',
    ]),
    volumes: dockerText([
      'volume',
      'ls',
      '--filter',
      `label=spectro.run=${runId}`,
      '--format',
      '{{.Name}}',
    ]),
    networks: dockerText([
      'network',
      'ls',
      '--filter',
      `label=spectro.run=${runId}`,
      '--format',
      '{{.Name}}',
    ]),
  };
  return {
    removedContainers: [...removedResources.containers],
    removedVolumes: [...removedResources.volumes],
    removedNetworks: [...removedResources.networks],
    leftovers,
  };
}

const result = {
  status: 'FAIL',
  phase: currentPhase,
  runId,
  reportDir,
  startedAt: new Date().toISOString(),
  commands: ['bash experiments/cross-store-recovery/run.sh'],
  imageIDs: {},
  cases: [],
  observations: [],
  limitations: [
    'Offline synthetic PostgreSQL-only quota prototype combined with real JetStream, real ClickHouse events_v1, real processor writer/class code, and real alert delivery gateway/worker classes; production ingestion/processor/API do not yet implement the proposed quota/retention integration.',
    'Old replay invokes the real EventProcessor after the prototype skipped its projection; production processor has no pre-write expiry/admission-index gate, so expired replay still writes a ClickHouse version hidden only by the candidate query predicate and recovery floor. ADR-067 per-event processor admission resolution is not implemented or verified.',
    'Closed-scope and retired ClickHouse read denial is enforced by the driver-level scope-open gate and prototype visible_count, not by ClickHouse or the production Product API; raw ClickHouse retention queries still return unexpired rows for closed scopes, and AlertDeliveryWorker has no quota scope-aware outbound closure.',
    'Missing-old-key control restricts the restore keyring to digest key version 2 and verifies known-answer/broker/key-dependency failures without v1 material; public deterministic fixture keys remain in synthetic fixture input for digest generation, and no managed KMS, key service, rotation, or independent custody failure is tested.',
    'Checkpoint restore cases use single-event envelopes; the separate observation scenarios cover an old-plus-new two-event envelope through real JetStream/EventProcessor, but 100-item envelopes, ADR-059 symbolication/artifact replay, and ADR-062 occurrence/issue-lifecycle/regression/alert-rule evaluation are not exercised.',
    'Three genuine differing-cut pairs from two quiesced cut points are tested; arbitrary cut skew, mid-transaction/crash cuts, forged-store/unsigned-manifest tampering, and independent host failure domains are not covered.',
    'Visibility is evaluated with an explicit candidate ClickHouse retention predicate and recovery-floor gate; current production Product API has no logical-expiry predicate (ADR-067 remains proposed).',
    'Observational scenarios run the real JetStreamAdmissionSource, ProcessorWorker, EventProcessor, and ClickHouseProcessedEventWriter with injected deterministic clocks and instrumented call-recording wrappers; the prototype processor_apply/visible_count controls are separate experiment calls, not production ingestion/processor/API behavior. The driver candidate predicate, driver scope gate, and driver identity-anchored visibility helper are experiment-only and are not production read-path protection.',
    'Observation scenarios record the actual limitations of the current production path: expired single-event replays and expired mixed-envelope events are still written to ClickHouse and ACKed, fresh envelope headers renew ClickHouse admitted_at_ms, unexpired duplicates processed through a new envelope replace admitted_at_ms, and missing-identity events are written and ACKed; no admission port or logical expiry gate exists in production to prevent these outcomes.',
    'Observation exact-envelope duplicate checks rely on the real JetStream 120-second duplicate window and occur within seconds of the first publish; broker duplicate behaviour beyond that window, physical TTL/deletion/merge reclamation, and background merge timing are not exercised. ClickHouse versions report observed non-FINAL counts that background merges may later collapse.',
    'All containers share one Docker host (OrbStack) on separate fresh internal networks and volumes; this is not a separate host or independent failure domain.',
    'Checkpoint manifest is a synthetic externally compared file, not a cryptographically signed custody artifact or historical coverage proof.',
    'No real customer data, production/staging resources, online shadow, deployment, deletion, registration, or production schema changes were used.',
  ],
};

let checkpoint = undefined;
try {
  currentPhase = 'preflight';
  assert(
    !process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT,
    'Unset Docker endpoint overrides',
  );
  const contextName = dockerText(['context', 'show']);
  const endpoint = dockerText(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  assert(endpoint.startsWith('unix://'), 'Local Docker unix endpoint required');
  const dockerVersion = dockerText(['version', '--format', '{{.Server.Version}}']);
  for (const [role, image] of Object.entries(IMAGES)) {
    const id = dockerText(['image', 'inspect', image, '--format', '{{.Id}}']);
    assert(id.startsWith('sha256:'), `Local image ${image} is required without pulling`);
    result.imageIDs[role] = { image, id };
  }
  for (const required of [
    'packages/protocol/dist/src/index.js',
    'packages/pipeline/dist/index.js',
    'services/processor/dist/index.js',
  ]) {
    assert(existsSync(join(root, required)), `Build missing: ${required}`);
  }
  const sourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
  result.sourceRevision = sourceRevision;
  result.docker = { contextName, dockerVersion };

  mkdirSync(checkpointDir, { recursive: true, mode: 0o700 });
  mkdirSync(casesDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(reportDir, 'resolv.conf'),
    'nameserver 127.0.0.1\noptions timeout:1 attempts:1\n',
    { mode: 0o600 },
  );
  const fixtureOutput = execFileSync(
    process.execPath,
    [join(experimentDir, 'generate-fixtures.mjs')],
    { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  );
  const fixtures = JSON.parse(fixtureOutput);
  writeFileSync(join(reportDir, 'fixtures.json'), fixtureOutput, { mode: 0o600 });
  result.fixtureSHA256 = sha256(fixtureOutput);
  writeResources();

  currentPhase = 'start fresh source stores';
  const sourcePasswords = {
    pg: randomBytes(24).toString('hex'),
    ch: randomBytes(24).toString('hex'),
  };
  const sourceNet = createInternalNetwork('source');
  const sourceStore = startStores({
    tag: 'src',
    network: sourceNet.name,
    prefix: sourceNet.prefix,
    passwords: sourcePasswords,
  });
  await waitStoresReady(sourceStore, sourcePasswords);
  result.sourceIsolation = inspectIsolation({
    store: sourceStore,
    network: sourceNet.name,
    label: 'source',
    driverEvidence: null,
  });

  currentPhase = 'apply synthetic database schemas';
  applyMigrations(sourceStore.names.pg);
  applyPrototypeSchema(sourceStore.names.pg);
  applyClickHouseInit(sourceStore.names.ch, sourcePasswords.ch);

  currentPhase = 'source fixture early phase';
  const earlyResult = runDriver({
    network: sourceNet.name,
    env: driverEnv({ store: sourceStore, passwords: sourcePasswords }),
    args: ['source-setup', '--phase', 'early'],
    label: 'source fixture early phase',
  });
  requireDriverPass(earlyResult, 'source-early');

  currentPhase = 'export early ClickHouse checkpoint artifact';
  const columns = storedColumns(sourceStore.names.ch, sourcePasswords.ch);
  const earlyNative = exportChNative(sourceStore.names.ch, sourcePasswords.ch, columns);
  writeFileSync(join(checkpointDir, 'early-events.native'), earlyNative, { mode: 0o600 });

  currentPhase = 'export early PostgreSQL checkpoint artifact';
  const earlyPostgresDump = pgDump(sourceStore.names.pg);
  writeFileSync(join(checkpointDir, 'early-postgres.dump'), earlyPostgresDump, { mode: 0o600 });

  currentPhase = 'export early JetStream checkpoint artifact';
  const earlyBrokerResult = runDriver({
    network: sourceNet.name,
    env: driverEnv({ store: sourceStore, passwords: sourcePasswords }),
    args: ['broker-snapshot'],
    label: 'early broker snapshot capture',
  });
  const earlyBrokerParsed = requireDriverPass(earlyBrokerResult, 'snapshot-early-broker');
  const earlySnapshotArchive = Buffer.from(earlyBrokerParsed.archiveBase64, 'base64');
  assert.equal(
    sha256(earlySnapshotArchive),
    earlyBrokerParsed.sha256,
    'Early JetStream snapshot archive hash mismatch',
  );
  writeFileSync(join(checkpointDir, 'early-jetstream.snapshot'), earlySnapshotArchive, {
    mode: 0o600,
  });
  writeFileSync(
    join(checkpointDir, 'early-jetstream-meta.json'),
    `${JSON.stringify(earlyBrokerParsed.meta, null, 2)}\n`,
    { mode: 0o600 },
  );

  currentPhase = 'source fixture final phase';
  const finalResult = runDriver({
    network: sourceNet.name,
    env: driverEnv({ store: sourceStore, passwords: sourcePasswords }),
    args: ['source-setup', '--phase', 'final'],
    label: 'source fixture final phase',
  });
  requireDriverPass(finalResult, 'source-final');

  currentPhase = 'quiesced snapshot capture';
  const snapshotResult = runDriver({
    network: sourceNet.name,
    env: driverEnv({ store: sourceStore, passwords: sourcePasswords }),
    args: ['snapshot'],
    label: 'quiesced snapshot capture',
  });
  const snapshotParsed = requireDriverPass(snapshotResult, 'snapshot');
  const snapshotArchive = Buffer.from(snapshotParsed.archiveBase64, 'base64');
  assert.equal(
    sha256(snapshotArchive),
    snapshotParsed.state.snapshot.sha256,
    'JetStream snapshot archive hash mismatch',
  );
  writeFileSync(join(checkpointDir, 'jetstream.snapshot'), snapshotArchive, { mode: 0o600 });
  const postgresDump = pgDump(sourceStore.names.pg);
  writeFileSync(join(checkpointDir, 'postgres.dump'), postgresDump, { mode: 0o600 });
  const finalNative = exportChNative(sourceStore.names.ch, sourcePasswords.ch, columns);
  writeFileSync(join(checkpointDir, 'events.native'), finalNative, { mode: 0o600 });
  const ddl = chCreateTableQuery(sourceStore.names.ch, sourcePasswords.ch);
  const schemaSQL = `${ddl}\n`;
  writeFileSync(join(checkpointDir, 'events-schema.sql'), schemaSQL, { mode: 0o600 });
  const schemaSHA256 = sha256(ddl);
  const snapshotState = snapshotParsed.state;
  const manifest = {
    format: 1,
    kind: 'spectro-offline-c3-checkpoint',
    sourceRevision,
    trust: {
      signed: false,
      note: 'Unsigned synthetic manifest compared by content only; no signature, authenticated custody, or anti-tamper proof exists.',
    },
    fixture: {
      constants: fixtures.constants,
      policy: {
        minimumTrustedRevision: fixtures.policy.minimumTrustedRevision,
        requiredKeyVersions: fixtures.policy.requiredKeyVersions,
        retired: fixtures.policy.retired,
      },
      knownAnswerRefs: fixtures.knownAnswers.map(({ version, tag }) => ({ version, tag })),
      note: 'Synthetic offline manifest; carries versions/counts/hashes, not raw keys, payloads, secrets, or environment files.',
    },
    policy: {
      revision: 2,
      recoveryFloorMs: fixtures.constants.recoveryFloorMs,
      minimumTrustedRevision: fixtures.constants.minimumTrustedRevision,
      requiredKeyVersions: fixtures.policy.requiredKeyVersions,
      retired: fixtures.policy.retired,
    },
    toolVersions: {
      postgres: snapshotState.toolVersions.postgres,
      clickhouse: snapshotState.toolVersions.clickhouse,
      nats: snapshotState.toolVersions.nats,
    },
    stores: {
      postgres: {
        archive: 'postgres.dump',
        sha256: sha256(postgresDump),
        bytes: postgresDump.length,
        earlyArchive: 'early-postgres.dump',
        earlySHA256: sha256(earlyPostgresDump),
        migrations: snapshotState.postgres.migrations,
        quotaFunctions: snapshotState.postgres.quotaFunctions,
        quotaTables: snapshotState.postgres.quotaTables,
      },
      clickhouse: {
        archive: 'events.native',
        sha256: sha256(finalNative),
        bytes: finalNative.length,
        earlyArchive: 'early-events.native',
        earlySHA256: sha256(earlyNative),
        schemaArchive: 'events-schema.sql',
        schemaSHA256,
        storedColumns: snapshotState.clickhouse.storedColumns,
        physicalCount: snapshotState.clickhouse.physicalCount,
        finalCount: snapshotState.clickhouse.finalCount,
        canonicalGlobalSHA256: snapshotState.clickhouse.canonicalGlobalSHA256,
      },
      jetstream: {
        archive: 'jetstream.snapshot',
        sha256: snapshotState.snapshot.sha256,
        bytes: snapshotState.snapshot.bytes,
        earlyArchive: 'early-jetstream.snapshot',
        earlySHA256: sha256(earlySnapshotArchive),
        earlyMetaArchive: 'early-jetstream-meta.json',
        snapshotMeta: snapshotState.snapshot.meta,
        streamState: snapshotState.broker.streamState,
        consumerState: snapshotState.broker.consumerState,
      },
    },
    scopes: snapshotState.scopes,
    recoveryState: snapshotState.recoveryState,
    alerts: snapshotState.alerts,
    broker: snapshotState.broker,
  };
  writeFileSync(join(checkpointDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  const manifestSHA256 = sha256(`${JSON.stringify(manifest, null, 2)}\n`);
  result.checkpoint = {
    manifestSHA256,
    artifacts: {
      postgres: { bytes: postgresDump.length, sha256: sha256(postgresDump) },
      postgresEarly: { bytes: earlyPostgresDump.length, sha256: sha256(earlyPostgresDump) },
      clickhouse: { bytes: finalNative.length, sha256: sha256(finalNative) },
      clickhouseEarly: { bytes: earlyNative.length, sha256: sha256(earlyNative) },
      clickhouseSchemaSHA256: schemaSHA256,
      jetstream: { bytes: snapshotArchive.length, sha256: sha256(snapshotArchive) },
      jetstreamEarly: {
        bytes: earlySnapshotArchive.length,
        sha256: sha256(earlySnapshotArchive),
      },
    },
    versions: snapshotState.toolVersions,
    storeCounts: {
      postgresMigrations: snapshotState.postgres.migrations.length,
      quotaFunctions: snapshotState.postgres.quotaFunctions,
      quotaTables: snapshotState.postgres.quotaTables,
      clickhouseFinalRows: snapshotState.clickhouse.finalCount,
      clickhousePhysicalRows: snapshotState.clickhouse.physicalCount,
      brokerStoredMessages: snapshotState.broker.streamState.messages,
      brokerPending: snapshotState.broker.consumerState.num_pending,
      brokerAckPending: snapshotState.broker.consumerState.num_ack_pending,
    },
  };

  checkpoint = {
    postgresDump,
    finalNative,
    earlyNative,
    snapshotArchive,
    columns,
    schemaSHA256,
  };

  currentPhase = 'remove source resources before independent restore';
  removeStoreResources(sourceStore, sourceNet.name);

  for (const caseName of CASE_NAMES) {
    const summary = await runCase(caseName, checkpoint);
    result.cases.push(summary);
    result.cases.at(-1).ok = true;
  }
  for (const observationName of OBSERVATION_NAMES) {
    const summary = await runObservation(observationName);
    result.observations.push(summary);
    result.observations.at(-1).ok = true;
  }
  result.status = 'PASS';
  result.phase = 'complete';
} catch (error) {
  failed = true;
  result.status = 'FAIL';
  result.phase = currentPhase;
  result.error = error instanceof Error ? error.message : String(error);
  console.error(`FAIL at phase "${currentPhase}": ${result.error}`);
  try {
    const logs = {};
    for (const container of containers) {
      try {
        logs[container] = dockerText(['logs', '--tail', '30', container]);
      } catch {
        // Container may already be gone.
      }
    }
    writeReport('failure-logs.json', logs);
  } catch {
    // Diagnostics must never mask the primary failure.
  }
} finally {
  currentPhase = 'cleanup self-created resources';
  try {
    const cleanup = cleanupAll();
    result.cleanup = cleanup;
    const leftover =
      cleanup.leftovers.containers.length +
      cleanup.leftovers.volumes.length +
      cleanup.leftovers.networks.length;
    if (leftover !== 0 && !failed) {
      failed = true;
      result.status = 'FAIL';
      result.error = `Leftover self-created resources: ${JSON.stringify(cleanup.leftovers)}`;
    }
  } catch (error) {
    failed = true;
    result.status = 'FAIL';
    result.error = `Cleanup verification failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  result.finishedAt = new Date().toISOString();
  writeReport('result.json', result);
}

if (result.status === 'PASS') {
  console.log(
    `PASS - ${result.cases.length} offline synthetic cross-store cases and ` +
      `${result.observations.length} observation scenarios passed; report: ${reportDir}`,
  );
  console.log(`checkpoint manifest sha256: ${result.checkpoint?.manifestSHA256 ?? 'unavailable'}`);
  for (const item of result.cases) {
    console.log(`ok - case ${item.case}: ${item.assertions} assertions`);
  }
  for (const item of result.observations) {
    console.log(`ok - observation ${item.scenario}: ${item.assertions} assertions`);
  }
  console.log(
    `cleanup: ${result.cleanup.removedContainers.length} containers, ` +
      `${result.cleanup.removedVolumes.length} volumes, ` +
      `${result.cleanup.removedNetworks.length} networks removed; no self-created leftovers`,
  );
} else {
  process.exitCode = 1;
}
