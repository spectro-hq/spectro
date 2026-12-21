# ADR-066: Browser error-boundary deduplication

- Status: proposed technical decision; independent review and merge required
- Date: 2026-12-22
- Owner direction: design browser-side coordination with privacy/false-suppression review; never disable global errors as the solution
- Related: [ADR-064](./ADR-064_REACT_ADAPTER.md), [ADR-065](./ADR-065_REACT_COMPONENT_STACK.md)

This is a concrete implementation decision proposed for independent technical review. Owner direction approval does not make it accepted. No runtime implementation is included in this documentation change.

## Context and observed evidence

ADR-037 enables capture-phase global runtime error observation by default. React 18 development can rethrow a boundary-caught error globally before `componentDidCatch`, producing both `runtime_error` and `manual_error`. The React adapter cannot patch React or global listeners and must not suppress unrelated errors.

The supplied Chrome StrictMode probe (`/tmp/s21probe.5VnZpS/check.cjs`) established the ordering and identity constraints; these are observations to convert into version-controlled acceptance tests, not a claim about every browser/framework:

| React / mode                      | Fresh `Error` each render                        | Shared `Error` object                 |
| --------------------------------- | ------------------------------------------------ | ------------------------------------- |
| 18.2 development                  | global, global, boundary; three distinct objects | global, global, boundary; same object |
| 18.3 development                  | global, global, boundary; three distinct objects | global, global, boundary; same object |
| 18.2/18.3 production              | boundary only                                    | boundary only                         |
| 19.3.1 development and production | boundary only                                    | boundary only                         |

Consequently, a boundary-side `WeakSet` cannot solve runtime-first delivery, and object identity alone cannot solve fresh-error development builds. Conversely, message/time-only matching would merge unrelated failures. Coordination must handle runtime-first and boundary-first orderings, fail open when evidence is insufficient, and interact correctly with hooks, sampling, lifecycle, and delivery.

## Decision

### Scope and public controls

Add a client-local browser error coordinator for **runtime observations paired with explicitly marked error-boundary manual captures only**.

```ts
interface BrowserErrorOptions {
  captureRuntimeErrors?: boolean;
  captureUnhandledRejections?: boolean;
  captureResourceErrors?: boolean;
  deduplicateErrorBoundaries?: boolean; // default true
}

interface CaptureExceptionOptions {
  handled?: boolean;
  fingerprint?: string[];
  errorBoundary?: boolean; // coordination hint only; never serialized
  componentSummary?: ComponentSummaryInput; // ADR-065
}
```

`SpectroErrorBoundary` sets `errorBoundary: true`. Ordinary `captureException()` calls remain immediate and are never deduplicated against each other or global observations. Promise rejections and resource errors are outside this coordinator. No protocol field or event name changes.

`captureRuntimeErrors` remains `true` by default, and unrelated global runtime errors must still be captured. Setting it to `false` is not a supported dedup solution. `deduplicateErrorBoundaries: false` is the rollback/kill switch for this coordination only.

### Privacy before buffering

On a runtime observation, synchronously perform the existing safe error extraction, stack parsing, URL sanitization, bounds, and a privacy/schema/size precheck before creating a pending entry. A pending entry contains only:

- the bounded normalized runtime payload and sanitized observation-time event context/timestamp;
- an opaque per-client identity token when the thrown value is an object;
- a bounded canonical comparison signature and sequence/time metadata.

It never contains the raw `Error`, `ErrorEvent`, rejection/event object, raw stack, DOM node, props/state, React component-stack string, API key, or arbitrary thrown object. A `WeakMap<object, number>` may assign identity tokens without retaining thrown objects. Context contains only the already normalized session/page/user allowlisted fields and is cloned so later route/identity changes cannot rebind the event.

The normal core capture path still runs when an entry is released. Its built-in privacy, initial validation, `beforeSend`, returned-event re-scrub/validation, sampling, queue, outbox, and transport are not bypassed. Coordinator failures report through `onError` without raw values and fail open by releasing pending candidates.

### Bounded identity, time, and capacity

Each client has an independent coordinator and monotonically increasing observation sequence. Use an injected monotonic clock and timers.

- A coordination epoch starts with the first pending/boundary record and closes on a zero-delay macrotask. Every record also has a **25 ms hard maximum age**.
- Keep at most **8 pending runtime candidates** and **128 KiB** of their serialized bounded candidates per client. Capacity pressure releases the oldest candidate through normal capture; it never drops it to make room.
- Keep at most **8 recent accepted-boundary records**. Evicting or expiring one only disables future suppression; it never drops a runtime event.
- Identity tokens and records are valid only within the same client/isolation generation, session ID, page ID, coordination epoch, and hard age limit. No cross-client, cross-page, cross-session, or persistent dedup exists.

For object values, exact identity-token equality is one matching path. For distinct objects, structural matching requires **all** of the following: equal normalized error name, equal normalized message, and equal complete sanitized parsed stack arrays with at least one frame. Message-only, name-only, time-only, source-only, component-name, or fingerprint-hint matching is forbidden. Missing stacks cannot structurally match. Component summaries never participate in matching.

### Runtime-first ordering

1. A runtime observation enters the bounded post-privacy pending queue instead of reaching core capture immediately.
2. An explicitly marked boundary capture is immediately normalized and sent through normal core capture.
3. If that manual capture returns an accepted event ID, inspect only the **contiguous matching suffix** of the pending queue in the same context/epoch. Suppress at most **two** runtime entries for that boundary occurrence. A nonmatching entry breaks the suffix; entries beyond the two-entry limit are released.
4. Release every nonmatching pending candidate normally and in observation order. Suppressed entries never reach `beforeSend`, sampling, queue, or outbox.
5. If manual capture is dropped by `beforeSend`, fails validation, throws, is sampled out, or has no active client, create no boundary record and release all pending runtime candidates normally. Losing the manual event must not cause total error loss.

At epoch close or the 25 ms deadline, every unmatched runtime candidate is released in observation order. Runtime duplicates without an accepted marked boundary are all preserved; this is not general global-error deduplication.

### Boundary-first ordering

An accepted marked boundary capture leaves a bounded record containing its pre-hook normalized comparison signature, optional weak identity token, context/epoch metadata, and suppression count. A matching runtime observation arriving later in the same valid window may be suppressed instead of queued, subject to the same identity/structural evidence and the maximum of two runtime observations per boundary record.

If the manual capture was not accepted, no record exists and later runtime observations follow the normal pending/release path. Boundary records never suppress ordinary manual calls, promise/resource events, or observations in another context/epoch. Multiple marked boundary calls are separate manual events; the React boundary's local occurrence guard, not a browser manual/manual dedup rule, prevents repeated local reporting.

### False-suppression limits

The explicit boundary hint, same task/short deadline, same session/page/client, contiguous suffix, full-stack structural evidence, and two-event cap make matching deliberately narrow. They cannot prove semantic identity in every contrived same-turn case: two genuinely unrelated marked-boundary/runtime occurrences with identical normalized stacks or a reused object could still be indistinguishable using browser-visible data. In ambiguous cases where the contiguous/context/evidence rules do not match, the coordinator must emit both. It must never broaden matching to make a test pass.

Reusing the same object after epoch expiry, route/session/identity reset, or client reinitialization is a new occurrence and must be captured. No permanent “already reported” object marker is allowed. A React reset/remount starts a new local boundary occurrence and its manual event is never suppressed; after reset plus a new epoch/context, old browser records cannot coordinate with it.

### `beforeSend`, sampling, and return semantics

The marked manual capture executes `beforeSend` and sampling once. A pending runtime that survives coordination executes its own hook and sampling only when released; a suppressed duplicate executes neither. Matching uses the bounded pre-hook signature, so user mutations cannot alter correlation.

Only an accepted manual event creates suppression authority. In particular, `beforeSend: () => null`, a callback exception/invalid mutation, and an error sampling drop all fail open to the runtime candidates. Hook drops are intentional and are not reported as delivery failures.

Automatic runtime capture has no public event ID to return. Marked and ordinary manual `captureException()` retain their synchronous return contract: the manual event's accepted ID or `undefined`; coordination never defers the manual capture.

### Page, session, reset, flush, unload, and teardown

- Pending candidates retain observation-time timestamp and sanitized context. They are never rebound to a later route, session, or identity.
- Before `notifyRouteChange()`, automatic session rotation, `resetUser()`, or lifecycle reset commits a new context, synchronously release old-context pending candidates and clear old boundary records. New-context errors cannot match them.
- Ordinary non-keepalive `flush()` waits only until existing pending entries reach their current epoch/deadline (at most 25 ms), then drains the normal queue. The existing 100 ms urgent coalescing window is longer than this hold and needs no increase.
- `flush({ keepalive: true })`, document-hidden, and `pagehide` cannot wait. Synchronously release all pending candidates, clear coordination records, and immediately perform the existing bounded best-effort flush. Prefer a possible later duplicate over losing the original at unload.
- `destroy()` synchronously releases pending candidates into the normal core path, clears all records/timers/weak identity state, and removes listeners. Consistent with ADR-048 it does not implicitly perform network I/O; callers should flush before destruction when delivery is required. Subsequent public capture remains a no-op on the destroyed client.
- Reset/navigation/forced flush release is not permanent suppression. A later old-context boundary cannot match records that were cleared; any resulting duplicate is preferable to dropping an unrelated error.

## Acceptance tests

### Narrow coordinator tests with injected order, clock, and hooks

1. Runtime-first shared identity: two globals then one accepted boundary produce one `manual_error`, no `runtime_error`; the global listener remains enabled.
2. Runtime-first fresh objects: two globals and a boundary with three distinct objects but identical full parsed stacks produce one manual event. Repeat for boundary-first order.
3. Same message/name/time but missing/different stacks, different source-only data, or different fingerprint/component hints does not match. Stackless distinct objects are all emitted.
4. A nonmatching interleaved runtime breaks the suffix and is preserved. More than two matches, queue/tombstone overflow, epoch close, and 25 ms expiry release every unmatched candidate in order.
5. Ordinary manual calls and marked boundary calls are not manually deduplicated. Unrelated runtime, rejection, and resource observations before/after a boundary are preserved.
6. Different clients, isolation generations, sessions, pages, epochs, and routes never match. Reused objects after expiry/reset/remount and genuinely new post-reset errors are captured.
7. Manual `beforeSend` null/exception/invalid return, post-hook validation failure, and sampling drop release pending runtime candidates. Each surviving candidate invokes `beforeSend` once; suppressed candidates invoke it zero times.
8. Normal flush waits only for the bounded deadline; keepalive/hidden/pagehide release immediately; destroy releases/clears without an implicit send; reset/route release old-context candidates before context changes.
9. Privacy canaries prove no raw error/event/stack/component string, props/state, DOM data, credentials, or unallowlisted context enters pending snapshots, outbox, logs, or hook hints.

### Real React/browser vertical matrix

Run actual React **18.2.0, 18.3.1, and 19.3.1** development and production bundles in Chrome, with StrictMode and both fresh/shared errors. Assert the probe's original ordering in a control fixture, then enable coordination and require exactly one boundary `manual_error` with no matching `runtime_error` in every supported mode. Include an unrelated global runtime failure in the same fixture and prove it is still captured; no test may set `captureRuntimeErrors: false` as the passing mechanism.

Add forced runtime-first and boundary-first real-boundary fixtures, explicit reset/remount, nested boundaries, rapid route transitions, identity reset, normal/urgent/keepalive flush, hidden/pagehide, and destroy. Inspect accepted envelopes rather than only spying on SDK methods. Repeat unsupported/opaque/stackless cases as fail-open controls. The diagnostic `/tmp` probe is not a repository test or a substitute for this matrix.

## Compatibility, rollout, and rollback

The change is additive to browser options/types and has no Event Protocol, ingestion, processor, storage, API, or MCP change. It requires an aligned `@spectro/browser` and `@spectro/react` release because older browser declarations do not contain the capture hint/coordination option.

Implement coordinator unit tests first, then core/browser delivery integration, then the real React matrix and packed-consumer acceptance. Deploying the SDK does not require server deployment. Existing unmarked integrations retain their events, although runtime observations may be delayed by at most 25 ms while coordination is enabled.

Rollback sets `deduplicateErrorBoundaries: false` or publishes a corrected immutable browser/React version. This restores prior duplicate behavior without disabling global error capture and without data/server migration. Removing the React boundary leaves ordinary browser runtime/manual semantics intact.

## Alternatives considered

- **Disable global runtime capture:** rejected because it loses unrelated application errors and violates the owner direction.
- **Boundary-only `WeakSet`/object identity:** rejected by the observed runtime-first and three-distinct-object cases.
- **Message/time or source-only suppression:** rejected because unrelated common failures would be merged.
- **Permanent object/report markers:** rejected because the same object can be thrown again after reset or a later occurrence.
- **Generic dedup of all errors/manual calls:** rejected as unneeded and prone to false suppression.
- **Document duplicates without browser coordination:** rejected for WS-2B; the adapter must solve the observed default-mode behavior without weakening global capture.
