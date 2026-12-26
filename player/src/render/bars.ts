/** cx.bars and cx.histogram: one bar per number, with names below them or on an axis of numbers. */

import { resolveColors } from '../color';
import { formatNumber } from '../format';
import type { BarsPayload } from '../types';
import { drawAxes, fitText, type Axes } from './axes';
import { Surface } from './surface';
import type { CanvasTheme } from './theme';

/** Whether the bars count values (cx.histogram). */
function counts(p: BarsPayload): boolean {
  return p.outside !== undefined;
}

/** What a bar stands for: its name, the numbers it covers, or its place. */
export function barName(p: BarsPayload, i: number): string {
  if (p.labels) return p.labels[i]!;
  if (!p.edges) return String(i);
  const [from, to] = [p.edges.data[i]!, p.edges.data[i + 1]!];
  // Whole numbers have bins around them (cx.histogram), which say the numbers in them.
  if (p.edges.data.every((v) => Number.isInteger(v + 0.5))) {
    return to - from === 1 ? formatNumber(from + 0.5) : `${formatNumber(from + 0.5)} to ${formatNumber(to - 0.5)}`;
  }
  return `${formatNumber(from)} to ${formatNumber(to)}`;
}

/** The panel's count: of the values in a histogram, else of the bars. */
export function barsMeta(p: BarsPayload): string {
  const count = (n: number, noun: string): string => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
  if (!counts(p)) return count(p.values.data.length, 'bar');
  let inside = 0;
  for (const v of p.values.data) inside += v;
  const outside = p.outside! > 0 ? ` · ${p.outside!.toLocaleString('en-US')} outside the range` : '';
  return count(inside + p.outside!, 'value') + outside;
}

const ENDS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/**
 * Where an end of the value axis goes for bars that reach `reach`: it stays while they fill at least half of it, so
 * it neither shakes with every frame nor stays far above them.
 */
export function settle(end: number, reach: number): number {
  if (!(reach > 0)) return 0;
  if (reach <= end && reach >= end / 2) return end;
  const power = 10 ** Math.floor(Math.log10(reach));
  return ENDS.find((v) => v * power >= Math.min(reach * 1.05, 10 * power))! * power;
}

export class BarsView {
  readonly surface: Surface;
  private axes: Axes | null = null;
  private shown: BarsPayload | null = null;
  private low = 0;
  private high = 0;

  constructor(parent: HTMLElement, onResize: () => void, maxPixelRatio?: number) {
    this.surface = new Surface(parent, onResize, 'cxp-canvas cxp-chart-canvas', maxPixelRatio);
  }

  destroy(): void {
    this.surface.destroy();
  }

  draw(p: BarsPayload | undefined, theme: CanvasTheme, selected: number | null = null): void {
    const s = this.surface;
    this.axes = null;
    this.shown = p ?? null;
    if (!s.begin(theme.plot)) return;
    const c = s.ctx!;
    const n = p?.values.data.length ?? 0;
    if (!p || n === 0) {
      c.font = `10px ${theme.mono}`;
      c.fillStyle = theme.label;
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(p ? 'No bars' : 'No data yet', s.width / 2, s.height / 2);
      return;
    }
    const values = p.values.data;
    let min = 0;
    let max = 0;
    for (const v of values) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    this.low = settle(this.low, -min);
    this.high = settle(this.high, max);
    const lo = p.vmin ?? Math.min(-this.low, p.vmax ?? 0);
    let hi = p.vmax ?? Math.max(this.high, p.vmin ?? 0);
    if (hi <= lo) hi = lo + Math.max(1, Math.abs(lo) * 0.1);
    const edges = p.edges?.data;
    const axes = drawAxes(
      c,
      s.width,
      s.height,
      theme,
      {
        lo: edges ? edges[0]! : -0.5,
        hi: edges ? edges[n]! : n - 0.5,
        label: p.x_label,
        least: edges ? undefined : 1,
        ticks: !p.labels,
      },
      { lo, hi, label: p.y_label, least: counts(p) ? 1 : undefined },
    );
    this.axes = axes;
    if (p.labels) this.names(c, axes, p.labels, theme);

    const colors = resolveColors(p.color, n, undefined, [0, 1], theme.series[0]!);
    const zero = axes.y(Math.max(lo, Math.min(hi, 0)));
    for (let i = 0; i < n; i++) {
      const v = values[i]!;
      if (Number.isNaN(v)) continue;
      const from = axes.x(edges ? edges[i]! : i - 0.5);
      const slot = axes.x(edges ? edges[i + 1]! : i + 0.5) - from;
      const gap = p.labels ? Math.max(Math.min(2, slot / 2), slot / 4) : slot > 8 ? 2 : slot > 3 ? 1 : 0;
      const end = axes.y(Math.max(lo, Math.min(hi, v)));
      const width = Math.max(0, slot - gap);
      const radius = Math.min(3, width / 4, Math.abs(end - zero));
      c.fillStyle = colors.css[colors.index ? colors.index[i]! : 0]!;
      c.beginPath();
      // Rounded at the bar's end only: it stands on the axis.
      c.roundRect(
        from + gap / 2,
        Math.min(end, zero),
        width,
        Math.abs(end - zero),
        v < 0 ? [0, 0, radius, radius] : [radius, radius, 0, 0],
      );
      c.fill();
      if (i === selected) {
        c.fillStyle = theme.grid;
        c.fillRect(from, axes.top, slot, axes.bottom - axes.top);
        c.strokeStyle = theme.fg;
        c.lineWidth = 1.5;
        c.stroke();
      }
    }
    if (lo < 0 && hi > 0) {
      c.strokeStyle = theme.axis;
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(axes.left, Math.round(zero) + 0.5);
      c.lineTo(axes.right, Math.round(zero) + 0.5);
      c.stroke();
    }
  }

  /** The bar at a canvas x (CSS pixels), if there is one. */
  at(px: number): number | null {
    const { axes, shown } = this;
    if (!axes || !shown || px < axes.left || px > axes.right) return null;
    const n = shown.values.data.length;
    const x = axes.xAt(px);
    const edges = shown.edges?.data;
    if (!edges) return Math.max(0, Math.min(n - 1, Math.round(x)));
    let i = 0;
    while (i < n - 1 && x >= edges[i + 1]!) i++;
    return i;
  }

  /** The bars' names below them. Where they don't fit, every second one is written, or every third, and so on. */
  private names(c: CanvasRenderingContext2D, axes: Axes, labels: string[], theme: CanvasTheme): void {
    c.font = `10px ${theme.sans}`;
    c.fillStyle = theme.label;
    c.textAlign = 'center';
    c.textBaseline = 'top';
    const slot = (axes.right - axes.left) / labels.length;
    let widest = 0;
    for (const label of labels) widest = Math.max(widest, Math.min(80, c.measureText(label).width));
    const every = slot >= 40 ? 1 : Math.max(1, Math.ceil((widest + 6) / slot));
    for (let i = 0; i < labels.length; i += every) {
      c.fillText(fitText(c, labels[i]!, every * slot - 4), axes.x(i), axes.bottom + 5);
    }
  }
}
