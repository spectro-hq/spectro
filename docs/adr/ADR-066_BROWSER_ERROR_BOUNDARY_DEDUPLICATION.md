# ADR-066: Browser error-boundary deduplication

- Status: proposed pending independent technical APPROVE; the approved revision becomes accepted and effective upon merge
- Date: 2026-12-22
- Owner direction: design browser-side coordination with privacy/false-suppression review; never disable global errors as the solution
- Related: [ADR-064](./ADR-064_REACT_ADAPTER.md), [ADR-065](./ADR-065_REACT_COMPONENT_STACK.md)

Owner direction approval alone does not activate this decision. Independent technical APPROVE followed by merge of that approved revision is the acceptance transition; no further status-only edit is required after that merge. No runtime implementation is included in this documentation change.

## Context and reproduced evidence

ADR-037 enables capture-phase global runtime error observation by default. React 18 development can rethrow a boundary-caught error globally before `componentDidCatch`, producing both `runtime_error` and `manual_error`. The React adapter cannot patch React or global listeners and must not suppress unrelated errors.

A Chrome StrictMode diagnostic built actual React 18.2.0, 18.3.1, and 19.3.1 development/production fixtures with both shared and per-render fresh errors. It recorded observation order, weak object identities, raw stacks, and monotonic timestamps. The raw stacks were then passed through the built browser SDK's actual `parseBrowserStack()` normalizer and compared as complete structured frame objects, including sanitized filename, function, line, column, and `inApp`.

| React / mode                      | Fresh `Error` each render                        | Shared `Error` object                 |
| --------------------------------- | ------------------------------------------------ | ------------------------------------- |
| 18.2 development                  | global, global, boundary; three distinct objects | global, global, boundary; same object |
| 18.3 development                  | global, global, boundary; three distinct objects | global, global, boundary; same object |
| 18.2/18.3 production              | boundary only                                    | boundary only                         |
| 19.3.1 development and production | boundary only                                    | boundary only                         |

The normalized evidence disproves both identity-only and universal full-stack matching for the fresh-error path:

- Shared-error React 18 development produced one unique normalized full stack across all three observations.
- Fresh-error React 18.2/18.3 development produced two unique normalized full stacks; the first global/boundary difference was frame 4. The two global stacks were exactly equal to each other.
- Both globals had the same first four frames as the boundary: application throw frame, `renderWithHooks`, `mountIndeterminateComponent`, and `beginWork`.
- Global frames 4–7 were `HTMLUnknownElement.callCallback2`, `Object.invokeGuardedCallbackDev`, `invokeGuardedCallback`, and `beginWork$1`. Boundary frame 4 was `beginWork$1` at the same sanitized filename but a different line/column.
- Global frames 8–9 exactly equaled boundary frames 5–6: `performUnitOfWork` and `workLoopSync`, including locations. The boundary's additional tail was `renderRootSync`, `recoverFromConcurrentError`, and `performConcurrentWorkOnRoot`, consistent with the V8 stack-depth limit.
- First-global to boundary elapsed time was approximately 2.6 ms for React 18.2.0 and 2.5 ms for 18.3.1 in this fixture.

This is evidence for one narrow recognized shape, not a claim that all frameworks, browsers, minifiers, or React versions emit it. Unknown shapes must preserve duplicates. Repository acceptance must reproduce the methodology with version-controlled fixtures; diagnostic raw stacks are not production telemetry or coordinator state.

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
- bounded normalized comparison frames and sequence/time metadata.

It never contains the raw `Error`, `ErrorEvent`, rejection/event object, raw stack string, DOM node, props/state, React component-stack string, API key, or arbitrary thrown object. A `WeakMap<object, number>` may assign identity tokens without retaining thrown objects. Context contains only already normalized session/page/user allowlisted fields and is cloned so later route/identity changes cannot rebind the event.

The normal core capture path still runs when an entry is released. Built-in privacy, initial validation, `beforeSend`, returned-event re-scrub/validation, sampling, queue, outbox, and transport are not bypassed. Coordinator failures report through `onError` without raw values and fail open by releasing pending candidates.

### Bounded identity, time, capacity, and deadlines

Each client has an independent coordinator and monotonically increasing observation sequence. Use an injected monotonic clock and timers.

- A coordination epoch starts with the first pending/boundary record and schedules a zero-delay macrotask close. Every record also has a **25 ms maximum matching age**.
- Matching and suppression must read the monotonic clock and reject an expired record at the moment of the operation. A timer callback is only a scheduled release mechanism: JavaScript timers can run late, so neither epoch close nor release is guaranteed to execute at the requested wall-clock instant.
- An expired entry is released normally when its late callback or the next coordinator/flush operation runs. It cannot be resurrected for a match. Event-loop blocking may therefore delay emission beyond 25 ms, but must never extend the matching window.
- Keep at most **8 pending runtime candidates** and **128 KiB** of their serialized bounded candidates per client. Capacity pressure releases the oldest candidate through normal capture; it never drops it to make room.
- Keep at most **8 recent accepted-boundary records**. Evicting or expiring one only disables future suppression; it never drops a runtime event.
- Identity tokens and records are valid only within the same client/isolation generation, session ID, page ID, coordination epoch, and matching age. No cross-client, cross-page, cross-session, or persistent dedup exists.

### Safe matching paths

Evaluate the following paths in order. Fingerprint hints and component summaries neither establish nor veto a match; they cannot rescue a failed stack/identity match and do not block an otherwise valid match.

1. **Exact object identity.** For object values, equal per-client weak identity tokens can match within the common context/epoch/age limits. This path does not permanently mark an object as reported.
2. **Exact full normalized stack.** Distinct objects can match only with equal normalized error name, equal normalized message, and equal complete sanitized parsed stack arrays containing at least one frame. Every frame property and array length must match. Message-only, name-only, time-only, source-only, prefix-only, component-name, or fingerprint-hint matching is forbidden.
3. **React 18 guarded-replay exception.** Only when the first two paths fail, the precise runtime-first exception below may match. It is not a general prefix/suffix comparison and is never used for boundary-first suppression.

Missing stacks cannot structurally match. If more than one active accepted-boundary record matches a runtime observation, the result is ambiguous and the runtime must be emitted rather than assigned to an arbitrary record.

### Narrow guarded-replay exception

This exception requires one accepted, explicitly marked boundary capture and **exactly two contiguous pending runtime candidates**. The pending suffix must contain only this pair; a third adjacent candidate with the same normalized name/message/stack makes the shape ambiguous and disables this exception. The two globals' complete normalized stacks must be exactly equal to each other, and all three errors must have equal normalized name and message.

Let the identical global stack be `G` and the boundary stack be `B`. Both arrays must have exactly 10 frames. Frame equality below means all parsed properties, including sanitized filename, function, line, column, and `inApp`, unless explicitly stated otherwise:

| Frames                | Required normalized evidence                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `G[0]` / `B[0]`       | Exact equality; this is the application throw frame and may have any valid function name                                                         |
| `G[1..3]` / `B[1..3]` | Exact equality, with functions exactly `renderWithHooks`, `mountIndeterminateComponent`, `beginWork`                                             |
| `G[4..6]`             | Functions exactly `HTMLUnknownElement.callCallback2`, `Object.invokeGuardedCallbackDev`, `invokeGuardedCallback`                                 |
| `G[7]` / `B[4]`       | Function exactly `beginWork$1`; equal nonempty sanitized filename and equal `inApp`; line/column may differ and are the only allowed differences |
| `G[8]` / `B[5]`       | Exact equality, with function exactly `performUnitOfWork`                                                                                        |
| `G[9]` / `B[6]`       | Exact equality, with function exactly `workLoopSync`                                                                                             |
| `B[7..9]`             | Functions exactly `renderRootSync`, `recoverFromConcurrentError`, `performConcurrentWorkOnRoot`                                                  |

All other array lengths, missing frames, reordered/renamed/minified functions, arbitrary common prefixes, additional adjacent globals, or mismatched anchors fail open. The coordinator performs local string/frame comparisons only: it adds no React dependency, reads no React internals, and retains no raw stack. The recognized signature is an implementation correlation heuristic with a demonstrated residual false-suppression risk, not proof of semantic identity.

### Runtime-first ordering and shared suppression budget

1. A runtime observation enters the bounded post-privacy pending queue instead of reaching core capture immediately.
2. An explicitly marked boundary capture is immediately normalized and sent through normal core capture.
3. Only if that manual capture returns an accepted event ID may it suppress pending runtime entries. Use exact identity/full-stack matching on the contiguous matching suffix or the guarded-replay exception above. A nonmatching entry breaks the generic suffix.
4. Each accepted boundary occurrence has **one shared budget of at most two suppressed runtime observations across runtime-first and boundary-first phases**. It is not two per phase. The guarded exception requires a fresh budget and consumes both slots; no later runtime can be suppressed by that boundary record.
5. Release every nonmatching or over-budget pending candidate normally and in observation order. Suppressed entries never reach `beforeSend`, sampling, queue, or outbox.
6. If manual capture is dropped by `beforeSend`, fails validation, throws, is sampled out, or has no active client, create no boundary record and release all pending runtime candidates normally. Losing the manual event must not cause total error loss.

At epoch close, deadline processing, or the next late operation, every unmatched/expired runtime candidate is released in observation order. Runtime duplicates without an accepted marked boundary are all preserved; this is not general global-error deduplication.

### Boundary-first ordering

An accepted marked boundary capture leaves a bounded record containing its pre-hook normalized comparison data, optional weak identity token, context/epoch/expiry metadata, and the shared suppression count. A later runtime may use only exact identity or exact full-stack matching and the remaining shared budget. The guarded-replay exception is forbidden in this ordering because its required evidence is a pair of already pending identical globals followed by the boundary.

If the manual capture was not accepted, no record exists and later runtime observations follow the normal pending/release path. Multiple active record matches are ambiguous and fail open. Boundary records never suppress ordinary manual calls, promise/resource events, or observations in another context/epoch. Multiple marked boundary calls are separate manual events; the React boundary's local occurrence guard, not browser manual/manual dedup, prevents repeated local reporting.

### False-suppression limits and support boundary

The explicit boundary hint, same epoch/context, bounded age, contiguous pair/suffix, exact normalized evidence, ambiguity denial, and shared two-event cap make matching deliberately narrow. They cannot prove semantic identity in every contrived case. Two unrelated marked-boundary/runtime occurrences with identical full normalized stacks, reused object identity, or an exactly reproduced guarded-replay signature could still be indistinguishable from browser-visible data. This residual risk is accepted only inside those explicit bounded paths; any missing or conflicting evidence emits the events.

Reusing the same object after epoch expiry, route/session/identity reset, or client reinitialization is a new occurrence and must be captured. No permanent “already reported” object marker is allowed. A React reset/remount starts a new local boundary occurrence and its manual event is never suppressed; after reset plus a new epoch/context, old browser records cannot coordinate with it.

Single-event behavior is claimed only for exact identity/full-stack matches and the recognized guarded-replay fixture. Unknown, minified, stackless, truncated, or otherwise different React development stacks deliberately retain duplicate runtime/manual events. Documentation must not turn the supported React version range into a blanket single-event promise.

### `beforeSend`, sampling, and return semantics

The marked manual capture executes `beforeSend` and sampling once. A pending runtime that survives coordination executes its own hook and sampling only when released; a suppressed duplicate executes neither. Matching uses bounded pre-hook normalized data, so user mutations cannot alter correlation.

Only an accepted manual event creates suppression authority. `beforeSend: () => null`, callback exceptions/invalid mutations, and error sampling drops all fail open to runtime candidates. Hook drops are intentional and are not reported as delivery failures.

Automatic runtime capture has no public event ID to return. Marked and ordinary manual `captureException()` retain their synchronous return contract: the manual event's accepted ID or `undefined`; coordination never defers manual capture.

### Page, session, reset, flush, unload, and teardown

- Pending candidates retain observation-time timestamp and sanitized context. They are never rebound to a later route, session, or identity.
- Before `notifyRouteChange()`, automatic session rotation, `resetUser()`, or lifecycle reset commits a new context, synchronously release old-context pending candidates and clear old boundary records. New-context errors cannot match them.
- Ordinary non-keepalive `flush()` awaits the existing entries' scheduled epoch/deadline release before draining the normal queue. Because JavaScript timers can run late, this wait has no strict wall-clock upper bound; flush must not extend matching ages or add another fixed delay. The existing 100 ms urgent coalescing target is longer than the normal 25 ms matching age but is likewise subject to event-loop scheduling.
- `flush({ keepalive: true })`, document-hidden, and `pagehide` cannot wait. Synchronously release all pending candidates, clear coordination records, and immediately perform the existing bounded best-effort flush. Prefer a possible later duplicate over losing the original at unload.
- `destroy()` synchronously releases pending candidates into the normal core path, clears all records/timers/weak identity state, and removes listeners. Consistent with ADR-048 it does not implicitly perform network I/O; callers should flush before destruction when delivery is required. Subsequent public capture remains a no-op on the destroyed client.
- Reset/navigation/forced flush release is not permanent suppression. A later old-context boundary cannot match cleared records; any resulting duplicate is preferable to dropping an unrelated error.

## Acceptance tests

### Reproducible normalized-stack fixture

Before testing suppression, the version-controlled React fixture must repeat the diagnostic methodology: build real development/production React bundles, serve them to Chrome, collect global/boundary raw stacks only as test diagnostics, and run those strings through the actual built `parseBrowserStack()`. Assert object order/identity and complete normalized frames. The React 18 fresh development control must prove two identical 10-frame globals, the exact guarded/anchor/tail signature above, and the different `beginWork$1` locations. A function-name-only check is insufficient.

### Narrow coordinator tests with injected order, clock, and hooks

1. Shared identity: two globals then one accepted boundary produce one `manual_error`, no `runtime_error`; global listening remains enabled.
2. Exact full-stack distinct objects match in runtime-first and boundary-first order. Different fingerprint/component hints neither veto nor create these matches and cannot rescue a stack mismatch.
3. The exact guarded-replay fixture with three distinct objects produces one accepted manual event. Confirm `G[7]`/`B[4]` locations differ while every required surrounding frame matches.
4. Guarded negative controls all emit: one or three globals; nonidentical globals; any first-four/anchor/tail mismatch; changed guarded function order/name; wrong array length; missing filename; minified functions; arbitrary shared prefix; expired pair; and the same shape in boundary-first order.
5. Multiple matching active boundary records are ambiguous and emit. The two-suppression budget is shared across both orderings, including no further suppression after a guarded pair consumes both slots.
6. Same message/name/time with missing/different stacks or source-only data does not match. Stackless distinct objects, unrelated runtime/rejection/resource events, and ordinary or repeated marked manual calls are preserved.
7. Different clients, isolation generations, sessions, pages, epochs, and routes never match. Reused objects after expiry/reset/remount and genuinely new post-reset errors are captured.
8. Manual `beforeSend` null/exception/invalid return, post-hook validation failure, and sampling drop release pending runtime candidates. Each surviving candidate invokes `beforeSend` once; suppressed candidates invoke it zero times.
9. Fake-clock tests advance time without running the timer: an exact match after 25 ms is rejected, and a late timer/next operation releases rather than matches. A late flush may complete after 25 ms without extending the window.
10. Keepalive/hidden/pagehide release immediately; destroy releases/clears without an implicit send; reset/route release old-context candidates before context changes.
11. Queue/tombstone overflow and coordinator failures fail open. Privacy canaries prove no raw error/event/stack/component string, props/state, DOM data, credentials, or unallowlisted context enters pending snapshots, outbox, logs, or hook hints.

### Real React/browser vertical matrix

Run actual React **18.2.0, 18.3.1, and 19.3.1** development and production bundles in Chrome, with StrictMode and both fresh/shared errors. First assert the control ordering and normalized stack evidence. Then enable coordination and require exactly one boundary `manual_error` with no matching `runtime_error` for the recognized fresh React 18 development shape and all other exact-match/control modes. Include an unrelated global runtime failure and prove it is still captured; no test may set `captureRuntimeErrors: false` as the passing mechanism.

Add forced runtime-first and boundary-first real-boundary fixtures, explicit reset/remount, nested boundaries, rapid route transitions, identity reset, normal/urgent/keepalive flush, hidden/pagehide, late-timer, and destroy cases. Inspect accepted envelopes rather than only SDK spies. Unknown/minified/stackless/truncated shapes are explicit fail-open controls and may retain duplicates; they are not silently added to the single-event claim.

## Compatibility, rollout, and rollback

The change is additive to browser options/types and has no Event Protocol, ingestion, processor, storage, API, or MCP change. It requires an aligned `@spectro/browser` and `@spectro/react` release because older browser declarations do not contain the capture hint/coordination option.

Implement normalized-stack fixture tests first, then coordinator unit tests, core/browser delivery integration, the real React matrix, and packed-consumer acceptance. Deploying the SDK requires no server deployment. Existing unmarked integrations retain events; runtime observations normally wait for the 25 ms matching window, but event-loop blocking can delay release beyond that target and matching remains expired.

Rollback sets `deduplicateErrorBoundaries: false` or publishes a corrected immutable browser/React version. This restores prior duplicate behavior without disabling global error capture and without data/server migration. Removing the React boundary leaves ordinary browser runtime/manual semantics intact.

## Alternatives considered

- **Disable global runtime capture:** rejected because it loses unrelated application errors and violates owner direction.
- **Boundary-only `WeakSet`/object identity:** rejected by runtime-first and three-distinct-object evidence.
- **Universal full-stack equality:** rejected as incomplete for the reproduced React 18 guarded-replay path.
- **Arbitrary prefix/suffix, message/time, or source-only suppression:** rejected because unrelated common failures would be merged.
- **Broad guarded-frame stripping:** rejected; only the exact 10-frame indexed signature with identical global pair and surrounding anchors is permitted.
- **Permanent object/report markers:** rejected because the same object can be thrown again after reset or a later occurrence.
- **Generic dedup of all errors/manual calls:** rejected as unneeded and prone to false suppression.
