/** The axes of a chart: ticks and their numbers, grid lines, and where on the canvas a number is. */

import { formatTick } from '../format';
import type { CanvasTheme } from './theme';
import { multiples, niceStep } from './viewport';

export interface AxisRange {
  lo: number;
  hi: number;
  /** What the axis measures, written beside it. */
  label?: string;
  /** The least distance between two ticks: 1 for counts. */
  least?: number;
  /** False leaves the ticks out, for a chart that writes its own. */
  ticks?: boolean;
}

/** Where on the canvas the plot between the axes is (CSS pixels). */
export interface PlotArea {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** The plot's edges on the canvas and the range of numbers between them. */
export class Axes implements PlotArea {
  constructor(
    readonly left: number,
    readonly right: number,
    readonly top: number,
    readonly bottom: number,
    readonly x0: number,
    readonly x1: number,
    readonly y0: number,
    readonly y1: number,
  ) {}

  x(value: number): number {
    return this.left + ((value - this.x0) / (this.x1 - this.x0 || 1)) * (this.right - this.left);
  }

  y(value: number): number {
    return this.bottom - ((value - this.y0) / (this.y1 - this.y0 || 1)) * (this.bottom - this.top);
  }

  /** The number at a canvas x, at most the axis' ends. */
  xAt(px: number): number {
    const u = (px - this.left) / Math.max(1, this.right - this.left);
    return this.x0 + Math.max(0, Math.min(1, u)) * (this.x1 - this.x0);
  }
}

const LABEL_HEIGHT = 14;
/** The ends of the longest axis: the distance between them is still a number. */
const FARTHEST = Number.MAX_VALUE / 4;

/**
 * The axis for values from `lo` to `hi`, with some room around them. Values that differ in their last digits only (a
 * total that stays the same) count as equal, and get an axis around them.
 */
export function axisAround(lo: number, hi: number): { lo: number; hi: number } {
  const size = Math.max(Math.abs(lo), Math.abs(hi));
  const room = hi - lo > size * 1e-12 ? (hi - lo) * 0.06 : size * 0.1 || 1;
  return { lo: Math.max(-FARTHEST, lo - room), hi: Math.min(FARTHEST, hi + room) };
}

/** The numbers written along the y axis, and the step between them. */
function yNumbers(height: number, y: AxisRange): { ticks: number[]; step: number } {
  const count = Math.max(2, Math.min(8, Math.floor(height / 40)));
  const step = Math.max(y.least ?? 0, niceStep(y.hi - y.lo, count));
  return { ticks: multiples(y.lo, y.hi, step), step };
}

/** The plot that the axes leave room for: their numbers are on its left and under it. */
export function plotArea(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: CanvasTheme,
  x: AxisRange,
  y: AxisRange,
): PlotArea {
  ctx.font = `10px ${theme.mono}`;
  const { ticks, step } = yNumbers(height, y);
  const widths = ticks.map((v) => ctx.measureText(formatTick(v, step)).width);
  return {
    left: Math.ceil(Math.max(0, ...widths)) + 10,
    right: width - 8,
    top: 8 + (y.label ? LABEL_HEIGHT + 4 : 0),
    bottom: height - 18 - (x.label ? LABEL_HEIGHT : 0),
  };
}

/** Draws both axes on a `width` x `height` canvas, around `area`, and returns them. */
export function drawAxes(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  theme: CanvasTheme,
  x: AxisRange,
  y: AxisRange,
  area = plotArea(ctx, width, height, theme, x, y),
): Axes {
  const { left, right, top, bottom } = area;
  const axes = new Axes(left, right, top, bottom, x.lo, x.hi, y.lo, y.hi);
  const { ticks: yTicks, step: yStep } = yNumbers(height, y);
  ctx.font = `10px ${theme.mono}`;

  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  ctx.fillStyle = theme.label;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.beginPath();
  for (const v of yTicks) {
    const py = Math.round(axes.y(v)) + 0.5;
    ctx.moveTo(left, py);
    ctx.lineTo(right, py);
    ctx.fillText(formatTick(v, yStep), left - 6, py);
  }
  if (x.ticks !== false) {
    const xStep = Math.max(x.least ?? 0, niceStep(x.hi - x.lo, Math.max(2, Math.floor((right - left) / 90))));
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const v of multiples(x.lo, x.hi, xStep)) {
      const px = Math.round(axes.x(v)) + 0.5;
      ctx.moveTo(px, top);
      ctx.lineTo(px, bottom);
      const text = formatTick(v, xStep);
      // The last number sits left of its line rather than over the edge.
      ctx.fillText(text, Math.min(px, width - 2 - ctx.measureText(text).width / 2), bottom + 5);
    }
  }
  ctx.stroke();
  ctx.strokeStyle = theme.axis;
  ctx.beginPath();
  ctx.moveTo(left, Math.round(bottom) + 0.5);
  ctx.lineTo(right, Math.round(bottom) + 0.5);
  ctx.stroke();

  ctx.font = `11px ${theme.sans}`;
  if (y.label) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(fitText(ctx, y.label, width - 12), 6, 5);
  }
  if (x.label) {
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.fillText(fitText(ctx, x.label, right - 6), right, height - 3);
  }
  return axes;
}

/** `text`, cut with an ellipsis to fit `maxWidth` in the context's current font. */
export function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${text.slice(0, lo)}…` : '';
}
