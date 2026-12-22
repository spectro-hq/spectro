/* oxlint-disable no-underscore-dangle -- router controls are intentionally exposed to the Chrome driver. */
import React, { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider as TanStackRouterProvider,
  useRouterState,
} from '@tanstack/react-router';
import { BrowserRouter, useLocation, useNavigate } from 'react-router-dom';
import { init } from '@spectro/browser';
import { SpectroProvider, monitorProps, useSpectroRouteSync } from '@spectro/react';

const parameters = new URLSearchParams(globalThis.location.search);
const routerKind = parameters.get('router') ?? 'tanstack';
const lifecycle = parameters.get('lifecycle') !== '0';
const client = init({
  projectId: 'prj_react_router_matrix',
  environment: 'test',
  apiKey: 'sp_router_matrix_fixture',
  endpoint: globalThis.location.origin,
  errors: false,
  lifecycle,
  network: false,
  performance: false,
  interactions: true,
  persistence: false,
  identity: { storage: 'memory' },
});
if (!client) throw new Error('Browser client did not initialize');

function InteractionControls() {
  return React.createElement(
    'section',
    null,
    React.createElement(
      'button',
      { ...monitorProps('router_keyboard_action'), type: 'button' },
      'PRIVATE_BUTTON_TEXT_NEVER_SHIP',
    ),
    React.createElement(
      'form',
      {
        ...monitorProps('router_submit_action'),
        onSubmit(event) {
          event.preventDefault();
        },
      },
      React.createElement('input', {
        'aria-label': 'Private fixture input',
        defaultValue: 'PRIVATE_INPUT_VALUE_NEVER_SHIP',
      }),
    ),
  );
}

function EmptyPage() {
  return null;
}

function TanStackShell() {
  const location = useRouterState({ select: (state) => state.location });
  useSpectroRouteSync(location.key);
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(InteractionControls),
    React.createElement(Outlet),
  );
}

const rootRoute = createRootRoute({ component: TanStackShell });
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: EmptyPage,
});
const ordersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/orders',
  component: EmptyPage,
});
const replaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/replace',
  component: EmptyPage,
});
const tanStackRouter = createRouter({
  routeTree: rootRoute.addChildren([indexRoute, ordersRoute, replaceRoute]),
});

function ReactRouterShell() {
  const location = useLocation();
  const navigate = useNavigate();
  useSpectroRouteSync(location.key);
  useEffect(() => {
    globalThis.__reactRouterNavigate = navigate;
  }, [navigate]);
  return React.createElement(InteractionControls);
}

const root = createRoot(document.querySelector('#root'));
const application =
  routerKind === 'tanstack'
    ? React.createElement(TanStackRouterProvider, { router: tanStackRouter })
    : React.createElement(BrowserRouter, null, React.createElement(ReactRouterShell));
root.render(
  React.createElement(
    StrictMode,
    null,
    React.createElement(SpectroProvider, { client }, application),
  ),
);

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

globalThis.__routerFixture = {
  async navigate(path, replace = false) {
    if (routerKind === 'tanstack') {
      if (replace) tanStackRouter.history.replace(path);
      else tanStackRouter.history.push(path);
    } else {
      await globalThis.__reactRouterNavigate(path, { replace });
    }
    await sleep(40);
    await client.flush();
  },
  async back() {
    if (routerKind === 'tanstack') tanStackRouter.history.back();
    else await globalThis.__reactRouterNavigate(-1);
    await sleep(60);
    await client.flush();
  },
  async flush() {
    await sleep(30);
    await client.flush();
  },
  async teardown() {
    root.unmount();
    await sleep(20);
    client.destroy();
  },
};
