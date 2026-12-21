# Spectro MCP tool schemas v1

This directory is the machine-readable contract for the private, unpublished `@spectro/mcp` and CLI v1, bundled inside `packages/mcp` so MCP schemas are self-contained for offline clients. It is versioned independently of Event Protocol V1 and is outside the ADR-055 MIT packages; it grants no license.

## Files

- `common.schema.json` (`https://spectro.dev/schemas/mcp/v1/common.schema.json`) — shared definitions: scope, window, budget/tokenizer, truncation state, item bounds, processing/symbolication metadata, bounded evidence context, bounded properties, deep links, lifecycle history record.
- `error.schema.json` — stable error document for CLI stderr and MCP `isError` tool results.
- Inputs:
  - `list_issues.input.schema.json`
  - `get_issue_evidence.input.schema.json`
  - `get_session_timeline.input.schema.json`
  - `get_release_health.input.schema.json`
  - `list_performance_groups.input.schema.json`
  - `list_network_groups.input.schema.json`
- Outputs:
  - `list_issues.output.schema.json`
  - `get_issue_evidence.output.schema.json`
  - `get_session_timeline.output.schema.json`
  - `get_release_health.output.schema.json`
  - `list_performance_groups.output.schema.json`
  - `list_network_groups.output.schema.json`
- `fixtures.json` — valid and invalid schema-validity cases. Semantic rules (window arithmetic, ordering, budget arithmetic, redaction, API behavior) are specified in [`docs/mcp/MCP_CONTRACT_V1.md`](../../../../docs/mcp/MCP_CONTRACT_V1.md) and [`docs/mcp/API_BOUNDARY_V1.md`](../../../../docs/mcp/API_BOUNDARY_V1.md).

## Versioning rules

- All documents are JSON Schema Draft 2020-12. `$id` uses the immutable v1 namespace `https://spectro.dev/schemas/mcp/v1/`; references use absolute `$id` references into the same v1 bundle.
- Tool contract version is `spectro-mcp/v1` (`contractVersion` const in every output/error). It evolves independently of Event Protocol V1 and package release versions.
- Within v1, changes must be backward compatible for existing tools (additive optional output fields or new tool names/schema files only; no removal, rename, tighter output constraints, or semantic redefinition). Breaking changes require a new contract version and schema directory/`$id` namespace with migration docs and review.
- Input schemas are strict (`additionalProperties: false`) and reject token/origin/path/method/header fields. Time-window subtraction is not expressible in standard JSON Schema; `x-spectro-maxWindowMs` is a normative annotation enforced by the validation layer and tested in implementation.
- Output `budget` reports the deterministic `spectro-mcp-tokens/v2` byte-level tokenizer (`ceil(usedBytes / 2)`, splitting UTF-8 bytes into consecutive 2-byte tokens) and UTF-8 byte length of the final compact JSON document containing those values; hard ceilings are 32,768 bytes and 16,000 tokens. MCP responses additionally cap the final JSON-RPC line at 131,072 bytes and 65,536 tokens including text/structuredContent wrapping.
- Tool DTO schemas bound and project Product API evidence; they do not replace Event Protocol V1 schemas. The API validates stored events against the protocol source of truth before returning them.

## Validation expectations

Implementation tests must load every v1 schema, resolve all local `$id` references with Ajv 2020-12, compile each schema, and run `fixtures.json` expecting every `valid: true` case to pass and every `valid: false` case to fail. See [`docs/mcp/TEST_PLAN_V1.md`](../../../../docs/mcp/TEST_PLAN_V1.md).
