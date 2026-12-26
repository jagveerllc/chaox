/**
 * Draws a recording's frames off screen for a video export (C17), with the player's own renderers. Each spatial
 * channel gets its panel and each metric group its chart, drawn at the size of their place in the video (never a
 * screen capture). This module lays them out on one canvas with their titles, legends, the value cards and the
 * frame's step and time.
 */

import type { ChangeMark } from '../changes';
import { formatNumber, formatTime } from '../format';
import { layoutFromIndex, type BarsSpec, type ChartSpec } from '../layout';
import { palette, type RunningRange } from '../palette';
import { fitText } from '../render/axes';
import { BarsView, barsMeta } from '../render/bars';
import { ChartView, lastAtOrBeforeT } from '../render/chart';
import type { CanvasTheme } from '../render/theme';
import type { MetricStore } from '../store';
import type { ChannelIndex, ChannelPayload } from '../types';
import { safeJson } from '../ui/panels';
import { createSpatialPanel, type PanelContext, type SpatialPanel } from '../ui/spatial';
import { selects, type ExportPanels } from './plan';

export interface ComposeOptions {
  width: number;
  height: number;
  theme: CanvasTheme;
  index: ChannelIndex;
  metrics: MetricStore;
  /** Where parameters changed while it ran. */
  marks?: readonly ChangeMark[];
  panels?: ExportPanels;
  title?: string;
  /** Up to k payloads of a channel at the frame being drawn, oldest first. */
  history(name: string, k: number): ChannelPayload[];
  range(name: string): RunningRange;
  /** The canvas is read back every frame (GIF), so keep it in memory rather than on the GPU. */
  readback?: boolean;
  /** A panel failed to draw (it says so in the video too). */
  onError?: (channel: string, error: unknown) => void;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type Cell =
  | { kind: 'spatial'; name: string; panel: SpatialPanel; rect: Rect }
  | { kind: 'chart'; spec: ChartSpec; view: ChartView; rect: Rect }
  | { kind: 'bars'; spec: BarsSpec; view: BarsView; rect: Rect }
  | { kind: 'value'; name: string; rect: Rect };

/** Lays out `n` cells in `rect`: the column count whose cells best fit plots of `aspect` (width / height). */
export function gridCells(n: number, rect: Rect, gap: number, head: number, aspect: number): Rect[] {
  if (n === 0) return [];
  let best = 1;
  let bestScore = -Infinity;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = (rect.w - gap * (cols - 1)) / cols;
    const h = (rect.h - gap * (rows - 1)) / rows - head;
    // The width of the largest plot of that aspect that fits a cell.
    const score = Math.min(w, h * aspect);
    if (score > bestScore) {
      bestScore = score;
      best = cols;
    }
  }
  const cols = best;
  const rows = Math.ceil(n / cols);
  const w = (rect.w - gap * (cols - 1)) / cols;
  const h = (rect.h - gap * (rows - 1)) / rows;
  return Array.from({ length: n }, (_, i) => ({
    x: Math.round(rect.x + (i % cols) * (w + gap)),
    y: Math.round(rect.y + Math.floor(i / cols) * (h + gap)),
    w: Math.max(1, Math.floor(w)),
    h: Math.max(1, Math.floor(h)),
  }));
}

export class Compositor {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D;
  private readonly cells: Cell[] = [];
  /** Chrome scale: 1 at 1280 x 720. */
  private readonly s: number;
  private readonly pad: number;
  private readonly top: number;
  private readonly head: number;

  constructor(private readonly options: ComposeOptions) {
    const { width, height, theme } = options;
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    const ctx = this.canvas.getContext('2d', { alpha: false, willReadFrequently: options.readback === true });
    if (!ctx) throw new Error('this browser has no 2D canvas to draw the video on');
    this.ctx = ctx;
    this.s = Math.max(0.75, Math.min(2, Math.min(width / 1280, height / 720)));
    const s = this.s;
    this.pad = Math.round(12 * s);
    this.top = Math.round(34 * s);
    this.head = Math.round(24 * s);

    const layout = layoutFromIndex(options.index);
    // `channel:<name>` picks a channel exactly, even one named like a chart's group.
    const spatial = layout.spatial.filter((p) => selects(options.panels, 'spatial', [p.name, `channel:${p.name}`]));
    const charts = layout.charts.filter((c) =>
      selects(options.panels, 'chart', [c.id, c.title, ...('channel' in c ? [] : c.series)]),
    );
    const values = layout.values.filter((name) => selects(options.panels, 'value', [name, `channel:${name}`]));
    if (spatial.length + charts.length + values.length === 0) {
      throw new RangeError(
        options.panels === undefined || options.panels === 'all'
          ? 'the recording has no panels to draw'
          : `no panels match ${JSON.stringify(options.panels)}`,
      );
    }

    const gap = Math.round(10 * s);
    const content: Rect = {
      x: this.pad,
      y: this.top,
      w: width - 2 * this.pad,
      h: height - this.top - this.pad,
    };
    const others = charts.length + values.length;
    let spatialRect = content;
    let otherRect = content;
    if (spatial.length && others) {
      const top = Math.round((content.h - gap) * 0.64);
      spatialRect = { ...content, h: top };
      otherRect = { ...content, y: content.y + top + gap, h: content.h - top - gap };
    }
    const context: PanelContext = {
      theme: () => theme,
      themeVersion: () => 0,
      history: (name, k) => options.history(name, k),
      range: (name) => options.range(name),
      requestRender: () => undefined,
      reportError: (channel, error) => options.onError?.(channel, error),
      exporting: true,
    };
    gridCells(spatial.length, spatialRect, gap, this.head, 4 / 3).forEach((rect, i) => {
      const { name, kind, layers } = spatial[i]!;
      const panel = createSpatialPanel(name, kind, context);
      panel.setLayers(layers ?? []);
      const plot = this.plotRect(rect);
      // Drawn at the chrome's scale, so tick labels and markers grow with the video like everything else.
      panel.fixSize(plot.w / s, plot.h / s, s);
      this.cells.push({ kind: 'spatial', name, panel, rect });
    });
    gridCells(others, otherRect, gap, this.head, 2.4).forEach((rect, i) => {
      if (i < charts.length) {
        const spec = charts[i]!;
        const parent = document.createElement('div');
        const cell: Cell =
          'channel' in spec
            ? { kind: 'bars', spec, view: new BarsView(parent, () => undefined), rect }
            : { kind: 'chart', spec, view: new ChartView(parent, () => undefined), rect };
        const plot = this.plotRect(rect);
        cell.view.surface.fix(plot.w / s, plot.h / s, s);
        this.cells.push(cell);
      } else {
        this.cells.push({ kind: 'value', name: values[i - charts.length]!, rect });
      }
    });
  }

  /** Where a cell's plot goes: under its header, inside its border. */
  private plotRect(cell: Rect): Rect {
    return { x: cell.x + 1, y: cell.y + this.head, w: Math.max(1, cell.w - 2), h: Math.max(1, cell.h - this.head - 1) };
  }

  /** Draws the frame whose payloads `history` gives now; `t` places the charts' cursor. */
  draw(frame: { step: number | null; t: number | null }): void {
    const { ctx, s } = this;
    const { width, height, theme } = this.options;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, width, height);
    ctx.textBaseline = 'middle';
    const mid = this.top / 2 + 1;
    const readout =
      frame.step === null ? '' : `step ${frame.step}${frame.t !== null ? ` · t ${formatTime(frame.t)}` : ''}`;
    ctx.font = `${Math.round(12 * s)}px ${theme.mono}`;
    ctx.fillStyle = theme.fg2;
    ctx.textAlign = 'right';
    ctx.fillText(readout, width - this.pad, mid);
    const readoutWidth = ctx.measureText(readout).width;
    if (this.options.title) {
      ctx.font = `600 ${Math.round(15 * s)}px ${theme.sans}`;
      ctx.fillStyle = theme.fg;
      ctx.textAlign = 'left';
      ctx.fillText(fitText(ctx, this.options.title, width - 3 * this.pad - readoutWidth), this.pad, mid);
    }
    for (const cell of this.cells) this.drawCell(cell, frame.t);
  }

  private drawCell(cell: Cell, t: number | null): void {
    const { ctx, s } = this;
    const { theme } = this.options;
    const { rect } = cell;
    const radius = Math.round(8 * s);
    ctx.fillStyle = theme.surface;
    ctx.beginPath();
    ctx.roundRect(rect.x, rect.y, rect.w, rect.h, radius);
    ctx.fill();
    const plot = this.plotRect(rect);
    const title = 'spec' in cell ? cell.spec.title : cell.name;
    const titleFont = `600 ${Math.round(12.5 * s)}px ${theme.sans}`;
    const x = rect.x + Math.round(10 * s);
    // The header's right side is drawn first, but only as far as it leaves the title some room.
    ctx.font = titleFont;
    // `left`: where the right side must stop, past the title (up to 90 px of it) and the gaps after it.
    const left = x + Math.min(ctx.measureText(title).width, Math.round(90 * s)) + Math.round(20 * s);
    let right = rect.x + rect.w - Math.round(10 * s);
    ctx.textBaseline = 'middle';
    const mid = rect.y + this.head / 2 + 1;

    if (cell.kind === 'spatial') {
      cell.panel.update();
      cell.panel.advance();
      const { meta, legend, keys } = cell.panel.header;
      right = this.swatches(
        keys.map(({ name, color }) => ({ label: name, value: '', color })),
        left,
        right,
        mid,
      );
      ctx.font = `${Math.round(11 * s)}px ${theme.mono}`;
      const metaW = meta ? ctx.measureText(meta).width + Math.round(10 * s) : 0;
      const legendW = legend ? this.legendWidth(legend) + Math.round(10 * s) : 0;
      // Both when they fit; else the color legend, which says more than a count; else the count.
      const legendFits = legendW > 0 && right - legendW >= left;
      const withMeta = metaW > 0 && (right - metaW - legendW >= left || (!legendFits && right - metaW >= left));
      if (withMeta) {
        ctx.font = `${Math.round(11 * s)}px ${theme.mono}`;
        ctx.fillStyle = theme.label;
        ctx.textAlign = 'right';
        ctx.fillText(meta, right, mid);
        right -= metaW;
      }
      if (legend && right - legendW >= left) right = this.legend(legend, right, mid);
      this.blit(cell.panel.canvas, plot, rect, radius);
    } else if (cell.kind === 'chart') {
      right = this.chartLegend(cell.spec, left, right, mid, t);
      const lines = cell.spec.series.map((name, i) => ({
        series: this.options.metrics.get(name),
        color: theme.series[i % theme.series.length]!,
        measured: cell.spec.measured[i]!,
      }));
      const version = lines.map((l) => (l.series ? `${l.series.length}.${l.series.version}` : '-')).join(',');
      try {
        cell.view.draw(lines, version, theme, '0', t, this.options.marks);
        this.blit(cell.view.surface.canvas, plot, rect, radius);
      } catch (error) {
        this.options.onError?.(title, error);
      }
    } else if (cell.kind === 'bars') {
      const payload = this.options.history(cell.spec.channel, 1)[0];
      const bars = payload?.kind === 'bars' ? payload : undefined;
      try {
        cell.view.draw(bars, theme);
        this.blit(cell.view.surface.canvas, plot, rect, radius);
      } catch (error) {
        this.options.onError?.(title, error);
      }
      if (bars) {
        ctx.font = `${Math.round(11 * s)}px ${theme.mono}`;
        const meta = fitText(ctx, barsMeta(bars), right - left);
        ctx.fillStyle = theme.label;
        ctx.textAlign = 'right';
        ctx.fillText(meta, right, mid);
        right -= ctx.measureText(meta).width + Math.round(10 * s);
      }
    } else {
      this.value(cell.name, plot);
    }

    ctx.font = titleFont;
    ctx.fillStyle = theme.fg;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(fitText(ctx, title, right - x - Math.round(8 * s)), x, mid);
    ctx.strokeStyle = theme.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(rect.x + 0.5, rect.y + 0.5, rect.w - 1, rect.h - 1, radius);
    ctx.stroke();
  }

  /** Copies a panel's canvas into its plot, inside the cell's rounded corners. */
  private blit(source: HTMLCanvasElement, plot: Rect, cell: Rect, radius: number): void {
    const { ctx } = this;
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(cell.x, cell.y, cell.w, cell.h, radius);
    ctx.clip();
    ctx.drawImage(source, plot.x, plot.y, plot.w, plot.h);
    ctx.restore();
  }

  /** The width of a color legend (`lo` [bar] `hi`). */
  private legendWidth(legend: { lo: number; hi: number }): number {
    const { ctx, s } = this;
    ctx.font = `${Math.round(10 * s)}px ${this.options.theme.mono}`;
    const text = ctx.measureText(formatNumber(legend.hi, 3)).width + ctx.measureText(formatNumber(legend.lo, 3)).width;
    return text + Math.round(56 * s) + 2 * Math.round(5 * s);
  }

  /** A color legend (`lo` [bar] `hi`) ending at `right`; returns where the header's free space now ends. */
  private legend(legend: { palette: string | undefined; lo: number; hi: number }, right: number, mid: number): number {
    const { ctx, s } = this;
    const { theme } = this.options;
    const barW = Math.round(56 * s);
    const barH = Math.max(3, Math.round(6 * s));
    const gap = Math.round(5 * s);
    ctx.font = `${Math.round(10 * s)}px ${theme.mono}`;
    ctx.fillStyle = theme.label;
    ctx.textAlign = 'right';
    const hi = formatNumber(legend.hi, 3);
    const lo = formatNumber(legend.lo, 3);
    ctx.fillText(hi, right, mid);
    let x = right - ctx.measureText(hi).width - gap - barW;
    const gradient = ctx.createLinearGradient(x, 0, x + barW, 0);
    const p = palette(legend.palette);
    for (let i = 0; i <= 8; i++) gradient.addColorStop(i / 8, p.css[Math.round((i / 8) * 255)]!);
    ctx.fillStyle = gradient;
    ctx.fillRect(x, Math.round(mid - barH / 2), barW, barH);
    ctx.fillStyle = theme.label;
    ctx.fillText(lo, x - gap, mid);
    x -= gap + ctx.measureText(lo).width;
    return x - Math.round(10 * s);
  }

  /** The chart's series (swatch, name, value at t) ending at `right`, as many as fit. */
  private chartLegend(spec: ChartSpec, left: number, right: number, mid: number, t: number | null): number {
    const { theme, metrics } = this.options;
    const items = spec.series.map((name, i) => {
      const series = metrics.get(name);
      let value = '–';
      if (series && series.length > 0) {
        const k = t === null ? series.length - 1 : lastAtOrBeforeT(series, t);
        if (k >= 0) value = formatNumber(series.values[k]!);
      }
      const unit = spec.units[i];
      const label = spec.series.length === 1 ? '' : name;
      return { label, value: unit ? `${value} ${unit}` : value, color: theme.series[i % theme.series.length]! };
    });
    return this.swatches(items, left, right, mid);
  }

  /** Swatches with a name, a value or both, ending at `right`, as many as fit; returns where the free space ends. */
  private swatches(
    items: { label: string; value: string; color: string }[],
    left: number,
    right: number,
    mid: number,
  ): number {
    const { ctx, s } = this;
    const { theme } = this.options;
    const swatch = Math.round(8 * s);
    const gap = Math.round(5 * s);
    ctx.textAlign = 'right';
    // From the right: the last series ends at `right`; stop when the next one wouldn't leave the title room.
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!;
      ctx.font = `${Math.round(11 * s)}px ${theme.mono}`;
      const valueW = ctx.measureText(item.value).width;
      ctx.font = `${Math.round(11 * s)}px ${theme.sans}`;
      const labelW = item.label ? ctx.measureText(item.label).width : 0;
      const between = item.label && item.value ? gap : 0;
      const total = swatch + gap + labelW + between + valueW;
      if (right - total < left) break;
      ctx.font = `${Math.round(11 * s)}px ${theme.mono}`;
      ctx.fillStyle = theme.fg;
      ctx.fillText(item.value, right, mid);
      if (item.label) {
        ctx.font = `${Math.round(11 * s)}px ${theme.sans}`;
        ctx.fillStyle = theme.label;
        ctx.fillText(item.label, right - valueW - between, mid);
      }
      ctx.fillStyle = item.color;
      ctx.fillRect(right - total, Math.round(mid - swatch / 2), swatch, swatch);
      right -= total + Math.round(12 * s);
    }
    return right;
  }

  /** A value card: a number or text big, an object as key/value rows, else JSON, as much as fits. */
  private value(name: string, plot: Rect): void {
    const { ctx, s } = this;
    const { theme } = this.options;
    const payload = this.options.history(name, 1)[0];
    const x = plot.x + Math.round(10 * s);
    const maxW = plot.w - Math.round(20 * s);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    if (!payload || payload.kind !== 'value') {
      ctx.font = `${Math.round(12 * s)}px ${theme.sans}`;
      ctx.fillStyle = theme.label;
      ctx.fillText('Waiting for data', x, plot.y + Math.round(6 * s));
      return;
    }
    const value = payload.value;
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      const text = typeof value === 'number' ? formatNumber(value, 6) : String(value);
      ctx.font = `600 ${Math.round(22 * s)}px ${typeof value === 'number' ? theme.mono : theme.sans}`;
      ctx.fillStyle = theme.fg;
      ctx.fillText(fitText(ctx, text, maxW), x, plot.y + Math.round(6 * s));
      return;
    }
    const rows: [string, string][] =
      typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(value as Record<string, unknown>)
            .slice(0, 200)
            .map(([k, v]) => [
              k,
              typeof v === 'number' ? formatNumber(v, 6) : typeof v === 'string' ? v : safeJson(v, 0, 4, 300),
            ])
        : [['', safeJson(value, 0, 6, 2000)]];
    const lineH = Math.round(16 * s);
    let y = plot.y + Math.round(6 * s);
    ctx.font = `${Math.round(11.5 * s)}px ${theme.mono}`;
    const keyW = Math.min(maxW / 2, Math.max(0, ...rows.map(([k]) => ctx.measureText(k).width)));
    for (const [key, text] of rows) {
      if (y + lineH > plot.y + plot.h) break;
      if (key) {
        ctx.fillStyle = theme.label;
        ctx.fillText(fitText(ctx, key, keyW), x, y);
      }
      ctx.fillStyle = theme.fg;
      const vx = key ? x + keyW + Math.round(10 * s) : x;
      ctx.fillText(fitText(ctx, text, maxW - (vx - x)), vx, y);
      y += lineH;
    }
  }

  destroy(): void {
    for (const cell of this.cells) {
      if (cell.kind === 'spatial') cell.panel.destroy();
      else if (cell.kind !== 'value') cell.view.destroy();
    }
    this.cells.length = 0;
    this.canvas.width = 0;
    this.canvas.height = 0;
  }
}
