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

Compose reads `.env` adjacent to its first configuration file. PostgreSQL bootstrap creates scoped roles only on a fresh volume. The migration job uses the API schema-owner account and its ordered ledger. The grant job then permits ingestion to read only `project_write_keys`. Fresh PostgreSQL bootstrap also creates the NOLOGIN quota roles `spectro_quota_owner`, `spectro_quota_reserver`, `spectro_quota_processor`, and `spectro_quota_reader`, grants the API migration account `CREATE` on the database and membership with `SET ROLE` on the quota owner so migration 012 creates schema `quota` and its objects with dedicated ownership; an existing volume requires operator provisioning of those roles and grants before applying migration 012 (`CREATE ROLE ... NOLOGIN ...` for the four roles, `GRANT CREATE ON DATABASE spectro TO spectro_api`, and `GRANT spectro_quota_owner TO spectro_api WITH INHERIT FALSE, SET TRUE`). Quota behavior remains off and nothing in staging activates shadow, enforcement, retention, or self-serve. ClickHouse bootstrap creates the event table and separate SELECT/INSERT users only on a fresh volume; the processor has both privileges only on `spectro.events_v1` for durable writes and bounded threshold reads. Rolling deployment applies `clickhouse-alert-grants.sql` to upgrade existing volumes with the idempotent processor SELECT grant without recreating users or data containers. Never change generated database passwords in `.env` without an explicit database credential rotation; restarting containers does not update persisted users.

Caddy serves the static landing page at `/`, the built console SPA under `/app/`, and routes `/v1/*` to the API on the Console HTTPS host.

It obtains certificates automatically. The second host routes to ingestion. No database or NATS port is published. The health endpoints are liveness checks, not proof of durable event delivery.

`scripts/deploy-staging.sh [<sha>]` automates a release from the operator machine: it uploads the tracked tree of `<sha>` (default `HEAD`), reuses the server-side `infra/staging/.env`, builds `release-<sha>` images, runs the migration ledger, rolls `api ingest processor web` with data-service identity checks, and verifies `/health`, `/`, `/app/`, and the auth session endpoint externally. `--verify-only` re-runs the external checks without deploying.

## Acceptance and operations

Check HTTPS `/health` on both hosts; complete a real Auth0 login, create a workspace and scoped write key, send SDK events from an allowed origin, and confirm Events/Issues/Performance/Network/Live show them. Verify a revoked key fails and another user cannot read the workspace. Staging starts with empty data and does not copy local users or keys.

```sh
docker compose -f infra/staging/compose.yaml exec processor node services/processor/dist/status.js
docker compose -f infra/staging/compose.yaml logs --tail=50 api ingest processor
```

Capture a known-good image tag before updates. Build new images, review schema compatibility and take database backups before rerunning migrations, then recreate applications. For rollback restore the prior compatible application images; keep data volumes. Never run `down --volumes`. Disk space, queue backlog and processing failures require regular inspection. Logs rotate at 10 MB per file, three files per container. ClickHouse is capped at 3 GB memory; measure actual workload before increasing traffic. The runtime currently retains the workspace build toolchain; production image minimization is follow-up work.

Hetzner host backups alone do not demonstrate database recovery. Before inviting external testers, configure encrypted off-host database backups, protect their credentials, and perform a restore drill. Event retention remains an open product decision: this deployment does not silently add a TTL.
