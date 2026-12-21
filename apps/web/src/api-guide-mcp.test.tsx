// @vitest-environment happy-dom
import type { ReactNode } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiGuide } from './api-guide.js';
import { writeClipboard } from './clipboard.js';
import { mcpConfigExample } from './mcp-copy.js';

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
vi.mock('./clipboard.js', () => ({
  writeClipboard: vi.fn<(value: string) => Promise<boolean>>(),
}));

const roots: { root: Root; container: HTMLElement }[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async ({ root, container }) => {
      await act(async () => root.unmount());
      container.remove();
    }),
  );
});

async function mountGuide(): Promise<HTMLElement> {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ApiGuide />));
  roots.push({ root, container });
  return container;
}

describe('API Guide local MCP config entry', () => {
  it('is always usable locally with a built-path placeholder and copies the exact config', async () => {
    vi.mocked(writeClipboard).mockResolvedValue(true);
    const container = await mountGuide();
    expect(container.textContent).toContain('Local read-only MCP server');
    expect(container.textContent).toContain('private and not published');
    expect(container.textContent).toContain('pnpm --filter @spectro/mcp build');
    expect(container.textContent).toContain('<local-spectro-repo>/packages/mcp/dist/src/cli.js');
    expect(container.textContent).not.toContain('npx');
    const button = [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === 'Copy MCP config',
    );
    expect(button).toBeDefined();
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith(
      mcpConfigExample({ origin: window.location.origin }),
    );
    const copied = vi.mocked(writeClipboard).mock.calls[0]?.[0] ?? '';
    const parsed = JSON.parse(copied) as {
      mcpServers: { spectro: { command: string; args: string[]; env: Record<string, string> } };
    };
    expect(parsed.mcpServers.spectro.command).toBe('node');
    expect(parsed.mcpServers.spectro.args).toEqual([
      '<local-spectro-repo>/packages/mcp/dist/src/cli.js',
      'serve',
    ]);
    expect(parsed.mcpServers.spectro.env.SPECTRO_API_ORIGIN).toBe(window.location.origin);
    expect(parsed.mcpServers.spectro.env.SPECTRO_API_TOKEN).toBe(
      '<replace-with-telemetry-read-token>',
    );
    expect(button?.textContent).toBe('Copied');
  });

  it('shows a denied-clipboard error without printing secrets', async () => {
    vi.mocked(writeClipboard).mockResolvedValue(false);
    const container = await mountGuide();
    const button = [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent === 'Copy MCP config',
    );
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Clipboard access was denied',
    );
    expect(container.textContent).not.toMatch(/spk_[A-Za-z0-9_-]{43}/u);
  });
});
