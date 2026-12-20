# ADR-062: Proactive alerting, issue regressions, and outbound notifications

Status: accepted  
Date: 2026-12-20  
Accepted: 2026-12-20 (Owner approval of PR #24 and Epic #14; D1–D6 approved as Option A)

## Context

Spectro currently requires operators to poll the Console. ADR-043 stores `open`, `resolved`, and `ignored` issue state in PostgreSQL and joins it to ClickHouse-derived occurrence evidence in the Product API. ADR-044 adds ordered migrations and lifecycle history. Neither decision includes automatic regression transitions or notifications. ADR-053 also defers invitation email by requiring administrators to copy invitation links manually.

A production monitoring workflow needs high-signal notification when new issues appear, resolved issues recur, or a bounded health threshold is breached. The implementation must respect at-least-once processing, keep ingestion independent and non-blocking, avoid alert storms, and treat outbound URLs and channel secrets as security boundaries.

This decision extends ADR-043, ADR-044, and ADR-053. It does not move workflow state into ClickHouse or make outbound delivery part of event admission.

## Decision

### Atomic issue regression lifecycle

- Add an asynchronous regression projector outside `apps/ingest`. After durable event processing, it evaluates error occurrences against the PostgreSQL lifecycle record for `(project_id, environment, fingerprint)`.
- Independently of ADR-059 symbolication, propagate `AdmissionMetadata.admittedAt` from the immutable `Spectro-Admitted-At` header through `EventProcessor`, persist it as additive `admitted_at_ms` processing metadata in ClickHouse, and expose it through bounded Product API metadata. The value is identical across every JetStream redelivery. Neither the per-attempt `processed_at_ms` nor the projector's current wall clock may order a regression; they are detection/audit timestamps only, consistent with ADR-051.
- Maintain a PostgreSQL `issue_occurrence_observations` deduplication record keyed by `(project_id, environment, fingerprint, event_id)`, containing immutable `admitted_at_ms`, release identity, and the PostgreSQL `first_observed_at` transaction time. Retain observation deduplication for at least the configured broker/projector replay horizon; this bounded retention never replaces the permanent `admitted_at_ms <= resolved_at` historical-event guard.
- When a human resolves an issue, lock the lifecycle row and in the same PostgreSQL transaction record `resolved_at` from the database transaction clock, the optional resolved/fix-associated release ID, and the pre-resolution observed boundary: the projector's maximum observed admission watermark and observation generation/cursor. Do not query ClickHouse inside that transaction or substitute its mutable processing timestamp for this control-plane boundary.
- A later occurrence is eligible for `resolved -> open` only when **all** of the following hold:
  1. Its immutable `admitted_at_ms > resolved_at`. An event admitted or persisted before resolution therefore cannot reopen the issue when it is first projected late or replayed after a lost ACK, regardless of its new `processed_at_ms`.
  2. No `issue_occurrence_observations` record for that `event_id` has `first_observed_at <= resolved_at`. Observation insertion and this check run inside the same serialized PostgreSQL transaction as the lifecycle decision, and the regression-source uniqueness key remains idempotent across worker replay.
  3. It passes the offline-outbox release/time guard below.
- An occurrence without a valid immutable `admitted_at_ms`, including a pre-migration ClickHouse row, is historical-only for automatic regression. Never reconstruct admission ordering from `processed_at_ms`, projector arrival, or client time; a later reviewed backfill is required to make such evidence eligible.
- For the outbox guard, resolve `context.release.version` against immutable release registration metadata:
  - If the event belongs to the resolved release or any release registered at or before `resolved_at`, retain it as a historical occurrence only. A delayed ADR-049 IndexedDB outbox record from an old release, including one persisted for up to 24 hours, must not reopen the issue or emit a regression alert, even when its post-repair admission time is later than `resolved_at`.
  - A release registered after `resolved_at` supplies new-release evidence and passes this guard, subject to both admission and observation conditions above. Semantic-version ordering alone is not release evidence.
  - With no post-resolution release evidence, require `event.timestamp >= resolved_at - allowed_client_clock_skew_ms`, where the tolerance is a small, bounded server configuration. An earlier client timestamp is retained as a historical occurrence only. Client time is a negative outbox filter, never sufficient positive evidence for a regression, and the tolerance never relaxes the immutable admission cutoff.
- A suppressed historical occurrence remains queryable in ClickHouse and may update occurrence evidence, but it does not change lifecycle state or trigger `issue_regression` delivery. Only an occurrence satisfying every condition performs the conditional `resolved -> open` update and inserts `issue_lifecycle_history` with actor `system`, action `regression`, and bounded source event/admission metadata. Observation, state update, history, and regression-delivery idempotency records commit in one PostgreSQL transaction; notifications are eligible only after that commit.
- Concurrent manual resolution and regression evaluation must use row locking or an equivalent conditional transaction so the final state and history form one serializable decision. Re-evaluating an already reopened issue is idempotent.
- An `ignored` issue remains suppressed. Regression detection does not reopen it, change its state, or generate regression notifications; operators must explicitly change its lifecycle state.
- Admission, release-registration, and lifecycle servers require synchronized infrastructure clocks because their server timestamps define the ordering boundaries. The bounded client-clock tolerance applies only to `event.timestamp`; it does not permit either immutable server-side cutoff to be relaxed.

The atomic boundary is the PostgreSQL observation/lifecycle update plus history and delivery idempotency. ClickHouse occurrence writes and PostgreSQL workflow changes are not represented as a cross-database transaction.

### Alert rules and idempotent evaluation

Add control-plane tables for `notification_channels`, `alert_rules`, and `alert_deliveries`, with organization/project/environment ownership and the same ordered migration and audit conventions as other control-plane records.

Support exactly three V1 rule types:

1. `new_issue`: a previously unseen server fingerprint becomes an issue in the configured project/environment.
2. `issue_regression`: the lifecycle transition above reopens a resolved issue.
3. `threshold`: a bounded evaluation window breaches an error count, HTTP 5xx failure rate, or poor Web Vital ratio.

- Evaluate rules asynchronously in a worker or independently scheduled Product API job, never synchronously in `apps/ingest`. Threshold reads use bounded, parameterized ClickHouse queries with the same project/environment, time-window, and execution guards as other Product API queries.
- Each threshold rule declares a fixed allowed window, metric, comparison, threshold, minimum sample count, evaluation cadence, and cooldown. Reject sub-minute or otherwise unbounded windows, arbitrary SQL/functions, and configurations that can continuously evaluate overlapping windows without deduplication.
- Use a deterministic idempotency key derived from rule, rule revision, evaluation window or source event, and destination channel. Enforce it with a database uniqueness constraint. Per-rule cooldown state suppresses repeats without discarding the delivery audit.
- Record queued, sending, delivered, retrying, failed, and suppressed delivery state with bounded attempt counts and next-attempt times. Worker retries use bounded exponential backoff and jitter; they never create a second logical delivery for the same idempotency key.
- Rule/channel management requires the appropriate Owner/Admin or explicitly delegated existing permission, human session, same-origin verification, and CSRF. Reads are bounded and no-store where channel metadata is sensitive.

### Secure outbound delivery

Support three channel types behind small injected delivery ports.

**Signed webhooks**

- Send a bounded JSON notification over HTTPS with strict connect, read, and total timeouts and a small retry ceiling. Sign the exact body using HMAC-SHA256 over `<timestamp>.<body>` and send the timestamp and `sha256=<hex>` signature in dedicated Spectro headers. Receivers can reject stale timestamps and rotate secrets through channel replacement.
- Resolve and validate every connection address with a custom DNS lookup. Block loopback, RFC1918/private ranges, link-local and carrier-grade NAT ranges, `169.254.169.254` and other metadata endpoints, IPv6 unique-local/link-local/loopback, unspecified addresses, and non-public special-use ranges. Revalidate on every redirect and resolved address to prevent DNS rebinding; limit redirects and prefer rejecting them by default.
- Do not follow redirects to another origin with the same signature secret unless the channel explicitly allows it and the target passes the same validation. Never include database URLs, authorization headers, channel secrets, raw event payloads, user traits, or source-map contents in webhook logs.

**Slack**

- Format a bounded Slack incoming-webhook message containing rule/issue identity, project/environment, release where available, bounded counts, and a direct `/app/...` evidence link. Do not paste session event dumps or sensitive payloads into Slack.
- Store the incoming-webhook URL as a secret, apply the same outbound timeout/retry and DNS/IP SSRF-validation policy, and use a destination-aware HTTPS adapter with an explicit supported Slack host allowlist rather than accepting arbitrary Slack URLs from event data.

**Email**

- Define an injected `EmailDeliveryPort` for alerts and ADR-053 workspace invitations. Provider choice is operational and does not change control-plane authorization.
- Reuse the port to deliver the existing one-time invitation link without persisting the plaintext invitation secret beyond the established creation/delivery flow. Provider requests and ordinary logs must not record invitation secrets or authorization data.
- Keep manual invitation-link copying available as a fallback. Email delivery failure does not mark an invitation accepted or mutate membership.

Channel secrets are encrypted at rest through configured key management and redacted in every GET response and log. Responses may return a non-secret destination hint only. Notifications link to evidence that still requires normal Console authorization; possession of a link grants no data access.

## Alternatives considered

### Evaluate alerts synchronously in ingestion

Rejected because external delivery and threshold queries would add latency and failure modes to the admission hot path, violating the independent ingestion boundary and weakening delivery availability.

### Order regressions by processing time or projector arrival

Rejected. ADR-051 states that processing time is not a durable admission offset, and every processing attempt can refresh it. A pre-resolution event replayed after resolution would look new and could emit a false regression alert. Immutable admission time, observation watermarks, and release/outbox guards are mandatory.

### Store issue status in ClickHouse with the occurrence

Rejected by ADR-043. Immutable event evidence and transactional workflow state have different ownership and consistency requirements.

### Start with a general alert expression language

Rejected because arbitrary expressions make query bounds, authorization, testing, and cooldown semantics difficult. Three deterministic rule types cover the confirmed V1 workflow.

### Send raw event payloads for convenience

Rejected because destinations have different retention and access controls. Bounded metadata plus an authorized evidence link minimizes disclosure and payload size.

### Use a third-party incident platform as the only channel

Deferred. It may be added later behind the same delivery port, but it does not replace the basic webhook/Slack/email workflow or Spectro's idempotency and audit responsibilities.

## Compatibility and consequences

- ADR-043 and ADR-044 retain PostgreSQL lifecycle ownership and history; the new regression transition is an additive `system` action. ADR-053's verified single-use invitation semantics remain unchanged.
- Event/envelope schemas, SDK capture, and ingestion admission do not change. ClickHouse gains the additive immutable `admitted_at_ms` processing column, shared with ADR-059 but independently required here. Alert evaluation is an additional bounded reader of the event plane.
- At-least-once delivery requires idempotency at both regression history and notification delivery. Exactly-once external side effects are not claimed; receivers still use event/idempotency IDs and webhook signatures.
- The alert worker becomes an operational dependency with queue backlog, failure, and delivery-latency monitoring. Provider outages do not block ingestion or ordinary Console reads.
- Outbound channels create SSRF and secret-management obligations. Tests must cover DNS changes, redirects, IPv4/IPv6 forms, timeouts, redaction, and revoked/disabled channels.

## Migration and rollback

1. Propagate and persist immutable `admitted_at_ms` before enabling regression decisions. Add ordered migrations for occurrence observations, resolution watermarks/release references, regression history, channels, rules, deliveries, idempotency keys, and encrypted secret references. Add repository concurrency and replay tests before enabling workers.
2. Enable regression projection first and compare detected transitions against known occurrences. Required real PostgreSQL/JetStream/ClickHouse integration cases must prove that (a) an event admitted or stored before resolution but first projected afterward, (b) that same pre-resolution event redelivered after a lost ACK with a newer `processed_at_ms`, and (c) an old-release ADR-049 offline-outbox event admitted after resolution all leave the issue `resolved` and emit no regression delivery. Include an old client timestamp outside the configured skew tolerance and a post-resolution/new-release control case that reopens exactly once.
3. Enable deterministic rule evaluation with deliveries initially disabled or directed to local test endpoints. Then enable signed webhook, Slack, and email adapters independently after SSRF, timeout, retry, signature, redaction, and real delivery-port integration tests pass. Reuse the tested email port for invitations without changing invitation acceptance.
4. Rollback disables rule evaluation and outbound workers, leaving queued audit records intact. Regression projection can be disabled separately to restore manual-only lifecycle changes; already recorded history and immutable admission metadata are not deleted. Disabling email does not invalidate manually copied invitation links. Do not drop tables or decrypt secrets during rollback.

## References

- [ADR-034: Durable admission with NATS JetStream](./ADR-034_DURABLE_ADMISSION_JETSTREAM.md)
- [ADR-043: Issue lifecycle control plane](./ADR-043_ISSUE_LIFECYCLE_CONTROL_PLANE.md)
- [ADR-044: Issue lifecycle history and migrations](./ADR-044_ISSUE_LIFECYCLE_HISTORY_AND_MIGRATIONS.md)
- [ADR-047: Release health query V1](./ADR-047_RELEASE_HEALTH_QUERY_V1.md)
- [ADR-049: Browser delivery priority and recovery](./ADR-049_BROWSER_DELIVERY_PRIORITY_AND_RECOVERY.md)
- [ADR-051: Bounded live event observation](./ADR-051_LIVE_EVENT_OBSERVATION.md)
- [ADR-053: Organization membership and invitations](./ADR-053_ORGANIZATION_MEMBERSHIP_AND_INVITATIONS.md)
- [ADR-059: Release artifacts, source maps, and server-side symbolication](./ADR-059_SOURCE_MAPS_AND_SERVER_SYMBOLICATION.md)
- [OWASP Server Side Request Forgery Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)
- [RFC 2104: HMAC](https://www.rfc-editor.org/rfc/rfc2104)
