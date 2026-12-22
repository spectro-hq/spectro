# Spectro Post-Alpha Assessment and V1 Production Roadmap — 2026-12

Status: accepted (Owner decisions D1–D6 approved as Option A on 2026-12-20)  
Date: 2026-12-20  
Baseline: `b8e9f2e2a4ca426261eec1e4625d1e631eaf5fc5`

This document assesses the verified alpha baseline and records the dependency order for a production V1. Owner review of PR #24 and Epic #14 on 2026-12-20 approved D1–D6 as Option A and accepted ADR-058 through ADR-063. This acceptance does not select final legal license text, add a repository-wide `LICENSE` file, or change the V1 protocol; implementation remains subject to the phase, sequencing, licensing, and measured-capacity gates below. [Issue #14](https://github.com/spectro-hq/spectro/issues/14) is the decision record and delivery epic; [Issue #13](https://github.com/spectro-hq/spectro/issues/13) tracks this documentation phase.

## 1. Baseline audit

### Verified strengths to preserve

The following capabilities are present in the baseline and are compatibility constraints for every workstream below.

- **One protocol source of truth.** `@spectro/protocol` owns the JSON Schemas, generated TypeScript contracts, version constants, strict validation, and fixtures. A stable common envelope carries typed event payloads; event and envelope versions remain independent.
- **Bounded, private capture.** `packages/core/src/normalize.ts` recursively bounds JSON and removes sensitive keys. `packages/core/src/client.ts` validates and enforces the 64 KiB single-event limit before queueing; the transport envelope remains limited to 1 MiB. Privacy filtering precedes buffering and transport.
- **Best-effort browser delivery.** SDK capture reports failures through `onError` rather than throwing into the host application. ADR-048 defines the five-second batch cadence and the 60 KiB/100-event keepalive bound. ADR-049 adds urgent delivery, bounded retry, and the project/environment-scoped IndexedDB outbox without putting credentials in persisted events.
- **A durable, convergent event path.** ADR-034 and ADR-035 establish JetStream pull consumption, explicit acknowledgement, at-least-once processing, and one `spectro.events_v1` `ReplacingMergeTree` table. Correctness-first queries use `FINAL`; this is replay convergence, not a claim of exactly-once physical writes.
- **A scoped hosted control plane.** ADR-050 establishes managed OIDC, server-side `__Host-` session cookies, CSRF and same-origin checks, organization permissions, and project/environment-scoped browser write keys in `X-Spectro-Key`. ADR-053 adds verified, single-use invitations and role audits.
- **Recorded operational evidence.** The [write-before-ack drill](../operations/PIPELINE_ACK_LOSS_DRILL_2026-10-15.md) passed the injected lost-acknowledgement path and verified convergence to one latest logical event. The [coordinated component restore](../operations/COORDINATED_RESTORE_2026-10-24.md) passed for its checkpoint, stored-event content, credential boundaries, and empty-broker cold state. These are bounded drills under the ADR-054 single-host topology, not proof of full application disaster recovery, non-empty broker recovery, or measured RPO/RTO.

### Production gaps mapped to code

| Gap                                                                      | Baseline evidence                                                                                                                                                                                                                                                                                                                                                                                                | Production consequence                                                                                                                                                                                      |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Minified stacks remain the final evidence                             | `services/processor/src/fingerprint.ts` selects up to five frames and hashes normalized `filename`/`function` values. `packages/protocol/schemas/error.schema.json` has no original-source mapping or symbolication metadata. No release-artifact upload path exists.                                                                                                                                            | Minified bundles produce weak investigation evidence and unstable grouping when artifact names or generated functions change.                                                                               |
| 2. Observability is passive                                              | ADR-043 supports only `open`, `resolved`, and `ignored` lifecycle state and explicitly excludes notifications. There is no `resolved -> open` regression transition, alert-rule model, or webhook/Slack/email delivery. ADR-053 intentionally leaves invitation delivery to manually copied links.                                                                                                               | Operators must poll the Console; resolved defects can recur without a state change or outbound signal.                                                                                                      |
| 3. Investigation lacks trends and useful search dimensions               | `PRODUCT.md` specifies ECharts, but `apps/web/package.json` does not include it. `apps/api/src/events.ts` exposes exact type/name/release/session/page/fingerprint filters; `apps/api/src/query-shared.ts` caps windows at 31 days. Meanwhile `services/processor/src/clickhouse.ts` already writes typed `user_id`, `anonymous_id`, `page_path`, `trace_id`, and `tags`.                                        | Teams can inspect lists and aggregates but cannot see change over time or efficiently narrow evidence by dimensions already stored in `spectro.events_v1`.                                                  |
| 4. SDK production controls are incomplete                                | `packages/browser/src/index.ts` exports no `identify`, `resetUser`, or `beforeSend`; `packages/core/src/client.ts` has no post-privacy hook or sampling stage. Resource Timing remains opt-in under ADR-039, `context.trace` is only reserved under ADR-019, and no React adapter exists. Explicit `data-spectro-monitor-id` instrumentation is safe but still manual.                                           | Applications cannot manage login/logout identity safely, apply controlled event mutations, govern production volume by category, or correlate browser requests with backend traces without custom plumbing. |
| 5. Onboarding and trust boundaries are unfinished                        | Both early-access CTAs in `apps/web/index.html` open public GitHub Issue creation. The Console `API Guide` in `apps/web/src/console-shell.tsx` is an `aria-disabled` placeholder. Ingestion quotas and ClickHouse retention TTL are unset; ADR-035 requires evidence before TTL. ADR-025 and ADR-055 leave platform licensing undecided, while `PRODUCT.md` excludes self-hosted distribution from first launch. | Public request friction, missing API guidance, unbounded cost/retention behavior, and unclear platform rights block broad production adoption.                                                              |
| 6. The unified signal foundation is not yet a product-analytics offering | `track()` emits schema-validated custom events into the same contextual event plane. ADR-024 deliberately defers funnels, retention, experimentation, replay, and AI insights.                                                                                                                                                                                                                                   | The existing foundation supports later analytics, but current messaging and delivery must not imply that funnels, cohorts, or retention reporting already exist.                                            |

## 2. Beachhead positioning and explicit non-goals

### Primary V1 beachhead

1. **Privacy- and compliance-sensitive web teams.** GDPR-conscious SaaS, fintech, healthcare, and B2B administration products often prohibit or discourage DOM recording and session replay. Spectro's default exclusion of input values, credentials, bodies, element text, DOM snapshots, and screen recordings is a product boundary for these teams, not a missing video feature.
2. **Modern frontend teams and independent builders using coding agents.** These users need low-overhead, deterministic, structured evidence: a symbolicated error, its release and page, preceding explicitly marked interactions, failed requests, performance signals, and custom events in one session timeline. The timeline supports causal investigation; event order alone does not establish causation.

The V1 promise is therefore **frontend troubleshooting and release health with privacy-safe shared context**. It is not a claim to replace every observability or analytics tool.

### Explicit non-fit for V1

- A full-stack backend APM, infrastructure monitoring, log management, or distributed-tracing replacement.
- Native iOS, Android, desktop, or embedded crash reporting.
- Growth teams that need funnels, cohorts, retention, experimentation, or A/B testing immediately.
- Teams that require visual DOM video replay or cannot accept explicitly structured interaction capture.
- High-availability self-hosting, mobile fleets, or arbitrary multi-region deployment before the corresponding operational evidence exists.

## 3. Strategic decisions approved by the owner

On 2026-12-20, owner review of PR #24 and Epic #14 approved Option A for every decision D1 through D6. These approvals preserve the current constitution while leaving evidence-driven later changes possible; they do not bypass implementation prerequisites, package-license decisions, legal review, or measured-capacity gates.

| ID  | Decision                                                     | Options                                                                                                                                      | Main trade-offs                                                                                                                                                                                 | Constitutional / ADR impact                                                                                                                                                                                        | Owner decision (2026-12-20)                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Keep Session Replay outside V1/V1.5?                         | A. Hold the no-replay boundary and improve structured timelines. B. Plan an optional sanitized DOM replay plugin.                            | A strengthens privacy and keeps storage/instrumentation bounded; B may widen adoption but adds capture, masking, storage, and review complexity.                                                | A preserves ADR-024 and Invariants 14–16 and 21. B requires a new superseding ADR before implementation.                                                                                                           | **Option A approved.** Make privacy-safe structured investigation the differentiator.                                                                                                                                                                                         |
| D2  | Add official read-only `@spectro/mcp` and CLI after Phase 1? | A. Approve ADR-063 for deterministic evidence retrieval. B. Defer all agent tooling until V2.                                                | A improves agent-led debugging and reuse of the public API; it also adds package, token, and output-contract maintenance. B reduces near-term surface area.                                     | A requires explicit owner interpretation that deterministic tools do not introduce ADR-024's deferred server-side AI insights. Neither option authorizes LLM summaries.                                            | **Option A approved**, gated on Phase 1 completion and ADR-058. `@spectro/mcp` also requires an explicit package-license decision before publication.                                                                                                                         |
| D3  | Which platform license and self-hosted profile?              | A. Source-available platform plus supported single-host Compose. B. OSI license for the whole platform. C. Proprietary hosted-only platform. | A balances community inspection/operation with commercial control; B maximizes open-source rights; C minimizes distribution obligations but reduces self-hosting and inspection.                | ADR-055's four MIT SDK/protocol packages remain unchanged in every option. A/B/C require an explicit resolution of ADR-025; A also turns ADR-054 into a maintained distribution rather than just staging topology. | **Option A approved** for the Source-Available direction and a future supported single-host Docker Compose community profile. Final legal license text remains undecided; no repository-wide `LICENSE` file is added before #23 and legal review.                             |
| D4  | When should self-serve onboarding and usage tiers launch?    | A. Enforce quotas and TTL first, then open an OIDC free tier with documented limits. B. Keep a private waitlist during V1.                   | A reduces onboarding friction but creates abuse, billing, retention, and support obligations. B slows growth while preserving manual control. Both should replace public GitHub Issue requests. | Requires a new quota/retention ADR and measured storage limits; extends ADR-035 and ADR-050 without weakening admission validation.                                                                                | **Option A approved in sequence:** guards and retention first, self-serve second. #22 still requires a dedicated accepted quota/retention-TTL ADR with measured capacity before TTL deletion or public self-serve signup; B remains the fallback if evidence is insufficient. |
| D5  | How far should OpenTelemetry interoperability go?            | A. Phase 1 W3C `traceparent` only. B. Add an OTLP ingest/export bridge in Phase 2.                                                           | A supplies useful browser/backend correlation with no OTel runtime dependency. B adds protocol translation, cardinality, and operational work.                                                  | A implements ADR-019's reserved context without coupling. B requires separate demand evidence and an ADR; Invariant 21 still applies.                                                                              | **Option A approved.** Defer OTLP until multi-service demand is measured.                                                                                                                                                                                                     |
| D6  | Should V1–V1.5 include product analytics?                    | A. Focus on frontend troubleshooting and release health. B. Build a basic funnel view in Phase 2.                                            | A deepens the beachhead workflow; B broadens the story but competes with symbolication, alerts, onboarding, and reliability work.                                                               | `track()` and ADR-022 remain unchanged. A preserves ADR-024; B requires a milestone decision and new ADR.                                                                                                          | **Option A approved.** Keep custom events queryable; defer funnels/retention/dashboards to evidence-gated Phase 3 work.                                                                                                                                                       |

### Decision notes

- **D1:** A future replay proposal must specify masking, consent, storage, payload bounds, and a superseding relationship to ADR-024. Calling replay "optional" does not remove those costs.
- **D2:** MCP is a transport for existing read-only product evidence, not an AI inference service. Server-side LLM summaries, embeddings, root-cause generation, and third-party model dependencies remain deferred.
- **D3:** Option A approves the Source-Available direction and a future supported single-host Docker Compose community profile while preserving ADR-055's MIT licensing for the four SDK/protocol packages. FSL-1.1-MIT and BSL are evaluation candidates, not selected legal terms. No final license text or repository-wide `LICENSE` file is authorized before #23 and legal review. New public packages outside ADR-055—including `@spectro/mcp` in #20 and `@spectro/react` in #21—still require explicit package-level license resolution before npm publication. Any community profile needs security updates, upgrades, backup/restore documentation, and a clear support boundary.
- **D4:** Option A does not itself enable #22. A dedicated accepted quota/retention-TTL ADR with measured capacity is required before TTL deletion or public self-serve signup. A free tier needs enforceable limits before a public CTA promises availability. Pricing and quotas must be published only after they are real; this document invents neither.
- **D5:** Header injection defaults to same-origin when enabled. Arbitrary cross-origin propagation is not an interoperability requirement and can break CORS or disclose correlation identifiers.
- **D6:** Phase 3 consideration is not acceptance. Funnels and retention require proven query demand, retention policy, and a separate design over `spectro.events_v1`.

## 4. Phased roadmap and workstreams

### Phase 0 — Documentation and decision gates

**Issues:** [#13](https://github.com/spectro-hq/spectro/issues/13), [#14](https://github.com/spectro-hq/spectro/issues/14).

Phase 0 delivered this assessment and ADR-058 through ADR-063. Owner review of PR #24 and Epic #14 on 2026-12-20 approved D1–D6 as Option A and accepted all six records. Dependent implementation remains governed by the phase, prerequisite, package-licensing, legal-review, and measured-capacity gates below; acceptance of these records does not bypass those gates.

### Phase 1 — V1 production readiness core (P0)

Phase 1 is the minimum production-readiness loop: usable credentials and guidance, readable stacks, controlled SDK identity/volume/tracing, trends and search, and proactive regressions/alerts. Public production promotion waits for all five workstreams and their real-boundary tests.

#### WS-1A — Scoped machine API tokens and Console API Guide

**Issue:** [#15](https://github.com/spectro-hq/spectro/issues/15) · **ADR:** [ADR-058](../adr/ADR-058_SCOPED_MACHINE_API_TOKENS.md)

- **Scope:** Add revocable PostgreSQL-backed machine tokens with SHA-256 verifiers, explicit `releases:write` and `telemetry:read` scopes, optional project/environment allowlists, expiry, audit, and one-time secret display. Enable the Console API Guide with bounded usage documentation and token-management links.
- **Non-goals:** No reuse of browser write keys or Console cookies, no general OAuth authorization server, no custom role system, and no unbounded machine credential.
- **Dependencies and required ADRs:** ADR-050's reserved server-to-server boundary, ADR-053 roles/audit, and accepted ADR-058. This is a prerequisite for #16 and #20.
- **Verification / acceptance gate:** Owner/Admin + CSRF authorization tests; plaintext shown once and absent from storage, GET responses, URLs, and logs; expiry/revocation/scope/isolation and lookup-failure tests; throttled `last_used_at` cannot block authentication; real API integration for both capabilities; API Guide route and keyboard flow verified.
- **Key risks:** Token disclosure during creation, scope-matrix mistakes, organization isolation errors, and audit/last-used writes affecting request latency.

#### WS-1B — Release artifacts, source maps, and server-side symbolication

**Issue:** [#16](https://github.com/spectro-hq/spectro/issues/16) · **Depends on:** #15 · **ADR:** [ADR-059](../adr/ADR-059_SOURCE_MAPS_AND_SERVER_SYMBOLICATION.md)

- **Scope:** Add immutable release/artifact registration and authenticated two-phase CI upload: complete blob writes, checksums, Source Map v3 validation, and all resource checks outside PostgreSQL, then use a short transaction to finalize `eligible` metadata. Add the bounded PostgreSQL `error_symbolication_decisions` ledger so the first `event_id` decision commits before ClickHouse and every replay reuses its selected artifact, status, fingerprint version, and fingerprint. Persist immutable `admitted_at_ms` for audit and ADR-062, not as an artifact-visibility predicate. Retry transient decision/metadata/blob failures without writing a fallback row or acknowledging JetStream.
- **Non-goals:** No public source-map hosting requirement, runtime fetching from customer URLs, build-system replacement, unbounded artifact storage, source-code repository, wall-clock-dependent grouping fallback, reliance on `created_at <= admittedAt` for MVCC visibility, long upload transactions, or background rewrite of all historical rows.
- **Dependencies and required ADRs:** #15 and ADR-058; ADR-013, ADR-017, ADR-034, ADR-035, ADR-037, ADR-051, and accepted ADR-059. The single-host blob adapter follows ADR-054; an S3-compatible adapter remains behind the same port.
- **Verification / acceptance gate:** Prove two-phase upload holds no PostgreSQL transaction during blob I/O/validation and exposes artifacts only through short `eligible` finalization. Test compressed/uncompressed byte, 50-frame, source-count, and mapping-token bounds; deterministic candidate tie-breaks; concurrent `INSERT ... ON CONFLICT (event_id) DO NOTHING` freeze/reuse; decision-before-ClickHouse ordering; conservative ledger TTL; cache-independent results; and transient infrastructure retry without fallback write/ACK. The real-boundary ack-loss matrix must prove v2 stays v2 through cold-cache/storage recovery and v1 stays v1 after later artifact commits. It must also start an upload before the event's `admittedAt`, leave finalization uncommitted while first processing freezes v1, writes ClickHouse, and loses ACK, then commit the artifact and verify replay still reuses the frozen v1 row. Every final `FINAL` row retains its original fingerprint, version, status, selected artifact identity, and `admitted_at_ms`, with no v1 <-> v2 migration. No historical backfill is required.
- **Key risks:** Incorrect mappings, artifact mismatch, fingerprint regrouping, parser/memory exhaustion, MVCC visibility assumptions, decision-ledger retention or availability failures, blob/metadata divergence, and accidental exposure of original source.

#### WS-1C — Browser SDK identity, hooks, sampling, and trace context

**Issue:** [#17](https://github.com/spectro-hq/spectro/issues/17) · **ADR:** [ADR-060](../adr/ADR-060_SDK_IDENTITY_HOOKS_SAMPLING_AND_TRACE.md)

- **Scope:** Add bounded anonymous identity, `identify()`/`resetUser()`, a post-privacy `beforeSend`, deterministic category/priority-aware sampling, safe opt-in Resource Timing volume control, and opt-in W3C `traceparent` propagation into existing `context.trace`.
- **Non-goals:** No cross-site tracking cookie, unbounded traits on every event, raw sensitive objects in hook hints, arbitrary third-party header injection, OpenTelemetry SDK dependency, or change to the common event envelope.
- **Dependencies and required ADRs:** ADR-012, ADR-014, ADR-019, ADR-036, ADR-039, ADR-049, and accepted ADR-060. #21 depends on these public SDK semantics.
- **Verification / acceptance gate:** Shared-browser logout rotates anonymous and session identity; trait bounds and one-time `user_identified` signal are verified; hook drops, mutations, exceptions, re-scrubbing, schema validation, and 64 KiB enforcement cannot crash the host; deterministic sampling preserves urgent defaults; same-origin/allowlist trace headers and CORS behavior are tested in browser integration; protocol fixtures remain valid.
- **Key risks:** Identity merging on shared browsers, hook-based privacy regressions, unexpected volume changes, double instrumentation, and third-party CORS failures.

#### WS-1D — Time-series queries, enriched search, and Console trends

**Issue:** [#18](https://github.com/spectro-hq/spectro/issues/18) · **ADR:** [ADR-061](../adr/ADR-061_TIME_SERIES_QUERIES_SEARCH_AND_ECHARTS.md)

- **Scope:** Add bounded UTC time-bucket APIs for events/issues, performance percentiles/ratings, and network volume/failures/latency. Add typed user/page/trace/tag and low-cardinality environment filters, a restricted substring query, and tree-shaken ECharts trends with URL-driven brush selection.
- **Non-goals:** No arbitrary SQL or regex search, unbounded intervals or windows, >31-day queries before retention/rollup evidence, full-library chart imports, decorative animation, or event-type table proliferation.
- **Dependencies and required ADRs:** ADR-028, ADR-033, ADR-035, ADR-041, ADR-051, and accepted ADR-061. Additive materialized columns require an ordered, measured ClickHouse migration.
- **Verification / acceptance gate:** Cross-project denial, parameterized SQL, 366-bucket and 31-day limits, execution guards and `503 query_unavailable`; filter correctness against preserved JSON; migration/backfill verification; chart unit and API integration tests; tabular fallback, keyboard operation, reduced motion, and TanStack Router `from`/`to` updates.
- **Key risks:** `FINAL` and substring scan cost, materialized-column backfill duration, high-cardinality tags, misleading sparse buckets, and chart bundle growth.

#### WS-1E — Issue regressions, alert rules, and outbound notifications

**Issue:** [#19](https://github.com/spectro-hq/spectro/issues/19) · **ADR:** [ADR-062](../adr/ADR-062_PROACTIVE_ALERTING_AND_NOTIFICATIONS.md)

- **Scope:** Persist immutable `admitted_at_ms` and transactional resolution/observation watermarks. Reopen a resolved issue only for a previously unobserved occurrence admitted after `resolved_at` that also passes the old-release/offline-outbox guard; record transactional system regression history. Add `new_issue`, `issue_regression`, and bounded threshold rules plus signed webhooks, Slack formatting, and an injected email port reusable by ADR-053 invitations.
- **Non-goals:** No synchronous alert evaluation in `apps/ingest`, arbitrary alert programming language, incident-management suite, paging provider matrix, raw event payloads in notifications, regression ordering by mutable `processed_at_ms` or projector wall clock, or reopening of `ignored` issues.
- **Dependencies and required ADRs:** ADR-034, ADR-043, ADR-044, ADR-047, ADR-049, ADR-051, ADR-053, and accepted ADR-062. Symbolicated evidence from #16 improves notification links but is not a reason to put processing in the ingestion hot path; admission metadata propagation is independently required for all events.
- **Verification / acceptance gate:** Real PostgreSQL/JetStream/ClickHouse tests prove that a pre-resolution admitted/stored event first projected after resolution, the same event replayed after ACK loss with newer `processed_at_ms`, and an old-release offline-outbox event admitted after resolution never reopen the issue or emit regression delivery. Also test old client timestamps outside controlled skew tolerance, an unseen post-resolution/new-release control that reopens exactly once, concurrent resolve/occurrence serialization, observation/idempotency deduplication, and ignored-issue suppression. Rule windows, minimum samples, cooldowns, retries, and timeouts are tested; webhook signatures and SSRF/DNS-rebinding defenses cover every redirect/resolved address; secrets never appear in GET responses or logs; real delivery adapters are exercised with local test endpoints.
- **Key risks:** Alert storms, clock skew and late events causing false regressions, SSRF, delivery-provider failure, duplicate notifications, and cross-database consistency assumptions.

### Phase 2 — Differentiation, ecosystem, and self-serve growth (P1)

#### WS-2A — Official read-only MCP server and CLI investigation workflow

**Issue:** [#20](https://github.com/spectro-hq/spectro/issues/20) · **Gates:** D2 + Phase 1 + #15 · **ADR:** [ADR-063](../adr/ADR-063_READ_ONLY_MCP_AND_CLI_BRIDGE.md)

- **Scope:** Publish a deterministic stdio-first `@spectro/mcp` bridge and CLI read commands over the public Product API using `telemetry:read` tokens. Expose bounded issue, evidence, session, release, performance, and network tools.
- **Non-goals:** No direct PostgreSQL/ClickHouse access, writes, arbitrary SQL, server-side LLM analysis, embeddings, model API proxy, unbounded event dump, or unauthenticated remote HTTP listener.
- **Dependencies and required ADRs:** Approved D2, accepted ADR-058 and ADR-063, completed Phase 1 evidence surfaces, and a separate package-license decision before publication.
- **Verification / acceptance gate:** Tool input/output schema tests, scope/revocation/isolation denial, hard item/frame/token/byte caps and explicit truncation, no credential logging, CLI exit/error contracts, read-only HTTP method verification, and an end-to-end local-agent investigation against known fixtures without third-party model calls.
- **Key risks:** Token handling on developer machines, excessive tool output, MCP client differences, public API drift, and users inferring causation from ordered evidence.

#### WS-2B — React adapter and low-friction interaction ergonomics

**Issue:** [#21](https://github.com/spectro-hq/spectro/issues/21) · **Depends on:** #17

- **Scope:** Add `@spectro/react` with an `ErrorBoundary`, lifecycle-aware router helpers, and utilities that make explicit `data-spectro-monitor-id` annotation easier while preserving ADR-040's content exclusions.
- **Non-goals:** No dependency of core/browser on React, no Next.js Console conversion, no unmarked DOM capture, generated selectors, element text collection, replay, or duplicate route/error events.
- **Dependencies and required ADRs:** Accepted ADR-060 and the #17 SDK release; ADR-020, ADR-021, ADR-026, ADR-036, ADR-037, and ADR-040. Public package licensing and independent-consumer release requirements need explicit resolution.
- **Verification / acceptance gate:** ErrorBoundary and manual capture deduplication tests, route transition/page ID tests across supported routers, teardown and SSR-safe import tests, strict TypeScript declarations, packed independent-consumer React build, and keyboard/browser integration for interaction annotation.
- **Key risks:** Framework/version fragmentation, double capture, router context races, bundle duplication, and convenience APIs weakening explicit interaction consent.

#### WS-2C — Ingestion quotas, retention TTL, and self-serve onboarding

**Issue:** [#22](https://github.com/spectro-hq/spectro/issues/22) · **Gates:** D4 + a new accepted quota/retention ADR + separate self-serve activation authorization · **ADR:** [ADR-067 (proposed)](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md) · **Design:** [Project quotas and ClickHouse retention](./PROJECT_QUOTAS_AND_RETENTION_PLAN_2026-12.md)

- **Approved only for offline evaluation (2026-12-22):** 100,000 events and 250 MiB per project per UTC calendar month for isolated synthetic shadow evaluation; 30 days only as a candidate retention-model input. This does not approve real customer data use, production connections, online shadow, or production limits.
- **Scope:** Enforce per-project admission rate/volume guards, implement measured ClickHouse retention, expose actual usage and limits, then—only after separate activation authorization—replace public GitHub early-access requests with self-serve OIDC onboarding for a bounded free tier or retain a private waitlist. The architecture remains proposed; burst values, permanent identity/tombstones, online shadow, enforcement, logical expiry, deletion, and self-serve remain unapproved.
- **Non-goals:** No unmetered public signup, silent data deletion, payment/billing system before a separate decision, per-event schema change, or retention/rollup tier unsupported by measured capacity.
- **Dependencies and required ADRs:** D4, ADR-035 retention evidence, ADR-050 admission and organization boundaries, ADR-054 backup/custody requirements, and accepted ADR-067 defining quotas, TTL, deletion, and plan semantics. The [local storage sensitivity probe](./QUOTA_STORAGE_PROBE_2026-12.md) supports independent event/byte budgets but does not satisfy representative capacity or deletion gates. The coordinator-owned PostgreSQL index evidence is reserved at `docs/architecture/QUOTA_INDEX_PROBE_2026-12.md`; it is not reviewed or included by this change. PR2 remains blocked on the explicit architecture, identity/privacy/key-custody, evidence, role, and environment decisions in the design.
- **Verification / acceptance gate:** Atomic envelope rejection with stable machine-readable errors under race conditions; project/environment isolation; quota recovery and usage reconciliation; TTL partition/deletion tests on disposable data plus restore drill; signup, onboarding, CSRF, abuse limits, and public-CTA integration tests; published limits match enforcement.
- **Key risks:** Irreversible TTL deletion, quota races, abusive signup, cost amplification, misleading usage numbers, and premature pricing/support commitments.

### Phase 3 — Licensing, self-hosted distribution, and post-V1 horizons (P2)

#### WS-3A — Platform license resolution and single-host community profile

**Issue:** [#23](https://github.com/spectro-hq/spectro/issues/23) · **Gates:** D3 + Phase 1

- **Scope:** Resolve ADR-025 for platform directories while preserving ADR-055's four MIT packages. If a community distribution is approved, derive a supported single-host Compose profile from ADR-054 with repeatable installation, upgrades, security updates, backup, and restore documentation.
- **Non-goals:** No repository-wide license by implication, SDK license reversal, HA/Kubernetes claim, managed-provider matrix, or automatic migration of staging data into a community installation.
- **Dependencies and required ADRs:** D3 and a new licensing/distribution ADR; ADR-025, ADR-050, ADR-054, and ADR-055; legal review of candidate license terms and third-party notices.
- **Verification / acceptance gate:** License files and package metadata match the decision; fresh isolated installation, upgrade, rollback, credential rotation, backup, and component/application restore tests; no public database/broker ports; documented single-host failure domain and support policy.
- **Key risks:** Legal incompatibility, unclear contributor/brand rights, security-patch burden, unsupported topology drift, and a single host being mistaken for HA production infrastructure.

#### WS-3B — Evidence-gated funnels, retention analytics, and OTLP bridge

**Tracking:** Future issues under [#14](https://github.com/spectro-hq/spectro/issues/14), within the approved D5/D6 boundaries. No implementation is currently authorized; each horizon still requires its own milestone decision and ADR.

- **Scope:** Evaluate funnels/retention over `spectro.events_v1` and, independently, an OTLP bridge only after measured customer demand and query/retention evidence.
- **Non-goals:** No speculative funnel UI, experimentation suite, universal backend APM, or OTel runtime added to the browser SDK as part of this roadmap.
- **Dependencies and required ADRs:** D5/D6 milestone decisions, enforced retention and rollups, measured multi-service or analytics requirements, and separate ADRs. ADR-022 and ADR-024 remain authoritative until then.
- **Verification / acceptance gate:** Each proposal needs documented demand, bounded query/storage plans, protocol compatibility fixtures, and a vertical integration test before scheduling.
- **Key risks:** Beachhead dilution, high-cardinality analytics cost, retention mismatch, semantic translation errors, and premature backend scope.

### Dependency graph

```mermaid
flowchart LR
  n13["#13 Roadmap and accepted ADRs"] --> n14["#14 Epic and owner decisions D1-D6"]
  n14 --> n15["#15 WS-1A Machine tokens"]
  n14 --> n16["#16 WS-1B Source maps"]
  n14 --> n17["#17 WS-1C SDK controls"]
  n14 --> n18["#18 WS-1D Trends and search"]
  n14 --> n19["#19 WS-1E Regressions and alerts"]
  n15 --> n16
  n15 --> p1{"Phase 1 complete"}
  n16 --> p1
  n17 --> p1
  n18 --> p1
  n19 --> p1
  n14 -->|D2 approved| n20["#20 WS-2A Read-only MCP and CLI"]
  n15 --> n20
  p1 --> n20
  n14 --> n21["#21 WS-2B React adapter"]
  n17 --> n21
  n14 -->|D4 approved| n22["#22 WS-2C Quotas, TTL, onboarding"]
  n14 -->|D3 approved| n23["#23 WS-3A License and self-hosting"]
  p1 --> n23
  n14 --> n3b["WS-3B Evidence-gated horizons"]
  n22 -. retention evidence .-> n3b
```

## 5. Delivery rules and release gate

1. Preserve all accepted ADR-001 through ADR-063 records. Material departures require a new ADR.
2. Keep JSON Schema as protocol truth, privacy before user hooks/sampling/transport, bounded payloads, independent deployability, and PostgreSQL/ClickHouse responsibilities intact.
3. Sequence reviews and tests at the narrowest useful layer, then prove each vertical slice across its real API, processor, database, browser, or delivery boundaries.
4. Treat token revocation, source-map absence, hook exceptions, query timeout, duplicate processing, notification failure, quota exhaustion, and restore failure as required failure-path tests.
5. Do not describe V1 as production-ready until Phase 1 gates pass and operational ownership, retention, recovery limits, and public documentation match actual behavior. D3/D4 distribution and growth decisions do not substitute for that engineering gate.
