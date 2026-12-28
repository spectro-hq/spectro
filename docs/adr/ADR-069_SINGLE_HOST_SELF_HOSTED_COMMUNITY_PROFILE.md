# ADR-069: Single-host self-hosted community profile

Status: Proposed — ready for owner activation alongside ADR-068

Date: 2026-12-29

Derives from: ADR-054 (single-host staging deployment) — extended without modifying it

## Context

ADR-054 established the single-host Docker Compose topology for the operator's staging environment: independently built API, ingestion, processor, and Console containers plus PostgreSQL, ClickHouse, NATS JetStream, and Caddy, with only Caddy publishing ports and hard-scoped database/broker credentials. It explicitly stated that staging "is not a self-hosted product distribution."

Issue #23 asks for a community self-hosted profile: the same proven single-host topology, generalized so an external operator can run Spectro for their own team with their own identity provider, without staging's hardcoded hosts and Auth0 tenant. ADR-054 is accepted and is not modified; this ADR derives the community distribution from it.

## Decision

Ship an official single-host community profile in `infra/self-hosted/` as a Docker Compose distribution derived from `infra/staging/`, with these properties:

### Identity: generic HTTPS OIDC

The Console authenticates through a single generic HTTPS OIDC provider using Discovery + Authorization Code + PKCE (ADR-050's hosted-auth flow, unchanged). The API authenticates to the provider's token endpoint with its client secret via the installed `openid-client` 6.8.8, which — given that hosted-auth passes only the secret to discovery — uses `client_secret_post` as its client authentication method. **`client_secret_post` is therefore required: providers that only support `client_secret_basic` (Basic-only) will fail** and are out of contract until the API gains explicit method selection. The verified provider interface is this generic contract, exercised end-to-end by the smoke's HTTPS mock OIDC server. Configuration examples are documented for Auth0, Keycloak, Authentik, Okta, Google Workspace, and Dex; a specific provider or version counts as verified only after a real login plus the verification checklist passes against it, and the operator guide distinguishes examples from verified providers. The distribution ships no tenant, client, or client-secret defaults: `SPECTRO_OIDC_ISSUER`, `SPECTRO_OIDC_CLIENT_ID`, and `SPECTRO_OIDC_CLIENT_SECRET` are operator-supplied, and the credential generator refuses to invent them. `NODE_ENV=production` + hosted auth is the only supported mode, matching staging.

### Private-only data plane

PostgreSQL, ClickHouse, and NATS publish no host ports. Only the Caddy `web` service publishes ports (`${CADDY_HTTP_PORT:-80}:80`, `${CADDY_HTTPS_PORT:-443}:443`), exactly as in ADR-054. All data-plane traffic stays on the internal Compose network. Caddy terminates HTTPS on the Console and ingest hosts and reverse-proxies `/v1/*` to the API and the ingest host to ingestion.

### Least-privilege roles

The staging bootstrap, grant, ClickHouse, and NATS role models are copied unchanged: PostgreSQL `spectro_migrator` (schema/ledger owner), `spectro_api` (application DML, no ledger), `spectro_ingest` (read-only, `project_write_keys` only, default read-only transactions); ClickHouse `spectro_api` (SELECT on `events_v1` only) and `spectro_processor` (INSERT/SELECT on `events_v1` only); NATS `ingest`, `processor`, and `jetstream_admin` accounts with subject-scoped permissions and `max_payload: 1052672`. `NATS_ADMIN_PASSWORD` exists strictly on the `nats` service.

### Credential generation and operator surface

`infra/self-hosted/prepare.mjs` generates a mode-0600 `.env` that refuses to overwrite an existing file, prints no secrets, and produces 11 unique `s<64hex>` secrets plus a 32-byte base64 `SPECTRO_ALERT_SECRET_KEY`. It takes `--console-host`, `--ingest-host`, `--oidc-issuer`, `--oidc-client-id`, and `--output`, validates hostnames and the HTTPS OIDC issuer (no credentials, query, or hash), and leaves `SPECTRO_OIDC_CLIENT_SECRET=` blank. No staging domain or Auth0 tenant/client ID may ever appear in `infra/self-hosted/`. `infra/self-hosted/backup.sh` performs offline-friendly backups (`pg_dump -Fc`, `pg_dumpall --globals-only`, ClickHouse schema + `events.native` + final count, manifest, and SHA-256 sums) without reading host-side secrets, and warns about credential custody, uncoordinated live JetStream snapshots, and off-host encryption.

### Hardware sizing

- Minimum: 2 vCPU, 4 GB RAM, 40 GB SSD (evaluation, low traffic).
- Recommended: 4 vCPU, 8 GB RAM, 80+ GB SSD (the ADR-054 CAX21 profile).
- ClickHouse memory is capped via `${CLICKHOUSE_MEM_LIMIT:-3g}`; measure before raising traffic.

### Upgrade and rollback

Operators build new images, review schema compatibility, back up before rerunning migrations, and then recreate application containers. Rollback restores the prior compatible application images while keeping data volumes. `docker compose down --volumes` is never part of an upgrade or rollback. Pre-existing JetStream streams are upgraded with the `jetstream_admin` account as documented for staging.

### Backup and restore

Backups use `backup.sh`; the operator guide includes an isolated restore drill (restore Postgres and ClickHouse into a throwaway Compose project and verify the event count) before the instance is trusted. Backups are validated by restore, not by existence. Off-host copies must be encrypted; backup credentials are the operator's responsibility.

### Default-off ADR-067 posture

The community distribution ships with quota admission, event admission, retention, and self-serve features default-off. `infra/self-hosted/compose.yaml` contains zero ADR-067 activation environment variables (`SPECTRO_QUOTA_ADMISSION_MODE`, `SPECTRO_EVENT_ADMISSION_MODE`, `SPECTRO_RETENTION_MODE`, `SPECTRO_SELF_SERVE_MODE`, `SPECTRO_QUOTA_KMS_*`, `SPECTRO_QUOTA_S3_*`, `SPECTRO_QUOTA_AWS_*`). Operators who later opt in must provision the documented custody prerequisites themselves; the community profile never does it for them.

### Verification

`scripts/smoke-self-hosted.mjs` runs a clean-start end-to-end smoke against a unique temporary Compose project: it keeps the production compose file unmodified, generates credentials via `prepare.mjs`, brings up the full stack with a local HTTPS mock OIDC provider (Discovery + Authorization + Token + JWKS) and an ephemeral CA, checks `docker compose config --quiet` for the base file alone and with the smoke overlay, verifies every `apps/api/migrations/*.sql` file is recorded in `public.control_plane_migrations`, checks least-privilege database boundaries, completes a real Authorization Code + PKCE login producing a `__Host-` session cookie and CSRF token, creates an organization, project, environment, and scoped write key, posts a protocol-valid envelope to `/v1/envelope` (expecting `202`), and polls `/v1/projects/:id/events` until the event arrives through JetStream → processor → ClickHouse → API. Teardown removes only the unique temporary project.

## Explicit non-goals

- **Single failure domain**: one host is the whole platform; no HA claims.
- **No multi-node clustering, Kubernetes manifests, or Helm charts** in this milestone.
- **No automated migration from staging**: the staging deployment and its data stay operator-owned and untouched; no script copies staging volumes or credentials into a community instance.
- **No license resolution here**: activation of this profile waits on ADR-068's owner sign-off.
- **No automated data deletion**: the profile never enables retention features and never runs `down --volumes` in any workflow.

## Alternatives considered

Kubernetes/Helm rejected: operational weight without scaling evidence, per ADR-054. Managed services rejected: cost and credentials before measured demand. Embedding a bundled identity provider (e.g. Keycloak in Compose) rejected: it would take over an operator-owned concern and add an attack surface; generic OIDC keeps the profile small. Reusing staging files directly rejected: staging hardcodes hosts and an Auth0 tenant, so the community profile is a derivation, not a symlink.

## Compatibility, migration, and rollback

No protocol, identity-semantics, or schema changes. The profile adds `infra/self-hosted/`, `docs/operations/SELF_HOSTED_COMMUNITY.md`, and a smoke script; staging files are untouched. Rollback of this ADR removes the profile directory and its tests with no runtime impact. If the owner declines ADR-068, this profile remains Proposed and is not advertised as the licensed distribution.

## References

- [ADR-054: Single-host staging deployment](./ADR-054_SINGLE_HOST_STAGING.md)
- [ADR-050: Hosted SaaS authentication and authorization](./ADR-050_HOSTED_SAAS_AUTHENTICATION.md)
- [ADR-068: Platform license resolution](./ADR-068_PLATFORM_LICENSE_RESOLUTION.md)
- [Self-hosted community operator guide](../operations/SELF_HOSTED_COMMUNITY.md)
- [Issue #23](https://github.com/spectro-hq/spectro/issues/23)
