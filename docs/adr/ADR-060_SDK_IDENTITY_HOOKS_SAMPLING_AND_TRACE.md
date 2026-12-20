# ADR-060: Browser SDK identity, beforeSend, sampling, and W3C traceparent

Status: accepted  
Date: 2026-12-20  
Accepted: 2026-12-20 (Owner approval of PR #24 and Epic #14; D1–D6 approved as Option A)

## Context

`SPECTRO_SYSTEM_DESIGN_V1.md` defines the target client pipeline as `Instrumentation -> Capture -> Context -> Privacy -> beforeSend -> Sampling -> Queue -> Batch -> Transport`. The current core pipeline performs capture, context, normalization, validation, and queueing, but has no public identity methods, post-privacy event hook, or sampling stage.

`common.schema.json` already defines `context.user` with required `anonymousId`, optional `id` and bounded `traits`, and reserves `context.trace`. ADR-012 requires anonymous and identified users without repeated unbounded traits; ADR-014 requires privacy before sampling and transport; ADR-019 reserves tracing without OpenTelemetry coupling; ADR-039 keeps Resource Timing opt-in until production sampling exists.

The SDK needs these production controls without weakening best-effort capture, tab-scoped lifecycle semantics, or the existing urgent-delivery policy. This decision implements those established boundaries rather than replacing them.

## Decision

### Identity and logout isolation

- Generate a high-entropy, bounded, non-PII `anonymousId` and attach `context.user` to captured events. Store it in `sessionStorage` by default, scoped to project and environment. A configurable persistence scope may be offered without introducing cross-site tracking cookies or third-party identity sharing.
- Expose `identify(userId, traits?)` and `resetUser()` on the browser client and singleton public surface. Validate and bound `userId`; failures follow the existing `onError` containment rule.
- Scrub traits through `normalizeProperties`, enforce the existing JSON depth/key/count/string limits, and add an aggregate trait-byte ceiling below the event limit. Sensitive-key filtering is not permission to collect secrets under misleading keys; documentation must tell applications to minimize identity data.
- Emit an explicit `user_identified` custom signal when identification or its full trait snapshot changes. That signal carries the normalized full traits once. Routine events attach only `anonymousId` and `id`, plus an explicitly configured minimal trait allowlist if the application requests one. Never copy the full trait object into every event.
- `resetUser()` clears `id` and traits, rotates `anonymousId`, and starts a new telemetry session boundary through the ADR-036 lifecycle owner. It must not merge pre-logout and post-logout users on a shared browser. The page lifecycle may continue or start a new page ID as required by the lifecycle implementation, but no raw logout payload is emitted.

### Post-privacy `beforeSend`

- Add optional `beforeSend(event, hint)` to the core pipeline in the documented position: after built-in context construction and privacy normalization, before sampling and queueing.
- The callback receives a cloned candidate event and a bounded, non-sensitive hint containing capture metadata only. It never receives the browser write key, raw cookies/headers/bodies, DOM nodes, request objects, or arbitrary thrown objects by default.
- Returning `null` intentionally drops the event; returning an event accepts a bounded mutation. The callback result type is `SpectroEvent | null`. `undefined`, other value types, and implicit mutation of the original candidate are invalid.
- Every returned event is treated as untrusted. Re-run sensitive-key scrubbing on custom properties, traits, tags, and other normalized JSON namespaces, then run `validateEvent()` and the 64 KiB `MAX_EVENT_BYTES` check before sampling. Envelope and event identity/version invariants cannot be relaxed by the hook.
- Catch callback exceptions and invalid mutations, report them through `onError`, and drop the candidate rather than sending either an unreviewed mutation or an implicit fallback. No exception escapes into the host application.
- Re-scrubbing is key-based and schema-based, not arbitrary secret detection. Applications remain responsible for not placing credentials or private content in allowed fields.

### Deterministic, priority-aware sampling

- Add `sampleRate` and `errorSampleRate`, both defaulting to `1.0`, plus explicit category rates for `performance`, `network`, `resourceTiming`, `interactions`, and `custom`. Validate rates as finite values from 0 through 1; invalid options report through `onError` and do not crash initialization.
- Make decisions deterministically from a session-seeded hash and event category so a sampled session retains a coherent category timeline and retries cannot change the decision. Lifecycle and error evidence needed to interpret a retained category are not silently subjected to an unrelated custom-event rate.
- Unhandled errors default to `errorSampleRate = 1.0`. Urgent HTTP 408 and 5xx network failures also default to retention at `1.0` and bypass the routine `network` and global `sampleRate` buckets. Any future option to reduce these urgent classes requires a separate explicit setting and documentation; routine volume controls must not disable them accidentally.
- Sampling happens only after privacy and `beforeSend`, and before queue/persistence. Dropped events do not enter memory queues, IndexedDB, or transport. Existing queue priority and urgent delivery remain independent metadata under ADR-049; sampling does not add protocol severity.
- Once category sampling and measured defaults exist, `captureResourceTiming` may remain opt-in while becoming safe to enable under its own `resourceTiming` rate. Enabling the flag without a rate change does not silently change the default rate from `1.0`; production guidance must recommend an explicit measured rate for high-volume applications.

### Opt-in W3C trace propagation

- Add `tracePropagationTargets`, disabled by default. When enabled with no explicit list, apply only to same-origin HTTP(S) requests. An explicit allowlist can add narrowly matched trusted origins or URL patterns; there is no wildcard-all third-party default.
- For each eligible Fetch or XMLHttpRequest operation, generate W3C Trace Context identifiers and inject `traceparent` in the form `00-<32-hex-trace-id>-<16-hex-span-id>-<2-hex-flags>`. Populate the corresponding network event's existing `context.trace` with `traceId`, `spanId`, and optional `parentSpanId` using the same identifiers.
- Do not inject into Spectro's own ingestion request, non-HTTP schemes, or disallowed third-party requests. Do not alter credentials mode. Document that adding a non-safelisted header can cause CORS preflight and that the destination must accept it; propagation failures follow existing network capture behavior and never crash the host page.
- Use browser/platform cryptographic randomness and small local formatting code. Add no `@opentelemetry/*` dependency, span processor, OTLP exporter, or backend tracing engine.

## Alternatives considered

### Copy full traits into every event

Rejected under ADR-012 and Invariant 11. It increases payload size and privacy exposure and makes later trait correction difficult. A one-time identification signal plus minimal context preserves the relationship without unbounded duplication.

### Run `beforeSend` before privacy normalization

Rejected because it exposes raw sensitive values to userland callbacks and makes every integration responsible for reproducing Spectro's privacy controls. Post-privacy execution plus full revalidation contains both the default input and returned mutations.

### Use independent random sampling for every event

Rejected as the default because it fragments session evidence and can change on retry. Session-seeded category decisions provide repeatable, coherent slices while urgent failures retain high-signal defaults.

### Adopt an OpenTelemetry browser SDK now

Rejected under ADR-019 and Invariant 21. W3C header formatting and `context.trace` correlation provide the confirmed interoperability need without a new runtime and storage model.

### Propagate trace headers to every request

Rejected because arbitrary cross-origin headers can leak correlation identifiers and break CORS. Same-origin default and explicit trusted targets bound the behavior.

## Compatibility and consequences

- Existing `context.user` and `context.trace` schemas are reused; the common envelope and event versions do not change. `user_identified` uses the existing custom-event path and valid/invalid fixtures must cover its documented shape at the SDK boundary.
- New methods and options are additive. Defaults preserve capture and delivery rates, leave `beforeSend` absent, and disable trace propagation. Adding `anonymousId` is additive valid context but consumers must tolerate its presence on existing event types.
- `resetUser()` changes telemetry identity/session continuity deliberately. It does not log out a Console user or mutate organization membership.
- Sampling reduces best-effort telemetry by configuration; it must be visible in integration documentation and must not be represented as server-side loss or a delivery failure.
- Trace correlation does not make Spectro a distributed-tracing backend. An OTLP bridge remains outside this decision.

## Migration and rollback

1. Add identity storage and lifecycle integration with tests for first use, reload, login trait updates, shared-browser logout, storage failure, and project/environment isolation.
2. Insert `beforeSend` and post-hook revalidation into core with valid/invalid mutation, null-drop, sensitive-key, size, exception, and `onError` tests. Then add deterministic sampling and urgent-priority tests before recommending production Resource Timing rates.
3. Add opt-in network trace propagation with Fetch/XHR parity, same-origin/allowlist denial, header/event correlation, ingestion exclusion, and CORS integration coverage.
4. Release the additive SDK APIs with updated public types and documentation. Rollback disables hooks, non-default category sampling, and trace propagation through configuration; removing identity methods can restore anonymous-only behavior only after consumers stop calling them. No server schema or historical-event migration is required.

## References

- [ADR-011, ADR-012, ADR-014, ADR-019, and ADR-039](./SPECTRO_ADR_V1.md)
- [ADR-036: Browser session and page lifecycle](./ADR-036_BROWSER_SESSION_PAGE_LIFECYCLE.md)
- [ADR-039: Browser network capture V1](./ADR-039_BROWSER_NETWORK_CAPTURE.md)
- [ADR-049: Browser delivery priority and recovery](./ADR-049_BROWSER_DELIVERY_PRIORITY_AND_RECOVERY.md)
- [W3C Trace Context](https://www.w3.org/TR/trace-context/)
