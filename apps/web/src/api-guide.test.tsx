import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { ApiGuide, eventsCurlExample, shellQuote } from './api-guide.js';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children?: ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useSearch: () => ({
    organization: 'org_one',
    project: 'prj_current',
    environment: 'staging',
    range: '24h',
    source: 'live',
  }),
}));

vi.mock('./console-shell.js', () => ({
  ConsoleShell: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

describe('Console API Guide', () => {
  it('documents implemented routes and a project-scoped example without real secrets', () => {
    const markup = renderToStaticMarkup(<ApiGuide />);
    expect(markup).toContain('/v1/projects/prj_current/events');
    expect(markup).toContain('environment=staging');
    expect(markup).toContain('Manage API tokens');
    expect(markup).toContain('/v1/projects/:projectId/releases');
    expect(markup).toContain('/v1/projects/:projectId/live');
    expect(markup).toContain('/v1/projects/:projectId/usage');
    expect(markup).toContain('telemetry:read token with no environment allowlist restriction');
    expect(markup).toContain('120 requests per 60 seconds');
    expect(markup).toContain('/v1/projects/:projectId/releases/:releaseVersion/artifacts/stage');
    expect(markup).toContain(
      '/v1/projects/:projectId/releases/:releaseVersion/artifacts/:stagingId/finalize',
    );
    expect(markup).not.toContain('not active in this version');
    expect(markup).not.toContain('aria-disabled');
    expect(markup).toContain('Local read-only MCP server');
    expect(markup).toContain('Copy MCP config');
    expect(markup).toContain('private and not published');
    expect(markup).toContain('pnpm --filter @spectro/mcp build');
    expect(markup).toContain('&lt;local-spectro-repo&gt;/packages/mcp/dist/src/cli.js');
    expect(markup).not.toContain('npx');
    expect(markup).toContain('&lt;replace-with-telemetry-read-token&gt;');
  });

  it('shell-quotes scoped values instead of allowing command injection', () => {
    const example = eventsCurlExample({
      origin: 'https://console.example',
      projectId: 'prj_current',
      environment: "prod'; printf injected; '",
    });
    expect(example).toContain(shellQuote("environment=prod'; printf injected; '"));
    expect(example).toContain("'environment=prod'\"'\"'; printf injected; '\"'\"''");
    expect(example).not.toContain('Authorization: Bearer spk_');
  });
});
