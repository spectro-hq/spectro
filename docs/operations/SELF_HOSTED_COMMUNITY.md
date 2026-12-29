# Spectro single-host self-hosted community profile — operator guide

> **Platform license (ADR-068).** Platform code and this single-host self-hosted community profile are licensed under `FSL-1.1-MIT` (Copyright 2026 roshanca.com, effective 2026-12-29 on `main`; see the repository root `LICENSE`). Internal and self-hosted use is permitted free of charge; competing commercial SaaS offerings are restricted for two years per release, after which each release converts automatically to MIT. The six published SDK/protocol/React/MCP packages (`@spectro/protocol`, `@spectro/types`, `@spectro/core`, `@spectro/browser`, `@spectro/react`, `@spectro/mcp`) remain MIT-licensed.

> **Single-host support boundary.** This profile runs the complete platform on one host: a single failure domain. There is no HA, no multi-node clustering, no Kubernetes/Helm distribution, and no automated migration from the operator's staging deployment in this milestone. Plan maintenance windows accordingly and keep verified backups before every change.

This guide is the operating manual for `infra/self-hosted/` (ADR-069).

## 1. What you are running

One Compose project (`spectro-self-hosted`) with:

| Service        | Role                                                 | Published ports            |
| -------------- | ---------------------------------------------------- | -------------------------- |
| `postgres`     | Control plane (PostgreSQL 18)                        | none                       |
| `clickhouse`   | Event plane (ClickHouse, 3 GB memory cap by default) | none                       |
| `nats`         | NATS JetStream durable admission                     | none                       |
| `migrate`      | Ledger-backed control-plane migrations (one-shot)    | none                       |
| `grant-ingest` | Post-migration least-privilege grants (one-shot)     | none                       |
| `api`          | Product API and hosted-auth (port 4400, internal)    | none                       |
| `ingest`       | Envelope admission (port 4401, internal)             | none                       |
| `processor`    | JetStream → ClickHouse processing                    | none                       |
| `web`          | Caddy HTTPS reverse proxy + static Console           | `80`, `443` (configurable) |

Caddy serves the Console host (`/`, `/app/`, `/v1/*` to the API, `/health`) and the ingest host (all traffic to ingestion). Only `web` publishes host ports; the data plane stays on the internal Compose network.

## 2. Prerequisites and sizing

- A Linux host (ARM64 or x86-64; build happens on the target architecture).
- Docker Engine with the Compose plugin (v2.20+ recommended for `up --wait`).
- DNS A/AAAA records for your Console host and ingest host pointing at the machine, plus TCP 80/443 reachability.
- An HTTPS OIDC provider account (see recipes in section 5).

| Profile     | CPU    | RAM  | Disk       | Notes                                |
| ----------- | ------ | ---- | ---------- | ------------------------------------ |
| Minimum     | 2 vCPU | 4 GB | 40 GB SSD  | Evaluation and very low traffic only |
| Recommended | 4 vCPU | 8 GB | 80+ GB SSD | Matches the ADR-054 staging profile  |

ClickHouse memory is capped at `CLICKHOUSE_MEM_LIMIT` (default `3g`); raise it only after measuring real workload. Watch Postgres and ClickHouse disk growth; the event plane grows with traffic and retention settings (retention is default-off, see section 10).

## 3. Zero to running

### 3.1 Generate private credentials

On the server, from the repository root:

```sh
node infra/self-hosted/prepare.mjs \
  --console-host console.example.com \
  --ingest-host ingest.example.com \
  --oidc-issuer https://id.example.com/ \
  --oidc-client-id your-client-id
```

`prepare.mjs` writes `infra/self-hosted/.env` with mode 0600, refuses to overwrite an existing file, prints no secrets, and validates the hostnames and the HTTPS OIDC issuer. It generates 11 unique `s<64hex>` secrets plus a 32-byte base64 `SPECTRO_ALERT_SECRET_KEY`, and leaves `SPECTRO_OIDC_CLIENT_SECRET=` blank.

### 3.2 Fill the OIDC secret

Edit `infra/self-hosted/.env` on the server. Fill `SPECTRO_OIDC_CLIENT_SECRET` (quote values containing `$` or `#` with single quotes). Keep mode 0600. Never commit the file, paste it into a chat, or copy it into an image.

### 3.3 Configure your OIDC provider

Register a confidential web application with callback URL `https://<console-host>/v1/auth/callback` (section 5 has per-provider recipes).

### 3.4 Validate, build, start

```sh
docker compose -f infra/self-hosted/compose.yaml config --quiet
docker compose -f infra/self-hosted/compose.yaml build
docker compose -f infra/self-hosted/compose.yaml up -d --wait
docker compose -f infra/self-hosted/compose.yaml ps
```

First startup: PostgreSQL bootstraps scoped roles on a fresh volume, `migrate` applies the ledger-backed migrations, `grant-ingest` applies least-privilege grants, ClickHouse bootstraps the event table and its two scoped users, and NATS starts with subject-scoped accounts. Caddy obtains certificates for both hosts automatically (ACME); both hosts must resolve in public DNS with TCP 80 reachable for HTTP-01 challenges. If you terminate TLS elsewhere, set `CADDY_HTTP_PORT`/`CADDY_HTTPS_PORT` accordingly and adapt; the supported path is Caddy-owned TLS.

### 3.5 First sign-in and provisioning

Open `https://<console-host>/`, sign in through your OIDC provider, then create an organization, a project with at least one environment, and a scoped write key for that environment. Configure the browser SDK with the bare ingest origin — `endpoint: 'https://<ingest-host>'` — and the write key; the SDK appends `/v1/envelope` itself. Reserve the full path for direct HTTP requests.

## 4. Verification

- `https://<console-host>/health` → `{"service":"spectro-api","status":"ok"}`.
- `https://<ingest-host>/health` → `{"service":"spectro-ingest","status":"ok"}`.
- Complete a real login; create an organization, project, environment, and write key; send SDK events from an allowed origin; confirm they appear in Events/Issues/Performance/Network/Live.
- Verify a revoked key is rejected and that another user cannot read the project.
- Run the automated clean-start smoke when you want a full end-to-end proof without touching your live instance:

  ```sh
  node scripts/smoke-self-hosted.mjs
  ```

  The smoke creates a unique temporary Compose project (`spectro-self-hosted-smoke-<id>`) with an ephemeral HTTPS mock OIDC provider, verifies every migration is ledgered, checks least-privilege boundaries, completes a real Authorization Code + PKCE login, provisions an organization/project/environment/write key, posts a protocol-valid envelope (expecting `202`), and polls until the event arrives through JetStream → processor → ClickHouse → API. It tears down only its own project and never touches `infra/self-hosted/.env` or the production profile.

## 5. OIDC provider recipes

All providers must publish HTTPS Discovery, support Authorization Code with S256 PKCE, and return RS256-signed ID tokens whose `iss` and `aud` match. `SPECTRO_OIDC_ISSUER` must match the provider's published `issuer` exactly (mind the trailing slash), and `SPECTRO_OIDC_CLIENT_ID` must match the token `aud`. The API authenticates to the token endpoint with its client secret using the installed `openid-client` 6.8.8, which uses `client_secret_post` as its client authentication method (hosted-auth passes only the secret to discovery, so there is no automatic fallback). **`client_secret_post` is required — providers that only support `client_secret_basic` (Basic-only) will fail.** Verify your provider advertises `client_secret_post` in its Discovery metadata.

The recipes below are **configuration examples, not a claim of verified support** for every provider version. The only provider interface exercised end-to-end by the project's own verification is the smoke's HTTPS mock OIDC server (`scripts/smoke-self-hosted.mjs`), which implements Discovery + Authorization Code + PKCE with the same contract. Before relying on a recipe, complete a login against your actual provider and verify section 4.

- **Auth0 (example)**: create a Regular Web Application; set callback to `https://<console-host>/v1/auth/callback`; issuer is `https://<tenant>.us.auth0.com/` (region path included); client secret from the application settings.
- **Keycloak (example)**: create a confidential client with `standard` flow, PKCE `S256`, and the same callback; issuer is `https://<realm-host>/realms/<realm>` (Keycloak's Discovery issuer has no trailing slash; use exactly what `/.well-known/openid-configuration` reports).
- **Authentik (example)**: create a Provider of type OAuth2/OpenID with the callback URL, then an Application; issuer is `https://<authentik-host>/application/o/<slug>/`.
- **Okta (example)**: create an OIDC web application with Authorization Code + PKCE; issuer is `https://<org>.okta.com` (Okta publishes an `authorization_server`; use the default server's issuer exactly).
- **Google Workspace / Google Identity (example)**: create an OAuth web client with the callback; issuer is `https://accounts.google.com`; scopes are fixed by the API to `openid email` — Google honors them for ID-token issuance.
- **Dex (example)**: self-hosted federating IdP; register a static client with `id`, `secret`, `redirectURIs`, and grant `code`; issuer is your Dex public HTTPS base URL.

After any provider change, recreate `api` (`docker compose -f infra/self-hosted/compose.yaml up -d --force-recreate api`) — discovery is cached per process, and a plain `restart` does not reload `.env` changes.

## 6. Optional TLS SMTP

Outbound notifications (ADR-062) use SMTP. In `.env`, set `SPECTRO_SMTP_HOST`, `SPECTRO_SMTP_PORT`, `SPECTRO_SMTP_SECURE`, `SPECTRO_SMTP_REQUIRE_TLS` (production SMTP requires TLS), `SPECTRO_SMTP_USERNAME`/`SPECTRO_SMTP_PASSWORD` when authenticated, `SPECTRO_SMTP_TOTAL_TIMEOUT_MS`, and `SPECTRO_EMAIL_FROM`. Apply changes with `docker compose -f infra/self-hosted/compose.yaml up -d --force-recreate api processor` (a plain `restart` does not reload `.env`). Never log or share the SMTP password.

## 7. Upgrades and rollback

1. Capture a known-good image tag and take a backup (section 9) before every upgrade.
2. Review release notes and schema compatibility before rerunning migrations.
3. `docker compose -f infra/self-hosted/compose.yaml build` then `up -d` to recreate applications; `migrate` runs first in the dependency chain.
4. Re-verify section 4 after the upgrade.

Rollback: restore the prior compatible application images (`image:` tags you captured) and `up -d`, keeping the data volumes. Schema changes require a compatibility review and a backup before rerunning migrations.

**Never remove the data volumes** (`postgres-data`, `clickhouse-data`, `nats-data`, `artifacts-data`, `caddy-data`, `caddy-config`) during an upgrade, rollback, or stop — they hold the live data. There is deliberately no workflow in this profile that removes volumes.

## 8. Credential rotation

Generated database/NATS passwords are persisted inside the data stores; changing `.env` values alone does not update persisted users. And `docker compose restart` does **not** reload `.env` changes — after every rotation, apply the new values with `docker compose -f infra/self-hosted/compose.yaml up -d --force-recreate <service>` (or recreate the whole stack).

Rotate each class separately, in a maintenance window, with a fresh backup first:

- **PostgreSQL passwords**: run `ALTER ROLE <role> LOGIN PASSWORD '<new>'` for `spectro_migrator`, `spectro_api`, and `spectro_ingest` (as `spectro_admin`) and update the matching `POSTGRES_*` values in `.env` in the same window, then recreate `migrate`, `api`, `ingest`, and `processor`. The administrator account rotates the same way: `ALTER ROLE spectro_admin LOGIN PASSWORD '<new>'`, update `POSTGRES_ADMIN_PASSWORD` in `.env`, and recreate the `postgres` container (its healthcheck uses `pg_isready`, which does not authenticate, so it stays healthy).
- **ClickHouse passwords**: run `ALTER USER spectro_api IDENTIFIED WITH sha256_password BY '<new>'` (and the same for `spectro_processor`) as `spectro_admin`, update `CLICKHOUSE_API_PASSWORD`/`CLICKHOUSE_PROCESSOR_PASSWORD` in `.env`, and recreate `api` and `processor`. The administrator account is env-driven: the ClickHouse 26.3 entrypoint regenerates the configured admin XML on every start before checking data-volume initialization, so rotating `spectro_admin` means updating `CLICKHOUSE_ADMIN_PASSWORD` in `.env` and recreating the `clickhouse` container with `up -d --force-recreate clickhouse`.
- **NATS passwords**: the NATS accounts read `$NATS_INGEST_PASSWORD`, `$NATS_PROCESSOR_PASSWORD`, and `$NATS_ADMIN_PASSWORD` from the container environment at startup, so update `.env` and recreate `nats`, `ingest`, and `processor` together. There is no in-store NATS password to alter.
- **`SPECTRO_AUTH_CSRF_SECRET`**: rotating it changes the HMAC over session tokens, so outstanding CSRF tokens become invalid while database-backed sessions remain valid. Recreate `api` and have users reload the Console (it refetches the session token pair); no re-login is required.
- **`SPECTRO_ALERT_SECRET_KEY`**: this key encrypts saved notification-destination secrets (AES-256-GCM). Replacing it makes existing encrypted destinations unreadable — alert delivery fails for those channels. Either keep the old key available (one key is supported at a time; there is no multi-key envelope) and migrate destinations before removing it, or accept recreating every notification channel after rotation. Recreate `api` and `processor` after changing it.
- **OIDC client secret**: update the provider, update `.env`, and recreate `api`. Existing browser sessions survive; the next authorization-code exchange uses the new secret.
- Never reuse staging or other deployment credentials here.

## 9. Backups and the isolated restore drill

### 9.1 Taking a backup

```sh
infra/self-hosted/backup.sh --output-dir /var/backups/spectro
```

Creates a unique timestamped directory under `/var/backups/spectro` (mode 0700; the default location is `${XDG_DATA_HOME:-$HOME/.local/share}/spectro-backups`, and the script refuses any output directory inside the repository — even through symlinks — because the repository is the Docker build context) with `postgres.dump` (`pg_dump -Fc`), `postgres-globals.sql`, `clickhouse-schema.sql` (a `CREATE DATABASE IF NOT EXISTS spectro;` header plus the `spectro.events_v1` table DDL exported with `SHOW CREATE TABLE ... FORMAT TSVRaw` and `;`-terminated, executable with `clickhouse-client --multiquery`), `events.native`, `clickhouse-final-count.txt`, `MANIFEST.txt`, and `SHA256SUMS` (verifiable with `sha256sum -c`). The script reads credentials from the containers' own environments and never prints secrets.

**Live runs are best-effort only.** A live capture is not a coordinated point-in-time snapshot: events admitted to JetStream but not yet processed into ClickHouse at capture time are excluded, and the post-export `count()` in `clickhouse-final-count.txt` is not a consistent snapshot count while writes are active. Stopping only `ingest` leaves pending JetStream deliveries and an active `processor` draining them, so it does not quiesce the pipeline.

**Verified quiesced capture procedure** (for exact consistency):

```sh
docker compose -f infra/self-hosted/compose.yaml stop web api ingest
# Drain the processor: repeat until pending and ackPending are both 0.
docker compose -f infra/self-hosted/compose.yaml exec processor node services/processor/dist/status.js
docker compose -f infra/self-hosted/compose.yaml stop processor nats
infra/self-hosted/backup.sh --output-dir /var/backups/spectro
docker compose -f infra/self-hosted/compose.yaml start nats processor ingest api web
```

Encrypt any copy that leaves the host (age/gpg or host-level encrypted storage); an optional signature can be added by the operator on top of the checksums.

### 9.2 Isolated restore drill (do this before trusting the instance)

1. Copy the backup directory to a separate drill machine (or a second directory on the same host) and decrypt it there.
2. Verify checksums: `(cd <backup-dir> && sha256sum -c SHA256SUMS)`.
3. Start throwaway Postgres and ClickHouse containers with **no published ports and no connection to the production network**. Use a distinct bootstrap superuser for Postgres so restoring `postgres-globals.sql` (which recreates the roles, including `spectro_admin`) cannot collide with the drill bootstrap role, and give the drill Postgres its own database:

   ```sh
   docker run --rm -d --name drill-pg -e POSTGRES_USER=drill_admin -e POSTGRES_DB=drill -e POSTGRES_PASSWORD=drill -v drill-pg:/var/lib/postgresql postgres:18-alpine
   docker run --rm -d --name drill-ch -e CLICKHOUSE_DB=drill -e CLICKHOUSE_USER=drill_admin -e CLICKHOUSE_PASSWORD=drill -v drill-ch:/var/lib/clickhouse clickhouse/clickhouse-server:26.3.33.24-alpine
   ```

   Wait for the drill Postgres TCP server to accept connections before restoring (matching the Compose healthcheck and avoiding the temporary socket-only init server, with a bounded 30-second timeout):

   ```sh
   deadline=$(( $(date +%s) + 30 ))
   ready=false
   while [ "$(date +%s)" -lt "$deadline" ]; do
     if docker exec drill-pg pg_isready -h 127.0.0.1 -t 1 -U drill_admin -d drill >/dev/null 2>&1; then
       ready=true
       break
     fi
     sleep 1
   done
   test "$ready" = true
   ```

4. Restore PostgreSQL in dependency order: apply the globals (roles) first, then create the database, then restore the dump into it:

   ```sh
   docker exec -i drill-pg psql -U drill_admin -d drill -v ON_ERROR_STOP=1 < postgres-globals.sql
   docker exec -i drill-pg psql -U drill_admin -d drill -v ON_ERROR_STOP=1 -c 'CREATE DATABASE spectro'
   docker exec -i drill-pg pg_restore -U drill_admin --clean --if-exists --exit-on-error -d spectro < postgres.dump
   ```

5. Restore ClickHouse: apply the exported schema (`CREATE DATABASE IF NOT EXISTS` + `events_v1` DDL, `;`-terminated) with `--multiquery`, verify the table exists, then load the event rows:

   ```sh
   docker exec -i drill-ch clickhouse-client -u drill_admin --password drill --multiquery < clickhouse-schema.sql
   docker exec drill-ch clickhouse-client -u drill_admin --password drill -q "SELECT count() FROM system.tables WHERE database = 'spectro' AND name = 'events_v1'"
   docker exec -i drill-ch clickhouse-client -u drill_admin --password drill -q 'INSERT INTO spectro.events_v1 FORMAT Native' < events.native
   ```

   The table check must return `1` before importing `events.native`.

6. Verify: `SELECT count() FROM spectro.events_v1` equals `clickhouse-final-count.txt` (the count captured at export time; if the backup was taken live, it is best-effort only and a separately sampled count on a live instance may legitimately differ), a sample query returns real rows, and `SELECT count(*) FROM public.control_plane_migrations` in Postgres matches the ledger. Remove the drill containers and volumes afterwards.
7. Record the drill (date, backup used, counts) in your runbook. A backup that has never been restored is a hope, not a backup.

### 9.3 Recovery of what backups do not contain

- **The profile `.env` file** holds every credential plus `SPECTRO_ALERT_SECRET_KEY` and `SPECTRO_AUTH_CSRF_SECRET` and is deliberately not in the backup set (the script never reads host-side secrets). Keep an encrypted off-host copy of it with the same care as the backups; restoring data without it requires regenerating credentials and rotating everything per section 8.
- **`artifacts-data`** (release artifacts and source maps used for symbolication) is not covered by `backup.sh`. Back it up separately, writing directly to the external backup directory (never into the repository working directory): `docker compose -f infra/self-hosted/compose.yaml exec -T api tar -C /var/lib/spectro/artifacts -czf - . > /var/backups/spectro/artifacts-data.tar.gz`. Restore it into a fresh `artifacts-data` volume before starting `api`/`processor`.
- **Caddy state** (`caddy-data`, `caddy-config`) holds certificates; it is not backed up. A restored host simply re-obtains certificates via ACME.

## 10. Default-off ADR-067 posture

Quota admission, event admission, retention, and self-serve features ship default-off: `infra/self-hosted/compose.yaml` contains none of their activation environment variables. The profile never enables retention automatically and never deletes event data on its own. If you later opt into ADR-067 features, you must provision the documented managed custody prerequisites (KMS/S3/Object Lock) yourself; this profile does not do it for you.

## 11. Support boundary, security updates, and troubleshooting

- **Supported**: single-host operation on the documented sizing, generic HTTPS OIDC login, backups/restore per this guide, upgrades/rollback with volumes preserved.
- **Not supported in this milestone**: HA/failover, multi-node clustering, Kubernetes/Helm, migration of a staging deployment into this profile, and retention/quotas beyond default-off.
- **OIDC support policy**: the verified provider interface is the generic HTTPS Discovery + Authorization Code + PKCE contract exercised by the smoke's mock provider. Section 5 recipes are examples; a provider is supported only if it implements that contract, and a recipe becomes "verified" only after a real login + section 4 verification against the actual provider is recorded in the release notes. Provider behavior can change underneath you; re-run verification after provider upgrades.
- **Security updates**: treat this as you would any containerized web service. Subscribe to release notes, rebuild images on security releases (`docker compose -f infra/self-hosted/compose.yaml build` then `up -d`), keep the host kernel and Docker Engine patched, rotate credentials after any suspected exposure per section 8, and re-run `node scripts/smoke-self-hosted.mjs` after major upgrades. The runtime images pin Node 22 and Caddy 2.10 minor lines via their base images; rebuild regularly so base-image fixes propagate.
- **Common failures**: `docker compose config --quiet` fails → a required `.env` value is empty (usually OIDC); login fails after provider change → issuer/client mismatch or callback URL not registered; events accepted (`202`) but never visible → check `docker compose logs --tail=50 processor` and JetStream status; disk fills → monitor ClickHouse/Postgres volumes and take backups.

The health endpoints are liveness checks, not proof of durable delivery; use the smoke or an end-to-end event for that.
