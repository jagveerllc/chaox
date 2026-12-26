/**
 * The geometry of the sweep charts, framework-free: scales, ticks, marker shapes and the "scenes" (positions,
 * paths, colours and labels in CSS pixels) that the SVG components draw. Nothing here touches the DOM.
 */
import type { SweepGoal } from '@/api/types';
import {
  formatMetric,
  goalDistance,
  type HeatmapData,
  type LineChartData,
  type SensitivityData,
} from '../sweep-results';
import { valueText } from '../sweep-spec';

/**
 * Series colours, the shared design's: for lines, bars and dots, always beside a name in a text colour. Never cycled: a
 * chart has at most this many lines.
 */
export const SERIES_COLORS = [
  'var(--color-data-1)',
  'var(--color-data-2)',
  'var(--color-data-3)',
  'var(--color-data-4)',
  'var(--color-data-5)',
  'var(--color-data-6)',
] as const;

/** One marker shape per line, so lines differ by more than colour. */
export const MARKER_SHAPES = [
  'circle',
  'square',
  'triangle',
  'diamond',
  'triangle-down',
  'cross',
] as const;
export type MarkerShape = (typeof MARKER_SHAPES)[number];

/** A step of 1, 2 or 5 × 10^k that cuts `span` into about `target` parts. */
export function niceStep(span: number, target: number): number {
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  const raw = span / Math.max(1, target);
  const power = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / power;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * power;
}

const finiteBound = (v: number) => Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, v));

/** Keep padding and error bars representable even when the full span overflows. */
export function paddedRange(low: number, high: number, margin = 0.06): [number, number] {
  const lo = finiteBound(low);
  const hi = finiteBound(high);
  const pad =
    lo === hi
      ? lo === 0
        ? 1
        : Math.max(Number.MIN_VALUE, Math.abs(lo) * 0.1)
      : Number.isFinite(hi - lo)
        ? (hi - lo) * margin
        : hi * margin - lo * margin;
  return [finiteBound(lo - pad), finiteBound(hi + pad)];
}

/** Position on a linear axis. Halve first only when opposite signs overflow the span. */
export function axisFraction(v: number, lo: number, hi: number): number {
  if (lo === hi) return 0.5;
  if (v <= lo) return 0;
  if (v >= hi) return 1;
  return Number.isFinite(hi - lo) ? (v - lo) / (hi - lo) : (v / 2 - lo / 2) / (hi / 2 - lo / 2);
}

/** Ticks at multiples of a nice step inside [lo, hi]. Bound the number of iterations:
 * a small step added to a large offset may round right back to that offset. */
export function linearTicks(
  lo: number,
  hi: number,
  target: number
): { ticks: number[]; step: number } {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return { ticks: [], step: 1 };
  if (lo === hi) return { ticks: [lo], step: Math.abs(lo) || 1 };
  if (!Number.isFinite(hi - lo)) return { ticks: [lo, 0, hi], step: Math.max(-lo, hi) };

  const desired = Math.max(1, Math.min(1000, Math.round(target) || 1));
  const step = niceStep(hi - lo, desired);
  const first = Math.ceil(lo / step - 1e-9);
  const last = Math.floor(hi / step + 1e-9);
  if (
    !Number.isFinite(step) ||
    step <= 0 ||
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    last - first > 2 * desired + 2
  )
    return { ticks: [lo, hi], step: hi - lo };

  const ticks: number[] = [];
  for (let i = 0; i <= last - first; i++) {
    const v = (first + i) * step;
    const rounded = Number(v.toPrecision(12));
    const tick = Math.min(hi, Math.max(lo, Math.abs(rounded - v) < step * 1e-9 ? rounded : v));
    if (!ticks.length || tick > ticks[ticks.length - 1]) ticks.push(tick);
  }
  return { ticks, step };
}

/** Ticks for a log axis: the powers of ten inside [lo, hi], with 2 and 5 between them when there are few. */
export function logTicks(lo: number, hi: number): number[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
  if (!(lo > 0) || !(hi > lo)) return [lo];
  const first = Math.floor(Math.log10(lo));
  const last = Math.ceil(Math.log10(hi));
  const multiples = last - first <= 2 ? [1, 2, 5] : [1];
  const ticks: number[] = [];
  for (let k = first; k <= last; k++) {
    for (const m of multiples) {
      const v = Number((m * Math.pow(10, k)).toPrecision(12));
      if (v >= lo && v <= hi && (!ticks.length || v > ticks[ticks.length - 1])) ticks.push(v);
    }
  }
  return ticks.length > 0 ? ticks : [lo, hi];
}

/** A tick label: as short as the tick step allows, and with all the digits that tell it from the next one. */
export function formatTick(value: number, step: number): string {
  const abs = Math.abs(value);
  if (abs < step * 1e-9) return '0';
  const place = Math.floor(Math.log10(step) + 1e-9);
  const digits = (count: number): number => Math.max(0, Math.min(12, count));
  if (abs >= 1e6 || abs < 1e-3) {
    return value
      .toExponential(digits(Math.floor(Math.log10(abs) + 1e-9) - place))
      .replace('e+', 'e');
  }
  return value.toFixed(digits(-place));
}

/** An SVG path for a marker of radius `r` centred on (cx, cy). */
export function markerPath(shape: MarkerShape, cx: number, cy: number, r: number): string {
  const p = (x: number, y: number) => `${round(cx + x)},${round(cy + y)}`;
  switch (shape) {
    case 'square':
      return `M${p(-r * 0.85, -r * 0.85)}H${round(cx + r * 0.85)}V${round(cy + r * 0.85)}H${round(cx - r * 0.85)}Z`;
    case 'triangle':
      return `M${p(0, -r * 1.1)}L${p(r, r * 0.75)}L${p(-r, r * 0.75)}Z`;
    case 'triangle-down':
      return `M${p(0, r * 1.1)}L${p(r, -r * 0.75)}L${p(-r, -r * 0.75)}Z`;
    case 'diamond':
      return `M${p(0, -r * 1.15)}L${p(r * 1.15, 0)}L${p(0, r * 1.15)}L${p(-r * 1.15, 0)}Z`;
    case 'cross': {
      const a = r * 0.35;
      return `M${p(-a, -r)}H${round(cx + a)}V${round(cy - a)}H${round(cx + r)}V${round(cy + a)}H${round(cx + a)}V${round(cy + r)}H${round(cx - a)}V${round(cy + a)}H${round(cx - r)}V${round(cy - a)}H${round(cx - a)}Z`;
    }
    default:
      return `M${p(-r, 0)}A${r},${r} 0 1,0 ${p(r, 0)}A${r},${r} 0 1,0 ${p(-r, 0)}Z`;
  }
}

/** At most this many swept values get a tick each (more get nice ticks). */
const MAX_VALUE_TICKS = 10;

/** Positions at least `gap` apart (so labels that wide don't overlap). */
function fitsApart(positions: readonly number[], gap: number): boolean {
  for (let i = 1; i < positions.length; i++)
    if (positions[i] - positions[i - 1] < gap) return false;
  return true;
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

/** About how wide a label is in the charts' 11px monospace font. */
function textWidth(text: string): number {
  return text.length * 6.7;
}

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface Tick {
  pos: number;
  label: string;
}

export interface SceneMarker {
  cx: number;
  cy: number;
  /** The error bar's ends (mean ± std). */
  y1: number;
  y2: number;
  d: string;
  /** The marker's tooltip and accessible name. */
  title: string;
  points: number[];
}

export interface SceneSeries {
  label: string;
  color: string;
  shape: MarkerShape;
  path: string;
  markers: SceneMarker[];
}

export interface LineScene {
  width: number;
  height: number;
  plot: Box;
  xTicks: Tick[];
  yTicks: Tick[];
  series: SceneSeries[];
}

/**
 * The line chart's scene at `width` × `height`: a numeric x (linear, or log when `logX` and every x is positive)
 * or categories, y over every mean ± std, a line, markers and error bars per series. Null with nothing to draw.
 */
export function lineScene(
  data: LineChartData,
  width: number,
  height: number,
  logX = false
): LineScene | null {
  const all = data.series.flatMap((s) => s.points);
  if (all.length === 0) return null;

  // y: every error bar fits, with a little room.
  const [v0, v1] = paddedRange(
    Math.min(...all.map((p) => p.mean - (p.std ?? 0))),
    Math.max(...all.map((p) => p.mean + (p.std ?? 0)))
  );
  const top = 12;
  const bottom = height - 30;
  const y = linearTicks(v0, v1, Math.max(2, Math.floor((bottom - top) / 44)));
  const yLabels = y.ticks.map((v) => formatTick(v, y.step));
  const left = Math.ceil(Math.max(...yLabels.map(textWidth), 12)) + 12;
  const right = width - 14;
  const plot: Box = { left, right, top, bottom };
  const yOf = (v: number) => bottom - axisFraction(v, v0, v1) * (bottom - top);

  // x: numbers on a scale, or one band per category.
  let xOf: (x: unknown) => number;
  let xTicks: Tick[];
  if (data.numericX) {
    const xs = all.map((p) => p.x as number);
    let x0 = Math.min(...xs);
    let x1 = Math.max(...xs);
    const log = logX && x0 > 0;
    if (x1 === x0) {
      if (log) {
        x0 = Math.max(Number.MIN_VALUE, x0 / 2);
        x1 = finiteBound(x1 * 2);
      } else [x0, x1] = paddedRange(x0, x1);
    }
    const f = (v: number) => (log ? Math.log(v) : v);
    // Half a marker of room at each end.
    const inset = 8;
    xOf = (x) =>
      left + inset + axisFraction(f(x as number), f(x0), f(x1)) * (right - left - 2 * inset);
    const swept = [...new Set(xs)].sort((a, b) => a - b);
    const widest = Math.max(...swept.map((v) => textWidth(formatMetric(v)))) + 10;
    if (swept.length <= MAX_VALUE_TICKS && fitsApart(swept.map(xOf), widest)) {
      // A grid's few values: a tick at each value swept.
      xTicks = swept.map((v) => ({ pos: xOf(v), label: formatMetric(v) }));
    } else if (log) {
      xTicks = logTicks(x0, x1).map((v) => ({ pos: xOf(v), label: formatMetric(v) }));
    } else {
      const ticks = linearTicks(x0, x1, Math.max(2, Math.floor((right - left) / 80)));
      xTicks = ticks.ticks.map((v) => ({ pos: xOf(v), label: formatTick(v, ticks.step) }));
    }
  } else {
    const categories: string[] = [];
    for (const s of data.series)
      for (const p of s.points)
        if (!categories.includes(valueText(p.x))) categories.push(valueText(p.x));
    const band = (right - left) / categories.length;
    xOf = (x) => left + band * (categories.indexOf(valueText(x as never)) + 0.5);
    // Every label that fits.
    const widest = Math.max(...categories.map(textWidth)) + 8;
    const every = Math.max(1, Math.ceil(widest / band));
    xTicks = categories
      .map((label, i) => ({ pos: left + band * (i + 0.5), label }))
      .filter((_, i) => i % every === 0);
  }

  const series: SceneSeries[] = data.series.map((s, i) => {
    const shape = MARKER_SHAPES[i % MARKER_SHAPES.length];
    const markers: SceneMarker[] = s.points.map((p) => {
      const cx = xOf(p.x);
      const cy = yOf(p.mean);
      const where = [
        `${data.x} = ${valueText(p.x)}`,
        data.lineParam ? `${data.lineParam} = ${valueText(s.value)}` : '',
      ].filter(Boolean);
      const spread = p.std !== null ? ` ± ${formatMetric(p.std)}` : '';
      return {
        cx: round(cx),
        cy: round(cy),
        y1: round(yOf(p.mean + (p.std ?? 0))),
        y2: round(yOf(p.mean - (p.std ?? 0))),
        d: markerPath(shape, cx, cy, 4.5),
        title: `${where.join(', ')}: ${data.metric} ${formatMetric(p.mean)}${spread} (${p.n} ${p.n === 1 ? 'run' : 'runs'})`,
        points: p.points,
      };
    });
    return {
      label: s.label,
      color: SERIES_COLORS[i % SERIES_COLORS.length],
      shape,
      path: markers.map((m, j) => `${j === 0 ? 'M' : 'L'}${m.cx},${m.cy}`).join(''),
      markers,
    };
  });

  return {
    width,
    height,
    plot,
    xTicks: xTicks.filter((t) => t.pos >= left - 1 && t.pos <= right + 1),
    yTicks: y.ticks.map((v, i) => ({ pos: round(yOf(v)), label: yLabels[i] })),
    series,
  };
}

export interface SearchScene {
  width: number;
  height: number;
  plot: Box;
  xTicks: Tick[];
  yTicks: Tick[];
  /** A dot per try that gave the number. */
  tries: { point: number; cx: number; cy: number; title: string }[];
  /** The best number so far, a step down (or up, or nearer) at each better try. */
  best: string;
  /** Where the number to come near is. */
  target: number | null;
  log: boolean;
}

/** A search's numbers are on a log scale when they are all positive and this many times apart. */
const LOG_FROM = 100;

/**
 * The tries of a search at `width` × `height`: the goal's number of each, in the order they were chosen, and the best so
 * far. Null while no try has one.
 */
export function searchScene(
  goals: readonly (number | null)[],
  goal: SweepGoal,
  width: number,
  height: number
): SearchScene | null {
  const tries = goals.flatMap((value, point) => (value === null ? [] : [{ point, value }]));
  if (tries.length === 0) return null;
  const near = typeof goal.aim === 'number' ? goal.aim : null;
  const values = [...tries.map((t) => t.value), ...(near === null ? [] : [near])];
  const low = Math.min(...values);
  const high = Math.max(...values);
  const log = low > 0 && high / low >= LOG_FROM;
  const f = (v: number) => (log ? Math.log(v) : v);
  const [v0, v1] = paddedRange(f(low), f(high));
  const top = 12;
  const bottom = height - 30;
  const yOf = (v: number) => bottom - axisFraction(f(v), v0, v1) * (bottom - top);
  const y = linearTicks(v0, v1, Math.max(2, Math.floor((bottom - top) / 44)));
  const yTicks = log
    ? logTicks(low, high).map((v) => ({ pos: round(yOf(v)), label: formatMetric(v) }))
    : y.ticks.map((v) => ({ pos: round(yOf(v)), label: formatTick(v, y.step) }));
  const left = Math.ceil(Math.max(...yTicks.map((t) => textWidth(t.label)), 12)) + 12;
  const right = width - 14;
  const inset = 8;
  const last = Math.max(goals.length - 1, 1);
  const xOf = (n: number) => left + inset + axisFraction(n, 0, last) * (right - left - 2 * inset);
  const x = linearTicks(0, last, Math.max(2, Math.floor((right - left) / 80)));

  let best = '';
  let nearest = Infinity;
  for (const { point, value } of tries) {
    const distance = goalDistance(goal, value)!;
    if (distance >= nearest) continue;
    nearest = distance;
    const [cx, cy] = [round(xOf(point)), round(yOf(value))];
    best += best ? `H${cx}V${cy}` : `M${cx},${cy}`;
  }
  return {
    width,
    height,
    plot: { left, right, top, bottom },
    xTicks: x.ticks.filter(Number.isInteger).map((n) => ({ pos: xOf(n), label: String(n) })),
    yTicks,
    tries: tries.map(({ point, value }) => ({
      point,
      cx: round(xOf(point)),
      cy: round(yOf(value)),
      title: `Point ${point}: ${goal.metric} ${formatMetric(value)}`,
    })),
    best: `${best}H${round(xOf(last))}`,
    target: near === null ? null : round(yOf(near)),
    log,
  };
}

// Viridis (matplotlib), 33 stops as rrggbb: the player's default palette for grids.
const VIRIDIS =
  '440154470d6048186a482374472d7b4537814240863e49893b528b375b8d33638d2f6b8e2c728e297a8e26828e23898e21918c1f988b1fa08822a78528ae8032b67a3fbc734ec36b5ec96270cf5784d44b98d83eaddc30c2df23d8e219ece51bfde725';

/** Viridis at `t` in [0, 1], interpolated between its stops. */
export function viridis(t: number): string {
  const stops = VIRIDIS.length / 6;
  const x = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0)) * (stops - 1);
  const lo = Math.min(Math.floor(x), stops - 2);
  const f = x - lo;
  const channel = (k: number) => {
    const a = parseInt(VIRIDIS.slice(lo * 6 + k * 2, lo * 6 + k * 2 + 2), 16);
    const b = parseInt(VIRIDIS.slice((lo + 1) * 6 + k * 2, (lo + 1) * 6 + k * 2 + 2), 16);
    return Math.round(a + (b - a) * f);
  };
  return `rgb(${channel(0)},${channel(1)},${channel(2)})`;
}

export interface SceneCell {
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
  /** The value written in the cell when it fits, and its colour (dark on light cells). */
  text: string | null;
  textFill: string;
  title: string;
  points: number[];
}

export interface HeatScene {
  width: number;
  height: number;
  plot: Box;
  cells: SceneCell[];
  xLabels: Tick[];
  yLabels: Tick[];
  /** The colour scale's gradient stops and its ends. */
  legend: { stops: { offset: string; color: string }[]; min: string; max: string; top: number };
}

/**
 * The heatmap's scene at `width`: one cell per (x, y) category with results, coloured by its mean on viridis
 * (low dark, high light), 2px apart; the first y category at the bottom; a colour scale under the plot.
 */
export function heatScene(data: HeatmapData, width: number): HeatScene | null {
  const cols = data.x.labels.length;
  const rows = data.y.labels.length;
  if (data.cells.length === 0 || cols === 0 || rows === 0) return null;
  const left = Math.ceil(Math.min(160, Math.max(...data.y.labels.map(textWidth), 12))) + 12;
  const right = width - 8;
  const top = 8;
  const cellW = (right - left) / cols;
  const cellH = Math.max(18, Math.min(36, 240 / rows));
  const bottom = top + rows * cellH;
  const t = (v: number) => axisFraction(v, data.min, data.max);
  const gap = 2;

  const cells: SceneCell[] = data.cells.map((cell) => {
    const x = left + cell.col * cellW;
    const y = bottom - (cell.row + 1) * cellH;
    const value = formatMetric(cell.mean);
    const fits = cellW - gap >= textWidth(value) + 6 && cellH - gap >= 16;
    const spread = cell.std !== null ? ` ± ${formatMetric(cell.std)}` : '';
    return {
      x: round(x + gap / 2),
      y: round(y + gap / 2),
      w: round(Math.max(1, cellW - gap)),
      h: round(cellH - gap),
      fill: viridis(t(cell.mean)),
      text: fits ? value : null,
      textFill: t(cell.mean) > 0.55 ? '#0b0f15' : '#e6ebf2',
      title: `${data.x.name} ${data.x.labels[cell.col]}, ${data.y.name} ${data.y.labels[cell.row]}: ${data.metric} ${formatMetric(cell.mean)}${spread} (${cell.n} ${cell.n === 1 ? 'run' : 'runs'})`,
      points: cell.points,
    };
  });

  const widest = Math.max(...data.x.labels.map(textWidth)) + 8;
  const every = Math.max(1, Math.ceil(widest / cellW));
  const xLabels = data.x.labels
    .map((label, i) => ({ pos: round(left + cellW * (i + 0.5)), label }))
    .filter((_, i) => i % every === 0);
  const yEvery = Math.max(1, Math.ceil(14 / cellH));
  const yLabels = data.y.labels
    .map((label, i) => ({ pos: round(bottom - cellH * (i + 0.5)), label }))
    .filter((_, i) => i % yEvery === 0);
  const legendTop = bottom + 30;
  return {
    width,
    height: legendTop + 34,
    plot: { left, right, top, bottom },
    cells,
    xLabels,
    yLabels,
    legend: {
      stops: Array.from({ length: 9 }, (_, i) => ({
        offset: `${(i / 8) * 100}%`,
        color: viridis(i / 8),
      })),
      min: formatMetric(data.min),
      max: formatMetric(data.max),
      top: legendTop,
    },
  };
}

export interface TornadoRow {
  name: string;
  /** The row's centre line. */
  y: number;
  /** The bar, from the lowest to the highest mean. */
  x: number;
  w: number;
  /** The values at each end, outside the bar. */
  low: Tick;
  high: Tick;
  title: string;
}

export interface TornadoScene {
  width: number;
  height: number;
  plot: Box;
  /** Where the parameters' names end (right-aligned). */
  nameX: number;
  barHeight: number;
  rows: TornadoRow[];
  ticks: Tick[];
  /** The overall mean's dashed line (`pos`) and its label, centred at `labelPos` (kept inside the chart). */
  overall: Tick & { labelPos: number };
}

/** Each value's share as a whole percentage ("< 1%" for a small one that isn't 0). */
export function percentText(share: number): string {
  const pct = Math.round(share * 100);
  return pct === 0 && share > 0 ? '< 1%' : `${pct}%`;
}

/**
 * The tornado chart's scene at `width`: a row per parameter (largest effect first) with its name, a bar from its
 * lowest to its highest mean and the value at each end; a dashed line at the overall mean; a value axis below.
 */
export function tornadoScene(data: SensitivityData, width: number): TornadoScene | null {
  if (data.effects.length === 0) return null;
  const nameWidth = Math.ceil(
    Math.min(160, Math.max(...data.effects.map((e) => textWidth(e.name)), 12))
  );
  const endWidth = Math.ceil(
    Math.min(
      110,
      Math.max(...data.effects.flatMap((e) => [textWidth(e.low.label), textWidth(e.high.label)]))
    )
  );
  const left = nameWidth + 16 + endWidth + 6;
  const right = Math.max(left + 60, width - 8 - endWidth - 6);
  const top = 22;
  const rowHeight = 28;
  const barHeight = 14;
  const bottom = top + data.effects.length * rowHeight;

  const [v0, v1] = paddedRange(data.min, data.max, 0.04);
  const xOf = (v: number) => left + axisFraction(v, v0, v1) * (right - left);
  const axis = linearTicks(v0, v1, Math.max(2, Math.floor((right - left) / 90)));

  const rows: TornadoRow[] = data.effects.map((effect, i) => {
    const y = top + rowHeight * (i + 0.5);
    const x0 = xOf(effect.low.mean);
    const x1 = xOf(effect.high.mean);
    // An effect of (almost) nothing is still a visible 2px bar, centred.
    const w = Math.max(2, x1 - x0);
    const x = x1 - x0 < 2 ? (x0 + x1) / 2 - 1 : x0;
    const at = (label: string) => `${effect.name} ${label}`;
    return {
      name: effect.name,
      y: round(y),
      x: round(x),
      w: round(w),
      low: { pos: round(x - 6), label: effect.low.label },
      high: { pos: round(x + w + 6), label: effect.high.label },
      title: `${effect.name}: ${data.metric} ${formatMetric(effect.low.mean)} at ${at(effect.low.label)}, ${formatMetric(effect.high.mean)} at ${at(effect.high.label)}${effect.binned ? ' (bins)' : ''}; ${percentText(effect.share)} of the spread between points.`,
    };
  });

  const overallX = xOf(data.overall);
  const overallLabel = `mean ${formatMetric(data.overall)}`;
  const half = textWidth(overallLabel) / 2;
  return {
    width,
    height: bottom + 24,
    plot: { left, right, top, bottom },
    nameX: nameWidth + 8,
    barHeight,
    rows,
    ticks: axis.ticks
      .map((v) => ({ pos: round(xOf(v)), label: formatTick(v, axis.step) }))
      .filter((t) => t.pos >= left - 1 && t.pos <= right + 1),
    overall: {
      pos: round(overallX),
      label: overallLabel,
      labelPos: round(Math.max(half + 2, Math.min(width - half - 2, overallX))),
    },
  };
}
