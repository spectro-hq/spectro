# Ingestion service

`pnpm --filter @spectro/ingest dev` uses the local-only `sp_local_dev` key when
`SPECTRO_INGEST_API_KEY` is unset and no write-key database URL is configured.

Hosted production ingestion uses `SPECTRO_INGEST_KEY_POSTGRES_URL`, a dedicated
read-only PostgreSQL credential with `SELECT` access to `project_write_keys`.
It never shares the product API's write-capable `SPECTRO_POSTGRES_URL`. The
ingestion service looks up SHA-256 verifiers, enforces each key's project and
environment scope, checks optional exact origin restrictions, and fails closed
when the lookup database is unavailable. A scoped write key can only admit
events; it does not grant Console or query access.

The internal `IngestWriteKeyGrant` includes the stable `writeKeyId` from
`project_write_keys.id` for future quota accounting. It never includes the raw
key or verifier. `@spectro/ingest` also exports `PostgresQuotaAdmissionRepository`
(`quota.admit` and `quota.finish_attempt` for `spectro_quota_reserver`),
`FencedQuotaAdmissionCoordinator`, `PostgresQuotaReconciliationRepository`
(`spectro_quota_reconciler`), `PostgresQuotaOperatorReleaseRepository`
(`spectro_quota_owner`), and `QuotaReconciliationWorker`.

## Default-off quota admission wiring (ADR-067 PR 6)

All live activation switches remain strictly `off` by default, and **Gates C1,
C3, and C4 remain open**. Setting `SPECTRO_QUOTA_ADMISSION_MODE=enabled` is an
explicit opt-in; production enforcement, online shadow traffic, logical expiry,
physical deletion, and self-serve signup are **not** authorized by PR 6.

- `SPECTRO_QUOTA_ADMISSION_MODE`: `off` (default) or `enabled`. When `off`,
  `apps/ingest/src/server.ts` creates no quota PostgreSQL pool, initializes no
  managed custody client, and attaches no `quotaAdmission` handler.
- `SPECTRO_QUOTA_RESERVER_POSTGRES_URL` (required when `enabled`): dedicated
  least-privilege `spectro_quota_reserver` PostgreSQL URL, distinct from both
  `SPECTRO_INGEST_KEY_POSTGRES_URL` and `SPECTRO_POSTGRES_URL`.
- Timing overrides (optional when `enabled`): `SPECTRO_QUOTA_LEASE_MS`
  (default `60000`, range `50..300000`), `SPECTRO_QUOTA_PUBLISH_TIMEOUT_MS`
  (default `15000`), and `SPECTRO_QUOTA_LEASE_SAFETY_MARGIN_MS` (default
  `1000`), requiring `publishTimeout + safetyMargin < leaseMs`.
- Managed AWS KMS + Object Lock S3 custody (required when `enabled`; fails
  closed at startup and rejects `local-test`):
  - `SPECTRO_QUOTA_CUSTODY_PROVIDER=aws-kms+object-lock-s3`
  - `SPECTRO_QUOTA_KMS_REGION`, `SPECTRO_QUOTA_KMS_CURRENT_VERSION`,
    `SPECTRO_QUOTA_KMS_KEYS_JSON` (version -> `{ kmsKeyId, knownAnswerMacHex }`),
    optional `SPECTRO_QUOTA_KMS_ENDPOINT` (HTTPS required in production)
  - `SPECTRO_QUOTA_S3_BUCKET`, optional `SPECTRO_QUOTA_S3_REGION`,
    `SPECTRO_QUOTA_S3_ENDPOINT` (HTTPS required in production),
    `SPECTRO_QUOTA_S3_PREFIX`, `SPECTRO_QUOTA_S3_FORCE_PATH_STYLE`,
    `SPECTRO_QUOTA_S3_OBJECT_LOCK_MODE` (`COMPLIANCE` required in production)
  - `SPECTRO_QUOTA_AWS_ACCESS_KEY_ID`, `SPECTRO_QUOTA_AWS_SECRET_ACCESS_KEY`,
    optional `SPECTRO_QUOTA_AWS_SESSION_TOKEN`,
    optional `SPECTRO_QUOTA_CUSTODY_TIMEOUT_MS` (`500..30000`, default `5000`)

Before listening, `apps/ingest/src/server.ts` runs `verifyStartup()` against
every configured KMS key version's known-answer HMAC check and verifies the S3
bucket has Object Lock enabled. Arbitrary inputs are SHA-256 pre-hashed with a
domain separator before KMS `GenerateMac`/`VerifyMac` so raw payloads never
leave the service boundary. S3 policy-protection records require a version ID,
active Object Lock (`COMPLIANCE` mode or legal hold), matching scope, valid KMS
MAC, and a monotonic minimum trusted policy revision floor.

Fastify logging redacts `x-spectro-key`, `authorization`, and `cookie` headers
and never logs rejected event payloads or AWS secrets. Shadow `would_reject`
entries emit only bounded scope/window/resource/`retryAfter` metadata.

### Rollback (`enforce -> shadow -> off`)

To roll back an enforced project without losing accounting history, transition
its policy row from `enforce` to `shadow` (or `off`), or set
`SPECTRO_QUOTA_ADMISSION_MODE=off` / `quota.service_switches.quota_mode = 'off'`.
Rollback preserves all reservation cycles, attempt evidence, event-admission
identities, links, usage periods, and uncertain holds; it never deletes ledger
rows.

## CORS and SDK retry compatibility

- Ingestion CORS permits only `POST` and `OPTIONS`, allows `content-type` and
  `x-spectro-key`, and exposes `Retry-After` through
  `Access-Control-Expose-Headers: Retry-After`. Reverse proxies (including
  Caddy) must preserve both `Retry-After` and `Access-Control-Expose-Headers`.
- `OPTIONS` preflight requests return `204` before authentication and perform no
  write-key lookup, no admission, no quota accounting, and set no `Retry-After`
  authority. Cross-origin `POST` requests still enforce write-key authentication,
  exact origin allowlists, and project/environment scope.
- Updated `@spectro/browser` clients classify permanent `400`/`401`/`403`/`409`/`413`
  rejections and honor `Retry-After` on `429` and retryable `503` across all
  send lanes. Legacy SDKs (`<= 0.1.0-alpha.1`) keep bounded generic retry
  behavior and ignore `Retry-After`; do not rely on `context.sdk.version` as an
  authenticated transport capability.
