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
(`spectro_quota_owner`), and `QuotaReconciliationWorker`. In ADR-067 PR 3 these
paths remain opt-in and are intentionally not wired into
`apps/ingest/src/server.ts`: all quota, retention, and self-serve switches
default to `off`, and C1–C4 gates remain open.
