# React Adapter Plan (Proposed Companion to ADR-064)

Status: proposed — not authorized for implementation  
Date: 2026-12-21  
Baseline: `fc8080f3c50fdc52e5e49161cdda2233c0abb68d`  
Related: [proposed ADR-064](../adr/ADR-064_REACT_ADAPTER.md), [Issue #21](https://github.com/spectro-hq/spectro/issues/21), [Post-Alpha Roadmap WS-2B](./POST_ALPHA_ROADMAP_2026-12.md)

This companion records the practical adoption path, dependency sequence, version options, and test matrix for the proposed React adapter. It is documentation only and does not authorize packages, code, license files, protocol changes, workflow changes, or npm publication. All API names below are working names subject to accepted ADR review.

## 1. Gate sequence before any implementation

| Gate | Prerequisite / decision                                                                  | Exit evidence required                                                                                                    | Authorized now? |
| ---- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------- |
| G1   | Accept or revise proposed ADR-064                                                        | Accepted ADR status and recorded owner/reviewer decision                                                                  | No              |
| G2   | Explicit package-level license decision for `packages/react` (recommended MIT)           | Recorded decision; ADR-055 scope and repository-wide license unchanged; package license file/metadata only after approval | No              |
| G3   | ADR-060 compatible SDK release (#17 artifact)                                            | New alpha version selected across manifests and core `sdk.version`; `pnpm verify` + `pnpm sdk:verify`; operator publish   | No              |
| G4   | Protocol carrier for component-stack summary (if pursued)                                | Separate accepted protocol ADR, schema/fixtures, strict validation, rollout/rollback, fingerprint isolation               | No              |
| G5   | Additive browser route-sync API (if recommended router helper is pursued)                | Browser API/tests approved; unchanged URL deduplicates; disabled/destroyed client no-op                                   | No              |
| G6   | Release verification/automation extension for `@spectro/react` (+ optional browser IIFE) | Reviewed script/workflow/package list changes, npm ownership/trusted publisher setup, manual `alpha` operator publish     | No              |
| G7   | Optional non-bundler `@spectro/browser` IIFE/global artifact                             | Separate decision and static-HTML/browser consumer verification; `@spectro/react` remains ESM-only                        | No              |

### Current published artifact check

Re-run the read-only checks in proposed ADR-064's context before any release or consumer claim. At proposal time, `@spectro/browser` `latest` and `alpha` are both `0.1.0-alpha.0`, published 2026-10-15, and its `package/dist/index.d.ts` lacks `identify` and `resetUser` even though baseline workspace source exports them. Do not name or assume a replacement version in planning artifacts; choose it in the G3 release record and update all released package versions plus core's emitted SDK version together.

## 2. Illustrative package surface (not implemented)

```ts
// Illustrative contract only; final names and types require G1 review.
import type {
  BrowserClientPublic,
  CaptureExceptionOptions,
  FlushOptions,
  FlushResult,
  JSONObject,
} from '@spectro/browser';
import type { ComponentType, ReactNode } from 'react';

export interface SpectroProviderProps {
  client?: BrowserClientPublic; // omit to delegate to browser singleton functions
  children: ReactNode;
}

export function SpectroProvider(props: SpectroProviderProps): ReactNode;
export function useSpectro(): {
  track(name: string, properties?: JSONObject): string | undefined;
  identify(userId: string, traits?: JSONObject): string | undefined;
  resetUser(): void;
  captureException(value: unknown, options?: CaptureExceptionOptions): string | undefined;
  flush(options?: FlushOptions): Promise<FlushResult>;
};
export function useTrack(): (name: string, properties?: JSONObject) => string | undefined;
export function useIdentify(): {
  identify(userId: string, traits?: JSONObject): string | undefined;
  resetUser(): void;
};
export function useSpectroIdentity(input: { userId?: string; traits?: JSONObject }): void;
export function monitorProps(monitorId?: string): { 'data-spectro-monitor-id'?: string };

export interface SpectroErrorBoundaryProps {
  children: ReactNode;
  fallback: ReactNode | ((state: { reset(): void }) => ReactNode);
  handled?: boolean;
  capture?: boolean;
  onError?: (error: unknown) => void;
}
export const SpectroErrorBoundary: ComponentType<SpectroErrorBoundaryProps>;

// Router sync only after G5: working name useSpectroRouteSync(locationSignal)
export function useSpectroRouteSync(locationSignal: string | number): void;
```

Package boundaries: `packages/react`, public exports in `src/index.ts`, `react` as peer dependency, `@spectro/browser` as the only runtime dependency (workspace reference rewritten to the compatible release version by packing), ESM exports with `types`/`import`, declaration maps, `sideEffects: false`, no router imports, no direct `@spectro/core` or `@spectro/protocol` private imports.

## 3. Practical adoption path (after gates and release)

1. **Use a compatible SDK artifact.** Pin the exact new alpha release that contains ADR-060 `identify`/`resetUser`, `beforeSend`, sampling, and trace support, plus the approved `@spectro/react` version. Verify the published tarball declarations before rollout; do not pin `0.1.0-alpha.0`.
2. **Initialize once on the client.** Keep `init({ projectId, environment, apiKey, endpoint, ... })` in a browser-only entry or client bootstrap, never at module top level under SSR. Keep browser-owned lifecycle/error/performance/network/interaction defaults or explicit options unchanged.
3. **Provide the client if needed.** Render `<SpectroProvider client={client}>` around the subtree to bind hooks; omit the provider/client prop to use the browser singleton functions. Do not initialize or destroy the SDK from React effects.
4. **Wrap client UI with the boundary.** Render `<SpectroErrorBoundary fallback={...}>` at the application root and/or route segments. Use `capture={false}` plus `onError` if the application already reports the same error manually; never pass props/state/text through telemetry fallback callbacks. SSR errors remain framework-owned.
5. **Sync identity explicitly.** Call `identify()` on login/identity changes and `resetUser()` on logout through `useIdentify()` or optionally `useSpectroIdentity({ userId, traits })`; keep traits minimal and avoid secrets under allowed keys. Never auto-reset on auth loading states.
6. **Track custom events explicitly.** Use `useTrack()` or the browser singleton for business events; do not include private data in properties.
7. **Add route sync only when needed.** Standard History-API routers are already observed by ADR-036; mount the generic route-sync hook with the router's own location signal if the router can bypass/timing-miss History observation or for explicit consistency. Never create page IDs or page events in React.
8. **Annotate interactions explicitly.** Component libraries accept optional `monitorId?: string` and spread `monitorProps(monitorId)` onto the actual button/form element. Missing or invalid values render no attribute and collect nothing; never derive from `aria-label`, text, labels, values, or selectors.
9. **Validate in staging.** Use `pnpm verify`, the extended packed-consumer verification, and real browser interaction checks before production rollout.

## 4. Supported versions and router options

| Surface                    | Option A (recommended)                                                                 | Option B                                       | Option C / notes                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| React peer range           | `^18.2.0 \|\| ^19.0.0`, tested with React 18.2/18.3 and 19 + matching typings          | React 19 only (`^19.0.0`)                      | React 17 and older rejected initially; no `react-dom` runtime peer requirement             |
| Router helpers             | Router-agnostic hook; integration-tested with TanStack Router 1.x and React Router 6/7 | Dedicated optional subpath adapters (deferred) | Other History-API routers compatible by contract, not claimed tested; no router dependency |
| Router lifecycle ownership | Browser `notifyRouteChange()` (G5) + hook trigger; unchanged URL deduplicates          | History-only reliance without new browser API  | React patching History or emitting page events rejected under ADR-036                      |
| Bundler / loader           | ESM-only `@spectro/react`; bundled React apps; packed consumer Vite build              | Browser ESM via bundler                        | `@spectro/react` IIFE rejected; optional self-contained `@spectro/browser` IIFE under G7   |
| SSR frameworks             | SSR-safe import and render; initialization client-only; framework examples/docs        | Framework-specific adapters (out of scope)     | No Next.js Console conversion (invariant 22); SSR errors not caught by React boundaries    |
| Interaction annotation     | Explicit `monitorId` helper only; ADR-040 unchanged                                    | Wrapper component convenience (optional later) | `aria-label`/text/value/selector fallback rejected; never authorized                       |

## 5. Test matrix

| Area / case                                                                                                       | Layer                                    | Evidence / expected result                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Component-stack sanitizer bounds, truncates frames/total bytes, rejects URLs/paths/locations/control chars/markup | React unit                               | Only bounded identifier tokens; hostile input yields `undefined` or bounded list; raw stack never returned/logged                                                                                                          |
| Sanitizer never consumes props/state/text/DOM/input values/`aria-label` canaries                                  | React unit + DOM integration             | Canary strings absent from captured event, transport envelope, and `onError` payloads                                                                                                                                      |
| ErrorBoundary catches render/lifecycle error, renders fallback, reports once with `handled: true`                 | React DOM integration (18 + 19)          | One `manual_error` with original error; fallback visible; no browser `runtime_error` duplicate                                                                                                                             |
| StrictMode double render/effects, fallback re-render, nested boundaries, reset/new occurrence                     | React DOM integration (18 + 19)          | At most one event per caught occurrence; nearest boundary owns error; reset allows a new occurrence                                                                                                                        |
| `capture={false}` + `onError`; `onError` throwing; no client/destroyed/`captureException` undefined               | React DOM integration + failure tests    | Zero duplicate capture with opt-out; fallback never broken; no thrown telemetry errors                                                                                                                                     |
| Component-stack transport (only after G4)                                                                         | Protocol/browser/processor/API tests     | Valid/invalid fixtures, strict ingestion, browser option bounds, fingerprint unchanged, rollout/rollback covered                                                                                                           |
| `SpectroProvider`, `useSpectro`, `useTrack`, `useIdentify`, `useSpectroIdentity`                                  | React unit + DOM integration             | Delegation to injected client and singleton; stable callbacks; no capture/identify during render; no-op without client                                                                                                     |
| Identity dedup, logout rotation, explicit-only reset, no trait/user-ID logging                                    | React DOM integration + browser tests    | Repeated identical identify emits nothing extra; reset only explicit; unmount/StrictMode never destroys or resets                                                                                                          |
| SSR-safe import/render (Node, no `window`/`document`) and no top-level side effects                               | Node SSR test                            | Import and `renderToString` succeed; zero telemetry/lifecycle calls; hydration stable                                                                                                                                      |
| Route sync initial mount, push/replace/pop, query-only change, hash `#/` paths, rapid transitions                 | React + browser + router integration     | Initial mount no extra `page_view`; sanitized URL change yields one browser-owned `page_route_change`/page ID; query-only only touches activity; no duplicate when History wrapper also ran                                |
| Route sync disabled/destroyed/uninitialized client, unmount cleanup, StrictMode double effects                    | React + browser integration              | No-op without lifecycle; router subscription removed; no History patching from React; no duplicate events                                                                                                                  |
| TanStack Router 1.x and React Router 6/7 fixtures                                                                 | Router integration fixtures              | Page context/ID transitions observed; package has no router runtime dependency                                                                                                                                             |
| `monitorProps` valid/invalid/missing/non-string, no input logging                                                 | React unit                               | Exact ADR-040 attribute only for valid pattern; otherwise `{}`; rejected value not logged                                                                                                                                  |
| Explicit annotation click/form submit, keyboard activation, accessibility behavior preserved                      | Browser keyboard integration             | `element_click`/`form_submit` with monitor ID/tag/role only; no text/label/value/selector/aria-label; defaults not prevented                                                                                               |
| Packed independent consumer (React 18 and 19)                                                                     | Packed tarball consumer outside monorepo | Manifests of all five tarballs; no workspace/catalog refs; peer `react` externalized; exact compatible `@spectro/browser` dependency; runtime smoke, TS 7 strict check, Vite React build, SSR check, single React instance |
| Non-bundler static HTML (only if G7 browser IIFE approved)                                                        | Real browser static HTML fixture         | Global loaded without bundler, explicit `init()`, no auto-init/credentials, CSP-safe, sanitized telemetry, keyboard interaction; version parity                                                                            |
| Registry post-release read-only check                                                                             | Operator verification                    | Published tarball version/declarations include expected APIs; exact alpha pin works in fresh consumer                                                                                                                      |

Narrowest-layer tests run first; vertical browser/react boundary tests prove error, lifecycle, identity, and interaction behavior across real React rendering and browser instrumentation. Protocol changes, if separately approved, must include valid/invalid fixtures per repository constitution.

## 6. Release verification changes (future gate G6)

When authorized, extend the existing release verification pattern rather than creating parallel tooling:

- pack `@spectro/react` after the four existing packages, inspect archive allowlist (`dist`, `package.json`, `README.md`, `LICENSE` only if license approved), check rewritten dependencies, `react` peer metadata, export targets, and prohibit workspace/catalog references;
- install all tarballs in an independent temporary consumer with no monorepo fallback; run runtime, strict TS 7 declaration, SSR, and Vite React build checks against React 18 and 19 fixtures; assert React is externalized and not duplicated;
- keep `alpha` publication manual, dependency-ordered (protocol, types, core, browser, react), exact-version pinned, and subject to separate operator authorization; never publish from ordinary commits or this documentation change;
- only after G7 approval, add the self-contained browser IIFE artifact, single-global/no-auto-init/CSP checks, and static-HTML consumer verification.

## 7. Rollback checklist

- Before any implementation: rejecting/deferring leaves no code, package, license, workflow, or registry state.
- After implementation but before publication: remove adapter package/release verification additions and any approved license metadata; browser packages remain unaffected.
- After publication: npm versions are immutable; deprecate a faulty version and publish a new reviewed alpha version; do not unpublish or reuse a version. Remove `@spectro/react` from consumers to fall back to `@spectro/browser` plus manual boundary. Stop emitting component-stack or route-sync calls without storage migration; monitor attributes remain inert and safe if left in markup. Published MIT copies cannot have their license revoked; stop further publishing and correct forward if needed.

## 8. Explicitly out of scope

- No code, packages, license changes/decisions, protocol schema edits, release automation edits, npm publications, pushes, PRs, deployments, or merges in this documentation task.
- No `aria-label`, text, label, value, selector, or DOM-structure collection; no opt-in semantic fallback in this proposal.
- No React dependency in core/browser/protocol/types; no Next.js Console conversion; no IIFE build of `@spectro/react`.
- No router-version support claim without fixture evidence; no browser-level cross-call dedup change hidden in the React adapter.
- Do not close Issue #21 until its approved ADR, release gates, implementation, and verification fulfill its acceptance criteria.

## 9. Decisions requested from reviewers

1. Accept the package boundary and ESM-only React adapter recommendation, or narrow it?
2. Explicitly approve or decline MIT licensing for `packages/react` (gate G2), separate from ADR-055's four packages.
3. Choose component-stack transport path: separate protocol ADR carrier (recommended if #21 component-stack intent is required) or error-only fallback.
4. Choose router sync path: additive browser-owned route API + generic hook (recommended) or History-only fallback.
5. Confirm React peer matrix (`^18.2.0 || ^19.0.0` recommended) and initial tested router set (TanStack Router 1.x + React Router 6/7).
6. Confirm whether a self-contained `@spectro/browser` IIFE evaluation belongs in this phase or remains deferred.
