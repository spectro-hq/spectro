# Spectro MCP and CLI contract (issue #20, step 1)

Status: implemented in the private, unpublished `@spectro/mcp` package (`packages/mcp`) with CLI, stdio MCP adapter, Console copy controls, unit/schema/contract tests, and opt-in real-boundary integration tests. This is **not** a production acceptance or npm publication record.

Baseline: `e8b63be986778f87c3420fd2df9931b3bcd6c141` · Contract version: `spectro-mcp/v1`.

## Reading order

1. [MCP_CONTRACT_V1.md](./MCP_CONTRACT_V1.md) — tool names and issue #20 mapping, strict inputs, versioned output envelope, tokenizer/budget/truncation rules, six tool contracts, error/exit contract, CLI grammar, stdio MCP adapter, Console copy entries.
2. [API_BOUNDARY_V1.md](./API_BOUNDARY_V1.md) — shared read-only GET Product API routes, `spk_` `telemetry:read` token and origin/redirect/credential rules, request bounds, release scan classification, session timeline ordering, symbolication mapping, Console deep links, known API gaps.
3. [THREAT_BOUNDARY_V1.md](./THREAT_BOUNDARY_V1.md) — trust boundary, threat register, redaction and untrusted evidence rules, token/config handling, license and publication gates.
4. [TEST_PLAN_V1.md](./TEST_PLAN_V1.md) — schema/semantic/client/tool/budget/redaction/CLI/MCP/Console/integration tests and issue #20 acceptance mapping.
5. [`packages/mcp/schemas/v1/`](../../packages/mcp/schemas/v1/README.md) — versioned JSON Schema files (`$id` namespace `https://spectro.dev/schemas/mcp/v1/`) and fixtures.

## Six tools and issue #20 names

| v1 tool                   | Issue #20 working name          |
| ------------------------- | ------------------------------- |
| `list_issues`             | `list_issues`                   |
| `get_issue_evidence`      | `get_issue_evidence`            |
| `get_session_timeline`    | `get_session_timeline`          |
| `get_release_health`      | `list_release_health`           |
| `list_performance_groups` | `query_performance_regressions` |
| `list_network_groups`     | `query_network_failures`        |

Issue #20's older working names for the last three are mapped here to ADR-063 names and are not exposed as v1 tool aliases.

## Explicit gates

- `@spectro/mcp` is outside ADR-055's four MIT packages. It has no license decision and no publish permission; do not assume MIT, add a license file, or extend `scripts/verify-sdk-release.mjs` / `.github/workflows/sdk-release.yml` without the separate license and release gate.
- No direct PostgreSQL/ClickHouse/NATS/artifact access; only fixed read-only Product API GET routes with an ADR-058 `telemetry:read` token.
- No server-side LLM, generated summary, composite score, causal assertion, write tool, or remote HTTP listener in v1.
- Console "Copy MCP config" and "Copy Agent investigation prompt" are available locally without npm publication; the copied config uses the locally built `packages/mcp/dist/src/cli.js` path placeholder and states that `@spectro/mcp` is private and unpublished.
- Known API gaps (no single-issue lookup, no release filter, window-only session, descending event pages, history without cursor) are handled without bypassing the API and listed in [API_BOUNDARY_V1.md](./API_BOUNDARY_V1.md#9-known-api-gaps-and-v1-handling).
