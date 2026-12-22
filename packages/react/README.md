# @spectro/react

Spectro's ESM-only React adapter. It delegates to one application-resolved `@spectro/browser` peer; React and the browser SDK are never bundled into this package.

This is an alpha release. The following synchronized `0.1.0-alpha.1` command is a **post-publication candidate example**; `@spectro/react` is not available before its first publication. Do not use this command until all five candidate packages are confirmed on npm:

```sh
npm install @spectro/browser@0.1.0-alpha.1 @spectro/react@0.1.0-alpha.1
```

Initialize the browser SDK once in browser-only bootstrap and explicitly call `destroy()` when the application shuts down. React mount, unmount, StrictMode cleanup, and route changes never initialize or destroy instrumentation.

```tsx
import { init } from '@spectro/browser';
import {
  SpectroErrorBoundary,
  SpectroProvider,
  useSpectroIdentity,
  useSpectroRouteSync,
  useTrack,
  monitorProps,
} from '@spectro/react';

const client = init({
  projectId: 'YOUR_PROJECT_ID',
  environment: 'production',
  apiKey: 'YOUR_BROWSER_WRITE_KEY',
  endpoint: 'https://ingest.example.com',
});

function Checkout() {
  const track = useTrack();
  useSpectroIdentity({ userId: 'user_123', traits: { plan: 'pro' } });
  return (
    <button {...monitorProps('checkout_submit')} onClick={() => track('checkout_started')}>
      Pay
    </button>
  );
}

export function App({ locationKey }) {
  useSpectroRouteSync(locationKey);
  return (
    <SpectroProvider client={client}>
      <SpectroErrorBoundary fallback={<p>Something went wrong.</p>}>
        <Checkout />
      </SpectroErrorBoundary>
    </SpectroProvider>
  );
}
```

Without a provider client, hooks delegate to the module singleton exported by the same resolved browser peer. Do not install duplicate React or browser copies. The provider does not create a client and does not persist identity.

## Identity and routes

`useSpectroIdentity({ userId, traits })` calls `identify()` in an effect only for a known, non-empty ID. `null`, `undefined`, loading states, unmount, and effect cleanup never reset identity. Logout must call the explicit `resetUser()` delegate, which rotates anonymous/session/page context through the browser SDK.

`useSpectroRouteSync(locationSignal)` treats its argument only as an effect dependency. After a committed route change it calls `notifyRouteChange()`; the browser SDK reads and sanitizes the actual location, owns the new page ID, and deduplicates a History observation followed by the hook. React never supplies a URL or page/session ID and never patches History.

## Errors and component summaries

`<SpectroErrorBoundary>` reports `manual_error` with `handled: true` by default while global runtime capture remains enabled. The browser's conservative coordinator handles supported exact identity/full-stack and recognized React 18 development guarded-replay observations; unknown shapes fail open and may produce duplicates. Set `errors: { deduplicateErrorBoundaries: false }` on browser `init()` to disable coordination only, never `captureRuntimeErrors: false` as a deduplication workaround.

The boundary supports a node/function fallback with `reset()`, `capture={false}`, and a local `onError`. Reporting is guarded once per occurrence/reset cycle. Nested errors belong to the nearest catching boundary.

No component names are sent by default. To opt in, pass only static, code-controlled identifiers:

```tsx
<SpectroErrorBoundary
  fallback={<p>Unable to render checkout.</p>}
  componentAllowlist={['CheckoutForm', 'CheckoutPage']}
>
  <CheckoutPage />
</SpectroErrorBoundary>
```

The adapter reads only React's supplied stack prefix, recognizes `at <Component>` lines, and emits at most 16 exact-allowlisted identifiers of at most 48 ASCII characters as `payload.componentStack`. The browser independently intersects them with the same allowlist. Both producers use bounded indexed reads, with at most 1,024 allowlist entries and no overridable array callbacks or iterators. Raw component-stack strings, locations, props, state, children, DOM text, input values, HTML, and dynamic `displayName` values are not transported. `beforeSend` may delete the summary but cannot add or mutate it. It never participates in server fingerprint V1/V2.

Deploy ADR-065-compatible ingestion, processor, and Product API validators before enabling component summaries; old strict ingestion rejects unknown fields atomically.

## Explicit interactions

`monitorProps(id)` returns a `data-spectro-monitor-id` attribute only for an explicit 1–120 character `[A-Za-z0-9_-]` ID. Invalid or missing IDs return an empty object without logging. It adds no listeners and derives nothing from labels, text, roles, names, DOM IDs, classes, selectors, or values. Existing browser click/submit instrumentation and keyboard behavior remain unchanged.

## SSR and delivery formats

Imports and server rendering do not read browser globals or emit telemetry; effects run only on the client. `@spectro/react` targets DOM React renderers and has no router, ReactDOM, or error-boundary runtime dependency. The generic route hook is tested with real browser-history TanStack Router 1.x and React Router 6/7 fixtures; memory history is not a substitute.

Plain static sites should use `@spectro/browser`'s self-contained ESM or IIFE artifacts instead. There is no React IIFE or import-map support claim.

## License

MIT. See LICENSE. This package-level license does not extend to other Spectro platform directories or the repository as a whole.
