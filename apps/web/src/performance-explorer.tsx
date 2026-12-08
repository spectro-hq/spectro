import { ConsoleShell } from './console-shell.js';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import {
  CommittedInput,
  ExplorerCommandDeck,
  IllustrativeBanner,
  LocalConnectionPanel,
  relativeTime,
  useExplorerConnection,
} from './console-shared.js';
import { pickBaseSearch, TIME_RANGES } from './event-query.js';
import { createIllustrativePerformance } from './illustrative-performance.js';
import {
  fetchPerformancePage,
  performanceMetricSchema,
  type PerformanceGroup,
  type PerformancePage,
  type PerformanceSearch,
} from './performance-query.js';
import { SpectroIcon } from './spectro-icons.js';

function formatMetricValue(value: number, unit: 'ms' | 'score'): string {
  if (unit === 'score') return value.toFixed(2);
  return `${Math.round(value).toLocaleString()} ms`;
}

function metricEventName(metric: PerformanceGroup['metric']): string {
  if (metric === 'long_task') return 'long_task';
  if (metric === 'navigation') return 'navigation_timing';
  if (metric === 'resource_timing') return 'resource_request';
  return `web_vital_${metric}`;
}

function performanceGroupKey(group: PerformanceGroup): string {
  return `${group.metric}:${group.pagePath ?? ''}`;
}

export function PerformanceExplorer() {
  const search = useSearch({ from: '/performance' });
  const navigate = useNavigate({ from: '/performance' });
  const [selectedKey, setSelectedKey] = useState<string>();
  const range = TIME_RANGES[search.range];

  const updateSearch = (patch: Partial<PerformanceSearch>): void => {
    void navigate({ search: (previous) => ({ ...previous, ...patch }) });
  };
  const {
    token,
    tokenDraft,
    setTokenDraft,
    connectionOpen,
    setConnectionOpen,
    credentialVersion,
    queryAnchor,
    refresh,
    connect,
  } = useExplorerConnection({
    source: search.source,
    onConnect: () => updateSearch({ source: 'live' }),
  });

  const performanceQuery = useInfiniteQuery({
    queryKey: [
      'performance',
      search.project,
      search.environment,
      search.range,
      search.source,
      search.metric,
      search.pagePath,
      search.release,
      queryAnchor,
      credentialVersion,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (search.source === 'illustrative') {
        return createIllustrativePerformance(queryAnchor, search) satisfies PerformancePage;
      }
      return fetchPerformancePage({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryAnchor - range.milliseconds,
          to: queryAnchor,
          limit: 50,
          ...(search.metric ? { metric: search.metric } : {}),
          ...(search.pagePath ? { pagePath: search.pagePath } : {}),
          ...(search.release ? { release: search.release } : {}),
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        token,
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const groups = useMemo(
    () => performanceQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [performanceQuery.data],
  );
  const selected = groups.find((group) => performanceGroupKey(group) === selectedKey) ?? groups[0];
  const totalSamples = groups.reduce((total, group) => total + group.sampleCount, 0);
  const totalPoor = groups.reduce((total, group) => total + group.poorCount, 0);
  const groupSessions = groups.reduce((total, group) => total + group.affectedSessionCount, 0);
  const baseSearch = pickBaseSearch(search);

  return (
    <ConsoleShell title="Performance" search={search}>
      <main className="event-workspace performance-workspace performance-metrics-workspace">
        <ExplorerCommandDeck
          titleId="performance-title"
          title="Performance"
          subtitle="Field metrics grouped by page"
          idPrefix="performance"
          project={search.project}
          environment={search.environment}
          range={search.range}
          refreshLabel="Refresh performance"
          token={token}
          onProjectCommit={(project) => updateSearch({ project })}
          onEnvironmentCommit={(environment) => updateSearch({ environment })}
          onRangeChange={(nextRange) => updateSearch({ range: nextRange })}
          onRefresh={refresh}
          onToggleConnection={() => setConnectionOpen((value) => !value)}
        />
        <LocalConnectionPanel
          titleId="performance-connection-title"
          open={connectionOpen}
          token={token}
          tokenDraft={tokenDraft}
          onTokenDraftChange={setTokenDraft}
          onSubmit={connect}
        />
        <IllustrativeBanner
          source={search.source}
          message="These aggregates demonstrate performance investigation, not production telemetry."
          onConnectClick={() => setConnectionOpen(true)}
        />

        <section className="performance-summary" aria-label="Loaded performance summary">
          <div>
            <strong>{groups.length}</strong>
            <span>metric groups</span>
          </div>
          <div>
            <strong>{totalSamples}</strong>
            <span>samples</span>
          </div>
          <div>
            <strong>{groupSessions}</strong>
            <span>sessions across groups</span>
          </div>
          <div>
            <strong>{totalPoor}</strong>
            <span>poor ratings</span>
          </div>
          <p>Counts describe loaded groups in the selected {range.label.toLowerCase()} window.</p>
        </section>

        <section className="performance-filters" aria-label="Performance filters">
          <label className="release-filter">
            <span>Metric</span>
            <select
              aria-label="Performance metric"
              value={search.metric ?? ''}
              onChange={(event) => {
                const result = performanceMetricSchema.safeParse(event.currentTarget.value);
                updateSearch({ metric: result.success ? result.data : undefined });
              }}
            >
              <option value="">All metrics</option>
              {performanceMetricSchema.options.map((metric) => (
                <option key={metric} value={metric}>
                  {metric.toUpperCase()}
                </option>
              ))}
            </select>
          </label>
          <label className="search-field" htmlFor="performance-page-filter">
            <SpectroIcon name="search" />
            <CommittedInput
              ariaLabel="Exact page path"
              id="performance-page-filter"
              key={`performance-page-${search.pagePath ?? ''}`}
              placeholder="Exact page path"
              value={search.pagePath ?? ''}
              validate={(value) => value.length <= 2_048}
              onCommit={(pagePath) => updateSearch({ pagePath: pagePath || undefined })}
            />
          </label>
          <label className="release-filter" htmlFor="performance-release-filter">
            <span>Release</span>
            <CommittedInput
              ariaLabel="Release"
              id="performance-release-filter"
              key={`performance-release-${search.release ?? ''}`}
              placeholder="All releases"
              value={search.release ?? ''}
              validate={(value) => value.length <= 128}
              onCommit={(release) => updateSearch({ release: release || undefined })}
            />
          </label>
          <button
            className="clear-button"
            type="button"
            onClick={() =>
              updateSearch({ metric: undefined, pagePath: undefined, release: undefined })
            }
          >
            Clear
          </button>
        </section>

        <div className="performance-bench">
          <section className="performance-ledger" aria-labelledby="performance-groups-title">
            <header className="panel-heading">
              <div>
                <h2 id="performance-groups-title">Metric groups</h2>
                <span>Most recently observed</span>
              </div>
              <output>{groups.length} loaded</output>
            </header>
            {performanceQuery.isLoading ? (
              <output className="ledger-state loading-state">
                <span className="loading-line" />
                <span className="loading-line" />
                <p>Aggregating field performance…</p>
              </output>
            ) : performanceQuery.error ? (
              <div className="ledger-state error-state" role="alert">
                <strong>Performance could not be loaded.</strong>
                <p>{performanceQuery.error.message} Check the local API and token, then retry.</p>
              </div>
            ) : groups.length === 0 ? (
              <div className="ledger-state empty-state">
                <SpectroIcon name="performance" size={26} />
                <strong>No performance groups match this view.</strong>
                <p>Clear a filter or widen the selected time range.</p>
              </div>
            ) : (
              <div className="performance-rows">
                {groups.map((group) => {
                  const key = performanceGroupKey(group);
                  const active = key === performanceGroupKey(selected ?? group);
                  const rated = group.goodCount + group.needsImprovementCount + group.poorCount;
                  const poorShare = rated === 0 ? 0 : (group.poorCount / rated) * 100;
                  return (
                    <button
                      className={`performance-row ${active ? 'selected' : ''}`}
                      key={key}
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => setSelectedKey(key)}
                    >
                      <span className="metric-badge">{group.metric.toUpperCase()}</span>
                      <span className="metric-copy">
                        <strong>{group.pagePath ?? 'Page unavailable'}</strong>
                        <small>{group.latestRelease ?? 'Release unavailable'}</small>
                      </span>
                      <span className="metric-value">
                        <strong>{formatMetricValue(group.p75, group.unit)}</strong>
                        <small>P75</small>
                      </span>
                      <span className="metric-health">
                        <strong>{poorShare.toFixed(0)}%</strong>
                        <small>poor</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {selected ? (
            <aside className="performance-detail" aria-labelledby="selected-performance-title">
              <header>
                <span className="metric-badge">{selected.metric.toUpperCase()}</span>
                <div>
                  <h2 id="selected-performance-title">{selected.pagePath ?? 'Page unavailable'}</h2>
                  <p>{selected.latestRelease ?? 'Release unavailable'}</p>
                </div>
              </header>
              <dl className="performance-readout">
                <div>
                  <dt>Average</dt>
                  <dd>{formatMetricValue(selected.average, selected.unit)}</dd>
                </div>
                <div>
                  <dt>P75</dt>
                  <dd>{formatMetricValue(selected.p75, selected.unit)}</dd>
                </div>
                <div>
                  <dt>P95</dt>
                  <dd>{formatMetricValue(selected.p95, selected.unit)}</dd>
                </div>
                <div>
                  <dt>Samples</dt>
                  <dd>{selected.sampleCount}</dd>
                </div>
                <div>
                  <dt>Sessions</dt>
                  <dd>{selected.affectedSessionCount}</dd>
                </div>
                <div>
                  <dt>Last seen</dt>
                  <dd>{relativeTime(selected.lastSeen, queryAnchor)}</dd>
                </div>
              </dl>
              <section className="rating-distribution" aria-label="Captured rating distribution">
                <div>
                  <span>Good</span>
                  <strong>{selected.goodCount}</strong>
                </div>
                <div>
                  <span>Needs improvement</span>
                  <strong>{selected.needsImprovementCount}</strong>
                </div>
                <div>
                  <span>Poor</span>
                  <strong>{selected.poorCount}</strong>
                </div>
              </section>
              <Link
                className="occurrence-link"
                to="/"
                search={{
                  ...baseSearch,
                  type: 'performance',
                  name: metricEventName(selected.metric),
                  event: selected.latestEventId,
                  ...(selected.latestRelease ? { release: selected.latestRelease } : {}),
                }}
              >
                Inspect performance events <span aria-hidden="true">→</span>
              </Link>
              <p className="issue-scope-note">
                Percentiles and ratings reflect captured samples in this query window. Missing
                ratings are not inferred.
              </p>
            </aside>
          ) : (
            <aside className="performance-detail empty-detail">
              <SpectroIcon name="performance" size={26} />
              <strong>Select a metric group to inspect it.</strong>
            </aside>
          )}
        </div>
      </main>
    </ConsoleShell>
  );
}
