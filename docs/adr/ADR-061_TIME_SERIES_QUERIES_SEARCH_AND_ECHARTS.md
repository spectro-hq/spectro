# ADR-061: Time-series queries, enriched search dimensions, and Console ECharts integration

Status: accepted  
Date: 2026-12-20  
Accepted: 2026-12-20 (Owner approval of PR #24 and Epic #14; D1–D6 approved as Option A)

## Context

`PRODUCT.md` commits the React Console to ECharts and investigation across time range, release, browser, and device. The current Console exposes event lists and aggregate detail surfaces but no time-series chart dependency. The event query in `apps/api/src/events.ts` supports exact type/name/release/session/page/fingerprint filters and the shared query validator caps every window at 31 days.

ADR-035 stores common typed dimensions and preserved JSON in one `spectro.events_v1` table. `services/processor/src/clickhouse.ts` already writes `user_id`, `anonymous_id`, `page_path`, `trace_id`, and `tags`, but the Product API does not expose filters for them. Browser, OS, and device remain in preserved context JSON, so repeated filtering would parse JSON at query time. ADR-041 requires bounded, authorized, parameterized `FINAL` queries; ADR-051 reinforces bounded observation and explicit failure behavior.

This decision extends those query and storage decisions without introducing arbitrary analytics, longer unbounded windows, or a second event-plane model.

## Decision

### Bounded time-bucket endpoints

Add domain-specific time-series routes under the independently deployable Product API:

- `GET /v1/projects/:projectId/events/timeseries` and `/issues/timeseries` for bounded occurrence and affected-session/issue series.
- `/performance/timeseries` for metric sample count, p75/p95, and rating counts or ratios by page/metric.
- `/network/timeseries` for request count, failure count/rate, and bounded latency percentiles by target/page where requested.

Every route uses existing human or explicitly authorized read-only machine authorization and requires project, environment, and inclusive epoch-millisecond `from`/`to` bounds.

- Keep the 31-day maximum window. Support only `1m`, `5m`, `15m`, `1h`, and `1d` intervals. Reject combinations producing more than 366 buckets; clients may request fewer buckets but cannot supply arbitrary durations.
- Align buckets to UTC and return epoch-millisecond bucket starts plus explicit metric units. Return zero-filled buckets within the validated range where the domain semantics permit it, and distinguish zero samples from missing/null percentile values.
- Query `spectro.events_v1 FINAL` initially with static SQL and parameter values. Group only by server-approved dimensions and bound the number of returned series as well as the number of buckets.
- Apply configured ClickHouse execution guards including `max_execution_time`, `max_rows_to_read`, and `max_bytes_to_read`. Timeouts, limit violations, and unavailable query state fail closed as `503 query_unavailable` without raw SQL, stored payloads, or infrastructure details. Invalid caller input retains stable 400-series machine-readable errors.
- Reuse the same filters and drill-down parameters as the corresponding list/overview surfaces so selecting a bucket leads back to validated event or session evidence.

### Authorized filters and additive storage dimensions

Extend the existing event list and relevant aggregate DTOs with strict Zod validation for:

- Exact `userId`, `anonymousId`, `pagePath`, and `traceId` filters over existing typed columns.
- One bounded tag key/value filter at a time using validated protocol tag-key syntax and `tags[key]`; arbitrary SQL map expressions and unbounded tag maps are not accepted.
- Exact `browserName`, `osName`, and `deviceType` filters over additive `MATERIALIZED LowCardinality(String)` columns derived from bounded protocol context. Missing context uses the established empty-value convention. These columns avoid repeated runtime JSON parsing for low-cardinality environment dimensions on newly written rows.
- A bounded `query` string of at most 128 characters for case-insensitive substring matching over normalized error message or the explicit interaction monitor target. Require `type=error` or `type=interaction` when `query` is present, so the filter cannot become an unrestricted all-payload scan. Do not support arbitrary regular expressions, DOM text, credentials, bodies, or user traits.

All caller values remain parameterized. The 31-day window, project/environment scope, result caps, and execution guards are mandatory for every substring query. Query behavior is substring search, not a claim of full-text relevance ranking.

Windows longer than 31 days, rollup tables, projections, and materialized views remain deferred until retention TTL and measured query evidence justify them under ADR-035.

### Console ECharts integration

- Add ECharts to `@spectro/web` through tree-shaken `echarts/core` imports only: the required Line/Bar charts, Grid/Tooltip/Brush components, and the selected Canvas or SVG renderer. Do not import the full `echarts` bundle.
- Isolate chart code behind reusable domain boundaries and lazy-load heavy chart surfaces where it improves the initial Console bundle. Server state remains in TanStack Query.
- Keep the 90% quiet / 10% signal presentation rule. Charts supplement existing aggregates and evidence links; they do not replace tabular values or investigation context.
- Provide accessible summaries and tabular fallbacks, keyboard-operable range controls, readable focus states, and text equivalents for bucket values. Color is not the only carrier of rating or failure state.
- Under ADR-028, disable animated transitions when `prefers-reduced-motion` is set and avoid decorative motion in all modes. Under ADR-033, brush selection updates TanStack Router `from`/`to` search parameters; it does not create a separate global chart-state store.

## Alternatives considered

### Parse browser/OS/device JSON on every filtered query

Rejected for the new recurring low-cardinality filters. Additive materialized columns make the common query shape explicit while preserved JSON remains the protocol-faithful source for migration and validation.

### Accept arbitrary bucket durations and long retention windows

Rejected because a short interval over a long range creates unbounded result and scan costs. The fixed interval set and 366-bucket ceiling preserve predictable API and UI behavior.

### Add event-type tables or materialized views now

Rejected without measured evidence. Time-series aggregation over the existing table answers the current product need; rollup design belongs with retention and observed latency/cardinality data.

### Import the complete ECharts package globally

Rejected because it increases the initial Console bundle and couples unrelated routes to chart code. Modular imports and lazy boundaries keep visualization local to the surfaces that need it.

### Build a general full-text or SQL search API

Rejected because arbitrary search undermines authorization, cost bounds, and the typed event contract. The `query` filter is deliberately narrow and restricted to two evidence domains.

## Compatibility and consequences

- Event and envelope JSON Schemas do not change. Existing event-list clients remain compatible; new filters and routes are additive.
- `spectro.events_v1` remains the one event table. Materialized columns are additive under ADR-035, but existing rows require either a bounded verified backfill or explicit fallback semantics before historical filters can be considered complete.
- `FINAL`, substring matching, and multiple series can be expensive. Query latency, examined rows/bytes, and rejected limits must be measured before any projection or rollup proposal.
- Empty buckets and null percentiles have different meanings and must remain distinguishable in charts and tables.
- ECharts adds a focused Console dependency and chart lifecycle ownership. Reduced-motion, disposal, resize, and route-state behavior become part of the Console test surface.

## Migration and rollback

1. Add materialized browser/OS/device columns with an ordered ClickHouse migration. Verify newly inserted rows against `context_json`; plan and execute any historical backfill in bounded batches with read/result comparison rather than assuming materialization populates old rows.
2. Add filter DTOs and parameterized query support, followed by domain time-series endpoints. Test authorization, 31-day/366-bucket caps, execution-limit failure, substring scope, null/zero semantics, and list-drill-down parity across real API and ClickHouse boundaries.
3. Add modular ECharts surfaces with unit tests and browser checks for keyboard controls, accessible fallback, reduced motion, disposal, and URL brush updates.
4. Rollback hides or disables the new chart and query routes and stops advertising the new filters. Additive columns can remain unused. If a migration is unsafe, serve only the prior list/overview queries; do not drop preserved JSON or rewrite event payloads.

## References

- [Product stack, positioning, and accessibility](../../PRODUCT.md)
- [ADR-028, ADR-033, ADR-035, ADR-041, and ADR-051](./SPECTRO_ADR_V1.md)
- [ADR-035: ClickHouse event storage V1](./ADR-035_CLICKHOUSE_EVENT_STORAGE_V1.md)
- [ADR-041: Event query API V1](./ADR-041_EVENT_QUERY_API_V1.md)
- [ADR-051: Bounded live event observation](./ADR-051_LIVE_EVENT_OBSERVATION.md)
- [Apache ECharts](https://echarts.apache.org/)
