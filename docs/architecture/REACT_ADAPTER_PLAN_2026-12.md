# React Adapter Implementation, Verification, and Alpha Release Plan

- Status: proposed companion pending independent technical APPROVE; effective when the approved ADR revisions merge; owner direction approved 2026-12-22
- Baseline: `fc8080f3c50fdc52e5e49161cdda2233c0abb68d`
- Related: [ADR-064](../adr/ADR-064_REACT_ADAPTER.md), [ADR-065](../adr/ADR-065_REACT_COMPONENT_STACK.md), [ADR-066](../adr/ADR-066_BROWSER_ERROR_BOUNDARY_DEDUPLICATION.md), [Issue #21](https://github.com/spectro-hq/spectro/issues/21), [roadmap WS-2B](./POST_ALPHA_ROADMAP_2026-12.md)

This plan turns the approved direction into implementation and release gates. It does not itself authorize implementation or publication, and this documentation change edits no source, manifest, license, schema, or workflow. Independent technical APPROVE and merge of the three ADR revisions are their acceptance transition and precede the corresponding work; no later status-only edit is required.

## 1. Settled scope and dependency sequence

| Area                 | Approved direction                                                                                                      | Required technical record/evidence                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Package/license      | Independent ESM-only `@spectro/react`; package-level MIT for `packages/react` only; no repository-wide/platform license | ADR-064 review; future package metadata/archive inspection             |
| Errors               | Class boundary plus bounded, explicit-allowlisted component summary; no raw stack/props/state; no fingerprint change    | ADR-065 schema/fixtures, privacy and server-first vertical tests       |
| Duplicate errors     | Browser coordination for runtime/boundary ordering; global errors stay enabled; conservative false-suppression rules    | ADR-066 forced-order and real React/browser matrix                     |
| Routing              | Browser `notifyRouteChange()` plus generic React hook; no React History patching                                        | Real TanStack Router 1.x and React Router 6/7 browser-history fixtures |
| Non-bundler delivery | Self-contained `@spectro/browser` ESM and IIFE; no React IIFE/import-map claim                                          | Static-HTML real-browser acceptance from packed artifacts              |
| Versions             | React 18.2+/19; TanStack Router 1.x; React Router 6/7                                                                   | Development/production, SSR, typings, and packed-consumer matrix       |
| Interaction          | Pure explicit `monitorId` helper; ADR-040 unchanged                                                                     | Keyboard/privacy and marked-ancestor/unmarked-tree tests               |
| Platform/MCP         | No dedicated Console UI, platform feature, or MCP tool/output expansion                                                 | Existing generic consumers only need compatibility coverage            |

Implement in this order:

1. Obtain independent technical APPROVE and merge for ADR-064, ADR-065, and ADR-066. Owner direction is not a substitute for this gate; the approved revisions become accepted/effective on merge.
2. Implement ADR-065's schema/types/fixtures and compatible ingestion, processor, symbolication, and Product API behavior. Deploy compatible servers before any emitting SDK release.
3. Implement the browser route notification, ADR-066 coordinator, standalone artifacts, and public capture types with narrow tests.
4. Implement `packages/react` against those public APIs; add real router/React/browser vertical fixtures and package-level MIT artifacts only in `packages/react`.
5. Extend the existing SDK pack verifier and manual release workflow as a separately reviewed implementation change. Complete all local, packed, real-browser, and staging gates below before requesting owner publication.

No step requires publishing an artifact to test it. Local packed tarballs and staging server compatibility come first.

## 2. Proposed public surface

```ts
import type { BrowserClientPublic, ComponentSummaryInput, JSONObject } from '@spectro/browser';
import type { ComponentType, ReactNode } from 'react';

export interface SpectroProviderProps {
  client?: BrowserClientPublic;
  children: ReactNode;
}
export function SpectroProvider(props: SpectroProviderProps): ReactNode;
export function useSpectro(): Pick<
  BrowserClientPublic,
  'track' | 'identify' | 'resetUser' | 'captureException' | 'flush' | 'notifyRouteChange'
>;
export function useTrack(): BrowserClientPublic['track'];
export function useIdentify(): Pick<BrowserClientPublic, 'identify' | 'resetUser'>;
export function useSpectroIdentity(input: { userId?: string | null; traits?: JSONObject }): void;
export function useSpectroRouteSync(locationSignal: unknown): void;
export function monitorProps(monitorId?: string): { 'data-spectro-monitor-id'?: string };

export interface SpectroErrorBoundaryProps {
  children: ReactNode;
  fallback: ReactNode | ((state: { reset(): void }) => ReactNode);
  handled?: boolean;
  capture?: boolean;
  componentAllowlist?: readonly string[]; // default []; no names sent by default
  onError?: (error: unknown) => void;
}
export const SpectroErrorBoundary: ComponentType<SpectroErrorBoundaryProps>;

// Browser-owned types, not React protocol models:
export type { ComponentSummaryInput };
```

The browser additions are:

```ts
interface BrowserClientPublic {
  notifyRouteChange(): string | undefined;
  // Existing methods remain.
}

interface CaptureExceptionOptions {
  handled?: boolean;
  fingerprint?: string[];
  errorBoundary?: boolean;
  componentSummary?: ComponentSummaryInput;
}

interface BrowserErrorOptions {
  // Existing toggles remain.
  deduplicateErrorBoundaries?: boolean; // default true
}
```

`@spectro/react` declares `react` at `^18.2.0 || ^19.0.0` and the aligned `@spectro/browser` alpha as peers. It bundles neither. The package has no router or ReactDOM runtime dependency, imports no private paths, and exposes only ESM plus declarations/maps.

## 3. Implementation and acceptance matrix

| Area                    | Narrow test                                                                                                                                                            | Real-boundary acceptance                                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider/hooks          | Stable delegates, injected-client/singleton behavior, no render capture, no active-client no-op                                                                        | Vite React 18/19 consumer proves one browser peer; SSR import/render has zero globals/telemetry                                                               |
| Identity                | Null/unknown no-op, explicit logout only, StrictMode/unmount no reset/destroy                                                                                          | Repeated normalized identify emits no extra event; reset rotates anonymous/session/page context exactly once                                                  |
| Boundary                | Fallback/reset/nesting, `capture={false}`, callback/SDK failure containment, once per local occurrence                                                                 | Real React 18.2/18.3.1/19.3.1 development and production, fresh/shared errors, StrictMode; accepted-envelope assertions                                       |
| Component extraction    | 16 KiB input prefix, 16 names, 48 ASCII bytes/chars, exact allowlist, malformed lines, hostile getters, empty default                                                  | Props/state/text/input/`displayName`/URL/location/raw-stack canaries absent from event, outbox, transport, and logs; fallback still works                     |
| Protocol                | ADR-065 valid/invalid fixtures, 64 KiB, `beforeSend` delete/mutation rules, fingerprint V1/V2 equality                                                                 | Strict ingestion atomicity, processor/symbolication preservation, ClickHouse JSON, API stored-event validation and readback                                   |
| Stack evidence          | Run diagnostic stacks through actual `parseBrowserStack()` and compare complete frames, not only function names                                                        | React 18 fresh development control proves two identical 10-frame globals, guarded insertion, exact surrounding anchors, and different `beginWork$1` locations |
| Dedup runtime-first     | Preserve identity/full-stack paths; exact guarded pair needs all indexed frames/anchors and one accepted marked boundary                                               | Coordinated recognized React 18 fresh/shared development fixtures emit one manual and no matching runtime                                                     |
| Dedup boundary-first    | Identity/full-stack only; guarded exception forbidden; ambiguous multi-record matches emit; two-suppression budget shared across phases                                | Forced real browser ordering plus normal React 18 production/19 modes; no single-event claim from mocks or unknown shapes                                     |
| False suppression       | One/three/nonidentical globals, changed frames/order/length, minified/truncated shapes, source-only and arbitrary prefixes emit; hints neither create nor veto matches | Unrelated global error remains captured; unknown shapes may retain duplicates with global capture left enabled                                                |
| Hooks/sampling/delivery | Manual null/exception/invalid/schema/size/sampling drop releases runtimes; hook counts per survivor                                                                    | Normal/urgent flush, 25 ms matching age plus late-timer cases, keepalive/hidden/pagehide immediate release, destroy without implicit send                     |
| Route notification      | Same sanitized URL touch-only; changed URL one page ID/event; disabled/destroyed/uninitialized no-op                                                                   | Real TanStack Router 1.x and React Router 6/7 push/replace/back, initial mount, rapid transitions, hash/query sanitization, StrictMode/unmount                |
| Interactions            | Valid/invalid/missing/non-string `monitorProps`, rejected-value no-log                                                                                                 | Click/submit/keyboard, marked ancestor/composed path, fully unmarked tree; no text/value/label/selector and defaults preserved                                |
| Standalone browser ESM  | Archive has no bare imports, expected exports/version, no credentials/auto-init/eval                                                                                   | Plain static HTTP + native module script in real browser; explicit init, sanitized delivery, route/error/interaction and destroy                              |
| Standalone browser IIFE | One `SpectroBrowser` global, same API/version, no dependency/global leakage beyond documented global                                                                   | Plain static HTTP + classic script in real browser; same delivery/privacy/teardown checks without bundler/import map                                          |
| Packed peers            | No workspace/catalog refs, exact internal versions, React/browser externalized, declarations valid                                                                     | Fresh outside consumers on React 18.2/18.3.1 and 19.3.1; `npm ls` and bundle graph show exactly one React/browser copy                                        |
| Failure containment     | Timer, WeakMap/identity, storage, listener, callback and cleanup exceptions fail open without raw logging                                                              | Global/manual/unrelated signals continue after injected coordinator/storage/transport failures                                                                |

Narrow tests run first, but no router/non-bundler/React compatibility claim is accepted from mocks alone. Diagnostic probes are not repository tests; their ordering, identity, raw-stack capture, and actual-normalizer comparisons must become version-controlled fixtures with accepted network envelopes. Single-event acceptance applies only to ADR-066's exact identity/full-stack paths and recognized guarded-replay shape; unknown or minified shapes fail open and may retain duplicates.

## 4. Concrete candidate: `0.1.0-alpha.1`

### Registry/tooling basis

Read-only registry checks on 2026-12-22 found:

- `@spectro/protocol`, `@spectro/types`, `@spectro/core`, and `@spectro/browser` each list only `0.0.0-stage` and `0.1.0-alpha.0`; none lists `0.1.0-alpha.1`.
- Existing `latest` and `alpha` tags point to `0.1.0-alpha.0`; its browser declarations lack ADR-060 `identify`/`resetUser` and cannot support the adapter.
- The public registry query for `@spectro/react` returned E404. The owner must still verify organization/name/publish permission directly before first publication.
- Current `scripts/verify-sdk-release.mjs` packs only protocol/types/core/browser and requires one shared `x.y.z-alpha.n` version. Current `sdk-release.yml` publishes those four in dependency order with the `alpha` tag and OIDC on manual dispatch.

Therefore the candidate coordinated version set is **`0.1.0-alpha.1` for protocol, types, core, browser, and react**, with core's emitted `sdk.version` set to the same value. This is a release candidate plan, not a registry reservation or publication authorization. Repeat every registry check immediately before release; if any target version exists or name permission is unclear, stop and select/review a new candidate. Never overwrite or reuse an immutable version.

### Future release-change checklist

1. Set all five package versions and core emitted SDK version to `0.1.0-alpha.1`; update internal dependency/peer references and lockfile in the reviewed implementation/release change. `@spectro/react` publishes with `access: public` and tag `alpha`.
2. Extend `scripts/verify-sdk-release.mjs` to pack five packages in protocol/types/core/browser/react order. Preserve existing archive allowlists, add `packages/react/LICENSE`, standalone browser files, export targets, peers, and no-workspace/catalog assertions.
3. Extend the manual workflow's reviewed package list/order to protocol/types/core/browser/react. Standalone ESM/IIFE files ship inside the browser tarball, not as another package. Keep `publish=false` the default and publication restricted to `main` plus the protected `npm` environment.
4. Build from the exact reviewed commit with `pnpm install --frozen-lockfile`, `pnpm verify`, and `pnpm sdk:verify`. Record tarball SHA-256 values, archive listings, dependency graphs, and test/staging evidence. No source change is permitted between artifact review and publication.

### Packed and staging verification before publication

- Install all five exact tarballs in a temporary consumer outside the monorepo, with no workspace fallback. Run strict TypeScript 7 declarations, Node SSR, Vite React builds, singleton and explicit-provider smoke tests, and both standalone static-HTML browser formats.
- Verify only one `react` and one `@spectro/browser` resolve and bundle. Exercise both singleton hooks and an explicit `BrowserClientPublic` returned by that same peer's `init()`; a duplicate graph is a release blocker.
- Point a separate staging fixture at an operator-provided non-production project/environment and write key through local environment/secret handling. Never hardcode or log the key. Submit old and new error V1 events, invalid component fixtures, React dedup cases, routes, interactions, and both standalone formats.
- Verify strict atomic rejection, processing, unchanged fingerprints, ClickHouse/API readback, privacy canaries, no duplicate route/error events, and teardown. Dedicated platform UI/MCP acceptance is not part of this release.
- Confirm the staging servers contain the ADR-065-compatible protocol before testing an emitting alpha. A new event sent to old strict ingestion is a failed rollout, not a consumer-compatible result.

### Owner-only publication and post-release checks

Publication requires a separate explicit owner action after independent code/ADR review, artifact inspection, and staging evidence. The owner or owner-authorized maintainer configures npm organization/package rights and trusted publishing for `@spectro/react`; if first-package trusted publishing is unavailable, only ADR-055's authenticated maintainer local bootstrap is permitted. No token, OTP, or write credential belongs in chat, source, logs, or this plan.

1. Run the manual workflow on the reviewed `main` commit with `publish=false`; compare produced artifact hashes/listings with the accepted local/staging artifacts.
2. Obtain explicit owner approval for those exact five tarballs. Only then run the protected `publish=true` path or owner-controlled bootstrap, in dependency order with `--tag alpha`. Do not move `latest`.
3. Stop on any error. After partial publication, inspect the registry and publish only the remaining reviewed tarballs; never restart by replacing an existing version.
4. From a fresh outside consumer, install all five exact `0.1.0-alpha.1` versions and rerun declarations, React/browser runtime, peer graph, and static-HTML checks against the registry tarballs/integrity values.
5. Verify `alpha` resolves to the intended release and unqualified `latest` was not changed by this prerelease. Announce availability only after those checks.

A planning document, merged ADR, successful CI run, or closed Issue #17 does not authorize publication. Issue #21 remains open until its implementation and acceptance criteria are actually satisfied.

## 5. Adoption after release

1. Deploy ADR-065-compatible ingestion/processor/API first and pin all SDK/React packages to the same reviewed exact alpha.
2. Keep browser `init()` in client bootstrap; optionally provide its returned client. Never initialize/destroy from React lifecycle.
3. Add boundary capture with no component allowlist initially. After privacy review, add only static trusted component identifiers; never derive them from user content or `displayName`.
4. Use identity/tracking hooks and explicit logout reset. Add `useSpectroRouteSync(routerLocation.key)` only where router observation needs the browser-owned notification; do not add duplicate page events manually.
5. Spread `monitorProps()` only on intentionally monitored controls. Plain static sites use standalone browser ESM/IIFE, not the React package.

## 6. Rollback and immutable releases

- Before implementation, rejecting a technical ADR leaves no runtime/release state.
- Before publication, remove or disable the relevant producer implementation; compatible server readers can remain without migration.
- After production rollout, stop component emission by clearing the allowlist or rolling producers back while retaining compatible readers. Set `deduplicateErrorBoundaries: false` for coordination rollback, never `captureRuntimeErrors: false` as a substitute.
- Remove route hook calls or the React package to return to direct browser lifecycle/manual capture. Monitor attributes remain inert; historical component JSON remains valid.
- npm versions are immutable. Deprecate a faulty alpha and publish a new reviewed version; never reuse `0.1.0-alpha.0`, overwrite `0.1.0-alpha.1`, or silently mutate a published tarball. Platform licensing remains undecided.
