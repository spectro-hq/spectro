# Spectro single-host self-hosted community profile

Official single-host Docker Compose distribution derived from ADR-054. One host runs the Console, API, ingestion, processor, PostgreSQL, ClickHouse, NATS JetStream, and Caddy; only Caddy publishes ports (80/443 by default).

> **Pending license (ADR-068).** This profile is proposed and is not yet the licensed community distribution. The repository has no root `LICENSE` and none may be added until the human maintainer signs off. Do not redistribute this profile as a licensed product before ADR-068 is resolved.
>
> **Single-host boundary.** This is a single failure domain, not an HA production topology: no multi-node clustering, Kubernetes, or Helm in this milestone. Upgrades, rollback, backups, and restore follow the operator guide — never remove the data volumes.

## Quickstart

Read the full operator guide first: [`docs/operations/SELF_HOSTED_COMMUNITY.md`](../../docs/operations/SELF_HOSTED_COMMUNITY.md).

1. Prerequisites: a Linux host (minimum 2 vCPU / 4 GB RAM / 40 GB SSD; recommended 4 vCPU / 8 GB RAM / 80+ GB SSD), Docker with the Compose plugin, DNS for your Console and ingest hosts, and an HTTPS OIDC provider (Auth0, Keycloak, Authentik, Okta, Google Workspace, or Dex).

2. Generate private credentials (mode 0600, refuses to overwrite, prints no secrets):

   ```sh
   node infra/self-hosted/prepare.mjs \
     --console-host console.example.com \
     --ingest-host ingest.example.com \
     --oidc-issuer https://id.example.com/ \
     --oidc-client-id your-oidc-client-id
   ```

3. Edit `infra/self-hosted/.env` and fill `SPECTRO_OIDC_CLIENT_SECRET` (and the issuer/client ID if left blank). Keep mode 0600. Never commit or paste the file.

4. Configure your OIDC provider to allow the callback `https://<console-host>/v1/auth/callback` and HTTPS TCP 80/443 reachability.

5. Build and start:

   ```sh
   docker compose -f infra/self-hosted/compose.yaml config --quiet
   docker compose -f infra/self-hosted/compose.yaml build
   docker compose -f infra/self-hosted/compose.yaml up -d
   docker compose -f infra/self-hosted/compose.yaml ps
   ```

6. Verify: open `https://<console-host>/health` and `https://<ingest-host>/health`, complete a login, create an organization, project, environment, and write key, and send a test event.

## Verification, operations, and backups

- `node scripts/smoke-self-hosted.mjs` runs the automated clean-start end-to-end verification against a unique temporary Compose project (no live containers from the production profile are touched).
- Upgrades, rollback, credential rotation, OIDC provider recipes, and the isolated restore drill are in the operator guide.
- `infra/self-hosted/backup.sh` creates timestamped, mode-0700 backups (`pg_dump -Fc`, `pg_dumpall --globals-only`, restore-friendly ClickHouse schema, `events.native`, count, manifest, `sha256sum -c`-compatible SHA-256 sums) without touching host-side secrets; run `infra/self-hosted/backup.sh --help` for options.

The data plane (PostgreSQL, ClickHouse, NATS) publishes no host ports. ADR-067 quota/retention features are default-off in this profile.
