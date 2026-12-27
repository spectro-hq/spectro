import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, '.local/sdk-release');
mkdirSync(output, { recursive: true });
const packages = ['protocol', 'types', 'core', 'browser', 'react'];
const archives = [];
let version;
for (const name of packages) {
  const directory = join(root, 'packages', name);
  const source = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  version ??= source.version;
  assert.equal(source.version, version);
  assert.match(version, /^\d+\.\d+\.\d+-alpha\.\d+$/);
  assert.equal(source.license, 'MIT');
  execFileSync('pnpm', ['--dir', directory, 'pack', '--pack-destination', output], {
    cwd: root,
    stdio: 'pipe',
  });
  const archive = join(output, `spectro-${name}-${version}.tgz`);
  const files = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(files.includes('package/LICENSE'));
  assert.ok(files.includes('package/README.md'));
  assert.ok(files.every((file) => !/\.test\.|\.tsbuildinfo|(^|\/)\._|(^|\/)\.env/.test(file)));
  assert.ok(
    files.every((file) => /^package\/(dist\/|package.json$|LICENSE$|README.md$)/.test(file)),
  );
  const manifest = JSON.parse(
    execFileSync('tar', ['-xOf', archive, 'package/package.json'], { encoding: 'utf8' }),
  );
  assert.doesNotMatch(JSON.stringify(manifest), /(?:workspace|catalog):/);
  for (const [dependency, target] of Object.entries(manifest.dependencies ?? {})) {
    if (dependency.startsWith('@spectro/')) assert.equal(target, version);
  }
  for (const entry of Object.values(manifest.exports)) {
    for (const target of typeof entry === 'string' ? [entry] : Object.values(entry)) {
      if (!target.includes('*'))
        assert.ok(files.includes(`package/${target.replace(/^\.\//, '')}`));
    }
  }
  if (name === 'browser') {
    for (const artifact of ['browser.esm.js', 'browser.iife.js']) {
      const path = `package/dist/standalone/${artifact}`;
      assert.ok(files.includes(path));
      const artifactSource = execFileSync('tar', ['-xOf', archive, path], { encoding: 'utf8' });
      assert.doesNotMatch(artifactSource, /(?:^|\n)\s*import\s|\beval\s*\(|\bnew\s+Function\b/u);
      assert.ok(artifactSource.includes(version));
      assert.doesNotMatch(artifactSource, /\binit\s*\(\s*\{\s*projectId/u);
    }
    const iife = execFileSync('tar', ['-xOf', archive, 'package/dist/standalone/browser.iife.js'], {
      encoding: 'utf8',
    });
    assert.match(iife, /var SpectroBrowser/u);
  }
  if (name === 'react') {
    assert.equal(manifest.peerDependencies.react, '^18.2.0 || ^19.0.0');
    assert.equal(manifest.peerDependencies['@spectro/browser'], version);
    assert.equal(manifest.dependencies, undefined);
    assert.equal(manifest.sideEffects, false);
  }
  archives.push(archive);
  console.log(`Verified contents: @spectro/${name}@${version}`);
}

// Outside the monorepo: no workspace links or root dependency fallbacks.
const consumer = mkdtempSync(join(tmpdir(), 'spectro-sdk-consumer-'));
writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
execFileSync(
  'npm',
  [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--registry=https://registry.npmjs.org',
    'react@19.3.1',
    'react-dom@19.3.1',
    '@types/react@19.3.0',
    '@types/react-dom@19.3.0',
    'happy-dom@20.14.3',
    ...archives,
  ],
  {
    cwd: consumer,
    stdio: 'pipe',
    timeout: 120_000,
  },
);
writeFileSync(
  join(consumer, 'smoke.mjs'),
  `
import assert from 'node:assert/strict';
import { init } from '@spectro/browser';
import * as standalone from '@spectro/browser/standalone/esm';
import { createEventContext, SpectroClient } from '@spectro/core';
import React, { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { SpectroProvider, useSpectro, monitorProps } from '@spectro/react';
import { MAX_KEEPALIVE_ENVELOPE_BYTES } from '@spectro/types';
import { validateEnvelope } from '@spectro/protocol';
const options = { projectId: 'prj_smoke', environment: 'test', apiKey: 'sp_release_smoke', endpoint: 'https://ingest.example.test' };
assert.equal(createEventContext(options).sdk.version, ${JSON.stringify(version)});
assert.equal(standalone.VERSION, ${JSON.stringify(version)});
assert.deepEqual(Object.keys(standalone).sort(), [
  'VERSION', 'captureException', 'destroy', 'flush', 'identify', 'init',
  'notifyRouteChange', 'resetUser', 'track'
].sort());
assert.deepEqual(monitorProps('packed_monitor'), { 'data-spectro-monitor-id': 'packed_monitor' });
assert.deepEqual(monitorProps('not.valid'), {});
function SsrProbe() {
  const spectro = useSpectro();
  assert.equal(typeof spectro.track, 'function');
  return null;
}
assert.equal(renderToString(createElement(SpectroProvider, { children: createElement(SsrProbe) })), '');
assert.ok(MAX_KEEPALIVE_ENVELOPE_BYTES > 0);
const envelopes = [];
let rejectDelivery = false;
const deliveryFetch = async (url, request) => {
  assert.equal(url, 'https://ingest.example.test/v1/envelope');
  assert.equal(request.headers['x-spectro-key'], options.apiKey);
  const envelope = JSON.parse(request.body);
  assert.ok(validateEnvelope(envelope).success);
  assert.ok(!request.body.includes('must_not_ship'));
  assert.ok(!request.body.includes(options.apiKey));
  if (rejectDelivery) return new Response('', { status: 503 });
  envelopes.push(envelope);
  return new Response(JSON.stringify({ accepted: envelope.items.length }), { status: 202 });
};
const applicationHeaders = [];
globalThis.window = {
  location: { href: 'https://app.example.test/' },
  addEventListener() {},
  removeEventListener() {},
};
globalThis.fetch = async (input, request) => {
  applicationHeaders.push(new Headers(request?.headers ?? (input instanceof Request ? input.headers : undefined)));
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const instrumentedApplicationFetch = globalThis.fetch;
const client = init({ ...options, errors: false, lifecycle: false, performance: false, interactions: false, persistence: false,
  network: { captureXhr: false, tracePropagationTargets: true },
  fetch: deliveryFetch,
  beforeSend(event, hint) {
    assert.ok(hint.category);
    if (event.type === 'custom' && event.name === 'before_send_drop') return null;
    if (event.type === 'custom') event.payload.properties.before_send = true;
    return event;
  }
});
assert.ok(client);
assert.equal(client.notifyRouteChange(), undefined);
assert.ok(client.identify(' smoke_user ', { plan: 'pro', password: 'must_not_ship' }));
assert.equal(client.identify('smoke_user', { plan: 'pro' }), undefined);
assert.ok(client.track('sdk_release_smoke', { safe: true, password: 'must_not_ship' }));
assert.equal(client.track('before_send_drop'), undefined);
await globalThis.fetch('https://app.example.test/api', { headers: { 'x-test': 'preserved' } });
await globalThis.fetch('https://third-party.example.test/api');
await globalThis.fetch('https://ingest.example.test/v1/envelope');
await Promise.resolve();
const sameOriginTraceparent = applicationHeaders[0].get('traceparent');
assert.match(sameOriginTraceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
assert.equal(applicationHeaders[0].get('x-test'), 'preserved');
assert.equal(applicationHeaders[1].get('traceparent'), null);
assert.equal(applicationHeaders[2].get('traceparent'), null);
client.track('before_reset');
const previousAnonymousId = client.getContext().user.anonymousId;
client.resetUser();
assert.notEqual(client.getContext().user.anonymousId, previousAnonymousId);
assert.equal(client.getContext().user.id, undefined);
client.track('after_reset');
const result = await client.flush();
assert.equal(result.sent, 6);
const events = envelopes.flatMap((envelope) => envelope.items.map((item) => item.payload));
assert.deepEqual(events.map((event) => event.name), [
  'user_identified', 'sdk_release_smoke', 'fetch_request', 'fetch_request', 'before_reset', 'after_reset'
]);
const identified = events.find((event) => event.name === 'user_identified');
assert.equal(identified.context.user.id, 'smoke_user');
assert.deepEqual(identified.payload.properties.plan, 'pro');
assert.equal(events.find((event) => event.name === 'sdk_release_smoke').payload.properties.before_send, true);
const traced = events.find((event) => event.type === 'network' && event.payload.request.url === 'https://app.example.test/api');
assert.equal(traced.context.trace.traceId, sameOriginTraceparent.split('-')[1]);
assert.equal(traced.context.trace.spanId, sameOriginTraceparent.split('-')[2]);
assert.equal(events.filter((event) => event.type === 'network')[1].context.trace, undefined);
assert.equal(events.find((event) => event.name === 'after_reset').context.user.id, undefined);
rejectDelivery = true;
assert.ok(client.track('sdk_retry_smoke', { safe: true }));
const failed = await client.flush();
assert.equal(failed.sent, 0);
assert.equal(failed.remaining, 1);
const gated = await client.flush();
assert.equal(gated.sent, 0);
assert.equal(gated.remaining, 1);
rejectDelivery = false;
await new Promise((resolve) => setTimeout(resolve, 1_350));
assert.ok(
  envelopes
    .flatMap((envelope) => envelope.items.map((item) => item.payload))
    .some((event) => event.name === 'sdk_retry_smoke'),
);
client.destroy();
assert.equal(globalThis.fetch, instrumentedApplicationFetch);
const sampledEnvelopes = [];
const sampledClient = new SpectroClient({ ...options, sampleRate: 0, errorSampleRate: 1 }, {
  async send(envelope) {
    sampledEnvelopes.push(envelope);
    return { accepted: envelope.items.length };
  }
});
assert.equal(sampledClient.track('sampled_out'), undefined);
assert.ok(sampledClient.capture({ type: 'error', name: 'runtime_error', payload: { mechanism: 'runtime', message: 'kept', handled: false } }));
assert.ok(sampledClient.capture({ type: 'network', name: 'fetch_request', payload: { request: { method: 'GET', url: 'https://app.example.test/failed' }, response: { status: 503 }, timing: { start: 1, duration: 1 }, initiator: 'fetch', success: false } }, { priority: 'immediate' }));
assert.equal((await sampledClient.flush()).sent, 2);
assert.deepEqual(sampledEnvelopes[0].items.map((item) => item.payload.name), ['runtime_error', 'fetch_request']);
console.log('Independent identity, hooks, sampling, tracing, runtime and privacy smoke passed');
`,
);
execFileSync(process.execPath, [join(consumer, 'smoke.mjs')], { cwd: consumer, stdio: 'inherit' });
writeFileSync(
  join(consumer, 'runtime-probe.mjs'),
  `
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { init } from '@spectro/browser';
import { validateEnvelope } from '@spectro/protocol';
import { SpectroProvider, useTrack } from '@spectro/react';

const browserWindow = new Window({ url: 'https://app.example.test/' });
for (const [key, value] of Object.entries({ window: browserWindow, document: browserWindow.document, navigator: browserWindow.navigator })) {
  Object.defineProperty(globalThis, key, { value, configurable: true });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const envelopes = [];
const options = {
  projectId: 'prj_packed_peers', environment: 'test', apiKey: 'sp_packed_peers',
  endpoint: 'https://ingest.example.test', errors: false, lifecycle: false,
  network: false, performance: false, interactions: false, persistence: false,
  identity: { storage: 'memory' },
  fetch: async (_url, request) => {
    const envelope = JSON.parse(request.body);
    assert.ok(validateEnvelope(envelope).success);
    envelopes.push(envelope);
    return new Response(JSON.stringify({ accepted: envelope.items.length }), { status: 202 });
  }
};
async function exercise(name, explicitProvider) {
  const client = init(options);
  assert.ok(client);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let effects = 0;
  function Probe() {
    const track = useTrack();
    useEffect(() => {
      effects += 1;
      track(name, { safe: true });
    }, [track]);
    return null;
  }
  const application = explicitProvider
    ? createElement(SpectroProvider, { client, children: createElement(Probe) })
    : createElement(Probe);
  await act(async () => { root.render(application); });
  await act(async () => { await client.flush(); });
  assert.equal(effects, 1);
  const matching = envelopes.flatMap((envelope) => envelope.items.map((item) => item.payload))
    .filter((event) => event.type === 'custom' && event.name === name);
  assert.equal(matching.length, 1);
  assert.equal(matching[0].context.sdk.version, ${JSON.stringify(version)});
  await act(async () => root.unmount());
  client.destroy();
  host.remove();
}
await exercise('packed_singleton', false);
await exercise('packed_explicit_provider', true);
console.log('Packed singleton and explicit-provider runtime probes passed');
`,
);
writeFileSync(
  join(consumer, 'main.tsx'),
  `import { init, identify, resetUser, track, type BrowserClientOptions } from '@spectro/browser';
import { SpectroTransportError } from '@spectro/core';
import { createElement } from 'react';
import { SpectroErrorBoundary, SpectroProvider, monitorProps, useSpectroIdentity, useSpectroRouteSync, useTrack } from '@spectro/react';
void new SpectroTransportError();
void new SpectroTransportError('msg');
void new SpectroTransportError('msg', { cause: new Error('inner') });
void new SpectroTransportError('msg', { cause: new Error('inner'), status: 429, code: 'rate_limited', retryAfterMs: 1_000, classification: 'retryable_with_delay' });
const options: BrowserClientOptions = { projectId: 'prj_smoke', environment: 'test', apiKey: 'sp_smoke', endpoint: 'https://ingest.example.test',
  sampleRate: 1,
  errorSampleRate: 1,
  sampling: { custom: 1, network: 0.5 },
  beforeSend: (event, hint) => { void hint; return event; },
  network: { tracePropagationTargets: ['https://api.example.test'] },
  identity: { storage: 'memory', userTraitAllowlist: ['plan'] }
};
init(options); identify('user_smoke', { plan: 'pro' }); track('sdk_release_smoke', { safe: true }); resetUser();
function Consumer() {
  useSpectroIdentity({ userId: null });
  useSpectroRouteSync('route-key');
  const trackFromHook = useTrack();
  return createElement('button', { ...monitorProps('packed_button'), onClick: () => trackFromHook('packed_click') }, 'Packed');
}
createElement(SpectroProvider, { children: createElement(SpectroErrorBoundary, { fallback: null, children: createElement(Consumer) }) });
`,
);
writeFileSync(
  join(consumer, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      target: 'ES2022',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      jsx: 'react-jsx',
      types: ['react', 'react-dom'],
    },
    include: ['main.tsx'],
  }),
);
writeFileSync(
  join(consumer, 'index.html'),
  '<div id="app"></div><script type="module" src="/main.tsx"></script>',
);
const webRequire = createRequire(new URL('../apps/web/package.json', import.meta.url));
const { build } = await import(pathToFileURL(webRequire.resolve('vite')).href);
function canonicalPath(value) {
  return realpathSync(value.startsWith('file:') ? fileURLToPath(value) : value);
}
function normalizedPath(value) {
  return canonicalPath(value).replaceAll('\\', '/');
}
function writePeerProbeFiles() {
  writeFileSync(
    join(consumer, 'app-peer-smoke.mjs'),
    `console.log(JSON.stringify({ browser: import.meta.resolve('@spectro/browser'), react: import.meta.resolve('react') }));`,
  );
  writeFileSync(
    join(consumer, 'node_modules', '@spectro', 'react', 'adapter-peer-smoke.mjs'),
    `console.log(JSON.stringify({ browser: import.meta.resolve('@spectro/browser'), react: import.meta.resolve('react') }));`,
  );
  writeFileSync(
    join(consumer, 'node_modules', 'react-dom', 'renderer-peer-smoke.mjs'),
    `console.log(JSON.stringify({ react: import.meta.resolve('react') }));`,
  );
}
function readJsonProbe(path) {
  return JSON.parse(execFileSync(process.execPath, [path], { cwd: consumer, encoding: 'utf8' }));
}
function expectedPeerLayout() {
  return {
    reactPackage: normalizedPath(join(consumer, 'node_modules', 'react')),
    reactEntry: normalizedPath(join(consumer, 'node_modules', 'react', 'index.js')),
    browserPackage: normalizedPath(join(consumer, 'node_modules', '@spectro', 'browser')),
    browserEntry: normalizedPath(
      join(consumer, 'node_modules', '@spectro', 'browser', 'dist', 'index.js'),
    ),
  };
}
function verifyPeerResolution() {
  writePeerProbeFiles();
  const expected = expectedPeerLayout();
  const app = readJsonProbe(join(consumer, 'app-peer-smoke.mjs'));
  const adapter = readJsonProbe(
    join(consumer, 'node_modules', '@spectro', 'react', 'adapter-peer-smoke.mjs'),
  );
  const renderer = readJsonProbe(
    join(consumer, 'node_modules', 'react-dom', 'renderer-peer-smoke.mjs'),
  );
  for (const [owner, peers] of [
    ['app', app],
    ['adapter', adapter],
    ['renderer', renderer],
  ]) {
    assert.equal(normalizedPath(peers.react), expected.reactEntry, `${owner} React peer path`);
    if (owner !== 'renderer') {
      assert.equal(
        normalizedPath(peers.browser),
        expected.browserEntry,
        `${owner} browser peer path`,
      );
    }
  }
}
function verifyNpmPhysicalGraph(expectedReactVersion) {
  let dependencyOutput;
  try {
    dependencyOutput = execFileSync(
      'npm',
      ['ls', 'react', '@spectro/browser', '--all', '--json', '--long'],
      { cwd: consumer, encoding: 'utf8' },
    );
  } catch (error) {
    // Local file tarballs can produce ELSPROBLEMS even with one valid physical peer.
    // The version and realpath assertions below, not this exit status, decide acceptance.
    dependencyOutput = error.stdout;
  }
  const dependencyTree = JSON.parse(dependencyOutput);
  const expected = expectedPeerLayout();
  const reactPaths = new Set();
  const browserPaths = new Set();
  function collectDependencies(node) {
    for (const [name, dependency] of Object.entries(node.dependencies ?? {})) {
      if (name === 'react' || name === '@spectro/browser') {
        assert.equal(typeof dependency.path, 'string', `${name} physical path must be reported`);
        const physicalPath = normalizedPath(dependency.path);
        if (name === 'react') {
          assert.equal(dependency.version, expectedReactVersion);
          reactPaths.add(physicalPath);
        } else {
          assert.equal(dependency.version, version);
          browserPaths.add(physicalPath);
        }
      }
      collectDependencies(dependency);
    }
  }
  collectDependencies(dependencyTree);
  assert.deepEqual([...reactPaths], [expected.reactPackage], 'npm React physical graph');
  assert.deepEqual([...browserPaths], [expected.browserPackage], 'npm browser physical graph');
}
async function buildConsumer() {
  return await build({
    root: consumer,
    configFile: false,
    logLevel: 'warn',
    build: { write: false },
  });
}
function verifyViteModuleGraph(buildResult) {
  const moduleIds = new Set();
  for (const buildOutput of Array.isArray(buildResult) ? buildResult : [buildResult]) {
    for (const item of buildOutput.output ?? []) {
      if (item.type !== 'chunk') continue;
      for (const id of item.moduleIds ?? Object.keys(item.modules ?? {})) moduleIds.add(id);
    }
  }
  const expected = expectedPeerLayout();
  const reactRoots = new Set();
  const browserRoots = new Set();
  for (const id of moduleIds) {
    const filename = id.split('?', 1)[0];
    if (!filename.startsWith('/')) continue;
    let normalized;
    try {
      normalized = normalizedPath(filename);
    } catch {
      continue;
    }
    for (const [packageName, roots] of [
      ['react', reactRoots],
      ['@spectro/browser', browserRoots],
    ]) {
      const marker = `/node_modules/${packageName}/`;
      const markerIndex = normalized.lastIndexOf(marker);
      if (markerIndex >= 0) {
        roots.add(normalized.slice(0, markerIndex + marker.length - 1));
      }
    }
  }
  assert.deepEqual([...reactRoots].toSorted(), [expected.reactPackage], 'Vite React module graph');
  assert.deepEqual(
    [...browserRoots].toSorted(),
    [expected.browserPackage],
    'Vite browser module graph',
  );
}
async function verifyConsumerBuild(expectedReactVersion) {
  verifyPeerResolution();
  verifyNpmPhysicalGraph(expectedReactVersion);
  execFileSync('pnpm', ['exec', 'tsc', '-p', join(consumer, 'tsconfig.json')], {
    cwd: root,
    stdio: 'inherit',
  });
  verifyViteModuleGraph(await buildConsumer());
  execFileSync(process.execPath, [join(consumer, 'runtime-probe.mjs')], {
    cwd: consumer,
    env: { ...process.env, NODE_ENV: 'development' },
    stdio: 'inherit',
  });
  console.log(`Verified packed React ${expectedReactVersion} peers, module graph and runtime`);
}
await verifyConsumerBuild('19.3.1');
for (const [reactVersion, typesVersion, domTypesVersion] of [
  ['18.2.0', '18.2.79', '18.2.25'],
  ['18.3.1', '18.3.27', '18.3.7'],
]) {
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
      `@types/react@${typesVersion}`,
      `@types/react-dom@${domTypesVersion}`,
    ],
    { cwd: consumer, stdio: 'pipe', timeout: 120_000 },
  );
  // oxlint-disable-next-line no-await-in-loop -- each exact React peer version is verified in sequence.
  await verifyConsumerBuild(reactVersion);
}

const duplicateRoot = join(consumer, 'node_modules', '@spectro', 'react', 'node_modules');
mkdirSync(duplicateRoot, { recursive: true });
cpSync(join(consumer, 'node_modules', 'react'), join(duplicateRoot, 'react'), { recursive: true });
mkdirSync(join(duplicateRoot, '@spectro'), { recursive: true });
cpSync(
  join(consumer, 'node_modules', '@spectro', 'browser'),
  join(duplicateRoot, '@spectro', 'browser'),
  { recursive: true },
);
assert.throws(() => verifyPeerResolution(), /React peer path|browser peer path/u);
assert.throws(() => verifyNpmPhysicalGraph('18.3.1'));
const duplicateBuild = await buildConsumer();
assert.throws(() => verifyViteModuleGraph(duplicateBuild), /Vite (?:React|browser) module graph/u);
console.log('Same-version nested physical peer negative control rejected as required');
console.log(
  `SDK tarballs passed runtime, React SSR, React 18.2/18.3/19 declarations, resolved-path peer identity and browser builds: ${output}`,
);
