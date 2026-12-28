# Product API

The product API owns authorized read access to Spectro data. Its current query surfaces are:

```http
GET /v1/projects/:projectId/events
GET /v1/projects/:projectId/events/timeseries
GET /v1/projects/:projectId/issues
GET /v1/projects/:projectId/issues/timeseries
PATCH /v1/projects/:projectId/issues/:fingerprint
GET /v1/projects/:projectId/issues/:fingerprint/history
GET /v1/projects/:projectId/performance
GET /v1/projects/:projectId/performance/timeseries
GET /v1/projects/:projectId/network
GET /v1/projects/:projectId/network/timeseries
GET /v1/projects/:projectId/releases
GET /v1/projects/:projectId/live
```

Historical list endpoints require `environment`, `from`, and `to`; timestamps are inclusive Unix epoch milliseconds and a query window is capped at 31 days. `limit` defaults to 50 and is capped at 100. Use the opaque `nextCursor` response value as `cursor` for the next page.

## Live observation

Live observes **processed** events, not ingestion acknowledgements. It requires the same project/environment read permission as Events. `environment` is required; optional exact `type`, `name`, and `sessionId` filters apply. Omitted `from`/`to` select the last 60 seconds of server processing time. Explicit windows are capped at five minutes, with at most five seconds of future clock tolerance. Unknown filters and malformed values return `400 invalid_query`.

Each response contains `data`, `from`, `to`, `observedAt`, and optional `nextCursor`. Drain subsequent pages using the returned fixed `from`/`to`, unchanged scope/filters, and cursor. Ordering is descending `(processed_at_ms, event_id)`, independently of occurrence time. A page has at most 100 protocol-validated events and a 2 MiB serialized response budget. All requests recheck authorization and use `Cache-Control: no-store`. Query execution is capped at two seconds, two million read rows, and 256 MiB of scanned data; exceeding a cap fails closed with `503 query_unavailable`, not partial success or private storage diagnostics.

The Console targets a three-second poll cadence, rechecks a 60-second overlap, deduplicates IDs, and drains at most five pages/8 MiB per update. This is bounded, best-effort observation, **not lossless streaming**. Long disconnections, delayed storage visibility beyond overlap, or load limits may miss arrivals; Events remains the historical investigation path. See [ADR-051](../../docs/adr/ADR-051_LIVE_EVENT_OBSERVATION.md).

The event list accepts optional exact filters for `type`, `name`, `release`, `sessionId`, `pageId`, `fingerprint` (32-character hexadecimal), `userId`, `anonymousId`, `pagePath`, `traceId`, a single paired `tagKey`/`tagValue` filter (`^[A-Za-z][A-Za-z0-9_.-]{0,63}$`, matched via `mapContains(tags, ...)`), and the additive materialized context columns `browserName`, `osName`, and `deviceType` (`desktop`, `mobile`, `tablet`, `unknown`). It also accepts a bounded `query` (trimmed 1–128 characters) for case-insensitive substring matching strictly when `type=error` (error message) or `type=interaction` (target `monitorId`); providing `query` without `type=error` or `type=interaction` returns `400 invalid_query`. The issue list accepts the same dimension filters and `query` over error messages. Performance and network lists accept the same dimension filters (`userId`, `anonymousId`, `pagePath`, `traceId`, `tagKey`/`tagValue`, `browserName`, `osName`, `deviceType`).

## Bounded UTC time-series queries

The four `/timeseries` routes (`events`, `issues`, `performance`, `network`) accept the same authorization (Console session `project:read` or `telemetry:read` machine token), 31-day inclusive `[from, to]` cap, and domain filters as their list counterparts.

- Fixed `interval` values are `1m`, `5m`, `15m`, `1h`, and `1d` (UTC-aligned epoch-millisecond buckets). Omitting `interval` selects the finest fixed interval yielding at most 366 buckets; any explicit combination producing more than 366 buckets returns `400 invalid_query`.
- Empty count buckets are zero-filled (`0`); empty percentile (`p75`, `p95`) and `failureRate` buckets return `null`.
- `/events/timeseries` returns `count` and `affectedSessionCount` and supports optional `groupBy=type` or `groupBy=release` capped at the top 8 series (`truncatedSeriesCount` reports omitted groups).
- `/issues/timeseries` returns `occurrenceCount`, `issueCount`, and `affectedSessionCount`.
- `/performance/timeseries` returns `sampleCount`, rating counts (`goodCount`, `needsImprovementCount`, `poorCount`), and `p75`/`p95` with explicit `unit` (`ms` or `score`) when `metric` is provided (when `metric` is omitted, `unit`, `p75`, and `p95` are `null` so units are never mixed).
- `/network/timeseries` returns `requestCount`, `failureCount`, `failureRate` (`ratio` or `null`), and `p75Duration`/`p95Duration` (`ms` or `null`).
- Queries execute against `spectro.events_v1 FINAL` with parameterized SQL and ClickHouse execution guards (`max_execution_time = 2`, `max_rows_to_read = 2000000`, `max_bytes_to_read = 268435456`, `read_overflow_mode = 'throw'`). Guard violations, timeouts, and storage outages fail closed with `503 query_unavailable`.

The issue list groups error events by that fingerprint inside the selected project, environment, and time window; it accepts optional exact `name`, `release`, and lifecycle `status` filters. Each issue reports occurrence, affected-session, and affected-user counts plus first/latest evidence and its PostgreSQL-backed lifecycle status.

The performance list groups field measurements by metric and page path. It accepts optional exact `metric`, `pagePath`, and `release` filters and reports sample and affected-session counts, average, p75, p95, rating distribution, first/latest evidence, and the latest release. Its opaque cursor orders groups by latest evidence, metric, and page path.

The network list groups privacy-sanitized requests by initiator, method, URL, and page path. It accepts optional exact `initiator`, `method`, `success`, `pagePath`, and `release` filters and reports request, failure, session, duration-percentile, response-class, and transport-failure counts. Query strings, credentials, headers, and bodies are never part of this surface.

Send an authorized PATCH body such as `{ "environment": "production", "status": "resolved" }` to change lifecycle state. Accepted statuses are `open`, `resolved`, and `ignored`. The bounded history endpoint requires `environment` and accepts `limit`. In hosted mode, the authenticated Console user becomes the history actor.

Local development intentionally denies event access until a project and bearer token are configured:

```bash
SPECTRO_AUTH_MODE=local \
SPECTRO_API_LOCAL_PROJECT_ID=prj_local \
SPECTRO_API_LOCAL_TOKEN=local-secret \
pnpm --filter @spectro/api dev
```

Then query the local API without putting credentials in the URL or event payload:

```bash
curl --get http://localhost:4400/v1/projects/prj_local/events \
  --header 'Authorization: Bearer local-secret' \
  --data-urlencode environment=development \
  --data-urlencode from=1789368000000 \
  --data-urlencode to=1789368060000
```

Replace `events` with `issues`, `performance`, or `network` to query the corresponding aggregate using the same authorization and time-window contract.

`SPECTRO_CLICKHOUSE_URL`, `SPECTRO_CLICKHOUSE_USER`, `SPECTRO_CLICKHOUSE_PASSWORD`, and `SPECTRO_CLICKHOUSE_DATABASE` override the local ClickHouse defaults. The static bearer-token adapter requires `SPECTRO_AUTH_MODE=local` and cannot run with `NODE_ENV=production`. With no mode selected outside production, product access is denied.

`SPECTRO_POSTGRES_URL` overrides the local PostgreSQL connection used for issue lifecycle state.

Apply ordered control-plane migrations before starting a deployed API or after pulling schema changes:

```bash
pnpm --filter @spectro/api migrate
```

Migrations `003_auth_control_plane.sql` and `004_oidc_login_attempts.sql` add the hosted SaaS identity, organization, project, environment, Console session, and one-time OIDC login-transaction tables from ADR-050.

Hosted mode requires `SPECTRO_AUTH_MODE=hosted`, `SPECTRO_POSTGRES_URL`, `SPECTRO_PUBLIC_ORIGIN` (an HTTPS origin shared by Console and API), `SPECTRO_AUTH_CSRF_SECRET` (at least 32 bytes), `SPECTRO_ALERT_SECRET_KEY` (32-byte base64 or hexadecimal key for notification channels), `SPECTRO_OIDC_ISSUER` (HTTPS), `SPECTRO_OIDC_CLIENT_ID`, and `SPECTRO_OIDC_CLIENT_SECRET`. Register `${SPECTRO_PUBLIC_ORIGIN}/v1/auth/callback` as the provider redirect URI. Production startup refuses local or missing authentication mode. The provider must support OIDC Authorization Code, PKCE S256, and an ID token with a stable subject.

`GET /v1/auth/login` starts login; `GET /v1/auth/callback` consumes its browser-bound, one-time state and creates a seven-day, revocable host-only session. `GET /v1/auth/session` returns the current Spectro user ID and session-bound CSRF token (never the session credential). `POST /v1/auth/logout` requires an exact same-origin `Origin` header and `X-CSRF-Token` and revokes the session. Issue PATCH uses the same CSRF check. All hosted project reads and writes verify the live session, organization membership, project, environment, and action. Never send OIDC provider tokens to the SPA.

Login does not provision organizations or projects automatically. The hosted Console guides a new user through creating one organization and its first project, then opens Project settings to create a scoped Browser write key. Invitations, member administration, and ownership transfer remain ADR-050 follow-ups.

For Auth0 acceptance before a staging domain is available, see [local HTTPS authentication](../../docs/operations/auth-local.md). For a deployed environment, see [hosted authentication staging acceptance](../../docs/operations/hosted-auth-staging.md).

## Workspace provisioning

Hosted mode exposes these same-origin, cookie-authenticated endpoints:

| Method | Path                                         | Permission / response                                                                   |
| ------ | -------------------------------------------- | --------------------------------------------------------------------------------------- |
| GET    | `/v1/organizations`                          | Current user's memberships, including each organization ID, name and role               |
| POST   | `/v1/organizations`                          | Any active Console user; creates the organization and its Owner membership, returns 201 |
| GET    | `/v1/organizations/:organizationId/projects` | Any current member; projects with registered environment names                          |
| POST   | `/v1/organizations/:organizationId/projects` | Owner or Admin; creates the project and its environments, returns 201                   |

Both POST routes require the exact Console `Origin` and session-bound `X-CSRF-Token` returned by `/v1/auth/session`. Organization bodies are `{ "name": "My team" }`; project bodies are `{ "name": "Storefront", "environments": ["production", "staging"] }`. Names are trimmed and limited to 120 characters. A project requires 1–10 distinct, trimmed environment names of up to 64 characters. Request bodies are limited to 8 KiB. Unknown properties are rejected; user, role and resource IDs cannot be assigned by the caller. Names need not be unique, and POST requests are not idempotent; clients must not automatically retry creation after an ambiguous response.

GET routes accept `limit` (default 50, maximum 100) and `cursor`. Responses are `{ "data": [...] }` with an optional `nextCursor` containing the last resource ID. Results are ordered by ID; pass the returned cursor unchanged to the same endpoint. Cursors and organization IDs never grant access. Unknown and inaccessible organizations both return 403; missing or invalid sessions return 401. All responses produced by these routes use `Cache-Control: no-store`.

Apply migration `005_workspace_audit_log.sql` before using creation routes. Organization creation, Owner membership and the audit entry commit together. Project creation, environments and its audit entry also commit together. Membership is checked and locked within project transactions. Audit records contain actor ID, organization ID, resource ID, action and timestamp; they contain no session or provider credentials. New projects immediately use the existing project/environment authorization checks.

Run the real PostgreSQL acceptance with `SPECTRO_POSTGRES_URL` pointing to a migrated test database:

```sh
pnpm --filter @spectro/api migrate
pnpm --filter @spectro/api exec vitest run src/postgres-workspaces.integration.test.ts
```

The test creates isolated fixture users and organizations, checks provisioning through the HTTP boundary, cross-organization denial, all four roles, live membership removal, pagination, transaction rollback, audit actors and invalidated sessions, then removes only those fixtures. See [workspace provisioning acceptance](../../docs/operations/workspace-provisioning.md) for scope and rollout notes.

## Organization members and invitations

Hosted Settings exposes organization-wide membership through:

- `GET /v1/organizations/:organizationId/members`: member directory, all current roles.
- `PATCH .../members/:userId`: `{ "role": "viewer", "expectedRole": "member" }`; stale role changes return 409.
- `DELETE .../members/:userId`: remove workspace access.
- `GET /v1/organizations/:organizationId/invitations`: Owner/Admin invitation metadata.
- `POST .../invitations`: `{ "email": "colleague@example.com", "role": "member" }`; returns a one-time fragment link.
- `DELETE .../invitations/:invitationId`: revoke an unused invitation.
- `POST /v1/invitations/claim`: `{ "token": "<fragment secret>" }`; exact same-origin request, no session required, creates a ten-minute HttpOnly continuation cookie but grants no access.
- `POST /v1/invitations/preview` and `/accept`: `{}` with session-bound CSRF and that continuation cookie; only the matching verified recipient can preview and explicitly accept.

All protected mutations require the Console Origin and `X-CSRF-Token`; reads and
mutations recheck current membership. Admins cannot manage Owner access. Removing
or demoting the last active Owner is rejected transactionally. Invitations expire
after seven days, are single-use, and are capped at 100 pending per organization.
Lists accept `limit=1..100` and an ID cursor, returning an optional `nextCursor`.
Member email is directory/profile data, not an account identifier for merging.
When SMTP is configured, the shared `EmailDeliveryPort` sends the one-time invitation link after creation. The response retains the manual link and reports `emailDelivery: sent | failed | not_configured`; failures never accept the invitation or mutate membership. Plaintext invitation tokens are not persisted or logged.

Login binds the allowlisted `returnTo` path to OIDC state. Valid paths are `/app` (default), `/app/invite` and `/app/onboarding`.
Optional `prompt=login` supports reauthentication without accepting arbitrary
provider parameters. See [membership acceptance](../../docs/operations/organization-membership.md).

## Proactive alerts

Migration `011_proactive_alerting_and_notifications.sql` adds occurrence observations, resolution watermarks, encrypted notification channels, deterministic alert rules, delivery idempotency/retry state, and regression history. Owner/Admin Console users manage channels, rules, and recent delivery status under **Settings → Alerts** with same-origin CSRF and audit. See [alerting operations](../../docs/operations/alerting.md) for endpoint contracts, secret management, HMAC/SSRF policy, SMTP, backup/restore, and rollback.

## Scoped machine API tokens

Migration `009_machine_api_tokens.sql` adds independently revocable Product API credentials for automation. Owners and Admins manage them through the hosted, cookie-authenticated control plane:

| Method | Path                                           | Behavior                                                                                                          |
| ------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| GET    | `/v1/organizations/:organizationId/api-tokens` | Lists metadata without verifiers or plaintext; `limit=1..100` (default 50) and an ID cursor                       |
| POST   | same path                                      | Creates a token and returns `{ "token": "spk_…", "metadata": … }` once, with status 201                           |
| DELETE | `.../api-tokens/:tokenId`                      | Revokes an organization token; repeated revocation returns 204 and only the first writes a revocation audit entry |

POST and DELETE require the exact Console `Origin` and session-bound `X-CSRF-Token`; all management responses are `Cache-Control: no-store` and request bodies are capped at 8 KiB. Unknown organizations, nonmembers, Members, and Viewers receive 403. A token ID outside the path organization returns 404. Creation accepts a trimmed `label` (1–120 characters), at least one distinct scope, optional unique `projectIds` and `environments` allowlists, and either `expiresInDays` or an ISO `expiresAt`. Lifetime is bounded to 1–365 days and defaults to 90 days. Empty/omitted allowlists mean organization-wide eligibility for the granted scope; otherwise every project and environment must belong to the organization and selected projects. Creation/revocation, membership checks, and bounded scope audit metadata commit in one PostgreSQL transaction. Only a SHA-256 verifier and non-secret hint are stored.

Automation sends `Authorization: Bearer spk_<secret>`. The initial scopes are exactly:

- `telemetry:read`: read-only GET access to `/events`, `/events/timeseries`, `/issues`, `/issues/timeseries`, `/issues/:fingerprint/history`, `/performance`, `/performance/timeseries`, `/network`, `/network/timeseries`, `/releases`, and `/live` under a project, subject to the token allowlists and the existing query bounds.
- `releases:write`: CI two-phase release artifact upload under `/v1/projects/:projectId/releases/:releaseVersion/artifacts/stage` and `/:stagingId/finalize`, plus read-only artifact metadata listing (`GET .../artifacts`). Browser write keys and Console session cookies are rejected on upload routes, and this scope grants no telemetry read access.

## Release artifacts and source maps

Migration `010_release_artifacts_and_symbolication.sql` adds immutable `releases`, `release_artifacts`, and the bounded `error_symbolication_decisions` freeze ledger (ADR-059).

| Method | Path                                                                             | Auth / behavior                                                                                                                              |
| ------ | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/v1/projects/:projectId/releases/:releaseVersion/artifacts/stage`               | `releases:write` machine token only; streams gzip or JSON base64 `.map`, validates Source Map v3, SHA-256, and bounds with no DB transaction |
| POST   | `/v1/projects/:projectId/releases/:releaseVersion/artifacts/:stagingId/finalize` | `releases:write` machine token only; promotes immutable blob, enforces quotas and uniqueness under advisory lock, marks `eligible`           |
| GET    | `/v1/projects/:projectId/releases/:releaseVersion/artifacts`                     | Console reader or `releases:write` / `telemetry:read` token; lists metadata only (never raw `.map` contents or `sourcesContent`)             |

Upload source maps from CI using the zero-dependency CLI:

```sh
SPECTRO_API_TOKEN='spk_<secret>' pnpm sourcemaps:upload \
  --api-url https://console.example.com \
  --project prj_example \
  --environment production \
  --release 1.2.3 \
  --dir ./dist/assets \
  --url-prefix /assets
```

Configure `SPECTRO_ARTIFACTS_DIR` (local volume adapter) or the `SPECTRO_ARTIFACTS_S3_*` variables (`S3ArtifactBlobStore` SigV4 adapter) on both `apps/api` and `services/processor`.

Machine credentials are accepted only on routes that explicitly declare a capability. Issue PATCH, organization/token/member administration, invitations, write keys, and auth routes remain human-session-only; any `Authorization` header on those routes returns 403 even when a valid Console cookie is also present. In hosted mode, any `Authorization` header on a machine-capable route takes precedence over the Console cookie: malformed, unknown, expired, or revoked credentials return 401 rather than falling back to the cookie. Scope, project, environment, or organization mismatch returns 403. Missing configuration and lookup failures fail closed with 503. Browser `project_write_keys` remain ingestion-only and cannot query the Product API.

Each successfully authenticated machine token has an in-memory token-bucket limit of 120 requests per 60 seconds per API process. Excess requests return 429 `rate_limited` with `Retry-After`. `last_used_at` updates are best-effort, throttled to at most one write per five minutes, and never awaited by a valid query. Credentials, verifiers, raw authorization headers, and private storage errors are never echoed. The Console API Guide documents the implemented routes and examples without storing tokens in URLs or browser storage.

Run the real PostgreSQL acceptance against a migrated database when Docker/PostgreSQL is available:

```sh
pnpm --filter @spectro/api migrate
pnpm --filter @spectro/api exec vitest run src/postgres-api-tokens.integration.test.ts
```

## Browser write keys

Hosted mode exposes project/environment-scoped key management:

| Method | Path                                                           | Permission / behavior                                                           |
| ------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| GET    | `/v1/projects/:projectId/environments/:environment/write-keys` | Owner/Admin only; returns metadata and the configured public ingestion endpoint |
| POST   | same path                                                      | Owner/Admin only; creates an overlapping key and returns its secret once        |
| DELETE | `.../write-keys/:keyId`                                        | Owner/Admin only; revokes the key                                               |

Write-key POST and DELETE require the exact Console `Origin` and session-bound `X-CSRF-Token`. The POST body is `{ "environment": "production", "label": "Browser production", "allowedOrigins": ["https://app.example.com"] }`. `allowedOrigins` is optional, capped at 20 exact HTTPS origins; HTTP is accepted only for localhost development. Empty means any origin may use the public ingestion endpoint, so configure origins for production sites. Keys are project/environment-specific. Create a replacement before revoking an existing key to rotate without an ingestion gap. Raw secrets are returned only by create and are never stored or logged; the database stores a SHA-256 verifier and a non-secret hint. Revocation and creation are included in the workspace audit log.

`SPECTRO_INGEST_PUBLIC_ENDPOINT` is the public Browser SDK base URL. Production must provide it over HTTPS; local hosted-auth mode proxies `https://localhost:5188/ingest` to the local ingestion service. The ingestion service needs `SPECTRO_INGEST_KEY_POSTGRES_URL`, configured with a dedicated read-only role that has `SELECT` only on `project_write_keys`. The product API keeps using its write-capable `SPECTRO_POSTGRES_URL`; never share the API credential with ingestion.

Ingest verifies the submitted key, optional `Origin` policy, and every event's project and environment before admission. Scope mismatch rejects the entire envelope. A database lookup outage fails closed with 503. Browser keys are admission scopes, not user identities or read/admin credentials. The five MIT SDK packages (`@spectro/protocol`, `@spectro/types`, `@spectro/core`, `@spectro/browser`, `@spectro/react`) are published on npm under the `alpha` tag (`0.1.0-alpha.1`).

## Project admission quota schema (default off)

Migration `012_quota_admission.sql` lands the bounded, additive ADR-067 PR 2 quota foundation. It creates the `quota` schema with text project/environment scope, minimal event identity records (`event_admission_index`), explicit event-to-cycle links (`event_admission_links`), reservation/submission records, monthly usage periods, token buckets, project policies, and a singleton `service_switches` row. Every activation switch defaults to `off`:

- `quota.service_switches.quota_mode = 'off'`; `retention_mode = 'off'`; `self_serve_mode = 'off'`.
- `quota.project_admission_policies.mode = 'off'` by default.
- The migration adds no logical expiry, physical deletion, TTL, self-serve path, or production deployment behavior, and no runtime entry point calls the reservation repository.

`012_quota_admission.sql` also provisions least-privilege NOLOGIN roles:

- `spectro_quota_owner` owns the `quota` schema and functions. It only has column-level `SELECT` on `project_write_keys (id, project_id, environment, revoked_at)` and has no Console, membership, artifact, alert, or general table access. Schema migrations run under the dedicated `spectro_migrator` login account (which holds `CREATE` on the database and `SET ROLE` on `spectro_quota_owner`), never under runtime `spectro_api` or `spectro_ingest` credentials. Existing PR 2 volumes must run `infra/staging/postgres-quota-preflight.sh` as the PostgreSQL admin role before applying migration 013 so `spectro_quota_reconciler` and `spectro_migrator` exist and persistent `spectro_quota_owner` membership is revoked from `spectro_api`.
- `spectro_quota_reserver` has `USAGE` on `quota` and `EXECUTE` on `quota.admit(...)` only; it has no table privileges and no access to Console secrets or `project_write_keys`. `PUBLIC` execute is revoked on every quota function and the internal helpers.
- `spectro_quota_processor` has `USAGE` on `quota` and read-only `EXECUTE` on `quota.resolve_event_admissions(jsonb)` only; `spectro_quota_reconciler` has `USAGE` on `quota` and `EXECUTE` on `quota.list_unresolved_reservations(integer, bigint, boolean, integer)`, `quota.unresolved_reservation_metrics()`, and `quota.reconcile_ack(...)` only; `spectro_quota_reader` has `USAGE` on `quota` and read-only `EXECUTE` on `quota.get_project_usage(text)`, `quota.get_retention_state()` and `quota.get_self_serve_mode()` (inherited by `spectro_api` with `INHERIT TRUE, SET FALSE` and zero direct `quota.*` table privileges).

Migration `013_quota_fenced_publish.sql` extends this default-off foundation for ADR-067 PR 3 with fenced publish ownership (`quota.admission_attempts`, lease columns on `quota.admission_reservations`, `quota.reconciliation_events`), `quota.finish_attempt(...)`, bounded `quota.list_unresolved_reservations(...)`, optional `quota.unresolved_reservation_metrics()`, `quota.reconcile_ack(...)`, owner-only `quota.operator_release(...)`, and read-only `quota.resolve_event_admissions(...)`, plus the dedicated `spectro_quota_reconciler` NOLOGIN role. Every live switch remains strictly `off`, `quota.operator_release` is not granted to any runtime role, and C1–C4 remain open.

Migration `014_quota_usage_read.sql` adds two read-only indexes on `quota.admission_reservations` and the snapshot-consistent `SECURITY DEFINER` function `quota.get_project_usage(text)` (fixed `search_path = pg_catalog`, `PUBLIC` execute revoked, granted strictly to `spectro_quota_reader`). `spectro_api` inherits `spectro_quota_reader` (`INHERIT TRUE, SET FALSE`) so it can serve `GET /v1/projects/:projectId/usage` without gaining direct `quota.*` table access, `spectro_quota_owner` membership, or `quota.operator_release` access.

Migration `016_retention_logical_expiry.sql` adds the default-off singleton table `quota.retention_state` (`policy_revision`, `mode` defaulting strictly to `'off'`, `retention_interval_ms`, `legacy_cutover_ms`, monotonic `recovery_floor_ms`, `coverage_verified` defaulting to `false`, `updated_at`), the monotonic `BEFORE UPDATE` trigger `quota.enforce_retention_state_monotonicity()`, and the narrow read-only `STABLE SECURITY DEFINER` function `quota.get_retention_state()` (fixed `search_path = pg_catalog`, `PUBLIC` execute revoked, granted strictly to `spectro_quota_reader` and `spectro_quota_processor`, returning `coverage_verified` and live PostgreSQL `clock_timestamp()` as `server_now_ms`). `SPECTRO_RETENTION_MODE` defaults strictly to `off` (zero rows filtered, zero extra lookups, zero custody config required). When explicitly set to `enabled`, `apps/api/src/server.ts` requires complete managed AWS KMS + Object Lock S3 custody configuration (`createManagedQuotaCustody` + `verifyStartup()`, passing `policyProtection` to `PostgresRetentionPolicyRepository`), every Product API query store (events, sessions, issues/occurrences, performance, network, releases, live polling, all four time-series endpoints, and MCP calls backed by Product API routes) recomputes `effectiveTrustedNowMs = Math.max(now(), recoveryFloorMs)` fresh on every request and every cursor page using the centralized overflow-free parameterized ClickHouse predicate from `@spectro/pipeline`, aggregate list endpoints switch pagination ordering to their expiry-invariant group keys while active so expiring a group's newest event between pages cannot duplicate it, cursors carrying forged or unexpected expiry metadata are rejected (`400 invalid_query`), and lookup outages, unverified `coverage_verified = false`, misconfiguration, or stale S3 policy floors fail closed (`503 query_unavailable`). PR 7 adds **no** physical ClickHouse `TTL` DDL (deferred to PR 8), leaves migrations `012`–`015` untouched, and keeps **Gates C1, C3, and C4 open**.

### Project usage read endpoint

`GET /v1/projects/:projectId/usage` returns `Cache-Control: no-store` with exact integer PostgreSQL admission counts (`confirmed`, `pending`, `limit`, `remaining`), explicit `unit: "bytes"` for canonical validated envelope byte fields, UTC `periodStart` / `periodResetAt`, `policyRevision`, effective `mode` (`off` | `shadow` | `enforce`), `generatedAt`, per-environment breakdown from the same reservations, and `previousPeriodsPendingCount`. When global `quota_mode` is `shadow` or `enforce` and no `project_admission_policies` row exists for the project, it fails closed with `503 quota_unavailable` (matching `quota.admit()`). All organization roles with `project:read` (Owner, Admin, Member, Viewer) may read their own project's usage; cross-project and unknown-project requests return the same non-enumerating `403 forbidden`. Machine callers require an unrestricted (no environment allowlist) `telemetry:read` token scoped to the project; any `Authorization` header takes precedence over Console cookies. No policy-mutation, deletion, or billing endpoints are exposed. All quota/retention/self-serve switches remain `off` and C1–C4 remain open.

`quota.admit(...)` revalidates the active write key and scope inside a transaction serialized with key revocation/scope updates, uses PostgreSQL `clock_timestamp()` and UTC month arithmetic, enforces atomic envelope reservation, deterministic lock ordering, and zero partial deduction on rejection. `IngestWriteKeyGrant` now carries the stable `writeKeyId` from `project_write_keys.id` and never carries raw key material or verifiers. The quota behavior remains `off` unless an operator explicitly changes the switches and a project policy; PR 2 does not wire any ingestion shadow or enforcement path.

Managed digest-key custody contracts live in `@spectro/pipeline` (`QuotaDigestKeyCustody`, `QuotaExternalPolicyCustody`, and `LocalTestQuotaCustody`). The required managed target is encoded as **AWS KMS** for versioned HMAC-SHA256 keys and **Object Lock S3** for the minimum trusted policy revision floor and checkpoint digests. Only an in-memory local test adapter is implemented; no cloud client exists, and the managed placeholder fails closed.

Apply the migration and run the quota contract/integration gates:

```sh
pnpm --filter @spectro/api migrate
SPECTRO_INTEGRATION=1 pnpm --filter @spectro/integration-tests exec vitest run quota-admission.integration.test.ts
pnpm test:ops
```

### OIDC onboarding (ADR-067 PR 9, default off)

Migration `017_self_serve_onboarding.sql` adds completed attempts, extends the login and audit checks, and grants only `spectro_quota_reader` access to the read-only switch function `quota.get_self_serve_mode()` outside its owner. It leaves all activation switches unchanged. **Gate C4 remains open.** Public activation needs separate owner approval after capacity, quota enforcement, recovery, retention and real OIDC browser acceptance. Project admission policies remain operator-managed. Under enforcement, a new project needs an approved policy before ingestion and usage become available.

`SPECTRO_SELF_SERVE_MODE` defaults to `off`, which skips the database lookup. With hosted auth enabled, `waitlist` or `oidc` takes effect only when `quota.service_switches.self_serve_mode` matches exactly. A mismatch, missing row or lookup error yields `off`. Waitlist mode requires a credential-free HTTPS `SPECTRO_WAITLIST_URL`. The landing page reads `GET /v1/public/onboarding-config` without credentials and keeps its static fallback on failure.

`POST /v1/onboarding/bootstrap` requires OIDC mode, a live Console session, same-origin CSRF, a verified email, and a 16–128 character `Idempotency-Key` using letters, digits or `._:-`. Supply `organizationName`, `projectName`, `environment` and optional `allowedOrigins` under the same rules as browser keys. A 201 returns the scoped key once and the configured ingestion endpoint. Reuse the same request key after an ambiguous response. A 200 replay returns metadata only. Attempts store a SHA-256 request-key digest and a 30-day expiry marker. No cleanup job is enabled.

The candidate onboarding profile permits one automatically created organization per user and caps projects, environments per project and active keys per scope at 3, 3 and 5. Each bootstrap creates one of each in a new organization. These checks apply to bootstrap only. Five completed attempts per user in 24 hours and 30 requests per source per hour are the candidate limits. The bounded per-process limiter uses HMAC-SHA256 derived from the CSRF secret over the direct peer address. It ignores forwarded headers. Behind a proxy, peers can share a budget. Validate the trusted proxy boundary and aggregate abuse controls before activation.

`GET /v1/onboarding/status?projectId=…&environment=…` requires a Console session and current `project:read` access. It reports the latest visible event in the past 31 days. A successful key creation or ingestion acknowledgement alone cannot establish visibility. Both onboarding routes reject machine credentials and return non-cacheable responses.
