/* oxlint-disable no-underscore-dangle -- explicit recovery result handles are asserted in Chrome. */
import React, { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { init } from '@spectro/browser';
import { SpectroErrorBoundary, SpectroProvider } from '@spectro/react';

const scenario = new URLSearchParams(globalThis.location.search).get('scenario') ?? 'reset';
const sdkErrors = [];
const boundaryCalls = [];
const sharedError = new Error('recovery_probe');
let shouldThrow = true;
const client = init({
  projectId: 'prj_react_recovery',
  environment: 'test',
  apiKey: 'sp_react_recovery_fixture',
  endpoint: globalThis.location.origin,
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
if (!client) throw new Error('Recovery browser client did not initialize');

function Fail() {
  if (shouldThrow) throw sharedError;
  return null;
}
Fail.displayName = 'Fail';

function boundary(label, fallback, children) {
  return React.createElement(
    SpectroErrorBoundary,
    {
      fallback,
      componentAllowlist: ['Fail'],
      onError() {
        boundaryCalls.push(label);
      },
    },
    children,
  );
}

const root = createRoot(document.querySelector('#root'));
function application() {
  const child = React.createElement(Fail, { privateProp: 'PRIVATE_RECOVERY_PROP_NEVER_SHIP' });
  return React.createElement(
    StrictMode,
    null,
    React.createElement(
      SpectroProvider,
      { client },
      scenario === 'nested'
        ? boundary('outer', 'outer fallback', boundary('inner', 'inner fallback', child))
        : boundary(
            'resettable',
            ({ reset }) =>
              React.createElement(
                'button',
                {
                  id: 'reset',
                  type: 'button',
                  onClick() {
                    shouldThrow = false;
                    reset();
                  },
                },
                'Retry',
              ),
            child,
          ),
    ),
  );
}
function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
async function settle() {
  await sleep(45);
  await client.flush();
}

root.render(application());
globalThis.__recoveryFixture = (async () => {
  await sleep(45);
  await client.flush();
  if (scenario === 'reset') {
    document.querySelector('#reset').click();
    shouldThrow = true;
    root.render(application());
    await settle();
  }
  root.unmount();
  client.destroy();
  return { scenario, boundaryCalls, sdkErrors };
})();
