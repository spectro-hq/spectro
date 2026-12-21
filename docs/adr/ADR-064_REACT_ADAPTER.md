# ADR-064: React adapter package, lifecycle helpers, and explicit interaction ergonomics

- Status: proposed pending independent technical APPROVE; the approved revision becomes accepted and effective upon merge
- Date: proposed 2026-12-21; owner direction approved 2026-12-22
- Baseline: `fc8080f3c50fdc52e5e49161cdda2233c0abb68d`
- Tracking: [Issue #21](https://github.com/spectro-hq/spectro/issues/21) (WS-2B)

The owner approved the PR #31 recommendations on 2026-12-22. This records that direction as settled, not as independent technical acceptance. ADR-064, [ADR-065](./ADR-065_REACT_COMPONENT_STACK.md), [ADR-066](./ADR-066_BROWSER_ERROR_BOUNDARY_DEDUPLICATION.md), and the companion plan become accepted and effective only when their independently APPROVEd revisions merge; that merge is the acceptance transition, with no further status-only edit required. This documentation change creates no package, license file, schema, workflow, release, or deployment.

## Context

WS-2B requests an official React adapter, safe error-boundary reporting, lifecycle-aware router integration, and easier explicit interaction annotation. The browser SDK must remain the sole owner of event normalization, session/page identity, global instrumentation, privacy, sampling, and delivery.

The current npm artifact also trails workspace source. On 2026-12-22 the registry still listed only `0.0.0-stage` and `0.1.0-alpha.0` for each existing SDK package; `@spectro/react` was absent. The published `0.1.0-alpha.0` browser declarations predate ADR-060 identity APIs. Existing immutable versions cannot be reused for the adapter.

A Chrome StrictMode probe disproved identity-only React deduplication. React 18.2/18.3 development emitted two global observations before the boundary; fresh renders produced three distinct objects. Running the captured stacks through the actual browser `parseBrowserStack()` also disproved universal full-stack equality: the identical global pair contained guarded-replay frames absent from the boundary and diverged first at frame 4. ADR-066 therefore preserves exact identity/full-stack paths and adds only an exact, bounded guarded-replay exception with fail-open negative controls. React 18 production and React 19.3.1 development/production emitted only the boundary observation.

## Decision

### 1. Independent package and narrow MIT extension

Create `packages/react` as `@spectro/react`, independently published and ESM-only. Keep React out of `@spectro/browser`, `@spectro/core`, `@spectro/types`, and `@spectro/protocol`.

- Export the complete public surface from `src/index.ts`; do not import private package paths.
- Declare `react` with range `^18.2.0 || ^19.0.0` and the compatible `@spectro/browser` alpha as peer dependencies. Use workspace development references for local builds; packed artifacts must contain no workspace/catalog references and must bundle neither peer.
- Do not add ReactDOM, a router, or an error-boundary library as a runtime dependency. ReactDOM and supported routers are test/fixture dependencies only.
- Emit declarations and declaration maps, set `sideEffects: false`, and target DOM React renderers. SSR imports and rendering must not touch browser globals.
- The provider and hooks use the application's single resolved browser peer. Passing an explicit client binds to that instance; singleton hooks otherwise use the same resolved peer module. Packed-consumer checks must diagnose duplicate React/browser copies rather than treating split singleton state as supported.

This partially extends ADR-055: **`packages/react` alone is approved for package-level MIT licensing**. The original four SDK/protocol packages retain their MIT licenses. Platform code, other packages, brand assets, and the repository as a whole remain unlicensed. No repository-wide license is created or implied. Package metadata and `packages/react/LICENSE` are future implementation artifacts, not part of this ADR change.

### 2. Explicit initialization and delegating hooks

Provide `<SpectroProvider client?>`, `useSpectro()`, `useTrack()`, `useIdentify()`, and `useSpectroIdentity()` with these contracts:

- Applications call browser `init()` once in browser-only bootstrap and call `destroy()` explicitly. React mount, unmount, StrictMode cleanup, and route changes never initialize or destroy instrumentation.
- With a provider client, hooks delegate to that `BrowserClientPublic`; without one, they delegate to the module singleton of the resolved browser peer.
- Tracking, identity, reset, capture, and flush hooks are stable memoized delegates. They do not run during render, persist data, reimplement normalization, or throw SDK failures into React.
- `useSpectroIdentity({ userId, traits })` calls `identify()` in a client effect only for a known non-empty user ID. `null`/`undefined` means loading or unknown and does nothing. Logout requires an explicit `resetUser()`; effect cleanup and a null transition never rotate identity or lifecycle.
- Repeated identity calls retain ADR-060 normalization, changed-snapshot detection, trait bounds, allowlisting, and no-op behavior.

Provider-owned initialization, React-owned identity storage, and automatic logout on an unknown auth state are rejected because StrictMode and hydration could duplicate sessions or merge identities.

### 3. Error boundary and separately carried component summary

Provide a small class-based `<SpectroErrorBoundary>` without another runtime boundary library.

- Catch descendant render/lifecycle errors, render the application fallback, and report the original caught error through the bound client or singleton in `componentDidCatch`.
- Capture as `manual_error` with `handled: true` by default. Set the additive `errorBoundary` capture hint defined by ADR-066 so browser runtime and boundary observations can be coordinated without disabling global errors.
- Guard once per boundary occurrence/reset cycle against repeated local reporting. This guard is not a global `WeakSet`, does not suppress another occurrence after reset/remount, and is not a substitute for ADR-066's runtime-first coordination.
- An optional local `onError` and `capture={false}` support application-owned reporting. Telemetry/callback failures are contained and never prevent fallback rendering. Nested boundaries leave ownership with the nearest catching boundary.
- Never traverse Fiber/internal objects or collect props, state, children, DOM text, input values, HTML, raw JavaScript stacks, or raw React `componentStack` strings.

Component transport is governed only by ADR-065. The boundary accepts an explicit static `componentAllowlist`; its default is empty, so no component names are sent by default. Only bounded, exact-allowlisted identifiers from React's supplied component-stack string may reach the browser's `componentSummary` carrier. Dynamic `displayName` values are not trusted merely because they match an identifier regex. The raw string is never retained, logged, added to `beforeSend`, or transported.

No component data may be folded into `message`, `name`, fingerprint hints, source/stack frames, tags, or custom events. Server fingerprint inputs and versions remain unchanged.

### 4. Browser-owned route notification and a generic React hook

Add `notifyRouteChange()` to the browser client and module singleton. It invokes the same navigation handler as ADR-036 History observation:

- Read and sanitize the current browser location inside the browser SDK.
- If the sanitized URL changed, create the new page ID and emit one `page_route_change`; if unchanged, only touch activity. An expired session follows the existing ADR-036 rotation path.
- Return the accepted page event ID, or `undefined` for an unchanged URL, dropped capture, disabled/unstarted lifecycle, destroyed client, or no active singleton.
- Never accept a URL, page ID, session ID, or page payload from React. Settle old-page pending error coordination as required by ADR-066 before changing page context.

Add router-agnostic `useSpectroRouteSync(locationSignal)` to `@spectro/react`. The signal is used only as an effect dependency and is never inspected or transmitted. After a client-side commit, the hook calls the bound client's or singleton's `notifyRouteChange()`. The browser's sanitized-URL comparison makes a History observation followed by the hook idempotent. Initial mount emits no extra `page_view`, and React never patches History.

The generic hook is the only router adapter in this milestone. Verify it with real TanStack Router 1.x and React Router 6/7 fixtures using browser history; dedicated subpath packages and optional router peers are deferred. Other History-API routers are compatible by contract but not claimed as tested. Memory-history behavior is not a substitute for real browser acceptance.

### 5. Standalone browser ESM and IIFE, not a React IIFE

Add self-contained `@spectro/browser` ESM and classic-script IIFE artifacts alongside its existing package ESM. Bundle internal and external runtime dependencies so the standalone files contain no bare imports.

- Both expose the same explicit `init`, `track`, `captureException`, `identify`, `resetUser`, `flush`, `destroy`, and approved `notifyRouteChange` surface. The IIFE exposes one documented `SpectroBrowser` global.
- Neither artifact auto-initializes, embeds credentials, uses `eval`, or requires a bundler. Their SDK version equals the package/core release version.
- Acceptance uses the packed browser artifact from static HTML in a real browser: native `<script type="module">` for ESM and a classic script for IIFE, with no Vite/Webpack/import map and no unresolved module requests. Exercise explicit initialization, privacy-safe event delivery, routing, and teardown for both formats.

`@spectro/react` remains ESM-only and bundler-oriented. React 19's lack of UMD builds and the duplicate-React risk make a React IIFE inappropriate. Non-bundler React import-map support is not claimed.

### 6. Explicit-only interaction ergonomics

Retain ADR-040 unchanged. Add only pure `monitorProps(monitorId?)`:

- Return `{ 'data-spectro-monitor-id': monitorId }` only for a string matching `^[A-Za-z0-9_-]{1,120}$`; otherwise return `{}` without logging the rejected value.
- Install no listeners and read no children, text, accessible names, values, IDs, classes, or selectors. Component libraries may accept `monitorId?: string` and spread the result onto the actual button/form element.
- An invalid/missing marker on a child does not disable a valid marked ancestor; ADR-040's existing ancestor/composed-path behavior still applies.

No identifier may be derived from `aria-label`, visible text, labels, roles, `id`, `name`, `placeholder`, `data-testid`, or generated selectors, even as an opt-in.

## Verification and implementation gates

Independent technical APPROVE and merge of ADR-064 through ADR-066 are required before their corresponding implementation. The [companion plan](../architecture/REACT_ADAPTER_PLAN_2026-12.md) defines the complete matrix and candidate release. Required vertical evidence includes:

- React 18.2/18.3 and 19.3.1 development/production, actual-normalizer stack evidence, fresh/shared errors, StrictMode, reset, nested boundaries, guarded-replay negative controls, and unrelated global-error preservation;
- ADR-065 valid/invalid protocol fixtures, allowlist/privacy canaries, strict ingestion, unchanged fingerprints, and processor/API round trips;
- ADR-066 forced runtime-first and boundary-first ordering, false-suppression cases, `beforeSend`, sampling, lifecycle, flush, unload, and teardown;
- real TanStack Router 1.x and React Router 6/7 History integration, including initial mount, push/replace/back, sanitized query/hash behavior, StrictMode, disabled lifecycle, and unmount;
- SSR-safe imports/rendering, explicit-only identity reset, interaction keyboard/privacy behavior, and single-peer packed consumers;
- static-HTML native ESM and IIFE acceptance in a real browser without a bundler.

## Compatibility and consequences

- The React package and browser methods/options are additive. ADR-065 adds an optional error V1 payload field without changing event/envelope versions; ADR-066 changes only browser duplicate coordination.
- Existing global runtime, rejection, and resource capture remain enabled by default. Disabling `captureRuntimeErrors` is explicitly rejected as the React deduplication solution.
- React never owns session/page identity, error normalization/fingerprinting, privacy, sampling, or interaction listeners. ADR-040 remains explicit-only.
- New error events must not reach old strict ingestion before the ADR-065 server-first rollout. No ClickHouse migration is needed because the bounded payload remains JSON.
- Dedicated platform/Console presentation and MCP tools are out of scope. Existing generic protocol/API consumers must nevertheless remain compatible under ADR-065's rollout.

## Migration and rollback

Adoption is incremental: deploy compatible protocol consumers, install the aligned SDK/React alpha, retain explicit browser initialization, then opt into provider/hooks, boundary summaries, route notification, and monitor helpers independently. Removing the adapter returns an application to direct browser SDK use without data migration.

Before implementation, rejecting a proposed technical record leaves no runtime state to roll back. After implementation, ADR-066 has a dedicated coordination kill switch; ADR-065 production rollback stops component emission while compatible readers remain deployed. npm versions are immutable: a faulty published alpha is deprecated and corrected with a new reviewed version, never republished under the same version.

## References

- [Companion implementation, verification, and alpha.1 plan](../architecture/REACT_ADAPTER_PLAN_2026-12.md)
- [ADR-065: Bounded React component summaries in error events](./ADR-065_REACT_COMPONENT_STACK.md)
- [ADR-066: Browser error-boundary deduplication](./ADR-066_BROWSER_ERROR_BOUNDARY_DEDUPLICATION.md)
- [ADR-055: SDK license and alpha releases](./ADR-055_SDK_LICENSE_AND_ALPHA_RELEASE.md)
- [ADR-060: Browser identity, beforeSend, sampling, and trace context](./ADR-060_SDK_IDENTITY_HOOKS_SAMPLING_AND_TRACE.md)
- [ADR-036: Browser session/page lifecycle](./ADR-036_BROWSER_SESSION_PAGE_LIFECYCLE.md)
- [ADR-037: Browser error capture](./ADR-037_BROWSER_ERROR_CAPTURE.md)
- [ADR-040: Browser interaction capture](./ADR-040_BROWSER_INTERACTION_CAPTURE.md)
- [Post-Alpha Roadmap WS-2B](../architecture/POST_ALPHA_ROADMAP_2026-12.md)
- [Issue #17](https://github.com/spectro-hq/spectro/issues/17) and [Issue #21](https://github.com/spectro-hq/spectro/issues/21)
