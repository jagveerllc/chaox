/**
 * Compare runs: what the comparison shows, framework-free. Each run's metrics.csv read into per-metric series (every
 * value counted for last, min, max and mean; at most MAX_SERIES_POINTS kept to draw), the parameters that differ, and
 * the chart's scene (one line per run over simulation time, in the sweep charts' colours and marker shapes).
 */
import type { ParamValue, ParamValues, Run } from '@/api/types';
import {
  MARKER_SHAPES,
  SERIES_COLORS,
  formatTick,
  axisFraction,
  paddedRange,
  linearTicks,
  markerPath,
  type Box,
  type MarkerShape,
  type Tick,
} from '@/features/sweeps/charts/chart-geometry';
import { formatMetric } from '@/features/sweeps/sweep-results';
import { changesText } from '@/features/simulations/run-changes';
import { valueText } from '@/features/sweeps/sweep-spec';

/** Runs a comparison takes: two to six (one colour and marker shape each). */
export const MIN_COMPARE = 2;
export const MAX_COMPARE = SERIES_COLORS.length;
/** Points of a series drawn, at most (every value still counts for its statistics). */
export const MAX_SERIES_POINTS = 400;
/** The largest metrics.csv read for a comparison. */
export const MAX_METRICS_BYTES = 32 * 1024 * 1024;

/** A run's recording can be compared: it ended and has one. */
export function isComparable(run: Pick<Run, 'hasRecording' | 'status'>): boolean {
  return run.hasRecording && ['completed', 'time_limit', 'failed', 'canceled'].includes(run.status);
}

/** One metric of one run: `[t, value]` points to draw (null: a non-finite value) and statistics over every value. */
export interface MetricSeries {
  points: [number, number | null][];
  last: number | null;
  min: number | null;
  max: number | null;
  mean: number | null;
  rows: number;
}

type ForEachMetricRow = (
  text: string,
  row: (step: number, t: number, name: string, value: number | null) => void
) => number;

/**
 * A run's metrics.csv as one series per metric, in the order they first appear. `forEach` is @chaox/player's
 * `forEachMetricRow` (passed in, so the player loads only when a comparison opens).
 */
export function readMetrics(
  text: string,
  forEach: ForEachMetricRow,
  maxPoints = MAX_SERIES_POINTS
): Map<string, MetricSeries> {
  const rows = new Map<string, { t: number[]; v: (number | null)[] }>();
  forEach(text, (_step, t, name, value) => {
    let series = rows.get(name);
    if (!series) rows.set(name, (series = { t: [], v: [] }));
    series.t.push(t);
    series.v.push(value);
  });
  const result = new Map<string, MetricSeries>();
  for (const [name, { t, v }] of rows) {
    let min: number | null = null;
    let max: number | null = null;
    let sum = 0;
    let count = 0;
    for (const value of v) {
      if (value === null) continue;
      min = min === null ? value : Math.min(min, value);
      max = max === null ? value : Math.max(max, value);
      sum += value;
      count++;
    }
    let mean = count > 0 ? sum / count : null;
    if (mean !== null && !Number.isFinite(mean)) {
      const scale = Math.max(Math.abs(min ?? 0), Math.abs(max ?? 0));
      const scaled = v.reduce<number>((s, value) => s + (value ?? 0) / scale, 0);
      mean = Math.min(1, Math.max(-1, scaled / count)) * scale;
    }
    result.set(name, {
      points: pickIndices(t.length, maxPoints).map((i) => [t[i], v[i]]),
      last: v.length > 0 ? v[v.length - 1] : null,
      min,
      max,
      mean,
      rows: v.length,
    });
  }
  return result;
}

/** At most `count` indices of `n`, evenly spaced, first and last included (as C12 picks a run's points). */
export function pickIndices(n: number, count: number): number[] {
  if (n <= count) return Array.from({ length: n }, (_, i) => i);
  if (count <= 0) return [];
  if (count === 1) return [n - 1];
  const picked: number[] = [];
  for (let i = 0; i < count; i++) {
    const index = Math.round((i * (n - 1)) / (count - 1));
    if (picked[picked.length - 1] !== index) picked.push(index);
  }
  return picked;
}

/** Values compare as JSON: 1 and 1.0 are the same, true and 1 aren't. */
function same(a: ParamValue | undefined, b: ParamValue | undefined): boolean {
  return a === b || (typeof a === typeof b && JSON.stringify(a) === JSON.stringify(b));
}

export interface ParamRow {
  name: string;
  /** Each run's value, in run order (undefined: the run has none). */
  values: (ParamValue | undefined)[];
  differs: boolean;
}

/**
 * The runs' parameters, sorted by name, with whether they differ, then the run settings that differ (seed always,
 * steps and dt when they do) and what changed while they ran, as rows of their own after them.
 */
export function paramRows(
  runs: Pick<Run, 'params' | 'changes' | 'seed' | 'steps' | 'dt'>[]
): ParamRow[] {
  const params = runs.map((run) => (run.params ?? {}) as ParamValues);
  const names = [...new Set(params.flatMap((p) => Object.keys(p)))].sort();
  const row = (name: string, values: (ParamValue | undefined)[]): ParamRow => ({
    name,
    values,
    differs: values.some((v) => v === undefined) || values.some((v) => !same(values[0], v)),
  });
  const rows = names.map((name) =>
    row(
      name,
      params.map((p) => (Object.hasOwn(p, name) ? p[name] : undefined))
    )
  );
  const settings: ParamRow[] = [
    row(
      'seed',
      runs.map((run) => run.seed)
    ),
  ];
  for (const key of ['steps', 'dt'] as const) {
    const values = runs.map((run) => run[key] ?? undefined);
    if (values.some((v) => v !== undefined)) settings.push(row(key, values));
  }
  if (runs.some((run) => run.changes?.length))
    settings.push(
      row(
        'changes',
        runs.map((run) => changesText(run.changes ?? []) || 'none')
      )
    );
  return [...rows, ...settings.filter((r) => ['seed', 'changes'].includes(r.name) || r.differs)];
}

/** A parameter value for a table cell. */
export function paramText(value: ParamValue | undefined): string {
  return value === undefined ? '—' : valueText(value);
}

/** The metric names of every run, in the order the runs recorded them (run by run). */
export function metricNames(metrics: (Map<string, MetricSeries> | null)[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const run of metrics)
    for (const name of run?.keys() ?? [])
      if (!seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
  return names;
}

/** A statistic for a table cell. */
export function statText(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : formatMetric(value);
}

// ---------------------------------------------------------------------------
// The chart
// ---------------------------------------------------------------------------

export interface CompareSeriesInput {
  label: string;
  points: [number, number | null][];
}

export interface CompareSceneSeries {
  label: string;
  color: string;
  shape: MarkerShape;
  path: string;
  /** The marker on the run's last value (null: it has none). */
  end: { cx: number; cy: number; d: string; title: string } | null;
}

export interface CompareScene {
  width: number;
  height: number;
  plot: Box;
  x0: number;
  x1: number;
  xTicks: Tick[];
  yTicks: Tick[];
  series: CompareSceneSeries[];
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * One metric over simulation time: a line per run (`series[i]` in run `i`'s colour and marker shape, broken where a
 * value is null), a marker on each run's last value, y over every value with a little room. Null with nothing to draw.
 */
export function compareScene(
  metric: string,
  series: (CompareSeriesInput | null)[],
  width: number,
  height: number
): CompareScene | null {
  const finite = series.flatMap((s) =>
    (s?.points ?? []).filter((p): p is [number, number] => p[1] !== null)
  );
  if (finite.length === 0) return null;

  const [v0, v1] = paddedRange(
    Math.min(...finite.map((p) => p[1])),
    Math.max(...finite.map((p) => p[1]))
  );
  let x0 = Math.min(...finite.map((p) => p[0]));
  let x1 = Math.max(...finite.map((p) => p[0]));
  if (x1 === x0) [x0, x1] = paddedRange(x0, x1);

  const top = 12;
  const bottom = height - 30;
  const y = linearTicks(v0, v1, Math.max(2, Math.floor((bottom - top) / 44)));
  const yLabels = y.ticks.map((v) => formatTick(v, y.step));
  const left = Math.ceil(Math.max(...yLabels.map((l) => l.length * 6.7), 12)) + 12;
  const right = width - 14;
  const yOf = (v: number) => bottom - axisFraction(v, v0, v1) * (bottom - top);
  const xOf = (t: number) => left + axisFraction(t, x0, x1) * (right - left);
  const x = linearTicks(x0, x1, Math.max(2, Math.floor((right - left) / 80)));

  const scene: CompareSceneSeries[] = [];
  series.forEach((s, i) => {
    if (!s) return;
    const shape = MARKER_SHAPES[i % MARKER_SHAPES.length];
    let path = '';
    let pen = false;
    let last: [number, number] | null = null;
    for (const [t, v] of s.points) {
      if (v === null) {
        pen = false;
        continue;
      }
      path += `${pen ? 'L' : 'M'}${round(xOf(t))},${round(yOf(v))}`;
      pen = true;
      last = [t, v];
    }
    scene.push({
      label: s.label,
      color: SERIES_COLORS[i % SERIES_COLORS.length],
      shape,
      path,
      end: last
        ? {
            cx: round(xOf(last[0])),
            cy: round(yOf(last[1])),
            d: markerPath(shape, xOf(last[0]), yOf(last[1]), 4.5),
            title: `${s.label}: ${metric} ${formatMetric(last[1])} at t = ${formatMetric(last[0])}`,
          }
        : null,
    });
  });

  return {
    width,
    height,
    x0,
    x1,
    plot: { left, right, top, bottom },
    xTicks: x.ticks
      .map((v) => ({ pos: round(xOf(v)), label: formatTick(v, x.step) }))
      .filter((t) => t.pos >= left - 1 && t.pos <= right + 1),
    yTicks: y.ticks.map((v, i) => ({ pos: round(yOf(v)), label: yLabels[i] })),
    series: scene,
  };
}

/** A run's label in a comparison: A, B, C... */
export function runLetter(index: number): string {
  return String.fromCharCode(65 + index);
}
