import { ConsoleShell } from './console-shell.js';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import {
  ExplorerCommandDeck,
  IllustrativeBanner,
  LocalConnectionPanel,
  useExplorerConnection,
} from './console-shared.js';
import { pickBaseSearch, TIME_RANGES } from './event-query.js';
import { createIllustrativeReleases } from './illustrative-releases.js';
import { createIllustrativeReleaseComparisonTimeseries } from './illustrative-timeseries.js';
import {
  fetchReleasePage,
  type ReleaseHealth,
  type ReleasePage,
  type ReleaseSearch,
} from './release-query.js';
import { SpectroIcon } from './spectro-icons.js';
import { fetchEventsTimeseries, resolveQueryWindow } from './timeseries-query.js';
import { TrendChartPanel } from './trend-chart-panel.js';

function rate(count: number, total: number): string {
  return total === 0 ? '0%' : `${((count / total) * 100).toFixed(count / total < 0.01 ? 2 : 1)}%`;
}

function releaseKey(release: ReleaseHealth): string {
  return release.release;
}

function observationWindow(release: ReleaseHealth): string {
  const formatter = new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${formatter.format(release.firstSeen)} – ${formatter.format(release.lastSeen)}`;
}

export function ReleaseHealthExplorer() {
  const search = useSearch({ from: '/releases' });
  const navigate = useNavigate({ from: '/releases' });
  const [selectedKey, setSelectedKey] = useState<string>();
  const range = TIME_RANGES[search.range];

  const updateSearch = (patch: Partial<ReleaseSearch>): void => {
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

  const releaseQuery = useInfiniteQuery({
    queryKey: [
      'releases',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      queryAnchor,
      credentialVersion,
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (search.source === 'illustrative')
        return createIllustrativeReleases(queryAnchor, search) satisfies ReleasePage;
      return fetchReleasePage({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          limit: 20,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        token,
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const releases = useMemo(
    () => releaseQuery.data?.pages.flatMap((page) => page.data) ?? [],
    [releaseQuery.data],
  );
  const releaseTrendQuery = useQuery({
    queryKey: [
      'release-error-trend',
      search.project,
      search.environment,
      search.range,
      queryWindow.isCustom ? queryWindow.from : null,
      queryWindow.isCustom ? queryWindow.to : null,
      search.source,
      queryAnchor,
      credentialVersion,
    ],
    queryFn: async ({ signal }) => {
      if (search.source === 'illustrative') {
        return createIllustrativeReleaseComparisonTimeseries({
          from: queryWindow.from,
          to: queryWindow.to,
          releases: createIllustrativeReleases(queryAnchor, search).data,
        });
      }
      return fetchEventsTimeseries({
        query: {
          projectId: search.project,
          environment: search.environment,
          from: queryWindow.from,
          to: queryWindow.to,
          type: 'error',
          groupBy: 'release',
        },
        token,
        signal,
      });
    },
    enabled: search.source === 'illustrative' || token.length > 0,
  });

  const selected = releases.find((release) => releaseKey(release) === selectedKey) ?? releases[0];
  const totalEvents = releases.reduce((sum, release) => sum + release.eventCount, 0);
  const totalErrors = releases.reduce((sum, release) => sum + release.errorCount, 0);
  const degradedSignals = releases.reduce(
    (sum, release) =>
      sum + release.errorCount + release.poorPerformanceCount + release.networkFailureCount,
    0,
  );
  const queryEnabled = search.source === 'illustrative' || token.length > 0;
  const baseSearch = pickBaseSearch(search);
  const releaseTs = releaseTrendQuery.data;
  const releaseSeries = releaseTs?.series ?? [];

  return (
    <ConsoleShell title="Releases" search={search}>
      <main className="event-workspace performance-workspace release-workspace">
        <ExplorerCommandDeck
          titleId="release-title"
          title="Releases"
          subtitle="Health across product signals"
          idPrefix="release"
          project={search.project}
          environment={search.environment}
          range={search.range}
          refreshLabel="Refresh releases"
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
          titleId="release-connection-title"
          open={connectionOpen}
          token={token}
          tokenDraft={tokenDraft}
          onTokenDraftChange={setTokenDraft}
          onSubmit={connect}
        />
        <IllustrativeBanner
          source={search.source}
          message="These versions demonstrate release investigation, not production telemetry."
          onConnectClick={() => setConnectionOpen(true)}
        />

        <section className="release-overview" aria-label="Loaded release summary">
          {!queryEnabled ? (
            <div className="release-overview-state">
              <strong>Connect the local API to inspect release health.</strong>
              <span>No release totals are shown until credentials are available.</span>
            </div>
          ) : releaseQuery.isLoading ? (
            <div className="release-overview-state" aria-live="polite">
              <strong>Reading version signals…</strong>
              <span>Aggregating bounded evidence for this query window.</span>
            </div>
          ) : releaseQuery.error ? (
            <div className="release-overview-state error-state" role="alert">
              <strong>Release summary is unavailable.</strong>
              <span>Check the local API and token, then retry.</span>
            </div>
          ) : (
            <>
              <div className="release-overview-lead">
                <span>Observed releases</span>
                <strong>{releases.length}</strong>
                <p>
                  Versions carrying evidence in the selected {queryWindow.label.toLowerCase()}{' '}
                  window.
                </p>
              </div>
              <dl>
                <div>
                  <dt>Captured events</dt>
                  <dd>{totalEvents.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Error share</dt>
                  <dd>{rate(totalErrors, totalEvents)}</dd>
                </div>
                <div>
                  <dt>Degraded signals</dt>
                  <dd>{degradedSignals.toLocaleString()}</dd>
                </div>
              </dl>
            </>
          )}
        </section>

        {queryEnabled ? (
          <TrendChartPanel
            title="Release error trend comparison"
            summary={`Top ${releaseSeries.length} releases by error volume across ${queryWindow.label.toLowerCase()}.`}
            ariaLabel={`Error trend by release over ${queryWindow.label}`}
            interval={releaseTs?.interval ?? '1h'}
            timestamps={releaseTs?.buckets.map((bucket) => bucket.timestamp) ?? []}
            series={releaseSeries.map((item) => ({
              id: item.key,
              name: item.key,
              type: 'line',
              data: item.buckets.map((bucket) => bucket.count),
              unit: 'errors',
            }))}
            tableColumns={releaseSeries.map((item) => ({
              key: item.key,
              label: item.key,
              format: (index) => String(item.buckets[index]?.count ?? 0),
            }))}
            isCustomWindow={queryWindow.isCustom}
            isLoading={releaseTrendQuery.isLoading}
            errorMessage={releaseTrendQuery.error?.message}
            note={
              releaseTs?.truncatedSeriesCount
                ? `Showing top ${releaseSeries.length} releases (${releaseTs.truncatedSeriesCount} lower-volume releases omitted).`
                : 'Series are bounded to at most 8 releases per chart.'
            }
            onSelectRange={(from, to) => updateSearch({ from, to })}
            onResetWindow={() => updateSearch({ from: undefined, to: undefined })}
          />
        ) : null}

        <div className="performance-bench release-bench">
          <section className="performance-ledger" aria-labelledby="release-list-title">
            <header className="panel-heading">
              <div>
                <h2 id="release-list-title">Release evidence</h2>
                <span>Latest observed first</span>
              </div>
              <output>{releases.length} loaded</output>
            </header>
            {!queryEnabled ? (
              <div className="ledger-state empty-state">
                <SpectroIcon name="release" size={26} />
                <strong>Release evidence is not connected.</strong>
                <p>Add a local API token to query this project.</p>
              </div>
            ) : releaseQuery.isLoading ? (
              <output className="ledger-state loading-state">
                <span className="loading-line" />
                <span className="loading-line" />
                <p>Reading version signals…</p>
              </output>
            ) : releaseQuery.error ? (
              <div className="ledger-state error-state" role="alert">
                <strong>Release evidence could not be loaded.</strong>
                <p>{releaseQuery.error.message} Check the local API and token, then retry.</p>
              </div>
            ) : releases.length === 0 ? (
              <div className="ledger-state empty-state">
                <SpectroIcon name="release" size={26} />
                <strong>No versioned events in this window.</strong>
                <p>Widen the range or verify release context in the SDK.</p>
              </div>
            ) : (
              <div className="performance-rows">
                {releases.map((release) => {
                  const active = release.release === selected?.release;
                  return (
                    <button
                      className={`performance-row release-row ${active ? 'selected' : ''}`}
                      key={release.release}
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => setSelectedKey(release.release)}
                    >
                      <span className="release-glyph">
                        <SpectroIcon name="release" size={17} />
                      </span>
                      <span className="metric-copy">
                        <strong>{release.release}</strong>
                        <small>
                          {release.affectedSessionCount.toLocaleString()} sessions observed
                        </small>
                      </span>
                      <span className="metric-value">
                        <strong>{rate(release.errorCount, release.eventCount)}</strong>
                        <small>errors</small>
                      </span>
                      <span className="metric-health">
                        <strong>{release.eventCount.toLocaleString()}</strong>
                        <small>events</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            {releaseQuery.hasNextPage ? (
              <footer className="ledger-footer">
                <span>Earlier releases are available</span>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={releaseQuery.isFetchingNextPage}
                  onClick={() => void releaseQuery.fetchNextPage()}
                >
                  {releaseQuery.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </button>
              </footer>
            ) : null}
          </section>

          {selected ? (
            <aside
              className="performance-detail release-detail"
              aria-labelledby="selected-release-title"
            >
              <header>
                <span className="release-glyph">
                  <SpectroIcon name="release" size={18} />
                </span>
                <div>
                  <h2 id="selected-release-title">{selected.release}</h2>
                  <p>{observationWindow(selected)}</p>
                </div>
              </header>
              <dl className="performance-readout">
                <div>
                  <dt>Error share</dt>
                  <dd>{rate(selected.errorCount, selected.eventCount)}</dd>
                </div>
                <div>
                  <dt>Errors</dt>
                  <dd>{selected.errorCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Poor performance</dt>
                  <dd>{selected.poorPerformanceCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Network failures</dt>
                  <dd>{selected.networkFailureCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Sessions</dt>
                  <dd>{selected.affectedSessionCount.toLocaleString()}</dd>
                </div>
                <div>
                  <dt>Evidence</dt>
                  <dd>{selected.eventCount.toLocaleString()}</dd>
                </div>
              </dl>
              <div className="release-signal-stack">
                <Link to="/issues" search={{ ...baseSearch, release: selected.release }}>
                  <span>Errors</span>
                  <strong>{selected.errorCount.toLocaleString()}</strong>
                  <small>{rate(selected.errorCount, selected.eventCount)} of events</small>
                </Link>
                <Link to="/performance" search={{ ...baseSearch, release: selected.release }}>
                  <span>Performance</span>
                  <strong>{selected.poorPerformanceCount.toLocaleString()}</strong>
                  <small>poor-rated samples</small>
                </Link>
                <Link to="/network" search={{ ...baseSearch, release: selected.release }}>
                  <span>Network</span>
                  <strong>{selected.networkFailureCount.toLocaleString()}</strong>
                  <small>failed requests</small>
                </Link>
              </div>
              <Link
                className="occurrence-link"
                to="/"
                search={{ ...baseSearch, release: selected.release }}
              >
                Inspect all release events <span aria-hidden="true">→</span>
              </Link>
              <p className="issue-scope-note">
                Signals are shown separately; Spectro does not manufacture a composite health score.
              </p>
            </aside>
          ) : (
            <aside className="performance-detail empty-detail">
              <SpectroIcon name="release" size={26} />
              <strong>Select a release to inspect it.</strong>
            </aside>
          )}
        </div>
      </main>
    </ConsoleShell>
  );
}
