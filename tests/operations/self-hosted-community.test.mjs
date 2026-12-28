import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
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

function collectFiles(directory, extensions) {
  const results = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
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

test('no repository-root license file exists and PRODUCT.md keeps licensing undecided', () => {
  assert.ok(!existsSync(join(root, 'LICENSE')), 'no root LICENSE may exist before owner sign-off');
  assert.ok(
    !existsSync(join(root, 'LICENSE.md')),
    'no root LICENSE.md may exist before owner sign-off',
  );
  const product = readFileSync(join(root, 'PRODUCT.md'), 'utf8');
  assert.match(
    product,
    /Platform licensing remains undecided; do not add a repository-wide license\./,
  );
});

test('ADR-068 and ADR-069 are Proposed and indexed in the ADR summary', () => {
  const adr068 = readFileSync(
    join(root, 'docs/adr/ADR-068_PLATFORM_LICENSE_RESOLUTION.md'),
    'utf8',
  );
  assert.match(
    adr068,
    /^Status: Proposed — awaiting human maintainer written legal approval \(do NOT add root LICENSE before sign-off\)$/m,
  );
  assert.match(adr068, /^Date: 2026-12-29$/m);
  assert.match(adr068, /FSL-1\.1-MIT/);
  assert.match(adr068, /BSL 1\.1/);
  assert.match(adr068, /Elastic License 2\.0/);
  assert.match(adr068, /AGPL-3\.0-only/);
  assert.match(adr068, /Apache-2\.0/);
  assert.match(adr068, /Owner Legal Sign-Off Checklist/);
  assert.match(adr068, /NO root `LICENSE` exists today/);

  const adr069 = readFileSync(
    join(root, 'docs/adr/ADR-069_SINGLE_HOST_SELF_HOSTED_COMMUNITY_PROFILE.md'),
    'utf8',
  );
  assert.match(adr069, /^Status: Proposed — ready for owner activation alongside ADR-068$/m);
  assert.match(adr069, /^Date: 2026-12-29$/m);
  assert.match(adr069, /Auth0/);
  assert.match(adr069, /Keycloak/);
  assert.match(adr069, /Authentik/);
  assert.match(adr069, /Okta/);
  assert.match(adr069, /Dex/);
  assert.match(adr069, /2 vCPU/);
  assert.match(adr069, /4 vCPU/);
  assert.match(adr069, /never `down --volumes`|never part of an upgrade or rollback/);

  const index = readFileSync(join(root, 'docs/adr/SPECTRO_ADR_V1.md'), 'utf8');
  assert.match(index, /\| ADR-068 \| Proposed — awaiting human maintainer written legal approval/);
  assert.match(index, /\| ADR-069 \| Proposed — ready for owner activation alongside ADR-068/);
  assert.match(
    index,
    /\[ADR-068 \(proposed — awaiting human maintainer written legal approval\): Platform license resolution\]\(\.\/ADR-068_PLATFORM_LICENSE_RESOLUTION\.md\)/,
  );
  assert.match(
    index,
    /\[ADR-069 \(proposed — ready for owner activation alongside ADR-068\): Single-host self-hosted community profile\]\(\.\/ADR-069_SINGLE_HOST_SELF_HOSTED_COMMUNITY_PROFILE\.md\)/,
  );
});

test('self-hosted preparation protects credentials, validates inputs, and refuses overwrite', () => {
  const directory = mkdtempSync(join(tmpdir(), 'spectro-self-hosted-test-'));
  const output = join(directory, '.env');
  const runPrepare = (args) =>
    execFileSync(process.execPath, [prepareScript, '--output', output, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    });

  const first = runPrepare([
    '--console-host',
    'a.example.com',
    '--ingest-host',
    'b.example.com',
    '--oidc-issuer',
    'https://id.example.com/',
    '--oidc-client-id',
    'smoke-client',
  ]);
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

  throwsWith(() => runPrepare([]), 'Refusing to overwrite');
  assert.equal(readFileSync(output, 'utf8'), before);

  throwsWith(() => runPrepare(['--console-host', 'bad host.example.com']), 'bare hostname');
  throwsWith(() => runPrepare(['--console-host', 'https://x.example.com']), 'bare hostname');
  throwsWith(() => runPrepare(['--ingest-host', 'x.example.com:8443']), 'bare hostname');
  throwsWith(() => runPrepare(['--oidc-issuer', 'http://id.example.com/']), 'must use HTTPS');
  throwsWith(
    () => runPrepare(['--oidc-issuer', 'https://id.example.com/?q=1']),
    'query string or fragment',
  );
  throwsWith(
    () => runPrepare(['--oidc-issuer', 'https://user:pass@id.example.com/']),
    'embedded credentials',
  );
  throwsWith(
    () => runPrepare(['--oidc-issuer', 'https://id.example.com/#frag']),
    'query string or fragment',
  );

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

  const natsConf = readFileSync(join(selfHostedDirectory, 'nats.conf'), 'utf8');
  assert.match(natsConf, /max_payload: 1052672/);
  assert.match(natsConf, /user: ingest/);
  assert.match(natsConf, /user: processor/);
  assert.match(natsConf, /user: jetstream_admin/);
});

test('self-hosted compose validates with docker compose config --quiet when docker is available', () => {
  if (spawnSync('docker', ['--version'], { encoding: 'utf8' }).status !== 0) {
    return; // Optional guard: docker CLI not present on this machine.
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

test('self-hosted backup script is executable, parses, and never removes volumes', () => {
  assert.ok((statSync(backupScript).mode & 0o111) !== 0, 'backup.sh must be executable');
  const backup = readFileSync(backupScript, 'utf8');
  assert.match(backup, /umask 077/);
  assert.match(backup, /set -euo pipefail/);
  assert.match(backup, /pg_dump -Fc/);
  assert.match(backup, /--globals-only/);
  assert.match(backup, /events\.native/);
  assert.match(backup, /MANIFEST\.txt/);
  assert.match(backup, /SHA256SUMS/);
  assert.match(backup, /chmod 0700/);
  assert.doesNotMatch(backup, /down\s+--volumes/, 'backup.sh must never remove volumes');
  assert.doesNotMatch(backup, /\bTTL\b/i);
  assert.equal(spawnSync('bash', ['-n', backupScript], { encoding: 'utf8' }).status, 0);
  const help = execFileSync('bash', [backupScript, '--help'], { encoding: 'utf8' });
  assert.match(help, /--output-dir/);
  assert.match(help, /--project/);
  assert.match(help, /--compose-file/);
});

test('self-hosted smoke script parses and scopes teardown to its own project', () => {
  assert.equal(
    spawnSync(process.execPath, ['--check', smokeScript], { encoding: 'utf8' }).status,
    0,
  );
  const smoke = readFileSync(smokeScript, 'utf8');
  assert.match(smoke, /spectro-self-hosted-smoke-/);
  assert.match(smoke, /NODE_EXTRA_CA_CERTS/);
  assert.match(smoke, /config', '--quiet'/);
  assert.match(smoke, /\.well-known\/openid-configuration/);
  assert.match(smoke, /__Host-spectro-session/);
  assert.match(smoke, /x-spectro-key/);
  // The smoke script may name staging hosts only inside its own defensive
  // assertion that the generated .env never contains them.
  const smokeWithoutEnvGuards = smoke
    .split('\n')
    .filter((line) => !line.includes('assert.doesNotMatch(generatedEnv'))
    .join('\n');
  assert.doesNotMatch(smokeWithoutEnvGuards, STAGING_HOST_PATTERN);
});
