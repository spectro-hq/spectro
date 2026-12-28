# Spectro Architecture Decision Records V1

Status: accepted unless marked proposed or open. A proposed technical revision becomes accepted and effective when its independent APPROVE and merge both occur; no later status-only edit is required.

| ID      | Decision                                                                                                                                               |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ADR-001 | Use a pnpm TypeScript monorepo.                                                                                                                        |
| ADR-002 | Use one contextual event model across observability and analytics.                                                                                     |
| ADR-003 | Keep a stable common envelope and event-specific payloads.                                                                                             |
| ADR-004 | Treat JSON Schema as the cross-language protocol source of truth.                                                                                      |
| ADR-005 | Version transport envelopes and events independently.                                                                                                  |
| ADR-006 | Use Unix epoch milliseconds for event time.                                                                                                            |
| ADR-007 | Use UUIDv7 event identifiers.                                                                                                                          |
| ADR-008 | Require snake_case event names with a 64-character maximum.                                                                                            |
| ADR-009 | Keep authentication credentials outside event payloads.                                                                                                |
| ADR-010 | Make project and environment required context.                                                                                                         |
| ADR-011 | Make sessions and page lifecycles first-class context.                                                                                                 |
| ADR-012 | Support anonymous and identified users while bounding repeated traits.                                                                                 |
| ADR-013 | Perform final error fingerprinting in server-side processing.                                                                                          |
| ADR-014 | Apply privacy filtering before sampling and transport.                                                                                                 |
| ADR-015 | Batch events in transport envelopes.                                                                                                                   |
| ADR-016 | Keep ingestion independent from the product/query API.                                                                                                 |
| ADR-017 | Use PostgreSQL for the control plane and ClickHouse for the event plane.                                                                               |
| ADR-018 | Do not introduce Kafka until throughput and durability evidence requires it.                                                                           |
| ADR-019 | Reserve trace context without coupling V1 to OpenTelemetry.                                                                                            |
| ADR-020 | Build browser capabilities as plugins around a small core pipeline.                                                                                    |
| ADR-021 | Keep protocol/core packages free of browser-only dependencies.                                                                                         |
| ADR-022 | Capture custom events from the first release through `track()`.                                                                                        |
| ADR-023 | Enforce bounded events and envelopes before persistence.                                                                                               |
| ADR-024 | Defer replay, funnels, retention, experimentation, and AI insights.                                                                                    |
| ADR-025 | Keep repository licensing open until SDK/protocol and platform licenses are intentionally chosen.                                                      |
| ADR-026 | Build the authenticated Spectro Console as a React + Vite SPA; a future public site may use Next.js separately.                                        |
| ADR-027 | Use Tailwind + Radix/shadcn as UI foundations; Spectrum UI is selectively adapted source/reference, never the runtime design system.                   |
| ADR-028 | Motion explains state; it does not decorate state.                                                                                                     |
| ADR-029 | Use the stable TypeScript 7 native CLI for type checking and declaration emit; avoid compiler-API dependencies in V1.                                  |
| ADR-030 | Use Oxlint and Oxfmt as repository-wide lint and formatting gates.                                                                                     |
| ADR-031 | Use Vite 8, `@vitejs/plugin-react` 6, Vitest 5, and Node.js 22.12 or newer.                                                                            |
| ADR-032 | Keep JSON Schema + Ajv for the cross-language event protocol; reserve Zod for future TypeScript-owned application DTOs.                                |
| ADR-033 | Keep server state in TanStack Query, shareable filter state in the router, local state in React, and use Zustand only for genuine global client state. |
| ADR-034 | Use NATS JetStream as the V1 durable admission source with pull consumption, explicit acknowledgements, and at-least-once delivery.                    |
| ADR-035 | Store processed V1 events in one ClickHouse `ReplacingMergeTree` table with typed common dimensions and bounded JSON payload/context columns.          |
| ADR-036 | Use tab-scoped browser sessions with 30-minute inactivity rotation and a new page lifecycle for initial load and every client-side route transition.   |
| ADR-037 | Capture bounded structured browser errors without raw stacks or arbitrary object serialization; retain final fingerprinting on the server.             |
| ADR-038 | Use Google's `web-vitals` for standard field metrics behind a privacy-safe singleton bridge, supplemented by bounded native timing signals.            |
| ADR-039 | Capture privacy-bounded Fetch and XMLHttpRequest signals through shared reversible wrappers; keep Resource Timing opt-in until sampling exists.        |
| ADR-040 | Capture only explicitly marked clicks and form submissions with bounded target metadata; exclude content, values, and generated selectors.             |
| ADR-041 | Expose bounded, authorized event queries through the product API using parameterized ClickHouse SQL and stable keyset cursors.                         |
| ADR-042 | Aggregate error issues by server fingerprint in bounded authorized queries and reuse event queries for occurrence drill-down.                          |
| ADR-043 | Store issue lifecycle state in PostgreSQL and join it onto ClickHouse-derived issue aggregates in the product API.                                     |
| ADR-044 | Record lifecycle transitions and manage PostgreSQL control-plane schema with ordered, ledger-backed SQL migrations.                                    |
| ADR-045 | Aggregate bounded performance signals by metric and page through an authorized ClickHouse query with stable keyset pagination.                         |
| ADR-046 | Aggregate privacy-bounded network signals by request target and page through an authorized ClickHouse query with stable keyset pagination.             |
| ADR-047 | Aggregate release health from existing contextual signals through an authorized bounded ClickHouse query with evidence-first drill-down.               |
| ADR-048 | Automatically flush browser event batches and best-effort drain a bounded keepalive batch on page exit.                                                |
| ADR-049 | Send high-priority failures promptly, batch routine telemetry, and recover a bounded urgent-event outbox from IndexedDB.                               |
| ADR-050 | Use managed OIDC login, server-side Console sessions, organization permissions, and scoped browser write keys for hosted SaaS.                         |
| ADR-051 | Observe processed events through bounded authorized polling, with overlap deduplication and a frozen-reading buffer.                                   |
| ADR-052 | Bundle a read-only protocol catalogue from original JSON Schema sources, with local references and synthetic validated examples.                       |
| ADR-053 | Manage organization roles and single-use verified-email invitations, with protected ownership and a browser-bound login continuation.                  |
| ADR-054 | Deploy operator staging on one ARM64 host with private data services, scoped credentials, and a same-origin HTTPS Console.                             |
| ADR-055 | License the four public SDK/protocol packages under MIT and verify independent-consumer alpha artifacts before npm publication.                        |
| ADR-056 | Serve a static public landing page at `/landing/` alongside the existing Vite console entry, preserving console routes and authentication.             |
| ADR-057 | Make the landing page the public root and move the console under `/app/`, re-scoping hosted-auth return paths and Caddy routing.                       |
| ADR-058 | Add scoped, revocable machine API tokens and activate the Console API Guide.                                                                           |
| ADR-059 | Add immutable release artifacts, source-map upload, and bounded server-side symbolication.                                                             |
| ADR-060 | Add browser identity controls, post-privacy `beforeSend`, sampling, and opt-in W3C trace propagation.                                                  |
| ADR-061 | Add bounded time-series queries, enriched event filters, and modular Console ECharts trends.                                                           |
| ADR-062 | Add issue regressions, deterministic alert rules, and secure outbound notifications.                                                                   |
| ADR-063 | Add an official deterministic, read-only MCP server and CLI over the public Product API.                                                               |
| ADR-064 | Owner direction approved; proposed pending independent APPROVE, accepted/effective on merge: React adapter and `packages/react`-only MIT extension.    |
| ADR-065 | Proposed pending independent APPROVE, accepted/effective on merge: bounded trusted-allowlist React component summaries without fingerprint changes.    |
| ADR-066 | Proposed pending independent APPROVE, accepted/effective on merge: bounded fail-open runtime/boundary coordination preserving global errors.           |
| ADR-067 | Proposed architecture; 2026-12-22 owner approval limited to 100,000 events/250 MiB offline synthetic evaluation and a 30-day retention model.          |
| ADR-068 | Proposed — awaiting human maintainer written legal approval (do NOT add root LICENSE before sign-off): platform license resolution for ADR-025.        |
| ADR-069 | Proposed — ready for owner activation alongside ADR-068: single-host self-hosted community profile derived from ADR-054.                               |

Detailed records:

- [ADR-034: Durable admission with NATS JetStream](./ADR-034_DURABLE_ADMISSION_JETSTREAM.md)
- [ADR-035: ClickHouse event storage V1](./ADR-035_CLICKHOUSE_EVENT_STORAGE_V1.md)
- [ADR-036: Browser session and page lifecycle](./ADR-036_BROWSER_SESSION_PAGE_LIFECYCLE.md)
- [ADR-037: Browser error capture V1](./ADR-037_BROWSER_ERROR_CAPTURE.md)
- [ADR-038: Browser performance capture V1](./ADR-038_BROWSER_PERFORMANCE_CAPTURE.md)
- [ADR-039: Browser network capture V1](./ADR-039_BROWSER_NETWORK_CAPTURE.md)
- [ADR-040: Browser interaction capture V1](./ADR-040_BROWSER_INTERACTION_CAPTURE.md)
- [ADR-041: Event query API V1](./ADR-041_EVENT_QUERY_API_V1.md)
- [ADR-042: Error issues query V1](./ADR-042_ERROR_ISSUES_QUERY_V1.md)
- [ADR-043: Issue lifecycle control plane](./ADR-043_ISSUE_LIFECYCLE_CONTROL_PLANE.md)
- [ADR-044: Issue lifecycle history and migrations](./ADR-044_ISSUE_LIFECYCLE_HISTORY_AND_MIGRATIONS.md)
- [ADR-045: Performance overview query V1](./ADR-045_PERFORMANCE_OVERVIEW_QUERY_V1.md)
- [ADR-046: Network overview query V1](./ADR-046_NETWORK_OVERVIEW_QUERY_V1.md)
- [ADR-047: Release health query V1](./ADR-047_RELEASE_HEALTH_QUERY_V1.md)
- [ADR-048: Browser batch delivery](./ADR-048_BROWSER_BATCH_DELIVERY.md)
- [ADR-049: Browser delivery priority and recovery](./ADR-049_BROWSER_DELIVERY_PRIORITY_AND_RECOVERY.md)
- [ADR-050: Hosted SaaS authentication and authorization](./ADR-050_HOSTED_SAAS_AUTHENTICATION.md)
- [ADR-051: Bounded live event observation](./ADR-051_LIVE_EVENT_OBSERVATION.md)
- [ADR-052: Read-only protocol catalogue](./ADR-052_READ_ONLY_PROTOCOL_CATALOGUE.md)
- [ADR-053: Organization membership and invitations](./ADR-053_ORGANIZATION_MEMBERSHIP_AND_INVITATIONS.md)
- [ADR-054: Single-host staging deployment](./ADR-054_SINGLE_HOST_STAGING.md)
- [ADR-055: SDK license and alpha releases](./ADR-055_SDK_LICENSE_AND_ALPHA_RELEASE.md)
- [ADR-056: Static public landing entry](./ADR-056_PUBLIC_LANDING_ENTRY.md)
- [ADR-057: Landing page at root, console under /app/](./ADR-057_LANDING_AT_ROOT_CONSOLE_UNDER_APP.md)
- [ADR-058: Scoped machine API tokens and Console API Guide](./ADR-058_SCOPED_MACHINE_API_TOKENS.md)
- [ADR-059: Release artifacts, source maps, and server-side symbolication](./ADR-059_SOURCE_MAPS_AND_SERVER_SYMBOLICATION.md)
- [ADR-060: Browser SDK identity, beforeSend, sampling, and W3C traceparent](./ADR-060_SDK_IDENTITY_HOOKS_SAMPLING_AND_TRACE.md)
- [ADR-061: Time-series queries, enriched search dimensions, and Console ECharts integration](./ADR-061_TIME_SERIES_QUERIES_SEARCH_AND_ECHARTS.md)
- [ADR-062: Proactive alerting, issue regressions, and outbound notifications](./ADR-062_PROACTIVE_ALERTING_AND_NOTIFICATIONS.md)
- [ADR-063: Official read-only MCP server and CLI observability bridge](./ADR-063_READ_ONLY_MCP_AND_CLI_BRIDGE.md)
- [ADR-064 (owner direction approved; proposed pending independent APPROVE, accepted/effective on merge): React adapter and package-only MIT extension](./ADR-064_REACT_ADAPTER.md)
- [ADR-065 (proposed pending independent APPROVE, accepted/effective on merge): Bounded React component summaries in error events](./ADR-065_REACT_COMPONENT_STACK.md)
- [ADR-066 (proposed pending independent APPROVE, accepted/effective on merge): Browser error-boundary deduplication](./ADR-066_BROWSER_ERROR_BOUNDARY_DEDUPLICATION.md)
- [ADR-067 (proposed architecture; only offline synthetic evaluation parameters approved): Project admission quotas and evidence-gated ClickHouse retention](./ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md)
- [ADR-068 (proposed — awaiting human maintainer written legal approval): Platform license resolution](./ADR-068_PLATFORM_LICENSE_RESOLUTION.md)
- [ADR-069 (proposed — ready for owner activation alongside ADR-068): Single-host self-hosted community profile](./ADR-069_SINGLE_HOST_SELF_HOSTED_COMMUNITY_PROFILE.md)

## Change rule

Changes to accepted decisions require a new dated ADR that names the superseded decision, alternatives considered, compatibility impact, migration plan, and rollback strategy.
