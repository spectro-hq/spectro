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
key or verifier. `@spectro/ingest` also exports
`PostgresQuotaAdmissionRepository`, which calls the narrow `quota.admit`
PostgreSQL function through a dedicated least-privilege `spectro_quota_reserver`
role. Under ADR-067 that repository remains intentionally unwired in the
ingestion service: all quota switches default to `off`, C1–C4 gates remain open,
and no shadow, enforcement, expiry, deletion, or self-serve runtime path is
started.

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
