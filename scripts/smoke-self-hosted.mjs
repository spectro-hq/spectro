#!/usr/bin/env node
// Clean-start end-to-end smoke verification for the single-host self-hosted
// community profile (ADR-069).
//
// The base infra/self-hosted/compose.yaml stays 100% unmodified and
// production-strict. This script:
//   1. generates a fresh .env via infra/self-hosted/prepare.mjs in a temp dir,
//   2. generates an ephemeral self-signed CA and leaf certificate covering
//      console.localhost, ingest.localhost, oidc-mock, and 127.0.0.1,
//   3. writes a temp overlay Compose file that pins project-scoped image tags,
//      binds host ports to 127.0.0.1, mounts the smoke Caddyfile and
//      certificates, and adds a local HTTPS mock OIDC provider
//      (Discovery + Authorization + Token + JWKS) on the same Compose network,
//      with NODE_EXTRA_CA_CERTS set only in that smoke-only overlay for api,
//   4. verifies the base compose file passes "docker compose config --quiet"
//      alone and with the smoke overlay,
//   5. builds and starts a unique temporary project (spectro-self-hosted-smoke-*),
//      with host traffic only on ephemeral high ports bound to 127.0.0.1 and a
//      minimal allowlisted interpolation environment,
//   6. verifies /health, the migration ledger, least-privilege database
//      boundaries, a real OIDC Authorization Code + PKCE login, provisioning,
//      envelope admission (202), and end-to-end event delivery,
//   7. tears down only the unique temporary project and removes the temp dir.
//
// It never prints secrets or .env contents and never touches the production
// profile's environment file or its :local images.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const baseCompose = resolve(root, 'infra/self-hosted/compose.yaml');
const prepareScript = resolve(root, 'infra/self-hosted/prepare.mjs');
const migrationsDirectory = resolve(root, 'apps/api/migrations');
const baseCaddyfile = resolve(root, 'infra/self-hosted/Caddyfile');

const CONSOLE_ORIGIN = 'https://console.localhost';
const SMOKE_OIDC_CLIENT_ID = 'smoke-client';
const SMOKE_OIDC_CLIENT_SECRET = 'smoke-secret';
const OIDC_MOCK_HOST = 'oidc-mock:8443';
const OIDC_MOCK_ISSUER = `https://${OIDC_MOCK_HOST}/`;

const projectName = `spectro-self-hosted-smoke-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
const tempDir = mkdtempSync(join(tmpdir(), 'spectro-self-hosted-smoke-'));
const envPath = join(tempDir, '.env');
const certsDir = join(tempDir, 'certs');
const mockDir = join(tempDir, 'oidc-mock');
const overlayPath = join(tempDir, 'compose.smoke.yaml');
const caddyfileOverlayPath = join(tempDir, 'Caddyfile');
mkdirSync(certsDir, { recursive: true });
mkdirSync(mockDir, { recursive: true });

const SMOKE_PROJECT_PATTERN = /^spectro-self-hosted-smoke-[a-z0-9-]+$/;
assert.match(projectName, SMOKE_PROJECT_PATTERN);

let httpPort;
let httpsPort;
let oidcPort;

const SECRET_PATTERNS = [
  /s[a-f0-9]{64}/g,
  /spk_[A-Za-z0-9_-]{43}/g,
  /__Host-spectro-[a-z-]+=[^;\s"']+/g,
  /(?:PASSWORD|CSRF_SECRET|ALERT_SECRET_KEY|CLIENT_SECRET|code_verifier)=[^\s"']+/g,
];

function redact(text) {
  let result = text;
  for (const pattern of SECRET_PATTERNS) result = result.replace(pattern, '[REDACTED]');
  return result;
}

function log(message) {
  process.stdout.write(`[smoke] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[smoke] FAILED: ${redact(message)}\n`);
  process.exitCode = 1;
  throw new Error(redact(message));
}

function errorSummary(body, status) {
  try {
    const parsed = JSON.parse(body);
    return parsed.error === undefined ? `http ${status}` : JSON.stringify(parsed.error);
  } catch {
    return `http ${status}`;
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function freePort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert.ok(address !== null && typeof address === 'object');
      const { port } = address;
      server.close(() => resolvePromise(port));
    });
  });
}

// Docker compose interpolation must come only from the generated smoke .env.
// Passing a minimal allowlisted environment prevents inherited shell variables
// (POSTGRES_*, CLICKHOUSE_*, NATS_*, SPECTRO_*, CONSOLE_HOST, INGEST_HOST,
// CADDY_*, COMPOSE_*) from superseding smoke credentials, hosts, and ports.
function isolatedDockerEnv() {
  const env = {};
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith('DOCKER_') && value !== undefined) env[name] = value;
  }
  return env;
}

async function run(description, file, args, options = {}) {
  log(description);
  const result = spawnSync(file, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    fail(
      `${description} exited with ${result.status ?? 'signal'}: ${String(result.stderr ?? '').trim()}`,
    );
  }
  return result;
}

function runDocker(description, args, options = {}) {
  return run(description, 'docker', args, { env: isolatedDockerEnv(), ...options });
}

function composeArgs(extra) {
  return [
    'compose',
    '--project-name',
    projectName,
    '--env-file',
    envPath,
    '--file',
    baseCompose,
    '--file',
    overlayPath,
    ...extra,
  ];
}

function composeExec(service, command) {
  return spawnSync('docker', composeArgs(['exec', '-T', service, 'sh', '-c', command]), {
    encoding: 'utf8',
    timeout: 120_000,
    env: isolatedDockerEnv(),
  });
}

function httpsRequest({ port, servername, method = 'GET', path = '/', headers = {}, body }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = https.request(
      {
        host: '127.0.0.1',
        port,
        servername,
        method,
        path,
        headers: { host: servername, ...headers },
        ca: readFileSync(join(certsDir, 'ca.crt')),
        rejectUnauthorized: true,
        timeout: 30_000,
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolvePromise({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    request.on('timeout', () => request.destroy(new Error('request timed out')));
    request.on('error', rejectPromise);
    if (body !== undefined) request.write(body);
    request.end();
  });
}

function absorbCookies(jar, hostname, setCookieHeaders) {
  for (const header of setCookieHeaders ?? []) {
    const [pair] = header.split(';');
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const entry = jar.get(hostname) ?? new Map();
    entry.set(name, value);
    jar.set(hostname, entry);
  }
}

function cookieHeader(jar, hostname) {
  const entry = jar.get(hostname);
  if (entry === undefined || entry.size === 0) return undefined;
  return [...entry.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

function uuidv7(nowMs) {
  const bytes = randomBytes(16);
  const ms = BigInt(nowMs);
  bytes.writeUInt32BE(Number(ms >> 16n), 0);
  bytes.writeUInt16BE(Number(ms & 0xffffn), 4);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const MOCK_SERVER_SOURCE = `import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';

const issuer = process.env.SPECTRO_OIDC_ISSUER;
const clientId = process.env.SPECTRO_OIDC_CLIENT_ID;
const clientSecret = process.env.SPECTRO_OIDC_CLIENT_SECRET;
const port = Number(process.env.SPECTRO_OIDC_MOCK_PORT ?? 8443);
const tlsKey = readFileSync(process.env.SPECTRO_OIDC_TLS_KEY);
const tlsCert = readFileSync(process.env.SPECTRO_OIDC_TLS_CERT);

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
const jwk = publicKey.export({ format: 'jwk' });
const kid = createHash('sha256').update(jwk.n).digest('base64url').slice(0, 16);
const codes = new Map();

const base64url = (value) => Buffer.from(value).toString('base64url');

function signIdToken(nonce) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid, typ: 'JWT' };
  const payload = {
    iss: issuer,
    sub: 'smoke-user',
    aud: clientId,
    nonce,
    email: 'smoke@example.com',
    email_verified: true,
    iat: now,
    exp: now + 600,
  };
  const signingInput = [header, payload].map((part) => base64url(JSON.stringify(part))).join('.');
  const signature = createSign('RSA-SHA256').update(signingInput).end().sign(privateKey);
  return signingInput + '.' + base64url(signature);
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

function sendRedirect(response, location) {
  response.writeHead(302, { location, 'cache-control': 'no-store' });
  response.end();
}

function readBody(request) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    request.on('error', rejectPromise);
  });
}

function hasValidPostedClientSecret(request, body) {
  if (request.headers.authorization !== undefined) return false;
  return body.get('client_secret') === clientSecret;
}

const server = createServer({ key: tlsKey, cert: tlsCert }, async (request, response) => {
  const url = new URL(request.url ?? '/', issuer);
  try {
    if (url.pathname === '/.well-known/openid-configuration') {
      return sendJson(response, 200, {
        issuer,
        authorization_endpoint: issuer + 'authorize',
        token_endpoint: issuer + 'token',
        jwks_uri: issuer + 'jwks',
        userinfo_endpoint: issuer + 'userinfo',
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['openid', 'email'],
      });
    }
    if (url.pathname === '/jwks') {
      return sendJson(response, 200, { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] });
    }
    if (url.pathname === '/authorize') {
      if (url.searchParams.get('response_type') !== 'code') {
        return sendJson(response, 400, { error: 'unsupported_response_type' });
      }
      const state = url.searchParams.get('state');
      const nonce = url.searchParams.get('nonce');
      const codeChallenge = url.searchParams.get('code_challenge');
      const redirectUri = url.searchParams.get('redirect_uri');
      if (state === null || nonce === null || codeChallenge === null || redirectUri === null) {
        return sendJson(response, 400, { error: 'invalid_request' });
      }
      const code = base64url(randomBytes(24));
      codes.set(code, { nonce, codeChallenge });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      target.searchParams.set('state', state);
      return sendRedirect(response, target.href);
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      const body = new URLSearchParams(await readBody(request));
      if (body.get('client_id') !== clientId || !hasValidPostedClientSecret(request, body)) {
        return sendJson(response, 401, { error: 'invalid_client' });
      }
      const code = body.get('code');
      const entry = code === null ? undefined : codes.get(code);
      if (body.get('grant_type') !== 'authorization_code' || entry === undefined) {
        return sendJson(response, 400, { error: 'invalid_grant' });
      }
      const verifier = body.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (challenge !== entry.codeChallenge) {
        return sendJson(response, 400, { error: 'invalid_grant' });
      }
      codes.delete(code);
      return sendJson(response, 200, {
        access_token: base64url(randomBytes(24)),
        token_type: 'Bearer',
        expires_in: 600,
        id_token: signIdToken(entry.nonce),
      });
    }
    if (url.pathname === '/userinfo') {
      return sendJson(response, 200, {
        sub: 'smoke-user',
        email: 'smoke@example.com',
        email_verified: true,
      });
    }
    return sendJson(response, 404, { error: 'not_found' });
  } catch {
    return sendJson(response, 500, { error: 'server_error' });
  }
});

server.listen(port, '0.0.0.0');
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
});
`;

// The CSR extensions and the certificate-signing extensions are separate:
// authorityKeyIdentifier is only valid when the issuer CA exists, so it lives
// in the signing config, never in the CSR request config.
function writeOpensslConfigs() {
  writeFileSync(
    join(tempDir, 'ca.cnf'),
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_ca',
      'prompt = no',
      '[dn]',
      'CN = spectro-self-hosted smoke CA',
      '[v3_ca]',
      'basicConstraints = critical,CA:TRUE',
      'keyUsage = critical,keyCertSign,cRLSign',
      'subjectKeyIdentifier = hash',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(tempDir, 'leaf.cnf'),
    [
      '[req]',
      'distinguished_name = dn',
      'req_extensions = v3_leaf_csr',
      'prompt = no',
      '[dn]',
      'CN = spectro-self-hosted smoke leaf',
      '[v3_leaf_csr]',
      'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage = serverAuth',
      'subjectAltName = DNS:console.localhost,DNS:ingest.localhost,DNS:oidc-mock,IP:127.0.0.1',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(tempDir, 'leaf-sign.cnf'),
    [
      '[req]',
      'distinguished_name = dn',
      'prompt = no',
      '[dn]',
      'CN = spectro-self-hosted smoke leaf',
      '[v3_leaf_sign]',
      'basicConstraints = critical,CA:FALSE',
      'keyUsage = critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage = serverAuth',
      'subjectAltName = DNS:console.localhost,DNS:ingest.localhost,DNS:oidc-mock,IP:127.0.0.1',
      'subjectKeyIdentifier = hash',
      'authorityKeyIdentifier = keyid,issuer',
      '',
    ].join('\n'),
  );
}

function writeOverlayCompose() {
  const overlay = [
    'services:',
    '  api:',
    `    image: spectro-self-hosted-runtime:${projectName}`,
    '    environment:',
    '      NODE_EXTRA_CA_CERTS: /certs/ca.crt',
    '    volumes:',
    `      - ${certsDir}:/certs:ro`,
    '  ingest:',
    `    image: spectro-self-hosted-runtime:${projectName}`,
    '  processor:',
    `    image: spectro-self-hosted-runtime:${projectName}`,
    '  migrate:',
    `    image: spectro-self-hosted-runtime:${projectName}`,
    '  web:',
    `    image: spectro-self-hosted-web:${projectName}`,
    '    ports: !override',
    `      - '127.0.0.1:${httpPort}:80'`,
    `      - '127.0.0.1:${httpsPort}:443'`,
    '    volumes:',
    `      - ${caddyfileOverlayPath}:/etc/caddy/Caddyfile:ro`,
    `      - ${certsDir}:/certs:ro`,
    '  oidc-mock:',
    '    image: node:22-bookworm-slim',
    "    command: ['node', '/mock/server.mjs']",
    '    restart: "no"',
    '    environment:',
    `      SPECTRO_OIDC_ISSUER: '${OIDC_MOCK_ISSUER}'`,
    `      SPECTRO_OIDC_CLIENT_ID: '${SMOKE_OIDC_CLIENT_ID}'`,
    `      SPECTRO_OIDC_CLIENT_SECRET: '${SMOKE_OIDC_CLIENT_SECRET}'`,
    "      SPECTRO_OIDC_MOCK_PORT: '8443'",
    '      SPECTRO_OIDC_TLS_CERT: /certs/leaf.crt',
    '      SPECTRO_OIDC_TLS_KEY: /certs/leaf.key',
    '      NODE_EXTRA_CA_CERTS: /certs/ca.crt',
    '    ports:',
    `      - '127.0.0.1:${oidcPort}:8443'`,
    '    volumes:',
    `      - ${mockDir}:/mock:ro`,
    `      - ${certsDir}:/certs:ro`,
    '    healthcheck:',
    "      test: ['CMD', 'node', '-e', 'fetch(\"https://oidc-mock:8443/.well-known/openid-configuration\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))']",
    '      interval: 5s',
    '      retries: 30',
    '',
  ].join('\n');
  writeFileSync(overlayPath, overlay);
  const caddyfile = readFileSync(baseCaddyfile, 'utf8')
    .replace('{$CONSOLE_HOST} {', '{$CONSOLE_HOST} {\n\ttls /certs/leaf.crt /certs/leaf.key')
    .replace('{$INGEST_HOST} {', '{$INGEST_HOST} {\n\ttls /certs/leaf.crt /certs/leaf.key');
  writeFileSync(caddyfileOverlayPath, caddyfile);
}

// oxlint-disable no-await-in-loop -- intentional bounded retry polling
async function waitForHttpsHealth(port, servername, expectedService, attempts = 90) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await httpsRequest({ port, servername, path: '/health' });
      if (response.status === 200) {
        const body = JSON.parse(response.body);
        assert.equal(body.service, expectedService);
        assert.equal(body.status, 'ok');
        return;
      }
    } catch {
      // The proxy or the backend is not ready yet; retry.
    }
    await sleep(2000);
  }
  fail(`/health did not become healthy for ${servername}`);
}
// oxlint-enable no-await-in-loop

async function completeOidcLogin() {
  const jar = new Map();
  let response = await httpsRequest({
    port: httpsPort,
    servername: 'console.localhost',
    path: '/v1/auth/login',
  });
  assert.equal(response.status, 302, 'login must redirect to the OIDC provider');
  const authorizeUrl = new URL(response.headers.location ?? '');
  assert.equal(authorizeUrl.protocol, 'https:');
  assert.equal(authorizeUrl.host, OIDC_MOCK_HOST);
  const state = authorizeUrl.searchParams.get('state');
  assert.match(state ?? '', /^[A-Za-z0-9_-]{43}$/);
  absorbCookies(jar, 'console.localhost', response.headers['set-cookie']);
  const loginCookie = jar.get('console.localhost')?.get('__Host-spectro-login');
  assert.equal(loginCookie, state, '__Host-spectro-login cookie must match the login state');

  response = await httpsRequest({
    port: oidcPort,
    servername: 'oidc-mock',
    path: `${authorizeUrl.pathname}${authorizeUrl.search}`,
  });
  assert.equal(response.status, 302, 'the mock provider must redirect back to the Console');
  const callbackUrl = new URL(response.headers.location ?? '');
  assert.equal(callbackUrl.hostname, 'console.localhost');
  assert.equal(callbackUrl.pathname, '/v1/auth/callback');
  assert.match(callbackUrl.searchParams.get('state') ?? '', /^[A-Za-z0-9_-]{43}$/);

  response = await httpsRequest({
    port: httpsPort,
    servername: 'console.localhost',
    path: `${callbackUrl.pathname}${callbackUrl.search}`,
    headers: { cookie: cookieHeader(jar, 'console.localhost') },
  });
  assert.equal(response.status, 302, 'the callback must complete the login and redirect to /app');
  // hosted-auth redirects to a relative Location (/app); resolve against the Console origin.
  const successRedirect = new URL(response.headers.location ?? '', CONSOLE_ORIGIN);
  assert.equal(successRedirect.origin, CONSOLE_ORIGIN);
  assert.equal(successRedirect.pathname, '/app', 'the callback must redirect to the Console app');
  assert.equal(successRedirect.searchParams.get('auth_error'), null, 'the login must not fail');
  const setCookie = (response.headers['set-cookie'] ?? []).join('\n');
  assert.match(setCookie, /__Host-spectro-session=/);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /HttpOnly/);
  absorbCookies(jar, 'console.localhost', response.headers['set-cookie']);
  const session = jar.get('console.localhost')?.get('__Host-spectro-session');
  assert.ok(session, 'a __Host-spectro-session cookie must be issued');

  response = await httpsRequest({
    port: httpsPort,
    servername: 'console.localhost',
    path: '/v1/auth/session',
    headers: { cookie: cookieHeader(jar, 'console.localhost') },
  });
  assert.equal(response.status, 200);
  const sessionBody = JSON.parse(response.body);
  assert.ok(typeof sessionBody.userId === 'string' && sessionBody.userId.length > 0);
  assert.match(sessionBody.csrfToken, /^[A-Za-z0-9_-]+$/);
  return { cookie: cookieHeader(jar, 'console.localhost'), csrfToken: sessionBody.csrfToken };
}

async function consoleRequest(session, method, path, body) {
  const response = await httpsRequest({
    port: httpsPort,
    servername: 'console.localhost',
    method,
    path,
    headers: {
      'content-type': 'application/json',
      origin: CONSOLE_ORIGIN,
      cookie: session.cookie,
      'x-csrf-token': session.csrfToken,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { ...response, json: JSON.parse(response.body) };
}

async function verifyMigrationsLedger() {
  const expected = new Set(
    readdirSync(migrationsDirectory).filter((name) => name.endsWith('.sql')),
  );
  assert.ok(expected.size > 0);
  const result = composeExec(
    'postgres',
    'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U spectro_admin -d spectro -Atc "SELECT name FROM public.control_plane_migrations ORDER BY name"',
  );
  assert.equal(result.status, 0, `migration ledger query failed: ${result.stderr}`);
  const applied = new Set(
    result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
  for (const name of expected) assert.ok(applied.has(name), `migration not ledgered: ${name}`);
  log(`all ${applied.size} migration files are recorded in public.control_plane_migrations`);
}

function psqlAs(passwordVariable, role, sql) {
  return composeExec(
    'postgres',
    `PGPASSWORD="$${passwordVariable}" psql -h 127.0.0.1 -U ${role} -d spectro -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -Atc "${sql}"`,
  );
}

function expectPostgresDenied(result, label) {
  assert.notEqual(result.status, 0, label);
  assert.match(result.stderr, /42501|25006/, `${label} must fail with SQLSTATE 42501 or 25006`);
}

async function verifyLeastPrivilege() {
  const admin = (sql) => psqlAs('POSTGRES_PASSWORD', 'spectro_admin', sql);

  const apiReadKeys = admin(
    "SELECT has_table_privilege('spectro_api', 'public.project_write_keys', 'SELECT')",
  );
  assert.equal(apiReadKeys.status, 0);
  assert.equal(
    apiReadKeys.stdout.trim(),
    't',
    'spectro_api must hold SELECT on project_write_keys',
  );

  const apiReadLedger = admin(
    "SELECT has_table_privilege('spectro_api', 'public.control_plane_migrations', 'SELECT')",
  );
  assert.equal(apiReadLedger.status, 0);
  assert.equal(
    apiReadLedger.stdout.trim(),
    'f',
    'spectro_api must not hold SELECT on control_plane_migrations',
  );

  const ingestReadKeys = admin(
    "SELECT has_table_privilege('spectro_ingest', 'public.project_write_keys', 'SELECT')",
  );
  assert.equal(ingestReadKeys.status, 0);
  assert.equal(
    ingestReadKeys.stdout.trim(),
    't',
    'spectro_ingest must hold SELECT on project_write_keys',
  );

  const ingestInsertKeys = admin(
    "SELECT has_table_privilege('spectro_ingest', 'public.project_write_keys', 'INSERT')",
  );
  assert.equal(ingestInsertKeys.status, 0);
  assert.equal(
    ingestInsertKeys.stdout.trim(),
    'f',
    'spectro_ingest must not hold INSERT on project_write_keys',
  );

  const ingestReadOnly = psqlAs(
    'POSTGRES_INGEST_PASSWORD',
    'spectro_ingest',
    'SHOW default_transaction_read_only',
  );
  assert.equal(ingestReadOnly.status, 0);
  assert.equal(ingestReadOnly.stdout.trim(), 'on', 'spectro_ingest transactions must be read-only');

  expectPostgresDenied(
    psqlAs(
      'POSTGRES_API_PASSWORD',
      'spectro_api',
      'SELECT count(*) FROM public.control_plane_migrations',
    ),
    'spectro_api must not read public.control_plane_migrations',
  );
  expectPostgresDenied(
    psqlAs(
      'POSTGRES_API_PASSWORD',
      'spectro_api',
      'CREATE TABLE public.smoke_least_privilege (id int)',
    ),
    'spectro_api must not create tables',
  );
  expectPostgresDenied(
    psqlAs(
      'POSTGRES_INGEST_PASSWORD',
      'spectro_ingest',
      'INSERT INTO public.project_write_keys SELECT * FROM public.project_write_keys',
    ),
    'spectro_ingest must not write project_write_keys',
  );
  expectPostgresDenied(
    psqlAs(
      'POSTGRES_INGEST_PASSWORD',
      'spectro_ingest',
      'SELECT count(*) FROM public.control_plane_migrations',
    ),
    'spectro_ingest must not read public.control_plane_migrations',
  );
  log('PostgreSQL least-privilege boundaries hold');
}

async function verifyClickHouseLeastPrivilege() {
  const adminQuery = (query) =>
    composeExec(
      'clickhouse',
      `clickhouse-client -u spectro_admin --password "$CLICKHOUSE_PASSWORD" -q "${query}"`,
    );
  const userQuery = (passwordVariable, user, query) =>
    composeExec(
      'clickhouse',
      `clickhouse-client -u ${user} --password "$${passwordVariable}" -q "${query}"`,
    );

  const apiSelect = userQuery(
    'CLICKHOUSE_API_PASSWORD',
    'spectro_api',
    'SELECT count() FROM spectro.events_v1',
  );
  assert.equal(apiSelect.status, 0, 'spectro_api must select from events_v1');

  const apiGrants = adminQuery('SHOW GRANTS FOR spectro_api');
  assert.equal(apiGrants.status, 0, `SHOW GRANTS FOR spectro_api failed: ${apiGrants.stderr}`);
  assert.match(apiGrants.stdout, /GRANT SELECT ON spectro\.events_v1/);
  assert.doesNotMatch(apiGrants.stdout, /INSERT/);

  const processorGrants = adminQuery('SHOW GRANTS FOR spectro_processor');
  assert.equal(
    processorGrants.status,
    0,
    `SHOW GRANTS FOR spectro_processor failed: ${processorGrants.stderr}`,
  );
  assert.match(
    processorGrants.stdout,
    /GRANT (?:SELECT, INSERT|INSERT, SELECT) ON spectro\.events_v1 TO spectro_processor/,
  );

  // A zero-row INSERT still requires the INSERT grant: expect ACCESS_DENIED.
  const apiInsert = userQuery(
    'CLICKHOUSE_API_PASSWORD',
    'spectro_api',
    'INSERT INTO spectro.events_v1 SELECT * FROM spectro.events_v1 WHERE 1 = 0',
  );
  assert.notEqual(apiInsert.status, 0, 'spectro_api must not insert into events_v1');
  assert.match(
    apiInsert.stderr,
    /ACCESS_DENIED/,
    'spectro_api INSERT must fail with ACCESS_DENIED',
  );
  log('ClickHouse least-privilege boundaries hold');
}

// oxlint-disable no-await-in-loop -- intentional bounded event polling
async function pollForEvent(session, projectId, environment, eventId, eventName) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const from = Date.now() - 300_000;
    const to = Date.now() + 60_000;
    const response = await httpsRequest({
      port: httpsPort,
      servername: 'console.localhost',
      path: `/v1/projects/${projectId}/events?environment=${encodeURIComponent(environment)}&from=${from}&to=${to}&type=custom&name=${encodeURIComponent(eventName)}&limit=50`,
      headers: { cookie: session.cookie },
    });
    assert.equal(
      response.status,
      200,
      `event query failed: ${errorSummary(response.body, response.status)}`,
    );
    const page = JSON.parse(response.body);
    const match = (page.data ?? []).find(
      (item) => item.event?.id === eventId && item.event?.name === eventName,
    );
    if (match !== undefined) return match;
    await sleep(3000);
  }
  fail(`event ${eventId} did not arrive through JetStream -> processor -> ClickHouse -> API`);
}
// oxlint-enable no-await-in-loop

function teardown() {
  if (!SMOKE_PROJECT_PATTERN.test(projectName)) {
    fail('refusing to tear down a project that does not match the smoke prefix');
  }
  log('tearing down the temporary smoke project');
  const down = spawnSync(
    'docker',
    composeArgs(['down', '--volumes', '--remove-orphans', '--timeout', '30']),
    { stdio: 'inherit', env: isolatedDockerEnv() },
  );
  if (down.status !== 0) {
    process.exitCode = 1;
    process.stderr.write(
      '[smoke] WARNING: teardown failed; the temporary project and its files were preserved.\n' +
        `[smoke]   clean up manually with:\n` +
        `[smoke]   docker compose --project-name ${projectName} --file ${baseCompose} --file ${overlayPath} --env-file ${envPath} down --volumes --remove-orphans\n` +
        `[smoke]   then remove the temp directory: ${tempDir}\n`,
    );
    return;
  }
  rmSync(tempDir, { recursive: true, force: true });
}

async function main() {
  try {
    log(`temporary smoke project: ${projectName}`);
    log(`temp directory: ${tempDir}`);

    [httpPort, httpsPort, oidcPort] = await Promise.all([freePort(), freePort(), freePort()]);
    log(`ephemeral ports: http=${httpPort} https=${httpsPort} oidc-mock=${oidcPort}`);

    await run('generating a fresh .env via infra/self-hosted/prepare.mjs', process.execPath, [
      prepareScript,
      '--output',
      envPath,
      '--console-host',
      'console.localhost',
      '--ingest-host',
      'ingest.localhost',
      '--oidc-issuer',
      OIDC_MOCK_ISSUER,
      '--oidc-client-id',
      SMOKE_OIDC_CLIENT_ID,
    ]);
    const generatedEnv = readFileSync(envPath, 'utf8');
    assert.match(generatedEnv, /SPECTRO_OIDC_CLIENT_SECRET=\n/);
    assert.doesNotMatch(generatedEnv, /staging\.spectrohq\.com|dev-d0d6unpx3uzthqly/i);
    writeFileSync(
      envPath,
      [
        generatedEnv.trimEnd(),
        `CADDY_HTTP_PORT=${httpPort}`,
        `CADDY_HTTPS_PORT=${httpsPort}`,
        `SPECTRO_OIDC_CLIENT_SECRET=${SMOKE_OIDC_CLIENT_SECRET}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    writeOpensslConfigs();
    await run('generating the smoke CA', 'openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:3072',
      '-nodes',
      '-keyout',
      join(certsDir, 'ca.key'),
      '-out',
      join(certsDir, 'ca.crt'),
      '-days',
      '2',
      '-config',
      join(tempDir, 'ca.cnf'),
    ]);
    await run('generating the leaf certificate request', 'openssl', [
      'req',
      '-newkey',
      'rsa:3072',
      '-nodes',
      '-keyout',
      join(certsDir, 'leaf.key'),
      '-out',
      join(certsDir, 'leaf.csr'),
      '-config',
      join(tempDir, 'leaf.cnf'),
    ]);
    await run('signing the leaf certificate', 'openssl', [
      'x509',
      '-req',
      '-in',
      join(certsDir, 'leaf.csr'),
      '-CA',
      join(certsDir, 'ca.crt'),
      '-CAkey',
      join(certsDir, 'ca.key'),
      '-CAcreateserial',
      '-out',
      join(certsDir, 'leaf.crt'),
      '-days',
      '2',
      '-extfile',
      join(tempDir, 'leaf-sign.cnf'),
      '-extensions',
      'v3_leaf_sign',
    ]);
    assert.ok(existsSync(join(certsDir, 'leaf.crt')));

    writeFileSync(join(mockDir, 'server.mjs'), MOCK_SERVER_SOURCE);
    writeOverlayCompose();

    await runDocker('validating the base compose file alone with docker compose config --quiet', [
      'compose',
      '--env-file',
      envPath,
      '--file',
      baseCompose,
      'config',
      '--quiet',
    ]);
    await runDocker(
      'validating the base compose file with the smoke overlay',
      composeArgs(['config', '--quiet']),
    );

    await runDocker('building the self-hosted images', composeArgs(['build']), {
      stdio: 'inherit',
      timeout: 1_200_000,
    });
    await runDocker(
      'starting the isolated smoke stack',
      composeArgs(['up', '-d', '--wait', '--wait-timeout', '900']),
      { stdio: 'inherit', timeout: 1_000_000 },
    );

    await waitForHttpsHealth(httpsPort, 'console.localhost', 'spectro-api');
    await waitForHttpsHealth(httpsPort, 'ingest.localhost', 'spectro-ingest');
    log('/health is healthy on both hosts through Caddy TLS');

    await verifyMigrationsLedger();
    await verifyLeastPrivilege();

    // Negative probe: Basic-only token authentication must be rejected so the
    // smoke mock faithfully enforces the required client_secret_post contract.
    const basicOnlyProbe = await httpsRequest({
      port: oidcPort,
      servername: 'oidc-mock',
      method: 'POST',
      path: '/token',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${SMOKE_OIDC_CLIENT_ID}:${SMOKE_OIDC_CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: SMOKE_OIDC_CLIENT_ID,
        code: 'probe',
        code_verifier: 'probe',
      }).toString(),
    });
    assert.equal(basicOnlyProbe.status, 401, 'mock OIDC must reject Basic-only token auth');
    assert.equal(JSON.parse(basicOnlyProbe.body).error, 'invalid_client');

    log('running the OIDC Authorization Code + PKCE login');
    const session = await completeOidcLogin();
    log('login completed with a __Host- session cookie and CSRF token');

    const organization = await consoleRequest(session, 'POST', '/v1/organizations', {
      name: 'Smoke Org',
    });
    assert.equal(
      organization.status,
      201,
      `organization creation failed: ${errorSummary(organization.body, organization.status)}`,
    );
    const organizationId = organization.json.id;
    assert.match(organizationId, /^org_[A-Za-z0-9_-]{1,120}$/);

    const project = await consoleRequest(
      session,
      'POST',
      `/v1/organizations/${organizationId}/projects`,
      { name: 'Smoke Project', environments: ['production'] },
    );
    assert.equal(
      project.status,
      201,
      `project creation failed: ${errorSummary(project.body, project.status)}`,
    );
    const projectId = project.json.id;
    assert.match(projectId, /^prj_[A-Za-z0-9_-]{1,120}$/);

    const writeKey = await consoleRequest(
      session,
      'POST',
      `/v1/projects/${projectId}/environments/production/write-keys`,
      { environment: 'production', label: 'Smoke key', allowedOrigins: [] },
    );
    assert.equal(
      writeKey.status,
      201,
      `write key creation failed: ${errorSummary(writeKey.body, writeKey.status)}`,
    );
    assert.match(writeKey.json.key, /^spk_[A-Za-z0-9_-]{43}$/);
    log(`provisioned organization ${organizationId}, project ${projectId}, and a scoped write key`);

    const sentAt = Date.now();
    const eventId = uuidv7(sentAt);
    const eventName = 'smoke_self_hosted';
    const envelope = {
      version: 1,
      sentAt,
      items: [
        {
          type: 'event',
          payload: {
            id: eventId,
            type: 'custom',
            name: eventName,
            version: 1,
            timestamp: sentAt,
            context: {
              sdk: { name: '@spectro/smoke', version: '0.0.0' },
              project: { id: projectId },
              environment: 'production',
              session: { id: 'ses_smoke_1', startedAt: sentAt },
              page: {
                id: 'page_smoke_1',
                url: 'https://app.example.com/',
                path: '/',
              },
            },
            payload: { properties: { smoke: true } },
          },
        },
      ],
    };
    const admitted = await httpsRequest({
      port: httpsPort,
      servername: 'ingest.localhost',
      method: 'POST',
      path: '/v1/envelope',
      headers: {
        'content-type': 'application/json',
        'x-spectro-key': writeKey.json.key,
      },
      body: JSON.stringify(envelope),
    });
    assert.equal(
      admitted.status,
      202,
      `envelope admission failed: ${errorSummary(admitted.body, admitted.status)}`,
    );
    assert.equal(JSON.parse(admitted.body).accepted, 1);
    log('envelope admitted with 202');

    await pollForEvent(session, projectId, 'production', eventId, eventName);
    log(`event ${eventId} arrived through JetStream -> processor -> ClickHouse -> API`);

    await verifyClickHouseLeastPrivilege();

    log('smoke verification complete');
  } finally {
    teardown();
  }
}

main().catch((error) => {
  process.stderr.write(
    `[smoke] ${redact(error instanceof Error ? (error.stack ?? error.message) : String(error))}\n`,
  );
  process.exitCode = 1;
});
