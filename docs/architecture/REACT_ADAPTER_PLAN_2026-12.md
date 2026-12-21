# React Adapter Plan (Proposed Companion to ADR-064)

- Status: proposed — not authorized for implementation
- Date: 2026-12-21
- Baseline: `fc8080f3c50fdc52e5e49161cdda2233c0abb68d`
- Related: [proposed ADR-064](../adr/ADR-064_REACT_ADAPTER.md), [Issue #21](https://github.com/spectro-hq/spectro/issues/21), [Post-Alpha Roadmap WS-2B](./POST_ALPHA_ROADMAP_2026-12.md)

This companion records the practical adoption path, dependency sequence, version options, and test matrix for the proposed React adapter. It is documentation only and does not authorize packages, code, license files, protocol changes, workflow changes, or npm publication. All API names below are working names subject to accepted ADR review.

## 1. Prerequisites, implementation verification, and release gates

### 1.1 Decision prerequisites (before implementation)

| ID  | Decision                                                                                                                                                     | Exit evidence required                                                                                                    | Authorized now? |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------- |
| D1  | Accept or revise proposed ADR-064                                                                                                                            | Accepted ADR status and recorded owner/reviewer decision                                                                  | No              |
| D2  | Explicit package-level license decision for `packages/react` (recommended MIT)                                                                               | Recorded decision; ADR-055 scope and repository-wide license unchanged; package license file/metadata only after approval | No              |
| D3  | Component-stack transport choice: separate protocol ADR carrier or explicit error-only fallback                                                              | Accepted protocol ADR with schema/valid-invalid fixtures/rollout/rollback/fingerprint isolation, or recorded fallback     | No              |
| D4  | Router sync choice: browser-owned additive route API + generic hook, or explicit History-only fallback                                                       | Browser API/tests approved or fallback recorded; unchanged URL deduplicates; disabled/destroyed client no-op              | No              |
| D5  | Browser error coordination if default duplicate-free React 18 development capture is required; otherwise record development duplicate + explicit opt-out     | Separate accepted browser coordination decision, or documented mode contract and `captureRuntimeErrors: false` trade-off  | No              |
| D6  | Non-bundler distribution scope: self-contained `@spectro/browser` ESM + IIFE (recommended), verified import-map docs, or explicit deferral recorded as unmet | Approved scope, or explicit record that Issue #21's non-bundler requirement is not satisfied                              | No              |

D1 and D2 gate package creation; D3–D6 must be resolved before the corresponding implementation item or capability claim, not necessarily before unrelated adapter work.

### 1.2 Implementation and verification (no npm publication)

Implement the approved browser-owned additive changes (D4 route API and/or D5 coordination if approved), standalone browser artifacts if approved under D6, and `packages/react`; extend local release verification tooling for packed-tarball checks as a reviewed implementation change. Pass the test matrix in section 5, including React 18/19 development and production error modes, SSR/StrictMode, routers, nested/unmarked interactions, packed consumers with single React and single `@spectro/browser` copies, and static-HTML native ESM/IIFE fixtures if in scope. Prepare a candidate new alpha version set across changed package manifests and core's emitted `sdk.version`, then verify local packed tarballs in an independent consumer. Do not publish, republish, or reuse existing published versions such as `0.1.0-alpha.0`.

### 1.3 Release gates (after implementation verification; separate operator authorization)

| ID  | Gate                                                                                                   | Exit evidence required                                                                                                       | Authorized now? |
| --- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | --------------- |
| R1  | Release verification/automation updates for `@spectro/react` (+ approved standalone browser artifacts) | Reviewed script/workflow/package list/order updates, npm ownership/trusted publisher setup per ADR-055, manual `alpha` flow  | No              |
| R2  | Compatible SDK release (#17 artifact)                                                                  | New reviewed alpha version set (never republishing `0.1.0-alpha.0`) published via ADR-055; declarations include ADR-060 APIs | No              |
| R3  | Package publication                                                                                    | `@spectro/react` and approved artifacts published only after D2, R2, artifact review, and fresh independent-consumer checks  | No              |

### Current published artifact check

Re-run the read-only checks in proposed ADR-064's context before any release or consumer claim. At proposal time, `@spectro/browser` `latest` and `alpha` are both `0.1.0-alpha.0` (published 2026-10-15; the registry version list also contains `0.0.0-stage`), and its `package/dist/index.d.ts` lacks `identify` and `resetUser` even though baseline workspace source exports them. Do not name or assume a replacement version in planning artifacts; choose it in the R2 release record and update all changed package versions plus core's emitted SDK version together.

## 2. Illustrative package surface (not implemented)

```ts
// Illustrative contract only; final names and types require D1 review.
// Derives from exported BrowserClientPublic members; no new browser type exports required.
import type { BrowserClientPublic, JSONObject } from '@spectro/browser';
import type { ComponentType, ReactNode } from 'react';

export interface SpectroProviderProps {
  client?: BrowserClientPublic; // omit to delegate to browser singleton functions
  children: ReactNode;
}

export function SpectroProvider(props: SpectroProviderProps): ReactNode;
export function useSpectro(): Pick<
  BrowserClientPublic,
  'track' | 'identify' | 'resetUser' | 'captureException' | 'flush'
>;
export function useTrack(): BrowserClientPublic['track'];
export function useIdentify(): Pick<BrowserClientPublic, 'identify' | 'resetUser'>;
export function useSpectroIdentity(input: {
  userId?: string | null | undefined; // undefined/null (loading/unknown): no-op; logout calls resetUser()
  traits?: JSONObject;
}): void;
export function monitorProps(monitorId?: string): { 'data-spectro-monitor-id'?: string };

export interface SpectroErrorBoundaryProps {
  children: ReactNode;
  fallback: ReactNode | ((state: { reset(): void }) => ReactNode);
  handled?: boolean;
  capture?: boolean;
  onError?: (error: unknown) => void;
}
export const SpectroErrorBoundary: ComponentType<SpectroErrorBoundaryProps>;

// Router sync only after D4: working name useSpectroRouteSync(locationSignal)
export function useSpectroRouteSync(locationSignal: string | number): void;
```

Package boundaries: `packages/react`, public exports in `src/index.ts`, `react` as peer dependency, `@spectro/browser` as the only runtime dependency (workspace reference rewritten to the compatible release version by packing), ESM exports with `types`/`import`, declaration maps, `sideEffects: false`, no router imports, no direct `@spectro/core` or `@spectro/protocol` private imports.

## 3. Practical adoption path (after gates and release)

1. **Use a compatible SDK artifact.** Pin the exact new alpha release that contains ADR-060 `identify`/`resetUser`, `beforeSend`, sampling, and trace support, plus the approved `@spectro/react` version. Verify the published tarball declarations before rollout; do not pin `0.1.0-alpha.0`.
2. **Initialize once on the client.** Keep `init({ projectId, environment, apiKey, endpoint, ... })` in a browser-only entry or client bootstrap, never at module top level under SSR. Keep browser-owned lifecycle/error/performance/network/interaction defaults or explicit options unchanged.
3. **Provide the client if needed.** Render `<SpectroProvider client={client}>` around the subtree to bind hooks; omit the provider/client prop to use the browser singleton functions. Ensure one `@spectro/browser` version is resolved/bundled (duplicate copies split the module singleton); passing `client` binds hooks to that exact instance. Do not initialize or destroy the SDK from React effects.
4. **Wrap client UI with the boundary.** Render `<SpectroErrorBoundary fallback={...}>` at the application root and/or route segments. Use `capture={false}` plus `onError` if the application already reports the same error manually; never pass props/state/text through telemetry fallback callbacks. SSR errors remain framework-owned. React 18 development builds can rethrow boundary-caught errors to `window`, producing both `runtime_error` and boundary `manual_error` with default automatic runtime capture; if duplicate-free development telemetry is required before an approved browser coordination decision, explicitly set `errors: { captureRuntimeErrors: false }` with the documented loss of unrelated global `window` runtime errors.
5. **Sync identity explicitly.** Call `identify()` on login/identity changes and `resetUser()` on logout through `useIdentify()` or optionally `useSpectroIdentity({ userId, traits })` (`undefined`/`null` do nothing); keep traits minimal and avoid secrets under allowed keys. Never auto-reset on auth loading states.
6. **Track custom events explicitly.** Use `useTrack()` or the browser singleton for business events; do not include private data in properties.
7. **Add route sync only when needed.** Standard History-API routers are already observed by ADR-036; mount the generic route-sync hook with the router's own location signal if the router can bypass/timing-miss History observation or for explicit consistency. Never create page IDs or page events in React.
8. **Annotate interactions explicitly.** Component libraries accept optional `monitorId?: string` and spread `monitorProps(monitorId)` onto the actual button/form element. Missing or invalid values render no attribute on that element only; a marked ancestor/form can still capture via ADR-040 ancestor/composed-path traversal, so a fully unmarked tree requires no marked ancestor in the path. Never derive from `aria-label`, text, labels, values, or selectors.
9. **Use non-bundler artifacts only if approved and shipped.** Plain static sites use the self-contained `@spectro/browser` ESM via native `<script type="module">` or its classic-script global build (explicit `init()`, no auto-init), not `@spectro/react`. If D6 defers these artifacts, document non-bundler support as unavailable rather than claiming it.
10. **Validate in staging.** Use `pnpm verify`, the extended packed-consumer verification, and real browser interaction checks before production rollout.

## 4. Supported versions and router options

| Surface                    | Option A (recommended)                                                                                             | Option B                                                | Option C / notes                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| React peer range           | `^18.2.0 \|\| ^19.0.0`, tested with React 18.2/18.3 and 19 in development and production builds + typings          | React 19 only (`^19.0.0`)                               | React 17 and older rejected initially; no `react-dom` runtime peer requirement                                                            |
| Router helpers             | Router-agnostic hook; integration-tested with TanStack Router 1.x and React Router 6/7                             | Dedicated optional subpath adapters (deferred)          | Other History-API routers compatible by contract, not claimed tested; no router dependency                                                |
| Router lifecycle ownership | Browser `notifyRouteChange()` (D4) + hook trigger; unchanged URL deduplicates                                      | History-only reliance without new browser API           | React patching History or emitting page events rejected under ADR-036                                                                     |
| Bundler / loader           | React ESM via bundler; self-contained `@spectro/browser` ESM + IIFE for non-bundler static sites (D6)              | Explicit import map for existing browser ESM (verified) | Deferral must record Issue #21 non-bundler requirement unmet; `@spectro/react` IIFE rejected; no React ESM claim without import-map proof |
| SSR frameworks             | SSR-safe import and render; initialization client-only; framework examples/docs                                    | Framework-specific adapters (out of scope)              | No Next.js Console conversion (invariant 22); SSR errors not caught by React boundaries                                                   |
| Interaction annotation     | Explicit `monitorId` helper only; ADR-040 unchanged; missing/invalid omits attribute only; ancestors still capture | Wrapper component convenience (optional later)          | `aria-label`/text/value/selector fallback rejected; never authorized                                                                      |

## 5. Test matrix

| Area / case                                                                                                       | Layer                                    | Evidence / expected result                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Component-stack sanitizer bounds, truncates frames/total bytes, rejects URLs/paths/locations/control chars/markup | React unit                               | Only bounded identifier tokens; hostile input yields `undefined` or bounded list; raw stack never returned/logged                                                                                                                      |
| Sanitizer never consumes props/state/text/DOM/input values/`aria-label` canaries                                  | React unit + DOM integration             | Canary strings absent from captured event, transport envelope, and `onError` payloads                                                                                                                                                  |
| ErrorBoundary catches render/lifecycle error, renders fallback, reports once with `handled: true`                 | React DOM integration (18 + 19)          | One `manual_error` with original error; fallback visible; occurrence guard prevents StrictMode/fallback/re-render duplicates; reset allows a new occurrence; nearest nested boundary owns error                                        |
| React 18 development, default runtime capture                                                                     | Real React 18 development DOM build      | Test records/verifies documented `runtime_error` + `manual_error` risk when React rethrows to `window`; adapter does not patch listeners; no false default single-event claim; browser coordination gate D5 required for default dedup |
| React 18 development, `errors: { captureRuntimeErrors: false }`                                                   | Real React 18 development DOM build      | Exactly one boundary `manual_error`, no `runtime_error`; unrelated global `window` runtime error is not captured (trade-off asserted); manual `captureException` still reports separately                                              |
| React 18 production and React 19 development + production, default runtime capture                                | Real React 18/19 builds                  | Acceptance test verifies one `manual_error` and no `runtime_error`; if any mode duplicates, record failure and require D5 browser coordination before claiming support                                                                 |
| `capture={false}` + `onError`; `onError` throwing; no client/destroyed/`captureException` undefined               | React DOM integration + failure tests    | Zero boundary capture with opt-out; manual reporting remains separate; fallback never broken; no thrown telemetry errors                                                                                                               |
| Component-stack transport (only after D3)                                                                         | Protocol/browser/processor/API tests     | Valid/invalid fixtures, strict ingestion, browser option bounds, fingerprint unchanged, rollout/rollback covered                                                                                                                       |
| `SpectroProvider`, `useSpectro`, `useTrack`, `useIdentify`, `useSpectroIdentity` (`undefined`/`null` no-op)       | React unit + DOM integration             | Delegation to injected client and singleton; stable callbacks; no capture/identify during render; no-op without client; type derives from exported `BrowserClientPublic` methods                                                       |
| Identity dedup, logout rotation, explicit-only reset, no trait/user-ID logging                                    | React DOM integration + browser tests    | Repeated identical identify emits nothing extra; reset only explicit; unmount/StrictMode never destroys or resets                                                                                                                      |
| SSR-safe import/render (Node, no `window`/`document`) and no top-level side effects                               | Node SSR test                            | Import and `renderToString` succeed; zero telemetry/lifecycle calls; hydration stable                                                                                                                                                  |
| Route sync initial mount, push/replace/pop, query-only change, hash `#/` paths, rapid transitions                 | React + browser + router integration     | Initial mount no extra `page_view`; sanitized URL change yields one browser-owned `page_route_change`/page ID; query-only only touches activity; no duplicate when History wrapper also ran                                            |
| Route sync disabled/destroyed/uninitialized client, unmount cleanup, StrictMode double effects                    | React + browser integration              | No-op without lifecycle; router subscription removed; no History patching from React; no duplicate events                                                                                                                              |
| TanStack Router 1.x and React Router 6/7 fixtures                                                                 | Router integration fixtures              | Page context/ID transitions observed; package has no router runtime dependency                                                                                                                                                         |
| `monitorProps` valid/invalid/missing/non-string, no input logging                                                 | React unit                               | Exact ADR-040 attribute only for valid pattern; otherwise `{}`; rejected value not logged                                                                                                                                              |
| Nested element with missing/invalid `monitorId` inside marked ancestor/form vs completely unmarked tree           | Browser DOM integration                  | Nested case omits own attribute but ancestor/composedPath capture still reports ancestor monitor ID; completely unmarked tree produces no interaction event                                                                            |
| Explicit annotation click/form submit, keyboard activation, accessibility behavior preserved                      | Browser keyboard integration             | `element_click`/`form_submit` with monitor ID/tag/role only; no text/label/value/selector/aria-label; defaults not prevented                                                                                                           |
| Packed independent consumer (React 18 and 19)                                                                     | Packed tarball consumer outside monorepo | Manifests of all five tarballs; no workspace/catalog refs; peer `react` externalized; exact compatible `@spectro/browser` dependency; runtime smoke, TS 7 strict check, Vite React build, SSR check                                    |
| Packed consumer singleton/peer duplication check                                                                  | Resolved dependency graph + bundle       | Exactly one `react` and one `@spectro/browser` resolved/bundled; app `init()` instance flows through hooks (`useTrack`/`useIdentify`) to same singleton or explicit provider `client`; duplicate-copy risk documented/diagnosed        |
| Non-bundler native ESM static HTML (if approved under D6)                                                         | Real browser static HTML fixture         | No bundler; `<script type="module">` loads standalone ESM with zero bare specifiers; explicit `init()`, no auto-init/credentials, CSP-safe, sanitized telemetry, version parity; if D6 defers, record requirement unmet                |
| Non-bundler IIFE/global static HTML and import-map variant (if chosen under D6)                                   | Real browser static HTML fixture         | Classic script single global (or valid pinned import map); explicit `init()`, no auto-init, sanitized telemetry, keyboard interaction; if deferred, no support claim                                                                   |
| Registry post-release read-only check                                                                             | Operator verification                    | Published tarball version/declarations include expected APIs; exact alpha pin works in fresh consumer                                                                                                                                  |

Narrowest-layer tests run first; vertical browser/React boundary tests prove error, lifecycle, identity, and interaction behavior across real React builds and browser instrumentation. Protocol changes, if separately approved, must include valid/invalid fixtures per repository constitution.

## 6. Release verification changes (future implementation/release work)

When authorized, extend the existing release verification pattern rather than creating parallel tooling:

- pack `@spectro/react` after the four existing packages, inspect archive allowlist (`dist`, `package.json`, `README.md`, `LICENSE` only if license approved), check rewritten dependencies, `react` peer metadata, export targets, and prohibit workspace/catalog references;
- install all tarballs in an independent temporary consumer with no monorepo fallback; run runtime, strict TS 7 declaration, SSR, and Vite React build checks against React 18 and 19 fixtures; assert React is externalized/not duplicated and exactly one `@spectro/browser` version/copy is resolved and bundled; smoke-test `init()` interacting with provider/hooks on that same instance;
- if approved under D6, add standalone browser ESM/IIFE bundle verification (zero bare imports, explicit init, CSP/no auto-init checks) and static-HTML native module/classic-script fixtures;
- keep `alpha` publication manual, dependency-ordered (protocol, types, core, browser, react; approved standalone artifacts alongside browser), exact-version pinned, and subject to R1–R3 operator authorization; never republish or reuse an existing published version.

## 7. Rollback checklist

- Before any implementation: rejecting/deferring leaves no code, package, license, workflow, or registry state.
- After implementation but before publication: remove adapter package/release verification additions and any approved license metadata; browser packages remain unaffected.
- After publication: npm versions are immutable; deprecate a faulty version and publish a new reviewed alpha version; do not reuse an existing version. Remove `@spectro/react` from consumers to fall back to `@spectro/browser` plus manual boundary. Stop emitting component-stack or route-sync calls without storage migration; monitor attributes remain inert and safe if left in markup. Applications using `errors: { captureRuntimeErrors: false }` can restore the default to recover automatic runtime errors. Licensing/legal consequences of published versions are for the owner and counsel; operationally, stop further publication until a corrected forward release is authorized.

## 8. Explicitly out of scope

- No code, packages, license changes/decisions, protocol schema edits, release automation edits, npm publications, deployments, or merges are authorized by this proposal.
- No `aria-label`, text, label, value, selector, or DOM-structure collection; no opt-in semantic fallback in this proposal.
- No React dependency in core/browser/protocol/types; no Next.js Console conversion; no IIFE build of `@spectro/react`.
- No router-version support claim without fixture evidence; no browser-level cross-call dedup or `captureRuntimeErrors` default change hidden in the React adapter; no non-bundler support claim unless D6 artifacts/import map are approved and verified.
- Do not close Issue #21 until its approved ADR, release gates, implementation, and verification fulfill its acceptance criteria.

## 9. Decisions requested from reviewers

1. Accept the package boundary and ESM-only React adapter recommendation, or narrow it?
2. Explicitly approve or decline MIT licensing for `packages/react` (D2), separate from ADR-055's four packages.
3. Choose component-stack transport path: separate protocol ADR carrier (D3, recommended if #21 component-stack intent is required) or error-only fallback.
4. Choose router sync path: additive browser-owned route API + generic hook (D4, recommended) or History-only fallback.
5. Choose React 18 development duplicate strategy: separate browser coordination decision for default dedup (D5), documented explicit `captureRuntimeErrors: false` opt-out, or accepted development duplicate.
6. Choose non-bundler distribution scope (D6): self-contained `@spectro/browser` ESM + IIFE (recommended), verified import-map documentation, or explicit deferral recorded as unmet Issue #21 requirement.
7. Confirm React peer matrix (`^18.2.0 || ^19.0.0` recommended) and initial tested router set (TanStack Router 1.x + React Router 6/7).
