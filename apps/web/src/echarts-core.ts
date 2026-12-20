import { BarChart, LineChart } from 'echarts/charts';
import {
  BrushComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from 'echarts/components';
import { init, use, type EChartsCoreOption, type EChartsType } from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';

use([
  BarChart,
  LineChart,
  BrushComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  CanvasRenderer,
]);

export { init };
export type { EChartsCoreOption, EChartsType };

export interface ChartThemeColors {
  readonly ink: string;
  readonly muted: string;
  readonly faint: string;
  readonly hairline: string;
  readonly border: string;
  readonly surface: string;
  readonly violet: string;
  readonly cyan: string;
  readonly good: string;
  readonly danger: string;
  readonly page: string;
  readonly telemetry: string;
}

function readToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = styles.getPropertyValue(name).trim();
  return value.length > 0 ? value : fallback;
}

export function readChartThemeColors(): ChartThemeColors {
  if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
    return {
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
  }
  const styles = getComputedStyle(document.documentElement);
  return {
    ink: readToken(styles, '--ink', '#24252b'),
    muted: readToken(styles, '--muted', '#61616c'),
    faint: readToken(styles, '--faint', '#73737f'),
    hairline: readToken(styles, '--hairline', '#e2e2e7'),
    border: readToken(styles, '--border', '#c9c9d2'),
    surface: readToken(styles, '--surface', '#ffffff'),
    violet: readToken(styles, '--violet', '#5850df'),
    cyan: readToken(styles, '--cyan', '#12a8c4'),
    good: readToken(styles, '--good', '#087f5b'),
    danger: readToken(styles, '--danger', '#a52b3a'),
    page: readToken(styles, '--page', '#627894'),
    telemetry: readToken(styles, '--telemetry', '#52647d'),
  };
}
