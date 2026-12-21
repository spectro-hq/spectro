# Proactive alerts and notification delivery (ADR-062)

## Boundaries

Ingestion remains a synchronous validation and durable-admission edge. It does not evaluate rules or perform notification network I/O. The processor writes each batch to ClickHouse first, then records error observations and lifecycle decisions in PostgreSQL, and only then acknowledges JetStream. A projection failure therefore causes ordinary redelivery; ClickHouse `ReplacingMergeTree` and the observation key `(project_id, environment, fingerprint, event_id)` converge the retry.

Outbound delivery and threshold evaluation run in an independently scheduled bounded worker loop, so provider or DNS timeouts never block JetStream event processing. Each iteration waits for completion plus a bounded cadence, avoiding a busy loop on idle or failure. Coordinated shutdown waits for both the current event pull and in-flight alert work before closing dependencies. Rule evaluation, delivery leases, retries, and suppression audit are control-plane state. External side effects are at least once: every notification carries its stable delivery ID, and receivers should deduplicate it.

## Regression ordering and offline outbox guard

A resolved issue reopens only when all of these are true in one serialized PostgreSQL transaction:

1. Immutable `admitted_at_ms` is after `resolved_at`. Per-attempt `processed_at_ms` and projector wall time never order a regression.
2. The stable event ID has no observation at or before resolution. Observation insertion, lifecycle update, `system` / `regression` history, and delivery idempotency records commit together.
3. The release/time guard passes. The resolved release and releases registered at or before resolution are historical. A release registered after resolution supplies new-release evidence. Without that evidence, client event time must be within `SPECTRO_ALERT_CLIENT_CLOCK_SKEW_MS` (default 300000, maximum 900000) of resolution. Client time never relaxes the admission cutoff.

Rows without valid immutable admission metadata are historical-only. Historical occurrences remain queryable in ClickHouse. `ignored` issues never reopen or notify automatically. Human Resolve locks the same issue boundary and records database resolution time, optional registered fix release, maximum observed admission watermark, and observation cursor. Admission, release-registration, and database hosts need synchronized clocks.

## Rules and management

The Console **Settings → Alerts** section supports channel creation/replacement, enable/disable controls, all three rule types, and recent delivery status. Owner/Admin membership is rechecked for every read and mutation. Mutations require a human session, exact Console Origin, and session-bound CSRF token. Responses are `no-store` and never contain encrypted or plaintext secrets.

The three rule types are exactly:

- `new_issue`: first observed server fingerprint in the project/environment;
- `issue_regression`: the atomic resolved-to-open transition above;
- `threshold`: `error_count`, `http_5xx_failure_rate`, or `web_vital_poor_ratio` over fixed 60/300/900/1800/3600-second windows, with minimum samples, comparison, threshold, cadence, and cooldown.

Cadence cannot exceed its window. Ratio thresholds are between zero and one. Cooldown is 60–86400 seconds. Threshold queries are fixed parameterized `FINAL` aggregates with ClickHouse time/thread/read-row/read-byte/overflow guards; `FINAL` prevents unmerged broker duplicates from changing counts, ratios, or minimum samples. The scheduler selects only due rules and rotates failed attempts behind other due work. Source-alert rule rows are locked in fixed order before cooldown decisions. There is no custom expression or SQL input. Delivery idempotency includes rule ID, rule revision, source event or evaluation window, and channel. Cooldown and disabled-destination suppressions retain delivery audit rows.

Management routes are rooted at `/v1/projects/:projectId/environments/:environment`:

- `GET|POST /alert-channels`, `PATCH|DELETE /alert-channels/:channelId`;
- `GET|POST /alert-rules`, `PATCH|DELETE /alert-rules/:ruleId`;
- `GET /alert-deliveries?limit=1..100&cursor=<sequence>`.

DELETE is a disabling/revoking tombstone, preserving foreign-key audit and queued-delivery history.

## Secrets and outbound adapters

`SPECTRO_ALERT_SECRET_KEY` is required by the hosted API and by the delivery worker. Supply exactly 32 bytes as 64 hexadecimal characters or base64. `SPECTRO_ALERT_SECRET_KEY_VERSION` defaults to 1. Channel JSON is encrypted with AES-256-GCM and channel/revision associated data. The API returns only a non-secret destination hint. Replace a channel secret to rotate it. Never print environment files, decrypted channel rows, webhook URLs with credentials, invitation tokens, or provider authorization data.

### Signed webhook

Destinations are HTTPS without userinfo or fragments. The exact bounded JSON body is signed as:

```text
X-Spectro-Timestamp: <unix-seconds>
X-Spectro-Signature: sha256=<HMAC-SHA256(secret, "<unix-seconds>.<body>")>
X-Spectro-Delivery-Id: dlv_...
```

Bodies contain bounded rule/project/environment/fingerprint/release/window metadata and an authorized `/app/...` evidence link, not raw events, traits, source maps, request/response bodies, or secrets. Redirects are rejected by default. One total deadline covers initial DNS resolution, every redirect resolution, connection, read, and response time; each transport receives only the remaining time and an abort signal, and no transport starts after expiration. DNS answers and every connection/redirect target are revalidated; the request lookup is pinned to the validated answer. Loopback, private, CGNAT, link-local, metadata, documentation, multicast, unspecified, IPv4-mapped, unique-local, and other special-use addresses are denied. Connect/read/total timeouts and response reads are bounded.

### Slack

Only canonical `https://hooks.slack.com/services/...` incoming webhooks are accepted. Slack receives a bounded structured message and an authorized evidence link through the same DNS/IP, timeout, retry, and redirect policy. The incoming URL is an encrypted secret and never a destination supplied by event data.

### Transactional email and invitations

Alerts and ADR-053 invitations share `EmailDeliveryPort`. Configure SMTP with:

- `SPECTRO_SMTP_HOST`, optional `SPECTRO_SMTP_PORT` (465 for secure mode, otherwise 587);
- `SPECTRO_SMTP_SECURE=true` for implicit TLS, or `SPECTRO_SMTP_REQUIRE_TLS=true` (the default) for STARTTLS;
- optional paired `SPECTRO_SMTP_USERNAME` / `SPECTRO_SMTP_PASSWORD`;
- optional `SPECTRO_SMTP_TOTAL_TIMEOUT_MS` (100–30000, default 20000), the single deadline for one SMTP transaction;
- `SPECTRO_EMAIL_FROM` as a single address.

One total deadline covers queueing, DNS, connection, implicit TLS/STARTTLS, greeting, AUTH, MAIL/RCPT/DATA, and the final response; expiry actively destroys the underlying socket so no late DATA is sent. The default and maximum both stay below the default 60-second delivery lease, while connection, greeting, DNS, and inactivity timeouts remain stage bounds. Production refuses SMTP without TLS. With no SMTP settings, email alerts remain retrying as `provider_unavailable`; configure the provider before enabling email channels. Invitation creation still returns its manual fragment link and reports `emailDelivery` as `sent`, `failed`, or `not_configured`. Email failure does not accept an invitation or change membership, and manual copying remains available. Plaintext invitation secrets exist only in the established creation/delivery flow and are never persisted or logged.

## Delivery states and operations

`queued → sending → delivered` is the success path. Retryable provider/HTTP 429/5xx/timeout failures become `retrying` with bounded exponential backoff and jitter. The same row and idempotency key are reused, up to five attempts. Nonretryable destination/validation/HTTP failures become `failed`. Each item is claimed immediately before its own send rather than pre-claiming a batch. The worker atomically rechecks lease ownership and rule/channel authorization before external I/O, so slow earlier requests cannot expire unstarted tail claims and revocation suppresses unstarted work. Removing a destination from a rule suppresses its queued, retrying, and claimed-but-unstarted deliveries while retaining other channels; claims also require the current rule-channel attachment. Sending leases expire after at most five minutes (60 seconds by default), allowing another worker to recover a crashed attempt without creating a new logical delivery. An expired fifth-attempt lease becomes `failed / attempts_exhausted` instead of remaining stuck. Only safe error codes are stored; provider response bodies and secrets are not logged.

Rollback switches are independent:

```sh
SPECTRO_REGRESSION_PROJECTION_MODE=disabled  # stop new regression decisions; keep delivery available
SPECTRO_ALERT_DELIVERY_MODE=disabled         # keep queued audit intact; stop external sends
SPECTRO_ALERTING_MODE=disabled               # disable both for full rollback
```

Do not drop alert tables or decrypt secrets during rollback. Re-enabling resumes durable queued/retrying/expired-lease work.

## Migration, backup, and verification

Apply `011_proactive_alerting_and_notifications.sql` with the normal ledger command before starting the new API/processor:

```sh
pnpm --filter @spectro/api migrate
```

Preexisting staging `.env` files must gain a newly generated `SPECTRO_ALERT_SECRET_KEY` before API/processor startup; the staging prepare script generates it for new environments and refuses to rotate existing credentials. The ClickHouse processor role requires INSERT and SELECT only on `spectro.events_v1` for durable writes and fixed threshold reads. Fresh bootstrap grants both; rolling deployment also applies `infra/staging/clickhouse-alert-grants.sql` so existing volumes receive the idempotent SELECT grant without recreating users or containers. Back up PostgreSQL before migration. The existing custom-format `pg_dump` includes observations, encrypted channels, rules, deliveries, history, and audit. Restore into an isolated database, then run `scripts/staging-postgres-verify.sql` and `scripts/staging-postgres-permissions-drill.sql`. Ingestion retains SELECT only on `project_write_keys` and has no alert-table privileges.

Verification:

```sh
pnpm verify
COMPOSE_PROJECT_NAME=<disposable-project> docker compose -f infra/docker/compose.yaml up -d --wait
COMPOSE_PROJECT_NAME=<disposable-project> pnpm --filter @spectro/api migrate
COMPOSE_PROJECT_NAME=<disposable-project> pnpm test:integration
```

The real suite covers late projection, lost ACK with newer processing time, old-release 24-hour outbox replay, old client timestamps, exact-once regression, ignored suppression, concurrency, all threshold metrics, cooldown audit, retries, expired leases, encrypted CRUD, role isolation, and actual `pg_dump`/`pg_restore`. Notification tests use local/injected endpoints only.
