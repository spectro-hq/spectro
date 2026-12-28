import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, type ReactNode } from 'react';

import { hostedConsole } from './auth-client.js';
import { LocalConnectionPanel, useExplorerConnection } from './console-shared.js';
import { pickBaseSearch, type ExplorerSearch } from './event-query.js';
import { SpectroIcon } from './spectro-icons.js';
import {
  fetchProjectUsage,
  formatBinaryBytes,
  formatExactCount,
  formatUtcDate,
  formatUtcDateTime,
  type ProjectUsageSummary,
} from './usage-client.js';
import { useWorkspace } from './workspace-context.js';

type StatusTone = 'neutral' | 'info' | 'attention' | 'danger' | 'good';

interface UsageStatusDescriptor {
  readonly tone: StatusTone;
  readonly label: string;
}

function resolveStatus(usage: ProjectUsageSummary): UsageStatusDescriptor {
  if (usage.mode === 'off') {
    return { tone: 'neutral', label: 'Quotas off' };
  }
  if (usage.mode === 'shadow') {
    return { tone: 'info', label: 'Shadow observation' };
  }
  const eventsReached = usage.events.limit !== null && usage.events.remaining === 0;
  const bytesReached = usage.bytes.limit !== null && usage.bytes.remaining === 0;
  if (eventsReached || bytesReached) {
    return { tone: 'danger', label: 'Limit reached' };
  }
  if (usage.events.pending > 0 || usage.bytes.pending > 0) {
    return { tone: 'attention', label: 'Pending reconciliation' };
  }
  return { tone: 'good', label: 'Within limits' };
}

function StatusGlyph({ tone }: { readonly tone: StatusTone }): ReactNode {
  return (
    <svg
      aria-hidden="true"
      className="usage-status-icon"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {tone === 'good' ? (
        <path d="m3.2 7.2 2.5 2.5 5.1-5.2" />
      ) : tone === 'danger' ? (
        <>
          <circle cx="7" cy="7" r="5" />
          <path d="M7 4.4v3.2m0 1.9v.1" />
        </>
      ) : tone === 'attention' ? (
        <>
          <circle cx="7" cy="7" r="5" />
          <path d="M7 4.2V7l2 1.2" />
        </>
      ) : tone === 'info' ? (
        <>
          <circle cx="7" cy="7" r="5" />
          <path d="M7 6.3v3.3m0-5.1v.1" />
        </>
      ) : (
        <circle cx="7" cy="7" r="4.25" />
      )}
    </svg>
  );
}

function formatMeterValue(value: number, isBytes: boolean): string {
  return isBytes
    ? `${formatBinaryBytes(value)} (${formatExactCount(value)} B)`
    : formatExactCount(value);
}

function UsageResourceRow({
  label,
  description,
  confirmed,
  pending,
  limit,
  remaining,
  isBytes,
  mode,
}: {
  readonly label: string;
  readonly description: string;
  readonly confirmed: number;
  readonly pending: number;
  readonly limit: number | null;
  readonly remaining: number | null;
  readonly isBytes: boolean;
  readonly mode: ProjectUsageSummary['mode'];
}): ReactNode {
  const totalReserved = confirmed + pending;
  const reached = limit !== null && remaining === 0;
  const hasLimit = limit !== null && limit > 0;
  const confirmedPercent = hasLimit ? Math.min(100, (confirmed / limit) * 100) : 0;
  const pendingPercent = hasLimit ? Math.min(100 - confirmedPercent, (pending / limit) * 100) : 0;

  return (
    <article className={`usage-resource-row${reached && mode === 'enforce' ? ' is-reached' : ''}`}>
      <div className="usage-resource-header">
        <div>
          <h3>{label}</h3>
          <p>{description}</p>
        </div>
        <div className="usage-resource-primary">
          <span className="usage-primary-value">
            {isBytes ? formatBinaryBytes(confirmed) : formatExactCount(confirmed)}
          </span>
          <span className="usage-primary-caption">
            {limit === null
              ? 'confirmed this UTC month'
              : `of ${isBytes ? formatBinaryBytes(limit) : formatExactCount(limit)} confirmed`}
          </span>
        </div>
      </div>

      {limit !== null ? (
        <progress
          aria-label={label}
          aria-valuetext={`${formatMeterValue(confirmed, isBytes)} confirmed, ${formatMeterValue(pending, isBytes)} pending reconciliation, of ${formatMeterValue(limit, isBytes)} effective limit`}
          className={`usage-progress-track${reached && mode === 'enforce' ? ' is-reached' : ''}`}
          max={limit > 0 ? limit : 1}
          style={{
            background: `linear-gradient(to right, ${reached && mode === 'enforce' ? 'var(--danger)' : 'var(--violet)'} 0% ${confirmedPercent}%, var(--status-attention-ink) ${confirmedPercent}% ${confirmedPercent + pendingPercent}%, var(--readout) ${confirmedPercent + pendingPercent}% 100%)`,
          }}
          value={limit > 0 ? Math.min(totalReserved, limit) : 0}
        />
      ) : null}

      <dl className="usage-metrics-grid">
        <div>
          <dt>Confirmed</dt>
          <dd className="usage-mono-value">{formatMeterValue(confirmed, isBytes)}</dd>
        </div>
        <div>
          <dt>Pending reconciliation</dt>
          <dd className="usage-mono-value">{formatMeterValue(pending, isBytes)}</dd>
        </div>
        <div>
          <dt>Effective monthly limit</dt>
          <dd className="usage-mono-value">
            {limit === null ? 'Not configured (quotas off)' : formatMeterValue(limit, isBytes)}
          </dd>
        </div>
        <div>
          <dt>Remaining allowance</dt>
          <dd className="usage-mono-value">
            {remaining === null ? 'Not limited' : formatMeterValue(remaining, isBytes)}
          </dd>
        </div>
      </dl>
    </article>
  );
}

export function ProjectUsage({ search }: { readonly search: ExplorerSearch }): ReactNode {
  const workspace = useWorkspace();
  const project = workspace?.projects.find((item) => item.id === search.project);
  const organization = workspace?.organizations.find((item) => item.id === project?.organizationId);
  const canManageKeys = organization?.role === 'owner' || organization?.role === 'admin';
  const scopeSearch = pickBaseSearch(search);

  const queryClient = useQueryClient();
  const {
    token,
    tokenDraft,
    setTokenDraft,
    connectionOpen,
    setConnectionOpen,
    credentialVersion,
    connect,
    disconnect,
  } = useExplorerConnection({
    source: search.source,
    onConnect: () => {
      queryClient.removeQueries({ queryKey: ['project-usage'] });
    },
    onDisconnect: () => {
      queryClient.removeQueries({ queryKey: ['project-usage'] });
    },
  });

  const canFetch = hostedConsole || token.length > 0;
  useEffect(() => {
    if (!canFetch) {
      queryClient.removeQueries({ queryKey: ['project-usage'] });
    }
  }, [canFetch, queryClient]);

  const usageQuery = useQuery({
    queryKey: ['project-usage', search.project, hostedConsole ? 'hosted' : credentialVersion],
    queryFn: ({ signal }) =>
      fetchProjectUsage({
        projectId: search.project,
        ...(hostedConsole ? {} : { token }),
        signal,
      }),
    enabled: canFetch,
    staleTime: 0,
    gcTime: 0,
  });

  const usage = canFetch && usageQuery.isSuccess ? usageQuery.data : undefined;
  const status = usage === undefined ? undefined : resolveStatus(usage);
  const eventsReached =
    usage !== undefined && usage.events.limit !== null && usage.events.remaining === 0;
  const bytesReached =
    usage !== undefined && usage.bytes.limit !== null && usage.bytes.remaining === 0;
  const eventsConfirmedExhausted =
    usage !== undefined &&
    usage.events.limit !== null &&
    usage.events.confirmed >= usage.events.limit;
  const bytesConfirmedExhausted =
    usage !== undefined && usage.bytes.limit !== null && usage.bytes.confirmed >= usage.bytes.limit;
  const isConfirmedExhausted = eventsConfirmedExhausted || bytesConfirmedExhausted;
  const reachedResources = [
    ...(eventsReached ? ['admitted events'] : []),
    ...(bytesReached ? ['admitted envelope bytes'] : []),
  ];
  const hasCurrentPending =
    usage !== undefined && (usage.events.pending > 0 || usage.bytes.pending > 0);

  return (
    <main className="event-workspace settings-workspace usage-workspace">
      <header className="settings-heading usage-heading">
        <div>
          <h1>Admission usage</h1>
          <p>
            Current UTC calendar-month admission accounting for {project?.name ?? search.project}.
          </p>
        </div>
        <div className="usage-heading-actions">
          {status !== undefined ? (
            <span className={`usage-status-pill tone-${status.tone}`}>
              <StatusGlyph tone={status.tone} />
              <span>{status.label}</span>
            </span>
          ) : null}
          {canFetch ? (
            <button
              className="secondary-button usage-refresh-button"
              type="button"
              aria-label="Refresh usage"
              disabled={usageQuery.isFetching}
              onClick={() => void usageQuery.refetch()}
            >
              <SpectroIcon name="refresh" size={16} />
              <span>{usageQuery.isFetching ? 'Refreshing…' : 'Refresh'}</span>
            </button>
          ) : null}
        </div>
      </header>

      {!hostedConsole && !canFetch ? (
        <section className="settings-notice usage-local-notice">
          <h2>Connect local API to inspect admission usage</h2>
          <p>
            Admission usage is read from PostgreSQL, never estimated from illustrative data or
            ClickHouse counts.
          </p>
          <button
            className="secondary-button"
            type="button"
            onClick={() => setConnectionOpen(true)}
          >
            Connect local API
          </button>
        </section>
      ) : null}

      <LocalConnectionPanel
        titleId="usage-local-connection-title"
        open={connectionOpen}
        token={token}
        tokenDraft={tokenDraft}
        onTokenDraftChange={setTokenDraft}
        onSubmit={connect}
        onDisconnect={disconnect}
      />

      {canFetch && usageQuery.isPending ? (
        <output className="settings-status" aria-live="polite">
          Loading admission usage…
        </output>
      ) : canFetch && usageQuery.isError ? (
        <section className="settings-notice" role="alert">
          <h2>Admission usage could not be loaded</h2>
          <p>{usageQuery.error.message}</p>
          <button
            className="secondary-button"
            type="button"
            onClick={() => void usageQuery.refetch()}
          >
            Try again
          </button>
        </section>
      ) : usage !== undefined ? (
        <>
          {usage.mode === 'enforce' && reachedResources.length > 0 ? (
            <section className="usage-callout tone-danger" role="alert">
              <StatusGlyph tone="danger" />
              <div>
                {isConfirmedExhausted ? (
                  <>
                    <strong>Monthly limit reached ({reachedResources.join(' and ')})</strong>
                    <p>
                      Confirmed admission usage has exhausted the monthly allowance (0 remaining).
                      New envelopes for this project are rejected with HTTP 429{' '}
                      <code>rate_limited</code> and a <code>Retry-After</code> header until the next
                      UTC reset on{' '}
                      <time dateTime={usage.periodResetAt}>
                        {formatUtcDateTime(usage.periodResetAt)}
                      </time>
                      . Quota policies are operator-managed.
                    </p>
                  </>
                ) : (
                  <>
                    <strong>
                      Available allowance is currently 0 ({reachedResources.join(' and ')})
                    </strong>
                    <p>
                      Remaining monthly allowance is currently 0 because pending reservations occupy
                      the remaining capacity. Pending reservations may release allowance earlier if
                      definitively refused or reconciled. New envelopes may receive HTTP 429{' '}
                      <code>rate_limited</code> while remaining allowance is 0. Next UTC reset:{' '}
                      <time dateTime={usage.periodResetAt}>
                        {formatUtcDateTime(usage.periodResetAt)}
                      </time>
                      . Quota policies are operator-managed.
                    </p>
                  </>
                )}
              </div>
            </section>
          ) : null}

          {usage.mode === 'shadow' && reachedResources.length > 0 ? (
            <output className="usage-callout tone-info">
              <StatusGlyph tone="info" />
              <div>
                <strong>Shadow threshold reached ({reachedResources.join(' and ')})</strong>
                <p>
                  This project is in shadow observation mode, so envelopes continue to be admitted
                  while reservation counts remain recorded for evaluation.
                </p>
              </div>
            </output>
          ) : null}

          {usage.previousPeriodsPendingCount > 0 ? (
            <output className="usage-callout tone-attention">
              <StatusGlyph tone="attention" />
              <div>
                <strong>
                  {formatExactCount(usage.previousPeriodsPendingCount)} unresolved{' '}
                  {usage.previousPeriodsPendingCount === 1 ? 'reservation' : 'reservations'} from
                  earlier UTC periods
                </strong>
                <p>
                  Reservations from prior UTC months remain tracked for reconciliation and do not
                  reduce the current UTC month&apos;s allowance.
                </p>
              </div>
            </output>
          ) : null}

          <section className="settings-key-panel usage-panel" aria-labelledby="usage-summary-title">
            <div className="settings-section-heading usage-summary-heading">
              <div>
                <h2 id="usage-summary-title">Current UTC period summary</h2>
                <p>
                  Window:{' '}
                  <time dateTime={usage.periodStart}>{formatUtcDate(usage.periodStart)}</time> to{' '}
                  <time dateTime={usage.periodResetAt}>
                    {formatUtcDateTime(usage.periodResetAt)}
                  </time>
                </p>
              </div>
              <dl className="usage-meta-strip">
                <div>
                  <dt>Mode</dt>
                  <dd className="usage-mono-value">{usage.mode}</dd>
                </div>
                <div>
                  <dt>Policy revision</dt>
                  <dd className="usage-mono-value">
                    {usage.policyRevision === null
                      ? 'None configured'
                      : `rev ${usage.policyRevision}`}
                  </dd>
                </div>
                <div>
                  <dt>Resets (UTC)</dt>
                  <dd className="usage-mono-value">
                    <time dateTime={usage.periodResetAt}>
                      {formatUtcDateTime(usage.periodResetAt)}
                    </time>
                  </dd>
                </div>
                <div>
                  <dt>Snapshot</dt>
                  <dd className="usage-mono-value">
                    <time dateTime={usage.generatedAt}>{formatUtcDateTime(usage.generatedAt)}</time>
                  </dd>
                </div>
              </dl>
            </div>

            <div className="usage-resource-list">
              <UsageResourceRow
                label="Admitted events"
                description="Event items admitted through ingestion validation for this project."
                confirmed={usage.events.confirmed}
                pending={usage.events.pending}
                limit={usage.events.limit}
                remaining={usage.events.remaining}
                isBytes={false}
                mode={usage.mode}
              />
              <UsageResourceRow
                label="Admitted envelope bytes"
                description="Canonical validated envelope UTF-8 payload sizes in binary units (1 MiB = 1,048,576 B)."
                confirmed={usage.bytes.confirmed}
                pending={usage.bytes.pending}
                limit={usage.bytes.limit}
                remaining={usage.bytes.remaining}
                isBytes
                mode={usage.mode}
              />
            </div>

            <p className="usage-reconciliation-note">
              {hasCurrentPending
                ? 'Pending reconciliation includes reserved, publishing, and uncertain reservations that conservatively hold allowance until confirmed or definitively released.'
                : 'No current-period reservations are pending reconciliation. Reserved, publishing, and uncertain envelopes appear here until confirmed or definitively released.'}
            </p>
          </section>

          <section className="settings-key-panel usage-panel" aria-labelledby="usage-env-title">
            <div className="settings-section-heading">
              <div>
                <h2 id="usage-env-title">Environment breakdown</h2>
                <p>Current UTC-month totals grouped from the same admission reservations.</p>
              </div>
            </div>
            {usage.environments.length === 0 ? (
              <p className="usage-empty-note">
                No admitted or pending reservations recorded for the current UTC month.
              </p>
            ) : (
              <div className="usage-table-wrap">
                <table className="usage-table">
                  <caption>Current UTC-month admitted and pending usage by environment</caption>
                  <thead>
                    <tr>
                      <th scope="col">Environment</th>
                      <th scope="col">Admitted events</th>
                      <th scope="col">Pending events</th>
                      <th scope="col">Admitted envelope bytes</th>
                      <th scope="col">Pending bytes</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usage.environments.map((env) => (
                      <tr key={env.environment}>
                        <th scope="row" className="usage-mono-value">
                          {env.environment}
                        </th>
                        <td className="usage-mono-value">
                          <span className="usage-mobile-label" aria-hidden="true">
                            Admitted events
                          </span>
                          {formatExactCount(env.events.confirmed)}
                        </td>
                        <td className="usage-mono-value">
                          <span className="usage-mobile-label" aria-hidden="true">
                            Pending events
                          </span>
                          {formatExactCount(env.events.pending)}
                        </td>
                        <td className="usage-mono-value">
                          <span className="usage-mobile-label" aria-hidden="true">
                            Admitted envelope bytes
                          </span>
                          {formatBinaryBytes(env.bytes.confirmed)}
                          <span className="usage-bytes-exact">
                            {' '}
                            ({formatExactCount(env.bytes.confirmed)} B)
                          </span>
                        </td>
                        <td className="usage-mono-value">
                          <span className="usage-mobile-label" aria-hidden="true">
                            Pending bytes
                          </span>
                          {formatBinaryBytes(env.bytes.pending)}
                          <span className="usage-bytes-exact">
                            {' '}
                            ({formatExactCount(env.bytes.pending)} B)
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="settings-notice usage-disclosure">
            <h2>About these counts</h2>
            <p>
              Numbers come directly from PostgreSQL admission records, not ClickHouse queries. They
              reflect <strong>admitted events</strong> and{' '}
              <strong>canonical validated envelope bytes</strong> — not unique stored events,
              ClickHouse disk bytes, or billable usage. Monthly allowances reset at 00:00 UTC on the
              first day of each month, and quota policies are operator-managed.
            </p>
          </section>
        </>
      ) : null}

      <aside className="settings-next-step usage-footer-actions">
        <div>
          <strong>Ingestion and API reference</strong>
          <span>
            Review the ingestion contract, SDK retry semantics, and product API endpoints.
          </span>
        </div>
        <div className="usage-action-buttons">
          {canManageKeys ? (
            <Link
              className="secondary-button"
              to="/settings"
              search={{ ...scopeSearch, section: 'project' }}
            >
              Manage browser write keys
            </Link>
          ) : null}
          <Link className="secondary-button" to="/api-guide" search={scopeSearch}>
            Open API Guide
          </Link>
        </div>
      </aside>
    </main>
  );
}
