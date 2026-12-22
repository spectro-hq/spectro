# ADR-065: Bounded React component summaries in error events

- Status: proposed pending independent technical APPROVE; the approved revision becomes accepted and effective upon merge
- Date: 2026-12-22
- Owner direction: component summaries use a separate protocol ADR, approved with the PR #31 recommendations on 2026-12-22
- Related: [ADR-064](./ADR-064_REACT_ADAPTER.md), [ADR-066](./ADR-066_BROWSER_ERROR_BOUNDARY_DEDUPLICATION.md)

Owner approval settles the direction, not this field-level technical design. Independent technical APPROVE followed by merge of the approved revision makes this ADR accepted and effective without a later status-only edit. Until that transition, no schema, public type, producer, consumer, or release implementation is authorized by it.

## Context

React supplies `errorInfo.componentStack` to `componentDidCatch`, but Spectro's strict error V1 schema has no carrier for it. The string can contain source URLs, line/column data, host elements, minified names, and dynamically assigned `displayName` values. An identifier-shaped string can still contain user data; a regex alone is not a privacy boundary.

The adapter needs useful component context without transporting the raw string, props, state, DOM content, or arbitrary objects. ADR-013 and ADR-037 also require final server-owned fingerprinting to remain stable. Existing error payloads flow through strict ingestion, server processing and symbolication, ClickHouse `payload_json`, Product API event validation, generic Console payload/schema views, and SDK `beforeSend` revalidation.

## Decision

### Protocol carrier and limits

Add one optional field to the existing error payload schema and synchronized `ErrorPayload` TypeScript type:

```json
"componentStack": {
  "type": "array",
  "minItems": 1,
  "maxItems": 16,
  "items": {
    "type": "string",
    "minLength": 1,
    "maxLength": 48,
    "pattern": "^[A-Za-z_$][A-Za-z0-9_$.-]{0,47}$"
  }
}
```

```ts
interface ErrorPayload {
  // Existing fields remain unchanged.
  componentStack?: string[];
}
```

This is an ordered, partial component summary from the throwing child toward its ancestors, not a source stack. It contains no locations, URLs, file names, line/column numbers, spaces, markup, control characters, props, state, or display text. Duplicate names are allowed because repeated components can be meaningful; no uniqueness requirement is imposed.

The ASCII-only limits bound the array's JSON representation to at most 817 bytes, including brackets, quotes, and commas. The containing event remains subject to the existing 64 KiB limit and envelope limits. `additionalProperties: false` remains unchanged, and unknown error fields still fail strict validation.

The field is additive to **error event V1**. Envelope and event version numbers do not change. Existing events without the field remain valid. Browser automatic runtime/promise/resource capture does not synthesize it; the initial producer is marked manual error-boundary capture.

### Trusted extraction and fail-closed producer behavior

`SpectroErrorBoundary` accepts `componentAllowlist?: readonly string[]`, defaulting to an empty list. Applications must populate it with static, code-controlled component identifiers. The adapter does not infer trust from TypeScript names, minified names, `displayName`, or the regex.

A pure extractor may read only React's supplied string and the explicit allowlist:

1. Inspect at most the first 16,384 UTF-16 code units, without logging or retaining the input.
2. Recognize only React `at <Component>` line prefixes. Extract the identifier token and discard the rest of each line without parsing or retaining its location.
3. Keep only tokens that both satisfy the protocol pattern and exactly match an allowlist entry. Unknown host elements, dynamic names, malformed lines, and all other content are omitted.
4. Preserve relative order, stop at 16 names and the 48-character name limit, and omit `componentStack` entirely if no trusted name remains or extraction fails.

The result is explicitly partial and must not be presented as a complete render tree. Applications must never place user/content data in component `displayName`; allowlisting reduces exposure but is not general secret detection.

The React adapter performs this extraction. The browser SDK independently intersects the supplied names with the supplied allowlist before capture, providing defense in depth and preventing a missing allowlist from producing a summary.

### Browser carrier and public types

Add a public browser-only input type and an additive capture option:

```ts
interface ComponentSummaryInput {
  readonly names: readonly string[];
  readonly allowlist: readonly string[];
}

interface CaptureExceptionOptions {
  handled?: boolean;
  fingerprint?: string[];
  errorBoundary?: boolean; // ADR-066 coordination metadata; never serialized
  componentSummary?: ComponentSummaryInput;
}
```

`componentSummary` is not a protocol field. The browser reads only `names` and `allowlist`, keeps exact allowlisted names that satisfy every protocol bound, and emits the resulting array as `payload.componentStack`. Missing/empty allowlists, invalid input, hostile getters, or an empty intersection produce no component field. The allowlist itself is never added to the event, logs, hints, context, or fingerprint.

`@spectro/browser` re-exports the public capture input type; `@spectro/protocol` owns only the wire `ErrorPayload` type and schema. `@spectro/react` imports these public surfaces and never imports schema files or private error normalizers.

### `beforeSend` and privacy containment

Initial component normalization happens before the candidate enters the core pipeline. Existing privacy normalization, `beforeSend`, returned-event scrubbing, strict schema validation, size checks, deterministic sampling, queueing, and delivery remain in their documented order.

`beforeSend` may remove `componentStack` to reduce data. It may not add it when absent or change, reorder, or replace an existing summary. Such a returned mutation is invalid, reports through `onError`, and drops the candidate rather than allowing the hook to bypass the producer allowlist. A returned event that merely retains the identical summary is scrubbed and validated normally. No raw component-stack string, props, state, thrown object, DOM node, or allowlist is exposed in hook hints.

### Fingerprint and processing isolation

`componentStack` is diagnostic context only. Both error fingerprint V1 and symbolicated fingerprint V2 must produce byte-identical results for otherwise identical payloads with the field absent, present, or containing different valid names. It must not become a fingerprint hint, grouping frame, symbolicated frame, alert dimension, release dimension, or query filter.

The processor and symbolicator preserve the bounded field in `payload_json` without interpreting it. Existing issue identity, symbolication offsets, regression behavior, and alert evaluation remain unchanged.

## Fixtures and verification

Add valid and invalid fixtures at the protocol boundary and real vertical tests across SDK, ingestion, processor, storage, and Product API consumers.

### Valid cases

- Field absent; one name; maximum 16 names; 48-character identifiers; `_`, `$`, dots, dashes, and repeated names.
- A full manual boundary event survives ingestion, processing, ClickHouse JSON storage, API validation, and serialization with names/order intact.
- Old error V1 fixtures and envelopes remain valid without migration.

### Invalid cases

- Empty array; more than 16 names; empty or 49-character names; non-string/null/object/array items.
- Whitespace, slashes, colons, parentheses, `@`, URLs, paths, source locations, markup, Unicode/control characters, and additional object-shaped summaries.
- Unknown sibling error properties and an otherwise valid event exceeding 64 KiB. Strict ingestion rejects the complete envelope atomically with the existing stable error contract.

### Privacy and failure cases

- Default/empty/missing allowlist sends no field. Dynamic `displayName` canaries, unallowlisted valid identifiers, props/state/text/input values, raw stack locations, and allowlist-only secrets never appear in events, transport, IndexedDB, or logs.
- Partial allowlisting emits only exact trusted names; malformed React lines and getter/parse failures fail closed without disabling error capture or fallback rendering.
- `beforeSend` deletion succeeds; addition/mutation fails closed; callback exceptions and post-hook oversize/invalid results follow ADR-060.
- Fingerprint V1/V2 equality tests prove no grouping change. Runtime, promise, resource, network, performance, interaction, and custom events are unaffected.

Dedicated Console presentation, new query dimensions, alert rules, and MCP tool/output changes are outside this ADR. Compatibility tests still cover the existing generic API and protocol-catalog paths so they do not reject the additive field.

## Compatibility and rollout

Rollout is server-first because a new producer event sent to an old strict ingestion deployment would reject its entire envelope:

1. **Contract:** after independent ADR acceptance, update the original JSON Schema, synchronized protocol types, fixtures, browser/core sanitization, and public documentation together. Regenerate/build the existing schema registry from original sources; do not create a second handwritten model.
2. **Compatible consumers:** deploy ingestion, processor, symbolication, and Product API builds using the updated protocol before any producer emits the field. Verify processor JSON preservation, fingerprint isolation, API stored-event validation, live/event/session queries, and generic Console schema/payload handling. No ClickHouse column or migration is added.
3. **Staging:** replay old fixtures and submit new valid/invalid envelopes against operator staging. Prove old SDK traffic, new SDK traffic, atomic rejection, processing, storage, and API reads coexist. Use a non-production project/key and no private canary values.
4. **Producers:** only after compatible server deployment and staging evidence, release aligned browser/React artifacts and enable application allowlists deliberately. Older browser SDKs may continue sending events without the field.
5. **Other consumers:** existing aggregate/alert/release queries ignore the field. Platform-specific visualization and MCP exposure remain unclaimed and require separate scoped work if desired.

Package semantic versions and protocol event versions remain independent. No negotiated feature flag is added; deployment ordering is the compatibility mechanism.

## Rollback

Producer rollback removes the React allowlist or upgrades no further than a non-emitting SDK; error capture continues without `componentStack`. Keep updated ingestion/processor/API readers deployed so historical events containing the field remain valid and queryable. Do not roll validators back to a schema that rejects already stored events.

No historical rewrite, ClickHouse migration, fingerprint migration, or issue regrouping is required. If the field itself is faulty, stop emission and publish a corrected immutable SDK version. Removing a field from future events does not delete it from previously accepted event JSON.

## Alternatives considered

- **Raw `componentStack` string:** rejected because it contains locations and arbitrary dynamic text with weak bounds.
- **Synthetic JavaScript stack frames:** rejected because it corrupts source/symbolication semantics.
- **Message, name, tags, custom events, or fingerprint hints:** rejected because each changes unrelated semantics, duplicates signals, or changes issue grouping.
- **Regex-only sanitization:** rejected because dynamic `displayName` can be identifier-shaped private content.
- **Always-on component collection:** rejected; an explicit trusted allowlist with an empty default is the privacy boundary.
- **New event/envelope version:** unnecessary for an optional bounded field, provided server-first rollout is enforced.
