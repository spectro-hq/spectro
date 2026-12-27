import { ConsoleShell } from './console-shell.js';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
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
import { EnrichedFilterFields } from './enriched-filter-bar.js';
import { pickBaseSearch, TIME_RANGES } from './event-query.js';
import { createIllustrativePerformance } from './illustrative-performance.js';
import { createIllustrativePerformanceTimeseries } from './illustrative-timeseries.js';
import {
  fetchPerformancePage,
  performanceMetricSchema,
  type PerformanceGroup,
  type PerformancePage,
  type PerformanceSearch,
} from './performance-query.js';
import { SpectroIcon } from './spectro-icons.js';
import {
  countActiveEnrichedFilters,
  EMPTY_ENRICHED_FILTERS,
  fetchPerformanceTimeseries,
  pickEnrichedFilterSearch,
  resolveQueryWindow,
} from './timeseries-query.js';
import { TrendChartPanel } from './trend-chart-panel.js';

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

  const queryWindow = resolveQueryWindow({
    custom: search,
    presetMs: range.milliseconds,
    presetLabel: range.label,
    anchor: queryAnchor,
  });

  const performanceQuery = useInfiniteQuery({
    queryKey: [
      'performance',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.metric,
      search.pagePath,
      search.release,
      search.userId,
      search.anonymousId,
      search.traceId,
      search.tagKey,
      search.tagValue,
      search.browserName,
      search.osName,
      search.deviceType,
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
          from: queryWindow.from,
          to: queryWindow.to,
          limit: 50,
          ...(search.metric ? { metric: search.metric } : {}),
          ...(search.pagePath ? { pagePath: search.pagePath } : {}),
          ...(search.release ? { release: search.release } : {}),
          ...(search.userId ? { userId: search.userId } : {}),
          ...(search.anonymousId ? { anonymousId: search.anonymousId } : {}),
          ...(search.traceId ? { traceId: search.traceId } : {}),
          ...(search.tagKey !== undefined && search.tagValue !== undefined
            ? { tagKey: search.tagKey, tagValue: search.tagValue }
            : {}),
          ...(search.browserName ? { browserName: search.browserName } : {}),
          ...(search.osName ? { osName: search.osName } : {}),
          ...(search.deviceType ? { deviceType: search.deviceType } : {}),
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
  const performanceTimeseriesQuery = useQuery({
    queryKey: [
      'performance-timeseries',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.metric,
      search.pagePath,
      search.release,
      search.userId,
      search.anonymousId,
      search.traceId,
      search.tagKey,
      search.tagValue,
      search.browserName,
      search.osName,
      search.deviceType,
      queryAnchor,
      credentialVersion,
    ],
    queryFn: async ({ signal }) => {
      if (search.source === 'illustrative') {
        return createIllustrativePerformanceTimeseries({
          from: queryWindow.from,
          to: queryWindow.to,
          ...(search.metric ? { metric: search.metric } : {}),
          groups: createIllustrativePerformance(queryAnchor, search).data,
        });
      }
      return fetchPerformanceTimeseries({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          ...(search.metric ? { metric: search.metric } : {}),
          ...(search.pagePath ? { pagePath: search.pagePath } : {}),
          ...(search.release ? { release: search.release } : {}),
          ...(search.userId ? { userId: search.userId } : {}),
          ...(search.anonymousId ? { anonymousId: search.anonymousId } : {}),
          ...(search.traceId ? { traceId: search.traceId } : {}),
          ...(search.tagKey !== undefined && search.tagValue !== undefined
            ? { tagKey: search.tagKey, tagValue: search.tagValue }
            : {}),
          ...(search.browserName ? { browserName: search.browserName } : {}),
          ...(search.osName ? { osName: search.osName } : {}),
          ...(search.deviceType ? { deviceType: search.deviceType } : {}),
        },
        token,
        signal,
      });
    },
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const selected = groups.find((group) => performanceGroupKey(group) === selectedKey) ?? groups[0];
  const totalSamples = groups.reduce((total, group) => total + group.sampleCount, 0);
  const totalPoor = groups.reduce((total, group) => total + group.poorCount, 0);
  const groupSessions = groups.reduce((total, group) => total + group.affectedSessionCount, 0);
  const baseSearch = pickBaseSearch(search);
  const perfTs = performanceTimeseriesQuery.data;
  const hasMetricUnit = perfTs?.unit !== null && perfTs?.unit !== undefined;
  const perfUnit = perfTs?.unit ?? 'ms';
  const formatNullableMetric = (value: number | null | undefined): string =>
    value === null || value === undefined ? 'No samples' : formatMetricValue(value, perfUnit);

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
          onRangeChange={(nextRange) =>
            updateSearch({ range: nextRange, from: undefined, to: undefined })
          }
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
          <p>
            Counts describe loaded groups in the selected {queryWindow.label.toLowerCase()} window.
          </p>
        </section>

        <TrendChartPanel
          title={
            search.metric
              ? `${search.metric.toUpperCase()} trend (${perfUnit})`
              : 'Performance sample trend'
          }
          summary={
            hasMetricUnit
              ? `P75 / P95 percentiles (${perfUnit}) and sample volume across ${queryWindow.label.toLowerCase()}. Empty buckets are shown as gaps.`
              : `Sample rating breakdown across ${queryWindow.label.toLowerCase()}. Select a specific metric to view P75/P95 percentiles without mixing units.`
          }
          ariaLabel={`Performance trend over ${queryWindow.label}`}
          interval={perfTs?.interval ?? '1h'}
          timestamps={perfTs?.buckets.map((bucket) => bucket.timestamp) ?? []}
          secondaryAxisLabel={hasMetricUnit ? perfUnit : undefined}
          series={
            hasMetricUnit
              ? [
                  {
                    id: 'samples',
                    name: 'Samples',
                    type: 'bar',
                    data: perfTs?.buckets.map((bucket) => bucket.sampleCount) ?? [],
                    unit: 'samples',
                    tone: 'neutral',
                  },
                  {
                    id: 'p75',
                    name: `P75 (${perfUnit})`,
                    type: 'line',
                    data: perfTs?.buckets.map((bucket) => bucket.p75) ?? [],
                    unit: perfUnit,
                    tone: 'primary',
                    yAxisIndex: 1,
                  },
                  {
                    id: 'p95',
                    name: `P95 (${perfUnit})`,
                    type: 'line',
                    data: perfTs?.buckets.map((bucket) => bucket.p95) ?? [],
                    unit: perfUnit,
                    tone: 'danger',
                    yAxisIndex: 1,
                    dashed: true,
                  },
                ]
              : [
                  {
                    id: 'good',
                    name: 'Good',
                    type: 'bar',
                    stack: 'ratings',
                    data: perfTs?.buckets.map((bucket) => bucket.goodCount) ?? [],
                    unit: 'samples',
                    tone: 'good',
                  },
                  {
                    id: 'needs-improvement',
                    name: 'Needs improvement',
                    type: 'bar',
                    stack: 'ratings',
                    data: perfTs?.buckets.map((bucket) => bucket.needsImprovementCount) ?? [],
                    unit: 'samples',
                    tone: 'neutral',
                  },
                  {
                    id: 'poor',
                    name: 'Poor',
                    type: 'bar',
                    stack: 'ratings',
                    data: perfTs?.buckets.map((bucket) => bucket.poorCount) ?? [],
                    unit: 'samples',
                    tone: 'danger',
                  },
                ]
          }
          tableColumns={[
            {
              key: 'samples',
              label: 'Samples',
              format: (index) => String(perfTs?.buckets[index]?.sampleCount ?? 0),
            },
            ...(hasMetricUnit
              ? [
                  {
                    key: 'p75',
                    label: `P75 (${perfUnit})`,
                    format: (index: number) => formatNullableMetric(perfTs?.buckets[index]?.p75),
                  },
                  {
                    key: 'p95',
                    label: `P95 (${perfUnit})`,
                    format: (index: number) => formatNullableMetric(perfTs?.buckets[index]?.p95),
                  },
                ]
              : []),
            {
              key: 'good',
              label: 'Good',
              format: (index) => String(perfTs?.buckets[index]?.goodCount ?? 0),
            },
            {
              key: 'needs_improvement',
              label: 'Needs improvement',
              format: (index) => String(perfTs?.buckets[index]?.needsImprovementCount ?? 0),
            },
            {
              key: 'poor',
              label: 'Poor',
              format: (index) => String(perfTs?.buckets[index]?.poorCount ?? 0),
            },
          ]}
          isCustomWindow={queryWindow.isCustom}
          isLoading={performanceTimeseriesQuery.isLoading}
          errorMessage={performanceTimeseriesQuery.error?.message}
          note={
            hasMetricUnit
              ? 'Missing percentile buckets remain null and are not plotted as zero.'
              : 'Units are intentionally separated: select a metric (e.g. LCP in ms or CLS in score) to plot percentiles.'
          }
          onSelectRange={(from, to) => updateSearch({ from, to })}
          onResetWindow={() => updateSearch({ from: undefined, to: undefined })}
        />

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
            <SpectroIcon name="chevron" size={16} />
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
          <details className="more-filters">
            <summary>
              <SpectroIcon name="filter" />
              More filters
              {countActiveEnrichedFilters({ ...search, pagePath: undefined }) > 0 ? (
                <span className="filter-count">
                  {countActiveEnrichedFilters({ ...search, pagePath: undefined })}
                </span>
              ) : null}
            </summary>
            <div className="filter-popover">
              <EnrichedFilterFields
                idPrefix="performance"
                filters={search}
                queryMode="disabled"
                includePagePath={false}
                onChange={(patch) => updateSearch(patch)}
              />
            </div>
          </details>
          <button
            className="clear-button"
            type="button"
            onClick={() =>
              updateSearch({
                metric: undefined,
                release: undefined,
                from: undefined,
                to: undefined,
                ...EMPTY_ENRICHED_FILTERS,
              })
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
                <h3 className="distribution-title">Rating distribution</h3>
                {(
                  [
                    { label: 'Good', count: selected.goodCount, tone: 'good' },
                    {
                      label: 'Needs improvement',
                      count: selected.needsImprovementCount,
                      tone: 'neutral',
                    },
                    { label: 'Poor', count: selected.poorCount, tone: 'danger' },
                  ] as const
                ).map((item) => {
                  const total =
                    selected.goodCount + selected.needsImprovementCount + selected.poorCount;
                  const pct = total > 0 ? Math.round((item.count / total) * 100) : 0;
                  return (
                    <div className="distribution-row" data-tone={item.tone} key={item.label}>
                      <span className="distribution-label">
                        <span className="distribution-dot" aria-hidden="true" />
                        <span>{item.label}</span>
                      </span>
                      <span className="distribution-track" aria-hidden="true">
                        <span
                          className="distribution-fill"
                          style={{ width: `${item.count > 0 ? Math.max(pct, 2) : 0}%` }}
                        />
                      </span>
                      <strong>{item.count.toLocaleString()}</strong>
                    </div>
                  );
                })}
              </section>
              <Link
                className="occurrence-link"
                to="/"
                search={{
                  ...baseSearch,
                  ...pickEnrichedFilterSearch(search),
                  type: 'performance',
                  name: metricEventName(selected.metric),
                  event: selected.latestEventId,
                  ...((search.release ?? selected.latestRelease)
                    ? { release: search.release ?? selected.latestRelease }
                    : {}),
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
