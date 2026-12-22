/* oxlint-disable no-await-in-loop, no-underscore-dangle -- bounded polling and explicit diagnostic window handles. */
import React, { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { init } from '@spectro/browser';
import { SpectroErrorBoundary, SpectroProvider } from '@spectro/react';

const parameters = new URLSearchParams(globalThis.location.search);
const shared = parameters.get('shared') === '1';
const coordinated = parameters.get('coordinated') !== '0';
const observations = [];
const sdkErrors = [];
const identity = new WeakMap();
let nextIdentity = 0;
const sharedError = new Error('probe');

function note(kind, value) {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return;
  if (!identity.has(value)) identity.set(value, ++nextIdentity);
  observations.push({
    kind,
    identity: identity.get(value),
    message: typeof value.message === 'string' ? value.message : undefined,
    stack: typeof value.stack === 'string' ? value.stack : undefined,
    monotonicAt: performance.now(),
  });
}

globalThis.addEventListener(
  'error',
  (event) => {
    if (event.error?.message === 'probe') note('global', event.error);
  },
  true,
);

const client = init({
  projectId: 'prj_react_browser_matrix',
  environment: 'test',
  apiKey: 'sp_browser_matrix_fixture',
  endpoint: globalThis.location.origin,
  errors: { deduplicateErrorBoundaries: coordinated },
  lifecycle: false,
  network: false,
  performance: false,
  interactions: false,
  persistence: false,
  identity: { storage: 'memory' },
  onError(error) {
    sdkErrors.push(error.message);
  },
});
if (!client) throw new Error('Browser client did not initialize');

function DynamicPrivateName() {
  return React.createElement(Fail, { privateProp: 'PRIVATE_PROP_NEVER_SHIP' });
}
DynamicPrivateName.displayName = 'DynamicPrivateName';

function Fail() {
  throw shared ? sharedError : new Error('probe');
}
Fail.displayName = 'Fail';

const root = createRoot(document.querySelector('#root'));
root.render(
  React.createElement(
    StrictMode,
    null,
    React.createElement(
      SpectroProvider,
      { client },
      React.createElement(
        SpectroErrorBoundary,
        {
          fallback: 'PRIVATE_FALLBACK_TEXT_NEVER_SHIP',
          componentAllowlist: ['Fail'],
          onError(error) {
            note('boundary', error);
          },
        },
        React.createElement(DynamicPrivateName),
      ),
    ),
  ),
);

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForBoundary() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (observations.some((observation) => observation.kind === 'boundary')) return;
    await sleep(10);
  }
  throw new Error('React boundary did not catch the fixture error');
}

globalThis.__reactFixture = (async () => {
  await waitForBoundary();
  await sleep(60);
  await client.flush();
  globalThis.setTimeout(() => {
    throw new Error('unrelated_global_failure');
  }, 0);
  await sleep(50);
  await client.flush({ priority: 'immediate' });
  root.unmount();
  client.destroy();
  return {
    reactVersion: React.version,
    coordinated,
    shared,
    observations,
    sdkErrors,
  };
})();
