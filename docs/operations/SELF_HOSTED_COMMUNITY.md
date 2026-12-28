# Spectro single-host self-hosted community profile — operator guide

> **Pending license (ADR-068).** This profile is proposed and awaiting the human maintainer's written legal approval. There is no repository-root `LICENSE` today and none may be added before sign-off. Treat platform code as unlicensed until ADR-068 resolves. The published SDK/protocol packages (`@spectro/protocol`, `@spectro/types`, `@spectro/core`, `@spectro/browser`, `@spectro/react`, `@spectro/mcp`) are MIT-licensed and unchanged.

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

Open `https://<console-host>/`, sign in through your OIDC provider, then create an organization, a project with at least one environment, and a scoped write key for that environment. Configure the browser SDK with `endpoint: https://<ingest-host>/v1/envelope` and the write key.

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

All providers must publish HTTPS Discovery, support Authorization Code with S256 PKCE, and return RS256-signed ID tokens whose `iss` and `aud` match. `SPECTRO_OIDC_ISSUER` must match the provider's published `issuer` exactly (mind the trailing slash), and `SPECTRO_OIDC_CLIENT_ID` must match the token `aud`.

- **Auth0**: create a Regular Web Application; set callback to `https://<console-host>/v1/auth/callback`; issuer is `https://<tenant>.us.auth0.com/` (region path included); client secret from the application settings.
- **Keycloak**: create a confidential client with `standard` flow, PKCE `S256`, and the same callback; issuer is `https://<realm-host>/realms/<realm>` (Keycloak's Discovery issuer has no trailing slash; use exactly what `/.well-known/openid-configuration` reports).
- **Authentik**: create a Provider of type OAuth2/OpenID with the callback URL, then an Application; issuer is `https://<authentik-host>/application/o/<slug>/`.
- **Okta**: create an OIDC web application with Authorization Code + PKCE; issuer is `https://<org>.okta.com` (Okta publishes an `authorization_server`; use the default server's issuer exactly).
- **Google Workspace (Google Identity)**: create an OAuth web client with the callback; issuer is `https://accounts.google.com`; scopes are fixed by the API to `openid email` — Google honors them for ID-token issuance.
- **Dex**: self-hosted federating IdP; register a static client with `id`, `secret`, `redirectURIs`, and grant `code`; issuer is your Dex public HTTPS base URL.

After any provider change, restart `api` (`docker compose -f infra/self-hosted/compose.yaml up -d api`) — discovery is cached per process.

## 6. Optional TLS SMTP

Outbound notifications (ADR-062) use SMTP. In `.env`, set `SPECTRO_SMTP_HOST`, `SPECTRO_SMTP_PORT`, `SPECTRO_SMTP_SECURE`, `SPECTRO_SMTP_REQUIRE_TLS` (production SMTP requires TLS), `SPECTRO_SMTP_USERNAME`/`SPECTRO_SMTP_PASSWORD` when authenticated, `SPECTRO_SMTP_TOTAL_TIMEOUT_MS`, and `SPECTRO_EMAIL_FROM`. Restart `api` and `processor` after changes. Never log or share the SMTP password.

## 7. Upgrades and rollback

1. Capture a known-good image tag and take a backup (section 9) before every upgrade.
2. Review release notes and schema compatibility before rerunning migrations.
3. `docker compose -f infra/self-hosted/compose.yaml build` then `up -d` to recreate applications; `migrate` runs first in the dependency chain.
4. Re-verify section 4 after the upgrade.

Rollback: restore the prior compatible application images (`image:` tags you captured) and `up -d`, keeping the data volumes. Schema changes require a compatibility review and a backup before rerunning migrations.

**Never remove the data volumes** (`postgres-data`, `clickhouse-data`, `nats-data`, `artifacts-data`, `caddy-data`, `caddy-config`) during an upgrade, rollback, or stop — they hold the live data. There is deliberately no workflow in this profile that removes volumes.

## 8. Credential rotation

Generated database/NATS passwords are persisted inside the data stores; changing `.env` values alone does not update persisted users.

- **OIDC client secret, CSRF secret, alert key**: rotate in `.env` and restart the affected services (`api`/`processor`). Rotating the CSRF secret or alert key invalidates existing sessions/notification tokens — do it during a maintenance window.
- **Database/NATS passwords**: run explicit `ALTER ROLE`/`ALTER USER` statements against Postgres and ClickHouse (and update the NATS config + restart `nats`) in the same maintenance window as the `.env` change, following your provider's rotation procedure. Prefer generating fresh instances for secrets you cannot rotate in place.
- Never reuse staging or other deployment credentials here.

## 9. Backups and the isolated restore drill

### 9.1 Taking a backup

```sh
infra/self-hosted/backup.sh --output-dir /var/backups/spectro
```

Creates `/var/backups/spectro/spectro-self-hosted-backup-<timestamp>/` (mode 0700) with `postgres.dump` (`pg_dump -Fc`), `postgres-globals.sql`, `clickhouse-schema.sql`, `events.native`, `clickhouse-final-count.txt`, `MANIFEST.txt`, and `SHA256SUMS`. The script reads credentials from the containers' own environments and never prints secrets. It warns that a live backup is not a coordinated point-in-time snapshot: events admitted to JetStream but not yet processed into ClickHouse at capture time are excluded — pause ingestion first, or accept the skew. Encrypt any copy that leaves the host (age/gpg or host-level encrypted storage).

### 9.2 Isolated restore drill (do this before trusting the instance)

1. Copy the backup directory to a separate drill machine (or use a second directory on the same host) and decrypt it there.
2. Verify checksums: `(cd <backup-dir> && openssl dgst -sha256 -verify <(openssl pkey -in <pub>) ...)` — or simpler: recompute and diff `SHA256SUMS`.
3. Start throwaway Postgres and ClickHouse containers in a scratch Compose project with **no published ports and no connection to the production network**:

   ```sh
   docker run --rm -d --name drill-pg -e POSTGRES_USER=spectro_admin -e POSTGRES_PASSWORD=drill -v drill-pg:/var/lib/postgresql postgres:18-alpine
   docker run --rm -d --name drill-ch -e CLICKHOUSE_DB=spectro -e CLICKHOUSE_USER=spectro_admin -e CLICKHOUSE_PASSWORD=drill -v drill-ch:/var/lib/clickhouse clickhouse/clickhouse-server:26.3.33.24-alpine
   ```

4. Restore Postgres: pipe the dump into `pg_restore -Fc --clean --if-exists -d spectro`, and apply `postgres-globals.sql` as a superuser.
5. Restore ClickHouse: recreate the database from `clickhouse-schema.sql`, then load `events.native` with `clickhouse-client -q "INSERT INTO spectro.events_v1 FORMAT Native" < events.native`.
6. Verify: the restored `SELECT count() FROM spectro.events_v1` equals `clickhouse-final-count.txt`, and a sample query returns real rows. Remove the drill containers and volumes afterwards.
7. Record the drill (date, backup used, counts) in your runbook. A backup that has never been restored is a hope, not a backup.

## 10. Default-off ADR-067 posture

Quota admission, event admission, retention, and self-serve features ship default-off: `infra/self-hosted/compose.yaml` contains none of their activation environment variables. The profile never enables retention automatically and never deletes event data on its own. If you later opt into ADR-067 features, you must provision the documented managed custody prerequisites (KMS/S3/Object Lock) yourself; this profile does not do it for you.

## 11. Support boundary and troubleshooting

- **Supported**: single-host operation on the documented sizing, generic HTTPS OIDC login, backups/restore per this guide, upgrades/rollback with volumes preserved.
- **Not supported in this milestone**: HA/failover, multi-node clustering, Kubernetes/Helm, migration of a staging deployment into this profile, and retention/quotas beyond default-off.
- **Common failures**: `docker compose config --quiet` fails → a required `.env` value is empty (usually OIDC); login fails after provider change → issuer/client mismatch or callback URL not registered; events accepted (`202`) but never visible → check `docker compose logs --tail=50 processor` and JetStream status; disk fills → monitor ClickHouse/Postgres volumes and take backups.

The health endpoints are liveness checks, not proof of durable delivery; use the smoke or an end-to-end event for that.
