# ADR-058: Scoped machine API tokens and Console API Guide

Status: accepted  
Date: 2026-12-20  
Accepted: 2026-12-20 (Owner approval of PR #24 and Epic #14; D1–D6 approved as Option A)

## Context

ADR-050 deliberately limits Console authentication to managed OIDC, server-side `__Host-` session cookies, CSRF checks, and organization permissions. Browser ingestion uses a separate project/environment write key in `X-Spectro-Key`. ADR-050 also reserves server-to-server Product API access for scoped machine credentials under a separate decision.

Two planned consumers now require that boundary: CI source-map uploads in #16 and read-only CLI/MCP investigation in #20. Neither can safely reuse a public browser write key or an interactive human session. The Console `API Guide` is also an `aria-disabled` placeholder in `apps/web/src/console-shell.tsx`, so operators have no supported in-product credential and API guidance surface.

This decision extends ADR-050; it does not change browser admission, human sessions, organization roles, or the Event Protocol.

## Decision

### Token representation and storage

Add an independently revocable machine credential for the Product API, transported as `Authorization: Bearer spk_<secret>` and never inside event JSON.

- A token has high-entropy random secret material. The plaintext is returned once at creation. PostgreSQL stores a SHA-256 verifier and a short non-secret prefix hint for identification; it never stores the plaintext token. SHA-256 is appropriate here because the input is a random credential, not a human password.
- Add an `api_tokens` control-plane record containing its organization, creator, display name, verifier, prefix hint, scopes, optional project/environment allowlists, creation and expiration times, revocation state, and `last_used_at`. Store allowlists and scopes in queryable, integrity-constrained form rather than an unbounded free-form document.
- The initial scopes are exactly `releases:write` for release/artifact registration and upload, and `telemetry:read` for bounded read-only telemetry queries. A token must have at least one recognized scope. Unknown scopes are rejected rather than silently ignored.
- An omitted project or environment allowlist means organization-wide eligibility only for the granted capability, subject to existing project/environment authorization. A supplied allowlist restricts the token further. Route parameters can never broaden it.
- Creation and revocation require an Owner or Admin human session, same-origin verification, and a session-bound CSRF token. Every create/revoke operation writes a `workspace_audit_log` entry in the same PostgreSQL transaction. Audit data contains resource IDs and bounded scope metadata, never the token, verifier, cookie, or authorization header.

### Authentication and authorization behavior

- The Product API hashes the presented credential, resolves the token, and checks revocation, expiry, organization, project/environment allowlists, and the exact required scope on every machine-authenticated request. Missing configuration, lookup errors, malformed credentials, revocation, expiry, and scope mismatch all fail closed.
- Machine authentication is accepted only on routes that explicitly declare a machine capability. It is not a substitute for human-only organization administration, token management, membership, or issue-state mutations.
- `telemetry:read` grants no ingestion or mutation permission. `releases:write` grants no telemetry read permission. Browser write keys continue to grant only `/v1/envelope` admission, and Console cookies are not accepted as non-interactive CI credentials.
- Update `last_used_at` at a throttled interval through a non-blocking path. Failure or delay of this bookkeeping must not stall or fail an otherwise valid request, and it must not weaken revocation or expiry checks.
- Apply bounded request sizes and rate limits to machine routes. Responses and logs never echo the presented token, verifier, raw authorization header, private payload, or stored query.

### Console API Guide

Activate the Console API Guide as a real React + Vite route within the existing shell.

- Link to authorized token creation, revocation, and bounded usage documentation for release uploads and read-only telemetry access.
- Show token plaintext only in the immediate post-creation flow, keep it out of router search parameters and persistent browser storage, and require explicit acknowledgement that it cannot be displayed again.
- Document only implemented API routes, headers, scopes, limits, errors, and examples. Do not publish speculative MCP or source-map behavior before the corresponding workstream is available.
- Preserve keyboard operation, visible focus, no-store responses for credential data, and existing organization/project selection behavior.

## Alternatives considered

### Reuse browser ingestion write keys

Rejected. Browser keys are visible in customer JavaScript and authorize only event admission. Giving them release or telemetry permissions would collapse the admission and Product API security boundaries established by ADR-041 and ADR-050.

### Reuse Console session cookies

Rejected. Human sessions are interactive, CSRF-protected, browser-bound credentials. Automation using them would weaken CSRF semantics, complicate revocation, and obscure the distinction between a person and a machine actor.

### Require OIDC client-credentials integration for every machine token

Deferred. Spectro may later support customer-managed federation, but a separate provider dependency for each CI job is unnecessary for the first two bounded capabilities. The token verifier and scope model remains replaceable without changing public write-key or event contracts.

### Keep one static shared server token

Rejected because it cannot express organization isolation, least privilege, independent expiry, per-consumer revocation, or useful audit attribution.

## Compatibility and consequences

- ADR-050 gains the reserved machine-credential mechanism; its OIDC, cookie, CSRF, membership, and browser write-key decisions remain unchanged.
- Event and envelope JSON Schemas, `X-Spectro-Key`, ingestion admission, ClickHouse storage, and SDK capture APIs do not change.
- PostgreSQL gains additive token and audit schema. Token lookup availability becomes part of the Product API security boundary, not the ingestion hot path.
- `telemetry:read` enables later CLI/MCP consumers but does not itself approve ADR-063 or grant direct database access.
- Organization-wide tokens are powerful even with one capability. The Console must make allowlists, expiry, and revocation visible, and tests must cover tokens across multiple organizations and environments.

## Migration and rollback

1. Add ordered PostgreSQL migrations and repository tests for token verifiers, scopes, allowlists, expiry, revocation, and transactional audit entries.
2. Add machine authentication alongside existing human authorization, then expose only the explicitly scoped routes. Keep production startup fail-closed when required token configuration is unavailable.
3. Enable the API Guide after its linked routes are functional. Verify one-time display, cross-organization denial, scope mismatch, revocation, expiration, lookup failure, CSRF, and no-store/log behavior across real API and Console boundaries.
4. Rollback disables machine-authenticated routes and the API Guide links, then revokes active tokens. Retain token metadata and audit records for investigation; do not restore plaintext secrets or fall back to browser keys or shared static credentials. Additive tables can be removed only under a later reviewed migration.

## References

- [ADR-009, ADR-016, and ADR-017](./SPECTRO_ADR_V1.md)
- [ADR-041: Event query API V1](./ADR-041_EVENT_QUERY_API_V1.md)
- [ADR-050: Hosted SaaS authentication and authorization](./ADR-050_HOSTED_SAAS_AUTHENTICATION.md)
- [ADR-053: Organization membership and invitations](./ADR-053_ORGANIZATION_MEMBERSHIP_AND_INVITATIONS.md)
- [OWASP Authorization Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)
- [OWASP Cross-Site Request Forgery Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
