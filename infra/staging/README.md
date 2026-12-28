# Hosted staging

Operator deployment for ADR-054, not a customer self-hosted distribution. Build on the target ARM64 host. Requires Docker Compose, TCP 80/443, DNS pointing to the host, and the Auth0 callback configured for the Console host.

## Prepare

From the repository root, generate credentials on the server:

```sh
docker run --rm -v "$PWD/infra/staging:/setup" node:22-bookworm-slim node /setup/prepare.mjs
```

Edit `infra/staging/.env` locally on that server. Confirm `SPECTRO_OIDC_CLIENT_ID` matches the Auth0 application, and fill `SPECTRO_OIDC_CLIENT_SECRET`. Quote values containing `$` or `#` using single quotes. Keep mode 0600. Never paste the file into a chat, commit it, or run `docker compose config` without `--quiet`, since expanded configuration contains credentials. Preparation refuses to overwrite an existing file. Generated credentials are safe for connection URLs and initialization SQL. When upgrading an environment created before ADR-062, generate and add a new independent 32-byte `SPECTRO_ALERT_SECRET_KEY` before starting the API or processor; do not rotate existing database or OIDC credentials. SMTP settings are optional, but production SMTP requires TLS.

## Build and start

```sh
docker compose -f infra/staging/compose.yaml config --quiet
docker compose -f infra/staging/compose.yaml build
docker compose -f infra/staging/compose.yaml up -d
docker compose -f infra/staging/compose.yaml ps
```

Compose reads `.env` adjacent to its first configuration file. PostgreSQL bootstrap creates scoped roles only on a fresh volume. The migration job uses the dedicated `spectro_migrator` account (never shared with runtime containers), which owns the `public` schema, application DDL objects, and the `public.control_plane_migrations` ledger. The grant job then permits ingestion to read only `project_write_keys`, ensures `spectro_api` holds only `public` application-table DML, and revokes all access on `public.control_plane_migrations` from `PUBLIC`, `spectro_api`, and `spectro_ingest`. Fresh PostgreSQL bootstrap also creates the NOLOGIN quota roles `spectro_quota_owner`, `spectro_quota_reserver`, `spectro_quota_processor`, `spectro_quota_reader`, and `spectro_quota_reconciler`, granting `CREATE` on the database and `SET ROLE` membership on `spectro_quota_owner` exclusively to `spectro_migrator`, and granting `spectro_quota_reader` to `spectro_api` with `INHERIT TRUE, SET FALSE` solely for read-only execution of `quota.get_project_usage(text)` (migration 014). Runtime roles (`spectro_api` and `spectro_ingest`) never hold `spectro_quota_owner` membership, direct `quota.*` table privileges, `public` schema ownership, ledger privileges, or database `CREATE`, so they cannot alter schema objects, tamper with the migration ledger, assume the quota owner, or invoke `quota.operator_release`, and `spectro_ingest` holds no `spectro_quota_reader` membership. When upgrading an existing PR 2 staging volume, add a new `POSTGRES_MIGRATOR_PASSWORD` to `infra/staging/.env` and run `infra/staging/postgres-quota-preflight.sh` as the PostgreSQL admin role (passing the password via stdin, never argv; `scripts/deploy-staging.sh` performs this automatically before running `migrate`), which also transfers existing `public` schema/object ownership to `spectro_migrator` and revokes runtime access to `public.control_plane_migrations`. Migration 013 fails with an actionable error if `spectro_quota_reconciler` has not been pre-provisioned for a restricted migrator. Quota behavior remains off and nothing in staging activates shadow, enforcement, retention, or self-serve. ClickHouse bootstrap creates the event table and separate SELECT/INSERT users only on a fresh volume; the processor has both privileges only on `spectro.events_v1` for durable writes and bounded threshold reads. Rolling deployment applies `clickhouse-alert-grants.sql` to upgrade existing volumes with the idempotent processor SELECT grant without recreating users or data containers. Never change generated database passwords in `.env` without an explicit database credential rotation; restarting containers does not update persisted users.

Caddy serves the static landing page at `/`, the built console SPA under `/app/`, and routes `/v1/*` to the API on the Console HTTPS host.

It obtains certificates automatically. The second host routes to ingestion. No database or NATS port is published. The health endpoints are liveness checks, not proof of durable event delivery.

`scripts/deploy-staging.sh [<sha>]` automates a release from the operator machine: it uploads the tracked tree of `<sha>` (default `HEAD`), reuses the server-side `infra/staging/.env`, builds `release-<sha>` images, runs the migration ledger, rolls `api ingest processor web` with data-service identity checks, and verifies `/health`, `/`, `/app/`, and the auth session endpoint externally. `--verify-only` re-runs the external checks without deploying.

## Acceptance and operations

Check HTTPS `/health` on both hosts; complete a real Auth0 login, create a workspace and scoped write key, send SDK events from an allowed origin, and confirm Events/Issues/Performance/Network/Live show them. Verify a revoked key fails and another user cannot read the workspace. Staging starts with empty data and does not copy local users or keys.

```sh
docker compose -f infra/staging/compose.yaml exec processor node services/processor/dist/status.js
docker compose -f infra/staging/compose.yaml logs --tail=50 api ingest processor
```

Capture a known-good image tag before updates. Build new images, review schema compatibility and take database backups before rerunning migrations, then recreate applications. When upgrading a pre-existing JetStream stream created before the 4 KiB header-headroom fix (`max_payload: 1052672`), add `NATS_ADMIN_PASSWORD` to `infra/staging/.env` before recreating `nats`, then run `SPECTRO_NATS_USER=jetstream_admin SPECTRO_NATS_PASSWORD=... node infra/staging/upgrade-jetstream-max-msg-size.mjs` (or `node packages/pipeline/dist/upgrade-jetstream.js`, built inside `@spectro/pipeline` so NATS modules resolve cleanly). The least-privilege `jetstream_admin` account holds only `$JS.API.INFO`, `$JS.API.STREAM.INFO.SPECTRO_ADMITTED`, and `$JS.API.STREAM.UPDATE.SPECTRO_ADMITTED`, while runtime `ingest`/`processor` accounts intentionally lack `STREAM.UPDATE`. The command raises `max_msg_size` to `1052672` idempotently while preserving queued messages. For rollback restore the prior compatible application images; keep data volumes. Never run `down --volumes`. Disk space, queue backlog and processing failures require regular inspection. Logs rotate at 10 MB per file, three files per container. ClickHouse is capped at 3 GB memory; measure actual workload before increasing traffic. The runtime currently retains the workspace build toolchain; production image minimization is follow-up work.

Hetzner host backups alone do not demonstrate database recovery. Before inviting external testers, configure encrypted off-host database backups, protect their credentials, and perform a restore drill. Event retention remains an open product decision: this deployment does not silently add a TTL.
