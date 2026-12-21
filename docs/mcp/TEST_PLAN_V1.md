# MCP and CLI test plan V1

This plan defines the required verification for the next implementation step. Nothing in this plan beyond section 1's contract-level checks has been executed for this documentation/schema commit; implementation must record actual commands and results.

## 1. Contract-level verification completed for this step

- Compile all 14 v1 JSON Schema documents (`common`, `error`, six inputs, six outputs) with Ajv 2020-12 strict reference resolution from `packages/protocol`'s Ajv dependency.
- Validate every case in [`packages/mcp/schemas/v1/fixtures.json`](../../packages/mcp/schemas/v1/fixtures.json): valid fixtures accepted, invalid fixtures rejected (unknown arguments including `token`/`apiOrigin`, unmatched tag pair, malformed fingerprint, three/duplicate releases, limit over cap, credential-bearing deep link, truncation without reasons, frame without location, missing required network payload, release scan contradictions including resumed scans claiming no data, lifecycle claims without evidence, negative counts, error extra fields, budget over ceiling with `spectro-mcp-tokens/v2`).
- Check that every API route in [API_BOUNDARY_V1.md](./API_BOUNDARY_V1.md#2-shared-read-only-product-api-routes) exists in `apps/api/src/app.ts` and uses `telemetry:read`; check Console deep-link query keys against `parse*Search`/query builders in `apps/web/src/`; check the release/publish allowlists in `scripts/verify-sdk-release.mjs` and `.github/workflows/sdk-release.yml` remain limited to the four ADR-055 MIT packages (`protocol`, `types`, `core`, `browser`) and exclude `@spectro/mcp`.
- Formatting and JSON validity checks on added files; no ADR, business code, or existing test is modified.

## 2. Test layers and tools

- **Schema tests:** Ajv 2020-12 (`ajv/dist/2020.js`) loads every `schemas/mcp/v1/*.schema.json` by `$id`, rejects duplicate ids, compiles every schema, and runs `fixtures.json`. Also test schema invariants: `$schema` draft 2020-12, `$id` prefix `https://spectro.dev/schemas/mcp/v1/`, no external network refs, every `$ref` resolves locally, `additionalProperties: false` on all input/output objects with strict unknown-key rejection, and `x-spectro-maxWindowMs` annotations present.
- **Unit/contract tests:** Vitest in the future `@spectro/mcp` package (or agreed package location) with injected `fetch`/clock; pure functions for validation, projection, sanitization, tokenizer, budget assembly, deep links, and text rendering.
- **HTTP boundary tests:** mock `fetch` and a real Fastify Product API instance (`createApiApp` with machine authorizer fixtures) for status/error mapping and header/redirect assertions.
- **CLI/MCP tests:** spawn built Node entrypoints with controlled env/stdio; assert exact stdout/stderr bytes/lines and exit codes.
- **Console tests:** Vitest + React server render and Testing Library for copy controls and clipboard fallback.
- **Integration:** existing real PostgreSQL/ClickHouse/processor/API harness under `tests/integration` (extend with MCP vertical slice once implemented). No third-party model calls.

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

- Initialize handshake and protocol version negotiation; `initialized`; `tools/list` returns exactly the six names and schemas deep-equal to the v1 input schema documents (minus transport-inappropriate annotations if documented) with read-only annotations; no resources/prompts/write tools.
- `tools/call` success returns text content whose JSON validates against the output schema; `structuredContent` mirrors when negotiated; invalid args/unknown properties return `isError: true` error document and make zero HTTP requests; unknown tool name returns JSON-RPC error; unknown method/parse errors standard codes; cancellation handled.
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
