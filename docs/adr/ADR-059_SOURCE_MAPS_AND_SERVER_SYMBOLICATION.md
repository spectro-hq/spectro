# ADR-059: Release artifacts, source maps, and server-side symbolication

Status: accepted  
Date: 2026-12-20  
Accepted: 2026-12-20 (Owner approval of PR #24 and Epic #14; D1–D6 approved as Option A)

## Context

ADR-013 and ADR-037 assign final error normalization and fingerprinting to server-side processing. The current `createErrorFingerprint()` in `services/processor/src/fingerprint.ts` groups on normalized error name, message, and up to five minified `filename`/`function` pairs. The browser SDK correctly sends bounded structured frames without raw arbitrary objects, but production bundles commonly obscure exactly those source locations.

`SPECTRO_SYSTEM_DESIGN_V1.md` assigns releases and source maps to the PostgreSQL control plane. No upload, artifact metadata, symbolication, or original-frame representation currently exists. The solution must make production stacks useful without weakening payload bounds, introducing public source-map fetches, blocking processing indefinitely, or silently changing historical issue groups.

This decision extends ADR-013, ADR-017, ADR-035, and ADR-037 and consumes the `releases:write` credential defined by ADR-058.

## Decision

### Release, two-phase upload, and artifact finalization

- Authenticate CI registration and upload through the Product API with a `releases:write` machine token under ADR-058. Browser write keys and Console cookies cannot upload artifacts.
- Register artifacts under immutable `(project_id, release_version)` ownership. Environment allowlists on the token still apply where artifact upload is environment-scoped; an artifact's release identity does not come from untrusted event context alone.
- Associate each source map with a standard Source Map `debugId` when the emitted artifact contains one, including ECMA-426/TC39 Debug ID metadata. Otherwise use a normalized `(release_version, artifact_path)` fallback. Reject ambiguous, traversal-containing, oversized, or conflicting paths and duplicate debug IDs.
- Use two upload phases. In the staging phase, write the compressed `.map` to an `ArtifactBlobStore` staging key and complete checksum verification, bounded decompression, Source Map v3 structure validation, compressed/uncompressed byte limits, source-count limits, mapping-token limits, and quota prechecks. **No PostgreSQL transaction is open during streaming, blob I/O, decompression, or validation.**
- In the finalization phase, use a short PostgreSQL transaction to insert or finalize `releases` / `release_artifacts` metadata and atomically mark the artifact `eligible`. The transaction enforces project ownership, identity uniqueness, checksums, and quota accounting; it never wraps the staging work. Record `finalized_at` with `clock_timestamp()` at the commit-side finalization statement, not transaction `now()` or upload start. This timestamp is audit metadata only and is not a processor visibility or replay-ordering rule.
- Only the short finalization transaction makes an artifact visible to first-time processor decisions. Failed finalization leaves staged bytes ineligible and invisible; idempotent finalization retries must present the same checksum, and abandoned staging data is removed by a separate bounded cleanup policy.
- Store release and artifact metadata in PostgreSQL: project ownership, release version, artifact path, debug ID, checksums, sizes, eligibility/finalization state, uploader/token actor, and `finalized_at`. After successful finalization the artifact and its blob checksum are immutable. A corrected map requires a new artifact identity or release version; overwriting bytes behind an existing checksum is forbidden.

### Blob storage and deterministic resource bounds

- Keep compressed `.map` bytes behind an injected `ArtifactBlobStore` port. Provide a bounded local-volume adapter for the ADR-054 single-host profile and an S3-compatible adapter for multi-host hosted operation. PostgreSQL retains metadata and checksums, not large map blobs in hot control-plane rows.
- Enforce configured per-artifact compressed and uncompressed byte ceilings, per-project/release artifact count and total-byte quotas, Source Map v3 JSON validation, section/source-count limits, and mapping-token limits before an artifact becomes eligible.
- Symbolication handles at most the 50 frames permitted by Error v1 and uses an in-memory LRU with entry/count/byte ceilings. Cache keys include project, artifact identity, and checksum. The upload ceilings plus the frame bound make parsing and frame mapping a bounded pure function of the immutable artifact and input frames.
- Do not use a wall-clock deadline to truncate mapping, turn `symbolicated` into `partial`, or select a v1 fallback. Cache temperature and transient CPU contention may change latency, never symbolication status or fingerprint. I/O connect/read timeouts are infrastructure failures handled by the retry contract below, not mapping results.
- Never fetch a source map from a public or customer-supplied URL during processing. This avoids SSRF and unbounded network latency and does not require customers to publish proprietary `.map` files.

### Processing, persistence, and API representation

- Change the processor input to carry `AdmissionMetadata.admittedAt` from `delivery.admitted` alongside the envelope. Add `admittedAt` to processing metadata and an additive `admitted_at_ms` ClickHouse column for every processed event. `processed_at_ms` remains a per-attempt `ReplacingMergeTree` version and is never an input to artifact selection or fingerprinting. `admittedAt` supports audit and ADR-062 regression ordering; it is not an MVCC visibility predicate for source maps.
- Use `processing_version = 2` for the symbolication-aware processor. Preserve the client-emitted Error v1 payload, including minified frames, in `payload_json`; do not rewrite `StackFrame` into a different client contract.
- Add bounded processor-owned storage metadata for event-level symbolication status and original-frame mappings. The status is one of `symbolicated`, `partial`, `missing_artifact`, or `not_applicable`. The Product API exposes this as optional additive processing metadata, validated as application DTO data rather than pretending it was supplied by the browser.
- Add a bounded PostgreSQL `error_symbolication_decisions` table with `event_id` as primary key and `(project_id, selected_artifact_id, symbolication_status, fingerprint_version, error_fingerprint, decided_at)` as the frozen decision payload. `selected_artifact_id` is nullable and references an immutable eligible artifact. Verify that a returned row's `project_id` matches the event before using it; an identity mismatch fails closed rather than crossing project boundaries.
- Before the first ClickHouse append for an error event, look up its decision. If a row exists, unconditionally reuse its `symbolication_status`, `fingerprint_version`, and `error_fingerprint`; never recompute grouping from a newer artifact set. For a non-null `selected_artifact_id`, load that exact immutable artifact and reconstruct the same original-frame metadata. For a null selection, perform no new artifact lookup and preserve the frozen `missing_artifact` / v1 result, or `not_applicable` when no grouping frames apply.
- If no row exists, read the **currently committed** `eligible` artifact rows in a short PostgreSQL read and choose one candidate deterministically: exact debug ID match first, normalized `(project_id, release_version, artifact_path)` match second, and ascending immutable `artifact_id` as the final tie-break. This current snapshot supplies only the candidate for the first freeze attempt; no `created_at <= admittedAt` or `finalized_at <= admittedAt` predicate is used as a replay guarantee.
- Load the selected immutable artifact and run bounded symbolication outside any PostgreSQL transaction. Compute a versioned fingerprint from normalized original frames only when every grouping frame has a deterministic original mapping, retaining explicit fingerprint-hint precedence. Deterministic `partial` and `missing_artifact` results use the minified v1 fingerprint. Original source content is not copied into event payloads or logs.
- Freeze the result before calling `ProcessedEventWriter.append()`. In a short `READ COMMITTED` transaction, execute `INSERT ... ON CONFLICT (event_id) DO NOTHING`; return the inserted row on success. On conflict, PostgreSQL waits for the competing insert to commit or roll back, then the same transaction selects and returns the already frozen row. Discard any locally computed candidate that loses the insert race. Never update an existing decision, and never hold this transaction open during blob I/O or frame mapping.
- The required order is **commit or reuse the PostgreSQL decision -> durably append ClickHouse -> ACK JetStream**. Once a decision commits, every later retry uses it even if the ClickHouse write failed, the ACK was lost, or a concurrent upload subsequently becomes visible. Decision lookup/insert failures and ClickHouse write failures throw and trigger `delivery.retry()` without an ACK.
- `missing_artifact` means that no matching eligible artifact was committed in the snapshot that won the first decision freeze. `partial` means that the frozen immutable artifact has no original mapping for some grouping frames. Neither status is a catch-all for an unavailable dependency.
- A PostgreSQL metadata/decision lookup failure, decision-freeze failure, `ArtifactBlobStore` read error or I/O timeout, checksum mismatch, corrupt eligible bytes, or equivalent infrastructure failure must throw before `ProcessedEventWriter.append()`. Do not write a fallback row and do not acknowledge JetStream. `ProcessorWorker` applies `delivery.retry()` with the existing bounded delay; `max_deliver`/`terminated` advisories and stored-message monitoring remain the escalation boundary for exhausted retries and operator recovery.
- Retain each decision and every artifact/blob it references for at least the complete configured JetStream redelivery and operator recovery window. Bounded TTL cleanup may remove only keys older than that conservative horizon and must not delete decisions still needed by unacknowledged or recovering work; a referenced blob cannot be reclaimed while its retained decision still requires original-frame reconstruction. Historical reprocessing beyond the horizon must restore the corresponding ledger/artifact snapshot or reuse the stored ClickHouse grouping decision rather than selecting a new artifact and overwriting `events_v1` with a different fingerprint.
- Do not launch an unbounded historical ClickHouse rewrite. Existing rows and issue fingerprints remain historical evidence. Any later issue alias/merge workflow or bounded backfill requires a separate decision and operator-visible reporting.

## Alternatives considered

### Symbolicate in the browser SDK

Rejected. It would increase SDK size and work in the customer page, require source maps or original source in the browser, and conflict with final normalization and fingerprinting remaining server-side under ADR-013 and ADR-037.

### Fetch maps from their public `sourceMappingURL` at processing time

Rejected because customer URLs create SSRF, availability, latency, and cache-coherence problems and would force confidential build artifacts onto public infrastructure.

### Store map blobs directly in PostgreSQL

Rejected for the expected artifact sizes and request pattern. PostgreSQL remains the control plane; an injected blob port keeps large immutable bytes outside hot metadata tables while retaining checksums and quotas.

### Add optional original-source fields directly to Error v1 `StackFrame`

Rejected for this slice. Additive fields would remain schema-compatible, but they would blur browser-supplied evidence with server enrichment and risk replacing the preserved minified payload. Processor-owned metadata plus `processing_version = 2` preserves the raw Error v1 event and makes the transformation explicit.

### Use the currently available artifact or degrade after an infrastructure timeout

Rejected. `spectro.events_v1` uses `ReplacingMergeTree(processed_at_ms)`, so a later replay can become the `FINAL` row. Choosing v1 or v2 from current artifact availability, cache state, or an attempt deadline would move one `event_id` between issue groups. The committed first-decision ledger and retryable infrastructure failures are required for replay stability.

### Rely on `created_at <= admittedAt` for artifact visibility

Rejected. PostgreSQL transaction timestamps can precede actual commit, and an Ingest wall clock does not define another transaction's MVCC visibility. An artifact invisible to the first processor snapshot can become visible on replay while retaining an earlier `created_at`. Only the atomically frozen per-event decision removes this race; timestamps remain audit metadata.

### Reprocess all historical errors after a map upload

Rejected as an unbounded background mutation with unpredictable issue regrouping and storage cost. Symbolication applies to newly processed events; a future bounded backfill must be separately authorized.

## Compatibility and consequences

- Existing client-emitted Error v1 events remain valid without schema changes. `context.release` continues to identify the release, and `payload_json` preserves minified evidence for rollback and audit.
- ClickHouse gains additive `admitted_at_ms` and processing/symbolication metadata under ADR-035's additive evolution path; the event plane remains one `spectro.events_v1` table. Product API response metadata is additive and bounded. `processed_at_ms` remains attempt metadata, not a durable admission offset.
- PostgreSQL gains the bounded, idempotent `error_symbolication_decisions` ledger. Its availability and retention become part of processor correctness: ClickHouse replay convergence alone cannot preserve grouping if a later attempt makes a different artifact decision.
- Symbolicated events can group differently from historical minified events. Explicit fingerprint algorithm versions prevent the change from being mistaken for identical grouping semantics; they do not automatically merge old and new issues.
- Release artifacts may contain original source paths and source content. Access is restricted to authorized upload and processor use; artifacts and symbolicated metadata are never public by default.
- Operators must monitor artifact quota use, staged-upload/finalization failures, decision-ledger growth and TTL boundaries, decision/ClickHouse retry backlog, symbolication latency, cache hit rate, and fallback rates without logging map contents or credentials.

## Migration and rollback

1. Propagate `AdmissionMetadata.admittedAt` through `ProcessorWorker` and `EventProcessor`, add the `admitted_at_ms` column, and verify that the value is unchanged across redelivery before enabling symbolication. Do not use it as a PostgreSQL visibility predicate.
2. Land ADR-058 token authentication and the two-phase blob/metadata upload path. Test that staging performs all blob I/O and validation without an open PostgreSQL transaction, only the short finalization transaction exposes `eligible` metadata, failed finalization remains invisible, and `finalized_at` is not derived from transaction `now()` or upload start.
3. Add the `error_symbolication_decisions` migration and repository contract before processor version 2. Test concurrent first inserts, `ON CONFLICT` wait/select behavior, null and non-null artifact reuse, project identity checks, decision-before-ClickHouse ordering, infrastructure retry, and conservative TTL cleanup across real PostgreSQL boundaries.
4. Enable processor version 2 only during a quiesced processor configuration change: drain existing work and verify zero pending/ack-pending messages before switching, so one envelope cannot be processed under two algorithm configurations. Verify original-frame reconstruction from the frozen artifact, raw-payload preservation, deterministic absent/partial mappings, and replay convergence across real PostgreSQL, blob-store, JetStream, processor, and ClickHouse boundaries.
5. Required ack-loss integration coverage includes: (a) after a v2 ClickHouse write and lost ACK, cold-cache replay plus transient metadata/blob failure and recovery reuses the frozen v2 decision without a fallback write/ACK; (b) after a deterministic v1-missing write and lost ACK, a later artifact commit cannot change the frozen v1 result; and (c) start a Source Map upload before the event's `admittedAt`, keep its finalization transaction uncommitted while first processing freezes v1, writes ClickHouse, and loses the ACK, then commit `eligible` metadata. The next replay must reuse the first frozen v1 decision even though the artifact is now visible. Across all cases the final `FINAL` row retains the original `error_fingerprint`, fingerprint version, symbolication status, selected artifact identity, and `admitted_at_ms`, with no v1 -> v2 or v2 -> v1 migration.
6. Enable the additive Product API metadata after stored results are validated. Do not backfill historical rows automatically.
7. Rollback stops new uploads and uses the same quiesced-drain configuration boundary before switching fingerprinting for future work back to the preserved minified payload and v1 algorithm; never change algorithms with unacknowledged work in flight. Retain frozen decisions for their full replay/recovery horizon. Existing symbolicated metadata remains inert and no historical rewrite is attempted. Blob, decision-ledger, and metadata cleanup require separate bounded retention operations with backup and explicit targets.

## References

- [ADR-013, ADR-017, and ADR-023](./SPECTRO_ADR_V1.md)
- [ADR-034: Durable admission with NATS JetStream](./ADR-034_DURABLE_ADMISSION_JETSTREAM.md)
- [ADR-035: ClickHouse event storage V1](./ADR-035_CLICKHOUSE_EVENT_STORAGE_V1.md)
- [ADR-037: Browser error capture V1](./ADR-037_BROWSER_ERROR_CAPTURE.md)
- [ADR-051: Bounded live event observation](./ADR-051_LIVE_EVENT_OBSERVATION.md)
- [ADR-058: Scoped machine API tokens and Console API Guide](./ADR-058_SCOPED_MACHINE_API_TOKENS.md)
- [Source Map Revision 3](https://sourcemaps.info/spec.html)
- [ECMA-426 Debug ID](https://github.com/tc39/ecma426)
