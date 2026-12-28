# MCP and CLI test plan V1

This plan records the implemented verification and the regression expectations for the private `@spectro/mcp` package and Console entries. The package remains private and unpublished; passing tests are local evidence, not production or staging acceptance.

## 1. Implementation verification record

Verified at the working branch based on `e8b63be986778f87c3420fd2df9931b3bcd6c141` (see the final report for commit SHAs):

- **`pnpm --filter @spectro/mcp test`** — 14 Vitest files, 162 tests passed:
  - `tests/schema.test.ts`: Ajv 2020-12 compilation of all 14 schemas, 35/35 fixture expectations, budget self-consistency for `spectro-mcp-tokens/v2`, strict unknown-property rejection, standalone self-contained input schema compilation.
  - `tests/bounds.test.ts`: tokenizer splitting vectors, UTF-8/code-point truncation, control/bidi sanitization, active-token redaction, bounded properties, deep-link drop order/encoding, error documents and exit-code mapping.
  - `tests/client.test.ts`: origin validation, env-only config, fixed GET/header behavior, redirect rejection, status/cursor error mapping, response DTO + event-protocol validation, content-type/size/timeout/network failures, no retry/deadline behavior.
  - `tests/tools-issues.test.ts`, `tests/tools-timeline-release.test.ts`, `tests/tools-groups.test.ts`: all six tools against recorded HTTP responses, exact query mapping, symbolicated/minified frame merge, `evidenceFound` semantics, session ascending slice ordering, release scan/page-limit/resume classification, deep links, truncation markers, and pre-fetch rejection.
  - `tests/budget.test.ts`: hard byte/token ceilings, field/item budget fallback, cursor omission, deterministic identical output.
  - `tests/cli.test.ts`: all six CLI commands/flags, JSON/compact-text output, stable exit codes 0/2/3/4/5/6, structured stderr errors, stdout silence on failure, no password/token flags or prompts.
  - `tests/mcp.test.ts`: initialize/protocol negotiation, notifications, ping, JSON-RPC errors, exactly six tools with offline self-contained schemas, `tools/call` success/`structuredContent`/`isError`, and MCP wrapper budget degradation.
  - `tests/timeouts.test.ts`: real loopback HTTP servers send response headers and a partial JSON body, then stall for 600 ms; both 200 success and 403 error bodies time out at the 100 ms request timeout/tool deadline with `api_timeout`, the server observes the connection closed before body completion (true abort), a subsequent tool call succeeds, and a multi-page `get_release_health` scan shares one 150 ms tool deadline and aborts during the second page.
  - `tests/credentials.test.ts`: active/token-shaped input in query/pagePath/release/cursor/occurrence cursor is rejected before any request (tool, CLI JSON, MCP isError); credential material in every tool's opaque cursor and in upstream session id/event name/tag key/release rows fails closed with `api_response_invalid`; stored release/page-path/URL/message/properties/tags/stack credentials are redacted in display fields, deep links, CLI JSON, CLI text, and complete MCP envelopes; token-shaped strings in ordinary telemetry are redacted.
  - `tests/mcp-bounds.test.ts`: `'a'.repeat(132000)` ids for initialize/ping/tools/list/tools/call return small `id:null` `-32600` errors under 131,072 bytes; serialized id boundary 128 bytes accepted/rejected; unsafe/credential ids reject; every response path including hard-cap fallback is bounded; streamed overlong request lines are discarded with one small error and later lines recover.
  - `tests/spawn.test.ts`: spawned built `dist/src/cli.js` CLI and stdio MCP exchange against a loopback HTTP server, including oversize request lines and 132,000-character ids followed by a valid ping.
  - `tests/r2-regressions.test.ts`: release-health exact multibyte release identities (43-Chinese-character shared prefix + A/B) remain distinct in `requestedRelease`, `health.release`, and decoded links; performance/network group and event links use exact original >512-byte page paths and multibyte releases, omit token-bearing filters entirely (no `[REDACTED]`/prefix as filter), and omit over-budget filters whole; `get_issue_evidence` with all 20 history records trimmed by budget preserves original `resolved` and `ignored` lifecycle status/timestamp and sets `lifecycleHistoryComplete=false` while keeping occurrences and schema/budget validity.
- **Console tests:** `apps/web/src/mcp-copy.test.tsx`, `apps/web/src/api-guide-mcp.test.tsx`, and `apps/web/src/api-guide.test.tsx` verify the local stdio config snippet (`node` + local path placeholder, no `npx`, private/unpublished wording, no real token), exact investigation prompt template (validation-only values, no telemetry/untrusted text/token), clipboard success/denied feedback, and keyboard/button rendering.
- **Real Product API HTTP machine-token/authorization coverage:** `tests/integration/mcp-investigation.integration.test.ts` uses real PostgreSQL token verifiers/allowlists/expiry/revocation, real Fastify HTTP Product API, real ClickHouse queries, and real NATS JetStream ingestion/processing. It verifies scope mismatch (`releases:write` on telemetry → 403), project/environment/organization allowlist isolation (403), expired and revoked tokens (401), read-only mutation rejection (403), credential-free error bodies, and safe tool error mapping.
- **Real end-to-end investigation:** the same integration test uploads a source map through the real two-phase HTTP artifact routes with a `releases:write` token, ingests a seven-event envelope through ingestion/JetStream, symbolicates the error through `PostgresSymbolicationStore` + `LocalArtifactBlobStore` + `EventProcessor`, then calls all six MCP tools via `McpServer` over the real HTTP Product API with a `telemetry:read` token (`list_issues`, `get_issue_evidence` original `src/checkout.ts:42:5 submitOrder`, `get_session_timeline` ascending seven-event timeline with mapped stack preview, `get_release_health`, `list_performance_groups` poor LCP group, `list_network_groups` failed 503 fetch group), plus a real CLI `runCli` read. No external model or third-party network call is made by the test.
- **`pnpm --filter @spectro/mcp verify:package`** — packs `spectro-mcp-0.1.0-alpha.1.tgz` and `@spectro/protocol` locally, asserts public MIT alpha metadata (`license: "MIT"`, `publishConfig`, synchronized version, no `private`, no `workspace:`/`catalog:` specifiers), `LICENSE`, `README.md`, 14 schemas + fixtures + schema README + CLI/export targets in the archive, installs only local tarballs in an isolated temporary consumer, compiles self-contained schemas offline, and smoke-tests the installed `spectro-mcp` bin, missing-token exit 3, and stdio initialize/tools/list/tools-call. No npm publish occurs.
- **`pnpm verify`** — formatting, lint, TypeScript checks, all workspace unit tests, and builds passed (including `apps/web` Vite build).
- **`pnpm sdk:verify`** — the unchanged four ADR-055 MIT packages (`protocol`, `types`, `core`, `browser`) pack/consumer runtime/type/browser-build checks passed; `@spectro/mcp` is not in that allowlist.
- **`./scripts/test-issue20-disposable.sh`** — disposable `spectro-issue20` Docker Compose (PostgreSQL, ClickHouse, NATS with project-scoped volumes/ports), migration, full `pnpm test:integration`, then `down --volumes --remove-orphans` trap cleanup. Results: integration workspace 21 passed / 2 environment-gated skipped across 6 passed + 1 skipped file; API PostgreSQL integration 36 passed (10 files); operations 39 passed / 3 environment-gated skipped. Post-run check showed no containers, volumes, or networks for `spectro-issue20`.
- The existing `postgres-alerting.integration.test.ts` Compose helper accepts optional `SPECTRO_INTEGRATION_COMPOSE_FILE`, `SPECTRO_INTEGRATION_COMPOSE_PROJECT`, and `SPECTRO_INTEGRATION_POSTGRES_SERVICE` overrides so the same test runs against the disposable harness; defaults remain the original local Compose file/service.

Not accepted or not executed in this record: npm publication, package license selection/legal review, hosted/staging deployment acceptance, external model/API calls, arbitrary HTTP transports, or production load/capacity claims.

## 2. Test layers and tools

- **Schema tests:** Ajv 2020-12 (`ajv/dist/2020.js`) loads every `packages/mcp/schemas/v1/*.schema.json` by `$id`, rejects duplicate ids, compiles every schema, and runs `fixtures.json`. Also test schema invariants: `$schema` draft 2020-12, `$id` prefix `https://spectro.dev/schemas/mcp/v1/`, no external network refs, every `$ref` resolves locally, `additionalProperties: false` on all input/output objects with strict unknown-key rejection, `x-spectro-maxWindowMs` annotations present, and self-contained `tools/list` input schemas compile offline.
- **Unit/contract tests:** Vitest in `packages/mcp` with injected `fetch`/clock; pure functions for validation, projection, sanitization, tokenizer, budget assembly, deep links, and text rendering.
- **HTTP boundary tests:** mock `fetch` and a real Fastify Product API instance (`createApiApp` with machine authorizer fixtures) for status/error mapping and header/redirect assertions.
- **CLI/MCP tests:** spawn built Node entrypoints with controlled env/stdio; assert exact stdout/stderr bytes/lines and exit codes.
- **Console tests:** Vitest with `happy-dom`, `renderToStaticMarkup`, and React roots for copy controls, clipboard success/denied fallback, and static markup.
- **Integration:** real PostgreSQL/ClickHouse/processor/API harness under `tests/integration`, extended with the Issue #20 vertical slice and disposable `spectro-issue20` Compose harness. No third-party model calls.

## 3. Input schema and semantic validation tests

For each of the six input schemas:

- Valid minimal fixture passes; omitted optional fields apply documented defaults (`limit`, `occurrenceLimit`, `frameLimit`, `historyLimit`).
- Unknown properties rejected before fetch: `token`, `authorization`, `apiKey`, `apiOrigin`, `baseUrl`, `path`, `method`, `headers`, and arbitrary extra keys; assert fetch is not called.
- Field bounds: projectId pattern, environment 1–64/no controls, epoch-ms non-negative safe integers, fingerprint 32-hex, event names, releases 1–128/no controls, cursor length caps (512 issues/events/history-occurrence cursor, 4096 performance/release, 8192 network), query trimmed 1–128, dimension bounds, device type enums, performance metrics/units, network initiator/method (`^[A-Z]{1,16}$`)/boolean success.
- Semantic validation beyond JSON Schema:
  - `from > to` → `invalid_window`, zero requests.
  - `to - from > x-spectro-maxWindowMs` → `invalid_window`, zero requests (31 days for five tools, 24 hours for session timeline; 31 days exactly accepted, 31 days + 1 ms rejected; 24h exactly accepted for session, +1 ms rejected).
  - `tagKey` without `tagValue` and vice versa already rejected by schema; also confirm API receives either both or neither.
  - `get_release_health.releases` length 0/3 or duplicate values rejected; one and two distinct values accepted.
  - `query` only on `list_issues`; performance/network/session/evidence reject it.
  - Cursors are opaque strings passed verbatim without decoding or re-encoding; empty/overlong rejected.
- Translation to API query parameters: exact keys/values, omitted undefined fields, URL encoding of paths/queries/dimension values, `success=false` serialized as `false` (not dropped), `limit` and cursor mapping, no extra params.

## 4. Client, credential, and origin boundary tests

- Every outgoing request is `GET`; path matches the closed registry; path parameters validated/encoded; no tool input can alter scheme/host/port/path/method/headers.
- Headers contain exactly `Authorization: Bearer <token>`, `Accept: application/json`, `User-Agent: @spectro/mcp/<version>` (plus fetch defaults if any); assert no `Cookie`, `Origin`, `Referer`, `X-Spectro-Key`, or token in URL.
- Origin validation cases: valid `https://console.example` (and trailing slash normalized); loopback HTTP `http://localhost:4400`, `http://127.0.0.1:4400`, `http://[::1]:4400` accepted; rejected: `http://console.example`, `ftp://...`, `file://...`, `https://user:pass@host`, `https://host/api`, `https://host?x=1`, `https://host#frag`, whitespace/control, empty, > 512 chars.
- Origins separation: different `consoleOrigin` and `apiOrigin`; assert Authorization only sent to `apiOrigin`, deep links contain only `consoleOrigin`, tool output/errors/logs contain neither raw request URL nor `apiOrigin`.
- Redirects: 301/302/303/307/308 responses reject with `redirect_rejected`, no second request, Authorization not replayed to Location.
- Response-body and shared-deadline enforcement: headers-plus-partial-body stalls for both 200 and 403 time out as `api_timeout` (not success or `forbidden`), the active `AbortController` closes the connection before body completion, the per-tool deadline covers all sequential release scan pages, and a later tool call succeeds after a timeout.
- Credential boundaries: credential/token-shaped argument strings are rejected with zero requests; credentials in opaque API cursors or upstream identity fields fail closed with `api_response_invalid`; no credential appears in continuation request URLs, errors, outputs, links, CLI JSON/text, or MCP envelopes; ordinary telemetry still redacts to `[REDACTED]`.
- Response guards: non-JSON, wrong content-type, malformed JSON, extra/missing DTO fields, invalid UUID/fingerprint/status, negative counts → `api_response_invalid`; response > 4 MiB (Content-Length and streamed overflow) → `api_response_too_large`; timeout → `api_timeout`; connection/DNS/TLS error → `api_unreachable`.
- Status mapping: 400 invalid_query → `invalid_query`; 400 cursor issue → `invalid_cursor`; 401 → `invalid_token`; 403 → `forbidden`; 429 with `Retry-After` → `rate_limited` + retryAfterSeconds, no retry; 503/5xx → `api_unavailable`; unexpected statuses bounded; assert upstream body/message sentinel never appears in errors.
- Token source: `SPECTRO_API_TOKEN` environment variable only; missing token fails `missing_token`; malformed token fails `invalid_token` before any fetch; `--token`/`-t` rejected as unknown options; no config-file, prompt, or token-persistence path exists.
- No automatic retries: assert one fetch call per API attempt; release scan performs at most 10 requests and stops early.

## 5. Per-tool behavior tests

### `list_issues`

- One `/issues` request with mapped filters; response order preserved; lifecycle status default/enriched fields mapped; truncation of name/message/latestPagePath marks item `truncation.fields` + top-level reasons; deep link `console_issues` and per-item `console_issue` carry scope/window/filters; `nextCursor` passthrough; empty result valid.
- API 400 invalid_query mapping; unauthorized/wrong scope failures.

### `get_issue_evidence`

- Exactly two requests: `/events` (`type=error`, `fingerprint`, `limit`, optional release/cursor) then `/issues/:fingerprint/history`.
- Frame merge by index for all four symbolication statuses: `symbolicated`, `partial`, `missing_artifact`, `not_applicable`; missing artifact never fabricates original frames; unmapped symbolicated frames have only minified; `processing.symbolication` contains only status/artifactId (no duplicated frames).
- `frameLimit` truncation and 8 KiB stack byte cap set `stack.truncated`, `omittedFrames`, item truncation and top-level `frame_limit`/`stack_byte_limit` reasons; `totalFrames` equals API payload stack length.
- Message/errorName/source url caps marked; properties none; context projection excludes traits/page URL; `observedReleases` sorted/deduped from returned occurrences only; `evidenceFound` true only when occurrences or history exist; when both empty, `evidenceFound=false`, `lifecycle` omitted, arrays empty (no fabricated issue existence/status); when evidence exists, lifecycle status derivation (history latest wins; occurrences without history → open); `lifecycleHistoryComplete` true when fewer than limit returned and false at limit (with `history_limit` reason + hint); `nextOccurrenceCursor` passthrough; links `console_event` + `console_session`.
- No error when `source` or `errorName` absent; empty occurrences valid with links.

### `get_session_timeline`

- One `/events` request with sessionId/window/filters/limit/cursor.
- Ordering: API descending input with equal timestamps orders ascending `(timestamp, eventId)` code-point; all event types project to expected bounded payloads; unknown extra payload fields dropped; interaction selector/id dropped; context projection; sequence of pages via cursor walks older slices; each slice ascending; `nextOlderCursor` present iff API supplies and no budget trimming.
- Window-only semantic: no eventId anchor accepted; window cap 24 h enforced; empty slice valid.
- Links: `console_session` top-level; per-event `console_event` with session/window/type/name/event.

### `get_release_health`

- Scan scenarios:
  - Found on page 1 before exhaustion → `all_requested_found`, pagesScanned 1, no nextCursor, found health + 3 links.
  - Second release found on page 2 after paging with cursor → `all_requested_found`, cursor chaining exact, pagesScanned 2.
  - Not found after API returns no nextCursor with no input cursor → `complete`, `startedFromBeginning: true`, `not_found_in_window`; no links/health on result.
  - Resumed scan (`cursor` input) whose remaining pages exhaust without a match → `complete`, `startedFromBeginning: false`, `not_found_scan_incomplete` (never `not_found_in_window`; prior found entries are never reclassified as no data).
  - Resumed scan that finds a release on a later page reports `found` while keeping mismatch releases incomplete.
  - Ten pages scanned with nextCursor still present and one release missing → `page_limit_reached`, `not_found_scan_incomplete`, `scan.nextCursor` returned; passing it back resumes from that cursor; still incomplete if page cap reached again.
  - Both releases found exactly on page 10 with nextCursor present → `all_requested_found` (check order: all-found check precedes page-limit check), no cursor.
  - API empty page with no cursor → `complete`, `startedFromBeginning: true`, zero pages data, `not_found_in_window`.
- No composite score/comparison fields; units const; API never called more than 10 times; release selection exact string matching (no prefix/substring); input order preserved; duplicate/3 releases rejected before fetch.

### `list_performance_groups`

- One `/performance` request; metric/release/dimension filters mapped; group fields/units/counts mapped; `pagePath` truncation; links (group `console_performance` + `console_event` using metric event name mapping; top-level `console_performance`); cursor passthrough; limit max 25; empty result.

### `list_network_groups`

- One `/network` request; initiator/method/success/release/dimensions mapped; group fields/counts/durations mapped; `durationUnit: "ms"`; URL/pagePath bounded and truncation marked; links (`console_network` + `console_event` using initiator event name mapping); cursor passthrough; limit max 20; empty result.

## 6. Tokenizer, budget, and truncation tests

- Tokenizer `spectro-mcp-tokens/v2` reference vectors: empty string (0), 1-byte, 2-byte, 3-byte, 4-byte, UTF-8 multi-byte/CJK/emoji inputs; assert the explicit splitting rule (consecutive 2-byte tokens) and `usedTokens = ceil(usedBytes / 2)` exactly and independently of locale.
- For every successful tool call in tests: recompute `Buffer.byteLength(compactJson, 'utf8')` and `ceil(bytes/2)` on the final serialized document (with final `budget` numbers) and assert equality with `usedBytes`/`usedTokens`; assert within 32,768 bytes / 16,000 tokens always.
- MCP wrapper budget: measure the actual serialized stdout JSON-RPC line for `tools/call` success (including both `content[0].text` escaping and `structuredContent`); assert `<= 131,072` bytes and `<= 65,536` tokens; test synthetic worst-case outputs where `structuredContent` is dropped first and an un-wrappable output returns a small `output_budget_exceeded` `isError` result while remaining schema/serialization bounded.
- Synthetic worst-case inputs at schema maxima for each tool:
  - Field caps produce valid schema outputs with explicit item `truncation.fields` and top-level reasons/omitted counts.
  - If document exceeds budget, fallback trimming follows section 4.4 order exactly, results validate against output schema, `truncated` true, `budget_limit` reason, omitted counts match, hint correct (`reduce_limit`/`narrow_window`), and cursor omitted wherever rows were removed (never a skipping cursor).
  - `get_release_health` over-budget synthetic returns `output_budget_exceeded` instead of dropping a requested release.
  - Single bounded item exceeding budget returns `output_budget_exceeded`, not a partial item.
- Determinism: repeated identical fixture calls produce byte-identical output JSON (no clock/random); order tie-breaks deterministic across locales.
- Truncation never silently drops marker: property/array/frame/text reductions always set markers; `truncated: false` has empty reasons and no hint.

## 7. Redaction, privacy, and security tests

- Inject sentinel token (`spk_...`), Authorization header, cookie, and upstream body markers into mock upstream errors/responses; assert none appear in tool success output, MCP messages, CLI stdout/stderr, or error documents.
- Assert the active token and token-shaped values are absent from input-rejected errors, opaque-cursor/identity fail-closed errors, redacted group/issue/evidence/timeline fields, every deep-link query/path value, CLI JSON and compact text, and full MCP `content`/`structuredContent` envelopes; ordinary telemetry containing the active token is redacted rather than leaked, and the final serialized output guard rejects residual credentials.
- Active token exact-match redaction in evidence/diagnostic text; ensure redaction happens before budget measurement and doesn't break schema.
- Control characters (NUL, ESC/ANSI, C1, bidi overrides) sanitized to U+FFFD while tab/newline/CR become spaces; output JSON valid; text renderer single-line records with safe quoting; no ANSI codes.
- Context/payload projection: assert user traits, page URL/title/referrer, interaction selector/id, nested property objects, unknown fields never appear; property/frame/tag caps and omission counts correct.
- Deep links: all validate against schema pattern and length; hostile/oversized filters trigger deterministic drop order keeping identity params; no token/userinfo/non-`/app/` paths; URL-encoded values round-trip.
- Error reflection: validation errors contain only paths/static messages, not rejected values; `error.schema.json` validation for all error paths.
- Config security: permission, symlink, size, JSON shape, ownership checks; no contents leaked in error text.
- Stdout cleanliness: MCP stdout lines all parse as JSON-RPC; CLI error stdout empty; no log statements print secrets/origins/URLs (static scan + runtime sentinel tests).

## 8. CLI and MCP stdio compatibility tests

CLI:

- All six subcommands and kebab flag mapping; repeated `--release` 1–2; `--format json|text`; default `serve`; unknown command/flag/absent value → exit 2 error JSON on stderr, empty stdout.
- JSON default emits one compact line matching output schema; text mode deterministic fixture snapshots for all six tools including truncation/cursor/hint lines, safe quoting, and no ANSI.
- Exit code matrix: success 0; validation/config 2; missing/invalid token 3; forbidden 4; rate limited 5; upstream/timeout/redirect/invalid/oversize 6; internal/output budget 1.
- Token never accepted via argv; help text contains no secret; token is read only from `SPECTRO_API_TOKEN`.

MCP stdio (spawned built server):

- Initialize handshake and protocol version negotiation; `initialized`; `tools/list` returns exactly the six names with self-contained input schemas (shared `$defs` inlined, local `#/$defs/...` refs, no remote schema URLs, compiling offline) and read-only annotations; no resources/prompts/write tools.
- `tools/call` success returns text content whose JSON validates against the output schema; `structuredContent` mirrors when negotiated; invalid args/unknown properties return `isError: true` error document and make zero HTTP requests; unknown tool name returns JSON-RPC error; unknown method/parse errors standard codes; cancellation handled.
- JSON-RPC id boundary: ids must be `null`, finite numbers, or strings ≤ 128 serialized UTF-8 bytes and credential-free; oversized, wrong-typed, or credential-shaped ids return a small `id:null` `-32600` error. Every response path, including initialize/list/call/errors/fallback, stays within 131,072 bytes and 65,536 tokens. Streamed request lines are capped at 256 KiB; oversized lines are discarded through newline with one small error and subsequent lines continue to work.
- Configure MCP client with env token/origin only; token appears in no JSON-RPC message; stderr empty or redacted; stdout exclusive; EOF exits cleanly; concurrent calls don't cross state; no listening sockets created.
- Client compatibility matrix: at least two current MCP clients' stdio handshake/tool-call fixtures (recorded JSON transcripts) plus a raw JSON-RPC test; differences in optional fields (`structuredContent`, annotations) must degrade to text content without breaking older clients.

## 9. Console copy entry tests

- API Guide always renders the locally usable "Copy MCP config" panel (no publication gate); content parses as JSON, uses `node` with the local `packages/mcp/dist/src/cli.js` path placeholder (no `npx`/registry package), states `@spectro/mcp` is private/unpublished and built locally, `SPECTRO_API_ORIGIN` equals validated `window.location.origin`, token is only the documented placeholder, no real token/spk value inserted, project/environment are not injected as hidden defaults. Copy success feedback, denied-clipboard fallback/error, keyboard operation, and no storage writes tested.
- Issue detail renders "Copy Agent investigation prompt" only for live selected issue; prompt matches the contract template exactly with validated project/environment/fingerprint/window; contains no token/API origin/issue message/telemetry text; button absent/disabled for illustrative/none; copy success/denied feedback and keyboard focus tests.
- Clipboard utility keeps existing fallback behavior; tests assert copied string is deterministic.

## 10. Real-boundary integration and acceptance matrix

Once implemented, extend `tests/integration` with a local-fixture investigation without third-party model calls:

1. Ingest an error envelope with a release and source map through the real ingestion → JetStream → processor symbolication → ClickHouse path.
2. With a real `telemetry:read` machine token and the built MCP/CLI client against the real API (or Fastify server + real stores), run: `list_issues` → `get_issue_evidence` (verify original + minified frames and `symbolicated` status) → `get_session_timeline` (error plus preceding interaction/network/page/performance/custom events in ascending order) → `get_release_health` for the release → `list_performance_groups` → `list_network_groups`; validate every tool output against v1 output schemas and follow deep links through Console route parsing.
3. Negative matrix: `releases:write`-only token 403, wrong project/environment 403, revoked/expired token 401, missing/invalid token 401, wrong scope 403, cross-organization denial, rate limit 429 with retry-after, malformed cursor 400, API storage failure 503 mapped safely, token/origin absent from all captured logs/messages.
4. Assert every request observed at the API is `GET` on the allowlisted routes with only documented query keys; no direct storage connections from the MCP process (dependency/static check).
5. `pnpm verify` (format, lint, typecheck, unit tests, builds) passes, plus package-specific schema/fixture tests; artifact verification and license gate checks per [THREAT_BOUNDARY_V1.md](./THREAT_BOUNDARY_V1.md#9-license-and-publication-gates) before any publication. No publish/deploy occurs as part of tests.

Mapping to issue #20 acceptance criteria:

| Issue #20 criterion                                                                                          | Planned evidence                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| D2 + ADR-063 approved                                                                                        | Already accepted 2026-12-20; implementation remains gated by Phase 1 and license decision for publication.                                        |
| `@spectro/mcp` minimal runtime, all requests via `telemetry:read` Bearer, safe errors without sensitive info | Sections 4, 5, 7 tests; dependency check; error schema/fixture tests; redaction tests.                                                            |
| End-to-end issue + symbolicated evidence + session causal timeline structured output                         | Section 10 local-fixture integration; no third-party model calls.                                                                                 |
| `pnpm verify` and package artifact verification                                                              | Section 10 item 5; `sdk:verify` unchanged for four MIT packages; `@spectro/mcp` artifact verification requires separate license/release decision. |
