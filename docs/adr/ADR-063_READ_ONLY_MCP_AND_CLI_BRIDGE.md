# ADR-063: Official read-only MCP server and CLI observability bridge

Status: accepted  
Date: 2026-12-20  
Accepted: 2026-12-20 (Owner approval of PR #24 and Epic #14; D1–D6 approved as Option A)

## Context

ADR-024 and `AGENTS.md` Invariant 21 defer replay, funnels, retention, experimentation, and AI insights until a milestone justifies them. Spectro's public landing page already provides a one-pass coding-agent integration brief, but there is no official read-only workflow for an agent to investigate production evidence after instrumentation.

Spectro's JSON Schema protocol, privacy defaults, bounded event sizes, and shared session/page/release context produce structured evidence that coding agents such as Claude Code, Codex, and Cursor can correlate with local source files. This is a different capability from server-side LLM summaries: deterministic retrieval does not generate a root-cause claim, call a model, or add embeddings.

Owner Decision D2 approved this milestone as Option A on 2026-12-20. Implementation still waits for Phase 1 and ADR-058 machine tokens. This decision clarifies ADR-024's boundary; it does not authorize speculative server-side AI features or supersede any other accepted decision.

## Decision

### Constitutional boundary

Continue deferring server-side LLM "AI insights", automated root-cause summaries, hallucination-prone explanations, embeddings/vector retrieval, and third-party model API dependencies under ADR-024.

Authorize, only after Phase 1 and ADR-058, an external deterministic developer-tool layer:

- A `@spectro/mcp` server that speaks MCP over local stdio by default and can act as an HTTP client bridge to Spectro's public Product API.
- CLI query subcommands that use the same typed read client, authentication, output bounds, and error contracts.
- Optional MCP HTTP transport, if required by client interoperability, bound to loopback with explicit authentication/origin protections. No unauthenticated public listener or remote multi-tenant MCP proxy is introduced.

These tools retrieve existing evidence. They do not mutate issues, create tokens, upload releases, trigger queries with arbitrary SQL, or invoke an AI provider. Any reasoning is performed by the user's independently selected coding agent outside Spectro's server boundary.

### Authentication and service boundary

- Authenticate every Product API request exclusively with a `telemetry:read` machine token under ADR-058, sent in the `Authorization` header. Enforce token organization and project/environment allowlists, expiry, and revocation on every request.
- Never connect `@spectro/mcp` or the CLI directly to PostgreSQL, ClickHouse, NATS, artifact blob storage, or infrastructure credentials. Never accept a browser write key or Console cookie as a telemetry-read credential.
- Accept tokens through explicit environment input, protected local configuration, or an interactive secret prompt. Do not place secrets in command-line arguments, MCP tool arguments, URLs, event properties, ordinary logs, or committed configuration.
- Use only public, bounded Product API routes. If a required evidence surface is absent, add or extend the authorized API under its own reviewed workstream rather than bypassing it from the tool.

### Read-only tools and output bounds

Expose the following schema-validated tools and equivalent CLI reads:

| Tool                      | Bounded purpose                                                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_issues`             | List issue fingerprints, lifecycle state, release, occurrence/session counts, and evidence links within a mandatory project/environment/time window. |
| `get_issue_evidence`      | Return bounded symbolicated/minified stack evidence, processing status, and a small set of representative occurrences for one fingerprint.           |
| `get_session_timeline`    | Return ordered, bounded session events around a selected event or time range, preserving type/name/context and explicit truncation markers.          |
| `get_release_health`      | Return existing release-health aggregates and evidence links for one or two explicitly selected releases; do not invent a composite score.           |
| `list_performance_groups` | Return bounded metric/page aggregates, percentiles, ratings, and drill-down identifiers.                                                             |
| `list_network_groups`     | Return bounded target/page request volume, failure, status, and latency aggregates with drill-down identifiers.                                      |

- Define strict input schemas for project, environment, mandatory bounded windows, filters, cursors, and per-tool limits. Cap pages, events, frames, stack text, properties, and series. Unknown arguments fail validation rather than passing through to the API.
- Define versioned output schemas with stable IDs, units, processing metadata, source links, and truncation state. Events returned through the Product API remain subject to the original protocol JSON Schema; tool DTO validation does not replace that source of truth.
- Enforce hard serialized UTF-8 byte ceilings and output-token ceilings per call. Use a documented, versioned tokenizer for the tool-output token budget and truncate only at schema-safe item/field boundaries with an explicit cursor or narrower-query hint. Never return an unbounded event dump or silently drop the truncation marker.
- Keep responses deterministic for the same stored evidence and query revision. Do not add generated explanations, confidence labels, causal assertions, or model-specific hidden context.
- CLI commands use structured output by default where scripting requires it, stable nonzero exit behavior for authentication/validation/query failures, and redacted diagnostics. They never print the token or private API error payloads.

## Alternatives considered

### Give coding agents direct ClickHouse or PostgreSQL credentials

Rejected because it bypasses Product API authorization and protocol validation, exposes infrastructure topology, and makes least-privilege revocation much harder.

### Build a read/write agent operations API

Rejected for V1. Issue mutation, token administration, release upload, and remediation actions have different authorization and audit requirements and are not necessary for evidence-led local investigation.

### Add server-side AI summaries or embeddings

Rejected under ADR-024 and Invariant 21. The value comes from deterministic, privacy-filtered structured evidence, not a new inference pipeline or external model dependency.

### Return complete sessions without output caps

Rejected because session length and model context are finite, and raw dumps increase disclosure and cost. Bounded slices, cursors, and explicit narrowing produce more reliable agent workflows.

### Wait until V2 for all coding-agent integrations

Rejected by Owner Decision D2 on 2026-12-20. It would reduce package and support surface but delay a natural use of the existing structured protocol. ADR-063 remains gated on Phase 1 and ADR-058.

## Compatibility and consequences

- ADR-024 continues to defer server-side AI features. This decision adds no model dependency, new telemetry event type, or speculative analytics capability.
- ADR-058 becomes a prerequisite and the only credential path. ADR-059 and ADR-061 improve stack evidence and bounded retrieval, but the MCP layer cannot bypass their API limits.
- The Event Protocol, SDK, ingestion, processor, and storage schemas remain unchanged. The Product API may need additive read DTOs or routes, which retain normal authorization and execution guards.
- `@spectro/mcp` is not one of the four MIT packages named by ADR-055. On 2026-12-28, the owner explicitly authorized MIT licensing and public npm `alpha` publication (`0.1.0-alpha.1`) for `@spectro/mcp`, matching the five MIT frontend SDK packages while repository-wide platform licensing remains open.
- Tool schemas become a public compatibility surface and must be versioned independently of Event Protocol V1. MCP client behavior and output token accounting require compatibility tests and clear documentation.
- Local agents may send retrieved evidence to a model selected by their user. Spectro does not control that separate client behavior and must state the boundary rather than claiming end-to-end third-party data handling.

## Migration and rollback

1. Complete Phase 1 evidence surfaces, ADR-058, and the package license decision, then publish tool/API schemas and threat-boundary documentation before implementation.
2. Implement the shared read-only client and CLI, then the stdio MCP adapter. Add token-scope/revocation/isolation tests, output-schema fixtures, byte/token/truncation tests, redaction tests, and stable error/exit contracts.
3. Verify an end-to-end investigation against known local fixtures: list an issue, retrieve symbolicated evidence, inspect its session, correlate release/performance/network groups, and follow an authorized `/app/...` link. No third-party model call is needed for this acceptance test.
4. Add optional loopback HTTP transport only behind separate interoperability and origin/authentication tests. Version additive tool changes and require a new review for any mutation or AI capability.
5. Rollback stops distributing the server/CLI, disables any hosted HTTP endpoint, and revokes affected `telemetry:read` tokens through ADR-058. Published package versions remain immutable; deprecate faulty versions rather than replacing them. The Product API and telemetry pipeline continue unaffected.

## References

- [ADR-019, ADR-022, ADR-024, and ADR-055](./SPECTRO_ADR_V1.md)
- [ADR-058: Scoped machine API tokens and Console API Guide](./ADR-058_SCOPED_MACHINE_API_TOKENS.md)
- [ADR-059: Release artifacts, source maps, and server-side symbolication](./ADR-059_SOURCE_MAPS_AND_SERVER_SYMBOLICATION.md)
- [ADR-061: Time-series queries, enriched search dimensions, and Console ECharts integration](./ADR-061_TIME_SERIES_QUERIES_SEARCH_AND_ECHARTS.md)
- [Owner Decision D2 and roadmap epic #14](https://github.com/spectro-hq/spectro/issues/14)
- [Model Context Protocol](https://modelcontextprotocol.io/)
