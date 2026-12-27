// @vitest-environment happy-dom
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockChart = {
  on: vi.fn<(event: string, handler: (params: unknown) => void) => void>(),
  setOption: vi.fn<(option: unknown, opts?: unknown) => void>(),
  dispatchAction: vi.fn<(payload: unknown) => void>(),
  resize: vi.fn<() => void>(),
  dispose: vi.fn<() => void>(),
};

vi.mock('./echarts-core.js', () => ({
  init: vi.fn<() => typeof mockChart>(() => mockChart),
  readChartThemeColors: () => ({
    ink: '#24252b',
    muted: '#61616c',
    faint: '#73737f',
    hairline: '#e2e2e7',
    border: '#c9c9d2',
    surface: '#ffffff',
    violet: '#5850df',
    cyan: '#12a8c4',
    good: '#087f5b',
    danger: '#a52b3a',
    page: '#627894',
    telemetry: '#52647d',
  }),
}));

import { buildEventQueryUrl, parseExplorerSearch } from './event-query.js';
import { buildIssueQueryUrl, parseIssueSearch } from './issue-query.js';
import { buildNetworkQueryUrl, parseNetworkSearch } from './network-query.js';
import { buildPerformanceQueryUrl, parsePerformanceSearch } from './performance-query.js';
import {
  buildEventsTimeseriesUrl,
  parseCustomWindowSearch,
  parseEnrichedFilterSearch,
  resolveQueryWindow,
} from './timeseries-query.js';
import {
  buildTrendChartOption,
  escapeTooltipHtml,
  extractBrushRange,
  TrendChartCanvas,
} from './trend-chart-canvas.js';
import { TrendChartPanel } from './trend-chart-panel.js';

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx|js|jsx)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

afterEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ECharts tree-shaking static guard', () => {
  it('never imports the root echarts package anywhere in apps/web/src', () => {
    const srcDir = resolve(process.cwd(), 'src');
    const files = collectSourceFiles(srcDir);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
      const content = readFileSync(file, 'utf8');
      expect(content, `Root echarts import detected in ${file}`).not.toMatch(
        /from\s+['"]echarts['"]/,
      );
      expect(content, `Dynamic root echarts import detected in ${file}`).not.toMatch(
        /import\(\s*['"]echarts['"]\s*\)/,
      );
    }
  });
});

describe('Trend chart option, brush mapping, and lifecycle', () => {
  const colors = {
    ink: '#24252b',
    muted: '#61616c',
    faint: '#73737f',
    hairline: '#e2e2e7',
    border: '#c9c9d2',
    surface: '#ffffff',
    violet: '#5850df',
    cyan: '#12a8c4',
    good: '#087f5b',
    danger: '#a52b3a',
    page: '#627894',
    telemetry: '#52647d',
  };

  it('disables animation under reduced motion and keeps null percentiles disconnected', () => {
    const option = buildTrendChartOption({
      interval: '5m',
      timestamps: [Date.UTC(2026, 11, 1, 10, 0), Date.UTC(2026, 11, 1, 10, 5)],
      series: [
        {
          id: 'p75',
          name: 'P75 (ms)',
          type: 'line',
          data: [1200, null],
          unit: 'ms',
          tone: 'primary',
        },
      ],
      colors,
      reducedMotion: true,
    });
    expect(option.animation).toBe(false);
    const lineSeries = (option.series as { connectNulls: boolean }[])[0];
    expect(lineSeries?.connectNulls).toBe(false);

    const tooltip = option.tooltip as { formatter: (params: unknown) => string };
    expect(
      tooltip.formatter([{ dataIndex: 1, seriesIndex: 0, seriesName: 'P75 (ms)', value: null }]),
    ).toContain('No samples');
  });

  it('escapes untrusted release series names and rejects unsafe tooltip color values (XSS regression)', () => {
    const payload = '<img src=x onerror=alert(1)>';
    expect(escapeTooltipHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
    const option = buildTrendChartOption({
      interval: '5m',
      timestamps: [Date.UTC(2026, 11, 1, 10, 0)],
      series: [
        {
          id: payload,
          name: payload,
          type: 'line',
          data: [3],
          unit: 'errors',
        },
      ],
      colors,
      reducedMotion: true,
    });
    const tooltip = option.tooltip as { formatter: (params: unknown) => string };
    const html = tooltip.formatter([
      {
        dataIndex: 0,
        seriesIndex: 0,
        seriesName: payload,
        value: 3,
        color: 'red;background-image:url(javascript:alert(1))',
        marker: '<script>alert(1)</script>',
      },
    ]);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain(`background-color:${colors.page}`);

    const parsed = document.createElement('div');
    parsed.innerHTML = html;
    expect(parsed.querySelector('img')).toBeNull();
    expect(parsed.querySelector('script')).toBeNull();
    expect(parsed.textContent).toContain(payload);
  });

  it('maps brushEnd coordRange indices to UTC epoch bounds', () => {
    const t0 = Date.UTC(2026, 11, 1, 10, 0);
    const t1 = t0 + 5 * 60_000;
    const t2 = t0 + 10 * 60_000;
    expect(extractBrushRange({ areas: [{ coordRange: [0, 1] }] }, [t0, t1, t2], '5m')).toEqual({
      from: t0,
      to: t2 - 1,
    });
    expect(extractBrushRange({ areas: [] }, [t0, t1, t2], '5m')).toBeUndefined();
  });

  it('disposes chart, disconnects ResizeObserver, and removes media listener on unmount', async () => {
    const disconnect = vi.fn<() => void>();
    const observe = vi.fn<() => void>();
    const originalResizeObserver = globalThis.ResizeObserver;
    const removeEventListener = vi.fn<() => void>();
    const originalMatchMedia = window.matchMedia;

    globalThis.ResizeObserver = class {
      observe = observe;
      unobserve = vi.fn<() => void>();
      disconnect = disconnect;
    } as unknown as typeof ResizeObserver;
    window.matchMedia = vi.fn<(query: string) => MediaQueryList>(() => ({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addEventListener: vi.fn<() => void>(),
      removeEventListener,
      addListener: vi.fn<() => void>(),
      removeListener: vi.fn<() => void>(),
      dispatchEvent: vi.fn<() => boolean>(() => false),
    }));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <TrendChartCanvas
            ariaLabel="Test trend"
            interval="5m"
            timestamps={[Date.UTC(2026, 11, 1, 10, 0)]}
            series={[{ id: 's1', name: 'Events', type: 'bar', data: [4] }]}
          />,
        );
      });

      expect(mockChart.setOption).toHaveBeenCalledWith(
        expect.objectContaining({ animation: false }),
        { notMerge: true },
      );
      expect(observe).toHaveBeenCalled();

      await act(async () => {
        root.unmount();
      });

      expect(disconnect).toHaveBeenCalled();
      expect(mockChart.dispose).toHaveBeenCalled();
      expect(removeEventListener).toHaveBeenCalled();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      window.matchMedia = originalMatchMedia;
    }
  });

  it('renders accessible fallback table, keyboard zoom controls, and custom window reset', async () => {
    const t0 = Date.UTC(2026, 11, 1, 10, 0);
    const t1 = t0 + 5 * 60_000;
    const onSelectRange = vi.fn<(fromMs: number, toMs: number) => void>();
    const onResetWindow = vi.fn<() => void>();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <TrendChartPanel
          title="LCP trend"
          summary="Sample summary"
          ariaLabel="LCP chart"
          interval="5m"
          timestamps={[t0, t1]}
          series={[{ id: 'p75', name: 'P75', type: 'line', data: [1200, null], unit: 'ms' }]}
          tableColumns={[
            {
              key: 'p75',
              label: 'P75 (ms)',
              format: (index) => (index === 0 ? '1200 ms' : 'No samples'),
            },
          ]}
          isCustomWindow={true}
          onSelectRange={onSelectRange}
          onResetWindow={onResetWindow}
        />,
      );
    });

    expect(container.textContent).toContain('No samples');
    const resetButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Reset custom window'),
    );
    expect(resetButton).toBeDefined();
    await act(async () => {
      resetButton?.click();
    });
    expect(onResetWindow).toHaveBeenCalledTimes(1);

    const applyButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Apply window'),
    );
    expect(applyButton).toBeDefined();
    await act(async () => {
      applyButton?.click();
    });
    expect(onSelectRange).toHaveBeenCalledWith(t0, t1 + 5 * 60_000 - 1);

    await act(async () => {
      root.unmount();
    });
  });
});

describe('URL search-state parsers and query builders for enriched filters and custom windows', () => {
  it('round-trips custom from/to and enriched filters across explorers', () => {
    const from = Date.UTC(2026, 11, 1, 10, 0);
    const to = from + 30 * 60_000;

    expect(parseCustomWindowSearch({ from: String(from), to: String(to) })).toEqual({ from, to });
    expect(parseCustomWindowSearch({ from: String(to), to: String(from) })).toEqual({});

    const window = resolveQueryWindow({
      custom: { from, to },
      presetMs: 60 * 60_000,
      presetLabel: 'Last hour',
      anchor: to + 1_000,
    });
    expect(window.isCustom).toBe(true);
    expect(window.from).toBe(from);
    expect(window.to).toBe(to);

    expect(
      parseEnrichedFilterSearch(
        { type: 'custom', query: 'should-drop', tagKey: 'region', tagValue: 'us' },
        { requireErrorOrInteraction: true },
      ),
    ).toEqual({ tagKey: 'region', tagValue: 'us' });

    const eventSearch = parseExplorerSearch({
      project: 'prj_checkout',
      environment: 'production',
      type: 'error',
      query: 'timeout',
      userId: 'usr_1',
      browserName: 'Chrome',
      deviceType: 'desktop',
      tagKey: 'env',
      tagValue: '',
      from: String(from),
      to: String(to),
    });
    expect(eventSearch.query).toBe('timeout');
    expect(eventSearch.tagValue).toBe('');
    expect(eventSearch.from).toBe(from);

    const eventUrl = buildEventQueryUrl({
      projectId: 'prj_checkout',
      environment: 'production',
      from,
      to,
      type: 'error',
      query: 'timeout',
      tagKey: 'env',
      tagValue: '',
      deviceType: 'desktop',
    });
    expect(eventUrl).toContain('tagKey=env');
    expect(eventUrl).toContain('tagValue=');
    expect(eventUrl).toContain('query=timeout');

    const issueSearch = parseIssueSearch({
      project: 'prj_checkout',
      environment: 'production',
      query: 'card',
      osName: 'iOS',
    });
    expect(
      buildIssueQueryUrl({
        projectId: 'prj_checkout',
        environment: issueSearch.environment,
        from,
        to,
        ...(issueSearch.query ? { query: issueSearch.query } : {}),
        ...(issueSearch.osName ? { osName: issueSearch.osName } : {}),
      }),
    ).toContain('query=card');

    const perfSearch = parsePerformanceSearch({
      project: 'prj_checkout',
      environment: 'production',
      metric: 'lcp',
      browserName: 'Firefox',
    });
    expect(
      buildPerformanceQueryUrl({
        projectId: 'prj_checkout',
        environment: perfSearch.environment,
        from,
        to,
        ...(perfSearch.metric ? { metric: perfSearch.metric } : {}),
        ...(perfSearch.browserName ? { browserName: perfSearch.browserName } : {}),
      }),
    ).toContain('browserName=Firefox');

    const netSearch = parseNetworkSearch({
      project: 'prj_checkout',
      environment: 'production',
      traceId: 'trace_abc',
    });
    expect(
      buildNetworkQueryUrl({
        projectId: 'prj_checkout',
        environment: netSearch.environment,
        from,
        to,
        ...(netSearch.traceId ? { traceId: netSearch.traceId } : {}),
      }),
    ).toContain('traceId=trace_abc');

    expect(
      buildEventsTimeseriesUrl({
        projectId: 'prj_checkout',
        environment: 'production',
        from,
        to,
        type: 'error',
        groupBy: 'release',
        browserName: 'Chrome',
      }),
    ).toContain('/events/timeseries?');
  });

  it.each([
    ['/issues?source=illustrative', /^49 error occurrences\b/u],
    ['/performance?source=illustrative', /Sample rating breakdown/u],
    ['/network?source=illustrative', /Requests, failures, and P75/u],
    ['/releases?source=illustrative', /Top 3 releases by error volume/u],
  ] as const)(
    'populates illustrative trend panel on initial mount for %s without stale empty closures',
    async (entry, expectedSubtitle) => {
      vi.stubEnv('PROD', false);
      const [
        { QueryClient, QueryClientProvider },
        { createMemoryHistory, RouterProvider },
        { createConsoleRouter },
      ] = await Promise.all([
        import('@tanstack/react-query'),
        import('@tanstack/react-router'),
        import('./console-app.js'),
      ]);

      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const router = createConsoleRouter({
        history: createMemoryHistory({ initialEntries: [entry] }),
        isServer: false,
      });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            <QueryClientProvider client={queryClient}>
              <RouterProvider router={router} />
            </QueryClientProvider>,
          );
        });

        await vi.waitFor(
          async () => {
            await act(async () => {
              await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
            });
            const panel = container.querySelector('.trend-panel');
            expect(panel).not.toBeNull();
            const subtitle = panel?.querySelector('p')?.textContent?.trim() ?? '';
            expect(subtitle).not.toMatch(/^0 error occurrences\b/u);
            expect(subtitle).toMatch(expectedSubtitle);
            const numericCells = Array.from(panel?.querySelectorAll('.trend-table tbody td') ?? [])
              .map((cell) => Number(cell.textContent?.trim().replace(/,/gu, '') ?? ''))
              .filter((value) => Number.isFinite(value));
            expect(numericCells.some((value) => value > 0)).toBe(true);
          },
          { timeout: 4000, interval: 25 },
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
        container.remove();
        queryClient.clear();
        vi.unstubAllEnvs();
        delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
      }
    },
  );

  it('updates illustrative issues trend when lifecycle status filter changes without remounting', async () => {
    vi.stubEnv('PROD', false);
    const [
      { QueryClient, QueryClientProvider },
      { createMemoryHistory, RouterProvider },
      { createConsoleRouter },
    ] = await Promise.all([
      import('@tanstack/react-query'),
      import('@tanstack/react-router'),
      import('./console-app.js'),
    ]);

    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const router = createConsoleRouter({
      history: createMemoryHistory({ initialEntries: ['/issues?source=illustrative'] }),
      isServer: false,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        );
      });

      await vi.waitFor(
        async () => {
          await act(async () => {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
          });
          const subtitle = container.querySelector('.trend-panel p')?.textContent?.trim() ?? '';
          expect(subtitle).toMatch(/^49 error occurrences\b/u);
        },
        { timeout: 4000, interval: 25 },
      );

      // Navigate status filter to resolved without remounting (ResourceError is resolved with 7 occurrences).
      await act(async () => {
        await router.navigate({
          to: '/issues',
          search: parseIssueSearch({ source: 'illustrative', status: 'resolved' }),
        });
      });

      await vi.waitFor(
        async () => {
          await act(async () => {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
          });
          const subtitle = container.querySelector('.trend-panel p')?.textContent?.trim() ?? '';
          expect(subtitle).toMatch(/^7 error occurrences\b/u);
        },
        { timeout: 4000, interval: 25 },
      );

      // Narrow to TypeError + resolved (0 matching illustrative issues).
      await act(async () => {
        await router.navigate({
          to: '/issues',
          search: parseIssueSearch({
            source: 'illustrative',
            query: 'TypeError',
            status: 'resolved',
          }),
        });
      });

      await vi.waitFor(
        async () => {
          await act(async () => {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
          });
          const panel = container.querySelector('.trend-panel');
          const subtitle = panel?.querySelector('p')?.textContent?.trim() ?? '';
          expect(subtitle).toMatch(/^0 error occurrences\b/u);
          expect(panel?.querySelector('[role="alert"]')).toBeNull();
          const rows = Array.from(panel?.querySelectorAll('.trend-table tbody tr') ?? []);
          expect(rows.length).toBeGreaterThan(0);
          const occurrenceSum = rows.reduce((sum, row) => {
            const firstMetric = Number(row.querySelector('td')?.textContent?.trim() ?? Number.NaN);
            return sum + firstMetric;
          }, 0);
          expect(occurrenceSum).toBe(0);
        },
        { timeout: 4000, interval: 25 },
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      queryClient.clear();
      vi.unstubAllEnvs();
      delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    }
  });
});
