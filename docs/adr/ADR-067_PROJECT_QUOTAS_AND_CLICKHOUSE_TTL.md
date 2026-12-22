# ADR-067: Project admission quotas and evidence-gated ClickHouse retention

Status: Proposed

Date: 2026-12-22

Owner direction: Epic #14 D4 Option A approved on 2026-12-20; exact limits, deletion policy, and self-serve activation remain unapproved

## Context

Spectro admits validated envelopes to JetStream and processes them at least once into one ClickHouse `spectro.events_v1` table. There is no admission quota or event TTL. Epic #14 D4 Option A establishes the sequence: enforce project limits and establish capacity-backed retention before offering an OIDC free tier with published limits. It does not itself authorize self-serve signup, a numerical free tier, or deletion.

The current implementation has four important constraints:

- `IngestWriteKeyGrant` contains project, environment, and origins but no stable key ID, so a per-key limit cannot safely be keyed by the raw credential or verifier.
- Browser transport collapses every non-2xx response into a generic `SpectroTransportError`; it cannot honor `Retry-After`, and every failure currently enters the same bounded retry path.
- PostgreSQL quota state and JetStream publish acknowledgement have no atomic cross-system transaction. A crash can occur after reservation, after publish, or after ClickHouse processing but before an accounting update.
- `events_v1` is partitioned by client event time. `admitted_at_ms` is immutable for new admission but is `0` in pre-migration rows, while `processed_at_ms` changes on replay. Neither client event time nor mutable processing time is a trustworthy universal retention anchor.

The [local storage sensitivity probe](../architecture/QUOTA_STORAGE_PROBE_2026-12.md) measured two fresh, isolated offline runs on 2026-12-22. At equal event counts, widening one synthetic JSON value from 64 to 8,192 characters increased observed disk use from 1,388,156 to 43,631,421 bytes, about 31 times. This supports independent event and byte budgets. It is not representative production telemetry, host-capacity evidence, or deletion authorization.

This proposal extends ADR-034, ADR-035, and ADR-050. Its detailed implementation and acceptance plan is [Project quotas and ClickHouse retention](../architecture/PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md).

## Decision

### Atomic admission authority

Use PostgreSQL as the strongly consistent V1 quota authority, behind a narrow ingestion port and a least-privilege executable database function. Do not add Redis or another storage system before measurements show that the PostgreSQL path cannot meet the approved load envelope.

- Add the stable `project_write_keys.id` to the internal ingestion grant. Never use raw key material as a counter key, log label, usage response, or persisted quota identity.
- After existing authentication, strict validation, size checks, and project/environment scope checks, reserve the entire envelope in one short PostgreSQL transaction. Revalidate the active key and its scope in that transaction.
- Enforce independent per-key and per-project event/byte token buckets for bursts, and per-project UTC calendar-month event/byte quotas. A single envelope is atomic: either every reservation succeeds and publishing may proceed, or no quota is consumed and nothing is published.
- Count event items and canonical UTF-8 bytes of the validated serialized envelope. The existing raw HTTP 1 MiB body limit remains an independent parser/abuse bound. Do not equate wire, canonical, decompressed, or ClickHouse disk bytes.
- Serialize counter updates in a deterministic lock order using database time. In-memory-only counters, ClickHouse counts, and best-effort replica locking are not admission authorities.
- If quota state is unavailable, fail closed with a retryable `503`; do not bypass limits. A deliberately configured `off` mode is for existing installations only and cannot satisfy the public self-serve launch gate.

### Stable submission identity and uncertain acknowledgements

Derive an internal submission ID from project, environment, and ordered event IDs, and retain a digest of the ordered event content excluding transport `sentAt`. Store the first reservation's admitted time, event/byte counts, and state without storing the event payload in PostgreSQL.

- Reuse the submission ID as the JetStream publisher deduplication ID. Preserve `Spectro-Envelope-Id` as the content-integrity header defined by ADR-034; this proposal changes only the publisher retry identity, not the Event Protocol or processor payload validation.
- An identical retry in the same project/environment reuses the original reservation and `admitted_at_ms`, including across write-key rotation. It never consumes the same monthly allowance twice. A confirmed duplicate returns the original accepted result without another publish. Conflicting content for the same submission ID is rejected without publishing.
- Reserve before publish. On a definitive not-stored broker result, release the monthly reservation; burst consumption may remain as abuse protection. On publish acknowledgement, confirm the reservation and return `202`. An accounting-confirmation failure after a known durable publish does not change that `202` into a misleading failure.
- A timeout, disconnect, or crash with unknown publish outcome leaves the reservation `pending`. Pending counts against quota. An identical retry may publish again with the same submission ID and admitted time, then confirm once after acknowledgement.
- Reconciliation may confirm only from positive durable evidence. Absence from the work queue or ClickHouse is not proof that admission failed: a message may already have been consumed, terminated, or expired. Never automatically release a reservation from absence alone. Operator resolution requires evidence and an audit record; month rollover naturally ends its effect on the new month's quota.
- This design provides idempotent identical-envelope retries, not exactly-once accounting for arbitrary overlapping batches or a cross-database transaction. ClickHouse event-ID convergence remains the permanent replay boundary.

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

Start in shadow mode. Existing projects receive an announced effective date, at least one full UTC billing-free observation cycle before enforcement, and a reviewed migration path. Do not infer current-month allowance consumption from historical ClickHouse rows or silently apply a new TTL to old data. No billing or payment semantics are attached to these usage records.

### Evidence-gated retention

For rows with valid immutable admission metadata, anchor retention to `admitted_at_ms`, never client `timestamp`, `sentAt`, or mutable `processed_at_ms`. For legacy `admitted_at_ms = 0`, use a single reviewed migration cutover constant as the anchor so every legacy row receives the full selected interval from cutover and replays cannot extend it. Do not backfill a fabricated admission timestamp; retain the original zero and keep the fallback explicit in the retention expression.

Apply retention in two independently gated stages:

1. **Logical expiry:** every Product API and alert read excludes rows whose effective retention deadline has passed, using a trusted server time and a monotonic recovery floor. Processor replay must not make an already expired admission visible again.
2. **Physical deletion:** an explicit ClickHouse row TTL eventually removes expired rows during merge. Logical expiry is the product deadline; physical disk reclamation is asynchronous. Mixed partitions and late parts may delay whole-part drops. Routine `OPTIMIZE FINAL` or an unmeasured production `MATERIALIZE TTL` is not part of this decision.

This policy applies only to `spectro.events_v1`. JetStream work-queue retention, PostgreSQL quota/audit records, issue lifecycle/history, ADR-059 symbolication decisions and referenced artifacts, ADR-062 occurrence observations and alert deliveries, and backup snapshots have independent correctness and retention horizons. Event TTL must not cascade into those stores. In particular, deleting event rows cannot shorten the symbolication replay/recovery window or erase regression evidence still required by ADR-062.

Backups record policy version and cutoff. Restore preserves pending quota reservations and applies the current logical expiry and recovery floor before opening reads. Restoring an older snapshot must not resurrect an expired cohort in queries, and late JetStream replay must not reinsert it as visible evidence. Physical TTL removal is irreversible without a separately governed historical restore; rollback can stop future deletion but cannot recreate deleted rows.

### Self-serve remains a separate activation gate

Design the later OIDC path from public CTA through organization/project/key creation to the first real event visible in the Console, with bounded organization/project/key creation, verified identity, CSRF, abuse controls, and idempotent onboarding retries. Keep it disabled until quotas, SDK retry behavior, usage, backup/restore, logical expiry, and approved physical retention pass their gates **and the owner separately authorizes self-serve activation**. A private waitlist remains the fallback. No payment, checkout, subscription, invoice, or paid-tier system is introduced.

## Unapproved numerical candidates

The following values are review inputs, **not approved limits, published entitlements, or authorization to delete**. The recommended starting candidate is A only because it is the middle operability/cost trade-off for shadow measurement, not because production capacity has been demonstrated.

| Candidate                                 | Per-key event burst / refill | Per-project event burst / refill | Per-key byte burst / refill    | Per-project byte burst / refill | Monthly project events | Monthly canonical bytes | Event TTL   |
| ----------------------------------------- | ---------------------------- | -------------------------------- | ------------------------------ | ------------------------------- | ---------------------- | ----------------------- | ----------- |
| Lower-cost                                | 50 / 10 per second           | 200 / 50 per second              | 1 MiB / 128 KiB per second     | 2 MiB / 512 KiB per second      | 50,000                 | 100 MiB                 | 30 days     |
| **A — recommended for shadow evaluation** | **100 / 20 per second**      | **500 / 100 per second**         | **1 MiB / 256 KiB per second** | **4 MiB / 1 MiB per second**    | **100,000**            | **250 MiB**             | **30 days** |
| Higher-headroom                           | 200 / 50 per second          | 1,000 / 250 per second           | 2 MiB / 512 KiB per second     | 8 MiB / 2 MiB per second        | 250,000                | 500 MiB                 | 90 days     |

Thirty days minimizes initial storage and matches the current bounded investigation horizon; 90 days improves longer release comparisons but requires substantially more capacity evidence; 180 days is deferred. The implementation plan also proposes unapproved 70% warning / 80% admission-protection disk thresholds and independent operational limits. Every numerical choice requires owner acceptance after representative host-class measurements. Physical TTL additionally requires explicit deletion approval and a disposable-data deletion/restore drill.

## Alternatives considered

### Per-process memory or ClickHouse-backed counters

Rejected. Memory diverges across ingestion replicas and restarts; ClickHouse admission counts are asynchronous and expensive in the hot path. Both permit race-driven overshoot and make atomic envelope rejection unreliable.

### Redis token buckets

Operationally attractive at higher throughput, but rejected for the first slice because it adds a new storage/failover boundary before measured need. A later ADR may introduce it only with explicit persistence, failover, and reconciliation semantics.

### Charge only after JetStream acknowledgement

Rejected. Concurrent envelopes could all pass before any is charged. Pre-publish reservation is necessary; the pending state addresses the unavoidable uncertain outcome without pretending atomicity across PostgreSQL and JetStream.

### Retain by client event time or processing time

Rejected. Client time can be old, future, or adversarial; processing time moves on every redelivery. Both can cause premature deletion or indefinite retention. Immutable admission time plus an explicit legacy cutover is deterministic.

### Physical TTL as the only expiry mechanism

Rejected. Merge timing does not provide a precise product-visible deadline and restore/replay can make old rows visible. Logical expiry is required independently of eventual physical reclamation.

### Open OIDC signup with quotas but before recovery and TTL evidence

Rejected under D4's approved sequence. Abuse controls and a free-tier CTA do not substitute for tested retention and recovery behavior.

## Compatibility and consequences

- Event and envelope JSON Schemas, event timestamps, SDK capture methods, and project/environment context do not change. Ingestion gains bounded HTTP error metadata; SDK transport gains failure classification.
- Ingestion's current read-only PostgreSQL role is insufficient for reservations. Use a separate least-privilege role/function with no general table writes, a fixed `search_path`, and no access to Console credentials or event payloads.
- PostgreSQL joins the admission hot path. Reservation latency, lock contention, connection saturation, and failure behavior require measurement and explicit degradation behavior.
- A confirmed `202` still means durable JetStream admission, not ClickHouse visibility or exactly-once processing. Pending accounting is visible and conservative rather than falsely exact.
- Logical expiry becomes a shared query correctness requirement across events, issues, sessions, performance, network, releases, live polling, time series, alerts, and MCP-backed API reads.
- Existing projects and old rows need explicit migration treatment. No current staging or user data is deleted by accepting the architectural direction alone.

## Migration and rollback

1. Land additive quota schema, stable key IDs, atomic reservation tests, and shadow accounting without rejecting traffic. Change JetStream publisher deduplication identity at a drained or explicitly dual-compatible deployment boundary.
2. Verify ACK-loss/crash reconciliation, then release the SDK retry/CORS behavior. Add authorized usage APIs and Console display before enforcement.
3. Enable quota enforcement per project after the observation/grace gate. Rollback returns affected projects to shadow/off while preserving ledgers and audit records; it does not erase legitimate usage.
4. Deploy logical expiry with the legacy cutover fallback and replay guards. Verify every read surface and restore path before proposing a physical TTL migration.
5. After exact retention/deletion approval and disposable-data evidence, add physical TTL without forced materialization. Rollback can remove future TTL deletion but cannot restore data already reclaimed. Old API binaries without logical expiry must remain blocked while retention is active.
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
