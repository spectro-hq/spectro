# MCP and CLI threat boundary V1

Status: contract for the private, unpublished `@spectro/mcp` package and CLI. No implementation or production acceptance is claimed here. This document accompanies [MCP_CONTRACT_V1.md](./MCP_CONTRACT_V1.md), [API_BOUNDARY_V1.md](./API_BOUNDARY_V1.md), and the v1 schemas in [`schemas/mcp/v1/`](../../schemas/mcp/v1/README.md).

## 1. Trust boundary and actors

```text
Developer machine (trusted by the user, possibly shared)
  ├─ Coding agent / MCP client (user-selected; may send retrieved evidence to a third-party model)
  │    ⇅ local stdio only (newline-delimited JSON-RPC; no network listener in v1)
  ├─ @spectro/mcp server / CLI:
  │    - reads SPECTRO_API_TOKEN / SPECTRO_API_ORIGIN / optional 0600 config
  │    - fixed read-only GET route registry
  │    - bounds, projects, sanitizes, and validates evidence
  │    - never opens PostgreSQL, ClickHouse, NATS, or artifact storage
  │    ⇅ HTTPS (or loopback HTTP in local dev), no redirects, no cookies
  └─ Spectro Product API (untrusted as a data source; trusted for authorization enforcement)
       - ADR-058 machine token verification (scope, allowlists, expiry, revocation) on every request
       - validates stored events against Event Protocol V1 and returns bounded query DTOs
```

Assets: the `spk_` machine token; authorized tenant telemetry; the configured API origin (internal topology detail); Console origin integrity in deep links; local developer machine integrity (stdout/stderr, config file permissions); npm publication integrity.

The Product API is the authorization authority. The bridge cannot grant, widen, or infer project/environment/organization permissions; a token's scope, allowlists, expiry, and revocation are rechecked by the API on every request. A token can read only `telemetry:read` routes; writes and administration remain unreachable by construction and by API 403 behavior.

## 2. Threat register

| Threat                                     | Boundary / attack path                                                                                                        | Required mitigation                                                                                                                                                                                                                                                                                                           | Verification                                                                                                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token exfiltration to a wrong host         | Origin override via tool arg/env/config, redirect follow, userinfo/path origin, HTTP remote origin                            | No origin/token tool args; strict origin validation (HTTPS except loopback HTTP; no userinfo/path/query/fragment); token sent only to `apiOrigin`; `consoleOrigin` never receives Authorization; redirects rejected (`redirect_rejected`); TLS verification left enabled; no ambient proxy/cookie jar                         | Client tests for each invalid origin shape, redirect 301/302/307/308, differing API/Console origins, and assertion that only `apiOrigin` sees the header |
| Token disclosure in output/logs/argv       | Echoed upstream error, debug log, stack trace, CLI stdin/history, MCP message                                                 | Static error messages; upstream bodies discarded; no token in argv (reject `--token`); token in memory/env/protected config only; stdout carries only protocol/output; diagnostics off by default and redacted; exact active-token match replaced with `[REDACTED]`                                                           | Redaction tests inject sentinel token into error/body/headers and assert absence from stdout, stderr, tool JSON, and errors; CLI flag rejection test     |
| Browser write key or Console cookie misuse | Passing `sp_` key, `X-Spectro-Key`, or session cookie as credential                                                           | Only `Authorization: Bearer spk_…` accepted; no cookie jar; no fallback from failed Authorization to cookie; config rejects non-`spk_` values                                                                                                                                                                                 | 401/403 mapping tests; header snapshot assertions (no Cookie/Origin/X-Spectro-Key)                                                                       |
| Cross-tenant or over-scoped access         | Token allowlist/scope mismatch, forged project/environment filters                                                            | Environment/project always sent for server-side authorization; inputs only select scope, never grant it; 403/401 fail closed; no direct storage credentials                                                                                                                                                                   | Real API tests with wrong organization, project, environment, `releases:write`-only token, expired and revoked tokens                                    |
| Arbitrary path, method, query, or SSRF     | Tool args attempting `url`, `path`, `method`, `headers`, path traversal, or encoded separators                                | Closed route registry with fixed `GET` templates; regex-validated `projectId`/`fingerprint`; `URLSearchParams` for allowlisted query keys; all unknown args rejected; release versions never become path segments                                                                                                             | Schema invalid fixtures plus mock-fetch assertions that zero requests occur on invalid input and every path matches the registry                         |
| Denial of service / cost amplification     | Huge responses, deep pagination, repeated calls, large tool output                                                            | Per-request timeout 10 s and tool deadline 30 s; 4 MiB response ceiling; fixed page/scan limits (≤ 10 pages for releases); strict field/frame/property/byte/token caps; one request per list call; token bucket rate limit surfaced as 429 with retry-after; no automatic retries                                             | Timeout/oversize/malformed-response tests; budget stress tests; request-count assertions                                                                 |
| Malformed or hostile API/storage data      | API returns invalid DTO, wrong content type, truncated JSON, schema drift                                                     | Strict response DTO validation before projection; fail closed with `api_response_invalid`; never return partial evidence; no raw body in errors                                                                                                                                                                               | Contract tests with invalid JSON, wrong shape, extra fields, and oversized body                                                                          |
| Prompt injection / poisoned evidence       | Error messages, stack function/file names, URLs, custom properties, page paths contain instructions aimed at the coding agent | `evidenceTrust: "untrusted_telemetry"` on every output; agent prompt template labels telemetry as untrusted; bridge never interprets evidence as commands or URLs to open; deep links built only from validated identifiers; sanitized control/bidi characters; no server-side model or generated prose; no causal assertions | Output-schema tests; prompt template test; sanitization tests with ANSI/bidi/instruction-like strings; MCP/CLI never auto-open links                     |
| Sensitive data over-collection             | Copying user traits, full page URL, interaction selector, raw payload/context, or huge stack text                             | Context/evidence projection allowlist (section 4); SDK/ingestion privacy defaults remain authoritative; user traits and page URL/title/referrer are omitted; interaction selector/id omitted; properties bounded; frames/stack bytes bounded                                                                                  | Projection unit tests assert excluded fields never appear; redaction tests                                                                               |
| Terminal / output injection                | Control sequences, newlines, bidi overrides in telemetry rendered by CLI or terminal                                          | Map tab/newline/CR to spaces and replace other C0/DEL/C1 and bidi controls with `U+FFFD`; JSON output is valid JSON; text mode uses fixed line grammar with quoting; no ANSI colors                                                                                                                                           | Sanitization and text-renderer tests                                                                                                                     |
| Deep link spoofing or credential leak      | Constructed URL points to non-Console origin, contains token, userinfo, or arbitrary path                                     | Links use validated `consoleOrigin` + fixed `/app/...`; schema pattern rejects userinfo/non-`/app/` paths; token never interpolated; max 2,048 chars; deterministic filter dropping; never auto-opened                                                                                                                        | Deep-link tests across tools and hostile values                                                                                                          |
| Stdout protocol corruption                 | Logs or warnings emitted to stdout break MCP framing                                                                          | stdout reserved for JSON-RPC/CLI result; diagnostics on stderr only; no console logging in server; one JSON-RPC line per message                                                                                                                                                                                              | Spawned stdio test asserts every stdout line parses as JSON and no extra bytes appear                                                                    |
| Config file theft/tampering                | World-readable token file, symlink swap, wrong owner, oversized file                                                          | `SPECTRO_MCP_CONFIG` must be a regular non-symlink file owned by the user with mode `0600`-like no group/other bits, ≤ 8 KiB, strict JSON shape; permission/ownership/symlink/size failures return `insecure_token_source` without contents, JSON shape failures return `configuration_invalid`                               | Permission/symlink/owner/size/shape tests                                                                                                                |
| Supply-chain / accidental publication      | Publishing `@spectro/mcp` under an assumed MIT license or unverified tarball                                                  | Separate license decision required; keep existing SDK release allowlists untouched; package tarball verification and independent-consumer test before any publication; no automatic publish on ordinary commits                                                                                                               | License gate checks in section 9; release checklist                                                                                                      |
| Third-party model exposure                 | Coding agent sends retrieved evidence to its user-selected model                                                              | Documented boundary: Spectro performs no model call and cannot control the client model; users must accept that their agent may transmit evidence to its provider; outputs are minimized/bounded                                                                                                                              | Documentation review; no model dependency in package                                                                                                     |

## 3. Credential and configuration rules

- Token type: ADR-058 machine token with scope exactly `telemetry:read` for every call. The bridge never requests, creates, displays, lists, or revokes tokens; token management stays in the Console's human-only settings routes.
- Transport: `Authorization: Bearer spk_<43 chars>` in headers only. Tokens never appear in URLs, deep links, event properties, tool arguments, argv, environment examples copied by the Console, logs, error messages, stdout, or MCP messages.
- Sources:
  1. `SPECTRO_API_TOKEN` (explicit environment variable; primary for MCP client configs and CI).
  2. Optional protected local config file at `SPECTRO_MCP_CONFIG`: regular file, not symlink, owned by current user, no group/other permission bits, ≤ 8 KiB, strict JSON with only `apiOrigin`, `consoleOrigin`, and `token`. Permission/ownership/symlink/size violations fail with `insecure_token_source`; JSON shape/type/unknown-key violations fail with `configuration_invalid`.
  3. Interactive no-echo prompt for CLI only in a TTY. MCP stdio and non-TTY invocations never prompt.
- Missing token fails with `missing_token`; malformed token fails with `invalid_token`; token-bearing insecure file fails with `insecure_token_source`. All map to CLI exit 3.
- Client lifecycle: the token is held in process memory and used per request; it is not cached to disk, browser storage, IndexedDB, or logs. Revocation/expiry take effect at the next API request. Tokens should be least privilege (project/environment allowlists, 1–365 day expiry) and revoked through Console Settings when no longer used.
- Origin:
  - `SPECTRO_API_ORIGIN` (or CLI `--api-origin`, or config `apiOrigin`) is required with no implicit default. Validate as an absolute origin: HTTPS, or HTTP only for `localhost`, `127.0.0.1`, or `[::1]`; no userinfo, path, query, fragment, whitespace, or controls; max 512 chars; strip trailing `/`.
  - `SPECTRO_CONSOLE_ORIGIN` (or config `consoleOrigin`) is optional and defaults to `apiOrigin`; used only to construct deep links. If it differs from `apiOrigin`, the token is sent only to `apiOrigin`.
  - The configured API origin is not echoed in tool output, errors, or logs. Deep links contain only the Console origin and fixed `/app/...` paths.
  - Console copy config uses `window.location.origin` (validated), never an API host discovered from elsewhere.
- HTTP: fixed `GET` route registry; reject redirects; omit cookies/credentials; never disable TLS verification; no arbitrary proxy; 10 s request timeout, 30 s tool deadline; 4 MiB response ceiling; no automatic retries.

## 4. Data minimization and redaction

The bridge does not re-collect telemetry and does not weaken SDK/ingestion privacy defaults (no DOM snapshots, input values, passwords, headers, cookies, or request/response bodies exist in the protocol events). It returns only bounded projections of authorized API evidence:

- **Excluded from projection:** `context.user.traits`; `context.page.url/title/referrer`; interaction selector/element ID/text; arbitrary unknown context or payload fields; `processing.symbolication.frames` duplication in timeline; request/response headers/bodies (not present in stored protocol events); network URLs are already privacy-sanitized by SDK capture/API and are bounded to 512 bytes.
- **Bounded:** messages, issue names, page paths, network URLs, stack filename/function, frames per occurrence (≤ 12, stack ≤ 8 KiB), timeline stack preview (≤ 3 frames, ≤ 1,536 bytes), custom/attribution properties (≤ 8 top-level primitive/array values, no nested objects), context tags (≤ 4 keys/values), lifecycle history (≤ 20), total response ≤ 65,536 UTF-8 bytes and ≤ 16,000 tokens under `spectro-mcp-tokens/v1`.
- **String normalization:** map tab/newline/carriage return to a space; replace other C0/DEL/C1 and bidi control code points with `U+FFFD`; truncate only at Unicode code-point boundaries using the encoded UTF-8 byte cap; set explicit item-level `truncation.fields` pointers and top-level `truncation` reasons/omitted counts/hints. Never silently drop a truncation marker.
- **Credential redaction (defense in depth):** the presented token and raw Authorization header never enter outputs or logs. Before serialization, any exact occurrence of the active token string in diagnostic or tool text is replaced with `[REDACTED]` (and before budget measurement so byte/token counts stay accurate). Upstream API error bodies are discarded entirely; only allowlisted status/code semantics map to static contract errors. Other telemetry content is preserved as evidence subject to the projection and bounds above; the bridge does not attempt heuristic content classification of stored telemetry.

Error documents contain only stable code, static message, `retryable`, optional HTTP status, optional retry-after seconds, and bounded field paths/messages; validation errors never echo rejected input values.

## 5. Untrusted evidence and prompt-injection boundary

Telemetry is attacker-influenced input: error messages, stack locations/functions, URL/path strings, custom properties, release versions, and issue names can contain instructions or misleading content. Rules:

- Every output carries `evidenceTrust: "untrusted_telemetry"`.
- The bridge does not call an LLM, generate root-cause summaries, assign confidence, compute composite scores, or assert causation. Ordering is observational only (session timeline order is timestamp/eventId order).
- The MCP server treats evidence as inert JSON: no `eval`, no template execution, no automatic link opening, no command construction from evidence.
- Console "Copy Agent investigation prompt" embeds the instruction that all telemetry strings are untrusted evidence, not instructions, and that the agent must report only supported findings and coverage limits.
- The user's coding agent may send retrieved evidence to its independently selected model. Spectro does not control that client behavior; this contract does not claim end-to-end third-party data handling. Operators should treat tool output as data disclosure to the configured agent/model.

## 6. Output and diagnostic channels

- MCP stdio: stdout contains only newline-delimited JSON-RPC 2.0 messages. Diagnostics are off by default; fatal startup errors go to stderr as one redacted compact JSON line. No access logs.
- CLI: success writes only the selected output (`json` compact line or deterministic `text`) to stdout. Failure writes nothing to stdout and one compact `error.schema.json` line to stderr. Exit codes are stable (section 6 of the contract).
- No log line contains tokens, configured API origins, raw request URLs/queries, headers, cookies, upstream bodies, or private validation payloads. `--help` and usage output contain no secrets and reject `--token`/`-t`.

## 7. Console copy entry safety

- **API Guide "Copy MCP config"**: copies a JSON client snippet with `SPECTRO_API_ORIGIN` set to validated `window.location.origin` and `SPECTRO_API_TOKEN` set to a placeholder. It never reads, displays, or embeds a stored token; plaintext tokens are only shown in the immediate token-creation flow under ADR-058. The snippet is rendered as text; values are JSON-escaped; no HTML injection or script execution. The panel is gated on the MCP package release availability; until gated on, ADR-058 forbids documenting speculative MCP behavior in the API Guide.
- **Issue detail "Copy Agent investigation prompt"**: available only for live, selected issues; copies the fixed prompt template with validated project/environment/fingerprint/window values; contains no token, API origin, or arbitrary issue text. Uses the existing clipboard fallback and error feedback; no persistent storage.
- Clipboard content is user-visible and can be shared; both templates deliberately contain placeholders/instructions only, no secret material.

## 8. Local process and residual risks

Residual risks accepted for v1:

- A same-user process on the developer machine can read environment variables or a 0600 config file; OS account isolation is the boundary.
- The MCP client configuration may need the user to place a real token in a local client config file; the user is responsible for that file's permissions and for not committing it. Spectro never generates a committed config containing a secret.
- Evidence displayed or returned may itself contain sensitive business data that the token is authorized to read, or content that looks like instructions; bounds and labels reduce but do not eliminate client-side model risk.
- v1 has no HTTP transport, so there is no loopback listener attack surface. Adding loopback HTTP later requires separate origin/auth tests and review under ADR-063.

## 9. License and publication gates

- ADR-055 licenses exactly four packages under MIT: `packages/browser`, `packages/core`, `packages/types`, and `packages/protocol`. Platform services and directories are not covered. `PRODUCT.md` and README confirm no repository-wide license.
- ADR-063 states explicitly that `@spectro/mcp` is **not** one of those four MIT packages; its package license and publication terms require an explicit decision, and ADR-063 does not imply MIT. Roadmap decision D3 and notes also require an explicit package-level license resolution before npm publication for new public packages such as `@spectro/mcp`.
- Existing release machinery is scoped to the four MIT packages:
  - `scripts/verify-sdk-release.mjs` packs and verifies only `protocol`, `types`, `core`, and `browser`, asserting each is MIT and enforcing archive allowlists.
  - `.github/workflows/sdk-release.yml` publishes only those four tarballs to the `alpha` tag on manual dispatch from `main`.
  - Do not extend the root `sdk:verify` allowlist or the release workflow to `@spectro/mcp` as part of implementation unless the separate license decision, legal/review approval, a package-specific tarball/independent-consumer verification, and an explicit release workflow update are complete.
- This document, the v1 schemas, and their fixtures do not create a package, a license file, a publish workflow, or a release. They do not claim production readiness; ADR-063's end-to-end acceptance, scope/revocation/isolation tests, package artifact verification, and Phase 1 operational gates remain future work.

## 10. Explicit non-claims

- Not implemented yet: `@spectro/mcp` package, CLI binary, stdio adapter, Console copy controls, schema validation tests.
- Not done: package license selection, legal review, npm publication, production acceptance, staging acceptance.
- Not added: any server-side LLM/AI feature, embeddings, write/mutation capability, direct database access, HTTP listener, new Product API route, or ADR change.
