import { useEffect, useRef, useState } from 'react';

import {
  init,
  readChartThemeColors,
  type EChartsCoreOption,
  type EChartsType,
} from './echarts-core.js';
import {
  formatUtcBucketLabel,
  formatUtcShort,
  TIMESERIES_INTERVAL_MS,
  type TimeseriesInterval,
} from './timeseries-query.js';

export type TrendSeriesTone = 'primary' | 'secondary' | 'danger' | 'good' | 'neutral';

export interface TrendChartSeries {
  readonly id: string;
  readonly name: string;
  readonly type: 'bar' | 'line';
  readonly data: readonly (number | null)[];
  readonly unit?: string;
  readonly tone?: TrendSeriesTone;
  readonly yAxisIndex?: 0 | 1;
  readonly dashed?: boolean;
  readonly stack?: string;
}

export interface TrendChartCanvasProps {
  readonly ariaLabel: string;
  readonly interval: TimeseriesInterval;
  readonly timestamps: readonly number[];
  readonly series: readonly TrendChartSeries[];
  readonly height?: number;
  readonly secondaryAxisLabel?: string | undefined;
  readonly onSelectRange?: ((fromMs: number, toMs: number) => void) | undefined;
}

function resolveColor(
  tone: TrendSeriesTone | undefined,
  index: number,
  colors: ReturnType<typeof readChartThemeColors>,
): string {
  switch (tone) {
    case 'primary':
      return colors.violet;
    case 'secondary':
      return colors.cyan;
    case 'danger':
      return colors.danger;
    case 'good':
      return colors.good;
    case 'neutral':
      return colors.page;
    default: {
      const palette = [
        colors.page,
        colors.violet,
        colors.cyan,
        colors.telemetry,
        colors.good,
        colors.danger,
        colors.muted,
        colors.border,
      ];
      return palette[index % palette.length] ?? colors.page;
    }
  }
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handleChange = (event: MediaQueryListEvent): void => {
      setReduced(event.matches);
    };
    media.addEventListener('change', handleChange);
    return () => {
      media.removeEventListener('change', handleChange);
    };
  }, []);

  return reduced;
}

function useDocumentThemeColors(): ReturnType<typeof readChartThemeColors> {
  const [colors, setColors] =
    useState<ReturnType<typeof readChartThemeColors>>(readChartThemeColors);

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const observer = new MutationObserver(() => {
      setColors(readChartThemeColors());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return colors;
}

export function escapeTooltipHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeCssColor(value: string | undefined, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  if (
    /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/.test(trimmed)
  ) {
    return trimmed;
  }
  return fallback;
}

export function buildTrendChartOption(input: {
  readonly interval: TimeseriesInterval;
  readonly timestamps: readonly number[];
  readonly series: readonly TrendChartSeries[];
  readonly colors: ReturnType<typeof readChartThemeColors>;
  readonly reducedMotion: boolean;
  readonly secondaryAxisLabel?: string | undefined;
}): EChartsCoreOption {
  const hasSecondaryAxis = input.series.some((item) => item.yAxisIndex === 1);
  const labels = input.timestamps.map((timestamp) =>
    formatUtcBucketLabel(timestamp, input.interval),
  );
  const yAxes: Record<string, unknown>[] = [
    {
      type: 'value',
      splitNumber: 3,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: input.colors.faint, fontSize: 11 },
      splitLine: { lineStyle: { color: input.colors.hairline, type: 'dashed' } },
    },
  ];
  if (hasSecondaryAxis) {
    yAxes.push({
      type: 'value',
      name: input.secondaryAxisLabel,
      nameTextStyle: { color: input.colors.faint, fontSize: 10 },
      splitNumber: 3,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: input.colors.faint, fontSize: 11 },
      splitLine: { show: false },
    });
  }

  return {
    animation: !input.reducedMotion,
    animationDuration: input.reducedMotion ? 0 : 160,
    animationDurationUpdate: input.reducedMotion ? 0 : 120,
    grid: {
      left: 42,
      right: hasSecondaryAxis ? 48 : 16,
      top: 26,
      bottom: 24,
      containLabel: false,
    },
    legend: {
      top: 0,
      left: 0,
      itemWidth: 10,
      itemHeight: 6,
      textStyle: { color: input.colors.muted, fontSize: 11 },
    },
    tooltip: {
      trigger: 'axis',
      backgroundColor: input.colors.surface,
      borderColor: input.colors.border,
      borderWidth: 1,
      textStyle: { color: input.colors.ink, fontSize: 12 },
      formatter: (params: unknown) => {
        const items = Array.isArray(params) ? params : [];
        const first = items[0] as { dataIndex?: number } | undefined;
        const index = typeof first?.dataIndex === 'number' ? first.dataIndex : -1;
        const timestamp = input.timestamps[index];
        const header =
          timestamp === undefined
            ? ''
            : `<div style="margin-bottom:4px;font-weight:600">${escapeTooltipHtml(formatUtcShort(timestamp))} UTC</div>`;
        const lines = items.map((entry) => {
          const record = entry as {
            seriesName?: string;
            seriesIndex?: number;
            value?: number | null;
            color?: string;
          };
          const unit = input.series[record.seriesIndex ?? -1]?.unit;
          const formatted =
            record.value === null || record.value === undefined
              ? 'No samples'
              : unit === 'ratio'
                ? `${(record.value * 100).toFixed(1)}%`
                : unit === 'score'
                  ? record.value.toFixed(3)
                  : unit
                    ? `${Math.round(record.value).toLocaleString()} ${unit}`
                    : record.value.toLocaleString();
          const dotColor = safeCssColor(record.color, input.colors.page);
          const safeName = escapeTooltipHtml(record.seriesName ?? '');
          const safeValue = escapeTooltipHtml(formatted);
          return `<div><span style="display:inline-block;margin-right:6px;border-radius:50%;width:8px;height:8px;background-color:${dotColor}"></span>${safeName}: <strong>${safeValue}</strong></div>`;
        });
        return `${header}${lines.join('')}`;
      },
    },
    brush: {
      toolbox: [],
      xAxisIndex: 'all',
      brushType: 'lineX',
      brushMode: 'single',
      transformable: false,
      brushStyle: {
        borderWidth: 1,
        color: 'rgba(88, 80, 223, 0.10)',
        borderColor: input.colors.violet,
      },
    },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: input.colors.hairline } },
      axisTick: { show: false },
      axisLabel: { color: input.colors.faint, fontSize: 11, hideOverlap: true },
    },
    yAxis: yAxes,
    series: input.series.map((item, index) => {
      const color = resolveColor(item.tone, index, input.colors);
      if (item.type === 'bar') {
        return {
          name: item.name,
          type: 'bar',
          data: item.data,
          yAxisIndex: item.yAxisIndex ?? 0,
          stack: item.stack,
          barMaxWidth: 20,
          itemStyle: { color, borderRadius: item.stack ? [0, 0, 0, 0] : [2, 2, 0, 0] },
        };
      }
      return {
        name: item.name,
        type: 'line',
        data: item.data,
        yAxisIndex: item.yAxisIndex ?? 0,
        connectNulls: false,
        showSymbol: item.data.length <= 24,
        symbolSize: 4,
        smooth: false,
        lineStyle: {
          color,
          width: 1.75,
          type: item.dashed ? 'dashed' : 'solid',
        },
        itemStyle: { color },
      };
    }),
  };
}

export function extractBrushRange(
  event: unknown,
  timestamps: readonly number[],
  interval: TimeseriesInterval,
): { readonly from: number; readonly to: number } | undefined {
  const areas = (event as { areas?: unknown } | undefined)?.areas;
  if (!Array.isArray(areas) || areas.length === 0) return undefined;
  const firstArea = areas[0] as { coordRange?: unknown } | undefined;
  const range = firstArea?.coordRange;
  if (!Array.isArray(range) || range.length !== 2) return undefined;
  const rawStart = Number(range[0]);
  const rawEnd = Number(range[1]);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || timestamps.length === 0) {
    return undefined;
  }
  const startIndex = Math.max(
    0,
    Math.min(timestamps.length - 1, Math.round(Math.min(rawStart, rawEnd))),
  );
  const endIndex = Math.max(
    0,
    Math.min(timestamps.length - 1, Math.round(Math.max(rawStart, rawEnd))),
  );
  const from = timestamps[startIndex];
  const endBucket = timestamps[endIndex];
  if (from === undefined || endBucket === undefined) return undefined;
  const to = endBucket + TIMESERIES_INTERVAL_MS[interval] - 1;
  return { from, to };
}

export function TrendChartCanvas({
  ariaLabel,
  interval,
  timestamps,
  series,
  height = 176,
  secondaryAxisLabel,
  onSelectRange,
}: TrendChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const onSelectRangeRef = useRef(onSelectRange);
  const timestampsRef = useRef(timestamps);
  const intervalRef = useRef(interval);
  const reducedMotion = usePrefersReducedMotion();
  const colors = useDocumentThemeColors();

  useEffect(() => {
    onSelectRangeRef.current = onSelectRange;
    timestampsRef.current = timestamps;
    intervalRef.current = interval;
  }, [onSelectRange, timestamps, interval]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    const chart = init(element, undefined, { renderer: 'canvas' });
    chartRef.current = chart;

    chart.on('brushEnd', (params: unknown) => {
      const callback = onSelectRangeRef.current;
      if (!callback) return;
      const selected = extractBrushRange(params, timestampsRef.current, intervalRef.current);
      if (selected) {
        chart.dispatchAction({ type: 'brush', areas: [] });
        callback(selected.from, selected.to);
      }
    });

    const resizeObserver =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            chart.resize();
          })
        : undefined;
    resizeObserver?.observe(element);

    return () => {
      resizeObserver?.disconnect();
      chartRef.current = null;
      chart.dispose();
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const option = buildTrendChartOption({
      interval,
      timestamps,
      series,
      colors,
      reducedMotion,
      secondaryAxisLabel,
    });
    chart.setOption(option, { notMerge: true });
    if (onSelectRange) {
      chart.dispatchAction({
        type: 'takeGlobalCursor',
        key: 'brush',
        brushOption: { brushType: 'lineX', brushMode: 'single' },
      });
    }
  }, [interval, timestamps, series, colors, reducedMotion, secondaryAxisLabel, onSelectRange]);

  return (
    <section aria-label={ariaLabel}>
      <div
        ref={containerRef}
        className="trend-chart-canvas"
        style={{ height: `${height}px`, width: '100%' }}
      />
    </section>
  );
}
