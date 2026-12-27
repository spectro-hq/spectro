# ADR-067: Project admission quotas and evidence-gated ClickHouse retention

Status: Proposed (C0 signed off 2026-12-27; bounded default-off PR 2 authorized; C1–C4 and activation remain gated)

Date: 2026-12-22

Owner direction: Epic #14 D4 Option A approved on 2026-12-20; on 2026-12-22 the owner approved **100,000 events and 250 MiB per project per UTC calendar month solely for offline synthetic shadow evaluation**, and **30 days solely as a candidate retention-model input**. On 2026-12-23 the owner approved the reference design direction of minimal identity records, text project/environment scope with explicit event-to-cycle links, versioned managed-key custody, and fail-closed recovery. The architecture remains Proposed; these approvals authorize neither production limits nor activation.

Following the merge of [the C0 decision brief](../architecture/QUOTA_C0_DECISIONS_2026-12.md), the owner authorized a **disposable offline prototype** using synthetic records, text project/environment scope and explicit event-to-cycle links. The experiment may test database concurrency, isolation, scope retirement, expiry and recovery and evaluate key custody with test keys.

**Owner C0 sign-off on 2026-12-27:** Following independent QA reproduction of the offline capacity (`ea247cc`) and scope-recovery/definer-permission/key-loss (`aee3fa0`) prototypes, the owner signed off C0 and authorized a **bounded, default-off PR 2** (`off` by default: additive schema, `write_key_id` grant extension, least-privilege database functions, custody port/local test adapter, and contract/integration tests). Target managed custody is **AWS KMS + Object Lock S3** (mandatory before any live activation); internal evaluation keeps **100,000 events / 250 MiB per project per UTC month** with **4× storage headroom** (no published free tier; final numeric ceilings and RPO/RTO deferred to C1); the project owner covers operational/recovery/privacy roles in the interim while enforcing **physical separation between database restore credentials and key/policy-floor approval**, with dual-party sign-off and a formal erasure runbook required before any real traffic or physical deletion. Online shadow traffic, quota enforcement, logical expiry, physical deletion, and self-serve remain strictly disabled and gated on C1–C4.

## Context

Spectro admits validated envelopes to JetStream and processes them at least once into one ClickHouse `spectro.events_v1` table. There is no admission quota or event TTL. Epic #14 D4 Option A establishes the sequence: enforce project limits and establish capacity-backed retention before offering an OIDC free tier with published limits. It does not itself authorize self-serve signup, a numerical free tier, or deletion.

The 2026-12-22 evaluation approval is deliberately narrower than this proposal. It permits offline synthetic measurement using 100,000 events/250 MiB and retention modeling using 30 days. The 2026-12-23 direction selects the reference identity/custody approach, but not a key service, identity-retention period, named personnel, production budget, or runtime rollout. Burst values, permanent identity/tombstone guarantees, unverified automatic identity deletion, historical coverage claims, production privacy/legal sign-off, online shadow, enforcement, logical expiry, physical deletion, and self-serve registration remain unapproved. No real customer data or production connection is authorized for the evaluation.

The current implementation has four important constraints:

- `IngestWriteKeyGrant` contains project, environment, and origins but no stable key ID, so a per-key limit cannot safely be keyed by the raw credential or verifier.
- Browser transport collapses every non-2xx response into a generic `SpectroTransportError`; it cannot honor `Retry-After`, and every failure currently enters the same bounded retry path.
- PostgreSQL quota state and JetStream publish acknowledgement have no atomic cross-system transaction. A crash can occur after reservation, after publish, or after ClickHouse processing but before an accounting update.
- `events_v1` is partitioned by client event time. `admitted_at_ms` is immutable for new admission but is `0` in pre-migration rows, while `processed_at_ms` changes on replay. Neither client event time nor mutable processing time is a trustworthy universal retention anchor.

The [local storage sensitivity probe](../architecture/QUOTA_STORAGE_PROBE_2026-12.md) measured two fresh, isolated offline runs on 2026-12-22. At equal event counts, widening one synthetic JSON value from 64 to 8,192 characters increased observed disk use from 1,388,156 to 43,631,421 bytes, about 31 times. This supports independent event and byte budgets. It is not representative production telemetry, host-capacity evidence, or deletion authorization.

This proposal extends ADR-034, ADR-035, and ADR-050. Its detailed implementation and acceptance plan is [Project quotas and ClickHouse retention](../architecture/PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md).

## Decision

### Atomic admission authority

Use PostgreSQL as the strongly consistent V1 quota authority, behind a narrow ingestion port and a least-privilege executable database function. Do not add Redis or another storage system before measurements show that the PostgreSQL path cannot meet a future separately approved load envelope.

- Add the stable `project_write_keys.id` to the internal ingestion grant. Never use raw key material as a counter key, log label, usage response, or persisted quota identity.
- After existing authentication, strict validation, size checks, and project/environment scope checks, reserve the entire envelope in one short PostgreSQL transaction. Revalidate the active key and its scope in that transaction.
- Enforce independent per-key and per-project event/byte token buckets for bursts, and per-project UTC calendar-month event/byte quotas. Every burst capacity must hold the protocol's maximum legal 100-item/1 MiB envelope; a fully replenished bucket accepts it immediately and a zero-token bucket has a finite refill wait. A single envelope is atomic: either every reservation succeeds and publishing may proceed, or no quota is consumed and nothing is published.
- Count event items and canonical UTF-8 bytes of the validated serialized envelope. The existing raw HTTP 1 MiB body limit remains an independent parser/abuse bound. Do not equate wire, canonical, decompressed, or ClickHouse disk bytes.
- Serialize counter updates in a deterministic lock order using database time. In-memory-only counters, ClickHouse counts, and best-effort replica locking are not admission authorities.
- If quota state is unavailable, fail closed with a retryable `503`; do not bypass limits. A deliberately configured `off` mode is for existing installations only and cannot satisfy the public self-serve launch gate.

### Fenced publishing and event-level first admission

Derive `submission_id` from an unambiguous versioned encoding with length-prefixed project/environment and 16-byte ordered UUIDs. Digest complete RFC 8785-canonicalized events with versioned HMAC-SHA256. `Spectro-Envelope-Id` remains ADR-034's identity over version, `sentAt`, and ordered IDs; it is not a complete-content check. Reuse submission ID as the JetStream publisher deduplication ID without changing the Event Protocol.

- One reservation cycle has at most one active publish owner, represented by a database lease, monotonic fence, and opaque attempt token. Other callers receive retryable `503 admission_in_progress`. Results mutate shared state only through fenced CAS; stale results cannot confirm, release, or change a newer lease.
- Lease expiry, timeout, disconnect, or crash makes the attempt and reservation **uncertain**. A later fence may retry, but uncertainty is sticky. A definitive refusal releases monthly allowance only when no earlier attempt was ambiguous or acknowledged. A refusal after any earlier uncertainty can never release it, including the A-lost-ACK/B-refusal race.
- Positive stale-attempt evidence is retained for reconciliation but does not authorize a stale shared-state transition. Reconciliation requires positive durable evidence; operator release must prove every attempt was not stored.
- `released` means definitively not admitted and has no accepted admission time. An identical later submission starts a new cycle, rechecks and charges the current UTC month/buckets atomically, and assigns a fresh candidate only to never-admitted events. Original-month release/new-month charge is explicit; uncertain retries keep their original month/time.
- Maintain a PostgreSQL event-level first-admission index and reservation links using explicit text project/environment scope. Reordered and overlapping batches reuse each existing event's original time while genuinely new events in the same envelope receive a fresh time and are not dropped. Same-ID/different-content envelopes fail atomically.
- Require a read-only processor port to batch-resolve and verify every event's index record before symbolication/writing. The processor and ADR-062 observer use each returned first-admission time rather than copying one envelope time onto every row. Missing/mismatched records fail closed without ClickHouse writes; transient lookup failure retries without ACK. Confirmed/uncertain events retain minimal identity records after physical ClickHouse deletion so later rebatches cannot renew expired evidence.

The selected identity record contains only scoped event UUID, versioned keyed digest, immutable first-admission time, and the minimum epoch/state needed for replay protection; explicit event-to-cycle links preserve attempt and recovery evidence. It excludes payloads, traits, and raw keys. Identity records are **not promised to be permanent**, but they also have **no automatic age-based deletion** while replay sources are not controlled. Replay-source control and the continuing need for these records require periodic review. Identity cost, UUID/HMAC privacy, key custody, erasure, and backup coverage remain activation gates. Backfill from every possible replay source, preserve legacy zero, and observe shadow indexing through the complete SDK-outbox and broker/operator recovery window. Conflicting, incomplete, or missing evidence closes the affected scope; the current repository cannot prove complete historical coverage, and retention must remain disabled for an uncovered scope.

Use versioned managed keys: sign only new records with the current key version and verify an existing row with its stored old version. The exact managed service remains undecided. Keep old verification capability while any live record or restorable copy needs it, and independently protect recovery materials, version-specific known answers, and the minimum trusted policy revision outside the database backup's rollback domain. Missing required key, recovery, policy, or revision-floor evidence closes the affected scope rather than bypassing verification. Reopening requires restored materials and independently checked coverage; a bounded offline re-digest remains a separately approved migration with proven source coverage. Never silently rekey, skip old-digest checks, or assume ClickHouse payload coverage.

When erasure includes identity, first close the affected scope to admission, reads, processing, and outbound delivery, then inventory queues, caches, artifacts, manifests, and backups. **Closure is not erasure.** A separately approved erasure runbook must prove that every replay source is controlled or purged before identity records can be removed. A non-UUID erasure barrier can record the cutover and prevent unsafe deployment, but it cannot classify an unindexed old event and is not a substitute for source control. If any replay source or required evidence remains, keep the scope closed, retain the identity records, and leave retention disabled. Deleting identity records without that proof is rejected because it permits resurrection.

### HTTP, CORS, and SDK behavior

Quota exhaustion returns HTTP `429` with `Retry-After` and the stable machine-readable error code `rate_limited`. The bounded body identifies scope (`key` or `project`), window (`burst` or `monthly`), and resource (`events` or `bytes`) without exposing another tenant's state. `Retry-After` is integer delta-seconds computed from the latest binding constraint and database time.

Expose `Retry-After` through ingestion CORS. Preflight is not admission and consumes no project quota; the actual POST still performs key and origin authorization. Do not treat browser origin checks as proof of an authentic client.

The browser SDK must classify transport failures before restoring a batch:

- Honor `Retry-After` on `429` and retryable `503`, including during scheduled, immediate, online-reconnect, and keepalive paths. Add jitter only after the server-supplied lower bound; reconnect must not clear it.
- Retry network ambiguity, `408`, `429`, and `5xx` with bounded exponential backoff. Preserve ordered event IDs so server deduplication works even when a legacy client reconstructs `sentAt`.
- Treat permanent `400`, `401`, `403`, `409`, and `413` responses as non-retryable, remove the rejected batch from memory/outbox, and report a sanitized error through `onError`.
- Preserve existing queue, outbox count/byte/age, and attempt bounds. A long monthly `Retry-After` does not make the browser outbox durable beyond its documented 24 hours or create an unlimited timer.
- Ship and verify this behavior before quota enforcement. Older SDKs retain bounded generic retry behavior but do not honor the header; this migration limitation must be documented rather than hidden.

### Usage, authorization, and existing projects

Expose actual admission usage from PostgreSQL, not a delayed ClickHouse approximation. Return confirmed and pending event/byte usage, effective limits, remaining allowance, and UTC reset time for an authorized project. Distinguish admitted item counts from unique stored events and from physical disk bytes. All current organization roles with `project:read` may read usage; only Owner/Admin management surfaces may see associated non-secret key labels. Limit overrides and retention changes are operator-controlled and audited in V1, not arbitrary customer self-service deletion controls.

A future online shadow mode is **not authorized**. If separately approved, existing projects would receive an announced effective date, at least one full UTC billing-free observation cycle before enforcement, and a reviewed migration path. Do not infer current-month allowance consumption from historical ClickHouse rows or silently apply a new TTL to old data. No billing or payment semantics are attached to these usage records.

### Evidence-gated retention

For rows with valid immutable admission metadata, anchor retention to `admitted_at_ms`, never client `timestamp`, `sentAt`, or mutable `processed_at_ms`. For legacy `admitted_at_ms = 0`, use a single reviewed migration cutover constant as the anchor so every legacy row receives the full selected interval from cutover and replays cannot extend it. Do not backfill a fabricated admission timestamp; retain the original zero and keep the fallback explicit in the retention expression.

Apply retention in two independently gated stages:

1. **Logical expiry:** every Product API and alert read excludes rows whose effective retention deadline has passed. Every request and every cursor page recomputes the current trusted expiry clock; cursors carry keyset position only and cannot freeze or forge expiry. Event-level first-admission metadata and tombstones ensure that reordered/overlapping batches and processor replay cannot renew an expired event, while new events sharing their batch remain admissible.
2. **Physical deletion:** an explicit ClickHouse row TTL eventually removes expired rows during merge. Logical expiry is the product deadline; physical disk reclamation is asynchronous. Mixed partitions and late parts may delay whole-part drops. Routine `OPTIMIZE FINAL` or an unmeasured production `MATERIALIZE TTL` is not part of this decision.

This policy applies only to `spectro.events_v1`. JetStream work-queue retention, PostgreSQL quota/audit records, event first-admission/identity records, issue lifecycle/history, ADR-059 symbolication decisions and referenced artifacts, ADR-062 occurrence observations and alert deliveries, and backup snapshots have independent correctness and retention horizons. Event TTL must not cascade into those stores. In particular, deleting event rows cannot shorten the symbolication replay/recovery window, erase regression evidence still required by ADR-062, or delete identity records that prevent physical-deletion rebatch resurrection.

Backups record policy version, cutoff, event-index/identity coverage, digest-key versions, and the minimum trusted policy revision; required recovery materials and version-specific known answers remain independently protected. Restore preserves pending/uncertain quota reservations and applies current logical expiry and recovery floor before opening reads. It must prove identity coverage of every possible replay source and restore every required key version; otherwise the affected scope remains closed with admission, reads, processing, outbound delivery, and retention disabled. Restoring an older snapshot must not reopen a retired scope or resurrect an expired cohort in queries, and late or rebatched JetStream replay must not reinsert it as visible evidence or renew ADR-062 eligibility. Physical TTL removal is irreversible without a separately governed historical restore; rollback can stop future deletion but cannot recreate deleted rows.

### Self-serve remains a separate activation gate

Design the later OIDC path from public CTA through organization/project/key creation to the first real event visible in the Console, with bounded organization/project/key creation, verified identity, CSRF, abuse controls, and idempotent onboarding retries. Keep it disabled until quotas, SDK retry behavior, usage, backup/restore, logical expiry, and approved physical retention pass their gates **and the owner separately authorizes self-serve activation**. A private waitlist remains the fallback. No payment, checkout, subscription, invoice, or paid-tier system is introduced.

## Evaluation parameters and unapproved candidates

### Approved only for offline evaluation

| Parameter                        | Approved value                                         | Boundary                                                                            |
| -------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Project evaluation period        | UTC calendar month                                     | Synthetic accounting model only.                                                    |
| Project event allowance          | 100,000 events                                         | Shadow measurement input, not a production entitlement.                             |
| Project canonical-byte allowance | 250 MiB                                                | Shadow measurement input, not disk capacity or billing.                             |
| Retention model input            | 30 days                                                | Candidate model only; no logical expiry or deletion approval.                       |
| Data and environment             | Synthetic fixtures in fresh isolated offline resources | No real customer data, production/staging connection, deployment, or online shadow. |

### Unapproved burst candidates

| Candidate                                         | Per-key event capacity / refill | Per-project event capacity / refill | Per-key byte capacity / refill | Per-project byte capacity / refill |
| ------------------------------------------------- | ------------------------------- | ----------------------------------- | ------------------------------ | ---------------------------------- |
| Lower-cost                                        | 100 / 10 per second             | 200 / 50 per second                 | 1 MiB / 128 KiB per second     | 2 MiB / 512 KiB per second         |
| **A — recommended only for synthetic comparison** | **100 / 20 per second**         | **500 / 100 per second**            | **1 MiB / 256 KiB per second** | **4 MiB / 1 MiB per second**       |
| Higher-headroom                                   | 200 / 50 per second             | 1,000 / 250 per second              | 2 MiB / 512 KiB per second     | 8 MiB / 2 MiB per second           |

All candidate key/project event capacities are at least the schema's 100-item maximum and all byte capacities at least 1 MiB. Tests must prove a maximum legal envelope succeeds immediately from fully replenished buckets and after finite refill from zero-token buckets; permanent rejection due solely to burst size is a defect. These candidates are not approved for online shadow or enforcement.

The unapproved monthly alternatives are 50,000 events/100 MiB (lower cost) and 250,000 events/500 MiB (higher headroom). The recommendation is to compare them offline against the approved 100,000/250 MiB evaluation input, not to publish or enforce any of them. Thirty days is recommended only as the first retention model; 90 days improves longer release comparisons but needs more capacity evidence, while 180 days is deferred. Choosing none of the alternatives leaves the approved evaluation parameters unchanged and all runtime behavior disabled.

Disk thresholds, identity/index costs, operational values, and every activation decision still need separate owner acceptance. Capacity review must include indexes, explicit links, pending/uncertain reservations, WAL, backups, and enough space for a parallel restore; none is established by the small synthetic fixtures. Physical TTL additionally requires explicit deletion approval and a disposable-data deletion/restore drill.

## Alternatives considered

### Per-process memory or ClickHouse-backed counters

Rejected. Memory diverges across ingestion replicas and restarts; ClickHouse admission counts are asynchronous and expensive in the hot path. Both permit race-driven overshoot and make atomic envelope rejection unreliable.

### Redis token buckets

Operationally attractive at higher throughput, but rejected for the first slice because it adds a new storage/failover boundary before measured need. A later ADR may introduce it only with explicit persistence, failover, and reconciliation semantics.

### Charge only after JetStream acknowledgement

Rejected. Concurrent envelopes could all pass before any is charged. Pre-publish reservation and fenced ownership are necessary; sticky uncertainty addresses the unavoidable unknown outcome without pretending atomicity across PostgreSQL and JetStream.

### Deduplicate only identical envelope batches

Rejected. Normal SDK rebatching can place an old event beside a new one under a new submission ID. Without durable event-level first-admission records and tombstones, the newer envelope time would renew retention and could resurrect physically deleted evidence. Rejecting the whole mixed batch would incorrectly discard the new event.

### Retain by client event time or processing time

Rejected. Client time can be old, future, or adversarial; processing time moves on every redelivery. Both can cause premature deletion or indefinite retention. Immutable admission time plus an explicit legacy cutover is deterministic.

### Physical TTL as the only expiry mechanism

Rejected. Merge timing does not provide a precise product-visible deadline and restore/replay can make old rows visible. Logical expiry is required independently of eventual physical reclamation.

### Start PR2 without offline index evidence

Rejected as the recommendation. The proposed alternative is to defer implementation entirely; it preserves the current system but leaves quotas, retention, and self-serve blocked. Completing isolated synthetic PostgreSQL/ClickHouse measurements first is recommended because choosing the identity index without cost, key-custody, and recovery evidence risks an unbounded control-plane obligation. Offline evidence does not authorize PR2 or online shadow.

### Erase identity records without scope closure and source control

Rejected. It favors a simple deletion story over first-admission and erasure guarantees and allows old batches or backups to return as new evidence. The selected direction closes and inventories the affected scope first, retains minimal records without an unproven automatic expiry, and requires independently reviewed source-coverage evidence before any erasure. Closing a scope alone is not represented as erasure.

### Open OIDC signup with quotas but before recovery and TTL evidence

Rejected under D4's approved sequence. Abuse controls and a free-tier CTA do not substitute for tested retention and recovery behavior.

## Compatibility and consequences

- Event and envelope JSON Schemas, event timestamps, SDK capture methods, and project/environment context do not change. Ingestion gains bounded HTTP error metadata; SDK transport gains failure classification.
- Ingestion's current read-only PostgreSQL role is insufficient for reservations. Use a separate least-privilege role/function with no general table writes, a fixed `search_path`, and no access to Console credentials or event payloads.
- PostgreSQL joins the admission hot path and the processor's bounded pre-write lookup. Reservation latency, up-to-100-event index writes/reads, lock contention, connection saturation, and failure behavior require measurement and explicit degradation behavior. Processor lookup outage cannot produce a fallback row or JetStream ACK.
- Event-index/identity growth and managed digest-key custody are new obligations, not an existing repository capability. Their measured cost, privacy/erasure policy, and demonstrable historical/replay coverage must be accepted before retention activation; incomplete coverage closes the affected scope. Budgets must count indexes, links, pending/uncertain reservations, WAL, backups, and parallel restore space. No automatic identity deletion is approved, and any later horizon requires controlled replay sources and periodic review.
- A confirmed `202` still means durable JetStream admission, not ClickHouse visibility or exactly-once processing. Pending/uncertain accounting is visible and conservative rather than falsely exact.
- Logical expiry becomes a shared query correctness requirement across events, issues, sessions, performance, network, releases, live polling, time series, alerts, and MCP-backed API reads. Each cursor page uses the current trusted expiry clock; cursors cannot freeze it.
- Existing projects and old rows need explicit migration treatment. No current staging or user data is deleted by accepting the architectural direction alone.

## Migration and rollback

**Bounded default-off PR 2 authorized on 2026-12-27 (C0 signed off).** PR 2 is strictly scoped to additive schema, `write_key_id` grant extension, least-privilege database functions, custody interface with local test adapter (targeting AWS KMS + Object Lock S3 before activation), and contract/integration tests with quota behavior defaulting to `off`. Online shadow traffic, quota enforcement, logical expiry, physical deletion, and self-serve remain unauthorized and blocked on C1 (intended-host capacity & final numeric ceilings/RPO/RTO), C2 (race/failure), C3 (cross-store/cross-domain recovery & old backup), and C4 (dual-party role separation, formal erasure runbook, and explicit activation decisions).

1. Land additive quota and event-index schema, stable key IDs, canonical identity, atomic reservation/fencing tests, and shadow accounting without rejecting traffic. Prove every candidate accepts a maximum legal 100-item/1 MiB envelope from full buckets and after finite refill from empty-token buckets. Change JetStream publisher deduplication identity at a drained or explicitly dual-compatible deployment boundary.
2. Verify single-publish lease takeover, stale CAS, concurrent ACK-loss/refusal stickiness, released-cycle current-month recharge, and reordered/overlapping-batch first-admission preservation. Then release the SDK retry/CORS behavior and add authorized usage APIs/Console display before enforcement.
3. Enable quota enforcement per project after the observation/grace gate. Rollback returns affected projects to shadow/off while preserving ledgers and audit records; it does not erase legitimate usage.
4. Backfill and prove event-index/identity coverage, then deploy per-event replay guards and logical expiry with the legacy cutover fallback. Verify fresh-clock cursor pages, every read surface, ADR-062 regression behavior, and restore paths before proposing physical TTL. Incomplete history closes the affected scope and leaves retention disabled.
5. After exact retention/deletion approval plus identity cost/privacy/coverage acceptance and disposable-data evidence, add physical TTL without forced materialization. Test rebatch-after-deletion with a mixed old/new envelope. Rollback can remove future TTL deletion but cannot restore data already reclaimed. Old API binaries without logical expiry must remain blocked while retention is active.
6. Keep self-serve disabled by default. Any later activation is a separate audited configuration/authorization step, not a side effect of quota or TTL rollout.

## References

- [ADR-034: Durable admission with NATS JetStream](./ADR-034_DURABLE_ADMISSION_JETSTREAM.md)
- [ADR-035: ClickHouse event storage V1](./ADR-035_CLICKHOUSE_EVENT_STORAGE_V1.md)
- [ADR-050: Hosted SaaS authentication and authorization](./ADR-050_HOSTED_SAAS_AUTHENTICATION.md)
- [ADR-054: Single-host staging deployment](./ADR-054_SINGLE_HOST_STAGING.md)
- [ADR-059: Release artifacts, source maps, and server-side symbolication](./ADR-059_SOURCE_MAPS_AND_SERVER_SYMBOLICATION.md)
- [ADR-062: Proactive alerting, issue regressions, and outbound notifications](./ADR-062_PROACTIVE_ALERTING_AND_NOTIFICATIONS.md)
- [Post-alpha roadmap, WS-2C](../architecture/POST_ALPHA_ROADMAP_2026-12.md)
- [Issue #22 implementation design](../architecture/PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md)
- [Local event storage sensitivity probe](../architecture/QUOTA_STORAGE_PROBE_2026-12.md)
- [PostgreSQL identity and link storage probe](../architecture/QUOTA_INDEX_PROBE_2026-12.md)
