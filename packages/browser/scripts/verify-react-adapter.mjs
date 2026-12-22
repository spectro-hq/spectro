/* oxlint-disable no-await-in-loop, no-underscore-dangle -- browser cases share a server and must run sequentially. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { chromium } from 'playwright';
import { build } from 'esbuild';
import { validateEnvelope } from '@spectro/protocol';

import { parseBrowserStack } from '../dist/error.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fixtures = join(packageRoot, 'tests', 'fixtures');
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
const archivesDirectory = join(repositoryRoot, '.local', 'sdk-release');
const archiveNames = ['protocol', 'types', 'core', 'browser', 'react'].map((name) =>
  join(archivesDirectory, `spectro-${name}-${manifest.version}.tgz`),
);
for (const archive of archiveNames) assert.ok(readFileSync(archive).length > 0);

const evidenceDirectory = join(repositoryRoot, '.local', 'react-acceptance');
mkdirSync(evidenceDirectory, { recursive: true });
const evidence = { react: [], scenarios: [], routers: [], standalone: [] };
const temporaryDirectories = [];
let staticDirectory;
let strictCsp = false;
let envelopes = [];
let requests = [];

const server = createServer((request, response) => {
  const path = new URL(request.url ?? '/', 'http://fixture.local').pathname;
  requests.push(`${request.method} ${path}`);
  if (request.method === 'POST' && path === '/v1/envelope') {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        const candidate = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const validation = validateEnvelope(candidate);
        assert.equal(validation.success, true);
        envelopes.push(candidate);
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ accepted: candidate.items.length }));
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { code: 'invalid_envelope' } }));
      }
    });
    return;
  }
  if (staticDirectory === undefined) {
    response.writeHead(503).end();
    return;
  }
  const filename = path === '/' ? 'index.html' : basename(path);
  try {
    const content = readFileSync(join(staticDirectory, filename));
    response.writeHead(200, {
      'content-type': filename.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : filename.endsWith('.js')
          ? 'text/javascript; charset=utf-8'
          : 'application/octet-stream',
      'cache-control': 'no-store',
      ...(strictCsp && filename.endsWith('.html')
        ? {
            'content-security-policy':
              "script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'",
          }
        : {}),
    });
    response.end(content);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address === 'object');
const origin = `http://127.0.0.1:${address.port}`;

function temporaryDirectory(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function installConsumer(reactVersion, routerVersion) {
  const directory = temporaryDirectory('spectro-react-acceptance-');
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const routerDependencies = routerVersion
    ? [
        '@tanstack/react-router@1.170.36',
        routerVersion === 'tanstack'
          ? 'react-router-dom@7.13.2'
          : `react-router-dom@${routerVersion}`,
      ]
    : [];
  execFileSync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--registry=https://registry.npmjs.org',
      `react@${reactVersion}`,
      `react-dom@${reactVersion}`,
      ...routerDependencies,
      ...archiveNames,
    ],
    { cwd: directory, stdio: 'pipe', timeout: 180_000 },
  );
  return directory;
}

async function buildFixture(consumer, fixture, mode) {
  copyFileSync(join(fixtures, fixture), join(consumer, 'entry.js'));
  await build({
    absWorkingDir: consumer,
    entryPoints: [join(consumer, 'entry.js')],
    bundle: true,
    outfile: join(consumer, 'dist', 'bundle.js'),
    format: 'iife',
    globalName: 'SpectroAcceptanceFixture',
    target: 'esnext',
    define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    minify: mode === 'production',
    logLevel: 'silent',
  });
  writeFileSync(
    join(consumer, 'dist', 'index.html'),
    '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>',
  );
  return join(consumer, 'dist');
}

function resetCapture(directory, enforceCsp = false) {
  staticDirectory = directory;
  strictCsp = enforceCsp;
  envelopes = [];
  requests = [];
}

function events() {
  return envelopes.flatMap((envelope) => envelope.items.map((item) => item.payload));
}

function assertGuardedReplay(first, second, boundary) {
  assert.ok(isDeepStrictEqual(first, second));
  assert.equal(first.length, 10);
  assert.equal(boundary.length, 10);
  assert.ok(isDeepStrictEqual(first.slice(0, 4), boundary.slice(0, 4)));
  assert.deepEqual(
    first.slice(1, 7).map((frame) => frame.function),
    [
      'renderWithHooks',
      'mountIndeterminateComponent',
      'beginWork',
      'HTMLUnknownElement.callCallback2',
      'Object.invokeGuardedCallbackDev',
      'invokeGuardedCallback',
    ],
  );
  assert.equal(first[7].function, 'beginWork$1');
  assert.equal(boundary[4].function, 'beginWork$1');
  assert.ok(first[7].filename);
  assert.equal(first[7].filename, boundary[4].filename);
  assert.equal(first[7].inApp, boundary[4].inApp);
  assert.notEqual(first[7].line, boundary[4].line);
  assert.ok(isDeepStrictEqual(first[8], boundary[5]));
  assert.ok(isDeepStrictEqual(first[9], boundary[6]));
  assert.deepEqual(
    boundary.slice(7).map((frame) => frame.function),
    ['renderRootSync', 'recoverFromConcurrentError', 'performConcurrentWorkOnRoot'],
  );
}

function assertDiagnostic(result, version, mode, shared) {
  assert.equal(result.reactVersion, version);
  assert.deepEqual(result.sdkErrors, []);
  const probe = result.observations;
  const developmentReplay = version.startsWith('18.') && mode === 'development';
  assert.deepEqual(
    probe.map((observation) => observation.kind),
    developmentReplay ? ['global', 'global', 'boundary'] : ['boundary'],
  );
  if (!developmentReplay) return;
  if (shared) {
    assert.equal(new Set(probe.map((observation) => observation.identity)).size, 1);
    return;
  }
  assert.equal(new Set(probe.map((observation) => observation.identity)).size, 3);
  const [first, second, boundary] = probe.map((observation) =>
    parseBrowserStack(observation.stack),
  );
  assertGuardedReplay(first, second, boundary);
}

function assertReactEvents(result, version, mode, shared, coordinated) {
  const all = events();
  const manual = all.filter(
    (event) =>
      event.type === 'error' && event.name === 'manual_error' && event.payload.message === 'probe',
  );
  const primaryRuntime = all.filter(
    (event) =>
      event.type === 'error' && event.name === 'runtime_error' && event.payload.message === 'probe',
  );
  const unrelated = all.filter(
    (event) => event.type === 'error' && event.payload.message === 'unrelated_global_failure',
  );
  assert.equal(manual.length, 1);
  assert.equal(manual[0].payload.handled, true);
  assert.equal(unrelated.length, 1);
  assert.equal(unrelated[0].name, 'runtime_error');
  const developmentReplay = version.startsWith('18.') && mode === 'development';
  assert.equal(primaryRuntime.length, !coordinated && developmentReplay ? 2 : 0);
  assert.ok(
    manual[0].payload.componentStack === undefined || manual[0].payload.componentStack.length > 0,
  );
  assert.ok(!JSON.stringify(all).includes('DynamicPrivateName'));
  assert.ok(!JSON.stringify(all).includes('PRIVATE_'));
  assert.equal(result.coordinated, coordinated);
  assert.equal(result.shared, shared);
}

async function runReactMatrix(browser) {
  for (const version of ['18.2.0', '18.3.1', '19.3.1']) {
    const consumer = installConsumer(version);
    for (const mode of ['development', 'production']) {
      const directory = await buildFixture(consumer, 'react-error-app.js', mode);
      for (const shared of [false, true]) {
        for (const coordinated of [false, true]) {
          resetCapture(directory);
          const page = await browser.newPage();
          try {
            await page.goto(
              `${origin}/?shared=${shared ? 1 : 0}&coordinated=${coordinated ? 1 : 0}`,
            );
            const result = await page.evaluate(() => globalThis.__reactFixture);
            if (!coordinated) assertDiagnostic(result, version, mode, shared);
            assertReactEvents(result, version, mode, shared, coordinated);
            evidence.react.push({
              version,
              mode,
              shared,
              coordinated,
              observations: result.observations.map(
                ({ stack: _stack, ...observation }) => observation,
              ),
              normalizedDiagnostic: !coordinated
                ? result.observations.map((observation) => ({
                    kind: observation.kind,
                    frames: parseBrowserStack(observation.stack),
                  }))
                : undefined,
              eventNames: events().map((event) => event.name),
            });
          } finally {
            await page.close();
          }
        }
      }
    }
  }
}

async function runScenarioMatrix(browser) {
  const consumer = installConsumer('18.3.1');
  const directory = await buildFixture(consumer, 'react-scenarios-app.js', 'development');
  for (const scenario of [
    'boundary-first',
    'drop',
    'keepalive',
    'hidden',
    'pagehide',
    'late',
    'destroy',
    'reset-user',
    'route',
    'manual-duplicates',
  ]) {
    resetCapture(directory);
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/?scenario=${scenario}`);
      const result = await page.evaluate(() => globalThis.__scenarioFixture);
      const all = events();
      const manual = all.filter((event) => event.name === 'manual_error');
      const runtime = all.filter((event) => event.name === 'runtime_error');
      assert.deepEqual(result.sdkErrors, []);
      if (scenario === 'destroy') {
        assert.equal(all.length, 0);
        assert.equal(result.accepted, undefined);
      } else if (scenario === 'drop') {
        assert.equal(manual.length, 0);
        assert.equal(runtime.length, 2);
        assert.equal(result.accepted, undefined);
        assert.equal(result.beforeSendCalls, 3);
      } else if (scenario === 'manual-duplicates') {
        assert.equal(manual.length, 2);
        assert.equal(runtime.length, 0);
        assert.ok(result.first);
        assert.ok(result.second);
        assert.notEqual(result.first, result.second);
      } else {
        assert.ok(result.accepted);
        assert.equal(manual.length, 1);
        assert.equal(
          runtime.length,
          scenario === 'boundary-first' || scenario === 'reset-user' || scenario === 'route'
            ? 1
            : 2,
        );
      }
      if (scenario === 'boundary-first') assert.equal(result.beforeSendCalls, 2);
      if (scenario === 'reset-user') {
        assert.notEqual(result.previousSession, result.currentSession);
        assert.notEqual(result.previousPage, result.currentPage);
        assert.equal(runtime[0].context.session.id, result.previousSession);
        assert.equal(manual[0].context.session.id, result.currentSession);
      }
      if (scenario === 'route') {
        assert.equal(all.filter((event) => event.name === 'page_route_change').length, 1);
        assert.notEqual(runtime[0].context.page.id, manual[0].context.page.id);
      }
      assert.ok(!JSON.stringify(all).includes('PRIVATE_'));
      evidence.scenarios.push({ scenario, eventNames: all.map((event) => event.name) });
    } finally {
      await page.close();
    }
  }

  const recoveryDirectory = await buildFixture(consumer, 'react-recovery-app.js', 'development');
  for (const scenario of ['reset', 'nested']) {
    resetCapture(recoveryDirectory);
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/?scenario=${scenario}`);
      const result = await page.evaluate(() => globalThis.__recoveryFixture);
      const manual = events().filter((event) => event.name === 'manual_error');
      const runtime = events().filter((event) => event.name === 'runtime_error');
      assert.equal(manual.length, scenario === 'reset' ? 2 : 1);
      assert.equal(runtime.length, 0);
      assert.deepEqual(
        result.boundaryCalls,
        scenario === 'reset' ? ['resettable', 'resettable'] : ['inner'],
      );
      assert.deepEqual(result.sdkErrors, []);
      assert.ok(!JSON.stringify(events()).includes('PRIVATE_'));
      evidence.scenarios.push({
        scenario: `react-${scenario}`,
        eventNames: events().map((event) => event.name),
      });
    } finally {
      await page.close();
    }
  }
}

async function runRouterMatrix(browser) {
  for (const router of ['tanstack', '6.30.3', '7.13.2']) {
    const consumer = installConsumer('19.3.1', router);
    const directory = await buildFixture(consumer, 'react-router-app.js', 'production');
    const kind = router === 'tanstack' ? 'tanstack' : 'react-router';
    resetCapture(directory);
    const page = await browser.newPage();
    try {
      await page.goto(`${origin}/?router=${kind}`);
      await page.waitForFunction(() => globalThis.__routerFixture !== undefined);
      await page.evaluate(() => globalThis.__routerFixture.flush());
      assert.deepEqual(
        events().map((event) => event.name),
        ['session_start', 'page_view'],
      );
      const initialPageId = events()[1].context.page.id;

      await page.evaluate(() =>
        globalThis.__routerFixture.navigate('/orders?token=PRIVATE_ROUTE_QUERY_NEVER_SHIP'),
      );
      assert.equal(events().filter((event) => event.name === 'page_route_change').length, 1);
      await page.evaluate(() =>
        globalThis.__routerFixture.navigate('/orders?token=DIFFERENT_PRIVATE_QUERY'),
      );
      assert.equal(events().filter((event) => event.name === 'page_route_change').length, 1);
      await page.evaluate(() =>
        globalThis.__routerFixture.navigate('/replace#/details?token=PRIVATE_HASH_QUERY', true),
      );
      assert.equal(events().filter((event) => event.name === 'page_route_change').length, 2);
      await page.evaluate(() => globalThis.__routerFixture.back());
      const routes = events().filter((event) => event.name === 'page_route_change');
      assert.equal(routes.length, 3);
      assert.equal(routes[0].payload.to, `${origin}/orders`);
      assert.equal(routes[1].payload.to, `${origin}/replace#/details`);
      assert.equal(new Set(routes.map((event) => event.context.page.id)).size, 3);
      assert.ok(!routes.some((event) => event.context.page.id === initialPageId));

      await page.locator('button').focus();
      await page.keyboard.press('Enter');
      await page.locator('input').focus();
      await page.keyboard.press('Enter');
      await page.evaluate(() => globalThis.__routerFixture.flush());
      assert.deepEqual(
        events()
          .filter((event) => event.type === 'interaction')
          .map((event) => event.name),
        ['element_click', 'form_submit'],
      );
      assert.ok(!JSON.stringify(events()).includes('PRIVATE_'));
      await page.evaluate(() => globalThis.__routerFixture.teardown());
      const count = events().length;
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(events().length, count);
      evidence.routers.push({
        router,
        lifecycle: true,
        eventNames: events().map((event) => event.name),
      });
    } finally {
      await page.close();
    }

    resetCapture(directory);
    const disabled = await browser.newPage();
    try {
      await disabled.goto(`${origin}/?router=${kind}&lifecycle=0`);
      await disabled.waitForFunction(() => globalThis.__routerFixture !== undefined);
      await disabled.evaluate(() => globalThis.__routerFixture.navigate('/orders'));
      assert.equal(
        events().filter((event) => event.type === 'page' || event.type === 'session').length,
        0,
      );
      await disabled.evaluate(() => globalThis.__routerFixture.teardown());
      evidence.routers.push({
        router,
        lifecycle: false,
        eventNames: events().map((event) => event.name),
      });
    } finally {
      await disabled.close();
    }
  }
}

async function runStandaloneMatrix(browser) {
  for (const format of ['esm', 'iife']) {
    const directory = temporaryDirectory(`spectro-standalone-${format}-`);
    execFileSync('tar', [
      '-xzf',
      join(archivesDirectory, `spectro-browser-${manifest.version}.tgz`),
      '-C',
      directory,
    ]);
    copyFileSync(
      join(directory, 'package', 'dist', 'standalone', `browser.${format}.js`),
      join(directory, `browser.${format}.js`),
    );
    copyFileSync(join(fixtures, `standalone-${format}.html`), join(directory, 'index.html'));
    copyFileSync(
      join(fixtures, `standalone-${format}.js`),
      join(directory, `standalone-${format}.js`),
    );
    copyFileSync(join(fixtures, 'standalone-driver.js'), join(directory, 'standalone-driver.js'));
    resetCapture(directory, true);
    const page = await browser.newPage();
    const cspErrors = [];
    page.on('pageerror', (error) => cspErrors.push(error.message));
    page.on('console', (message) => {
      if (
        /Content Security Policy|Refused to execute|EvalError|unsafe-eval/iu.test(message.text())
      ) {
        cspErrors.push(message.text());
      }
    });
    try {
      const navigation = await page.goto(origin);
      assert.match(
        navigation?.headers()['content-security-policy'] ?? '',
        /^script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'$/u,
      );
      await page.waitForFunction(
        () => globalThis.__standaloneReady && globalThis.runStandaloneAcceptance !== undefined,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(envelopes.length, 0, 'standalone artifacts must not auto-initialize');
      if (format === 'iife') {
        assert.equal(await page.evaluate(() => typeof globalThis.SpectroBrowser), 'object');
      }
      await page.evaluate(() => globalThis.runStandaloneAcceptance(globalThis.standaloneApi));
      const result = await page.evaluate(() => globalThis.__standaloneResult);
      assert.equal(result.version, manifest.version);
      assert.equal(result.sdkVersion, manifest.version);
      assert.equal(result.duplicateNotification, undefined);
      assert.deepEqual(result.exports, [
        'VERSION',
        'captureException',
        'destroy',
        'flush',
        'identify',
        'init',
        'notifyRouteChange',
        'resetUser',
        'track',
      ]);
      await page.locator('#standalone-control').focus();
      await page.keyboard.press('Enter');
      await page.evaluate(() => globalThis.finishStandaloneAcceptance());
      const afterDestroy = await page.evaluate(() => globalThis.__standaloneAfterDestroy);
      assert.deepEqual(afterDestroy, { track: undefined, notify: undefined });
      const names = events().map((event) => event.name);
      for (const expected of [
        'session_start',
        'page_view',
        'standalone_custom',
        'manual_error',
        'page_route_change',
        'element_click',
      ]) {
        assert.ok(names.includes(expected), `${format} missing ${expected}: ${names.join(', ')}`);
      }
      const custom = events().find((event) => event.name === 'standalone_custom');
      assert.deepEqual(custom.payload.properties, { safe: true });
      const route = events().find((event) => event.name === 'page_route_change');
      assert.equal(route.payload.to, `${origin}/next`);
      assert.ok(!JSON.stringify(events()).includes('PRIVATE_'));
      assert.equal(
        requests.some((request) => request.includes('node_modules')),
        false,
      );
      assert.deepEqual(cspErrors, []);
      evidence.standalone.push({ format, requests, eventNames: names, csp: "script-src 'self'" });
    } finally {
      await page.close();
    }
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  await runReactMatrix(browser);
  await runScenarioMatrix(browser);
  await runRouterMatrix(browser);
  await runStandaloneMatrix(browser);
  writeFileSync(
    join(evidenceDirectory, 'browser-evidence.json'),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
  console.log(
    `Real Chrome acceptance passed: ${evidence.react.length} React cases, ${evidence.scenarios.length} coordination/lifecycle cases, ${evidence.routers.length} router cases, ${evidence.standalone.length} standalone cases`,
  );
  console.log(`Evidence: ${join(evidenceDirectory, 'browser-evidence.json')}`);
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true });
}
