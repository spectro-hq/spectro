# @spectro/browser

Spectro's browser SDK captures errors, performance, network signals, session/page lifecycles, explicitly marked interactions, and custom events.

This is an alpha release published on npm under the `alpha` dist-tag:

```sh
npm install @spectro/browser@0.1.0-alpha.1
```

Initialize once in your browser application entry point (after the browser is available for SSR frameworks):

```ts
import { init, identify, resetUser, track, captureException } from '@spectro/browser';

init({
  projectId: 'YOUR_PROJECT_ID',
  environment: 'development',
  apiKey: 'YOUR_BROWSER_WRITE_KEY',
  endpoint: 'https://ingest-staging.spectrohq.com',
  release: 'my-app@0.1.0',
});

track('checkout_started', { source: 'cart' });
captureException(new Error('Example handled error'));
```

Create the browser write key in your Spectro project. Its project and environment must match the SDK options. Restrict allowed origins to your application's exact origin, including scheme and port. Browser write keys are visible to users and authorize event submission only. Never use an Auth0 secret or Console session as a write key.

`endpoint` is the ingestion origin, without `/v1/envelope`: the transport appends that path. The staging host above is for invited testing, not a general public ingestion service. If your Content Security Policy restricts `connect-src`, allow your ingestion origin.

Automatic error, performance, Fetch/XHR and lifecycle capture are enabled by default. Interaction capture only observes elements explicitly marked with `data-spectro-monitor-id`. Resource Timing capture is opt-in. Disable individual plugins using `errors: false`, `performance: false`, `network: false`, `lifecycle: false`, or `interactions: false`.

```html
<button data-spectro-monitor-id="checkout.submit">Place order</button>
```

The SDK excludes passwords, input values, authorization, cookies, request/response bodies, and element text by default. Sensitive property keys are filtered recursively, but custom properties still require review: avoid putting personal or sensitive content in arbitrary fields.

## Identity and logout

Every captured event receives a high-entropy `context.user.anonymousId`. By default only that anonymous ID is persisted in `sessionStorage`, scoped by project and environment. Set `identity: { storage: 'memory' }` to disable Web Storage persistence. Storage failures fall back to memory, and the SDK never writes identity cookies. User IDs and traits are not persisted.

```ts
const eventId = identify('user_123', { plan: 'pro', company: { size: 42 } });
// Later, when the application logs the user out:
resetUser();
```

`identify()` trims and validates the user ID (1–256 characters), recursively scrubs and bounds traits, and rejects a normalized trait snapshot larger than 4,096 serialized bytes. The first changed user ID/trait snapshot emits one `user_identified` custom event containing the full normalized traits. Repeating an identical snapshot does not emit a duplicate. The return value is that event's ID when a changed identification is accepted, and `undefined` for an unchanged snapshot, invalid input, an intentional hook/sampling drop, an uninitialized client, or a destroyed client.

Routine events contain only `anonymousId` and `id`. To include a minimal trait subset on routine context, explicitly configure `identity: { userTraitAllowlist: ['plan'] }`. Minimize identity data even when keys are not sensitive: key-based filtering is not secret detection.

`resetUser()` clears the user ID and traits, rotates `anonymousId`, and starts a fresh session and page lifecycle (`session_start` plus `page_view`) so pre-logout and post-logout activity is not merged. It does not emit a raw logout payload or log out a Console user. Both methods are available on the initialized client and as module-level functions.

## Post-privacy `beforeSend`

```ts
init({
  // ...project options
  beforeSend(event, hint) {
    if (event.type === 'custom' && event.name === 'noisy_event') return null;
    if (event.type === 'custom') event.payload.properties.reviewed = true;
    console.debug(hint.category, hint.priority);
    return event;
  },
});
```

The hook runs after context construction, built-in privacy filtering, and initial schema/size validation, but before sampling and queueing. It receives a deep-cloned event and only `{ category, priority }` as capture metadata. Return the event to accept a bounded mutation or `null` to drop it intentionally. Returning `undefined`, another type, or throwing reports through `onError` and drops the event.

Returned events are untrusted: event ID/type/name/version/timestamp, SDK identity, project ID, and environment cannot change; custom properties, performance attribution, user traits, and tags are scrubbed again; page, network, and error source URLs are stripped of credentials, queries, and unsafe fragments; and schema plus the 64 KiB event limit are enforced again. A failed check drops the candidate instead of sending an unreviewed mutation. Do not place secrets in allowed free-text fields.

## Deterministic sampling

`sampleRate` and `errorSampleRate` default to `1`. Category rates under `sampling` support `performance`, `network`, `resourceTiming`, `interactions`, and `custom`; each must be a finite number from 0 through 1. Invalid rates report through `onError` and make browser `init()` return `undefined`.

Decisions are deterministic from the session ID (or anonymous/event ID fallback) and category, keeping a retained session's category timeline coherent across retries. Category rates fall back to `network` for Resource Timing when applicable, then to `sampleRate`. Lifecycle events remain coherent unless `sampleRate` is `0`. Unhandled errors use `errorSampleRate` instead of routine `sampleRate`. Urgent non-aborted transport failures, HTTP 408, and HTTP 5xx network events are always retained and bypass routine network/global buckets. Sampling runs after `beforeSend` and before memory queues, IndexedDB, or transport.

Resource Timing remains opt-in. High-volume applications enabling `network: { captureResourceTiming: true }` should choose an explicit measured `sampling.resourceTiming` rate; enabling capture alone leaves its rate at `1`.

## Opt-in W3C trace propagation

```ts
init({
  // ...project options
  network: {
    // true means same-origin HTTP(S) only. This is the safest default when enabled.
    tracePropagationTargets: true,
    // Or narrowly allow trusted origins / URL prefixes / regular expressions:
    // tracePropagationTargets: ['https://api.example.com', /\/v1\/orders$/],
  },
});
```

Propagation is disabled by default. For eligible Fetch and XHR operations Spectro generates a random W3C v00 `traceparent` and adds matching `context.trace.traceId` and `spanId` to the network event. Existing caller `traceparent` headers are never overwritten; valid v00 values are used for correlation. Spectro ingestion, non-HTTP(S) requests, and non-matching third-party requests are excluded, and credentials mode is unchanged. Cryptographic randomness or instrumentation failures degrade without crashing the host application.

Adding `traceparent` can trigger a CORS preflight. The destination must accept the header; only allow trusted targets that need correlation. Spectro does not add OpenTelemetry dependencies or become a distributed-tracing backend.

Routine events flush every five seconds, while high-priority failures use a short coalescing window. Page exit delivery is best-effort. A bounded IndexedDB outbox retries urgent events after reload/reconnect; set `persistence: false` to disable it. Delivery is at least once across ambiguous failures. `flush()` requests delivery, and `destroy()` removes instrumentation without implicitly flushing.

## Delivery, retry classification, and CORS

Quota enforcement remains `off` by default under ADR-067; these transport behaviors prepare clients before any future server enforcement is authorized.

- **Retryable failures (`408`, `429`, `5xx`, network errors, and invalid `2xx` responses)** restore the same ordered event IDs and retry within the existing queue (500 events / 4 MiB), IndexedDB urgent outbox (100 events / 1 MiB / 24 hours), and 8-attempt bounds.
- **Server lower bounds (`429` including `rate_limited`, and retryable `503` with `Retry-After`)** parse delta-seconds and RFC 9110 IMF-fixdate headers safely, compute `max(exponential backoff, Retry-After)`, and add bounded strictly positive jitter (`>= 1 ms`) after that lower bound. Every send lane—periodic flush, immediate urgent coalescing, 50-event batch threshold, `online` reconnect, `visibilitychange` (`hidden`), `pagehide`, and explicit `flush()` calls—honors both active exponential backoff and server `Retry-After` cooldowns. Active server cooldowns persist in the scoped IndexedDB outbox across reloads without extending 24-hour age or 8-attempt limits. Reconnect resets local exponential backoff only and never clears or shortens an active `Retry-After`.
- **Safe timers, bounded metadata reads, and 24-hour outbox bounds**: long monthly `Retry-After` delays wake in slices of at most 60 seconds rather than scheduling unsafe long JavaScript timers, never send early, and never extend the browser outbox or in-memory queue beyond the documented 24-hour retention limit (even after eviction and retry). Error body reads are bounded to 4 KiB and 250 ms over streaming bodies only, and `2xx` responses require an integer `accepted` count strictly equal to the sent batch length. Expired records are pruned and reported through `onError`.
- **Permanent non-retryable failures (`400`, `401`, `403`, `409`, `413`)** remove only the rejected batch from memory and IndexedDB (serialized after pending saves) without consuming retry attempts or discarding unrelated queued batches, and report one sanitized `SpectroTransportError` (status, allowlisted documented ingestion machine `code`, and optional bounded `scope`/`window`/`resource` metadata—never unknown codes, raw bodies, error messages, headers, or API keys) through `onError`.
- **CORS requirement**: cross-origin ingestion deployments must expose `Retry-After` via `Access-Control-Expose-Headers: Retry-After` and ensure reverse proxies do not strip either header. Without that exposure, browsers hide `Retry-After` and the SDK falls back to bounded exponential backoff.
- **Legacy SDK compatibility (`<= 0.1.0-alpha.1`)**: older browser SDK releases collapse every non-2xx response into a generic retryable error, ignore `Retry-After`, reset retry timers on `online`, can bypass backoff during keepalive flushes, and retry permanent `4xx` responses up to the 8-attempt ceiling.

Capture methods degrade safely and report through an optional `onError` callback. Do not log sensitive application data in that callback. Alpha support targets modern browsers with Fetch and ESM.

## Route notification and React error boundaries

`notifyRouteChange()` invokes the browser-owned navigation handler using the current sanitized browser location. It returns the accepted `page_route_change` ID, or `undefined` for an unchanged URL, disabled/unstarted lifecycle, dropped capture, or destroyed client. React routers can notify through `@spectro/react` without passing URLs or page/session IDs; History observation plus notification is idempotent.

Explicitly marked React boundary captures are coordinated with runtime observations by default. Global runtime capture stays enabled. The coordinator uses only bounded normalized data, exact identity/full-stack matches, and the documented React 18 development guarded-replay exception. It never deduplicates ordinary manual calls, promise/resource events, unrelated errors, or cross-client/session/page/epoch observations. Only an accepted `captureException(error, { errorBoundary: true })` can suppress up to two matching runtime observations across both orderings. Hook/sampling drops, ambiguous evidence, expiry, resets, keepalive/unload, and teardown fail open. Set `errors: { deduplicateErrorBoundaries: false }` to roll back coordination; do not disable `captureRuntimeErrors` as a deduplication workaround.

Boundary component summaries are opt-in through `componentSummary: { names, allowlist }`. Only exact allowlisted identifiers satisfying the protocol bounds reach `payload.componentStack`; the allowlist itself is not serialized. Producers use bounded indexed reads for at most 16 names and 1,024 allowlist entries, never overridable array callbacks or iterators. Missing/empty allowlists and hostile/invalid inputs emit no component field. `beforeSend` may delete the summary but cannot add or change it. Component names never affect server fingerprint V1/V2. Update strict server validators before enabling this additive field.

## Standalone ESM and classic IIFE

The package archive includes self-contained `dist/standalone/browser.esm.js` and `dist/standalone/browser.iife.js`, also exported as `@spectro/browser/standalone/esm` and `@spectro/browser/standalone/iife`. They bundle runtime dependencies and build-time Ajv validators generated from the original protocol schemas, contain no bare imports or runtime schema compilation, and expose the explicit `init`, `track`, `captureException`, `identify`, `resetUser`, `flush`, `destroy`, and `notifyRouteChange` API plus `VERSION`. The classic script creates one `SpectroBrowser` global. Neither format auto-initializes, embeds credentials, uses `eval`/`new Function`, or requires a bundler.

```html
<script type="module">
  import { init, track } from './browser.esm.js';
  const client = init({
    projectId: 'prj_example',
    environment: 'production',
    apiKey: 'YOUR_BROWSER_WRITE_KEY',
    endpoint: 'https://ingest.example.com',
  });
  track('static_page_ready');
  // Explicitly flush and destroy during application teardown when needed.
</script>
```

For a classic script, load `browser.iife.js` and call `SpectroBrowser.init(...)` explicitly. `@spectro/react` remains ESM-only; no React IIFE or import-map support is claimed.

## License

MIT. See LICENSE. Other directories of the Spectro platform repository have separate licensing status.
