import { formatNumber } from '@jagveerllc/platform/i18n';
import type {
  ParamValue,
  ParamValues,
  Sweep,
  SweepGoal,
  SweepRunRow,
  SweepSpec,
  SweepStatus,
} from '@/api/types';
import { ENDED_SWEEP_STATUSES } from '@/api/types';
import { looksLogSpaced, valueText } from './sweep-spec';

/** Mean, standard deviation (over seeds; n − 1), min and max of a metric at a point, over `n` runs. */
export interface Stats {
  n: number;
  mean: number;
  std: number | null;
  min: number;
  max: number;
}

/** The words for a goal: `lowest infected error`, `peak nearest 200`. */
export function goalText(goal: SweepGoal): string {
  return typeof goal.aim === 'number'
    ? `${goal.metric} nearest ${formatMetric(goal.aim)}`
    : `${goal.aim ?? 'lowest'} ${goal.metric}`;
}

/** How far a number is from the goal (lower is better); null without one. */
export function goalDistance(goal: SweepGoal, value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof goal.aim === 'number') return Math.abs(value - goal.aim);
  return goal.aim === 'highest' ? -value : value;
}

/** One point of the sweep: its parameters, its runs (one per seed) and each metric's statistics. */
export interface SweepPoint {
  point: number;
  params: ParamValues;
  runs: SweepRunRow[];
  /** Completed runs eligible for this comparison. */
  n: number;
  /** Runs that failed or errored. */
  failed: number;
  stats: Record<string, Stats | null>;
  /** A search's: the goal's number, the average over all its seeds; null when a run didn't give it (or not yet). */
  goal?: number | null;
}

/** Only completed runs that reached the sweep's common end time are compared. */
export function eligible(row: SweepRunRow): boolean {
  return row.status === 'completed' && row.eligibility === 'common';
}
const FAILED_STATUSES = new Set(['failed', 'error']);

export function isActiveSweep(sweep: Pick<Sweep, 'status'>): boolean {
  return !ENDED_SWEEP_STATUSES.includes(sweep.status);
}

/** A sweep's runs in words, for a list: the main count, then the runs without a result and those never run. */
export interface SweepProgress {
  /** Going: "3/8 done" (ended runs). Ended: "0/8 with a result", so canceled runs never read as done. */
  main: string;
  /** "3 without a result" (failed or canceled), or null. */
  failed: string | null;
  /** Ended early: "5 not run" (never started), or null. */
  notRun: string | null;
}

export function sweepProgress(
  sweep: Pick<Sweep, 'status' | 'total' | 'done' | 'failed'>
): SweepProgress {
  const failed = sweep.failed > 0 ? `${sweep.failed} without a result` : null;
  if (isActiveSweep(sweep))
    return { main: `${sweep.done}/${sweep.total} done`, failed, notRun: null };
  const notRun = sweep.total - sweep.done;
  return {
    main: `${Math.max(0, sweep.done - sweep.failed)}/${sweep.total} with a result`,
    failed,
    notRun: notRun > 0 ? `${notRun} not run` : null,
  };
}

const SWEEP_STATUS_LABELS: Record<SweepStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  partial: 'Partial',
  canceled: 'Canceled',
  failed: 'Failed',
};

export function sweepStatusLabel(status: SweepStatus): string {
  return SWEEP_STATUS_LABELS[status] ?? status;
}

/** Green done, red failed, amber partial or waiting, blue running. */
export function sweepStatusBadge(status: SweepStatus): string {
  switch (status) {
    case 'completed':
      return 'badge-success';
    case 'failed':
      return 'badge-danger';
    case 'running':
      return 'badge-info';
    case 'canceled':
      return '';
    default:
      return 'badge-warning';
  }
}

/** `24 runs: 8 points × 3 seeds` (grid), `60 runs: 20 samples × 3 seeds` (random), `60 runs: 60 tries × 1 seed` (search). */
export function sweepSizeText(sweep: Pick<Sweep, 'total' | 'spec'>): string {
  const seeds = seedCount(sweep.spec);
  const runs = `${formatNumber(sweep.total)} ${sweep.total === 1 ? 'run' : 'runs'}`;
  if (!seeds) return runs;
  const points = Math.round(sweep.total / seeds);
  return `${runs}: ${pointsText(sweep.spec.mode, points)} × ${seeds} ${seeds === 1 ? 'seed' : 'seeds'}`;
}

/** `8 points`, `20 samples`, `60 tries`. */
export function pointsText(mode: SweepSpec['mode'], count: number): string {
  const [one, many] = {
    grid: ['point', 'points'],
    random: ['sample', 'samples'],
    search: ['try', 'tries'],
  }[mode];
  return `${formatNumber(count)} ${count === 1 ? one : many}`;
}

export function seedCount(spec: SweepSpec): number {
  return Array.isArray(spec.seeds)
    ? spec.seeds.length
    : typeof spec.seeds === 'number'
      ? spec.seeds
      : 0;
}

/** The swept parameters, in the spec's order, with their values as the spec gives them. */
export function sweptParams(spec: SweepSpec): { name: string; log: boolean }[] {
  return Object.entries(spec.axes ?? {}).map(([name, axis]) => ({
    name,
    log: !Array.isArray(axis) && axis.log === true,
  }));
}

/** The swept parameters, on a log scale when their range was one or their values are spaced like one. */
export function axisScales(
  spec: SweepSpec,
  points: readonly SweepPoint[]
): { name: string; log: boolean }[] {
  return sweptParams(spec).map(({ name, log }) => ({
    name,
    log: log || looksLogSpaced(distinctValues(points, name)),
  }));
}

/** `beta: 0.1 to 0.5 (5, log) · n: 100, 200 · 3 seeds · 500 steps`. */
export function specSummary(spec: SweepSpec): string {
  const axes = Object.entries(spec.axes ?? {}).map(([name, axis]) => {
    if (Array.isArray(axis)) {
      const shown = axis.slice(0, 6).map((v) => valueText(v));
      return `${name}: ${shown.join(', ')}${axis.length > 6 ? `, … (${axis.length})` : ''}`;
    }
    const extra = [
      spec.mode !== 'grid' || !axis.count ? '' : String(axis.count),
      axis.log ? 'log' : '',
    ]
      .filter(Boolean)
      .join(', ');
    return `${name}: ${axis.from} to ${axis.to}${extra ? ` (${extra})` : ''}`;
  });
  const seeds = Array.isArray(spec.seeds)
    ? `seeds ${spec.seeds.join(', ')}`
    : `${spec.seeds} ${spec.seeds === 1 ? 'seed' : 'seeds'}`;
  return [
    spec.goal ? `search for the ${goalText(spec.goal)}` : '',
    ...axes,
    spec.mode === 'random' && spec.samples ? `${spec.samples} random samples` : '',
    spec.mode === 'search' && spec.samples ? pointsText('search', spec.samples) : '',
    spec.sampleSeed !== undefined ? `sample seed ${spec.sampleSeed}` : '',
    seeds,
    spec.steps ? `${formatNumber(spec.steps)} steps` : '',
    spec.dt ? `dt ${spec.dt}` : '',
    spec.kind === 'batch' ? 'batch' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

// Neumaier summation also handles a larger term arriving after a smaller partial sum.
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const total = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - total + value : value - total + sum;
    sum = total;
  }
  return sum + correction;
}

/** Mean, sample standard deviation (unknown for one value), min and max; null for no values. */
export function stats(values: readonly number[]): Stats | null {
  const n = values.length;
  if (n === 0) return null;
  const min = values.reduce((a, b) => Math.min(a, b));
  const max = values.reduce((a, b) => Math.max(a, b));
  const scale = Math.max(Math.abs(min), Math.abs(max));
  let mean = compensatedSum(values) / n;
  if (!Number.isFinite(mean)) {
    const scaledMean = compensatedSum(values.map((v) => v / scale)) / n;
    mean = Math.min(1, Math.max(-1, scaledMean)) * scale;
  }
  let squares = 0;
  for (const v of values) squares += (v - mean) ** 2;
  let std = n > 1 ? Math.sqrt(squares / (n - 1)) : null;
  if (std !== null && (!Number.isFinite(std) || (std === 0 && min !== max))) {
    const scaled = values.reduce((s, v) => s + (v / scale - mean / scale) ** 2, 0);
    std = scale * Math.sqrt(scaled / (n - 1));
    if (!Number.isFinite(std)) std = null;
  }
  return { n, mean, std, min, max };
}

/**
 * The value columns, in order: the server's (`columns`) when it gave them, else the spec's metrics first; then any
 * other the rows have, as they first name them.
 */
export function metricNames(
  rows: readonly SweepRunRow[],
  spec?: SweepSpec,
  columns?: readonly string[] | null
): string[] {
  const names = new Set<string>(columns ?? spec?.metrics ?? []);
  for (const row of rows) for (const name of Object.keys(row.values ?? {})) names.add(name);
  return [...names];
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * The rows grouped by point (in point order), with each metric's statistics over the runs that ended with a result, and
 * a search's `goals`.
 */
export function aggregatePoints(
  rows: readonly SweepRunRow[],
  metrics: readonly string[],
  goals?: readonly (number | null)[] | null
): SweepPoint[] {
  const byPoint = new Map<number, SweepRunRow[]>();
  for (const row of rows) {
    const list = byPoint.get(row.point);
    if (list) list.push(row);
    else byPoint.set(row.point, [row]);
  }
  return [...byPoint.entries()]
    .sort(([a], [b]) => a - b)
    .map(([point, runs]) => {
      const results = runs.filter(eligible);
      const statsByMetric: Record<string, Stats | null> = Object.create(null) as Record<
        string,
        Stats | null
      >;
      for (const metric of metrics) {
        statsByMetric[metric] = stats(results.map((run) => run.values?.[metric]).filter(finite));
      }
      return {
        point,
        params: runs[0].params ?? {},
        runs: [...runs].sort((a, b) => a.seed - b.seed),
        n: results.length,
        failed: runs.filter((run) => FAILED_STATUSES.has(run.status)).length,
        stats: statsByMetric,
        ...(goals ? { goal: goals[point] ?? null } : {}),
      };
    });
}

export type SortKey =
  | { kind: 'point' }
  | { kind: 'param'; name: string }
  | { kind: 'metric'; name: string }
  /** A search's points by how near they came to the goal: the best first. */
  | { kind: 'goal'; goal: SweepGoal }
  | { kind: 'n' };

function compareValues(
  a: ParamValue | number | null | undefined,
  b: ParamValue | number | null | undefined
): number {
  // Missing values sort last either way round.
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  return String(a).localeCompare(String(b), 'en', { numeric: true });
}

/** The points sorted by a column (a metric by its mean); points without a value go last in both directions. */
export function sortPoints(
  points: readonly SweepPoint[],
  key: SortKey,
  descending: boolean
): SweepPoint[] {
  const value = (p: SweepPoint): ParamValue | number | null | undefined => {
    switch (key.kind) {
      case 'point':
        return p.point;
      case 'n':
        return p.n;
      case 'param':
        return p.params[key.name];
      case 'metric':
        return p.stats[key.name]?.mean ?? null;
      case 'goal':
        return goalDistance(key.goal, p.goal);
    }
  };
  return [...points].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va === null || va === undefined || vb === null || vb === undefined)
      return compareValues(va, vb);
    const order = compareValues(va, vb);
    return (descending ? -order : order) || a.point - b.point;
  });
}

export type BestGoal = 'max' | 'min';

/** `12.35 ± 0.4`; just the mean for one run; an en dash for none. */
export function formatStats(s: Stats | null | undefined): string {
  if (!s) return '–';
  const mean = formatMetric(s.mean);
  return s.n > 1 && s.std !== null ? `${mean} ± ${formatMetric(s.std)}` : mean;
}

/** 4 significant digits; whole numbers as they are; very large or small numbers in exponent form. */
export function formatMetric(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value) && Math.abs(value) < 1e9) return String(value);
  const abs = Math.abs(value);
  if (abs !== 0 && (abs >= 1e6 || abs < 1e-3)) return value.toExponential(2).replace('e+', 'e');
  return String(Number(value.toPrecision(4)));
}

// ---------------------------------------------------------------------------
// Chart data
// ---------------------------------------------------------------------------

/** A parameter is numeric when every value the sweep took is a number. */
export function isNumericParam(points: readonly SweepPoint[], name: string): boolean {
  return points.length > 0 && points.every((p) => typeof p.params[name] === 'number');
}

/** The distinct values a parameter took, sorted. */
export function distinctValues(points: readonly SweepPoint[], name: string): ParamValue[] {
  const seen = new Map<string, ParamValue>();
  for (const p of points) {
    const v = p.params[name];
    if (v !== undefined && v !== null) seen.set(`${typeof v}:${String(v)}`, v);
  }
  return [...seen.values()].sort((a, b) => compareValues(a, b));
}

/**
 * The most lines a chart draws: one per series colour, never cycled (a parameter with more values can't split
 * a chart into lines).
 */
export const MAX_LINES = 6;

/** One marker of a line: the mean of a metric over the runs at `x`, with the standard deviation over them. */
export interface LinePoint {
  x: ParamValue;
  mean: number;
  std: number | null;
  n: number;
  /** The sweep points it pools (one, unless other swept parameters vary too). */
  points: number[];
}

export interface LineSeries {
  /** The line's value of the second parameter; null when there is only one line. */
  value: ParamValue | null;
  label: string;
  points: LinePoint[];
}

export interface LineChartData {
  metric: string;
  x: string;
  numericX: boolean;
  lineParam: string | null;
  series: LineSeries[];
  /** Other swept parameters, pooled into each marker. */
  pooled: string[];
}

function key(value: ParamValue | undefined): string {
  return `${typeof value}:${String(value)}`;
}

/**
 * A metric against parameter `x`, one line per value of `lineParam` (when given). Each marker pools the runs of
 * every point with that x (and line value): the other swept parameters' values and the seeds alike.
 */
export function lineChartData(
  points: readonly SweepPoint[],
  metric: string,
  x: string,
  lineParam: string | null,
  swept: readonly string[]
): LineChartData {
  const numericX = isNumericParam(points, x);
  const lineValues = lineParam ? distinctValues(points, lineParam) : [null];
  const series: LineSeries[] = lineValues.map((value) => {
    const groups = new Map<string, { x: ParamValue; values: number[]; points: number[] }>();
    for (const p of points) {
      if (lineParam && key(p.params[lineParam]) !== key(value ?? undefined)) continue;
      const xv = p.params[x];
      if (xv === undefined || xv === null) continue;
      const k = key(xv);
      let group = groups.get(k);
      if (!group) {
        group = { x: xv, values: [], points: [] };
        groups.set(k, group);
      }
      group.points.push(p.point);
      for (const run of p.runs) {
        const v = run.values?.[metric];
        if (eligible(run) && finite(v)) group.values.push(v);
      }
    }
    const linePoints: LinePoint[] = [];
    for (const group of groups.values()) {
      const s = stats(group.values);
      if (s)
        linePoints.push({ x: group.x, mean: s.mean, std: s.std, n: s.n, points: group.points });
    }
    linePoints.sort((a, b) => compareValues(a.x, b.x));
    return {
      value,
      label: lineParam ? `${lineParam} = ${valueText(value)}` : metric,
      points: linePoints,
    };
  });
  return {
    metric,
    x,
    numericX,
    lineParam,
    series: series.filter((s) => s.points.length > 0),
    pooled: swept.filter((name) => name !== x && name !== lineParam),
  };
}

/** The most rows or columns a heatmap shows before it bins a numeric parameter. */
export const MAX_HEATMAP_BINS = 12;

/** One heatmap axis: categories (each value, or bins of a numeric parameter). */
export interface HeatAxis {
  name: string;
  labels: string[];
  /** Which category a value falls in; -1 for none. */
  index: (value: ParamValue | undefined) => number;
  binned: boolean;
}

export interface HeatCell {
  col: number;
  row: number;
  mean: number;
  std: number | null;
  n: number;
  points: number[];
}

export interface HeatmapData {
  metric: string;
  x: HeatAxis;
  y: HeatAxis;
  cells: HeatCell[];
  min: number;
  max: number;
  pooled: string[];
}

/**
 * A parameter's heatmap axis: its values, or for a numeric parameter with more than {@link MAX_HEATMAP_BINS}
 * values (random sweeps), that many equal bins (on a log scale for a log axis).
 */
export function heatAxis(points: readonly SweepPoint[], name: string, log = false): HeatAxis {
  const values = distinctValues(points, name);
  const numeric = isNumericParam(points, name);
  if (!numeric || values.length <= MAX_HEATMAP_BINS) {
    const keys = values.map((v) => key(v));
    return {
      name,
      labels: values.map((v) => valueText(v)),
      index: (value) => keys.indexOf(key(value)),
      binned: false,
    };
  }
  const nums = values as number[];
  const useLog = log && nums[0] > 0;
  const f = (v: number) => (useLog ? Math.log(v) : v);
  const lo = f(nums[0]);
  const hi = f(nums[nums.length - 1]);
  const bins = MAX_HEATMAP_BINS;
  const edge = (i: number) => {
    const u = lo + ((hi - lo) * i) / bins;
    return useLog ? Math.exp(u) : u;
  };
  const labels = Array.from(
    { length: bins },
    (_, i) => `${formatMetric(edge(i))}–${formatMetric(edge(i + 1))}`
  );
  return {
    name,
    labels,
    index: (value) => {
      if (typeof value !== 'number' || (useLog && value <= 0)) return -1;
      const u = (f(value) - lo) / (hi - lo || 1);
      return Math.max(0, Math.min(bins - 1, Math.floor(u * bins)));
    },
    binned: true,
  };
}

/** The mean of a metric over the runs in each (x, y) cell; cells without results are left out. */
export function heatmapData(
  points: readonly SweepPoint[],
  metric: string,
  x: string,
  y: string,
  swept: readonly { name: string; log: boolean }[]
): HeatmapData {
  const log = (name: string) => swept.find((s) => s.name === name)?.log ?? false;
  const xAxis = heatAxis(points, x, log(x));
  const yAxis = heatAxis(points, y, log(y));
  const groups = new Map<
    string,
    { col: number; row: number; values: number[]; points: number[] }
  >();
  for (const p of points) {
    const col = xAxis.index(p.params[x]);
    const row = yAxis.index(p.params[y]);
    if (col < 0 || row < 0) continue;
    const k = `${col},${row}`;
    let group = groups.get(k);
    if (!group) {
      group = { col, row, values: [], points: [] };
      groups.set(k, group);
    }
    group.points.push(p.point);
    for (const run of p.runs) {
      const v = run.values?.[metric];
      if (eligible(run) && finite(v)) group.values.push(v);
    }
  }
  const cells: HeatCell[] = [];
  for (const group of groups.values()) {
    const s = stats(group.values);
    if (s)
      cells.push({
        col: group.col,
        row: group.row,
        mean: s.mean,
        std: s.std,
        n: s.n,
        points: group.points,
      });
  }
  const means = cells.map((c) => c.mean);
  return {
    metric,
    x: xAxis,
    y: yAxis,
    cells,
    min: means.length ? Math.min(...means) : 0,
    max: means.length ? Math.max(...means) : 0,
    pooled: swept.map((s) => s.name).filter((name) => name !== x && name !== y),
  };
}

/** A metric's mean at one value (or bin) of a swept parameter, over the points there. */
export interface EffectLevel {
  label: string;
  mean: number;
  /** How many points (with a result) have this value. */
  points: number;
}

/** A swept parameter's main effect on a metric. */
export interface ParamEffect {
  name: string;
  /** Its values (or bins) that have results, in order. */
  levels: EffectLevel[];
  /** The values with the lowest and the highest mean. */
  low: EffectLevel;
  high: EffectLevel;
  /** `high.mean − low.mean`. */
  range: number;
  /** The share (0–1) of the spread of the points' means that this parameter's values account for (η²). */
  share: number;
  binned: boolean;
}

export interface SensitivityData {
  metric: string;
  /** The mean of the points' means. */
  overall: number;
  /** The points with a result for the metric. */
  points: number;
  /** Largest range first. */
  effects: ParamEffect[];
  /** The lowest and highest level mean of any parameter (and the overall mean). */
  min: number;
  max: number;
}

/**
 * Which swept parameters move a metric most (main effects, for a tornado chart): for each parameter, the mean of
 * the points' means at each of its values (bins for a numeric parameter with many values, as in the heatmap), so
 * each value is averaged over the other parameters. A point counts once whatever its number of seeds. Null when
 * fewer than two points have a result; a parameter with results at fewer than two values is left out.
 */
export function sensitivityData(
  points: readonly SweepPoint[],
  metric: string,
  swept: readonly { name: string; log: boolean }[]
): SensitivityData | null {
  const withResult = points.filter((p) => p.stats[metric]);
  if (withResult.length < 2) return null;
  const means = withResult.map((p) => p.stats[metric]!.mean);
  const overall = means.reduce((a, b) => a + b, 0) / means.length;
  const effects: ParamEffect[] = [];
  for (const { name, log } of swept) {
    const axis = heatAxis(withResult, name, log);
    const groups = axis.labels.map((label) => ({ label, sum: 0, n: 0 }));
    const counted: number[] = [];
    withResult.forEach((p, i) => {
      const k = axis.index(p.params[name]);
      if (k < 0) return;
      groups[k].sum += means[i];
      groups[k].n++;
      counted.push(means[i]);
    });
    const levels: EffectLevel[] = groups
      .filter((g) => g.n > 0)
      .map((g) => ({ label: g.label, mean: g.sum / g.n, points: g.n }));
    if (levels.length < 2) continue;
    let low = levels[0];
    let high = levels[0];
    for (const level of levels) {
      if (level.mean < low.mean) low = level;
      if (level.mean > high.mean) high = level;
    }
    const center = counted.reduce((a, b) => a + b, 0) / counted.length;
    const total = counted.reduce((s, m) => s + (m - center) ** 2, 0);
    const between = levels.reduce((s, l) => s + l.points * (l.mean - center) ** 2, 0);
    effects.push({
      name,
      levels,
      low,
      high,
      range: high.mean - low.mean,
      share: total > 0 ? Math.min(1, between / total) : 0,
      binned: axis.binned,
    });
  }
  effects.sort((a, b) => b.range - a.range || a.name.localeCompare(b.name));
  const ends = effects.flatMap((e) => [e.low.mean, e.high.mean]);
  return {
    metric,
    overall,
    points: withResult.length,
    effects,
    min: Math.min(overall, ...ends),
    max: Math.max(overall, ...ends),
  };
}
