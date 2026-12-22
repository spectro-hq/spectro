/* oxlint-disable no-underscore-dangle -- explicit window handles are assertable static-HTML fixtures. */
globalThis.runStandaloneAcceptance = async function runStandaloneAcceptance(api) {
  const client = api.init({
    projectId: 'prj_standalone_static',
    environment: 'test',
    apiKey: 'sp_standalone_fixture',
    endpoint: globalThis.location.origin,
    lifecycle: true,
    network: false,
    performance: false,
    interactions: true,
    persistence: false,
    identity: { storage: 'memory' },
  });
  if (!client) throw new Error('Standalone browser client did not initialize');
  const customId = client.track('standalone_custom', {
    safe: true,
    password: 'PRIVATE_CUSTOM_VALUE_NEVER_SHIP',
  });
  if (!customId) throw new Error('Standalone custom event was not accepted');
  client.captureException(new Error('standalone_manual'), { handled: true });
  globalThis.history.pushState({}, '', '/next?secret=PRIVATE_ROUTE_QUERY_NEVER_SHIP');
  const duplicateNotification = client.notifyRouteChange();
  await client.flush();
  globalThis.__standaloneClient = client;
  globalThis.__standaloneResult = {
    version: api.VERSION,
    sdkVersion: client.getContext().sdk.version,
    duplicateNotification,
    exports: Object.keys(api).toSorted(),
  };
};

globalThis.finishStandaloneAcceptance = async function finishStandaloneAcceptance() {
  const client = globalThis.__standaloneClient;
  await client.flush();
  client.destroy();
  globalThis.__standaloneAfterDestroy = {
    track: client.track('after_destroy'),
    notify: client.notifyRouteChange(),
  };
};
