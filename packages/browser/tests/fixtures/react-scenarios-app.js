/* oxlint-disable no-underscore-dangle -- scenario results are intentionally exposed to the Chrome driver. */
import { init } from '@spectro/browser';

const parameters = new URLSearchParams(globalThis.location.search);
const scenario = parameters.get('scenario') ?? 'boundary-first';
const lifecycle = scenario === 'reset-user' || scenario === 'route';
const sdkErrors = [];
let beforeSendCalls = 0;
const client = init({
  projectId: 'prj_react_scenarios',
  environment: 'test',
  apiKey: 'sp_react_scenarios_fixture',
  endpoint: globalThis.location.origin,
  lifecycle,
  network: false,
  performance: false,
  interactions: false,
  persistence: false,
  identity: { storage: 'memory' },
  beforeSend(event) {
    beforeSendCalls += 1;
    if (scenario === 'drop' && event.type === 'error' && event.name === 'manual_error') return null;
    return event;
  },
  onError(error) {
    sdkErrors.push(error.message);
  },
});
if (!client) throw new Error('Scenario browser client did not initialize');

const error = new Error('scenario_probe');
function observeRuntime(value = error) {
  globalThis.dispatchEvent(new ErrorEvent('error', { error: value, message: value.message }));
}
function captureBoundary() {
  return client.captureException(error, { errorBoundary: true });
}
function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
async function settle() {
  await sleep(45);
  await client.flush();
}

globalThis.__scenarioFixture = (async () => {
  if (scenario === 'boundary-first') {
    const accepted = captureBoundary();
    observeRuntime();
    observeRuntime();
    observeRuntime();
    await settle();
    return { scenario, accepted, sdkErrors, beforeSendCalls };
  }
  if (scenario === 'drop') {
    observeRuntime();
    observeRuntime();
    const accepted = captureBoundary();
    await settle();
    return { scenario, accepted, sdkErrors, beforeSendCalls };
  }
  if (scenario === 'keepalive' || scenario === 'hidden' || scenario === 'pagehide') {
    observeRuntime();
    observeRuntime();
    if (scenario === 'keepalive') await client.flush({ keepalive: true });
    if (scenario === 'hidden') {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    if (scenario === 'pagehide') globalThis.dispatchEvent(new Event('pagehide'));
    const accepted = captureBoundary();
    await settle();
    return { scenario, accepted, sdkErrors, beforeSendCalls };
  }
  if (scenario === 'late') {
    observeRuntime();
    observeRuntime();
    const started = performance.now();
    while (performance.now() - started < 35) {
      // Deliberately block this test turn past the matching age before capture.
    }
    const accepted = captureBoundary();
    await settle();
    return { scenario, accepted, sdkErrors, beforeSendCalls };
  }
  if (scenario === 'destroy') {
    observeRuntime();
    client.destroy();
    const accepted = captureBoundary();
    await sleep(140);
    return { scenario, accepted, sdkErrors, beforeSendCalls };
  }
  if (scenario === 'reset-user') {
    const previous = client.getContext();
    observeRuntime();
    client.resetUser();
    const accepted = captureBoundary();
    const current = client.getContext();
    await settle();
    client.destroy();
    return {
      scenario,
      accepted,
      sdkErrors,
      beforeSendCalls,
      previousSession: previous.session?.id,
      currentSession: current.session?.id,
      previousPage: previous.page?.id,
      currentPage: current.page?.id,
    };
  }
  if (scenario === 'route') {
    observeRuntime();
    globalThis.history.pushState({}, '', '/after-error?secret=PRIVATE_ROUTE_QUERY_NEVER_SHIP');
    client.notifyRouteChange();
    const accepted = captureBoundary();
    await settle();
    client.destroy();
    return { scenario, accepted, sdkErrors, beforeSendCalls };
  }
  if (scenario === 'manual-duplicates') {
    const first = captureBoundary();
    const second = captureBoundary();
    await settle();
    client.destroy();
    return { scenario, first, second, sdkErrors, beforeSendCalls };
  }
  throw new Error(`Unknown scenario: ${scenario}`);
})();
