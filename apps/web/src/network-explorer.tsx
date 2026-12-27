import { ConsoleShell } from './console-shell.js';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import {
  CommittedInput,
  ExplorerCommandDeck,
  IllustrativeBanner,
  LocalConnectionPanel,
  useExplorerConnection,
} from './console-shared.js';
import { EnrichedFilterFields } from './enriched-filter-bar.js';
import { pickBaseSearch, TIME_RANGES } from './event-query.js';
import { createIllustrativeNetwork } from './illustrative-network.js';
import { createIllustrativeNetworkTimeseries } from './illustrative-timeseries.js';
import {
  fetchNetworkPage,
  formatNetworkTarget,
  networkInitiatorSchema,
  type NetworkGroup,
  type NetworkPage,
  type NetworkSearch,
} from './network-query.js';
import { SpectroIcon } from './spectro-icons.js';
import {
  countActiveEnrichedFilters,
  EMPTY_ENRICHED_FILTERS,
  fetchNetworkTimeseries,
  pickEnrichedFilterSearch,
  resolveQueryWindow,
} from './timeseries-query.js';
import { TrendChartPanel } from './trend-chart-panel.js';

function networkGroupKey(group: NetworkGroup): string {
  return `${group.initiator}:${group.method}:${group.url}:${group.pagePath ?? ''}`;
}

export function NetworkExplorer() {
  const search = useSearch({ from: '/network' });
  const navigate = useNavigate({ from: '/network' });
  const [selectedKey, setSelectedKey] = useState<string>();
  const range = TIME_RANGES[search.range];

  const updateSearch = (patch: Partial<NetworkSearch>): void => {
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

  const networkQuery = useInfiniteQuery({
    queryKey: [
      'network',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.initiator,
      search.method,
      search.success,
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
        return createIllustrativeNetwork(queryAnchor, search) satisfies NetworkPage;
      }
      return fetchNetworkPage({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          limit: 50,
          ...(search.initiator ? { initiator: search.initiator } : {}),
          ...(search.method ? { method: search.method } : {}),
          ...(search.success === undefined ? {} : { success: search.success }),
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
    () => networkQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [networkQuery.data],
  );
  const networkTimeseriesQuery = useQuery({
    queryKey: [
      'network-timeseries',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      search.initiator,
      search.method,
      search.success,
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
        return createIllustrativeNetworkTimeseries({
          from: queryWindow.from,
          to: queryWindow.to,
          groups: createIllustrativeNetwork(queryAnchor, search).data,
        });
      }
      return fetchNetworkTimeseries({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          ...(search.initiator ? { initiator: search.initiator } : {}),
          ...(search.method ? { method: search.method } : {}),
          ...(search.success === undefined ? {} : { success: search.success }),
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

  const selected = groups.find((group) => networkGroupKey(group) === selectedKey) ?? groups[0];
  const requests = groups.reduce((total, group) => total + group.requestCount, 0);
  const failures = groups.reduce((total, group) => total + group.failureCount, 0);
  const sessions = groups.reduce((total, group) => total + group.affectedSessionCount, 0);
  const baseSearch = pickBaseSearch(search);
  const netTs = networkTimeseriesQuery.data;

  return (
    <ConsoleShell title="Network" search={search}>
      <main className="event-workspace performance-workspace">
        <ExplorerCommandDeck
          titleId="network-title"
          title="Network"
          subtitle="Requests grouped by target and page"
          idPrefix="network"
          project={search.project}
          environment={search.environment}
          range={search.range}
          refreshLabel="Refresh network"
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
          titleId="network-connection-title"
          open={connectionOpen}
          token={token}
          tokenDraft={tokenDraft}
          onTokenDraftChange={setTokenDraft}
          onSubmit={connect}
        />
        <IllustrativeBanner
          source={search.source}
          message="These request groups demonstrate network investigation, not production telemetry."
          onConnectClick={() => setConnectionOpen(true)}
        />

        <section className="performance-summary" aria-label="Loaded network summary">
          <div>
            <strong>{groups.length}</strong>
            <span>request groups</span>
          </div>
          <div>
            <strong>{requests}</strong>
            <span>requests</span>
          </div>
          <div>
            <strong>{failures}</strong>
            <span>failures</span>
          </div>
          <div>
            <strong>{sessions}</strong>
            <span>affected sessions</span>
          </div>
          <p>
            Counts reflect loaded groups in the selected {queryWindow.label.toLowerCase()} window.
          </p>
        </section>

        <TrendChartPanel
          title="Request volume & latency trend"
          summary={`Requests, failures, and P75 / P95 duration (ms) across ${queryWindow.label.toLowerCase()}.`}
          ariaLabel={`Network requests and latency over ${queryWindow.label}`}
          interval={netTs?.interval ?? '1h'}
          timestamps={netTs?.buckets.map((bucket) => bucket.timestamp) ?? []}
          secondaryAxisLabel="ms"
          series={[
            {
              id: 'requests',
              name: 'Requests',
              type: 'bar',
              data: netTs?.buckets.map((bucket) => bucket.requestCount) ?? [],
              unit: 'requests',
              tone: 'neutral',
            },
            {
              id: 'failures',
              name: 'Failures',
              type: 'bar',
              data: netTs?.buckets.map((bucket) => bucket.failureCount) ?? [],
              unit: 'requests',
              tone: 'danger',
            },
            {
              id: 'p75',
              name: 'P75 (ms)',
              type: 'line',
              data: netTs?.buckets.map((bucket) => bucket.p75Duration) ?? [],
              unit: 'ms',
              tone: 'primary',
              yAxisIndex: 1,
            },
            {
              id: 'p95',
              name: 'P95 (ms)',
              type: 'line',
              data: netTs?.buckets.map((bucket) => bucket.p95Duration) ?? [],
              unit: 'ms',
              tone: 'secondary',
              yAxisIndex: 1,
              dashed: true,
            },
          ]}
          tableColumns={[
            {
              key: 'requests',
              label: 'Requests',
              format: (index) => String(netTs?.buckets[index]?.requestCount ?? 0),
            },
            {
              key: 'failures',
              label: 'Failures',
              format: (index) => String(netTs?.buckets[index]?.failureCount ?? 0),
            },
            {
              key: 'failureRate',
              label: 'Failure rate',
              format: (index) => {
                const value = netTs?.buckets[index]?.failureRate;
                return value === null || value === undefined
                  ? 'No requests'
                  : `${(value * 100).toFixed(1)}%`;
              },
            },
            {
              key: 'p75',
              label: 'P75 (ms)',
              format: (index) => {
                const value = netTs?.buckets[index]?.p75Duration;
                return value === null || value === undefined
                  ? 'No samples'
                  : `${Math.round(value)} ms`;
              },
            },
            {
              key: 'p95',
              label: 'P95 (ms)',
              format: (index) => {
                const value = netTs?.buckets[index]?.p95Duration;
                return value === null || value === undefined
                  ? 'No samples'
                  : `${Math.round(value)} ms`;
              },
            },
          ]}
          isCustomWindow={queryWindow.isCustom}
          isLoading={networkTimeseriesQuery.isLoading}
          errorMessage={networkTimeseriesQuery.error?.message}
          note="Empty buckets report null failure rate and latency percentiles instead of zero."
          onSelectRange={(from, to) => updateSearch({ from, to })}
          onResetWindow={() => updateSearch({ from: undefined, to: undefined })}
        />

        <section className="network-filters" aria-label="Network filters">
          <label className="release-filter">
            <span>Initiator</span>
            <select
              aria-label="Network initiator"
              value={search.initiator ?? ''}
              onChange={(event) => {
                const result = networkInitiatorSchema.safeParse(event.currentTarget.value);
                updateSearch({ initiator: result.success ? result.data : undefined });
              }}
            >
              <option value="">All initiators</option>
              {networkInitiatorSchema.options.map((value) => (
                <option key={value} value={value}>
                  {value.toUpperCase()}
                </option>
              ))}
            </select>
            <SpectroIcon name="chevron" size={16} />
          </label>
          <label className="release-filter" htmlFor="network-method-filter">
            <span>Method</span>
            <CommittedInput
              ariaLabel="HTTP method"
              id="network-method-filter"
              key={`network-method-${search.method ?? ''}`}
              placeholder="All methods"
              value={search.method ?? ''}
              validate={(value) => value === '' || /^[A-Z]{1,16}$/.test(value)}
              onCommit={(method) => updateSearch({ method: method || undefined })}
            />
          </label>
          <label className="release-filter">
            <span>Outcome</span>
            <select
              aria-label="Request outcome"
              value={search.success === undefined ? '' : String(search.success)}
              onChange={(event) =>
                updateSearch({
                  success:
                    event.currentTarget.value === ''
                      ? undefined
                      : event.currentTarget.value === 'true',
                })
              }
            >
              <option value="">All outcomes</option>
              <option value="true">Successful</option>
              <option value="false">Failed</option>
            </select>
            <SpectroIcon name="chevron" size={16} />
          </label>
          <details className="more-filters">
            <summary>
              <SpectroIcon name="filter" />
              More filters
              {countActiveEnrichedFilters(search) > 0 ? (
                <span className="filter-count">{countActiveEnrichedFilters(search)}</span>
              ) : null}
            </summary>
            <div className="filter-popover">
              <EnrichedFilterFields
                idPrefix="network"
                filters={search}
                queryMode="disabled"
                onChange={(patch) => updateSearch(patch)}
              />
            </div>
          </details>
          <button
            className="clear-button"
            type="button"
            onClick={() =>
              updateSearch({
                initiator: undefined,
                method: undefined,
                success: undefined,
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
          <section className="performance-ledger" aria-labelledby="network-groups-title">
            <header className="panel-heading">
              <div>
                <h2 id="network-groups-title">Request groups</h2>
                <span>Most recently observed</span>
              </div>
              <output>{groups.length} loaded</output>
            </header>
            {networkQuery.isLoading ? (
              <output className="ledger-state loading-state">
                <span className="loading-line" />
                <span className="loading-line" />
                <p>Aggregating network requests…</p>
              </output>
            ) : networkQuery.error ? (
              <div className="ledger-state error-state" role="alert">
                <strong>Network data could not be loaded.</strong>
                <p>{networkQuery.error.message} Check the local API and token, then retry.</p>
              </div>
            ) : groups.length === 0 ? (
              <div className="ledger-state empty-state">
                <SpectroIcon name="network" size={26} />
                <strong>No request groups match this view.</strong>
                <p>Clear a filter or widen the selected time range.</p>
              </div>
            ) : (
              <div className="performance-rows">
                {groups.map((group) => {
                  const key = networkGroupKey(group);
                  const active = key === networkGroupKey(selected ?? group);
                  const failureRate =
                    group.requestCount === 0 ? 0 : (group.failureCount / group.requestCount) * 100;
                  return (
                    <button
                      className={`performance-row network-row ${active ? 'selected' : ''}`}
                      key={key}
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => setSelectedKey(key)}
                    >
                      <span className="metric-badge">{group.method}</span>
                      <span className="metric-copy network-copy">
                        <strong>{formatNetworkTarget(group.url)}</strong>
                        <small>
                          {group.pagePath ?? 'Page unavailable'} · {group.initiator}
                        </small>
                      </span>
                      <span className="metric-value">
                        <strong>{Math.round(group.p75Duration)} ms</strong>
                        <small>P75</small>
                      </span>
                      <span className="metric-health">
                        <strong>{failureRate.toFixed(0)}%</strong>
                        <small>failed</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {!networkQuery.isLoading &&
            !networkQuery.error &&
            groups.length > 0 &&
            networkQuery.hasNextPage ? (
              <footer className="ledger-footer">
                <span>More request groups are available</span>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={networkQuery.isFetchingNextPage}
                  onClick={() => void networkQuery.fetchNextPage()}
                >
                  {networkQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </button>
              </footer>
            ) : null}
          </section>
          {selected ? (
            <aside className="performance-detail" aria-labelledby="selected-network-title">
              <header>
                <span className="metric-badge">{selected.method}</span>
                <div>
                  <h2 id="selected-network-title">{formatNetworkTarget(selected.url)}</h2>
                  <p>
                    {selected.initiator} · {selected.pagePath ?? 'Page unavailable'}
                  </p>
                </div>
              </header>
              <dl className="performance-readout">
                <div>
                  <dt>Average</dt>
                  <dd>{Math.round(selected.averageDuration).toLocaleString()} ms</dd>
                </div>
                <div>
                  <dt>P75</dt>
                  <dd>{Math.round(selected.p75Duration).toLocaleString()} ms</dd>
                </div>
                <div>
                  <dt>P95</dt>
                  <dd>{Math.round(selected.p95Duration).toLocaleString()} ms</dd>
                </div>
                <div>
                  <dt>Requests</dt>
                  <dd>{selected.requestCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Failures</dt>
                  <dd>{selected.failureCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Last status</dt>
                  <dd>{selected.latestStatus ?? 'Unavailable'}</dd>
                </div>
              </dl>
              <section className="rating-distribution" aria-label="Response distribution">
                <h3 className="distribution-title">Response distribution</h3>
                {(
                  [
                    { label: '2xx', count: selected.status2xxCount, tone: 'good' },
                    { label: '3xx', count: selected.status3xxCount, tone: 'neutral' },
                    { label: '4xx', count: selected.status4xxCount, tone: 'warn' },
                    { label: '5xx', count: selected.status5xxCount, tone: 'danger' },
                    {
                      label: 'Transport failures',
                      count: selected.transportFailureCount,
                      tone: 'danger',
                    },
                  ] as const
                ).map((item) => {
                  const total =
                    selected.status2xxCount +
                    selected.status3xxCount +
                    selected.status4xxCount +
                    selected.status5xxCount +
                    selected.transportFailureCount;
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
                  type: 'network',
                  name:
                    selected.initiator === 'resource'
                      ? 'resource_request'
                      : `${selected.initiator}_request`,
                  event: selected.latestEventId,
                  ...((search.release ?? selected.latestRelease)
                    ? { release: search.release ?? selected.latestRelease }
                    : {}),
                }}
              >
                Inspect network events <span aria-hidden="true">→</span>
              </Link>
              <p className="issue-scope-note">
                Durations and response classes reflect captured requests in this query window. URLs
                are stored without queries or credentials.
              </p>
            </aside>
          ) : (
            <aside className="performance-detail empty-detail">
              <SpectroIcon name="network" size={26} />
              <strong>Select a request group to inspect it.</strong>
            </aside>
          )}
        </div>
      </main>
    </ConsoleShell>
  );
}
