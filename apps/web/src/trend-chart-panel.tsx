import { lazy, Suspense, useState } from 'react';

import { SpectroIcon } from './spectro-icons.js';
import {
  formatUtcShort,
  TIMESERIES_INTERVAL_MS,
  type TimeseriesInterval,
} from './timeseries-query.js';
import type { TrendChartSeries } from './trend-chart-canvas.js';

const LazyTrendChartCanvas = lazy(async () => {
  const module = await import('./trend-chart-canvas.js');
  return { default: module.TrendChartCanvas };
});

export interface TrendTableColumn {
  readonly key: string;
  readonly label: string;
  readonly format: (bucketIndex: number) => string;
}

export interface TrendChartPanelProps {
  readonly title: string;
  readonly summary: string;
  readonly ariaLabel: string;
  readonly interval: TimeseriesInterval;
  readonly timestamps: readonly number[];
  readonly series: readonly TrendChartSeries[];
  readonly tableColumns: readonly TrendTableColumn[];
  readonly isCustomWindow: boolean;
  readonly isLoading?: boolean;
  readonly errorMessage?: string | undefined;
  readonly note?: string | undefined;
  readonly secondaryAxisLabel?: string | undefined;
  readonly onSelectRange?: ((fromMs: number, toMs: number) => void) | undefined;
  readonly onResetWindow?: (() => void) | undefined;
}

export function TrendChartPanel({
  title,
  summary,
  ariaLabel,
  interval,
  timestamps,
  series,
  tableColumns,
  isCustomWindow,
  isLoading = false,
  errorMessage,
  note,
  secondaryAxisLabel,
  onSelectRange,
  onResetWindow,
}: TrendChartPanelProps) {
  const [selectedStart, setSelectedStart] = useState<string>('');
  const [selectedEnd, setSelectedEnd] = useState<string>('');

  const applyKeyboardRange = (): void => {
    if (!onSelectRange || timestamps.length === 0) return;
    const startIdx = selectedStart === '' ? 0 : Number(selectedStart);
    const endIdx = selectedEnd === '' ? timestamps.length - 1 : Number(selectedEnd);
    if (!Number.isInteger(startIdx) || !Number.isInteger(endIdx)) return;
    const lo = Math.max(0, Math.min(timestamps.length - 1, Math.min(startIdx, endIdx)));
    const hi = Math.max(0, Math.min(timestamps.length - 1, Math.max(startIdx, endIdx)));
    const from = timestamps[lo];
    const endBucket = timestamps[hi];
    if (from === undefined || endBucket === undefined) return;
    onSelectRange(from, endBucket + TIMESERIES_INTERVAL_MS[interval] - 1);
  };

  return (
    <section className="trend-panel" aria-label={title}>
      <header className="trend-panel-header">
        <div>
          <h2>{title}</h2>
          <p>{summary}</p>
        </div>
        <div className="trend-panel-meta">
          <span className="trend-interval-badge">UTC · {interval}</span>
          {isCustomWindow && onResetWindow ? (
            <button className="secondary-button" type="button" onClick={onResetWindow}>
              Reset custom window
            </button>
          ) : null}
        </div>
      </header>

      {isLoading ? (
        <output className="trend-state">Loading UTC trend buckets…</output>
      ) : errorMessage ? (
        <div className="trend-state trend-error" role="alert">
          <strong>Trend unavailable.</strong>
          <span>{errorMessage}</span>
        </div>
      ) : timestamps.length === 0 ? (
        <div className="trend-state">No UTC buckets in the selected range.</div>
      ) : (
        <>
          <Suspense fallback={<div className="trend-chart-fallback">Loading chart…</div>}>
            <LazyTrendChartCanvas
              ariaLabel={ariaLabel}
              interval={interval}
              timestamps={timestamps}
              series={series}
              secondaryAxisLabel={secondaryAxisLabel}
              onSelectRange={onSelectRange}
            />
          </Suspense>

          {note ? <p className="trend-note">{note}</p> : null}

          <div className="trend-controls-row">
            {onSelectRange && timestamps.length > 1 ? (
              <div className="trend-keyboard-zoom" aria-label="Keyboard bucket window selector">
                <label className="trend-zoom-field">
                  <span className="trend-zoom-label">From bucket</span>
                  <span className="select-filter">
                    <select
                      aria-label="Zoom start bucket"
                      value={selectedStart}
                      onChange={(event) => setSelectedStart(event.currentTarget.value)}
                    >
                      <option value="">First</option>
                      {timestamps.map((timestamp, index) => (
                        <option key={timestamp} value={String(index)}>
                          {formatUtcShort(timestamp)} UTC
                        </option>
                      ))}
                    </select>
                    <SpectroIcon name="chevron" size={16} />
                  </span>
                </label>
                <label className="trend-zoom-field">
                  <span className="trend-zoom-label">To bucket</span>
                  <span className="select-filter">
                    <select
                      aria-label="Zoom end bucket"
                      value={selectedEnd}
                      onChange={(event) => setSelectedEnd(event.currentTarget.value)}
                    >
                      <option value="">Last</option>
                      {timestamps.map((timestamp, index) => (
                        <option key={timestamp} value={String(index)}>
                          {formatUtcShort(timestamp)} UTC
                        </option>
                      ))}
                    </select>
                    <SpectroIcon name="chevron" size={16} />
                  </span>
                </label>
                <button className="secondary-button" type="button" onClick={applyKeyboardRange}>
                  Apply window
                </button>
              </div>
            ) : null}

            <details className="trend-table-details">
              <summary>View bucket data table ({timestamps.length} UTC buckets)</summary>
              <div className="table-scroll">
                <table className="trend-table">
                  <thead>
                    <tr>
                      <th scope="col">Bucket start (UTC)</th>
                      {tableColumns.map((column) => (
                        <th scope="col" key={column.key}>
                          {column.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {timestamps.map((timestamp, index) => (
                      <tr key={timestamp}>
                        <th scope="row">{formatUtcShort(timestamp)} UTC</th>
                        {tableColumns.map((column) => (
                          <td key={column.key}>{column.format(index)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </div>
        </>
      )}
    </section>
  );
}
