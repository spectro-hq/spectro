# ADR-064: React adapter package, lifecycle helpers, and explicit interaction ergonomics (proposed)

- Status: proposed — not accepted; no implementation, package creation, licensing, protocol change, release automation change, or publication is authorized
- Date: proposed 2026-12-21
- Baseline: `fc8080f3c50fdc52e5e49161cdda2233c0abb68d`
- Tracking: [Issue #21](https://github.com/spectro-hq/spectro/issues/21) (WS-2B)

## Context

Issue #21 proposes an official React adapter and lower-friction interaction annotation while preserving Spectro's privacy and lifecycle boundaries. The roadmap makes WS-2B depend on ADR-060 and the #17 SDK release, and requires an approved package ADR before implementation. This record is a proposal for review: it asks for decisions on options below and does not authorize code, package creation, license files, release automation edits, npm publication, or protocol changes.

The requested capability combines several distinct boundaries:

- a small `@spectro/react` package with `react` as a peer dependency and no heavy runtime dependency;
- an `ErrorBoundary` that reports through `captureException` with a private, bounded component-stack summary and never serializes props, state, or text;
- identity and manual-tracking hooks/provider that delegate to `@spectro/browser`;
- lifecycle-aware router helpers that do not duplicate browser-owned page lifecycles;
- lower-friction explicit interaction annotation that keeps ADR-040's exclusions intact;
- evaluation of non-bundler ESM/IIFE distribution and an independent packed-consumer verification path.

### Published SDK artifact gap (#17 release prerequisite)

Issue #17 is closed, but the published npm artifact is not the baseline workspace source. At baseline `fc8080f`, `packages/browser/src/index.ts` exports `identify`, `resetUser`, `captureException`, and the ADR-060 `beforeSend`/sampling/trace options. Commit `97e5b5d` (`feat(sdk): add identity hooks sampling and traceparent`, 2026-12-20) added the identity surface after the currently tagged `0.1.0-alpha.0` artifact was published on 2026-10-15; the registry also lists an earlier `0.0.0-stage` build.

Reproducible read-only verification run on 2026-12-21 from the baseline checkout:

```sh
node -p "require('./packages/browser/package.json').version"
# 0.1.0-alpha.0

npm view @spectro/browser versions --json
# ["0.0.0-stage", "0.1.0-alpha.0"]

npm view @spectro/browser dist-tags --json
# { "latest": "0.1.0-alpha.0", "alpha": "0.1.0-alpha.0" }

npm view @spectro/browser@alpha version dist.tarball dist.integrity --json
# version 0.1.0-alpha.0
# tarball https://registry.npmjs.org/@spectro/browser/-/browser-0.1.0-alpha.0.tgz
# integrity sha512-xfFU9YcNW5utQVxd+1NWfhj/uAAGIx1sciBXKKj1krfq2HfE33sRhBSV3KVJWvTfXLt5llJPyR3/lxvX7yAsMg==

npm view @spectro/browser@latest version dist.tarball dist.integrity --json
# Same 0.1.0-alpha.0 version, tarball, and integrity as the alpha tag.

curl -fsSL "$(npm view @spectro/browser@alpha dist.tarball)" \
  | tar -xzO package/dist/index.d.ts \
  | grep -nE 'identify|resetUser|captureException|BrowserClientPublic' || true
# Only captureException and BrowserClientPublic lines matched.
# BrowserClientPublic contained captureException() and destroy(), but no identify() or resetUser().

npm view @spectro/browser time --json
# 0.1.0-alpha.0 published 2026-10-15T05:10:58.286Z
```

The `@spectro/protocol`, `@spectro/types`, `@spectro/core`, and `@spectro/browser` packages all report `latest` and `alpha` at `0.1.0-alpha.0` (their version lists also contain `0.0.0-stage`). Workspace source and the published declarations therefore disagree under the same version number. Closing #17 does not satisfy the roadmap's "#17 SDK release" dependency: `@spectro/react` must be built and verified against a new compatible SDK artifact, not against `0.1.0-alpha.0`. Existing published versions must not be republished or reused. This record does not invent a version; a future release selects a new alpha version set across changed package manifests and core's emitted `sdk.version` under ADR-055. The current release workflow and `scripts/verify-sdk-release.mjs` enumerate only the four existing packages and would need separate changes before a React package can be verified or published.

### Existing boundaries and constraints

- **ADR-036 (browser lifecycle ownership).** The browser SDK owns session/page IDs, History wrappers, `popstate`/`hashchange` listeners, URL sanitization, `page_view`, and `page_route_change`. A React adapter must not patch History, create page IDs, or emit duplicate route/page events.
- **ADR-037 and ADR-013 (error capture and server fingerprinting).** `captureException(value, options)` emits `manual_error`, defaults `handled` to `true`, and accepts only bounded `fingerprint` hints. Arbitrary thrown objects are never serialized. `packages/protocol/schemas/error.schema.json` has `additionalProperties: false` and no component-stack field. Final error normalization and fingerprinting remain server-side. `captureException` currently has no option or protocol carrier for a component-stack summary.
- **React error boundaries and development builds.** React's error-boundary contract rethrows boundary-caught errors to `window` in development builds ([React Component `componentDidCatch`](https://react.dev/reference/react/Component#componentdidcatch)). The browser SDK's error runtime subscribes to capture-phase `window.error` (`packages/browser/src/error-runtime.ts`), so React 18 development with default automatic runtime capture can emit both `runtime_error` and the boundary's `manual_error`. The adapter's occurrence guard cannot stop the browser listener, and patching global listeners is forbidden. Deduplication behavior must therefore be mode-specific and tested rather than assumed.
- **ADR-040 (interaction capture).** Browser interaction capture emits `element_click` and `form_submit` only when the target or a bounded ancestor carries a valid `data-spectro-monitor-id` matching `^[A-Za-z0-9_-]{1,120}$`. Element text, labels, accessible names, values, names, IDs, classes, HTML, and generated selectors are never captured. Any `aria-label` or semantic fallback would require superseding ADR-040 and is not authorized here.
- **ADR-060 (identity controls).** `identify()` normalizes and bounds traits, emits one `user_identified` event only when the normalized identity snapshot changes, and never copies full traits onto routine events. `resetUser()` rotates anonymous identity and starts a fresh ADR-036 lifecycle. React hooks must delegate these semantics rather than duplicate them.
- **ADR-055 and roadmap D3 (license scope).** ADR-055 licenses only `packages/browser`, `packages/core`, `packages/types`, and `packages/protocol` under MIT. The roadmap D3 decision note states that new public packages outside ADR-055, including `@spectro/react` in #21, require explicit package-level license resolution before npm publication. Issue #21's MIT request is not license approval; no repository-wide `LICENSE` file is authorized.
- **SSR and StrictMode.** React applications may import the adapter in server rendering, hydration, and development StrictMode. Imports must not touch browser globals or initialize/destroy the SDK implicitly, and effects must be idempotent under StrictMode double invocation.

## Proposed decision and options

The recommendation is a small, framework-isolated adapter with explicit browser ownership: ESM-only `@spectro/react`, explicit browser `init()`, delegation for identity/tracking/errors/routing, a separate protocol carrier for component-stack summaries, and explicit-only interaction annotation.

### 1. Package boundary, license, and distribution

**Options:**

1. **New `packages/react` package (`@spectro/react`) — recommended.** Keep `@spectro/browser`, `@spectro/core`, `@spectro/types`, and `@spectro/protocol` framework-free. `@spectro/react` has `react` as a peer dependency, depends only on a compatible `@spectro/browser` artifact, exports its public surface from `src/index.ts`, builds ESM with declarations and declaration maps, marks `sideEffects: false`, and imports browser SDK public types rather than private paths. No router or error-boundary library is added as a runtime dependency.
2. **Ship React helpers as `@spectro/browser/react` — rejected.** This risks making React a conditional dependency of the browser package, complicates tree shaking and package boundaries, and blurs invariants 17–18 and ADR-021's framework-independent SDK layering.
3. **Keep the adapter application-local — rejected.** It does not provide the official ecosystem integration requested by #21 and duplicates privacy and lifecycle work in each application.

**License recommendation:** MIT for `@spectro/react` only, matching the SDK packages, **only after an explicit package-level owner/license decision**. Until that decision is recorded, `packages/react` must not be created with a license file or `"license": "MIT"`, ADR-055 must not be read as covering five packages, and no repository-wide license may be added. If approved, package-level metadata and `LICENSE` would apply only to `packages/react`.

**Build/loading options:**

- **React package:** `@spectro/react` is ESM-only (`exports` with `types` and `import`). An IIFE/global build of `@spectro/react` is not recommended: React 19 no longer ships UMD/global builds; an IIFE externalizing global React would be fragile; an IIFE bundling React would violate the peer contract and risk duplicate React/hooks; and a standalone script build adds no value without React. Non-bundler React ESM would require an explicit import map for React, ReactDOM, the JSX runtime, and SDK artifacts; it is not claimed unless a static-HTML fixture verifies it.
- **Non-bundler browser SDK — recommended scope addition (subject to approval):** the current `@spectro/browser` ESM imports bare package specifiers (for example `@spectro/core`, `uuid`, and `web-vitals`, including transitive dependency imports) and cannot run directly in a browser `<script type="module">` without a bundler or import map. Options are:
  1. **Self-contained browser ESM and IIFE artifacts — recommended.** Add additive standalone artifacts for `@spectro/browser` that bundle their internal and external dependencies, contain no bare imports, expose the existing explicit `init`/`track`/`captureException`/`identify`/`resetUser`/`flush`/`destroy` surface, perform **no automatic `init()`**, embed no credentials, remain CSP-compatible, and track package version parity. Verify a native `<script type="module">` static-HTML fixture and a classic-script global fixture in a real browser; extend the release verifier for bundle contents, exports, and archive allowlists. `@spectro/react` itself stays ESM-only and bundler-oriented.
  2. **Explicit import map against existing package ESM.** Document a pinned, self-hosted import map covering every bare and transitive specifier with a static-HTML consumer check. This avoids new artifacts but is more fragile for consumers; acceptable only as a documented fallback if verified.
  3. **Defer non-bundler artifacts.** If deferred, record explicitly that Issue #21's non-bundler ESM/IIFE requirement is unmet and make no non-bundler support claim. Silent deferral is not acceptable.

Any package publication still uses ADR-055's alpha flow, exact-version pinning, and immutable-version rules.

### 2. Provider, identity, and tracking hooks

**Recommended API shape (names illustrative, subject to implementation review):**

- `<SpectroProvider client?>`. The provider never calls `init()` or `destroy()`. Applications keep explicit browser-only initialization in their entry/bootstrap. Passing `client` binds hooks to the returned `BrowserClientPublic`; omitting it delegates hooks to the browser SDK's module-level singleton functions. Rendering the provider does not touch browser globals and is safe during SSR.
- Hooks such as `useSpectro()`, `useTrack()`, and `useIdentify()` return stable, memoized callbacks that delegate directly to the bound browser client or singleton functions. `useTrack()` returns `track(name, properties?)`; `useIdentify()` returns `identify(userId, traits?)` and `resetUser()`.
- An optional declarative identity-sync hook (working name `useSpectroIdentity({ userId?, traits? })`) may call `identify()` in a client effect when `userId` is a non-empty string and the normalized identity changes. Passing `undefined`/`null` (auth loading or unknown state) does nothing; logout is an explicit `resetUser()` call, never an implicit effect cleanup or `null` transition.
- Hooks must not reimplement normalization, trait ceilings, identity storage, `user_identified` deduplication, sampling, lifecycle, or error capture. They must not call capture/identify during render, log traits/user IDs, persist anything, or throw into React render. With no active or destroyed client, calls return `undefined`/no-op.
- The module singleton belongs to the resolved `@spectro/browser` copy. Duplicate installed or bundled copies split singleton state, so consumers must resolve one browser SDK version and/or pass an explicit `client`; packed-consumer checks must cover this.

**Alternatives rejected:**

- **Provider-owned `init()`/`destroy()` in effects.** StrictMode's mount/cleanup/mount cycle, route-level remounts, and SSR would create duplicate sessions/pages, rotate identity, or destroy instrumentation unexpectedly. Explicit entry initialization keeps one browser-owned client.
- **React-managed identity state or direct context storage.** This would duplicate ADR-060 semantics, drift from browser bounds and scrubbing, and encourage copying traits into events or context.
- **Automatic reset when `userId` becomes null/undefined.** Auth loading states are indistinguishable from logout; StrictMode and hydration would risk rotating anonymous identity or emitting extra `session_start`/`page_view` events. Explicit `resetUser()` on logout is the safe contract.

### 3. ErrorBoundary and component-stack summary

**Recommended behavior:**

- A small class-based `<SpectroErrorBoundary>` (React requires class boundaries; no `react-error-boundary` dependency) wraps application or route subtrees, catches descendant render/lifecycle errors, renders an application-provided `fallback`, and reports in `componentDidCatch`.
- Capture uses `captureException(error, { handled: true })` with the original caught error. An optional `handled` prop defaults to `true`; any caller-supplied fingerprint hint is explicit pass-through only and is never derived from component names, props, or state.
- The boundary accepts a `capture` opt-out (default `true`) and an optional local `onError` callback for applications that own manual reporting. Fallback render callbacks receive only a reset callback, not serialized error details, props, or state.
- The boundary reads only the `error` and React-supplied `errorInfo.componentStack` arguments. It never traverses React Fiber/internal objects, never reads or serializes its own or descendants' props/state/children, never reads DOM text/attributes/input values/`innerText`, and never modifies or prevents the original error or fallback rendering. Telemetry and `onError` failures are contained so the fallback always renders.
- Component-stack extraction is a pure, bounded function: read at most a fixed prefix of `componentStack` (for example 16 KiB); parse only React's `at <Component>` lines; extract only bounded identifier-like component names (for example matching `^[A-Za-z_$][A-Za-z0-9_$.-]{0,63}$`, dropping host elements or invalid tokens as decided in implementation review); discard all file locations, line/column numbers, URLs, queries, fragments, control characters, and anything with spaces or markup; keep at most a fixed small frame count (for example 16) and a bounded total serialized size (for example 1,024 bytes); return no summary when nothing valid remains. The raw `componentStack` string is never retained, logged, or transported. Documentation must warn that `displayName`/component names are code-controlled identifiers and must not contain user data.

**Transport gap and options:**

`captureException` currently supports only `handled` and `fingerprint`; `error.schema.json` is strict (`additionalProperties: false`). This ADR does not change the protocol, and the adapter must not smuggle component data through existing fields.

1. **Additive protocol carrier behind a separate protocol ADR — recommended if component-stack transport is in scope.** A future protocol decision could add an optional bounded error-payload field (candidate concept: `componentStack?: string[]`, max items/length and identifier pattern, validated fixtures, strict ingestion). That decision must define event-version compatibility (whether additive V1 or a new event version), schema/ingestion/processor rollout order, query/API/Console/MCP exposure, and must ensure server-side fingerprinting explicitly does not derive from the field absent a separate versioned fingerprint decision. After that, the browser SDK would add an additive, bounded `CaptureExceptionOptions` carrier and validation/scrubbing; the React adapter would pass only the already-sanitized summary. Until the protocol ADR is accepted and implemented, the React adapter must not transport component-stack summaries.
2. **Fallback if no protocol carrier is approved.** Ship the boundary with error capture only and document that component-stack summaries are not transported. This preserves privacy and protocol integrity but does not satisfy the full component-stack part of #21.
3. **Overload `stack` with synthetic frames — rejected.** It corrupts structured stack semantics, symbolication, and server fingerprinting, and fabricates source locations.
4. **Overload `fingerprint` with component names — rejected.** It changes issue grouping and conflicts with server-owned fingerprinting under ADR-013/ADR-037.
5. **Fold names into `message`, `name`, context tags, or a custom event — rejected.** It alters error semantics/fingerprints, duplicates error signals, weakens correlation, or overloads another schema surface.

**Deduplication, development/production modes, and failure semantics:**

- The boundary captures at most once per caught error occurrence. The guard is scoped to the boundary occurrence and reset cycle; it prevents duplicate `manual_error` events under StrictMode double rendering/effects, fallback re-renders, and repeated `componentDidCatch` calls, while allowing a genuinely new error after an explicit reset or remount. It cannot suppress events emitted by the browser's separate `window.error` listener.
- **React 18 development with default runtime capture (`errors.captureRuntimeErrors` omitted/`true`):** React rethrows boundary-caught errors to `window`, so the browser may emit `runtime_error` in addition to the boundary's `manual_error`. Tests must cover and verify this build mode; documentation must state the duplicate risk and must not claim default single-event behavior until browser coordination is approved. The adapter must not patch `window` listeners or React root callbacks to hide it.
- **React 18 production and React 19 development/production:** boundary-caught errors are expected to produce one `manual_error` and no `runtime_error`. Acceptance tests must verify React 18 and 19 development and production builds explicitly rather than assuming behavior from another mode; any observed duplicate requires the browser coordination decision below.
- **Explicit duplicate-free opt-out available today:** initializing the browser SDK with the existing option `errors: { captureRuntimeErrors: false }` disables automatic `window.error` runtime capture while `captureException` remains available for boundary/manual capture. This drops unrelated global `window` runtime errors as well, so it is a documented trade-off rather than a silent default change or automatic production recommendation. Tests must cover the lost-global-error trade-off and ensure manual capture still reports once.
- **Default duplicate-free support across React 18 development requires a separate browser coordination decision** before implementation (for example, an approved bounded same-error dedup/suppression contract between browser runtime capture and manual capture). It is not authorized or assumed here, and this proposal changes no default (`errors.captureRuntimeErrors` remains true by default).
- With `capture={false}`, the boundary performs no capture and only calls `onError`; applications must choose either boundary capture or their own manual capture. Arbitrary duplicate calls to `@spectro/browser`'s `captureException` are not deduplicated by this proposal.
- If no client is active, the SDK is destroyed, or `init()` failed, the boundary still catches and renders the fallback and makes no telemetry call. All adapter-internal exceptions are contained.

### 4. Lifecycle-aware router helpers

**Options:**

1. **Browser-owned additive route-sync API plus a router-agnostic React hook — recommended.** Add an additive browser method (working name `notifyRouteChange()`) on the browser client and singleton surface that invokes the same ADR-036 navigation handling used by History observation. It reads and sanitizes the current location itself, compares the sanitized URL with the active page, emits at most one `page_route_change` with a new page ID only when the sanitized URL changed, otherwise only touches activity, and is a no-op when lifecycle is disabled/not started/destroyed/uninitialized. The browser remains the sole owner of sanitization, page IDs, and page events. A generic `@spectro/react` hook (working name `useSpectroRouteSync(locationSignal)`) takes a router-provided location value/key from the router's own hook as a change signal, runs client-side after commit, and calls the browser method. The adapter neither imports router packages nor reads URL data into telemetry; the browser reads its own location. Because the browser deduplicates unchanged sanitized URLs, a History transition already observed by the ADR-036 wrapper followed by the hook produces exactly one page transition.
2. **History-only reliance without a new browser API — fallback if the additive browser API is declined.** Standard History-based routers already trigger ADR-036's patched `pushState`/`replaceState`/`popstate`/`hashchange` path. `@spectro/react` would ship no route-sync hook (or only a read-only page-context hook) and document that routers bypassing the patched History methods or transitioning before initialization may not produce a page transition. No duplicate lifecycle is introduced.
3. **Dedicated optional router subpath adapters (for example TanStack Router and React Router) — deferred.** Useful DX, but adds optional peer dependencies, version matrices, and release surface before demand is measured. A generic hook verified against those routers is sufficient initially.
4. **React patches History or emits page/route events — rejected.** It violates ADR-036 ownership, races the browser wrapper, and duplicates or corrupts page lifecycles.

**Supported routers (options):** Verify the generic hook in integration fixtures for TanStack Router 1.x (the Console's router family, catalog `^1.170.36`) and React Router 6/7; document other History-API routers as compatible by contract but not claimed as tested. Hash-router paths beginning with `#/` follow the browser's existing sanitization. SSR routers must render without effects; memory-history routers in browser tests do not read/modify URL state themselves. Route error UI remains router-owned or uses `SpectroErrorBoundary`; the adapter does not monkeypatch router error handling.

**StrictMode/teardown:** the hook subscribes/effects only on the client, removes any router subscription on unmount, and relies on browser URL deduplication for StrictMode double effects. Unmounting React components never destroys the browser SDK; `destroy()` remains explicit.

### 5. Explicit interaction annotation

**Recommended:** keep ADR-040 unchanged and add only an explicit, pure annotation helper (working name `monitorProps(monitorId?)`) and component-library guidance:

- If `monitorId` is a valid ADR-040 string (`^[A-Za-z0-9_-]{1,120}$`), return `{ 'data-spectro-monitor-id': monitorId }`; otherwise return an empty object.
- Invalid or missing `monitorId` silently renders no attribute on that element, without logging or echoing the rejected value (it could contain private text). Non-string runtime values are ignored. It does not make a subtree unmonitored: ADR-040's ancestor/composed-path traversal still captures interactions from the nearest marked ancestor or form when one exists. A completely unmonitored subtree requires no marked ancestor in the composed path (or interaction capture disabled).
- The helper renders an attribute only; it installs no listeners, wraps no click/submit handlers, and does not read children, text, `aria-label`, accessible names, input values, DOM IDs, classes, or selectors. The browser plugin remains the sole interaction capture owner and continues to capture only explicit, valid marked targets and bounded tag/role metadata.
- Component libraries can accept an optional `monitorId?: string` prop and spread the returned props onto the actual button/form element. Missing/invalid `monitorId` adds no marker on that element; ancestor markers still apply under ADR-040.

**Rejected/not authorized:** deriving monitor IDs or fallback identifiers from `aria-label`, text, roles, `id`, `name`, `placeholder`, `data-testid`, or other semantic attributes. Accessible names frequently contain emails, names, order numbers, or messages, and ADR-040 explicitly rejected accessible-name capture; this proposal rejects `aria-label` collection even as an opt-in. A future explicit allowlist-attribute strategy would require a new ADR superseding ADR-040 with privacy evidence and remains out of scope here.

### 6. Supported React versions

- **Option A (recommended):** peer `react` range `^18.2.0 || ^19.0.0`, verified against React 18.2/18.3 and React 19 in development and production builds across unit, DOM, SSR, and packed-consumer tests, and type-checked with matching React 18 and 19 typings. This covers the installed base with stable hooks/context/error-boundary APIs and `useSyncExternalStore` availability; it does not add `react-dom` as a runtime dependency (tests use it as a dev dependency).
- **Option B:** React 19 only (`^19.0.0`). Simpler, but excludes React 18 applications without measured justification.
- **Option C:** React 17 and older. Requires extra legacy matrix work for no requested demand; rejected initially.

The package targets web/DOM React renderers. It must not initialize browser tools during server rendering; SSR errors are framework/SSR-owned and React class boundaries do not catch them. React Native/native renderers are not claimed.

## Decision prerequisites, implementation verification, and release gates

None of these has passed yet. Decisions, implementation verification, and operator release actions are separate; implementation tests do not require npm publication, and publication is not a prerequisite for implementation testing.

### Decision prerequisites (before implementation)

- **D1 — Architecture/package acceptance.** Owner/architecture review accepts or rejects this ADR's package boundary, options, and recommendations; until accepted, status remains proposed.
- **D2 — Package-level license decision.** Explicit owner/license decision for `packages/react` (recommended MIT) before package creation/metadata/license files or publication. ADR-055 remains scoped to four packages until that decision; no repository-wide `LICENSE`.
- **D3 — Component-stack transport choice.** Separate accepted protocol ADR if component-stack transport is pursued, or explicit error-only fallback recorded; no schema or protocol change is authorized by ADR-064.
- **D4 — Router sync choice.** Approval of the additive browser route-change API and tests, or explicit History-only fallback without the new API.
- **D5 — Browser error coordination (conditional).** If default duplicate-free capture in React 18 development is required, a separate accepted browser coordination decision (for example bounded same-error dedup/suppression) must precede that implementation. Otherwise document the React 18 development duplicate and the explicit `errors: { captureRuntimeErrors: false }` trade-off; no default changes silently.
- **D6 — Non-bundler distribution scope.** Decide between self-contained `@spectro/browser` ESM + IIFE artifacts (recommended), verified explicit import-map documentation, or explicit deferral recorded as an unmet Issue #21 non-bundler requirement.

D1 and D2 gate package creation; D3–D6 must be resolved before the corresponding implementation item or capability claim, not necessarily before unrelated adapter work.

### Implementation and verification (after relevant prerequisites; no publication)

Implement the approved browser-owned additive changes (route API and/or error coordination if approved), standalone browser artifacts if approved, and `packages/react`; extend local release verification tooling for packed-tarball checks as a reviewed implementation change. Pass the companion plan's test matrix at the narrowest layers, including React 18/19 development/production error modes, SSR/StrictMode, router fixtures, interaction ancestor/unmarked cases, packed independent consumers with single React and single `@spectro/browser` resolution, and non-bundler static-HTML fixtures if in scope. Prepare a candidate new alpha version set across changed package manifests and core's emitted `sdk.version`; verify local packed tarballs in an outside consumer. Do not publish, republish, or reuse existing published versions such as `0.1.0-alpha.0`.

### Later release gates (separate operator authorization)

- **R1 — Release verification/automation updates.** Reviewed changes to `scripts/verify-sdk-release.mjs`, release workflow package list/order, package ownership/trusted publisher configuration under ADR-055; keep `alpha` publication manual and explicit.
- **R2 — Compatible SDK release.** Operator publishes a new reviewed alpha version set containing the ADR-060 browser APIs and related package updates through ADR-055 after artifact review; existing `0.1.0-alpha.0` is never republished or reused. No version is invented here.
- **R3 — Package publication.** `@spectro/react` (and approved standalone browser artifacts) may be published only after D2 license decision, compatible SDK release, artifact review, and fresh independent-consumer verification. Published versions are immutable; correct faults by deprecating and publishing a new reviewed version, not by reusing versions.

## Compatibility and consequences

- This proposal is additive and introduces no runtime effect by itself. A React package alone does not change the Event Protocol, ingestion, processing, storage, query, or Console. Component-stack transport would require D3; router sync requires D4; default duplicate-free React 18 development capture requires D5.
- `@spectro/react` compatibility is tied to a new SDK artifact containing the ADR-060 APIs. The published `0.1.0-alpha.0` declarations cannot satisfy the adapter. Consumers must pin exact alpha versions and keep the React package's `@spectro/browser` dependency aligned with the reviewed release set.
- Existing four packages remain MIT and framework-free; `@spectro/react` licensing remains undecided until D2. No repository-wide license is created or implied. Any legal effects of publication are for the owner and counsel; this proposal makes no legal conclusion.
- Hooks delegate to browser-owned identity/error/lifecycle semantics; React must never become the owner of session/page/error normalization or interaction capture. Component-stack summaries remain private and bounded, and are not sent until a protocol carrier is approved.
- Supported matrix and strict TypeScript declarations become public compatibility surfaces; tests must cover SSR-safe import, StrictMode, teardown, deduplication, failure containment, privacy canaries, packed independent consumption, non-bundler distribution if approved, and browser/keyboard interaction behavior.
- Main risks: stale npm artifact/version confusion, duplicated error events in React development builds, double page events in StrictMode/router races, router timing races, convenience props weakening explicit interaction consent, accidental license/publication expansion, duplicate React or `@spectro/browser` copies splitting hooks/singleton state, and protocol creep through overloading existing error fields.

## Migration and rollback

- **Adoption migration:** no existing application, protocol, ingestion, processor, or storage migration is required by the package proposal. Future adoption follows the companion plan's sequence: compatible SDK release, explicit browser `init()`, optional provider/hooks, boundary, router sync, explicit `monitorId`, and packed-consumer verification. Applications can adopt incrementally and remove the adapter without losing existing browser SDK telemetry.
- **Rejection before implementation:** rejecting or deferring this proposal leaves no code, package, license, workflow, or registry state to roll back.
- **Implementation rollback:** removing the React package dependency returns applications to `@spectro/browser` plus a manual boundary; browser package instrumentation remains intact. Removing monitor attributes leaves them inert per ADR-040. Router sync, browser coordination changes, and component-stack emission can stop without storage migration; additive optional protocol fields must remain safely ignored by ingestion/processing or follow the protocol ADR's rollback plan. Unmounting/removing React components must not require or trigger browser `destroy()`. Applications opting into `errors: { captureRuntimeErrors: false }` can restore the default to recover automatic runtime errors.
- **Release rollback:** published npm versions are immutable. Correct a faulty release by deprecating the faulty version and publishing a new reviewed alpha version; do not reuse an existing published version. Legal or licensing effects of published versions are for the owner and counsel; operationally, stop further publication until the owner authorizes a corrected forward release.

## References

- [Issue #21: React adapter and low-friction interaction options](https://github.com/spectro-hq/spectro/issues/21)
- [Issue #17: identity, hooks, sampling, and trace context](https://github.com/spectro-hq/spectro/issues/17)
- [Post-Alpha Roadmap, WS-2B and D3](../architecture/POST_ALPHA_ROADMAP_2026-12.md)
- [Proposed companion plan: React adapter implementation and test plan](../architecture/REACT_ADAPTER_PLAN_2026-12.md)
- [React Component `componentDidCatch` development rethrow behavior](https://react.dev/reference/react/Component#componentdidcatch)
- [ADR-055: MIT SDK packages and alpha releases](./ADR-055_SDK_LICENSE_AND_ALPHA_RELEASE.md)
- [ADR-060: Browser SDK identity, beforeSend, sampling, and W3C traceparent](./ADR-060_SDK_IDENTITY_HOOKS_SAMPLING_AND_TRACE.md)
- [ADR-036: Browser session and page lifecycle](./ADR-036_BROWSER_SESSION_PAGE_LIFECYCLE.md)
- [ADR-037: Browser error capture V1](./ADR-037_BROWSER_ERROR_CAPTURE.md)
- [ADR-040: Browser interaction capture V1](./ADR-040_BROWSER_INTERACTION_CAPTURE.md)
- [ADR-013 and related accepted decisions](./SPECTRO_ADR_V1.md)
- [SDK alpha release documentation](../releases/SDK_ALPHA.md)
