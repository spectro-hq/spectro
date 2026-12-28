import { Link, useSearch } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';

import { writeClipboard } from './clipboard.js';
import { ConsoleShell } from './console-shell.js';
import { pickBaseSearch } from './event-query.js';
import { mcpConfigExample } from './mcp-copy.js';

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function eventsCurlExample(input: {
  readonly origin: string;
  readonly projectId: string;
  readonly environment: string;
}): string {
  const url = `${input.origin}/v1/projects/${input.projectId}/events`;
  return [
    "export SPECTRO_API_TOKEN='spk_<secret>'",
    '',
    `curl --get ${shellQuote(url)} \\`,
    '  --header "Authorization: Bearer ${SPECTRO_API_TOKEN}" \\',
    `  --data-urlencode ${shellQuote(`environment=${input.environment}`)} \\`,
    "  --data-urlencode 'from=1700000000000' \\",
    "  --data-urlencode 'to=1700000060000' \\",
    "  --data-urlencode 'limit=50'",
  ].join('\n');
}

const routes = [
  ['GET', '/v1/projects/:projectId/events', 'Bounded event evidence and enriched filters'],
  [
    'GET',
    '/v1/projects/:projectId/events/timeseries',
    'UTC event and session buckets (optional groupBy=type|release)',
  ],
  ['GET', '/v1/projects/:projectId/issues', 'Error groups with lifecycle state'],
  [
    'GET',
    '/v1/projects/:projectId/issues/timeseries',
    'UTC error occurrence, distinct issue, and session buckets',
  ],
  ['GET', '/v1/projects/:projectId/issues/:fingerprint/history', 'Bounded issue lifecycle history'],
  ['GET', '/v1/projects/:projectId/performance', 'Performance groups by metric and page'],
  [
    'GET',
    '/v1/projects/:projectId/performance/timeseries',
    'UTC performance sample, rating, and unit-scoped percentile buckets',
  ],
  ['GET', '/v1/projects/:projectId/network', 'Privacy-bounded network groups'],
  [
    'GET',
    '/v1/projects/:projectId/network/timeseries',
    'UTC request volume, failure rate, and latency percentile buckets',
  ],
  ['GET', '/v1/projects/:projectId/releases', 'Release health from existing signals'],
  [
    'GET',
    '/v1/projects/:projectId/releases/:releaseVersion/artifacts',
    'List eligible source map artifact metadata (no raw map contents)',
  ],
  [
    'POST',
    '/v1/projects/:projectId/releases/:releaseVersion/artifacts/stage',
    'Phase 1 source map staging and v3 validation (releases:write only)',
  ],
  [
    'POST',
    '/v1/projects/:projectId/releases/:releaseVersion/artifacts/:stagingId/finalize',
    'Phase 2 artifact finalization and quota enforcement (releases:write only)',
  ],
  ['GET', '/v1/projects/:projectId/live', 'Best-effort processed-event observation'],
  [
    'GET',
    '/v1/projects/:projectId/usage',
    'Current UTC-month admitted events, canonical bytes, pending reconciliation, and effective limits (requires a telemetry:read token with no environment allowlist restriction)',
  ],
] as const;

const errors = [
  [
    '400 invalid_request / invalid_query',
    'Malformed path, environment, filters, cursor, or time window',
  ],
  [
    '400 invalid_source_map / checksum_mismatch',
    'Invalid Source Map v3 JSON, VLQ, path, debug ID, or SHA-256 checksum',
  ],
  ['401 invalid_token', 'Malformed, unknown, expired, or revoked machine credential'],
  ['403 forbidden', 'Scope, organization, project, or environment is not allowed'],
  ['409 artifact_conflict / quota_exceeded', 'Conflicting artifact identity or quota reached'],
  ['413 artifact_too_large', 'Compressed or decompressed source map exceeded configured limit'],
  ['429 rate_limited', 'Per-token rate limit reached; honor Retry-After'],
  ['503 authorization_unavailable', 'Token authorization cannot be resolved; retry later'],
  [
    '503 query_unavailable / control_plane_unavailable',
    'The requested data or lifecycle history is temporarily unavailable',
  ],
] as const;

export function ApiGuide(): ReactNode {
  const search = useSearch({ from: '/api-guide' });
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [mcpCopied, setMcpCopied] = useState(false);
  const [mcpCopyError, setMcpCopyError] = useState(false);
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const example = eventsCurlExample({
    origin,
    projectId: search.project,
    environment: search.environment,
  });
  const mcpConfig = mcpConfigExample({ origin });

  async function copyMcpConfig(): Promise<void> {
    const ok = await writeClipboard(mcpConfig);
    if (ok) {
      setMcpCopied(true);
      setMcpCopyError(false);
      window.setTimeout(() => setMcpCopied(false), 1_800);
    } else {
      setMcpCopyError(true);
    }
  }

  async function copyExample(): Promise<void> {
    try {
      await navigator.clipboard.writeText(example);
      setCopied(true);
      setCopyError(false);
      window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      setCopyError(true);
    }
  }

  return (
    <ConsoleShell title="API Guide" search={search}>
      <main className="event-workspace schema-workspace api-guide-workspace">
        <header className="schema-page-heading">
          <div>
            <h1>Automate with scoped credentials</h1>
            <p>
              Query implemented telemetry routes with an expiring machine token. Keep credentials in
              your CI secret manager, never in event payloads or URLs.
            </p>
          </div>
          <Link
            className="primary-button"
            to="/settings"
            search={{ ...pickBaseSearch(search), section: 'tokens' }}
          >
            Manage API tokens
          </Link>
        </header>

        <div className="api-guide-layout">
          <section className="settings-key-panel" aria-labelledby="api-authentication-title">
            <div className="settings-section-heading">
              <div>
                <h2 id="api-authentication-title">Authentication and scopes</h2>
                <p>Send the credential only in the Authorization header.</p>
              </div>
            </div>
            <pre className="sdk-snippet">
              <code>Authorization: Bearer spk_&lt;secret&gt;</code>
            </pre>
            <dl className="api-guide-facts">
              <div>
                <dt>telemetry:read</dt>
                <dd>
                  Grants only the implemented read-only routes below, within the token’s project and
                  environment allowlists. It cannot ingest events or change issues.
                </dd>
              </div>
              <div>
                <dt>releases:write</dt>
                <dd>
                  Grants CI two-phase source map staging and finalization under{' '}
                  <code>/v1/projects/:projectId/releases/:releaseVersion/artifacts</code> and
                  read-only artifact metadata listing. Browser write keys and Console cookies are
                  rejected on upload routes, and this scope grants no telemetry reads.
                </dd>
              </div>
            </dl>
            <p className="settings-security-note">
              Any Authorization header on a machine-capable route takes precedence over a Console
              cookie. Browser write keys, human-only organization routes, and issue mutations cannot
              be used as machine Product API credentials.
            </p>
          </section>

          <section className="settings-key-panel" aria-labelledby="api-mcp-title">
            <div className="settings-section-heading">
              <div>
                <h2 id="api-mcp-title">Read-only MCP server</h2>
                <p>
                  Copy a stdio MCP client configuration to run{' '}
                  <code>@spectro/mcp@0.1.0-alpha.1</code> locally with a <code>telemetry:read</code>{' '}
                  token. The server queries only the read-only Product API routes below and never
                  connects directly to databases.
                </p>
              </div>
              <button
                className="secondary-button"
                type="button"
                onClick={() => void copyMcpConfig()}
              >
                {mcpCopied ? 'Copied' : 'Copy MCP config'}
              </button>
            </div>
            {mcpCopyError ? (
              <p className="settings-form-error" role="alert">
                Clipboard access was denied. Select and copy the configuration manually.
              </p>
            ) : null}
            <pre className="sdk-snippet">
              <code>{mcpConfig}</code>
            </pre>
          </section>

          <section className="settings-key-panel" aria-labelledby="api-example-title">
            <div className="settings-section-heading">
              <div>
                <h2 id="api-example-title">Events curl example</h2>
                <p>
                  Populated for {search.project} / {search.environment}. Replace the placeholder
                  with your own secret and use your investigation’s epoch-millisecond window.
                </p>
              </div>
              <button className="secondary-button" type="button" onClick={() => void copyExample()}>
                {copied ? 'Copied' : 'Copy curl'}
              </button>
            </div>
            {copyError ? (
              <p className="settings-form-error" role="alert">
                Clipboard access was denied. Select and copy the example manually.
              </p>
            ) : null}
            <pre className="sdk-snippet">
              <code>{example}</code>
            </pre>
          </section>

          <section className="settings-key-panel" aria-labelledby="api-routes-title">
            <div className="settings-section-heading">
              <div>
                <h2 id="api-routes-title">Implemented machine routes</h2>
                <p>
                  Telemetry reads require telemetry:read; artifact uploads require releases:write.
                </p>
              </div>
            </div>
            <div className="table-scroll">
              <table className="api-route-table">
                <thead>
                  <tr>
                    <th scope="col">Method</th>
                    <th scope="col">Path</th>
                    <th scope="col">Result</th>
                  </tr>
                </thead>
                <tbody>
                  {routes.map(([method, path, description]) => (
                    <tr key={path}>
                      <td>{method}</td>
                      <td>
                        <code>{path}</code>
                      </td>
                      <td>{description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="settings-key-panel" aria-labelledby="api-limits-title">
            <div className="settings-section-heading">
              <div>
                <h2 id="api-limits-title">Bounds and responses</h2>
                <p>Plan pagination and retries around deterministic limits.</p>
              </div>
            </div>
            <ul className="api-guide-list">
              <li>
                Historical list routes require <code>environment</code>, <code>from</code>, and{' '}
                <code>to</code>. The inclusive epoch-millisecond window is capped at 31 days.
              </li>
              <li>
                <code>limit</code> defaults to 50 and cannot exceed 100. Pass the returned opaque{' '}
                <code>nextCursor</code> as <code>cursor</code> for the next page.
              </li>
              <li>
                Live observation uses a maximum five-minute window, bounded pages, and no-store
                responses. It is best-effort, not a lossless stream.
              </li>
              <li>
                Machine tokens are limited to 120 requests per 60 seconds per API process. A 429
                response includes <code>Retry-After</code>.
              </li>
              <li>Tokens expire after 1–365 days and can be revoked independently in Settings.</li>
            </ul>
            <div className="table-scroll">
              <table className="api-route-table">
                <thead>
                  <tr>
                    <th scope="col">Error</th>
                    <th scope="col">Meaning</th>
                  </tr>
                </thead>
                <tbody>
                  {errors.map(([code, description]) => (
                    <tr key={code}>
                      <td>
                        <code>{code}</code>
                      </td>
                      <td>{description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </main>
    </ConsoleShell>
  );
}
