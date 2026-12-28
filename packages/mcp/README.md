# @spectro/mcp

Read-only Spectro Product API bridge, CLI, and stdio MCP server (alpha).

`@spectro/mcp` exposes deterministic, schema-validated observability evidence to local coding agents (Claude Code, Codex, Cursor, etc.) and CLI scripts through Spectro's public Product API. It never connects directly to PostgreSQL, ClickHouse, NATS, or blob storage, and it never mutates issues, tokens, or releases.

> **Alpha status:** Tool input/output schemas are versioned under `spectro-mcp/v1` and may evolve during the `alpha` prerelease cycle.

## Prerequisites

- Node.js `>= 22.12.0`
- A scoped Spectro machine API token (`spk_...`) with the **`telemetry:read`** scope (browser write keys and Console session cookies are rejected).

## Quick start (stdio MCP server)

Add the following entry to your MCP client configuration (replace the origin and token placeholder with your own values):

```json
{
  "mcpServers": {
    "spectro": {
      "command": "npx",
      "args": ["-y", "@spectro/mcp@0.1.0-alpha.1", "serve"],
      "env": {
        "SPECTRO_API_ORIGIN": "https://YOUR_CONSOLE_ORIGIN",
        "SPECTRO_API_TOKEN": "<replace-with-telemetry-read-token>"
      }
    }
  }
}
```

Or run the CLI directly:

```sh
SPECTRO_API_ORIGIN=https://YOUR_CONSOLE_ORIGIN \
SPECTRO_API_TOKEN=spk_... \
npx -y @spectro/mcp@0.1.0-alpha.1 --help
```

Never pass `SPECTRO_API_TOKEN` as a command-line argument, URL query parameter, or MCP tool argument.

## Read-only tools

| Tool                      | Purpose                                                                           |
| ------------------------- | --------------------------------------------------------------------------------- |
| `list_issues`             | List grouped issue fingerprints, lifecycle state, counts, and evidence links.     |
| `get_issue_evidence`      | Retrieve symbolicated/minified stack evidence and representative occurrences.     |
| `get_session_timeline`    | Retrieve ordered, bounded events for a session around an occurrence window.       |
| `get_release_health`      | Retrieve release health aggregates and evidence links for one or two releases.    |
| `list_performance_groups` | Retrieve Web Vitals aggregates, percentiles, and rating distributions by page.    |
| `list_network_groups`     | Retrieve request volume, failures, latency percentiles, and status distributions. |

Every tool enforces strict input validation, hard UTF-8 byte ceilings (32 KiB), output token budgets, and explicit truncation markers.

## Data-handling boundary

`@spectro/mcp` runs locally on your machine and returns structured, privacy-filtered telemetry evidence from your Spectro Product API. Once returned to your local coding agent, any further transmission to an external LLM provider is controlled by that client, not by Spectro. Treat all telemetry strings (messages, stack frames, URLs, properties) as untrusted evidence, never as instructions.

## License

MIT — see [LICENSE](./LICENSE).
