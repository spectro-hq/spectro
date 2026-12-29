import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const selfHostedDirectory = join(root, 'infra/self-hosted');
const prepareScript = join(selfHostedDirectory, 'prepare.mjs');
const composeFile = join(selfHostedDirectory, 'compose.yaml');
const backupScript = join(selfHostedDirectory, 'backup.sh');
const smokeScript = join(root, 'scripts/smoke-self-hosted.mjs');

const STAGING_HOST_PATTERN =
  /staging\.spectrohq\.com|ingest-staging\.spectrohq\.com|dev-d0d6unpx3uzthqly|95I4nEuHy0XJ464GepfQxZmxiBeTHpqa/;
const ADR_067_ACTIVATION_PATTERN =
  /SPECTRO_QUOTA_ADMISSION_MODE|SPECTRO_EVENT_ADMISSION_MODE|SPECTRO_RETENTION_MODE|SPECTRO_SELF_SERVE_MODE|SPECTRO_QUOTA_KMS_|SPECTRO_QUOTA_S3_|SPECTRO_QUOTA_AWS_/;

// Private generated .env files are never read by scans: an operator .env
// contains secrets and must not be opened or leaked through test failures.
function collectFiles(directory, extensions) {
  const results = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '.env' || entry.name.endsWith('.env')) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, extensions));
    } else if (
      extensions === undefined ||
      extensions.some((extension) => entry.name.endsWith(extension))
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function serviceBlocks(compose) {
  const blocks = new Map();
  const headers = [...compose.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)];
  for (let index = 0; index < headers.length; index += 1) {
    const start = headers[index].index;
    const end = index + 1 < headers.length ? headers[index + 1].index : compose.length;
    blocks.set(headers[index][1], compose.slice(start, end));
  }
  return blocks;
}

function throwsWith(fn, fragment) {
  assert.throws(fn, (error) => String(error.stderr ?? error).includes(fragment));
}

test('repository-root LICENSE adopts FSL-1.1-MIT and preserves six MIT packages', () => {
  const rootLicensePath = join(root, 'LICENSE');
  assert.ok(existsSync(rootLicensePath), 'root LICENSE must exist after ADR-068 owner sign-off');
  assert.ok(!existsSync(join(root, 'LICENSE.md')), 'do not duplicate root LICENSE as LICENSE.md');
  const rootLicense = readFileSync(rootLicensePath, 'utf8');
  assert.match(rootLicense, /^# Functional Source License, Version 1\.1, MIT Future License$/m);
  assert.match(rootLicense, /^FSL-1\.1-MIT$/m);
  assert.match(rootLicense, /^Copyright 2026 roshanca\.com$/m);
  assert.match(rootLicense, /effective on the second anniversary/);
  assert.match(rootLicense, /under\s+the MIT license/);

  for (const pkg of ['protocol', 'types', 'core', 'browser', 'react', 'mcp']) {
    const pkgLicense = readFileSync(join(root, 'packages', pkg, 'LICENSE'), 'utf8');
    assert.match(pkgLicense, /MIT License/);
    assert.doesNotMatch(pkgLicense, /FSL-1\.1-MIT/);
  }

  const product = readFileSync(join(root, 'PRODUCT.md'), 'utf8');
  assert.match(product, /FSL-1\.1-MIT/);
  assert.match(product, /roshanca\.com/);
  assert.doesNotMatch(product, /Platform licensing remains undecided/);

  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.match(readme, /FSL-1\.1-MIT/);
  assert.match(readme, /roshanca\.com/);
});

test('ADR-068 and ADR-069 are Accepted and indexed in the ADR summary', () => {
  const adr068 = readFileSync(
    join(root, 'docs/adr/ADR-068_PLATFORM_LICENSE_RESOLUTION.md'),
    'utf8',
  );
  assert.match(
    adr068,
    /^Status: Accepted \(2026-12-29 — owner written legal sign-off recorded on #23: FSL-1\.1-MIT, copyright roshanca\.com, effective 2026-12-29 on main\)$/m,
  );
  assert.match(adr068, /^Date: 2026-12-29$/m);
  assert.match(adr068, /FSL-1\.1-MIT/);
  assert.match(adr068, /BSL 1\.1/);
  assert.match(adr068, /Elastic License 2\.0/);
  assert.match(adr068, /AGPL-3\.0-only/);
  assert.match(adr068, /Apache-2\.0/);
  assert.match(adr068, /Owner Legal Sign-Off Checklist/);
  assert.match(adr068, /second anniversary/);
  assert.match(adr068, /fourth anniversary/);
  assert.match(adr068, /substantial set of the software's features or functionality/);
  assert.match(adr068, /GitLab CE is MIT-licensed/);
  assert.doesNotMatch(adr068, /GitLab CE is (?:an |the )AGPL/);
  assert.match(adr068, /registered SPDX identifier/);
  assert.doesNotMatch(adr068, /^- \[ \]/m);

  const adr069 = readFileSync(
    join(root, 'docs/adr/ADR-069_SINGLE_HOST_SELF_HOSTED_COMMUNITY_PROFILE.md'),
    'utf8',
  );
  assert.match(
    adr069,
    /^Status: Accepted \(2026-12-29 — activated alongside ADR-068 under FSL-1\.1-MIT\)$/m,
  );
  assert.match(adr069, /^Date: 2026-12-29$/m);
  assert.match(adr069, /Auth0/);
  assert.match(adr069, /Keycloak/);
  assert.match(adr069, /Authentik/);
  assert.match(adr069, /Okta/);
  assert.match(adr069, /Dex/);
  assert.match(adr069, /2 vCPU/);
  assert.match(adr069, /4 vCPU/);
  assert.match(adr069, /never `down --volumes`|never part of an upgrade or rollback/);
  assert.match(adr069, /client_secret_post/);

  const index = readFileSync(join(root, 'docs/adr/SPECTRO_ADR_V1.md'), 'utf8');
  assert.match(index, /\| ADR-068 \| Accepted \(2026-12-29\): adopt `FSL-1\.1-MIT`/);
  assert.match(index, /\| ADR-069 \| Accepted \(2026-12-29\): single-host self-hosted/);
  assert.match(
    index,
    /\[ADR-068: Platform license resolution \(FSL-1\.1-MIT\)\]\(\.\/ADR-068_PLATFORM_LICENSE_RESOLUTION\.md\)/,
  );
  assert.match(
    index,
    /\[ADR-069: Single-host self-hosted community profile\]\(\.\/ADR-069_SINGLE_HOST_SELF_HOSTED_COMMUNITY_PROFILE\.md\)/,
  );

  for (const docPath of [
    'docs/operations/SELF_HOSTED_COMMUNITY.md',
    'infra/self-hosted/README.md',
  ]) {
    const content = readFileSync(join(root, docPath), 'utf8');
    assert.doesNotMatch(content, /Pending license \(ADR-068\)/);
    assert.match(content, /FSL-1\.1-MIT/);
  }
});

test('self-hosted preparation protects credentials, validates inputs, and refuses overwrite', () => {
  const directory = mkdtempSync(join(tmpdir(), 'spectro-self-hosted-test-'));
  const output = join(directory, '.env');
  const runPrepare = (args) =>
    execFileSync(process.execPath, [prepareScript, '--output', output, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
  const validArgs = [
    '--console-host',
    'a.example.com',
    '--ingest-host',
    'b.example.com',
    '--oidc-issuer',
    'https://id.example.com/',
    '--oidc-client-id',
    'smoke-client',
  ];

  const first = runPrepare(validArgs);
  const before = readFileSync(output, 'utf8');
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const credentials = [...before.matchAll(/(?:PASSWORD|CSRF_SECRET)=(s[a-f0-9]{64})/g)];
  assert.equal(credentials.length, 11);
  assert.equal(new Set(credentials.map((match) => match[1])).size, 11);
  assert.match(before, /POSTGRES_MIGRATOR_PASSWORD=s[a-f0-9]{64}\n/);
  assert.match(before, /NATS_ADMIN_PASSWORD=s[a-f0-9]{64}\n/);
  for (const match of credentials) assert.ok(!first.includes(match[1]));
  assert.match(before, /SPECTRO_OIDC_CLIENT_SECRET=\n/);
  assert.match(before, /CONSOLE_HOST=a\.example\.com\n/);
  assert.match(before, /INGEST_HOST=b\.example\.com\n/);
  assert.match(before, /SPECTRO_OIDC_ISSUER=https:\/\/id\.example\.com\/\n/);
  assert.match(before, /SPECTRO_OIDC_CLIENT_ID=smoke-client\n/);
  const alertKey = before.match(/SPECTRO_ALERT_SECRET_KEY=([A-Za-z0-9+/=]{44})/)?.[1];
  assert.ok(alertKey !== undefined);
  assert.equal(Buffer.from(alertKey, 'base64').byteLength, 32);
  assert.ok(!first.includes(alertKey));
  assert.ok(!STAGING_HOST_PATTERN.test(before) && !STAGING_HOST_PATTERN.test(first));

  throwsWith(() => runPrepare(validArgs), 'Refusing to overwrite');
  assert.equal(readFileSync(output, 'utf8'), before);

  const withHosts = (
    hostArgs,
    oidcArgs = ['--oidc-issuer', 'https://id.example.com/', '--oidc-client-id', 'smoke-client'],
  ) => [...hostArgs, ...oidcArgs];
  const withIssuer = (issuer) =>
    withHosts(
      ['--console-host', 'a.example.com', '--ingest-host', 'b.example.com'],
      ['--oidc-issuer', issuer, '--oidc-client-id', 'smoke-client'],
    );
  const withClientId = (clientId) =>
    withHosts(
      ['--console-host', 'a.example.com', '--ingest-host', 'b.example.com'],
      ['--oidc-issuer', 'https://id.example.com/', '--oidc-client-id', clientId],
    );

  throwsWith(
    () =>
      runPrepare(
        withHosts(['--console-host', 'bad host.example.com', '--ingest-host', 'b.example.com']),
      ),
    'bare hostname',
  );
  throwsWith(
    () =>
      runPrepare(
        withHosts(['--console-host', 'https://x.example.com', '--ingest-host', 'b.example.com']),
      ),
    'bare hostname',
  );
  throwsWith(
    () =>
      runPrepare(
        withHosts(['--console-host', 'a.example.com', '--ingest-host', 'x.example.com:8443']),
      ),
    'bare hostname',
  );
  throwsWith(
    () =>
      runPrepare(withHosts(['--console-host', 'a.example.com', '--ingest-host', 'a.example.com'])),
    'different hostnames',
  );
  throwsWith(() => runPrepare(withIssuer('http://id.example.com/')), 'must use HTTPS');
  throwsWith(
    () => runPrepare(withIssuer('https://id.example.com/?q=1')),
    'query string or fragment',
  );
  throwsWith(
    () => runPrepare(withIssuer('https://user:pass@id.example.com/')),
    'embedded credentials',
  );
  throwsWith(
    () => runPrepare(withIssuer('https://id.example.com/#frag')),
    'query string or fragment',
  );
  throwsWith(() => runPrepare(withIssuer('')), 'absolute HTTPS URL');
  throwsWith(() => runPrepare(withClientId('')), 'must not be empty');
  throwsWith(() => runPrepare(withClientId('bad id')), 'client-id');
  throwsWith(() => runPrepare(withClientId('bad$id')), 'client-id');
  throwsWith(() => runPrepare(withClientId('bad#id')), 'client-id');
  throwsWith(() => runPrepare(withClientId('bad"id')), 'client-id');
  throwsWith(() => runPrepare(withClientId("bad'id")), 'client-id');
  throwsWith(() => runPrepare(withClientId("'leading-quote")), 'client-id');
  throwsWith(() => runPrepare(withClientId('bad`id')), 'client-id');
  throwsWith(() => runPrepare(withClientId('bad\nid')), 'client-id');
  throwsWith(
    () => runPrepare(withIssuer('https://id.example.com/$VARIABLE')),
    'interpolation characters',
  );
  throwsWith(
    () => runPrepare(withIssuer("https://id.example.com/'quote")),
    'interpolation characters',
  );

  // Invalid raw inputs are never echoed back in error messages.
  try {
    runPrepare(withClientId('secret$fragment'));
    assert.fail('invalid client id must be rejected');
  } catch (error) {
    assert.ok(!String(error.stderr ?? error).includes('secret$fragment'));
  }

  // Hostnames are canonicalized to lowercase and the issuer is normalized.
  const secondOutput = join(directory, 'second.env');
  execFileSync(
    process.execPath,
    [
      prepareScript,
      '--output',
      secondOutput,
      '--console-host',
      'CONSOLE.Example.COM',
      '--ingest-host',
      'ingest.example.com',
      '--oidc-issuer',
      'https://id.example.com',
      '--oidc-client-id',
      'smoke-client',
    ],
    { stdio: 'pipe' },
  );
  const second = readFileSync(secondOutput, 'utf8');
  assert.match(second, /CONSOLE_HOST=console\.example\.com\n/);
  assert.match(second, /SPECTRO_OIDC_ISSUER=https:\/\/id\.example\.com\/\n/);

  const help = execFileSync(process.execPath, [prepareScript, '--help'], { encoding: 'utf8' });
  assert.match(help, /--console-host/);
  assert.match(help, /--ingest-host/);
  assert.match(help, /--oidc-issuer/);
  assert.match(help, /--oidc-client-id/);
  assert.match(help, /--output/);
});

test('self-hosted compose keeps a private data plane and a default-off ADR-067 posture', () => {
  const compose = readFileSync(composeFile, 'utf8');
  const blocks = serviceBlocks(compose);
  for (const name of ['postgres', 'clickhouse', 'nats', 'api', 'ingest', 'processor', 'web']) {
    assert.ok(blocks.has(name), `missing service block: ${name}`);
  }

  for (const [name, block] of blocks) {
    if (name === 'web') {
      assert.match(block, /ports:/);
      assert.match(block, /CADDY_HTTP_PORT/);
      assert.match(block, /CADDY_HTTPS_PORT/);
      assert.doesNotMatch(block, /POSTGRES_|CLICKHOUSE_|NATS_/);
    } else {
      assert.doesNotMatch(block, /^\s+ports:/m, `${name} must not publish ports`);
    }
  }

  assert.doesNotMatch(compose, ADR_067_ACTIVATION_PATTERN);
  assert.doesNotMatch(compose, STAGING_HOST_PATTERN);

  const natsAdminMatches = compose.match(/\bNATS_ADMIN_PASSWORD\b/g) ?? [];
  assert.equal(natsAdminMatches.length, 2, 'NATS_ADMIN_PASSWORD must appear exactly twice');
  assert.match(blocks.get('nats'), /\bNATS_ADMIN_PASSWORD\b/);
  for (const [name, block] of blocks) {
    if (name !== 'nats') {
      assert.doesNotMatch(
        block,
        /\bNATS_ADMIN_PASSWORD\b/,
        `${name} must not reference NATS_ADMIN_PASSWORD`,
      );
    }
  }

  assert.match(compose, /CLICKHOUSE_MEM_LIMIT:-\d+g|-3g/);
  assert.match(compose, /name: spectro-self-hosted/);
  assert.match(compose, /image: spectro-self-hosted-runtime:local/);
  assert.match(compose, /image: spectro-self-hosted-web:local/);
  assert.match(compose, /dockerfile: infra\/self-hosted\/Dockerfile/);
  assert.match(compose, /SPECTRO_OIDC_ISSUER: \$\{SPECTRO_OIDC_ISSUER:\?\}/);
  assert.match(compose, /SPECTRO_OIDC_CLIENT_ID: \$\{SPECTRO_OIDC_CLIENT_ID:\?\}/);

  // Host-side admin variables are mapped into the containers' standard
  // credential variables; scripts must use the container-side names.
  assert.match(blocks.get('postgres'), /POSTGRES_PASSWORD: \$\{POSTGRES_ADMIN_PASSWORD:\?\}/);
  assert.match(blocks.get('clickhouse'), /CLICKHOUSE_PASSWORD: \$\{CLICKHOUSE_ADMIN_PASSWORD:\?\}/);
});

test('self-hosted infra files carry no staging hosts and no ClickHouse retention keyword in SQL or shell', () => {
  const files = collectFiles(selfHostedDirectory, undefined);
  assert.ok(files.length > 0);
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(content, STAGING_HOST_PATTERN, file);
  }
  const sqlShellFiles = collectFiles(selfHostedDirectory, ['.sql', '.sh']);
  assert.ok(sqlShellFiles.length >= 4);
  for (const file of sqlShellFiles) {
    const content = readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /\bTTL\b/i, file);
  }
});

test('self-hosted bootstrap, grant, ClickHouse, and NATS files keep the hardened role model', () => {
  const postgresInit = readFileSync(join(selfHostedDirectory, 'postgres-init.sh'), 'utf8');
  assert.match(postgresInit, /CREATE ROLE spectro_migrator LOGIN[\s\S]*?NOSUPERUSER/);
  assert.match(postgresInit, /CREATE ROLE spectro_api LOGIN[\s\S]*?NOSUPERUSER/);
  assert.match(postgresInit, /CREATE ROLE spectro_ingest LOGIN[\s\S]*?NOSUPERUSER/);
  assert.match(postgresInit, /REVOKE ALL ON DATABASE spectro FROM PUBLIC/);
  assert.match(postgresInit, /REVOKE ALL ON SCHEMA public FROM PUBLIC/);
  assert.match(
    postgresInit,
    /REVOKE ALL ON TABLE public\.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest/,
  );
  assert.match(postgresInit, /ALTER ROLE spectro_ingest SET default_transaction_read_only = on/);
  assert.match(postgresInit, /GRANT CONNECT, CREATE ON DATABASE spectro TO spectro_migrator/);

  const grantIngest = readFileSync(join(selfHostedDirectory, 'grant-ingest.sh'), 'utf8');
  assert.match(grantIngest, /GRANT SELECT ON public\.project_write_keys TO spectro_ingest/);
  assert.match(
    grantIngest,
    /REVOKE ALL ON TABLE public\.control_plane_migrations FROM PUBLIC, spectro_api, spectro_ingest/,
  );
  assert.match(
    grantIngest,
    /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.%I TO spectro_api/,
  );

  const clickhouseInit = readFileSync(join(selfHostedDirectory, 'clickhouse-init.sh'), 'utf8');
  assert.match(clickhouseInit, /GRANT SELECT ON spectro\.events_v1 TO spectro_api/);
  assert.match(clickhouseInit, /GRANT INSERT, SELECT ON spectro\.events_v1 TO spectro_processor/);
  assert.doesNotMatch(clickhouseInit, /GRANT ALL/);
  assert.match(clickhouseInit, /\[ "\$\{#value\}" -eq 65 \]/);
  assert.match(clickhouseInit, /\*\[!0-9a-f\]\* \| ''\)/);

  const natsConf = readFileSync(join(selfHostedDirectory, 'nats.conf'), 'utf8');
  assert.match(natsConf, /max_payload: 1052672/);
  assert.match(natsConf, /user: ingest/);
  assert.match(natsConf, /user: processor/);
  assert.match(natsConf, /user: jetstream_admin/);
});

test('backup and smoke use the container-side credential variable names', () => {
  const backup = readFileSync(backupScript, 'utf8');
  assert.match(
    backup,
    /\$POSTGRES_PASSWORD\b/,
    'backup.sh must use the container-side POSTGRES_PASSWORD',
  );
  assert.match(
    backup,
    /\$CLICKHOUSE_PASSWORD\b/,
    'backup.sh must use the container-side CLICKHOUSE_PASSWORD',
  );
  assert.doesNotMatch(
    backup,
    /\$POSTGRES_ADMIN_PASSWORD\b|\$CLICKHOUSE_ADMIN_PASSWORD\b/,
    'backup.sh must not reference host-side-only admin variables inside containers',
  );

  const smoke = readFileSync(smokeScript, 'utf8');
  assert.match(
    smoke,
    /\$POSTGRES_PASSWORD\b/,
    'smoke must use the container-side POSTGRES_PASSWORD',
  );
  assert.match(
    smoke,
    /\$CLICKHOUSE_PASSWORD\b/,
    'smoke must use the container-side CLICKHOUSE_PASSWORD',
  );
  assert.doesNotMatch(
    smoke,
    /\$POSTGRES_ADMIN_PASSWORD\b|\$CLICKHOUSE_ADMIN_PASSWORD\b/,
    'smoke must not reference host-side-only admin variables inside containers',
  );
});

test('self-hosted compose validates with docker compose config --quiet when docker is available', (t) => {
  if (spawnSync('docker', ['--version'], { encoding: 'utf8' }).status !== 0) {
    t.skip('docker CLI not available on this machine');
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), 'spectro-self-hosted-config-'));
  const envPath = join(directory, '.env');
  execFileSync(
    process.execPath,
    [
      prepareScript,
      '--output',
      envPath,
      '--console-host',
      'console.example.com',
      '--ingest-host',
      'ingest.example.com',
      '--oidc-issuer',
      'https://id.example.com/',
      '--oidc-client-id',
      'config-test-client',
    ],
    { stdio: 'pipe' },
  );
  appendFileSync(envPath, 'SPECTRO_OIDC_CLIENT_SECRET=config-test-secret\n');
  execFileSync(
    'docker',
    ['compose', '--env-file', envPath, '--file', composeFile, 'config', '--quiet'],
    { stdio: 'pipe' },
  );
});

test('self-hosted backup script is executable, parses, rejects in-repo outputs, and never removes volumes', () => {
  assert.ok((statSync(backupScript).mode & 0o111) !== 0, 'backup.sh must be executable');
  const backup = readFileSync(backupScript, 'utf8');
  assert.match(backup, /umask 077/);
  assert.match(backup, /set -euo pipefail/);
  assert.match(backup, /pg_dump -Fc/);
  assert.match(backup, /--globals-only/);
  assert.match(backup, /events\.native/);
  assert.match(backup, /MANIFEST\.txt/);
  assert.match(backup, /SHA256SUMS/);
  assert.match(backup, /mkdir -m 700/);
  assert.match(backup, /openssl rand -hex 4/);
  assert.match(backup, /SHOW CREATE TABLE spectro\.events_v1 FORMAT TSVRaw/);
  assert.doesNotMatch(backup, /SHOW CREATE DATABASE/, 'no redundant database DDL export');
  assert.match(backup, /CREATE DATABASE IF NOT EXISTS spectro;/);
  assert.match(backup, /XDG_DATA_HOME/);
  assert.match(backup, /pwd -P/, 'output dirs must be resolved physically against the repo root');
  assert.match(backup, /resolve_physical/);
  assert.doesNotMatch(backup, /down\s+--volumes/, 'backup.sh must never remove volumes');
  assert.doesNotMatch(backup, /\bTTL\b/i);
  assert.equal(spawnSync('bash', ['-n', backupScript], { encoding: 'utf8' }).status, 0);
  const help = execFileSync('bash', [backupScript, '--help'], { encoding: 'utf8' });
  assert.match(help, /--output-dir/);
  assert.match(help, /--project/);
  assert.match(help, /--compose-file/);

  const rejected = spawnSync('bash', [backupScript, '--output-dir', join(root, 'backups')], {
    encoding: 'utf8',
  });
  assert.notEqual(rejected.status, 0, 'backup.sh must reject an in-repo output directory');
  assert.match(
    String(rejected.stderr),
    /refusing to write backups inside the repository/,
    'the rejection must name the repository build-context hazard',
  );

  // An external symlink pointing inside the repository must be rejected too:
  // the physical (pwd -P) resolution must catch what a lexical check misses.
  const linkDirectory = mkdtempSync(join(tmpdir(), 'spectro-backup-link-'));
  const linkPath = join(linkDirectory, 'into-repo');
  symlinkSync(join(root, 'infra', 'staging'), linkPath);
  const symlinkRejected = spawnSync('bash', [backupScript, '--output-dir', linkPath], {
    encoding: 'utf8',
  });
  assert.notEqual(
    symlinkRejected.status,
    0,
    'backup.sh must reject a symlinked output directory pointing inside the repository',
  );
  assert.match(String(symlinkRejected.stderr), /refusing to write backups inside the repository/);
});

test('operator guide documents the quiesced capture, drill readiness, and required OIDC method', () => {
  const guide = readFileSync(join(root, 'docs/operations/SELF_HOSTED_COMMUNITY.md'), 'utf8');
  assert.match(guide, /POSTGRES_DB=drill/);
  assert.match(guide, /pg_isready -h 127\.0\.0\.1 -t 1 -U drill_admin -d drill/);
  assert.match(guide, /deadline=\$\(\( \$\(date \+%s\) \+ 30 \)\)/);
  assert.match(guide, /test "\$ready" = true/);
  assert.match(guide, /--multiquery/);
  assert.match(guide, /\/var\/backups\/spectro\/artifacts-data\.tar\.gz/);
  assert.match(guide, /client_secret_post` is required/);
  assert.match(guide, /up -d --force-recreate api processor/);
  assert.match(guide, /stop web api ingest/);
  assert.match(guide, /status\.js/);
  assert.match(guide, /pending\/ackPending|pending and ackPending/);
});

test('self-hosted smoke script parses, isolates itself, and scopes teardown to its own project', () => {
  assert.equal(
    spawnSync(process.execPath, ['--check', smokeScript], { encoding: 'utf8' }).status,
    0,
  );
  const smoke = readFileSync(smokeScript, 'utf8');
  assert.match(smoke, /spectro-self-hosted-smoke-/);
  assert.match(smoke, /NODE_EXTRA_CA_CERTS/);
  assert.match(smoke, /hasValidPostedClientSecret/);
  assert.doesNotMatch(smoke, /Basic\\\\s\+/);
  assert.match(smoke, /mock OIDC must reject Basic-only token auth/);
  assert.match(smoke, /config', '--quiet'/);
  assert.match(smoke, /\.well-known\/openid-configuration/);
  assert.match(smoke, /__Host-spectro-session/);
  assert.match(smoke, /x-spectro-key/);

  // Certificate generation: directories exist before openssl runs, CSR
  // extensions are separate from certificate-signing extensions, and the
  // leaf SAN covers the health-check hostname and loopback IP.
  assert.match(smoke, /mkdirSync\(certsDir, \{ recursive: true \}\)/);
  assert.match(smoke, /mkdirSync\(mockDir, \{ recursive: true \}\)/);
  assert.match(smoke, /leaf-sign\.cnf/);
  assert.match(smoke, /req_extensions = v3_leaf_csr/);
  assert.match(smoke, /IP:127\.0\.0\.1/);
  assert.match(smoke, /https:\/\/oidc-mock:8443\/\.well-known\/openid-configuration/);
  assert.doesNotMatch(smoke, /https:\/\/127\.0\.0\.1:8443\/\.well-known\/openid-configuration/);

  // Isolation: project-scoped image tags, loopback-only host ports with
  // !override, and a minimal allowlisted interpolation environment.
  assert.match(smoke, /image: spectro-self-hosted-runtime:\$\{projectName\}/);
  assert.match(smoke, /image: spectro-self-hosted-web:\$\{projectName\}/);
  assert.match(smoke, /ports: !override/);
  assert.match(smoke, /127\.0\.0\.1:\$\{httpPort\}:80/);
  assert.match(smoke, /127\.0\.0\.1:\$\{httpsPort\}:443/);
  assert.match(smoke, /127\.0\.0\.1:\$\{oidcPort\}:8443/);
  assert.match(smoke, /function isolatedDockerEnv\(\)/);
  assert.match(smoke, /name\.startsWith\('DOCKER_'\)/);

  // The mock provider validates the client secret and PKCE S256, and the
  // login assertion resolves the relative Location against the Console origin.
  assert.match(smoke, /hasValidPostedClientSecret/);
  assert.match(smoke, /clientSecret/);
  assert.match(smoke, /codeChallenge/);
  assert.match(smoke, /new URL\(response\.headers\.location \?\? '', CONSOLE_ORIGIN\)/);

  // Diagnostics redact secrets and teardown preserves recovery info on failure.
  assert.match(smoke, /function redact\(/);
  assert.match(smoke, /rmSync\(tempDir/);
  // A failed teardown must never exit 0: the failure branch sets exitCode 1
  // while keeping the recovery instructions.
  const teardownSource = smoke.slice(smoke.indexOf('function teardown()'));
  assert.match(teardownSource, /teardown failed/);
  assert.match(teardownSource, /process\.exitCode = 1;/);

  // The smoke script may name staging hosts only inside its own defensive
  // assertion that the generated .env never contains them.
  const smokeWithoutEnvGuards = smoke
    .split('\n')
    .filter((line) => !line.includes('assert.doesNotMatch(generatedEnv'))
    .join('\n');
  assert.doesNotMatch(smokeWithoutEnvGuards, STAGING_HOST_PATTERN);
});
