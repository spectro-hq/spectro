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
role. In ADR-067 PR 2 that repository is intentionally not wired into the
ingestion service: all quota switches default to `off`, and no shadow,
enforcement, expiry, deletion, or self-serve runtime path is started.
