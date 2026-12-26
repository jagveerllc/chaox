/**
 * Line charts of metric series over time t. The lines are drawn into a cached layer when the data, size or theme
 * change; moving the cursor (playback position or hover) only redraws the cursor over that layer. Long series
 * are reduced to min/max per pixel column while drawing, so a chart costs O(points) without allocating.
 */

import type { ChangeMark } from '../changes';
import type { Series } from '../store';
import type { Measured } from '../types';
import { type Axes, axisAround, drawAxes, fitText } from './axes';
import { Surface } from './surface';
import type { CanvasTheme } from './theme';

export interface ChartLine {
  series: Series | undefined;
  color: string;
  /** Drawn as dots over the line. */
  measured: Measured | null;
}

export class ChartView {
  readonly surface: Surface;
  private layer: HTMLCanvasElement | null = null;
  private layerKey = '';
  private axes: Axes | null = null;

  constructor(parent: HTMLElement, onResize: () => void, maxPixelRatio?: number) {
    this.surface = new Surface(parent, onResize, 'cxp-canvas cxp-chart-canvas', maxPixelRatio);
  }

  destroy(): void {
    this.surface.destroy();
  }

  /**
   * Draws the lines (cached by `version`) and a cursor at time `cursor` (null for none). `marks` are where somebody
   * changed a parameter: the cursor says what, near one.
   */
  draw(
    lines: ChartLine[],
    version: string,
    theme: CanvasTheme,
    themeKey: string,
    cursor: number | null,
    marks: readonly ChangeMark[] = [],
  ): void {
    const s = this.surface;
    const ctx = s.ctx;
    if (!ctx || s.width === 0 || s.height === 0) return;
    const key = `${version}|${s.width}x${s.height}@${s.dpr}|${themeKey}|${lines.map((l) => l.color).join()}|${marks.length}`;
    if (key !== this.layerKey || !this.layer) {
      this.layerKey = key;
      this.renderLayer(lines, theme, marks);
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.drawImage(this.layer!, 0, 0);
    const f = this.axes;
    if (!f || cursor === null || !Number.isFinite(cursor)) return;
    ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    const x = f.x(cursor);
    if (x < f.right) {
      // Dim what comes after the cursor.
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = theme.plot;
      ctx.fillRect(Math.max(f.left, x), f.top - 2, f.right - Math.max(f.left, x) + 2, f.bottom - f.top + 4);
      ctx.globalAlpha = 1;
    }
    if (x < f.left - 0.5 || x > f.right + 0.5) return;
    ctx.strokeStyle = theme.highlight;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, f.top);
    ctx.lineTo(Math.round(x) + 0.5, f.bottom);
    ctx.stroke();
    for (const line of lines) {
      const series = line.series;
      if (!series || series.length === 0) continue;
      const i = lastAtOrBeforeT(series, cursor);
      if (i < 0) continue;
      const v = series.values[i]!;
      if (Number.isNaN(v)) continue;
      ctx.fillStyle = line.color;
      ctx.beginPath();
      ctx.arc(f.x(series.ts[i]!), f.y(v), 3, 0, Math.PI * 2);
      ctx.fill();
    }
    this.describeMark(ctx, f, marks, x, theme);
  }

  /** What changed at the mark nearest to `x`, over the top of the plot. */
  private describeMark(
    ctx: CanvasRenderingContext2D,
    f: Axes,
    marks: readonly ChangeMark[],
    x: number,
    theme: CanvasTheme,
  ): void {
    let near: ChangeMark | null = null;
    let best = 6;
    for (const mark of marks) {
      const distance = Math.abs(f.x(mark.t) - x);
      if (distance <= best) [near, best] = [mark, distance];
    }
    if (!near) return;
    ctx.font = `10.5px ${theme.mono}`;
    const text = fitText(ctx, near.text, f.right - f.left - 12);
    const width = ctx.measureText(text).width + 10;
    const left = Math.max(f.left, Math.min(f.right - width, f.x(near.t) + 6));
    ctx.fillStyle = theme.surface;
    ctx.fillRect(left, f.top, width, 17);
    ctx.strokeStyle = theme.axis;
    ctx.lineWidth = 1;
    ctx.strokeRect(left + 0.5, f.top + 0.5, width - 1, 16);
    ctx.fillStyle = theme.fg;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, left + 5, f.top + 9);
  }

  /** The time under a canvas x coordinate (CSS pixels), for hover. */
  timeAt(x: number): number | null {
    return this.axes?.xAt(x) ?? null;
  }

  private renderLayer(lines: ChartLine[], theme: CanvasTheme, marks: readonly ChangeMark[]): void {
    const s = this.surface;
    if (!this.layer) this.layer = document.createElement('canvas');
    const layer = this.layer;
    layer.width = s.canvas.width;
    layer.height = s.canvas.height;
    const ctx = layer.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    ctx.fillStyle = theme.plot;
    ctx.fillRect(0, 0, s.width, s.height);

    let t0 = Infinity;
    let t1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (const { series, measured } of lines) {
      if (!series || series.length === 0) continue;
      // The chart covers all that was measured, so what the run doesn't reach shows too.
      for (let i = 0; measured && i < measured.t.length; i++) {
        t0 = Math.min(t0, measured.t[i]!);
        t1 = Math.max(t1, measured.t[i]!);
        v0 = Math.min(v0, measured.values[i]!);
        v1 = Math.max(v1, measured.values[i]!);
      }
      t0 = Math.min(t0, series.ts[0]!);
      t1 = Math.max(t1, series.ts[series.length - 1]!);
      if (series.min <= series.max) {
        v0 = Math.min(v0, series.min);
        v1 = Math.max(v1, series.max);
      }
    }
    if (!(t0 <= t1) || !(v0 <= v1)) {
      this.axes = null;
      ctx.font = `10px ${theme.mono}`;
      ctx.fillStyle = theme.label;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No data yet', s.width / 2, s.height / 2);
      return;
    }
    if (t1 === t0) t1 = t0 + Math.max(1, Math.abs(t0) * 0.1);
    const f = drawAxes(ctx, s.width, s.height, theme, { lo: t0, hi: t1 }, axisAround(v0, v1));
    this.axes = f;
    this.drawMarks(ctx, f, marks, theme);

    // Lines.
    ctx.save();
    ctx.beginPath();
    ctx.rect(f.left - 2, f.top - 2, f.right - f.left + 4, f.bottom - f.top + 4);
    ctx.clip();
    ctx.lineWidth = 1.75;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const line of lines) {
      if (line.series && line.series.length > 0) this.drawLine(ctx, f, line.series, line.color);
    }
    ctx.restore();
    for (const line of lines) {
      if (line.measured && line.series && line.series.length > 0) this.drawMeasured(ctx, f, line, theme);
    }
  }

  /** A dashed line with a triangle on top where a parameter changed; those too close together are one. */
  private drawMarks(ctx: CanvasRenderingContext2D, f: Axes, marks: readonly ChangeMark[], theme: CanvasTheme): void {
    ctx.strokeStyle = ctx.fillStyle = theme.label;
    ctx.lineWidth = 1;
    let last = -Infinity;
    for (const mark of marks) {
      const x = Math.round(f.x(mark.t)) + 0.5;
      if (x - last < 4 || x < f.left || x > f.right + 1) continue;
      last = x;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(x, f.top);
      ctx.lineTo(x, f.bottom);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(x - 4, f.top - 2);
      ctx.lineTo(x + 4, f.top - 2);
      ctx.lineTo(x, f.top + 4);
      ctx.fill();
    }
  }

  /** What was measured: rings in the line's color, so a dot can't be taken for the line's own end. */
  private drawMeasured(ctx: CanvasRenderingContext2D, f: Axes, line: ChartLine, theme: CanvasTheme): void {
    const { t, values } = line.measured!;
    ctx.fillStyle = theme.plot;
    ctx.strokeStyle = line.color;
    ctx.lineWidth = 1.5;
    const radius = t.length * 8 > f.right - f.left ? 2 : 3;
    for (let i = 0; i < t.length; i++) {
      ctx.beginPath();
      ctx.arc(f.x(t[i]!), f.y(values[i]!), radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  private drawLine(ctx: CanvasRenderingContext2D, f: Axes, series: Series, color: string): void {
    const { ts, values, length } = series;
    const sx = (f.right - f.left) / (f.x1 - f.x0 || 1);
    const sy = (f.bottom - f.top) / (f.y1 - f.y0 || 1);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.beginPath();
    let col = NaN;
    let first = 0;
    let last = 0;
    let lo = 0;
    let hi = 0;
    let pen = false;
    let points = 0;
    const flush = (): void => {
      if (Number.isNaN(col)) return;
      if (pen) ctx.lineTo(col, first);
      else ctx.moveTo(col, first);
      if (lo !== hi) {
        ctx.lineTo(col, lo);
        ctx.lineTo(col, hi);
      }
      ctx.lineTo(col, last);
      pen = true;
      col = NaN;
    };
    for (let i = 0; i < length; i++) {
      const v = values[i]!;
      if (Number.isNaN(v)) {
        flush();
        pen = false;
        continue;
      }
      points++;
      const x = f.left + (ts[i]! - f.x0) * sx;
      const y = f.bottom - (v - f.y0) * sy;
      const c = Math.round(x * 2) / 2;
      if (c !== col) {
        flush();
        col = c;
        first = last = lo = hi = y;
      } else {
        last = y;
        if (y < lo) lo = y;
        if (y > hi) hi = y;
      }
    }
    flush();
    ctx.stroke();
    if (points === 1) {
      // A single value has no line; show it as a dot.
      for (let i = 0; i < length; i++) {
        if (Number.isNaN(values[i]!)) continue;
        ctx.beginPath();
        ctx.arc(f.left + (ts[i]! - f.x0) * sx, f.bottom - (values[i]! - f.y0) * sy, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

/** The index of the last value at or before time t (series are in time order). */
export function lastAtOrBeforeT(series: Series, t: number): number {
  let lo = 0;
  let hi = series.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (series.ts[mid]! <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
