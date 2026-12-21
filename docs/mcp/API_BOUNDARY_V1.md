# MCP and CLI Product API boundary V1

This document defines the exact Product API surface, credential and origin rules, pagination/scanning behavior, Console deep links, and known API gaps for `spectro-mcp/v1`. See [MCP_CONTRACT_V1.md](./MCP_CONTRACT_V1.md) for tool DTOs and [THREAT_BOUNDARY_V1.md](./THREAT_BOUNDARY_V1.md) for security rules.

## 1. Service boundary

`@spectro/mcp` and the CLI are HTTP clients of the public Product API only. They never read PostgreSQL, ClickHouse, NATS JetStream, artifact blob storage, or infrastructure environment variables, and they never construct SQL. Every request is a read-only `GET` against the fixed route registry in section 2.

All routes require `environment` as a query parameter because the ADR-058 machine authorizer checks token allowlists against it. All used routes declare the `telemetry:read` capability in `apps/api/src/app.ts` and return `Cache-Control: no-store`.

## 2. Shared read-only Product API routes

The route registry is closed: any path, method, or query key not listed here is rejected locally before any network request.

| Route ID           | Method & path                                             | Used by                                      | Query parameters accepted by the bridge                                                                                                                                                           | Response DTO validated by bridge            |
| ------------------ | --------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `issues.list`      | `GET /v1/projects/:projectId/issues`                      | `list_issues`                                | `environment`, `from`, `to`, `name`, `release`, `status`, `userId`, `anonymousId`, `pagePath`, `traceId`, `tagKey`, `tagValue`, `browserName`, `osName`, `deviceType`, `query`, `limit`, `cursor` | `{ data: IssueSummary[], nextCursor? }`     |
| `events.list`      | `GET /v1/projects/:projectId/events`                      | `get_issue_evidence`, `get_session_timeline` | `environment`, `from`, `to`, `type`, `name`, `release`, `sessionId`, `pageId`, `fingerprint`, dimension filters, `query` (not used by tools), `limit`, `cursor`                                   | `{ data: EventListItem[], nextCursor? }`    |
| `issues.history`   | `GET /v1/projects/:projectId/issues/:fingerprint/history` | `get_issue_evidence`                         | `environment`, `limit`                                                                                                                                                                            | `{ data: IssueLifecycleHistoryRecord[] }`   |
| `releases.list`    | `GET /v1/projects/:projectId/releases`                    | `get_release_health`                         | `environment`, `from`, `to`, `limit` (fixed 50), `cursor`                                                                                                                                         | `{ data: ReleaseHealth[], nextCursor? }`    |
| `performance.list` | `GET /v1/projects/:projectId/performance`                 | `list_performance_groups`                    | `environment`, `from`, `to`, `metric`, `release`, dimension filters, `limit`, `cursor`                                                                                                            | `{ data: PerformanceGroup[], nextCursor? }` |
| `network.list`     | `GET /v1/projects/:projectId/network`                     | `list_network_groups`                        | `environment`, `from`, `to`, `initiator`, `method`, `success`, `release`, dimension filters, `limit`, `cursor`                                                                                    | `{ data: NetworkGroup[], nextCursor? }`     |

Dimension filter keys: `userId`, `anonymousId`, `pagePath`, `traceId`, `tagKey`, `tagValue`, `browserName`, `osName`, `deviceType`.

Route parameter construction:

- `projectId` must match `^prj_[A-Za-z0-9_-]{1,120}$`; it is inserted after validation and `encodeURIComponent`.
- `fingerprint` must match `^[0-9a-f]{32}$`; it is inserted after validation.
- No other path parameter is used. Release versions are query values only, never path segments.
- Query strings are built only from the allowlisted keys with `URLSearchParams`; undefined optional fields are omitted; cursors are passed through verbatim.
- Request count per call is bounded: 1 for `list_issues`, `get_session_timeline`, `list_performance_groups`, `list_network_groups`; 2 for `get_issue_evidence` (events then lifecycle history); 1–10 for `get_release_health`.

API response validation is strict and independent from the tool output schemas:

- `issues.list` rows must match the existing `ErrorIssueSummary` fields plus lifecycle enrichment (`fingerprint` 32-hex, optional `name`, `message`, counts, `firstSeen`, `lastSeen`, `latestEventId`, optional `latestPagePath`/`latestRelease`, `status` in `open|resolved|ignored`, optional `statusUpdatedAt`).
- `events.list` rows must contain a protocol-shaped `event` and `processing` metadata (processing version, `envelopeSentAt`, optional `admittedAt`, `processedAt`, optional `errorFingerprint`/`fingerprintVersion`/`symbolication`). The API has already validated each stored event against the Event Protocol JSON Schema; the bridge validates the surrounding transport DTO and projects bounded fields.
- `issues.history` rows contain `id`, `fingerprint`, optional `previousStatus`, `status`, optional `actorId`, optional `action`, optional `sourceEventId`/`sourceAdmittedAt`/`sourceReleaseVersion`, and `changedAt`.
- `releases.list` rows contain `release`, `eventCount`, `errorCount`, `affectedSessionCount`, `poorPerformanceCount`, `networkFailureCount`, `firstSeen`, `lastSeen`, `latestEventId`.
- `performance.list` rows contain `metric`, `unit`, optional `pagePath`, counts, `average`, `p75`, `p95`, rating counts, `firstSeen`, `lastSeen`, `latestEventId`, optional `latestRelease`.
- `network.list` rows contain `initiator`, `method`, `url`, optional `pagePath`, request/failure/session counts, duration stats, status-class and transport-failure counts, `firstSeen`, `lastSeen`, `latestEventId`, optional `latestStatus`/`latestRelease`.

Any shape violation, non-JSON response, or missing required field fails closed with `api_response_invalid`; no partial evidence is returned. Upstream bodies are never echoed in errors or logs.

## 3. Credentials, origin, and HTTP client rules

### 3.1 Credential

- Format: `spk_` followed by exactly 43 URL-safe base64 characters, matching `^spk_[A-Za-z0-9_-]{43}$` (the existing `parseMachineTokenAuthorization` format). It must be an ADR-058 machine token with scope `telemetry:read` and eligibility for the requested project/environment.
- Sent only as `Authorization: Bearer <token>` to the validated API origin. Browser write keys (`X-Spectro-Key`), `__Host-spectro-session` cookies, OIDC tokens, and any `releases:write`-only token are not accepted. The bridge never falls back from a failed Authorization header to a cookie or another credential.
- Source: environment variable `SPECTRO_API_TOKEN` only. There is no token config file, CLI token flag, or interactive prompt; this keeps the credential boundary small and matches ADR-063's explicit environment input.
- Missing token → `missing_token` (CLI exit 3). Malformed format → `invalid_token` (exit 3). Validation happens after origin validation and before any HTTP request.
- Never accept token/origin/header/path/method arguments in tool calls. Reject `--token`, `-t`, or equivalent CLI flags as unknown options. Never write tokens to URLs, deep links, logs, stdout, stderr, temp files, shell history, or MCP messages.
- Before any request, recursively scan every tool argument string for the active token or an `spk_` token-shaped value; reject with `invalid_arguments` without echoing the value. Ordinary upstream telemetry strings are sanitized/redacted before output and before deep-link construction; the final serialized output is guarded so no credential material can leave.
- Upstream opaque cursors and identity fields (for example pagination cursors and session/page/user/trace/artifact/lifecycle identifiers) cannot be safely redacted without corrupting continuation or identity semantics. If they contain credential material, fail closed with `api_response_invalid` before emitting a cursor, continuation URL, error document, CLI output, or MCP envelope.

### 3.2 API origin and origin leak prevention

- API requests use `apiOrigin` from `--api-origin` (CLI only), then `SPECTRO_API_ORIGIN`. There is no implicit default origin: missing origin fails with `configuration_invalid` (exit 2) before reading or sending a token.
- Console deep links use `consoleOrigin` from `SPECTRO_CONSOLE_ORIGIN`, then `apiOrigin`. The token is **never** sent to `consoleOrigin`; if the origins differ, only `apiOrigin` receives the Authorization header. Outputs and diagnostics contain `consoleOrigin` only inside deep links and never include `apiOrigin`.
- Origin syntax validation (applied to both origins): parse as an absolute URL; reject any username/password, path other than empty/`/`, query, fragment, whitespace/control characters, or non-HTTP(S) scheme; normalize by removing a trailing `/`. Require `https:`. Allow `http:` only for loopback hosts `localhost`, `127.0.0.1`, or `[::1]` (with optional port), so local development works without weakening remote transport. Maximum origin length 512 characters.
- Do not honor redirects. Requests set `redirect: "error"` (or manual inspection); any 300–399 response fails with `redirect_rejected` and is never followed, so the Authorization header cannot reach a redirect target.
- Do not send or accept cookies or ambient browser credentials. Requests carry only: `Authorization: Bearer <token>`, `Accept: application/json`, and a non-secret `User-Agent: @spectro/mcp/<package-version>`. No `Cookie`, `Origin`, `Referer`, `X-Spectro-Key`, or proxy headers are added. `credentials: "include"`/`same-origin` is forbidden.
- Keep TLS certificate verification enabled; do not override Node TLS settings or accept user-supplied agents. Do not route requests through user-supplied proxies.
- Every request URL is `<validated apiOrigin>` + a path from the closed route registry + encoded allowlisted parameters. No arbitrary path, host, scheme, port, or header is accepted from tool inputs.
- Diagnostics never include the configured API origin, raw request URL/query, request/response headers, upstream response body, or private validation messages. Errors expose only the contract error code, static message, allowlisted HTTP status, optional retry-after seconds, and bounded field paths/static messages.

### 3.3 Request/response limits and error handling

- Per-request timeout: 10 seconds; per-tool wall-clock deadline: 30 seconds (including up to 10 sequential release scan pages). The abort timer remains active through response-body reads for both success and error HTTP statuses. A request that stalls after sending headers (including partial JSON bodies) is truly aborted and returns `api_timeout`; the tool deadline is shared across all requests in a multi-page call, and later tool calls remain usable after a timeout.
- Maximum upstream response body: 4 MiB (`4,194,304` bytes). Abort/reject with `api_response_too_large` when `Content-Length` exceeds it or streamed bytes cross it; do not buffer an unbounded body.
- Require `application/json` content type (parameters such as `charset=utf-8` allowed) and valid JSON. Fail with `api_response_invalid` otherwise.
- No automatic retries in v1. A 429 returns `rate_limited` with `retryAfterSeconds` parsed from `Retry-After` (integer seconds, clamped to 1–3600) and `retryable: true`; callers choose whether to retry. Transient network/5xx failures return `api_unreachable`/`api_timeout`/`api_unavailable`.
- API error mapping: 400 `invalid_request`/`invalid_query` without a cursor issue → `invalid_query`; 400 with a validation issue path `cursor` (or cursor decode failure) → `invalid_cursor`; 401 `invalid_token`/`unauthorized` → `invalid_token`; 403 `forbidden` → `forbidden`; 404/other unexpected status → `api_unavailable` (with `httpStatus`); 429 `rate_limited` → `rate_limited`; 503 `authorization_unavailable`/`query_unavailable`/`control_plane_unavailable` or any other 5xx → `api_unavailable`. API error messages are not copied into tool errors; only allowlisted codes/statuses influence the mapped error.
- Machine rate limits stay authoritative: 120 requests per 60 seconds per API process per token. `get_release_health` can consume up to 10 requests in one call.
- `get_release_health` release identifiers are exact credential-checked strings (up to 128 code points, including multibyte values). They are never byte-truncated for `requestedRelease`, `health.release`, or link filters; two distinct releases that share a long multibyte prefix remain distinct.

## 4. Windows and pagination

- `from`/`to` are inclusive epoch milliseconds. `from <= to` is mandatory. API historical list routes also cap the range at 31 days; the bridge adds the stricter 24-hour session-timeline cap and tool limits documented in the contract.
- All list routes use opaque keyset cursors. Treat cursor values as opaque strings: validate only the schema length bound, pass back unchanged to the same route, and never decode, modify, synthesize, or share across routes or changed filters/windows. Callers must keep project, environment, window, filters, and `to` fixed while paging.
- No offset pagination exists or is emulated.
- Tool output truncation never emits a cursor that skips omitted rows; see the budget fallback rules in [MCP_CONTRACT_V1.md](./MCP_CONTRACT_V1.md#44-budget-fallback-and-truncation-state).

## 5. Release health scan semantics

`GET /v1/projects/:projectId/releases` has only bounded pagination: `limit` is capped at 50 (default 20), `cursor` is opaque, and there is **no** release-version filter or single-release endpoint. `get_release_health` must not bypass the API (no direct storage access, no fetching an unbounded list) and must not report “no data” for a release it did not finish searching.

Exact scan algorithm for input `releases` (1–2 distinct versions) and optional resume `cursor`:

```text
startedFromBeginning = (input.cursor === undefined)
found = {}
pages = 0
cursor = input.cursor
loop:
  page = GET /v1/projects/:projectId/releases?environment=...&from=...&to=...&limit=50[&cursor=...]
  pages += 1
  releasesScanned += len(page.data)
  for row in page.data:
    if row.release in requested: found[row.release] = row
  if all requested in found:
    scan.status = "all_requested_found"; break          # nextCursor omitted
  if page.nextCursor is absent:
    scan.status = "complete"; break                     # nextCursor omitted
  if pages == 10:
    scan.status = "page_limit_reached"
    scan.nextCursor = page.nextCursor; break
  cursor = page.nextCursor
```

Per-release classification, preserving input order:

- Found in scanned pages → `status: "found"`, `health` and three drill-down links.
- Not found **and** `startedFromBeginning === true` **and** `scan.status === "complete"` → `status: "not_found_in_window"`. This is the only “no data in window” result.
- Not found otherwise → `status: "not_found_scan_incomplete"`. This covers both `scan.status === "page_limit_reached"` (more pages exist; pass `scan.nextCursor` back as input `cursor` to continue) and a resumed call (`startedFromBeginning === false`) whose remaining pages were exhausted: the prefix was not inspected by this call, so it cannot prove absence and must not overwrite or contradict results found on earlier pages. `scan.pagesScanned` counts pages in the current call, capped at 10 (≤ 500 rows).
- When `scan.status === "all_requested_found"`, every result is `found`.

Counts are scoped to the requested window, project, and environment. No composite health score, comparison, or inferred status is computed. Callers should keep the same window/release list when resuming and merge continuation results with earlier responses: keep prior `found` entries, and treat `not_found_in_window` as available only from a full from-start scan.

## 6. Session timeline ordering semantics

`GET /v1/projects/:projectId/events` has no `eventId` filter, returns `(timestamp DESC, eventId DESC)`, and pages backward with an opaque cursor. Therefore `get_session_timeline` is **window-only**:

- One call performs one events request with `sessionId` and the inclusive `[from, to]` (≤ 24 hours) plus optional exact `type`/`name`/`pageId`, `limit` (default 10, max 20), and optional API `cursor`.
- The returned page is the newest matching slice of the remaining window (or the next older slice when a cursor is supplied). The bridge sorts that page's items ascending by `(timestamp ASC, eventId ASC)` using ASCII code-point comparison for the UUIDv7 string. `order` in the output is fixed to that rule.
- `nextOlderCursor` is the API cursor for the next older slice under the same window and filters. Slices are each ascending; concatenating calls in call order walks backward in time. There is no global oldest-first traversal or eventId lookup.
- Timestamps and event IDs come from stored evidence; ordering is observational (including client clock timestamps from the SDK). The API and bridge do not establish causal relationships. To inspect evidence around one event, narrow `[from, to]` around that event's timestamp.
- Session events match only the explicit `sessionId` filter in the window; there is no session metadata/end-event guarantee. An empty slice with no cursor means no matching events in that window/slice.

## 7. Symbolication evidence mapping

- `GET /events` returns payload stack frames in `event.payload.stack` (minified; at most 50 frames per protocol) and optional processor-owned metadata in `processing.symbolication` with `status`, optional `artifactId`, and optional `frames` aligned by index.
- `get_issue_evidence` merges frame `i` from `payload.stack` (as `minified`) with `processing.symbolication.frames[i]` (as `original` when present/mapped). It never constructs original filenames/functions/coordinates from anything else. `symbolicated`, `partial`, `missing_artifact`, and `not_applicable` are copied as stored.
- Processing metadata in tool output carries only `{ status, artifactId? }` under `symbolication`; full frames are present once under `stack`, bounded by `frameLimit` and the 8 KiB stack cap. Timeline events keep a bounded stack preview in `payload.stack` instead of duplicating `processing.symbolication.frames`.

## 8. Console deep links

The Console is a React + Vite SPA under `/app/` (ADR-057). All deep links use the validated `consoleOrigin`, fixed `/app/...` paths, and URL-encoded search parameters. They never contain tokens, API origins, or raw user input beyond validated scope/evidence identifiers.

Common base search parameters for every link:

```text
project=<projectId>
environment=<environment>
range=24h                 # valid Console preset placeholder; from/to take precedence when present
source=live
from=<window.from>
to=<window.to>
```

`organization` is omitted because the token scope does not expose organization IDs; the Console resolves the project within the authenticated workspace. The Console `parseCustomWindowSearch` accepts custom from/to windows up to 31 days; all tool windows satisfy this.

| `rel`                 | Console path                        | Additional query parameters (schema-validated values)                                                                                                                                                                                                                                                                                    |
| --------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `console_issues`      | `/app/issues`                       | `status`, `name`, `release`, `query`, and API dimension filters from the tool request where applicable.                                                                                                                                                                                                                                  |
| `console_issue`       | `/app/issues`                       | Same scope/window/filters as `console_issues`, plus `issue=<fingerprint>` to select the issue detail panel.                                                                                                                                                                                                                              |
| `console_events`      | `/app/`                             | `type=error`, `fingerprint=<fingerprint>`, optional `release`.                                                                                                                                                                                                                                                                           |
| `console_event`       | `/app/`                             | `event=<eventId>` plus context: for issues `type=error&fingerprint=<fp>`; for session timeline `sessionId=<sessionId>&type=<type>&name=<name>`; for performance `type=performance&name=<metric event name>` (+ optional `pagePath`/`release`); for network `type=network&name=<initiator event name>` (+ optional `pagePath`/`release`). |
| `console_session`     | `/app/sessions/<encoded sessionId>` | Optional `event=<eventId>` when linking an occurrence in that session.                                                                                                                                                                                                                                                                   |
| `console_releases`    | `/app/releases`                     | Base only. The releases route has no selected-release URL parameter; per-release drill-down links use the three routes below with `release`.                                                                                                                                                                                             |
| `console_performance` | `/app/performance`                  | `metric`, `pagePath`, `release`, and API dimension filters from the tool request/group where applicable.                                                                                                                                                                                                                                 |
| `console_network`     | `/app/network`                      | `initiator`, `method`, `success` (`true`/`false`), `pagePath`, `release`, and API dimension filters from the tool request/group where applicable.                                                                                                                                                                                        |

Event-name mapping for `console_event` links:

- Performance metric → event name: `lcp` → `web_vital_lcp`, `inp` → `web_vital_inp`, `cls` → `web_vital_cls`, `fcp` → `web_vital_fcp`, `ttfb` → `web_vital_ttfb`, `long_task` → `long_task`, `navigation` → `navigation_timing`, `resource_timing` → `resource_request`.
- Network initiator → event name: `fetch` → `fetch_request`, `xhr` → `xhr_request`, `resource` → `resource_request`.

Deep-link values are credential-checked before interpolation and never contain the active token or token-shaped strings. Scope/identity selectors come from validated inputs or credential-checked exact identities; release identifiers (including multibyte values up to the schema's 128 code points) are preserved exactly, never truncated by display byte caps. Optional telemetry filters (`pagePath`, `release`) use the exact credential-safe original value when supported and within the 2,048-character URL budget and are omitted whole otherwise — never a truncated display prefix or `[REDACTED]` placeholder; unredactable identity fields containing credentials fail closed before links are built. Deterministic URL-length fallback: each URL must be valid against the schema pattern (HTTPS or loopback HTTP origin, `/app/` path, no userinfo, no whitespace) and at most 2,048 characters. If adding optional filter parameters exceeds 2,048, drop whole optional parameters in this fixed order until it fits: `query`, `userId`, `anonymousId`, `traceId`, `tagKey`, `tagValue`, `browserName`, `osName`, `deviceType`, `status`, `release`, `metric`, `initiator`, `method`, `success`, `pagePath`, `name`. Never drop base scope/window parameters or identity selectors (`issue`, `event`, `sessionId`, `type`, `fingerprint`).

The bridge only returns links; it never opens, fetches, or renders them.

## 9. Known API gaps and v1 handling

No backend change is required for the v1 contract; each gap is handled without bypassing the Product API:

| Gap                                                           | Evidence in current API                                                                                                | v1 handling / limitation                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No single-issue endpoint or `fingerprint` filter on `/issues` | `issueListQuerySchema` in `apps/api/src/issues.ts` has no fingerprint filter; `apps/api/src/app.ts` exposes only list. | `get_issue_evidence` uses `/events?fingerprint=&type=error` for occurrences and `/issues/:fingerprint/history` for lifecycle history. `evidenceFound` is false (and `lifecycle` is omitted) when both are empty, so the tool does not claim the issue exists; when evidence exists, `lifecycle.status` is the latest history status or `open` when occurrences exist without history. Window-scoped issue counts remain available through `list_issues`. |
| No affected-releases aggregate per issue                      | `/issues` reports only `latestRelease`; `/events` returns individual event release context.                            | `observedReleases` lists only releases seen in the returned occurrences; documented as not window-complete.                                                                                                                                                                                                                                                                                                                                              |
| `/issues/:fingerprint/history` has no cursor or window        | `issueLifecycleHistoryQuerySchema` accepts only `environment` and `limit` (1–100).                                     | The tool requests at most 20 latest records; `lifecycleHistoryComplete` is true only when fewer than the limit are returned. At limit 20, completeness cannot be proven via the API.                                                                                                                                                                                                                                                                     |
| No `eventId` filter on `/events`                              | `eventListQuerySchema` filters by session/page/etc., not event ID.                                                     | `get_session_timeline` is window-only; callers narrow around an event timestamp.                                                                                                                                                                                                                                                                                                                                                                         |
| `/events` is descending-only with opaque cursor               | `ClickHouseEventQueryStore.list` orders `timestamp_ms DESC, event_id DESC`; cursor decodes only in API.                | Each tool call returns one API page slice sorted ascending client-side; `nextOlderCursor` walks older slices; no synthetic cursor is created.                                                                                                                                                                                                                                                                                                            |
| `/releases` has no release filter and max `limit` 50          | `releaseListQuerySchema` in `apps/api/src/releases.ts`.                                                                | Bounded scan of ≤ 10 pages (500 rows) distinguishes `found`, `not_found_in_window` (exhaustive), and `not_found_scan_incomplete` with resume cursor.                                                                                                                                                                                                                                                                                                     |
| No session metadata endpoint or cross-page ascending query    | Only `/events?sessionId=` exists; session lifecycle is event data.                                                     | Timeline is bounded session events in a window; no session-completeness or end-event claim beyond cursors/truncation markers.                                                                                                                                                                                                                                                                                                                            |
| Live route is best-effort, not lossless                       | ADR-051 and `/live` docs.                                                                                              | The bridge does not use `/live`; historical `/events` is the deterministic evidence source.                                                                                                                                                                                                                                                                                                                                                              |
| Rate limit counts every HTTP request                          | Machine limiter 120 requests/60 s per API process.                                                                     | Request counts are bounded per call (1–2, or up to 10 for release scan); 429 is surfaced with retry-after, never retried automatically.                                                                                                                                                                                                                                                                                                                  |

Potential additive API improvements for a future reviewed workstream (not required for v1 and not implemented here): exact issue/fingerprint lookup, release-version filter on `/releases`, eventId filter or ascending order on `/events`, lifecycle history pagination, and per-issue affected-release counts.
