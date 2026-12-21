# Spectro MCP and CLI contract (issue #20)

Status: implemented in the private, unpublished `@spectro/mcp` package (`packages/mcp`) with a shared typed read-only Product API client, CLI, stdio MCP server, Console copy controls, unit/schema/contract tests, a local tarball verification script, and an opt-in real PostgreSQL/ClickHouse/JetStream end-to-end integration test. This is **not** a production acceptance, hosted/staging acceptance, or npm publication record.

Baseline: `e8b63be986778f87c3420fd2df9931b3bcd6c141` · Contract version: `spectro-mcp/v1`. Verified implementation evidence is recorded in [TEST_PLAN_V1.md](./TEST_PLAN_V1.md#1-implementation-verification-record).

## Reading order

1. [MCP_CONTRACT_V1.md](./MCP_CONTRACT_V1.md) — tool names and issue #20 mapping, strict inputs, versioned output envelope, tokenizer/budget/truncation rules, six tool contracts, error/exit contract, CLI grammar, stdio MCP adapter, Console copy entries.
2. [API_BOUNDARY_V1.md](./API_BOUNDARY_V1.md) — shared read-only GET Product API routes, `spk_` `telemetry:read` token and origin/redirect/credential rules, request bounds, release scan classification, session timeline ordering, symbolication mapping, Console deep links, known API gaps.
3. [THREAT_BOUNDARY_V1.md](./THREAT_BOUNDARY_V1.md) — trust boundary, threat register, redaction and untrusted evidence rules, token/config handling, license and publication gates.
4. [TEST_PLAN_V1.md](./TEST_PLAN_V1.md) — schema/semantic/client/tool/budget/redaction/CLI/MCP/Console/integration tests and issue #20 acceptance mapping.
5. [`packages/mcp/schemas/v1/`](../../packages/mcp/schemas/v1/README.md) — versioned JSON Schema files (`$id` namespace `https://spectro.dev/schemas/mcp/v1/`) and fixtures.

## Implemented surfaces

- [`packages/mcp/src/`](../../packages/mcp/src/) — strict input validation, typed GET client, redaction/projection, deterministic tokenizer/budget/truncation, six tools, deep links, CLI, stdio MCP, schema bundle.
- [`packages/mcp/schemas/v1/`](../../packages/mcp/schemas/v1/README.md) — versioned v1 JSON Schemas and fixtures; `tools/list` publishes self-contained bundled input schemas for offline clients.
- [`packages/mcp/tests/`](../../packages/mcp/tests/) — schema/fixture, tokenizer/bounds/deep-links/errors, client boundary, tool, budget/determinism, CLI, MCP protocol, and spawned binary tests.
- [`packages/mcp/scripts/verify-package.mjs`](../../packages/mcp/scripts/verify-package.mjs) — packs the private tarball and verifies contents, offline schemas, CLI, and stdio MCP in an isolated consumer without publishing.
- [`apps/web/src/mcp-copy.ts`](../../apps/web/src/mcp-copy.ts) and [`apps/web/src/mcp-copy-control.tsx`](../../apps/web/src/mcp-copy-control.tsx) — local Console "Copy MCP config" and "Copy Agent investigation prompt" entries and tests.
- [`tests/integration/mcp-investigation.integration.test.ts`](../../tests/integration/mcp-investigation.integration.test.ts) and [`infra/docker/compose.issue20.yaml`](../../infra/docker/compose.issue20.yaml) — real-boundary investigation and disposable `spectro-issue20` harness, driven by [`scripts/test-issue20-disposable.sh`](../../scripts/test-issue20-disposable.sh).

## Commands

```sh
pnpm --filter @spectro/mcp build
pnpm --filter @spectro/mcp test
pnpm --filter @spectro/mcp verify:package   # local tarball only; no npm publish
pnpm verify
pnpm sdk:verify                              # unchanged four ADR-055 MIT packages
./scripts/test-issue20-disposable.sh         # disposable compose up/migrate/test/down -v
```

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
