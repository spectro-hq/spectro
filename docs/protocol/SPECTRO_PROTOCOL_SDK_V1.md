# Spectro Protocol and SDK Interfaces V1

## Protocol boundary

`@spectro/protocol` defines schemas, protocol types, version constants, serialization constraints, and strict validation. It does not implement browser instrumentation, sampling, transport policy, storage, or product business logic.

## Transport and event envelopes

```ts
interface Envelope {
  version: 1;
  sentAt: number;
  items: Array<{ type: 'event'; payload: SpectroEvent }>;
}

interface SpectroEvent<TType extends EventType, TPayload> {
  id: string;
  type: TType;
  name: string;
  version: 1;
  timestamp: number;
  context: EventContext;
  payload: TPayload;
}
```

Event types are `session`, `page`, `error`, `performance`, `network`, `interaction`, and `custom`. Event names are lowercase snake_case and at most 64 characters.

## Context

Every event includes SDK identity, project identity, and environment. Optional namespaces include session, user, page, device, browser, OS, release, trace, and bounded tags. Authentication is carried by `X-Spectro-Key` or an authorization header, never in event JSON.

## Payloads

- Error: mechanism, message, handled state, bounded stack frames, source, optional fingerprint hints, and an optional bounded `componentStack` partial component summary.
- Performance: metric, numeric value, unit, rating, navigation type, and bounded attribution.
- Network: sanitized URL/method, response status, timing, initiator, and success state.
- Interaction: stable monitor ID and limited target metadata; target text is absent by default.
- Custom: JSON-only properties used by `track(name, properties)`.
- Session and page: lifecycle actions and minimal contextual data.

## Validation and limits

- The SDK normalizes and performs best-effort validation; ingestion validates strictly.
- Before enqueueing, custom properties, user traits, and tags recursively remove sensitive keys for passwords, authorization, cookies, input values, secrets, and request/response bodies.
- Single serialized event maximum: 64 KiB.
- Serialized envelope maximum: 1 MiB.
- Strings, arrays, object depth, stack frames, and tag counts are bounded by schemas or SDK normalization.
- Rejected envelopes are atomic in V1: no items are persisted.

## First public SDK slice

```ts
interface SpectroClient {
  track(name: string, properties?: JSONObject): string | undefined;
  flush(options?: FlushOptions): Promise<FlushResult>;
}

interface FlushOptions {
  keepalive?: boolean;
  priority?: 'immediate' | 'batch';
}

interface BrowserClient extends SpectroClient {
  captureException(value: unknown, options?: CaptureExceptionOptions): string | undefined;
  identify(userId: string, traits?: JSONObject): string | undefined;
  resetUser(): void;
  destroy(): void;
}

interface Transport {
  send(envelope: Envelope, options?: FlushOptions): Promise<TransportResult>;
}
```

`track()` produces a custom event through the same builder and context path future instrumentation uses. It returns `undefined` after reporting invalid input through the optional `onError` hook; SDK failures never escape into the host application. Browser clients send unhandled runtime errors, unhandled promise rejections, unhandled manual errors, timeouts, HTTP 408, and 5xx network failures after a short coalescing window. They send routine events every five seconds and start a batch early at 50 queued events. An urgent send includes up to eight recent earlier events from the same session and page when available. When the document becomes hidden or receives `pagehide`, clients make a best-effort keepalive flush limited to 60 KiB and 100 events; events that do not fit remain queued for a later flush. `flush({ keepalive: true })` requests the same bounded transport policy; `flush({ priority: 'immediate' })` sends the urgent lane.

Browser transport classifies failures before restoring a batch (while server quota enforcement remains `off` by default under ADR-067). Permanent `400`, `401`, `403`, `409`, and `413` responses remove only the rejected batch from memory and IndexedDB (serialized after pending saves) without consuming retry attempts or discarding unrelated batches, and report one sanitized `SpectroTransportError` containing only allowlisted documented ingestion error codes through `onError`. Error metadata reads are bounded in both bytes (4 KiB) and time over streaming bodies only, and `2xx` responses require an integer `accepted` count strictly equal to the sent batch length. Retryable network errors, invalid `2xx` responses, `408`, `429`, and `5xx` restore the same ordered event IDs with bounded exponential backoff. Every send lane—periodic, urgent, batch-ready, `online` reconnect, `visibilitychange`, `pagehide`, and explicit `flush()`—honors both active local backoff and CORS-exposed `Retry-After` headers (delta-seconds or IMF-fixdate on `429` and retryable `503`), waiting at least `max(backoff, Retry-After)` with bounded strictly positive jitter (`>= 1 ms`) added after that lower bound. Active server cooldowns persist in the scoped IndexedDB outbox across reloads without extending 24-hour age or 8-attempt bounds. Reconnect resets local backoff only and never clears or shortens an active `Retry-After`, and long delays wake in slices of at most 60 seconds without creating unsafe timers. Cross-origin ingestion deployments must send `Access-Control-Expose-Headers: Retry-After`. Legacy SDK releases (`<= 0.1.0-alpha.1`) collapse non-2xx responses into generic retryable errors, ignore `Retry-After`, reset retry timers on `online`, and can bypass backoff on keepalive flushes.

The in-memory browser queue is limited to 500 events and 4 MiB, with a 24-hour age bound. Browser clients persist urgent events in IndexedDB by default so they can retry them after a reload or reconnect. The outbox is scoped by project and environment, retains at most 100 events and 1 MiB for 24 hours, and gives up after eight failed attempts. Set `persistence: false` to disable it. Only validated, privacy-filtered event records are stored, never API keys. If IndexedDB is unavailable, the SDK uses memory only; storage failures are reported through `onError` and delivery continues from memory when possible. Delivery across ambiguous failures is at-least-once, so a retry may be observed more than once.

`init()` follows the same containment rule: malformed runtime options or missing platform capabilities are reported through `onError` when available and return `undefined` rather than throwing into the host application.

## React adapter and component summaries

`@spectro/react` is an independent ESM-only adapter with React `^18.2.0 || ^19.0.0` and the aligned browser alpha as peers. `<SpectroProvider client?>` and its hooks delegate to the explicit client or the same resolved browser singleton. Applications still initialize and destroy the browser SDK explicitly; React effects never initialize/destroy instrumentation, reset identity on unknown auth state, or supply URLs/page/session IDs. `useSpectroRouteSync(signal)` calls browser-owned `notifyRouteChange()` after commit, and `monitorProps()` only returns an explicit valid monitor attribute.

`<SpectroErrorBoundary>` captures marked `manual_error` events and supports a local occurrence/reset guard. Browser runtime capture remains enabled. The browser coordinator pairs only explicitly marked boundary captures with runtime observations inside one client, isolation generation, session/page, epoch, and 25 ms maximum matching age. It uses exact weak identity, complete normalized-stack equality, or the narrowly indexed React 18 guarded-replay signature; accepted manual events alone create suppression authority, with one shared two-observation budget. Unknown, ambiguous, expired, cross-context, rejected, or sampled-out cases fail open. Pending snapshots contain normalized privacy-bounded data only and are released before context reset, keepalive/unload, and destroy. Ordinary flush awaits scheduled release without extending the matching age. Set `errors: { deduplicateErrorBoundaries: false }` to disable coordination only.

Error V1 adds optional `payload.componentStack`: 1–16 ordered identifiers, each 1–48 ASCII characters matching `^[A-Za-z_$][A-Za-z0-9_$.-]{0,47}(?![\s\S])`. The React adapter extracts only exact entries from an explicit static allowlist, empty by default, and the browser intersects names with that allowlist again. Raw React component-stack strings, locations, props/state, DOM content, and dynamic names are not transported. `beforeSend` may delete the summary but cannot add, replace, reorder, or mutate it. The field is diagnostic JSON only and does not affect server fingerprint V1/V2, symbolication, issue identity, filters, alerts, or release dimensions. Deploy updated strict ingestion/processor/Product API validators before enabling producers; old strict ingestion rejects the additive field atomically. No ClickHouse migration is required.

Browser fetch transport does not set `keepalive` for ordinary envelopes because browser keepalive quotas are smaller than the protocol's 1 MiB envelope limit. The bounded keepalive policy is specified in [ADR-048](../adr/ADR-048_BROWSER_BATCH_DELIVERY.md).

## Browser identity and post-privacy capture controls

Browser clients generate an `anon_<uuid-v7>` anonymous ID and attach it as `context.user.anonymousId` without changing the event envelope version. Only the anonymous ID is stored by default, in `sessionStorage` under a project/environment-scoped key. `identity.storage` can be `'session'` or `'memory'`; unavailable Web Storage falls back to memory. No identity cookies, persistent user IDs, or persisted traits are used.

`identify(userId, traits?)` validates a trimmed 1–256-character user ID, applies the same recursive JSON and sensitive-key normalization as custom properties, and enforces an aggregate 4,096-byte normalized trait ceiling. A changed user ID or normalized full trait snapshot emits one `user_identified` custom event whose `payload.properties` contains the full normalized snapshot. An identical repeated call emits nothing. The method returns the accepted `user_identified` event ID, or `undefined` for an unchanged snapshot, invalid input, a hook/sampling drop, or no active client.

Routine event user context contains only `anonymousId`, optional `id`, and an explicitly configured `identity.userTraitAllowlist` subset. Full traits are never copied onto every event. `resetUser()` clears identification, rotates the anonymous ID, resets the ADR-036 session storage, and captures a new `session_start` and `page_view`. Late request observations from the prior page/session context are not rebound to the new identity. No raw logout payload is emitted. Both methods also exist as module-level singleton functions. Applications must minimize identity data; recursive key filtering does not detect secrets stored under allowed names.

The core capture order is:

```text
Context -> built-in privacy normalization -> initial schema/size check
  -> beforeSend(clonedEvent, { category, priority })
  -> returned-event re-scrub and schema/size revalidation
  -> deterministic sampling -> queue/outbox
```

`beforeSend` is optional and returns `SpectroEvent | null`. `null` intentionally drops without an error; `undefined`, non-object results, callback exceptions, identity/version mutations, and failed post-hook validation report through `onError` and drop. The callback never receives API keys, raw headers/cookies/bodies, DOM nodes, request objects, or thrown values. Returned custom properties, performance attribution, user traits, and tags are scrubbed again. Page/referrer/route, network request, and error source/stack URLs cannot retain or introduce credentials, queries, or unsafe fragments. Event ID, type, name, version, timestamp, SDK identity, project ID, and environment are immutable, and the returned event must still satisfy `validateEvent()` and `MAX_EVENT_BYTES`.

## Deterministic SDK sampling

`sampleRate` and `errorSampleRate` default to `1.0`. `sampling.performance`, `network`, `resourceTiming`, `interactions`, and `custom` provide category overrides; all rates must be finite numbers in `[0, 1]`. Invalid rates are reported through `onError`, and browser `init()` returns `undefined`.

A stable hash of `session.id ?? user.anonymousId ?? event.id` plus the sampling category determines acceptance, so a session's retained category is coherent and a retry cannot flip its decision. `session` and `page` lifecycle events are retained unless `sampleRate` is `0`; they are not subjected to custom or interaction rates. Errors use `errorSampleRate`, including unhandled runtime/promise/manual errors, independently of routine `sampleRate`. Unsuccessful network events assigned immediate priority, including non-aborted transport failures, HTTP 408, and HTTP 5xx, bypass routine network and global rates at full retention.

Routine Fetch/XHR uses `sampling.network ?? sampleRate`; Resource Timing uses `sampling.resourceTiming ?? sampling.network ?? sampleRate`; performance, interactions, and custom events use their respective category override or `sampleRate`. Sampling occurs only after privacy and `beforeSend`, so rejected events never enter memory, IndexedDB, or transport. Resource Timing remains opt-in, and enabling it does not change its default rate from `1.0`; high-volume applications should set an explicit measured `resourceTiming` rate.

## Browser W3C trace propagation

`network.tracePropagationTargets` accepts `false`/`undefined` (disabled, the default), `true` (same-origin HTTP(S) only), or a readonly array of trusted string origins/URL prefixes and regular expressions matched against the sanitized request URL. Empty arrays match nothing. Spectro's ingestion envelope URL, non-HTTP(S) schemes, and disallowed cross-origin requests never receive propagation headers.

For eligible Fetch and XMLHttpRequest operations, browser cryptographic randomness generates nonzero 16-byte trace IDs and 8-byte span IDs formatted as `00-<32-lowercase-hex>-<16-lowercase-hex>-01`. Existing caller `traceparent` headers are preserved; valid W3C v00 values supply the event's trace identifiers instead of being overwritten. The corresponding `fetch_request` or `xhr_request` includes `context.trace.traceId` and `spanId`. Fetch header forms and XHR multi-subscriber cleanup preserve host behavior, and credentials mode is never changed. Missing cryptographic randomness or propagation failures degrade safely.

This header is not CORS-safelisted and may cause preflight; destinations must explicitly accept it. The implementation uses local formatting only, with no OpenTelemetry dependency, OTLP exporter, span processor, or backend tracing engine.

## Browser session and page lifecycle

Browser `init()` enables the session/page lifecycle plugin by default. Sessions are scoped to a tab and project/environment, survive reloads through `sessionStorage`, and rotate after 30 minutes without SDK or browser activity. A new session emits `session_start`.

The inactivity timeout can be set with `lifecycle.sessionTimeoutMs`; `lifecycle: false` disables automatic lifecycle instrumentation. The timeout must be a positive finite number of milliseconds.

Every initialization creates a page ID and emits `page_view`. A `pushState`, `replaceState`, `popstate`, or hash route that changes the sanitized URL creates a new page ID and emits `page_route_change`; later events receive that new page context. Query strings, credentials, and arbitrary fragments are excluded from captured URLs. Hash-router paths beginning with `#/` are retained without their query portion.

`destroy()` removes lifecycle listeners, the automatic flush timer, and restores owned History wrappers. It does not implicitly flush or emit unreliable unload end events.

## Browser error capture

Browser `init()` enables error capture by default. Uncaught runtime errors emit `runtime_error`, unhandled promise rejections emit `unhandled_rejection`, and failed script, stylesheet, image, or other resource loads emit `resource_error`. Automatic capture can be disabled with `errors: false`; runtime, promise, and resource capture can also be toggled independently.

`captureException(value, options)` emits `manual_error`, defaults to `handled: true`, and accepts optional bounded fingerprint hints. Arbitrary thrown or rejected objects are never serialized. The SDK extracts bounded error-like scalar fields, converts recognized browser stacks to structured frames, discards unsupported stack lines, and removes credentials, queries, and fragments from source URLs. Final error normalization and fingerprinting remain server-side.

Automatic listeners do not prevent browser defaults. `destroy()` removes both lifecycle and error listeners.

## Browser performance capture

Browser `init()` enables performance capture by default. Google's `web-vitals` library supplies CLS, FCP, INP, LCP, and TTFB semantics. Spectro emits `web_vital_cls`, `web_vital_fcp`, `web_vital_inp`, `web_vital_lcp`, and `web_vital_ttfb`, plus native `long_task` and `navigation_timing` events.

Performance capture can be disabled with `performance: false`; Web Vitals, long tasks, and navigation timing can also be toggled independently. CLS uses the `score` unit and other emitted performance metrics use milliseconds. The library's `needs-improvement` rating maps to `needs_improvement` in the protocol.

The SDK never queues raw attribution objects, DOM nodes, selectors, `PerformanceEntry` objects, or resource URLs. It retains only an explicit primitive allowlist. DOM targets become a bounded `monitor:<id>` only for valid `data-spectro-monitor-id` values and otherwise become `element`.

Web Vitals registration is page-global and happens at most once per loaded SDK module. Client destruction unsubscribes Spectro delivery and disconnects native observers. Delayed callbacks use their navigation URL to recover the matching bounded session/page context instead of inheriting a later SPA route. Unsupported browser APIs degrade silently.

## Browser network capture

Browser `init()` enables Fetch and XMLHttpRequest capture by default. Completed operations emit `fetch_request` or `xhr_request`; `network: false` disables all automatic network capture, and `captureFetch` and `captureXhr` can be toggled independently. Resource Timing emits `resource_request` only when `captureResourceTiming: true` because asset-level collection remains opt-in until production sampling and volume defaults exist.

Network events contain only an uppercase bounded method, a sanitized HTTP(S) URL, monotonic start and duration values, optional response status, initiator, and success state. Credentials, queries, fragments, headers, cookies, request bodies, response bodies, response text, and arbitrary request objects are never queued. Fetch rejection and XHR abort, timeout, or network completion are unsuccessful; HTTP 4xx and 5xx responses are also unsuccessful.

Fetch and XMLHttpRequest wrappers are shared by active SDK subscribers and are restored when the last subscriber is destroyed, provided another library has not replaced them. Spectro's ingestion envelope URL is excluded from capture. In-flight Fetch and XMLHttpRequest callbacks retain the sanitized page URL present when the request starts so a later SPA transition does not replace their session/page context. Resource Timing uses the active page context when its observer delivers the entry because it has no request-start hook.

## Browser interaction capture

Browser `init()` enables delegated click and form-submit capture by default. It emits `element_click` and `form_submit` only when the event target or a bounded ancestor has a valid `data-spectro-monitor-id`. `interactions: false` disables the plugin; `captureClicks` and `captureFormSubmits` can be toggled independently.

Interaction targets contain the explicit monitor ID and may contain a bounded tag and ARIA role from the same marked element. The SDK never captures element text, labels, values, names, DOM IDs, classes, HTML, generated selectors, form fields, event objects, or DOM nodes. It does not install telemetry listeners for input, change, keyboard, composition, clipboard, pointer-move, mouse-move, or scroll events.

Click coordinates are absent by default and require `captureCoordinates: true`. Delegated listeners do not prevent browser defaults or propagation, work with dynamically rendered elements, use a bounded composed path for shadow DOM, and are removed by `destroy()`.
