# ADR-064: React adapter package, lifecycle helpers, and explicit interaction ergonomics (proposed)

Status: proposed — not accepted; no implementation, package creation, licensing, protocol change, release automation change, or publication is authorized  
Date: proposed 2026-12-21  
Baseline: `fc8080f3c50fdc52e5e49161cdda2233c0abb68d`  
Tracking: [Issue #21](https://github.com/spectro-hq/spectro/issues/21) (WS-2B)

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

Issue #17 is closed, but the published npm artifact is not the baseline workspace source. At baseline `fc8080f`, `packages/browser/src/index.ts` exports `identify`, `resetUser`, `captureException`, and the ADR-060 `beforeSend`/sampling/trace options. Commit `97e5b5d` (`feat(sdk): add identity hooks sampling and traceparent`, 2026-12-20) added the identity surface after the only published `@spectro/browser` version was released on 2026-10-15.

Reproducible read-only verification run on 2026-12-21 from the baseline checkout:

```sh
node -p "require('./packages/browser/package.json').version"
# 0.1.0-alpha.0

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

The `@spectro/protocol`, `@spectro/types`, `@spectro/core`, and `@spectro/browser` packages all report `latest` and `alpha` at `0.1.0-alpha.0`. Workspace source and the published declarations therefore disagree under the same version number. Closing #17 does not satisfy the roadmap's "#17 SDK release" dependency: `@spectro/react` must be built and verified against a new compatible published SDK artifact, not against `0.1.0-alpha.0`. This record does not invent a version; the next reviewed alpha version must be chosen and updated across all released package manifests and core's emitted `sdk.version` together under ADR-055. The current release workflow and `scripts/verify-sdk-release.mjs` enumerate only the four existing packages and would need separate changes before a React package can be verified or published.

### Existing boundaries and constraints

- **ADR-036 (browser lifecycle ownership).** The browser SDK owns session/page IDs, History wrappers, `popstate`/`hashchange` listeners, URL sanitization, `page_view`, and `page_route_change`. A React adapter must not patch History, create page IDs, or emit duplicate route/page events.
- **ADR-037 and ADR-013 (error capture and server fingerprinting).** `captureException(value, options)` emits `manual_error`, defaults `handled` to `true`, and accepts only bounded `fingerprint` hints. Arbitrary thrown objects are never serialized. `packages/protocol/schemas/error.schema.json` has `additionalProperties: false` and no component-stack field. Final error normalization and fingerprinting remain server-side. `captureException` currently has no option or protocol carrier for a component-stack summary.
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

**Build/loading recommendation:** `@spectro/react` is ESM-only (`exports` with `types` and `import`). An IIFE/global build of `@spectro/react` is not recommended:

- React 19 no longer ships UMD/global builds, and React applications already use a bundler or ESM toolchain;
- an IIFE that externalizes a global React would be fragile and would narrow supported React versions;
- an IIFE that bundles React would violate the peer-dependency contract and risk duplicate React instances and broken hooks;
- the adapter adds no value without React, so a standalone script build would be dead weight.

For non-bundler static sites, the useful candidate is a separately gated, self-contained IIFE/global build of **`@spectro/browser`** (not `@spectro/react`), exposing a single global with **no automatic `init()`**, no embedded credentials, CSP compatibility, version parity with the ESM package, and a real static-HTML consumer test. That is an additive distribution decision with its own release verification and operator gate; it must not block the React adapter. Any package publication still uses ADR-055's alpha flow, exact-version pinning, and immutable-version rules.

### 2. Provider, identity, and tracking hooks

**Recommended API shape (names illustrative, subject to implementation review):**

- `<SpectroProvider client?>`. The provider never calls `init()` or `destroy()`. Applications keep explicit browser-only initialization in their entry/bootstrap. Passing `client` binds hooks to the returned `BrowserClientPublic`; omitting it delegates hooks to the browser SDK's module-level singleton functions. Rendering the provider does not touch browser globals and is safe during SSR.
- Hooks such as `useSpectro()`, `useTrack()`, and `useIdentify()` return stable, memoized callbacks that delegate directly to the bound browser client or singleton functions. `useTrack()` returns `track(name, properties?)`; `useIdentify()` returns `identify(userId, traits?)` and `resetUser()`.
- An optional declarative identity-sync hook (working name `useSpectroIdentity({ userId?, traits? })`) may call `identify()` in a client effect when `userId` is a non-empty string and the normalized identity changes. Passing `undefined`/`null` (auth loading or unknown state) does nothing; logout is an explicit `resetUser()` call, never an implicit effect cleanup or `null` transition.
- Hooks must not reimplement normalization, trait ceilings, identity storage, `user_identified` deduplication, sampling, lifecycle, or error capture. They must not call capture/identify during render, log traits/user IDs, persist anything, or throw into React render. With no active or destroyed client, calls return `undefined`/no-op.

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

**Deduplication and failure semantics:**

- The boundary captures at most once per caught error occurrence. The guard is scoped to the boundary occurrence and reset cycle; it prevents duplicate `manual_error` events under StrictMode double rendering/effects, fallback re-renders, and repeated `componentDidCatch` calls, while allowing a genuinely new error after an explicit reset or remount.
- Caught boundary errors are handled by React and must not also produce a browser `runtime_error`; implementation tests must prove one event in a real React DOM renderer. The adapter must not patch `window` listeners, React root callbacks, or router error handlers.
- With `capture={false}`, the boundary performs no capture and only calls `onError`; applications must choose either boundary capture or their own manual capture. Arbitrary duplicate calls to `@spectro/browser`'s `captureException` are not deduplicated by this proposal; adding browser-level deduplication would be a separate SDK behavior decision if evidence requires it.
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
- Invalid or missing `monitorId` silently renders no attribute, without logging or echoing the rejected value (it could contain private text). Non-string runtime values are ignored.
- The helper renders an attribute only; it installs no listeners, wraps no click/submit handlers, and does not read children, text, `aria-label`, accessible names, input values, DOM IDs, classes, or selectors. The browser plugin remains the sole interaction capture owner and continues to capture only explicit, valid marked targets and bounded tag/role metadata.
- Component libraries can accept an optional `monitorId?: string` prop and spread the returned props onto the actual button/form element. Missing/invalid `monitorId` means intentionally unmonitored.

**Rejected/not authorized:** deriving monitor IDs or fallback identifiers from `aria-label`, text, roles, `id`, `name`, `placeholder`, `data-testid`, or other semantic attributes. Accessible names frequently contain emails, names, order numbers, or messages, and ADR-040 explicitly rejected accessible-name capture; this proposal rejects `aria-label` collection even as an opt-in. A future explicit allowlist-attribute strategy would require a new ADR superseding ADR-040 with privacy evidence and remains out of scope here.

### 6. Supported React versions

- **Option A (recommended):** peer `react` range `^18.2.0 || ^19.0.0`, verified against React 18.2/18.3 and React 19 in unit, DOM, SSR, and packed-consumer tests, and type-checked with matching React 18 and 19 typings. This covers the installed base with stable hooks/context/error-boundary APIs and `useSyncExternalStore` availability; it does not add `react-dom` as a runtime dependency (tests use it as a dev dependency).
- **Option B:** React 19 only (`^19.0.0`). Simpler, but excludes React 18 applications without measured justification.
- **Option C:** React 17 and older. Requires extra legacy matrix work for no requested demand; rejected initially.

The package targets web/DOM React renderers. It must not initialize browser tools during server rendering; SSR errors are framework/SSR-owned and React class boundaries do not catch them. React Native/native renderers are not claimed.

## Operator gates and dependencies

None of these gates has passed yet; they are separate decisions/actions rather than implications of this proposal.

1. **Architecture/package gate (this ADR).** Owner/architecture review accepts or rejects the package boundary, API and boundary recommendations; until accepted, status remains proposed.
2. **Package-level license gate.** Explicit owner/license decision for `packages/react` (recommended MIT). ADR-055 remains scoped to four packages until an explicit decision; no repository-wide `LICENSE`; no license file or metadata before approval.
3. **Compatible SDK release gate (#17 artifact).** Update all SDK package versions and core's emitted `sdk.version` together to a new reviewed alpha version, run `pnpm verify` and `pnpm sdk:verify`, and publish through the ADR-055 operator workflow. The current `0.1.0-alpha.0` artifact lacks `identify`/`resetUser` and must not be reused; npm versions are immutable. No version is invented by this record. Publication is a separate explicit operator action.
4. **Protocol carrier gate (if component-stack transport is pursued).** A separate accepted protocol ADR defining schema, valid/invalid fixtures, strict validation, event-version compatibility, ingestion/processor rollout order, fingerprint isolation, and any query/API/Console/MCP exposure. No schema or protocol change is authorized by ADR-064.
5. **Browser additive API gate (if recommended router sync is pursued).** Approval of the additive browser route-change method and its tests, including unchanged-URL deduplication, lifecycle-disabled no-op, sanitization, error containment, and no duplicate page events. The four MIT packages remain framework-independent.
6. **Release verification/automation gate.** Extend `scripts/verify-sdk-release.mjs` and release workflow/package lists for `@spectro/react` (and optional browser IIFE) only after implementation is authorized; configure npm package ownership/trusted publishing according to ADR-055; keep `alpha` publication manual and explicit. No workflow, script, or npm publication change is authorized here.
7. **Optional non-bundler IIFE gate.** Separate decision and verification for a self-contained `@spectro/browser` global artifact; `@spectro/react` does not ship IIFE.

## Compatibility and consequences

- This proposal is additive and introduces no runtime effect by itself. A React package alone does not change the Event Protocol, ingestion, processing, storage, query, or Console. Component-stack transport would require the protocol gate; router sync requires the browser additive API gate.
- `@spectro/react` compatibility is tied to a new SDK artifact containing the ADR-060 APIs. The published `0.1.0-alpha.0` declarations cannot satisfy the adapter. Consumers must pin exact alpha versions and keep the React package's `@spectro/browser` dependency aligned with the reviewed release set.
- Existing four packages remain MIT and framework-free; `@spectro/react` licensing remains undecided until the explicit license gate. No repository-wide license is created or implied.
- Hooks delegate to browser-owned identity/error/lifecycle semantics; React must never become the owner of session/page/error normalization or interaction capture. Component-stack summaries remain private and bounded, and are not sent until a protocol carrier is approved.
- Supported matrix and strict TypeScript declarations become public compatibility surfaces; tests must cover SSR-safe import, StrictMode, teardown, deduplication, failure containment, privacy canaries, packed independent consumption, and browser/keyboard interaction behavior.
- Main risks: stale npm artifact/version confusion, double error or page events in React StrictMode/React 19 root error hooks, router timing races, convenience props weakening explicit interaction consent, accidental license/publication expansion, bundle duplication of React, and protocol creep through overloading existing error fields.

## Migration and rollback

- **Adoption migration:** no existing application, protocol, ingestion, processor, or storage migration is required by the package proposal. Future adoption follows the companion plan's sequence: compatible SDK release, explicit browser `init()`, optional provider/hooks, boundary, router sync, explicit `monitorId`, and packed-consumer verification. Applications can adopt incrementally and remove the adapter without losing existing browser SDK telemetry.
- **Rejection before implementation:** rejecting or deferring this proposal leaves no code, package, license, workflow, or registry state to roll back.
- **Implementation rollback:** removing the React package dependency returns applications to `@spectro/browser` plus a manual boundary; browser package instrumentation remains intact. Removing monitor attributes leaves them inert per ADR-040. Router sync and component-stack emission can stop without storage migration; an additive optional protocol field must remain safely ignored by ingestion/processing or follow the protocol ADR's rollback plan. Unmounting/removing React components must not require or trigger browser `destroy()`.
- **Release rollback:** published npm versions are immutable. Correct a faulty release by deprecating the faulty version and publishing a new reviewed alpha version; never unpublish or reuse `0.1.0-alpha.0` or a later version. Once an MIT-licensed package version is published, its license grant cannot be revoked for copies already distributed; stop further publication and publish a corrected version if needed.

## References

- [Issue #21: React adapter and low-friction interaction options](https://github.com/spectro-hq/spectro/issues/21)
- [Issue #17: identity, hooks, sampling, and trace context](https://github.com/spectro-hq/spectro/issues/17)
- [Post-Alpha Roadmap, WS-2B and D3](../architecture/POST_ALPHA_ROADMAP_2026-12.md)
- [Proposed companion plan: React adapter implementation and test plan](../architecture/REACT_ADAPTER_PLAN_2026-12.md)
- [ADR-055: MIT SDK packages and alpha releases](./ADR-055_SDK_LICENSE_AND_ALPHA_RELEASE.md)
- [ADR-060: Browser SDK identity, beforeSend, sampling, and W3C traceparent](./ADR-060_SDK_IDENTITY_HOOKS_SAMPLING_AND_TRACE.md)
- [ADR-036: Browser session and page lifecycle](./ADR-036_BROWSER_SESSION_PAGE_LIFECYCLE.md)
- [ADR-037: Browser error capture V1](./ADR-037_BROWSER_ERROR_CAPTURE.md)
- [ADR-040: Browser interaction capture V1](./ADR-040_BROWSER_INTERACTION_CAPTURE.md)
- [ADR-013 and related accepted decisions](./SPECTRO_ADR_V1.md)
- [SDK alpha release documentation](../releases/SDK_ALPHA.md)
