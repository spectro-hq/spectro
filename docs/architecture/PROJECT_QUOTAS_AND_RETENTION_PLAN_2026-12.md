# Issue #22 implementation design: project quotas and ClickHouse retention

Status: Proposed for review; documentation only

Date: 2026-12-22

Baseline: `440aedbd10a3a56c1b3b6fc9ffd58cadd27ac63d`; 2026-12-23 revision verified at `398b36bbce2291dbe5cb04f3e8660b481523c710`

Decision record: [ADR-067](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md)

Roadmap: [WS-2C](./POST_ALPHA_ROADMAP_2026-12.md)

> The architecture remains **Proposed**. On 2026-12-22 the owner approved **100,000 events and 250 MiB per project per UTC calendar month solely for offline synthetic shadow evaluation**, and **30 days solely as a candidate retention-model input**. On 2026-12-23 the owner approved the reference direction of minimal identity records, text project/environment scope, explicit event-to-cycle links, versioned managed keys with old-version verification and independent recovery materials, and fail-closed scope recovery. Identity records are not permanent by promise and have no unproven automatic deletion period; replay control and retention need periodic review. Exact identity horizons, key service, production budgets, and personnel remain unselected. Historical coverage, production privacy/legal approval, online shadow, enforcement, logical expiry, physical deletion, and self-serve registration remain unapproved. No real customer data or production connection is authorized. Existing protocol bounds remain authoritative; proposed burst/disk/retention values below are candidates unless explicitly marked approved for offline evaluation.

## 1. Purpose and review boundaries

Deliver the following in dependency order:

1. Atomic per-key and per-project burst protection and per-project monthly event/byte quotas.
2. Stable `429 rate_limited` responses with CORS-readable `Retry-After`, real SDK retry classification, fenced publish ownership, and event-level first-admission preservation across reordered/overlapping batches.
3. Authorized Console usage based on admission records rather than delayed storage counts.
4. Logical event expiry followed by capacity-backed, explicitly approved physical ClickHouse TTL.
5. Backup/restore behavior that cannot resurrect expired data or erase uncertain quota usage.
6. Only after a separate activation decision, a bounded no-payment OIDC path from public CTA to the first real event.

### Non-goals

- No event/envelope schema change, per-event partial rejection, new event type, or API key inside event data.
- No Redis, Kafka, new query plane, multi-region consensus, or exactly-once claim across PostgreSQL, JetStream, and ClickHouse.
- No payment, checkout, subscription, invoice, overage charge, pricing page, or automatic paid upgrade.
- No arbitrary customer SQL, unbounded usage export, customer-triggered physical deletion, or retention reduction from the Console.
- No retroactive usage backfill, silent legacy-data deletion, forced historical reprocessing, or unbounded TTL materialization.
- No change to ADR-059 decision/artifact retention or ADR-062 observation/history retention as a side effect of event TTL.
- No public signup merely because quota enforcement works; a private waitlist remains the fallback.

## 2. Baseline facts that constrain the design

| Boundary           | Current implementation                                                                                                                                                 | Required consequence                                                                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ingestion          | `apps/ingest/src/app.ts` authenticates, validates the complete envelope, checks every event's project/environment, appends once, then returns `202`.                   | Quota reservation belongs after validation/scope checks and before the single append. Any quota failure rejects the whole envelope.                  |
| Key identity       | `apps/ingest/src/write-key-authorizer.ts` returns project/environment/origins only; `project_write_keys.id` exists in migration 006 but is not returned.               | Add stable internal `keyId` to the grant. Never key counters by raw credentials or expose verifiers.                                                 |
| Database privilege | Staging `spectro_ingest` is default-read-only and has only `SELECT` on `project_write_keys`.                                                                           | Use a separate least-privilege reservation role and executable function, not broad `INSERT/UPDATE` grants or the API schema-owner role.              |
| Durable identity   | `packages/pipeline/src/admission.ts` derives envelope ID from version, `sentAt`, and ordered event IDs. JetStream uses it as `msgID`; duplicate window is two minutes. | A reconstructed retry with new `sentAt` needs a separate stable submission identity. Two-minute broker deduplication is not the accounting boundary. |
| Delivery           | JetStream is a work queue with explicit ACK. The processor ACKs only after its durable work; redelivery and termination are possible.                                  | A message absent from the stream may have succeeded and been consumed. Absence cannot release a pending quota reservation.                           |
| Browser transport  | `packages/browser/src/transport.ts` throws the same error for every non-2xx and does not read response headers/body codes.                                             | Parse bounded error metadata and `Retry-After`; distinguish permanent, retryable, and ambiguous failures.                                            |
| Browser scheduling | `packages/browser/src/index.ts` retries all failures with exponential delay; reconnect resets it, and keepalive can bypass the normal next-retry gate.                 | Server retry bounds must survive reconnect and apply to every send lane. Permanent rejection must not consume all eight outbox attempts.             |
| Event storage      | `events_v1` partitions by client `event_time`; `ReplacingMergeTree` versions on mutable `processed_at_ms`.                                                             | Client and processing times cannot define trusted retention. Queries need logical expiry independent of asynchronous physical merges.                |
| Admission metadata | New processing carries immutable `admitted_at_ms`; existing rows default to `0`. ADR-062 already treats missing admission metadata as historical-only.                 | New rows use immutable admission time. Legacy zero remains zero and receives an explicit cutover fallback, never a fabricated backfill.              |
| Other ledgers      | ADR-059 freezes symbolication decisions before ClickHouse; ADR-062 persists occurrence observations and lifecycle history independently.                               | Event TTL cannot cascade into correctness/recovery ledgers or artifacts. Their own replay and operator-recovery horizons remain authoritative.       |
| Recovery           | Existing drills prove bounded component/application restoration, not arbitrary non-empty broker recovery or a production RPO/RTO.                                      | Add quota/expiry-specific checkpoint manifests and expired-cohort restore tests without claiming broader recovery certification.                     |

## 3. Evaluation parameters and option trade-offs

### 3.1 Approved offline evaluation parameters

All byte values refer to canonical validated envelope bytes unless explicitly labeled disk. Monthly windows are UTC calendar months. The owner approved the following only for synthetic, isolated, offline evaluation:

| Parameter                                    | Approved value                                                          | Authorized use                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Project events / UTC calendar month          | 100,000                                                                 | Shadow accounting and index-cost modeling only.                                                   |
| Project canonical bytes / UTC calendar month | 250 MiB                                                                 | Shadow accounting and storage modeling only; not ClickHouse disk bytes or billing.                |
| Retention model                              | 30 days                                                                 | Candidate modeling only; no logical expiry or physical deletion.                                  |
| Data/environment                             | Protocol-valid synthetic fixtures in fresh disposable offline resources | No real customer data, production/staging connection, online shadow, deployment, or registration. |

**Recommendation:** compare the unapproved alternatives offline against these approved inputs. The lower-cost alternative (50,000 events/100 MiB) reduces modeled storage but increases rejection friction; the higher-headroom alternative (250,000 events/500 MiB with a 90-day model) supports longer investigation but multiplies index/backup obligations. Not selecting either leaves 100,000/250 MiB as the evaluation model only and changes no runtime behavior.

### 3.2 Unapproved burst and operational candidates

| Candidate                                         | Key events: capacity / refill | Project events: capacity / refill | Key bytes: capacity / refill | Project bytes: capacity / refill |
| ------------------------------------------------- | ----------------------------- | --------------------------------- | ---------------------------- | -------------------------------- |
| Lower-cost                                        | 100 / 10/s                    | 200 / 50/s                        | 1 MiB / 128 KiB/s            | 2 MiB / 512 KiB/s                |
| **A — recommended only for synthetic comparison** | **100 / 20/s**                | **500 / 100/s**                   | **1 MiB / 256 KiB/s**        | **4 MiB / 1 MiB/s**              |
| Higher-headroom                                   | 200 / 50/s                    | 1,000 / 250/s                     | 2 MiB / 512 KiB/s            | 8 MiB / 2 MiB/s                  |

Candidate A is recommended only for comparing burst behavior offline; no burst profile is approved for production. Every key/project burst capacity is at least the protocol's 100 items and 1 MiB. A fully replenished bucket must accept a maximum legal envelope immediately. A zero-token bucket rejects only until enough tokens refill, with finite `Retry-After`; no profile may make a legal envelope permanently inadmissible solely because capacity is smaller than the envelope.

| Setting                                 | Candidate                                                                                                                        | Reason and limit                                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Disk warning                            | 70% used on any required data volume                                                                                             | Stop new self-serve provisioning and alert the operator; existing admission continues if otherwise healthy.                        |
| Disk admission protection               | 80% used                                                                                                                         | Return retryable `503 capacity_unavailable`, not `429`, and do not reserve quota. Never delete data merely to cross the threshold. |
| Capacity `Retry-After`                  | 60 seconds                                                                                                                       | A coarse retry hint for global capacity, separate from tenant quota.                                                               |
| Confirmed/released quota-ledger cleanup | Older than 400 days and outside every recovery horizon                                                                           | Audit/debug retention only; not billing. Pending rows are never deleted by this age-only cleanup.                                  |
| Self-serve creation profile             | 1 automatically created organization per user; at most 3 projects, 3 environments/project, and 5 active keys/project/environment | Applies only to a later approved public profile; does not reduce existing workspaces.                                              |
| Self-serve onboarding attempts          | 5 per verified user/day plus 30 per source IP/hour                                                                               | Requires privacy-reviewed, short-lived operational IP handling; OIDC verification alone is not anti-abuse proof.                   |

The disk thresholds are guards, not capacity estimates. In particular, 80% of the ADR-054 80 GB staging disk is not a production entitlement or recommended production size.

## 4. Control-plane contracts

Names below are logical implementation contracts, not authorization to run migrations.

### 4.1 Policy and reservation records

- `project_admission_policies`: project, policy revision, monthly event/byte limits, key/project bucket capacities and refill rates, mode (`off`, `shadow`, `enforce`), effective time, and operator audit reference. Retention configuration is separate so quota rollback cannot alter deletion policy.
- `admission_rate_buckets`: scope type (`key` or `project`), stable scope ID, resource (`events` or `bytes`), remaining tokens, and last database refill time. Environment is part of the key scope indirectly through the key record; project buckets aggregate all its environments.
- `project_usage_periods`: project, UTC period start, confirmed-plus-pending reserved events/bytes, and optional environment breakdown. Reservation state determines how much is pending versus confirmed; the total reserved counter changes only on reserve/release.
- `admission_reservations`: reservation-cycle ID, project/environment, submission ID, ordered-content digest, current UTC period, nullable candidate admitted time, original canonical event/byte counts, state (`reserved`, `publishing`, `uncertain`, `confirmed`, `released`), sticky-uncertainty flag, active fence, and lease owner/expiry. `released` has no accepted admission time.
- `admission_attempts`: reservation cycle, monotonically increasing fence, opaque attempt token, lease times, and attempt-local outcome/evidence. One cycle has at most one active publish owner. No table stores raw keys, headers, event JSON, traits, URLs, stacks, or payloads.
- `event_admission_index`: text project/environment/event UUID scope, keyed event-content digest and key version, first-admission epoch/time (including explicit legacy zero), state, and minimal tombstone metadata. `event_admission_links` explicitly connects each event epoch to its reservation cycles so a definitive release cannot erase another batch's confirmed or uncertain evidence. Neither table stores payloads, traits, or raw keys.
- `retention_state`: singleton policy revision, legacy cutover, logical/physical mode, and monotonic trusted-time floor. Project-specific deletion overrides are not exposed in V1.
- `onboarding_attempts` (later gate only): verified user, idempotency identity, state, created resources, and expiry. It contains no OIDC tokens or raw write key.

The ingestion reservation function is owned by a dedicated quota owner and exposed as a narrowly reviewed `SECURITY DEFINER` function with `PUBLIC` execute revoked. It has a fixed fully qualified `search_path`, validates all arguments, and returns only bounded grant/reservation results. The caller has execute only on that function, not general table writes; the owner has no Console-session, membership, artifact, alert, or arbitrary table access. Product API reads usage through its own restricted repository.

### 4.2 Canonical submission and event identity

Use an unambiguous versioned binary encoding: fixed domain separator, unsigned-big-endian length-prefixed UTF-8 project/environment, item count, then each normalized UUID as exactly 16 bytes. Hash those bytes with SHA-256 for `submission_id`. Never concatenate delimited strings. Canonically serialize each complete event with RFC 8785 JCS, length-prefix the ordered bytes, and compute the batch/event content digests with versioned HMAC-SHA256. The HMAC key and version require protected backup custody; an unkeyed hash of a potentially low-entropy event is not acceptable.

`Spectro-Envelope-Id` remains ADR-034's identity over envelope version, `sentAt`, and ordered event IDs. It is **not** a complete-content integrity check. The new content digest covers every event field; the publisher's JetStream `msgID` changes to submission ID, while processor schema validation and legacy envelope-ID checks remain unchanged.

The reservation transaction also locks all `(project, environment, event_id)` index rows in UUID order:

- A new event receives the current reservation-cycle candidate time and a link to that cycle.
- An existing event with the same content digest reuses its original first-admission epoch/time, including legacy `0`, regardless of batch order or the other events beside it. A digest mismatch rejects the complete envelope with `409 admission_conflict`.
- Existing `reserved`, `publishing`, `uncertain`, or `confirmed` links retain the epoch. A safe release removes only that cycle's links; another active/confirmed link preserves the epoch. Only when every linked attempt is definitively non-admitted does the event become `released` with **no accepted admission time**, allowing a later fresh reservation.
- A confirmed or uncertain epoch leaves a minimal identity/tombstone record after event TTL and physical ClickHouse deletion. Identity records have no automatic age cleanup and are not promised to be permanent. Retain them while replay or recovery requires recognition, periodically review replay-source control and continuing need, and require a separate approved decision for any later horizon or removal. Organization deletion or privacy erasure first closes the affected scope and inventories every replay source; silently deleting only the identity record is forbidden.
- The processor resolves every `(project, environment, event_id)` in one bounded read through a read-only `EventAdmissionPort` before symbolication or writing. It requires exact scope/content-digest matches and uses the returned per-event times. Missing/mismatched records fail closed without ClickHouse writes; transient index unavailability retries without ACK. New publishes require index coverage, while only drained pre-upgrade messages may use the legacy single envelope admitted time.

Thus a normal SDK rebatch such as `[oldEvent, newEvent]` preserves `oldEvent`'s original time while assigning a fresh time only to `newEvent`; it does not reject or drop the new event. Quota still counts the complete canonical envelope, not unique events.

Backfill the index from retained ClickHouse versions, JetStream, and approved backups before retention activation, then observe shadow indexing for at least the full SDK outbox age plus the configured broker/operator replay-recovery horizon. Preserve legacy zero as zero; conflicting admission values are a coverage failure, not permission to choose min/max arbitrarily. If any possible replay source or historical cohort is unaccounted for, first-admission coverage is unproven: close the affected scope to admission, reads, processing, and outbound delivery, and keep logical/physical retention disabled. Do not open a restored/admission path as covered. No current repository capability proves this coverage.

### 4.3 Managed digest-key custody and identity erasure

Use versioned managed keys; the exact service remains unselected. Rotation signs new records with the current key version, while existing-event verification uses the row's stored old version, so an unbounded rewrite is unnecessary. Retain old verification capability while any live record or restorable copy references it. Independently protect recovery materials, version-specific known answers, and the minimum trusted policy revision outside the database snapshot's rollback domain; manifests carry versions, not secrets. Tests must prove old-digest verification after rotation, new writes with the new version, recovery from independent custody, and rejection of a signed old policy below the trusted revision floor.

If a required key, recovery material, policy, or revision floor is unavailable, close the affected scope: no duplicate-content bypass, automatic rekey, or assumption that ClickHouse contains every historical payload. Reopen only after exact-version known-answer and coverage checks pass. A bounded offline re-digest is a separate owner-approved migration requiring complete source coverage and old/new digest verification; incomplete payload history remains uncovered. Unrecoverable key loss leaves the scope closed rather than silently weakening identity.

| Erasure case                                 | Direction and consequence                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retain minimal identity records              | **Selected reference direction.** Keep only scoped UUID, versioned digest, first-admission time, minimum epoch/state, and required links. No permanent promise and no automatic age deletion while replay sources are uncontrolled; review source control and retention need periodically. Privacy, purpose, access, and measured cost remain activation gates. |
| Erase identity for an affected scope         | First close admission, reads, processing, and outbound delivery, then inventory queues, caches, artifacts, manifests, and backups. Closure is not erasure. Removal requires a separately approved runbook proving every replay source is controlled or purged; otherwise keep the scope closed and records retained.                                            |
| Delete identity records without those checks | Rejected: later batches/restores can resurrect erased evidence. A non-UUID barrier can guard deployment but cannot classify an unindexed old event or substitute for source control. No stage name or key rotation makes this safe.                                                                                                                             |

The owner must still approve the production privacy/erasure model, exact key service, named custodian/recovery personnel, and acceptable historical proof. If erasure and anti-replay cannot both be satisfied, keep the affected scope closed and do not enable logical/physical retention.

## 5. Atomic admission sequence

### 5.1 Happy path

1. Enforce the existing raw body limit, key shape, and global capacity guard.
2. Resolve the write key, including stable key ID, and apply existing origin policy.
3. Perform depth, schema, canonical envelope-byte, single-event-byte, and complete project/environment scope validation. Invalid requests never reach reservation.
4. Compute item count, canonical bytes, unambiguous submission ID, and keyed content digests.
5. In one transaction, revalidate the active key/scope, reconcile the event-level index, check and reserve every quota, and acquire the reservation cycle's single publish lease with a new fence/attempt token. Confirmed duplicates return success without another deduction or publish.
6. Only that fence/token owner publishes, using the stable submission `msgID` and reservation candidate time. A caller that does not own the active lease never publishes.
7. Finalize the attempt with a fenced compare-and-swap. After a known JetStream ACK return `202`; failure of the accounting confirmation cannot turn durable admission into a misleading failure. Stale results cannot clear the lease or change shared usage.
8. Processing batch-resolves each event's preserved first-admission record and remains asynchronous and at least once.

### 5.2 Atomic SQL behavior

For a new submission, one transaction must:

- lock/insert the reservation and wait out concurrent insert races;
- lock project monthly usage, project buckets, key buckets, then event IDs in one documented order;
- revalidate the unrevoked key and project/environment binding;
- use `clock_timestamp()` and UTC `date_trunc` from PostgreSQL, never `sentAt`, browser time, or an ingestion replica clock;
- refill with exact numeric arithmetic, cap at capacity, and round so no fraction creates a free event/byte;
- test all key/project event/byte constraints before applying any deduction;
- insert the monthly reservation, event-index links, and bucket deductions together, or roll back all of them.

For an existing reservation, lock it first. A digest mismatch is a conflict. A confirmed match returns duplicate success with no deduction. An active unexpired lease returns `503 admission_in_progress` with `Retry-After` bounded by its remaining lease and never authorizes a second publisher. Lease duration covers the configured broker timeout plus grace and uses PostgreSQL time.

When a lease expires, a new acquisition increments the fence, marks the prior attempt and reservation **uncertain**, and issues a new token. A responsive owner that times out uses its current fenced CAS to mark its own attempt/reservation uncertain and clear its own lease; a crashed owner requires lease expiry/takeover. Timeout or crash never releases usage. Attempt completion mutates the shared reservation only with `UPDATE ... WHERE reservation_cycle = ? AND fence = ? AND attempt_token = ?`; a stale fence/token can record only attempt-local evidence for reconciliation, not confirm, release, refill, or change the active lease.

A `released` reservation means every attempt in that cycle was definitively not stored and no earlier attempt was ambiguous or acknowledged. Its candidate time is cleared as an accepted time. An identical later submission starts a new reservation cycle: revalidate all quotas, charge the **current** UTC month and buckets atomically, and assign a fresh candidate time to events that have no prior accepted/uncertain epoch. Previously accepted events still retain their own original event-level times. If the current check fails, return `429` and leave the old cycle released with no publish.

Two ingestion replicas therefore serialize ownership and counters on PostgreSQL, not a process-local mutex. Deadlock retries repeat the complete function with the same submission ID; they never execute a partial reserve followed by a compensating client-side update.

In the **proposed online shadow mode (not authorized)**, actual reservations and monthly usage would be recorded and every candidate constraint evaluated, but a limit failure would emit bounded `would_reject` while publishing remains allowed. Monthly counts may exceed the candidate; burst buckets record the deficit without becoming negative debt. The first enforced month would start at a clean UTC boundary, so shadow overage is not carried into it. Current approval covers only offline synthetic evaluation and does not permit this deployed behavior.

### 5.3 Rejection and response contract

On any exhausted key/project bucket or monthly allowance:

- no JetStream publish occurs;
- no monthly event/byte allowance is consumed by the rejected attempt;
- no partial envelope or item is accepted;
- the response is the same bounded shape for every limiting replica.

Example:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 17
Access-Control-Expose-Headers: Retry-After
Content-Type: application/json

{
  "error": {
    "code": "rate_limited",
    "message": "The project admission limit has been reached.",
    "scope": "project",
    "window": "monthly",
    "resource": "bytes"
  }
}
```

`Retry-After` is the ceiling of the longest deficit/refill duration or seconds to UTC month reset, with a one-second minimum. The body does not reveal other projects, raw keys, SQL state, event IDs, or private payloads. Rejection metrics use stable internal IDs and bounded aggregation rather than per-request payload logs.

A quota-store outage returns `503 quota_unavailable`; global disk protection returns `503 capacity_unavailable`. Both may carry `Retry-After`. Neither silently switches to `off` or `shadow`.

## 6. Publish uncertainty, idempotency, and reconciliation

### 6.1 Fenced reservation state machine

| Outcome                                                                                                                                       | Shared-state action                                                                       | HTTP/retry behavior                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current owner receives ACK; fenced CAS succeeds                                                                                               | `confirmed`; linked event epochs remain unchanged                                         | `202`; identical retry returns success with no new charge/publish.                                                                                              |
| ACK arrives but CAS is stale or accounting fails                                                                                              | Keep conservative state; positive evidence is attempt-local only                          | Known durable admission still returns `202`; a current/reconciled attempt can confirm once, but a stale result cannot mutate usage.                             |
| Current first attempt receives a synchronous refusal proving this attempt was not dispatched/stored, with no earlier ambiguous attempt or ACK | `released`; decrement only the original month's reservation and reconcile event links     | Return retryable `503`. A later submission starts a new cycle with fresh quota checks/current-month charge and no inherited accepted time.                      |
| Refusal follows any timeout, lease takeover, uncertain attempt, or ACK evidence                                                               | Set/retain `uncertain`; **never release**                                                 | The earlier ambiguity is sticky across every later attempt and month. Only positive durable evidence or an operator proof covering all attempts can resolve it. |
| Publish timeout, disconnect, crash, or lease expiry                                                                                           | Clear/take over only through fenced acquisition; mark attempt and reservation `uncertain` | `503 admission_unavailable` if respondable. Retry keeps the same candidate time and original month's charge.                                                    |
| Another caller meets an active lease                                                                                                          | No state change and no second publish                                                     | `503 admission_in_progress` with bounded `Retry-After`.                                                                                                         |
| Quota reservation fails                                                                                                                       | No reservation/event-link mutation and no publish                                         | `429` for exhaustion; `503` for infrastructure.                                                                                                                 |

Burst deductions are not refunded on publish failure. Confirmation/release targets the reservation cycle's original UTC period. An original-month release followed by a next-month retry charges the new month; an uncertain original-month retry does not charge the new month. Previous accepted events in either case retain their event-level first-admission times.

### 6.2 Reconciliation and required counterexamples

A bounded worker reads unresolved reservations/attempts and emits age/usage metrics. Positive broker evidence can confirm a submission even when its owner result was stale, but the stale owner itself cannot perform the shared-state transition. Work-queue or ClickHouse absence is never non-admission evidence: messages may be consumed, terminated, or expired. PostgreSQL stores no payload, so the reconciler cannot republish a crashed request. Operator release requires evidence that **every** attempt across the cycle was not stored, checks linked event epochs, and records actor/reason/evidence without private payloads. Pending/uncertain charges cease limiting the next UTC month naturally but remain visible for reconciliation.

Required concurrency case: caller A owns fence 1, publishes successfully, and loses the ACK; its lease expires. Caller B acquires fence 2, which makes A uncertain, then receives a definitive refusal. B's refusal proves only B's attempt and cannot release A's reservation. A late result from fence 1 cannot mutate fence 2 state. If B had a stale fence after C acquired fence 3, B likewise cannot release C's state. Any positive ACK evidence prevents release; a subsequent valid ACK confirms once. Tests must include concurrent ACK-loss/refusal, lease takeover, stale CAS, cross-month retry, and a released-cycle retry that is charged again and receives a fresh time only for never-admitted events.

## 7. SDK and CORS implementation

### 7.1 Failure classification

Extend the internal transport error with bounded `status`, machine `code`, `retryAfterMs`, and classification. Read only a small JSON error body; never copy the raw body into `onError`. Missing/malformed headers or bodies use safe defaults.

| Failure                                                         | Delivery action                                                                                                                         |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Network error, invalid successful response, `408`, `429`, `5xx` | Restore the same ordered records and retry within existing queue/outbox bounds.                                                         |
| `400`, `401`, `403`, `409`, `413`                               | Do not retry. Remove the batch's persisted urgent copies and report one sanitized error.                                                |
| `429` or `503` with valid `Retry-After`                         | Next attempt is no earlier than the header lower bound, plus jitter; do not count a fast loop against the eight-attempt outbox ceiling. |
| Monthly quota delay beyond outbox age                           | Existing 24-hour expiry and queue eviction still apply; report drops. Do not imply eventual guaranteed delivery.                        |

Retry scheduling uses `max(existing exponential backoff, server Retry-After)` and adds bounded jitter **after** that lower bound. Reconnect may trigger evaluation but cannot reset the server bound. Ordinary, immediate, batch-ready, page-hidden, and `pagehide` sends all consult the same gate. A timer wakes at most every 60 seconds to reevaluate long delays without scheduling a JavaScript timeout beyond its safe range or sending early.

Waiting for `Retry-After` is not a send attempt. Each completed `429` response still follows the existing failed-attempt/outbox accounting, while its server-supplied delay prevents a fast retry loop; actual attempts, queue/outbox capacity, and 24-hour age remain bounded. A permanent response removes only the rejected batch; later new captures may still be attempted and rejected according to server policy.

### 7.2 CORS

Add `Retry-After` to `Access-Control-Expose-Headers` on ingestion responses. Continue allowing only POST/OPTIONS and required headers. OPTIONS performs no quota reservation and has no `Retry-After` authority.

A preflight does not contain the actual `X-Spectro-Key` value, so it cannot replace the POST's key/origin authorization. The POST must still enforce the key's allowed origins and project/environment binding. An empty origin allowlist retains its current meaning; a non-empty list fails closed. Caddy remains a reverse proxy and must not strip `Retry-After` or the expose header.

### 7.3 Compatibility rollout

Release SDK classification before server enforcement. Test both current SDK behavior and the updated SDK against `429`: old clients use bounded generic retries and ignore the header; new clients must never send earlier than it. Do not gate correctness on trusting `context.sdk.version`, which is event data rather than an authenticated transport capability.

## 8. Usage API and Console

Propose an authorized read endpoint such as `GET /v1/projects/:projectId/usage`. The response contains:

- policy revision, enforcement mode, and `generatedAt`;
- UTC period start/reset;
- for events and canonical bytes: confirmed, pending, effective limit, and `remaining = max(limit - confirmed - pending, 0)`;
- optional per-environment breakdown sourced from the same reservations;
- previous-period pending reconciliation count when nonzero.

Use exact integer JSON fields and explicit `bytes` units. The UI may format MiB but must not silently mix decimal MB and binary MiB. Labels are **Admitted events**, **Admitted envelope bytes**, and **Pending reconciliation**—not “unique events stored,” “ClickHouse disk,” or “billable usage.” There is no price or payment action.

Authorization resolves project to organization on every request and requires `project:read`; cross-project and unknown-project requests use the existing non-enumerating denial behavior. Responses are bounded and `no-store`. Owner/Admin may navigate to non-secret key management; Member/Viewer usage read does not grant key or policy mutation. V1 policy overrides are operator actions with audit, not a new self-service permission.

The Console shows a current-period summary, reset time, pending explanation, limit-reached state, and a link to the real ingestion/API guide. It does not claim that increasing a limit is available or that data remains queryable until physical merge completes.

## 9. Tenant isolation and abuse controls

- Revalidate key ID, revocation, project, and environment in the reservation transaction so revocation racing with the initial lookup cannot acquire new allowance.
- The per-key bucket limits one exposed/rotated key's burst; project buckets and monthly quotas aggregate all keys/environments so creating another key cannot multiply entitlement.
- A compromised browser write key can still intentionally consume its project's allowance. Origin restrictions, rotation/revocation, rejection monitoring, and project caps limit but do not eliminate this documented public-key risk.
- New keys do not reset monthly usage or submission identity. Key rotation preserves project quota and identical-retry deduplication.
- Global body/concurrency limits, the disk guard, and bounded PostgreSQL pool/timeouts protect shared infrastructure. Per-tenant quota cannot substitute for edge protection against invalid-key floods.
- Do not log raw keys, authorization headers, origin lists with private development URLs, rejected payloads, event content, OIDC tokens, or onboarding secrets. Audit stable resource IDs and bounded reason codes only.
- Self-serve creation, when separately enabled, uses verified OIDC subject, enabled Spectro user, same-origin/CSRF checks, transactional creation caps, and idempotent retries. Verified email is not proof of a trustworthy tenant.

## 10. Trusted-time retention design

### 10.1 Deadline and legacy rows

For policy interval `R` and approved cutover `C`:

```text
retention_anchor_ms = admitted_at_ms > 0 ? admitted_at_ms : C
retention_deadline_ms = retention_anchor_ms + R
logically_expired = retention_deadline_ms <= effective_trusted_now_ms
```

`C` is one migration constant, not each replay's processing time. Existing zero rows therefore receive a full interval from cutover but cannot live longer through replay. Do not copy `C` into `admitted_at_ms`; regression logic must continue to see those rows as historical-only. After cutover, new publishers must always supply valid positive admitted time; a new zero value is an internal contract failure, not a reason to use client time.

Offline events use their eventual first event-level reservation time, not their old event timestamp. The existing SDK outbox remains bounded to 24 hours. Reordered, overlapping, or later batches and JetStream redelivery retain that original per-event time; an envelope-level `admitted_at_ms` is never copied wholesale onto every item.

Before any symbolication or ClickHouse append, the processor batch-resolves every item through `EventAdmissionPort` and verifies scope/content digest. It skips expired events before creating new symbolication decisions or issue observations, processes every unexpired event, and ACKs only after all required unexpired writes/decisions are durable. For an unexpired error, ADR-059's decision-first ordering still applies. The observer receives only unexpired events with their original admission time, so ADR-062 cannot reopen an issue because a rebatch renewed time. Its `(project, environment, fingerprint, event_id)` observation deduplication remains a separate guard; legacy zero remains `historical_only`.

A rebatched old event therefore cannot replace a ClickHouse row with a fresher deadline even though `processed_at_ms` advances. After physical deletion, its retained minimal identity record still supplies the expired time and the processor skips it, while a genuinely new event in the same envelope is written normally. Existing index/artifact/observation records are reused, not rewritten. Historical cohorts lacking trustworthy index coverage close the affected scope and remain an activation gate rather than an implicit claim of protection.

### 10.2 Logical expiry

Centralize the predicate in every bounded read: event explorer, session drill-down, issues/occurrences, performance, network, release health, live polling, time series, alert thresholds, and MCP calls through the Product API. **Every request and every cursor page computes a fresh trusted expiry clock.** A cursor carries only the authorized query and keyset position; it never carries or controls `asOf`, retention policy, recovery floor, or expiry time. Pagination is not a frozen snapshot across TTL.

`effective_trusted_now` is recomputed per request as the maximum of the API's synchronized server time and the current PostgreSQL recovery floor. ClickHouse receives it as a new parameterized timestamp. Infrastructure NTP/skew checks are mandatory; a clock ahead of the approved skew blocks processor/physical-retention startup rather than deleting early. A cursor containing any past/future expiry metadata is rejected; no cursor value can alter the expiry predicate, reveal expired rows, or hide live rows.

Processor expiry uses the same current-time policy independently of cursor pagination. A row may legitimately disappear between two pages when its deadline passes; stable keyset ordering prevents that from duplicating the remaining page items, but no cross-page membership guarantee is claimed.

### 10.3 Physical TTL

Only after logical expiry and recovery gates pass, add a row TTL equivalent to the deadline expression. Expected semantics:

- expired rows disappear logically at the API deadline even while still physically present;
- ClickHouse removes physical rows during later merges; no immediate disk-reclaim promise is made;
- whole-part deletion occurs only when the entire part is eligible; monthly client-time partitions can contain mixed admission deadlines;
- `system.parts`, merge/mutation errors, TTL lag, disk-free trend, and expired-visible-count are monitored;
- production `MATERIALIZE TTL`, `OPTIMIZE FINAL`, and manual mutations are not routine rollout steps. Any exceptional backfill requires its own resource plan and approval.

The ClickHouse DDL and API policy helper derive from one reviewed policy version/cutover. Tests compare their boundary results at exactly before, at, and after the deadline to prevent drift.

## 11. Storage, backup, restore, and non-resurrection

### 11.1 Independent ownership

| Store                                 | Event-TTL relationship                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ClickHouse `events_v1`                | The only store governed by this event logical/physical retention interval.                                                                                                                                                                                                                                                                                                                                                                    |
| JetStream                             | Existing work-queue ACK, stream-size, delivery, and recovery policies remain independent. It is not an event archive or quota ledger.                                                                                                                                                                                                                                                                                                         |
| PostgreSQL usage/audit                | Confirmed/released reservation/link cleanup has its own candidate 400-day minimum and recovery constraints; pending is not age-deleted. Event first-admission rows and confirmed/uncertain identity records have no automatic TTL and no permanent-lifetime promise. Their ongoing growth, UUID/HMAC privacy, managed-key custody, periodic replay-source review, and erasure behavior are explicit activation decisions. No billing meaning. |
| ADR-059 decisions/artifacts           | Retain decisions and every referenced artifact/blob for the complete JetStream redelivery and operator-recovery horizon. Event deletion does not relax `ON DELETE RESTRICT` or permit regrouping on replay.                                                                                                                                                                                                                                   |
| ADR-062 observations/lifecycle/alerts | Keep occurrence deduplication, resolution watermarks, history, and delivery idempotency for their own replay/audit horizons. An expired event row does not reopen, resolve, erase, or re-notify an issue.                                                                                                                                                                                                                                     |
| Release metadata/blobs                | Separate artifact quota/lifecycle; not garbage-collected merely because related events expire.                                                                                                                                                                                                                                                                                                                                                |
| Backups                               | Immutable backup schedule/retention is independent. A backup is not rewritten to mimic live TTL, but its restored reads must obey current expiry.                                                                                                                                                                                                                                                                                             |

### 11.2 Checkpoint manifest additions

Record source/image and migration versions, quota policy revision, reservation counts by state and UTC period, retention policy/cutover, trusted backup cutoff, recovery floor and minimum trusted policy revision, JetStream admission/processing positions, ClickHouse logical/physical counts, event-index/identity high watermarks and replay-source coverage, protected digest-key versions, version-specific known-answer references, and protected artifact/ledger references. Keep required key-recovery materials and the minimum revision under independent custody outside the snapshot rollback domain. Do not include raw keys, payloads, secrets, or expanded environment files.

Independent PostgreSQL/ClickHouse snapshots still are not a distributed transaction. Preserve pending reservations conservatively rather than resetting them because a ClickHouse export lacks rows. Restored quota usage comes from the PostgreSQL checkpoint, not inferred from ClickHouse counts.

### 11.3 Restore sequence

1. Restore into isolated, non-public resources using the existing custody/encryption rules.
2. Before API, ingestion, processor, or physical TTL starts, validate synchronized time and restore the current authenticated retention policy. Set the recovery floor to at least the recorded backup cutoff and previous floor, and verify it against the independently protected minimum trusted policy revision. An old backup or old signed policy cannot lower that floor.
3. Apply compatible migrations and the current logical-expiry predicate. Old application binaries without that predicate remain blocked.
4. Prove that restored event-index/identity coverage is at least as complete as every retained JetStream, ClickHouse, backup, cache, and allowed client-replay source, and restore every required digest-key version from independent custody using known-answer checks. If this cannot be proven, close the affected scope with admission, reads, processing, outbound delivery, and retention disabled; the recovery floor alone cannot reconstruct first admission.
5. Reconcile pending/uncertain reservations without auto-release from absence. Confirm that existing usage, keys, organizations, event epochs, and policy revisions align by stable IDs.
6. Verify an unexpired control event and an expired/rebatched cohort through every real API surface. Expired rows must remain invisible even if physically restored, and every cursor page must use the current expiry clock.
7. Start the processor against a controlled non-empty broker fixture. Expired and overlapping-batch redeliveries must not become visible or extend per-event deadlines; an unexpired duplicate converges with unchanged `admitted_at_ms`, and a new event sharing its envelope is retained.
8. Permit physical TTL only after logical checks pass. Record eventual physical deletion and disk behavior separately; backup bytes themselves remain protected.
9. Do not open public ingress or real outbound notifications during the drill. Failed checks leave the capacity/deletion/self-serve gates closed.

Rollback from logical expiry can disable future enforcement only by an explicit reviewed policy decision; it must not selectively reveal already expired cohorts to one stale API binary. Rollback after physical deletion stops future deletion but cannot recreate reclaimed rows. Restoring an older backup for disaster recovery still follows the non-resurrection rules rather than becoming a retention bypass.

## 12. Existing-project protection

- Online shadow is unapproved. If later authorized, deploy `off -> shadow -> enforce` per project, with `off` prohibited as a substitute for the public self-serve gate.
- Publish actual limits only when enforcement matches them. The offline evaluation values are not public entitlements.
- Under a separately approved online rollout, give existing projects an announced effective date and at least one complete UTC shadow cycle. Start the first enforced allowance at a clean UTC month boundary; do not fabricate previous usage from ClickHouse.
- Review projects already above a candidate limit and assign an explicit operator-reviewed policy rather than unexpectedly rejecting all traffic at deployment.
- Give legacy zero-admission rows the full selected interval from `C`. No old partition is physically deleted in the same rollout that introduces the fallback.
- Quota rollback preserves ledgers; TTL rollback cannot restore physically deleted data. Self-serve creation caps never retroactively delete existing organizations, projects, environments, or keys.

## 13. Flags, permissions, and observability

Proposed operational switches are intentionally independent:

| Switch                 | Values/default                                | Guard                                                                                             |
| ---------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Quota mode             | `off` / `shadow` / `enforce`; default `off`   | Offline evaluation does not authorize online shadow or enforcement; each needs separate approval. |
| Retention mode         | `off` / `logical` / `physical`; default `off` | The 30-day model approves neither; logical and physical activation require separate gates.        |
| Self-serve             | `off` / `waitlist` / `oidc`; default `off`    | `oidc` requires a separate owner activation decision after all prerequisite gates.                |
| Outbound notifications | Existing independent controls                 | Recovery drills keep real outbound delivery disabled.                                             |

Monitor reservation latency/error rate, lock contention, pool saturation, `429` by bounded scope/reason, pending age/count, duplicate success, ACK uncertainty, reconciliation actions, SDK retry compliance in real-browser tests, disk usage on every volume, logical expired-visible violations, physical TTL lag, and restore discrepancies. Metrics and logs never contain raw credentials or private event payloads.

## 14. Capacity measurement gates

### Gate C0 — isolated synthetic evaluation only

Use fresh disposable offline PostgreSQL/ClickHouse resources. Storage-only probes may use synthetic rows directly. Admission experiments require protocol-valid synthetic fixtures. Do not use real customer rows, copied backups containing customer data, production/staging credentials or connections, live NATS/Auth0, deployment, online shadow, registration, or deletion. Use the approved 100,000-event/250 MiB monthly model and 30-day retention model; test the 100-item/1 MiB maximum envelope, reordered/overlapping batches, duplicates, key rotation, legacy zero, and fenced failure fixtures.

The owner selected the normalized minimal identity index with text project/environment scope and explicit reservation links as the reference direction. Keep the alternatives visible for cost comparison, not as equally approved persistent designs:

| Option                                                                                     | Trade-off and consequence                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Normalized event index + text scope + reservation links — selected reference direction** | Preserves mixed-batch and release semantics, but has the highest write/read, storage, key-custody, and backup cost. This direction does not approve persistent identity or PR2; missing evidence closes the affected scope. |
| Compact event index with equivalent atomic release proof                                   | May reduce link storage, but is acceptable only if it passes every A-lost-ACK/B-refusal and overlapping-batch case. A space saving that deletes needed attempt evidence is not equivalent.                                  |
| No durable event index                                                                     | Rejected for retention: overlapping batches can renew time and physical deletion can resurrect evidence. Choosing this path keeps logical/physical retention disabled.                                                      |

The [PostgreSQL storage probe](./QUOTA_INDEX_PROBE_2026-12.md) measured 38.4 MiB for 100,000 synthetic identities and 100,000 links combined, and 248.9 MiB for 1.2 million identities alone. These storage-only fixtures do not exercise admission or complete C0. The [existing ClickHouse sensitivity appendix](./QUOTA_STORAGE_PROBE_2026-12.md) is separate evidence.

The [scope-mapping recovery probe](./QUOTA_SCOPE_RECOVERY_PROBE_2026-12.md) records isolated synthetic controls across two projects and two environments for missing, duplicate, remapped, and cross-tenant identity/link/store/usage references in the text-scope prototype: every affected scope quarantines and denies admission, processing, and visibility with unchanged mapping rows. It is implementation self-verification only; independent reproduction of these scope-mapping controls, compact-map mapping, and cross-store checkpoint evidence remain open. The separate offline capacity evidence has been independently reproduced at `ea247cc` as recorded in the matrix and capacity probe; that does not independently reproduce these scope-mapping controls.

**Required evidence:** exact source/schema revision, database versions and host/container resources, generator and seed/mix, synthetic-only and isolation attestation, SQL/query plans, row/link counts, table/index bytes, transaction and processor-read p50/p95/p99, concurrency/lock waits, failure cases, old-key verification after rotation, and reproducible commands. Retain failed runs. Do not report a single latency as production capacity.

**Cost model, not a forecast:** for `U` unique scoped events, `A` event-to-reservation links, and measured all-in bytes `B_event`/`B_link` including indexes and MVCC overhead, estimate `monthly_index_bytes ≈ U*B_event + A*B_link + policy/bucket state`. Show 1-month and 12-month accumulation scenarios, plus the 30-day retention model, as arithmetic extrapolations only, including processor reads/envelope and backup/key-custody copies. Identity records can accumulate by cohort and have no automatic age-based deletion while replay sources remain uncontrolled. Budget indexes, links, pending/uncertain reservations, WAL, backups, and parallel restore space explicitly. Never infer ClickHouse disk from canonical bytes using a fixed factor.

**Proposed acceptance:** an independent reviewer reproduces the evidence and identifies uncertainties; the owner then decides whether the persistent architecture may proceed. For the offline synthetic capacity evidence, independent QA reproduced the committed capacity probe at `ea247cc` (full pass, `21/21` guard tests, `5/5` smoke, `3/3` concurrency regressions, and both early-exit phases retained partial evidence; single-host isolated, non-production), and independently verified the three metering fixes at `6eb3b77`; the original intermittent flake was not uniquely root-caused. This is reproduction of capacity evidence only, not C0 owner acceptance or a production approval. The disposable prototype has separate authorization. C0 does not approve production thresholds, online shadow, enforcement, retention, or registration. Deferring owner acceptance means PR2 stays blocked and the existing system remains unchanged.

**Roles (responsibilities only; no person assigned):**

| Unassigned role          | Required responsibility                                                          |
| ------------------------ | -------------------------------------------------------------------------------- |
| Measurement operator     | Build synthetic fixtures, run isolated probes, preserve raw evidence.            |
| Implementer              | Propose schema/state-machine changes only after authorization.                   |
| Independent reviewer     | Reproduce concurrency/correctness and challenge cost/coverage claims.            |
| Key custodian            | Own rotation, old-key availability, loss recovery, and custody evidence.         |
| Privacy/erasure reviewer | Decide whether tombstones/barriers and backup behavior are acceptable.           |
| Recovery operator        | Prove restore coverage without production access.                                |
| Owner                    | Make each explicit go/no-go decision; evaluation approval alone is insufficient. |

### Evidence already on hand

The [C0 decision brief](./QUOTA_C0_DECISIONS_2026-12.md) compares identity layouts and links the synthetic recovery and protocol controls. It records open questions without changing ADR status.

The [local sensitivity appendix](./QUOTA_STORAGE_PROBE_2026-12.md) records two consistent isolated offline runs against fresh ClickHouse 26.3.33.24 instances. At 10,000 rows, 64-, 1,024-, and 8,192-character payload values produced respectively 1,388,156, 6,393,790, and 43,631,421 bytes on disk. It demonstrates payload sensitivity only. It bypassed ingestion validation and did not measure representative event mix, concurrent tenants, latency, merges over time, JetStream, PostgreSQL, artifacts, backups, or TTL.

### Offline acceptance matrix and gate mapping

Every row uses fresh isolated synthetic resources. Status describes evidence on hand as of 2026-12-27, including independent QA reproduction of the PostgreSQL-only scope-mapping, definer-permission, and synthetic key-loss/stale-policy-floor controls at `aee3fa0` and offline capacity evidence at `ea247cc`; no row authorizes PR2, production thresholds, or activation. Gate labels preserve the existing sequence: C0 completion does not satisfy C1–C4. A missing or failed check closes the affected scope and leaves the dependent gates blocked.

| Scenario                                           | Required offline fixture and acceptance evidence                                                                                                                                                                                                                                                                                                                    | Evidence status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C0 — Cross-tenant scope/mapping damage             | Use at least two projects/environments. Inject missing, duplicate, remapped, and cross-tenant scope/event/link references. Prove no cross-tenant charge, visibility, or replay; affected scopes close on mismatch. The selected text layout has no integer map, but any future compact alternative must also prove immutable bidirectional mapping through restore. | **Offline synthetic controls independently reproduced for text-scope prototype at `aee3fa0`; C0 owner acceptance, compact-map (if ever reconsidered), and trusted external checkpoint custody remain open.** The isolated text-scope prototype injects missing, duplicate, remapped, and cross-tenant identity/link/store/usage/write-key/policy/attempt references across two projects and two environments; affected scopes quarantine and deny admission, processing, visibility, and mutation. Independent QA at `aee3fa0` reproduced the full `./experiments/quota-admission/run.sh` suite (`531` `ok -`: `506` SQL + `25` harness, mapping manifest `efeaa898...`, ACL snapshot `75304121...`, all 7 `SECURITY DEFINER` revocations, valid-argument `processor_apply` denial, write-key/policy and duplicate/non-contiguous attempt-fence regressions) plus disposable adversarial controls confirming out-of-range attempt fences (`{0,2}` and `{2,3}` with `cycles.fence = 2`) quarantine and symmetric write-key swaps quarantine only when an expected checkpoint digest is supplied (opening without it, confirming the documented structural blind spot). Orphan attempts via FK bypass cannot be scope-attributed, compact-map coverage is unimplemented, and trusted external checkpoint custody remains open (see [probe](./QUOTA_SCOPE_RECOVERY_PROBE_2026-12.md)). |
| C3 — Cross-store recovery                          | Take a documented PostgreSQL/ClickHouse/JetStream checkpoint cut with a non-empty broker, pending/uncertain holds, old and new control events, and real outbound suppression. Preserve quota holds and per-event anchors; prevent expired/replayed resurrection; close every scope with inconsistent coverage.                                                      | **Not complete.** QA restored only PostgreSQL into another database on the same quiescent server. That is not disaster recovery or an independent failure-domain test. The scope-mapping probe is PostgreSQL-only and does not reproduce a cross-store cut.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| C0/C3 — Key loss and stale policy floor            | Remove or corrupt an old key version, recovery material, and minimum trusted revision in separate cases. Dependent scopes must close; exact-version independent recovery and known answers must pass before reopening; signed old policy below the floor is rejected; no silent re-signing or latest-key fallback.                                                  | **Offline synthetic controls independently reproduced at `aee3fa0`; managed KMS, independent failure domains, and durable external custody remain open.** Independent QA at `aee3fa0` reproduced the synthetic key-loss/known-answer failures, mixed-version scope quarantine, `stale_policy` floor rejection, `policy_authentication_failed` tampered-signature rejection, and source/restored retirement barriers inside `./experiments/quota-admission/run.sh`. No managed service, independent key failure domain, durable external monotonic floor storage, or real custody recovery was tested.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| C3 — Old backup and retirement/erasure             | Restore pre-rotation and pre-retirement backups against the current independent policy floor and newer identity/erasure checkpoints. Retired scopes stay closed, expired rows stay invisible, uncertain holds survive, and old media cannot bypass current coverage or source-control decisions.                                                                    | **Not complete.** Same-server PostgreSQL restore did not exercise current cross-store policy, retirement, erasure, or replay controls.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| C0 model / C1 host — Capacity and parallel restore | On the intended host class, measure identity indexes, links, pending/uncertain reservations, WAL, protected backups, maintenance growth, and a simultaneous full restore. Record bytes, latency distributions, lock/contention behavior, and multi-tenant skew; compare against an explicitly approved total budget.                                                | **Offline synthetic capacity evidence independently reproduced for C0 prototype scope; C0 owner acceptance and C1 remain open.** The [offline capacity probe](./QUOTA_CAPACITY_PROBE_2026-12.md) measured the prototype ledger, identities, links, pending/uncertain records, WAL, protected synthetic backup, local parallel restore and one-month/twelve-month arithmetic scenarios in one fresh no-network container, with raw evidence in [`experiments/quota-capacity`](../../experiments/quota-capacity/RESULTS.md). Independent QA reproduced the committed capacity evidence at `ea247cc`: full profile passed, guard tests `21/21`, smoke `5/5`, concurrency regressions `3/3`, and both sampler early-exit phases retained partial evidence. This is single-host, isolated synthetic prototype evidence, not production evidence. Independent QA at `6eb3b77` independently verified the three metering fixes (combined WAL interval rate recomputation, after-load/after-lookup storage snapshot ordering, and `event_store` breakdown completeness); the original intermittent flake was not uniquely root-caused. Intended-host C1 measurements, C3 cross-domain/cross-store recovery, managed-key custody/service, and an owner-approved production budget, capacity ceiling, RPO, or RTO remain open, and C0 itself still requires owner acceptance.                 |

Independent QA reproduced the documented layout sizes, benchmark success counts, PostgreSQL archive size/hash, and restore fault-projection rows at baseline `398b36bbce2291dbe5cb04f3e8660b481523c710`. Its supplementary protocol/monthly-budget control was **not run** because dependencies were absent. The [decision brief](./QUOTA_C0_DECISIONS_2026-12.md#what-can-proceed) records the report basis and limitations; neither the original synthetic results nor that rerun is production evidence. Separate offline capacity evidence was independently reproduced at `ea247cc` (full profile pass, `21/21` guards, `5/5` smoke, `3/3` concurrency regressions, both early-exit phases retaining partial evidence; single-host isolated, non-production), and the three metering fixes were independently verified at `6eb3b77`; the original intermittent flake was not uniquely root-caused. Independent QA subsequently reproduced the hardened scope-mapping, definer-permission, and synthetic key-loss/stale-policy-floor controls at `aee3fa0` (`531` `ok -` assertions, mapping manifest `efeaa898...`, ACL snapshot `75304121...`, plus adversarial out-of-range attempt-fence and symmetric write-key swap boundary checks). C0 owner acceptance, trusted external custody/managed KMS, compact-map coverage (if ever reconsidered), C1, C3 cross-domain/cross-store recovery, and production budgets remain open.

### Gate C1 — representative workload on intended host class

C1–C4 are proposed later gates and are not authorized by the offline evaluation approval. Their execution requires the scope-specific owner decisions below.

Use validated synthetic events with documented distributions for errors (including symbolicated frames), performance, network, interactions, sessions/pages, and custom payloads. Include multiple simultaneous tenants, small-envelope part churn, maximum-size boundaries, month rollover bursts, duplicate/redelivered envelopes, and late offline events.

Record host/container resources, PostgreSQL reservation p50/p95/p99 and saturation, actual rejection by tenant, JetStream backlog/disk, ClickHouse active plus merge-peak disk and part counts, API query p95/p99 with `FINAL` and expiry predicates, and artifact/backup scratch space. Measure up-to-100-event index writes and processor reads, unique-event/identity growth, link cleanup, HMAC-key operations, and cumulative identity storage rather than assuming they are negligible. Include pending/uncertain reservations, WAL, backups, and parallel restore space. Compare shadow profiles rather than converting wire bytes to disk with a fixed multiplier.

### Gate C2 — race and failure evidence

Prove cross-replica atomicity, single publish ownership, fenced CAS, sticky uncertainty after ACK-loss/refusal races, identical-retry and overlapping-batch deduplication, revocation races, month rollover, crash points before/after publish/ACK/confirmation, and conservative reconciliation. Include a valid 100-item/1 MiB envelope against every candidate and both fully replenished/zero-token buckets. Load must include rejected-request floods so the quota store itself does not become an amplification vector.

### Gate C3 — retention and recovery evidence

On disposable data, measure logical deadline correctness, physical deletion lag, mixed-part behavior, merge-peak disk, and queries during deletion. Exercise reordered/overlapping batches, mixed old-plus-new envelopes, legacy zero, physical deletion followed by rebatch, and forged/expired cursor pages. Restore an expired cohort with non-empty JetStream, pending quotas, and complete/incomplete event-index fixtures; prove no query, replay, regression-alert, or restore resurrection and no loss of the new control event. Incomplete historical coverage must fail the activation gate. Existing bounded drills do not satisfy this new matrix by themselves.

### Gate C4 — explicit owner choices

Record runtime profile numbers separately from the approved offline evaluation inputs, actual TTL/cutover, disk thresholds, named operational/key/privacy/recovery ownership, deletion authorization, cumulative event-index/identity cost and erasure policy, exact managed-key service and loss recovery, and the evidence accepted for historical/replay coverage. Publish limits only after enforcement and UI agree. Physical deletion remains disabled until C0–C4 pass. Self-serve then needs its separate activation decision.

## 15. Phased PRs and acceptance

### PR 1 — this decision and implementation design

- ADR-067 remains Proposed; roadmap/index links resolve; local probe is included without inflated claims.
- Documentation formatting and local-link checks pass. No code/config/protocol, database, migration, deployment, or registration change.

### PR 2 — additive quota schema and shadow reservation

**C0 signed off on 2026-12-27; bounded default-off PR 2 authorized.** Following independent QA reproduction of offline capacity (`ea247cc`) and scope-recovery/definer-permission/key-loss (`aee3fa0`) controls, the owner recorded the following PR 2 baseline decisions while keeping C1–C4 and all live activation gates closed:

1. **Approved reference direction for default-off PR 2.** Minimal identity records use text project/environment scope and explicit event-to-cycle links. They are not promised to be permanent and have no automatic age-based deletion while replay sources remain uncontrolled; source control and retention need periodic review. PR 2 lands default-off (`off`) additive schema, `write_key_id` grant extension, least-privilege database functions, and contract/integration tests only—no deployed shadow mode, enforcement, or production access is authorized.
2. **Managed custody target selected.** **AWS KMS + Object Lock S3** is selected as the target custody and external policy-floor/checkpoint-digest store (outside the database backup rollback domain). PR 2 defines the custody port and local test adapter; switching to the managed AWS implementation is mandatory before any live activation.
3. **Fail-closed recovery and erasure sequence.** Missing identity, policy, key, or coverage evidence closes the affected scope. Identity erasure first closes that scope and inventories queues, caches, artifacts, manifests, and backups; closure alone is not erasure. A formal privacy/erasure runbook remains mandatory before any real traffic or physical deletion.
4. **Internal capacity baseline & C1 ceiling gate.** Internal evaluation continues with **100,000 events / 250 MiB per project per UTC month** and **4× storage headroom** (covering indexes, links, pending/uncertain reservations, WAL, protected backups, and parallel restore). No free tier is published; final numeric production budgets and RPO/RTO targets remain gated on C1 intended-host measurements.
5. Synthetic burst values remain test fixtures only; no production burst/monthly enforcement value is selected by PR 2.
6. **Least-privilege roles & interim separation.** PR 2 specifies least-privilege database/function/processor roles. In the pre-production phase, the project owner covers operational/recovery/privacy roles while enforcing **physical separation between database restore credentials and key/policy-floor approval**; independent dual-party sign-off is required before live traffic or physical deletion.
7. **C0 evidence accepted; C1–C4 preserved.** Independent QA reproduced offline synthetic capacity (`ea247cc`) and text-scope mapping, definer-permission, and key-loss/stale-policy-floor controls (`aee3fa0`). Intended-host C1, race/failure C2, cross-store/old-backup C3, and activation/deletion/self-serve C4 gates remain open and unwaived.

Renaming this stage an “offline probe,” “schema-only,” or “shadow” cannot bypass a missing decision. Only after the relevant approvals do the following acceptance criteria apply:

- Stable key ID reaches the internal grant; separate reservation role cannot read Console secrets or perform arbitrary table writes. Canonical submission/event encoding has ambiguity, key-order, delimiter, and digest-collision fixture tests.
- Real PostgreSQL tests cover concurrent same/different envelopes on multiple clients, deterministic lock order, exact event/byte boundaries, revocation/scope races, bucket refill, UTC rollover, and rollback with zero partial deduction.
- Every candidate accepts a valid 100-item/1 MiB envelope immediately from fully replenished key/project buckets in enforce-mode repository tests. A zero-token bucket returns finite `Retry-After` and later admits it; no candidate permanently rejects solely by burst capacity.
- Any separately authorized online shadow never returns a quota `429`; counters match independent expected fixtures. No online shadow is currently approved.

PR3–PR9 remain dependent on these decisions and their own explicit activation gates; none is authorized by the offline evaluation parameters.

### PR 3 — submission identity, publish outcomes, and reconciliation

- Real JetStream tests cover one active publisher, lease expiry/takeover, crash/timeout before publish, after publish before ACK, after ACK before confirmation, duplicate retry beyond the two-minute broker window, and key rotation.
- The A-lost-ACK/B-refusal case and stale fence-1/fence-2/fence-3 results never release earlier uncertainty. A later refusal cannot clear an earlier ambiguous attempt; valid positive evidence confirms once. Released retry rechecks/charges the current month and gets no inherited accepted time.
- Event-index and real processor-port tests cover reordered and overlapping batches, same-ID content conflicts, mixed old-plus-new envelopes, key rotation, and definitive release with another active link. Original per-event times survive every batch shape; missing/mismatched records do not write, and lookup outage produces no fallback row or ACK.
- Pending/uncertain survives absence and restore; no automatic release from work-queue or ClickHouse absence. Known ACK followed by accounting failure still returns `202`.

### PR 4 — SDK failure classes and CORS

- Unit and real-browser tests prove `429 rate_limited` plus exposed `Retry-After`, no early ordinary/immediate/reconnect/keepalive retry, jitter after the bound, and no long unsafe timer.
- Permanent errors remove only the rejected batch; `408`, network ambiguity, `429`, and `5xx` restore records. Outbox count/byte/24-hour/attempt bounds and privacy redaction remain intact.
- OPTIONS performs no admission or accounting. Actual cross-origin POST still enforces key origin and scope. Updated and legacy SDK behavior are both documented/tested.

### PR 5 — usage API and Console

- Every role with `project:read` can read only its own project's exact usage; outsiders cannot enumerate projects. Responses are no-store and contain no credentials or payload.
- Confirmed/pending/limit/remaining/reset match PostgreSQL fixtures through ACK uncertainty, release, duplicate, and month rollover. Units and “admitted, not unique stored/disk/billable” wording are explicit.
- Keyboard-accessible, responsive usage and limit states use TanStack Query for server state; no payment or unsupported upgrade CTA appears.

### PR 6 — quota enforcement rollout

This phase requires separate online-shadow and enforcement approvals; neither is granted by the offline evaluation decision.

- Existing-project shadow observation and effective-date/grace requirements are recorded; over-limit projects have reviewed policies.
- Real multi-replica integration proves atomic `429` with correct latest-constraint `Retry-After`, no JetStream message, and no allowance deduction on rejection.
- Canary/rollback returns to shadow without deleting ledgers. Public limits are still not opened to self-serve.

### PR 7 — logical expiry and legacy migration

Logical expiry and its migration/cutover require a separate approval; the 30-day evaluation model is not approval to hide or delete customer data.

- Tests cover positive admission, legacy zero with fixed cutover, old/future/adversarial client timestamps, offline retry, exact deadline, reordered/overlapping batches, and replay with newer processing time. Mixed old-plus-new envelopes retain the new event and cannot renew the old event or trigger ADR-062 regression.
- Every listed API/alert/MCP surface excludes expired rows using a fresh trusted clock on every page. Expiry between page 1/page 2 and forged past/future cursor metadata cannot expose expired rows or freeze TTL. Missing new admission metadata fails the internal contract rather than using client time.
- Restore drill proves an expired cohort is invisible before physical TTL is enabled and fails closed when event-index/replay coverage is incomplete.

### PR 8 — explicitly approved physical TTL

- The exact interval/cutover/deletion approval and C0–C4 evidence are linked before migration.
- Disposable ClickHouse tests cover row deletion during merge, mixed partitions, TTL lag, disk peak/reclaim, no forced unbounded optimization, and restore/non-empty replay non-resurrection. Rebatch after physical deletion preserves the expired tombstone while a new event in the same envelope is retained.
- ADR-059 decisions/artifacts and ADR-062 observations/history/deliveries survive according to their independent policies. Event-index/identity cumulative cost, privacy/erasure, historical coverage, and managed-key custody remain approval gates. Rollback documentation does not promise recovery of physically deleted rows.

### PR 9 — separately authorized OIDC self-serve vertical slice

1. Public CTA opens the approved signup/waitlist path; existing login and invitation flows remain unchanged.
2. Managed OIDC Authorization Code + PKCE returns to the existing same-origin session flow. Enabled user, verified required profile, state/nonce, CSRF, and continuation validation are enforced.
3. An idempotent onboarding transaction creates at most the approved organization/project/environment/default key resources with caps and audit. Refresh/retry cannot duplicate them; raw default key appears once and only its verifier is stored.
4. The Console presents the real ingestion endpoint and SDK setup, then a real browser sends a privacy-safe first event through HTTP ingestion -> JetStream -> processor -> ClickHouse.
5. The first event appears in the authorized explorer and admission usage changes correctly. A pending/not-yet-visible state is honest; onboarding never claims success from key creation alone.
6. Tests cover cross-tenant denial, revoked/disabled user, replayed onboarding, creation caps, origin/key abuse, quota reached before first event, and no-payment behavior. Local synthetic OIDC integration is supplemented by an approved staging real-OIDC browser acceptance before public activation.

Failure of any prerequisite keeps the public path at `waitlist`/`off`; PR 9 is not implied by acceptance of PRs 1–8.

## 16. Decisions still required

1. Exact production burst capacities/refills and whether the offline 100,000-event/250 MiB model may ever become an enforced limit; the evaluation approval does not decide this.
2. Separate authorization for online shadow, enforcement, logical expiry, and physical deletion; the 30-day model is not a retention/deletion interval.
3. Any future identity-retention horizon, automatic cleanup, or compact-scope alternative. The selected minimal text-scope/link records have no permanent promise or unproven automatic expiry; a later horizon requires controlled replay sources, periodic review, and a revised explicit decision.
4. Exact managed-key service and custody operations, independent recovery materials and minimum trusted policy revision, old-version/key-loss recovery, UUID/digest privacy, and the production erasure runbook. Missing evidence closes the affected scope.
5. Persistent PR 2 scope, allowed data/environment beyond the isolated prototype, historical/replay coverage proof, independent acceptance of the offline fault/recovery/capacity matrix, least-privilege roles, and named implementation/review/key-custody/privacy/recovery/operations owners (currently unassigned).
6. Disk thresholds, ledger cleanup, operational response ownership, acceptable production capacity evidence, and numeric budgets covering indexes, links, pending/uncertain reservations, WAL, backups, and parallel restore space.
7. Final public usage wording and any future production limit publication after enforcement is demonstrably identical.
8. Whether/when self-serve is authorized, its creation/abuse limits, required verified OIDC profile, and waitlist fallback.
9. Any future migration away from PostgreSQL hot-path reservations requires new measurements and an ADR; it is not pre-approved here.
