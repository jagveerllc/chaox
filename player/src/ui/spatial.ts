/**
 * Panels for the spatial channels: points (with trails), networks (with a force layout when there is no `pos`),
 * grids (heatmaps) and shapes (drawings and maps). Each panel owns a canvas, pan/zoom, a header and a color legend, and redraws only when
 * its payloads, size, view or theme changed.
 */

import { numericColors, parseColor, resolveColors, stateColors, type ResolvedColors } from '../color';
import type { SpatialKind } from '../layout';
import { pack, palette, paletteGradient, type RunningRange } from '../palette';
import { paintGrid } from '../render/grid';
import { keepFor, MAX_TRAIL_POINTS } from '../store';
import { formatNumber, formatTick } from '../format';
import { alignedPositions, drawGlyphs } from '../render/glyphs';
import { Inspector, itemCount } from './inspect';
import { drawAxes, plotArea, type PlotArea } from '../render/axes';
import { ForceLayout } from '../render/force';
import {
  Scratch,
  VECTOR_LIMIT,
  clearImage,
  defaultRadius,
  drawLabels,
  drawMarkersPixels,
  drawMarkersVector,
  drawTrailsPixels,
  drawTrailsVector,
  extentOf,
  type MarkerInput,
} from '../render/markers';
import { drawShapeLabels, drawShapes } from '../render/shapes';
import { Surface } from '../render/surface';
import type { CanvasTheme } from '../render/theme';
import { PanZoomHandler, fit, multiples, niceStep, stretch, visibleWorld, type Transform } from '../render/viewport';
import type { Bounds, ChannelPayload, GridPayload, NetworkPayload, PointsPayload, ShapesPayload } from '../types';
import { ICONS, h, icon, setHidden, setText } from './dom';

export interface PanelContext {
  /** Interactive canvas backing scale. Exports use their own fixed size. */
  maxPixelRatio?: number;
  theme(): CanvasTheme;
  /** Bumped when the theme changes. */
  themeVersion(): number;
  /** Up to k payloads of a channel at the shown frame, oldest first. */
  history(name: string, k: number): ChannelPayload[];
  range(name: string): RunningRange;
  requestRender(): void;
  /** A panel failed to draw (the panel shows it too). */
  reportError(channel: string, error: unknown): void;
  /** Drawing for an export: force layouts run a fixed number of ticks per frame, so the result doesn't depend on timing. */
  exporting?: boolean;
}

/** Work units (see ForceLayout.ticksFor) of force layout per exported frame, and for the first one. */
const EXPORT_LAYOUT_WORK = 3e6;
const EXPORT_LAYOUT_HEAD_START = 3e7;

/** How far a scatter plot's points may be over its edges, in pixels. */
const EDGE = 6;

/** What a panel's header shows, for an export that draws the header itself. */
export interface PanelHeader {
  meta: string;
  legend: { palette: string | undefined; lo: number; hi: number } | null;
  /** The named states that are drawn, each with its color. */
  keys: { name: string; color: string }[];
}

function pad(b: Bounds, f: number): Bounds {
  const w = b[2] - b[0] || Math.abs(b[0]) || 1;
  const hgt = b[3] - b[1] || Math.abs(b[1]) || 1;
  return [b[0] - w * f, b[1] - hgt * f, b[2] + w * f, b[3] + hgt * f];
}

function union(a: Bounds | null, b: Bounds): Bounds {
  return a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : b;
}

/** What lies over a panel's own channel. */
type Layer = PointsPayload | ShapesPayload;

export abstract class SpatialPanel {
  readonly el: HTMLElement;
  protected readonly surface: Surface;
  protected readonly panZoom: PanZoomHandler;
  protected readonly scratch = new Scratch();
  private readonly meta: HTMLElement;
  private readonly legend: HTMLElement;
  private readonly legendBar: HTMLElement;
  private readonly legendLo: HTMLElement;
  private readonly legendHi: HTMLElement;
  private readonly plot: HTMLElement;
  protected dirty = true;
  private shown: PanelHeader = { meta: '', legend: null, keys: [] };
  private drawn: ChannelPayload[] = [];
  private drawnTheme = -1;
  private aspect = 0;
  private readonly layerStrip = h('div', { class: 'cxp-layers' });
  private readonly toggles = new Map<string, HTMLButtonElement>();
  private readonly overlays = new Map<string, Layer[]>();
  private readonly inspector?: Inspector;
  /** The part of the canvas that points may be on, while a scatter plot is drawn. */
  protected area: PlotArea | null = null;
  private readonly keys = h('div', { class: 'cxp-state-keys' });

  constructor(
    readonly name: string,
    readonly kind: SpatialKind,
    protected readonly ctx: PanelContext,
  ) {
    this.meta = h('span', { class: 'cxp-panel-meta' });
    const panButton = h('button', {
      class: 'cxp-btn cxp-btn-sm cxp-touch-pan',
      text: 'Pan',
      attrs: {
        type: 'button',
        'aria-label': 'Pan ' + name,
        'aria-pressed': 'false',
        title: 'Drag to pan and pinch to zoom',
      },
      on: { click: () => setTouchPan(!canvas.hasAttribute('data-touch-pan')) },
    });
    const setTouchPan = (enabled: boolean) => {
      canvas.toggleAttribute('data-touch-pan', enabled);
      panButton.setAttribute('aria-pressed', String(enabled));
    };
    const fitButton = h('button', {
      class: 'cxp-btn cxp-btn-ghost cxp-btn-sm cxp-btn-icon',
      attrs: { type: 'button', 'aria-label': `Fit ${name} to view`, title: 'Fit to view' },
      on: {
        click: () => {
          setTouchPan(false);
          this.refit();
        },
      },
    });
    fitButton.append(icon(ICONS.fit), h('span', { class: 'cxp-touch-fit', text: 'Fit' }));
    this.legendBar = h('span', { class: 'cxp-legend-bar' });
    this.legendLo = h('span');
    this.legendHi = h('span');
    this.legend = h('span', { class: 'cxp-legend', attrs: { title: 'Color scale' } }, [
      this.legendLo,
      this.legendBar,
      this.legendHi,
    ]);
    this.legend.hidden = true;
    this.plot = h('div', { class: 'cxp-plot cxp-plot-spatial' });
    this.el = h('section', { class: 'cxp-panel', attrs: { 'data-channel': name, 'data-kind': kind } }, [
      h('header', { class: 'cxp-panel-head' }, [
        h('span', { class: 'cxp-panel-title', text: name, attrs: { title: name } }),
        h('span', { class: 'cxp-badge', text: kind }),
        this.legend,
        this.meta,
        panButton,
        fitButton,
      ]),
      this.plot,
    ]);
    this.surface = new Surface(this.plot, () => this.invalidate(), 'cxp-canvas', ctx.maxPixelRatio);
    const canvas = this.surface.canvas;
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute(
      'aria-label',
      `${name} (${kind}); select with [ or ], drag to pan (enable Pan on touchscreens), scroll to zoom`,
    );
    this.panZoom = new PanZoomHandler(canvas, () => this.invalidate());
    if (!ctx.exporting) {
      this.inspector = new Inspector(canvas, () => this.invalidate());
      this.el.append(this.keys, this.layerStrip, this.inspector.el);
    }
  }

  /** The channels that lie over this one, in channel order. State belongs to this panel, never to a recording. */
  setLayers(names: string[]): void {
    if (names.length === this.toggles.size && [...this.toggles.keys()].every((n, i) => names[i] === n)) return;
    this.layerStrip.replaceChildren();
    this.toggles.clear();
    for (const name of names) {
      const toggle = h('button', {
        text: name,
        class: 'cxp-btn cxp-btn-sm cxp-layer',
        // The visible label includes how many items there are. Keep it as the accessible name.
        attrs: { type: 'button', 'aria-pressed': 'true' },
      });
      toggle.addEventListener('click', () => {
        toggle.setAttribute('aria-pressed', String(toggle.getAttribute('aria-pressed') !== 'true'));
        this.invalidate();
      });
      this.layerStrip.append(toggle);
      this.toggles.set(name, toggle);
    }
    this.dirty = true;
  }

  invalidate(): void {
    this.dirty = true;
    this.ctx.requestRender();
  }

  /** Redraws if anything it shows changed. */
  update(): void {
    const own = this.collect();
    const payloads = own.slice();
    this.overlays.clear();
    for (const [name, toggle] of this.toggles) {
      const layer = this.layerHistory(name);
      const current = layer.at(-1);
      setText(toggle, current ? `${name} · ${itemCount(current)}` : name);
      if (current && toggle.getAttribute('aria-pressed') === 'true') {
        this.overlays.set(name, layer);
        payloads.push(...layer);
      }
    }
    const theme = this.ctx.themeVersion();
    if (
      !this.dirty &&
      theme === this.drawnTheme &&
      payloads.length === this.drawn.length &&
      payloads.every((p, i) => p === this.drawn[i])
    ) {
      return;
    }
    this.dirty = false;
    this.drawn = payloads;
    this.drawnTheme = theme;
    try {
      this.render(own, this.ctx.theme());
    } catch (error) {
      // One panel's bad data must not stop the others drawing.
      this.empty(this.ctx.theme(), "Can't draw this frame");
      this.ctx.reportError(this.name, error);
    }
  }

  /** Whether the panel animates by itself (a force layout settling). */
  get animating(): boolean {
    return false;
  }

  /** Advances that animation for up to `_budgetMs` (the base panel has none). */
  animate(_budgetMs: number): void {}

  /** Advances that animation by one exported frame's worth of work (the same every time). */
  advance(): void {}

  /** Export: draws at a fixed size (CSS pixels at a pixel ratio) instead of following the element. */
  fixSize(width: number, height: number, dpr = 1): void {
    this.surface.fix(width, height, dpr);
    this.dirty = true;
  }

  get canvas(): HTMLCanvasElement {
    return this.surface.canvas;
  }

  /** The header's text and color legend as last drawn. */
  get header(): PanelHeader {
    return this.shown;
  }

  destroy(): void {
    this.panZoom.destroy();
    this.surface.destroy();
    this.el.remove();
  }

  protected collect(): ChannelPayload[] {
    return this.ctx.history(this.name, 1);
  }

  protected abstract render(payloads: ChannelPayload[], theme: CanvasTheme): void;

  private layerHistory(name: string): Layer[] {
    const current = this.ctx.history(name, 1)[0];
    return current?.kind === 'shapes' ? [current] : this.pointHistory(name);
  }

  protected pointHistory(name: string): PointsPayload[] {
    const current = this.ctx.history(name, 1)[0];
    if (!current || current.kind !== 'points') return [];
    const keep = keepFor(current);
    if (keep <= 1) return [current];
    const all = this.ctx.history(name, keep);
    let from = all.length - 1,
      scanned = 0;
    while (from > 0) {
      const p = all[from - 1]!;
      if (p.kind !== 'points' || !!p.ids !== !!current.ids || (!p.ids && p.xy.shape[0] !== current.xy.shape[0])) break;
      scanned += p.xy.shape[0]!;
      if (scanned > MAX_TRAIL_POINTS) break;
      from--;
    }
    return all.slice(from) as PointsPayload[];
  }

  protected colorsOf(
    cur: PointsPayload | NetworkPayload | ShapesPayload,
    n: number,
    range: [number, number],
    theme: CanvasTheme,
  ): ResolvedColors {
    return cur.state_colors
      ? stateColors(cur.color, n, cur.state_colors, this.scratch.index)
      : resolveColors(cur.color, n, cur.palette, range, theme.series[0]!, this.scratch.index);
  }

  /** Shared drawing path for standalone points and overlaid trails, including image and video exports. */
  protected points(
    name: string,
    history: PointsPayload[],
    t: Transform,
    world: Bounds,
    theme: CanvasTheme,
    overlay: boolean,
  ): void {
    const cur = history.at(-1)!;
    const s = this.surface,
      c = s.ctx!,
      n = cur.xy.shape[0]!;
    this.scratch.ensure(n);
    const range = this.ctx.range(name).resolve(cur.vmin, cur.vmax);
    const colors = this.colorsOf(cur, n, range, theme);
    const markers: MarkerInput = {
      surface: s,
      t,
      xy: cur.xy.data,
      n,
      colors,
      size: cur.size,
      radius: defaultRadius(n),
      scratch: this.scratch,
    };
    const trail = {
      surface: s,
      t,
      n,
      colors,
      scratch: this.scratch,
      steps: history.map((p) => (p === cur ? cur.xy.data : alignedPositions(cur, p))),
      oriented: cur.heading !== undefined,
      jump: [(world[2] - world[0]) * 0.3, (world[3] - world[1]) * 0.3] as [number, number],
    };
    // The channels under these, or the axes of a scatter plot, are on the canvas already.
    const over = overlay || this.area !== null;
    if (n > VECTOR_LIMIT) {
      const image = over
        ? c.getImageData(0, 0, s.canvas.width, s.canvas.height)
        : this.scratch.imageFor(c, s.canvas.width, s.canvas.height);
      if (!over) clearImage(image, theme.plot);
      if (history.length > 1) drawTrailsPixels(image, trail);
      drawMarkersPixels(image, markers);
      const a = this.area;
      // Pixels ignore the canvas's clip.
      if (a) {
        const [x, y] = [Math.round(a.left * s.dpr), Math.round(a.top * s.dpr)];
        c.putImageData(image, 0, 0, x, y, Math.round(a.right * s.dpr) - x, Math.round(a.bottom * s.dpr) - y);
      } else c.putImageData(image, 0, 0);
      if (!over) this.guides(t, theme, cur.bounds ?? null, true);
    } else {
      if (!over) {
        s.begin(theme.plot);
        this.guides(t, theme, cur.bounds ?? null, true);
      }
      if (history.length > 1) drawTrailsVector(c, trail);
      const glyphs = drawGlyphs(c, markers, cur, theme);
      if (!glyphs) drawMarkersVector(c, markers);
      if (cur.label && n <= 300 && !(glyphs && cur.glyph === 'station'))
        drawLabels(c, markers, cur.label, theme.label, theme.mono);
    }
    this.scaleOf(cur, range, colors.mapped, overlay);
  }

  /** Shared drawing path for shapes of their own and shapes over another channel. */
  protected shapes(name: string, cur: ShapesPayload, t: Transform, theme: CanvasTheme, overlay: boolean): void {
    const s = this.surface;
    const c = s.ctx!;
    if (!overlay) {
      s.begin(theme.plot);
      this.guides(t, theme, cur.bounds ?? null, true);
    }
    this.scratch.ensure(cur.shapes);
    const range = this.ctx.range(name).resolve(cur.vmin, cur.vmax);
    const colors = cur.color === undefined ? null : this.colorsOf(cur, cur.shapes, range, theme);
    c.save();
    drawShapes(c, cur, t, colors, theme);
    drawShapeLabels(c, cur, t, theme);
    c.restore();
    this.scaleOf(cur, range, colors?.mapped ?? false, overlay);
  }

  /** The header has room for one color scale: that of the lowest layer whose numbers are colors. */
  private scaleOf(cur: Layer, range: [number, number], mapped: boolean, overlay: boolean): void {
    if (overlay && (!mapped || this.shown.legend)) return;
    this.setLegend(cur.palette, range[0], range[1], mapped);
  }

  protected finish(
    payload: PointsPayload | NetworkPayload | GridPayload | ShapesPayload,
    xy: ArrayLike<number> | null,
    t: Transform,
    world: Bounds,
    theme: CanvasTheme,
  ): void {
    const targets: { name: string; payload: typeof payload; xy: typeof xy }[] = [{ name: this.name, payload, xy }];
    for (const [name, history] of this.overlays) {
      const layer = history.at(-1)!;
      if (
        !payload.bounds ||
        !layer.bounds ||
        (payload.kind === 'network' && !payload.pos) ||
        layer.bounds.some((v, i) => v !== world[i])
      )
        throw new Error('Layer ' + name + ' requires matching explicit bounds and positions');
      if (layer.kind === 'shapes') this.shapes(name, layer, t, theme, true);
      else this.points(name, history as PointsPayload[], t, world, theme, true);
      targets.push({ name, payload: layer, xy: layer.kind === 'shapes' ? null : layer.xy.data });
    }
    this.setKeys(targets.map((target) => target.payload));
    if (this.inspector) this.inspector.el.hidden = false;
    this.inspector?.update(this.surface.ctx!, { t, bounds: world, targets }, theme);
  }

  /** Resets pan/zoom (and auto-fitted extents). */
  refit(): void {
    this.panZoom.reset();
    this.invalidate();
  }

  protected setMeta(text: string): void {
    this.shown = { ...this.shown, meta: text };
    setText(this.meta, text);
    this.surface.canvas.setAttribute(
      'aria-label',
      `${this.name} (${this.kind}): ${text}; select with [ or ], drag to pan (enable Pan on touchscreens), scroll to zoom`,
    );
  }

  protected setLegend(paletteName: string | undefined, lo: number, hi: number, show: boolean): void {
    this.shown = { ...this.shown, legend: show ? { palette: paletteName, lo, hi } : null };
    setHidden(this.legend, !show);
    if (!show) return;
    const gradient = paletteGradient(paletteName);
    if (this.legendBar.style.background !== gradient) this.legendBar.style.background = gradient;
    setText(this.legendLo, formatNumber(lo, 3));
    setText(this.legendHi, formatNumber(hi, 3));
  }

  /** The key under the picture: the named states of everything drawn in it. */
  private setKeys(payloads: (PointsPayload | NetworkPayload | GridPayload | ShapesPayload)[]): void {
    const all = payloads.flatMap((p) => (p.states ?? []).map((name, i) => ({ name, color: p.state_colors![i]! })));
    // Layers can share a state; it is said once.
    const keys = all.filter((k, i) => all.findIndex((o) => o.name === k.name && o.color === k.color) === i);
    const old = this.shown.keys;
    if (keys.length === old.length && keys.every((k, i) => k.name === old[i]!.name && k.color === old[i]!.color))
      return;
    this.shown = { ...this.shown, keys };
    this.keys.replaceChildren(
      ...keys.map(({ name, color }) => {
        const swatch = h('span', { class: 'cxp-swatch' });
        swatch.style.backgroundColor = color;
        return h('span', { class: 'cxp-key' }, [swatch, h('span', { text: name, class: 'cxp-key-name' })]);
      }),
    );
  }

  /** Shapes the plot like the world (within limits), once, so the layout doesn't jump during playback. */
  protected setAspect(world: Bounds): void {
    if (this.aspect) return;
    const ratio = Math.max(0.75, Math.min(2, (world[2] - world[0]) / (world[3] - world[1] || 1)));
    if (!Number.isFinite(ratio)) return;
    this.aspect = ratio;
    this.plot.style.setProperty('--cxp-ar', String(ratio));
  }

  protected transform(world: Bounds): Transform {
    return fit(world, this.surface.width, this.surface.height, this.panZoom.value);
  }

  protected empty(theme: CanvasTheme, text: string): void {
    const s = this.surface;
    if (this.inspector) this.inspector.el.hidden = true;
    this.setKeys([]);
    if (!s.begin(theme.plot)) return;
    const c = s.ctx!;
    c.fillStyle = theme.label;
    c.font = `13px ${theme.sans}`;
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(text, s.width / 2, s.height / 2);
    this.setLegend(undefined, 0, 1, false);
  }

  /** World grid lines with tick labels along the left and bottom edges, and the world's bounds outline. */
  protected guides(t: Transform, theme: CanvasTheme, bounds: Bounds | null, labels: boolean): void {
    const s = this.surface;
    const c = s.ctx;
    if (!c) return;
    c.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    const view = visibleWorld(t, s.width, s.height);
    const step = niceStep(
      Math.max(view[2] - view[0], view[3] - view[1]),
      Math.max(2, Math.min(s.width, s.height) / 70),
    );
    c.strokeStyle = theme.grid;
    c.lineWidth = 1;
    c.beginPath();
    const xs = multiples(view[0], view[2], step);
    const ys = multiples(view[1], view[3], step);
    for (const x of xs) {
      const sx = Math.round(x * t.ax + t.bx) + 0.5;
      c.moveTo(sx, 0);
      c.lineTo(sx, s.height);
    }
    for (const y of ys) {
      const sy = Math.round(y * t.ay + t.by) + 0.5;
      c.moveTo(0, sy);
      c.lineTo(s.width, sy);
    }
    c.stroke();
    if (bounds) {
      c.strokeStyle = theme.axis;
      const x0 = bounds[0] * t.ax + t.bx;
      const y0 = bounds[3] * t.ay + t.by;
      c.strokeRect(
        Math.round(x0) + 0.5,
        Math.round(y0) + 0.5,
        Math.round((bounds[2] - bounds[0]) * t.ax),
        Math.round((bounds[1] - bounds[3]) * t.ay),
      );
    }
    if (!labels) return;
    c.fillStyle = theme.label;
    c.font = `10px ${theme.mono}`;
    c.textAlign = 'left';
    c.textBaseline = 'bottom';
    for (const x of xs) {
      const label = formatTick(x, step);
      const sx = Math.round(x * t.ax + t.bx) + 3;
      if (sx + c.measureText(label).width < s.width - 2) c.fillText(label, sx, s.height - 3);
    }
    c.textBaseline = 'top';
    for (const y of ys) {
      const sy = Math.round(y * t.ay + t.by);
      if (sy > s.height - 24 || sy < -2) continue;
      c.fillText(formatTick(y, step), 3, sy + 2);
    }
  }
}

/** cx.points: many points, colored and sized per point, with fading trails. */
export class PointsPanel extends SpatialPanel {
  private auto: Bounds | null = null;
  /** The newest payload that `auto` holds. */
  private fitted: ChannelPayload | null = null;

  constructor(name: string, ctx: PanelContext) {
    super(name, 'points', ctx);
  }

  override refit(): void {
    this.auto = null;
    this.fitted = null;
    super.refit();
  }

  protected override collect(): ChannelPayload[] {
    return this.pointHistory(this.name);
  }

  protected render(payloads: ChannelPayload[], theme: CanvasTheme): void {
    const cur = payloads[payloads.length - 1];
    if (!cur || cur.kind !== 'points') {
      this.empty(theme, cur ? `Can't draw a ${cur.kind} payload here` : 'Waiting for data');
      return;
    }
    const s = this.surface;
    const c = s.ctx;
    const n = cur.xy.shape[0]!;
    const xy = cur.xy.data;
    const noun = cur.glyph ?? 'point';
    // A cyclic palette can encode another quantity. Label it as heading only when values agree.
    const { heading, color } = cur;
    const headingColors =
      heading !== undefined &&
      cur.palette === 'bearing' &&
      (heading === color ||
        (typeof heading !== 'number' &&
          typeof color === 'object' &&
          !Array.isArray(color) &&
          heading.data.every((value, i) => value === color.data[i])));
    const bearing = headingColors ? ' · heading (rad)' : '';
    this.setMeta(`${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}${bearing}`);
    let world: Bounds;
    if (cur.bounds) {
      world = cur.bounds;
    } else {
      // Without bounds: the union of everything shown so far, so the view doesn't jitter frame to frame. After a jump
      // in time that includes the whole trail.
      const inTurn = cur === this.fitted || payloads.at(-2) === this.fitted;
      for (const p of (inTurn ? [cur] : payloads) as PointsPayload[]) {
        const extent = extentOf(p.xy.data, p.xy.shape[0]!);
        if (extent) this.auto = union(this.auto, extent);
      }
      this.fitted = cur;
      world = pad(this.auto ?? [0, 0, 1, 1], 0.04);
    }
    const scatter = cur.x_label !== undefined || cur.y_label !== undefined;
    this.setAspect(scatter ? [0, 0, 3, 2] : world);
    if (!c || s.width === 0) return;
    c.save();
    try {
      const t = scatter ? this.axes(c, cur, world, theme) : this.transform(world);
      this.points(this.name, payloads as PointsPayload[], t, world, theme, false);
      this.finish(cur, xy, t, world, theme);
    } finally {
      this.area = null;
      c.restore();
    }
  }

  /** Draws the axes of a scatter plot, and keeps everything that follows between them. */
  private axes(c: CanvasRenderingContext2D, cur: PointsPayload, world: Bounds, theme: CanvasTheme): Transform {
    const s = this.surface;
    s.begin(theme.plot);
    const [x0, y0, x1, y1] = world;
    const x = { lo: x0, hi: x1, label: cur.x_label };
    const y = { lo: y0, hi: y1, label: cur.y_label };
    // The view's height doesn't depend on the numbers beside it, but their width does on the view.
    const whole = plotArea(c, s.width, s.height, theme, x, y);
    const view = stretch(world, whole, this.panZoom.value);
    [y.lo, y.hi] = [(whole.bottom - view.by) / view.ay, (whole.top - view.by) / view.ay];
    const area = plotArea(c, s.width, s.height, theme, x, y);
    const t = stretch(world, area, this.panZoom.value);
    [x.lo, x.hi] = [(area.left - t.bx) / t.ax, (area.right - t.bx) / t.ax];
    drawAxes(c, s.width, s.height, theme, x, y, area);
    // A point on the edge is drawn whole.
    const [left, top] = [area.left - EDGE, area.top - EDGE];
    this.area = { left, top, right: area.right + EDGE, bottom: area.bottom + EDGE };
    c.beginPath();
    c.rect(left, top, this.area.right - left, this.area.bottom - top);
    c.clip();
    return t;
  }
}

/** cx.network: edges and nodes; laid out by a force simulation when the payload has no positions. */
export class NetworkPanel extends SpatialPanel {
  private readonly layout = new ForceLayout();
  private layoutFor: NetworkPayload | null = null;
  private usesLayout = false;

  constructor(name: string, ctx: PanelContext) {
    super(name, 'network', ctx);
  }

  override get animating(): boolean {
    return this.usesLayout && this.layout.active;
  }

  override animate(budgetMs: number): void {
    if (!this.animating) return;
    this.layout.run(budgetMs);
    this.invalidate();
  }

  override advance(): void {
    if (!this.animating) return;
    this.layout.runTicks(this.layout.ticksFor(EXPORT_LAYOUT_WORK));
    this.invalidate();
  }

  protected render(payloads: ChannelPayload[], theme: CanvasTheme): void {
    const cur = payloads[payloads.length - 1];
    if (!cur || cur.kind !== 'network') {
      this.empty(theme, cur ? `Can't draw a ${cur.kind} payload here` : 'Waiting for data');
      return;
    }
    const s = this.surface;
    const c = s.ctx;
    const n = cur.nodes;
    const edges = cur.edges.data;
    const m = cur.edges.shape[0]!;
    this.setMeta(`${n.toLocaleString('en-US')} nodes · ${m.toLocaleString('en-US')} edges`);
    let xy: ArrayLike<number>;
    this.usesLayout = !cur.pos;
    if (cur.pos) {
      xy = cur.pos.data;
    } else {
      if (this.layoutFor !== cur) {
        const fresh = this.layout.ticks === 0;
        this.layout.update(n, edges as Int32Array);
        this.layoutFor = cur;
        // A head start, so the first frame isn't a spiral.
        if (fresh && this.ctx.exporting) this.layout.runTicks(this.layout.ticksFor(EXPORT_LAYOUT_HEAD_START));
        else if (fresh) this.layout.run(24);
      }
      xy = this.layout.pos;
      if (this.layout.active) this.ctx.requestRender();
    }
    const world = cur.bounds ?? pad(extentOf(xy, n) ?? [-1, -1, 1, 1], 0.06);
    this.setAspect(cur.bounds ?? [0, 0, 4, 3]);
    if (!c || s.width === 0) return;
    const t = this.transform(world);
    const range = this.ctx.range(this.name).resolve(cur.vmin, cur.vmax);
    this.scratch.ensure(n);
    const colors = this.colorsOf(cur, n, range, theme);
    const radius = n <= 200 ? 5 : n <= 2000 ? 3.5 : n <= 20000 ? 2 : 1.5;
    const markers: MarkerInput = { surface: s, t, xy, n, colors, size: cur.size, radius, scratch: this.scratch };

    s.begin(theme.plot);
    if (cur.pos) this.guides(t, theme, cur.bounds ?? null, true);
    c.setTransform(s.dpr, 0, 0, s.dpr, 0, 0);
    c.strokeStyle = theme.edge;
    c.lineWidth = m < 16 && cur.pos ? 2.5 : m > 20000 ? 0.5 : 1;
    const arrows = cur.directed && m <= 3000;
    for (let start = 0; start < m; start += 20000) {
      c.beginPath();
      const end = Math.min(m, start + 20000);
      for (let e = start; e < end; e++) {
        const a = edges[e * 2]!;
        const b = edges[e * 2 + 1]!;
        if (a < 0 || b < 0 || a >= n || b >= n) continue;
        c.moveTo(xy[a * 2]! * t.ax + t.bx, xy[a * 2 + 1]! * t.ay + t.by);
        c.lineTo(xy[b * 2]! * t.ax + t.bx, xy[b * 2 + 1]! * t.ay + t.by);
      }
      c.stroke();
    }
    if (arrows) this.arrowheads(c, t, xy, edges, m, n, markers, theme);
    if (n > VECTOR_LIMIT) {
      const image = c.getImageData(0, 0, s.canvas.width, s.canvas.height);
      drawMarkersPixels(image, markers);
      c.putImageData(image, 0, 0);
    } else {
      drawMarkersVector(c, markers);
      if (cur.labels && n <= 150) drawLabels(c, markers, cur.labels, theme.label, theme.mono);
    }
    this.setLegend(cur.palette, range[0], range[1], colors.mapped);
    this.finish(cur, xy, t, world, theme);
  }

  private arrowheads(
    c: CanvasRenderingContext2D,
    t: Transform,
    xy: ArrayLike<number>,
    edges: ArrayLike<number>,
    m: number,
    n: number,
    markers: MarkerInput,
    theme: CanvasTheme,
  ): void {
    c.fillStyle = theme.edge;
    c.beginPath();
    for (let e = 0; e < m; e++) {
      const a = edges[e * 2]!;
      const b = edges[e * 2 + 1]!;
      if (a === b || a < 0 || b < 0 || a >= n || b >= n) continue;
      const x0 = xy[a * 2]! * t.ax + t.bx;
      const y0 = xy[a * 2 + 1]! * t.ay + t.by;
      const x1 = xy[b * 2]! * t.ax + t.bx;
      const y1 = xy[b * 2 + 1]! * t.ay + t.by;
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (!(len > 12)) continue;
      const ux = (x1 - x0) / len;
      const uy = (y1 - y0) / len;
      const r = typeof markers.size === 'number' ? markers.size : markers.radius;
      const tipX = x1 - ux * (r + 1);
      const tipY = y1 - uy * (r + 1);
      c.moveTo(tipX, tipY);
      c.lineTo(tipX - ux * 7 - uy * 3.5, tipY - uy * 7 + ux * 3.5);
      c.lineTo(tipX - ux * 7 + uy * 3.5, tipY - uy * 7 - ux * 3.5);
      c.closePath();
    }
    c.fill();
  }
}

/** cx.grid: a 2D array as a heatmap; row 0 at the bottom. */
export class GridPanel extends SpatialPanel {
  private image: HTMLCanvasElement | null = null;
  private imageKey: { payload: GridPayload; lo: number; hi: number; palette: string | undefined } | null = null;
  private sampled = false;

  constructor(name: string, ctx: PanelContext) {
    super(name, 'grid', ctx);
  }

  protected render(payloads: ChannelPayload[], theme: CanvasTheme): void {
    const cur = payloads[payloads.length - 1];
    if (!cur || cur.kind !== 'grid') {
      this.empty(theme, cur ? `Can't draw a ${cur.kind} payload here` : 'Waiting for data');
      return;
    }
    const rows = cur.values.shape[0]!;
    const cols = cur.values.shape[1]!;
    const world: Bounds = cur.bounds ?? [0, 0, cols, rows];
    this.setAspect(world);
    const s = this.surface;
    const c = s.ctx;
    const [lo, hi] = this.ctx.range(this.name).resolve(cur.vmin, cur.vmax);
    this.setLegend(cur.palette, lo, hi, !cur.states);
    if (!c || s.width === 0) return;
    const key = this.imageKey;
    if (!key || key.payload !== cur || key.lo !== lo || key.hi !== hi || key.palette !== cur.palette) {
      this.paint(cur, rows, cols, lo, hi);
      this.imageKey = { payload: cur, lo, hi, palette: cur.palette };
    }
    this.setMeta(`${rows} × ${cols}${this.sampled ? ' (sampled to fit)' : ''}`);
    const t = this.transform(world);
    s.begin(theme.plot);
    if (this.image) {
      c.imageSmoothingEnabled = false;
      const x = world[0] * t.ax + t.bx;
      const y = world[3] * t.ay + t.by;
      c.drawImage(this.image, x, y, (world[2] - world[0]) * t.ax, (world[1] - world[3]) * t.ay);
    }
    c.strokeStyle = theme.axis;
    c.lineWidth = 1;
    c.strokeRect(
      Math.round(world[0] * t.ax + t.bx) + 0.5,
      Math.round(world[3] * t.ay + t.by) + 0.5,
      Math.round((world[2] - world[0]) * t.ax),
      Math.round((world[1] - world[3]) * t.ay),
    );
    this.finish(cur, null, t, world, theme);
  }

  private paint(cur: GridPayload, rows: number, cols: number, lo: number, hi: number): void {
    const { width, height, pixels, sampled } = paintGrid(
      cur.values.data,
      rows,
      cols,
      palette(cur.palette).packed,
      lo,
      hi,
      undefined,
      cur.state_colors
        ? Uint32Array.from(cur.state_colors.map((color) => pack(...(parseColor(color) ?? [0, 0, 0, 0]))))
        : undefined,
    );
    this.sampled = sampled;
    if (!this.image) this.image = document.createElement('canvas');
    const canvas = this.image;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const image = ctx.createImageData(width, height);
    new Uint32Array(image.data.buffer).set(pixels);
    ctx.putImageData(image, 0, 0);
  }
}

/** cx.shapes: lines, arrows and areas, such as walls, a plan or a map. */
export class ShapesPanel extends SpatialPanel {
  constructor(name: string, ctx: PanelContext) {
    super(name, 'shapes', ctx);
  }

  protected render(payloads: ChannelPayload[], theme: CanvasTheme): void {
    const cur = payloads[payloads.length - 1];
    if (!cur || cur.kind !== 'shapes') {
      this.empty(theme, cur ? `Can't draw a ${cur.kind} payload here` : 'Waiting for data');
      return;
    }
    const n = cur.shapes;
    this.setMeta(`${n.toLocaleString('en-US')} shape${n === 1 ? '' : 's'}`);
    const world = cur.bounds ?? pad(extentOf(cur.xy.data, cur.xy.shape[0]!) ?? [0, 0, 1, 1], 0.04);
    this.setAspect(world);
    if (!this.surface.ctx || this.surface.width === 0) return;
    const t = this.transform(world);
    this.shapes(this.name, cur, t, theme, false);
    this.finish(cur, null, t, world, theme);
  }
}

/** Running min/max inputs a payload contributes (numeric colors, grid values). */
export function rangeValues(payload: ChannelPayload): ArrayLike<number> | null {
  if (payload.kind === 'grid') return payload.values.data;
  if (payload.kind === 'points' || payload.kind === 'network' || payload.kind === 'shapes')
    return numericColors(payload.color);
  return null;
}

export function createSpatialPanel(name: string, kind: SpatialKind, ctx: PanelContext): SpatialPanel {
  if (kind === 'points') return new PointsPanel(name, ctx);
  if (kind === 'network') return new NetworkPanel(name, ctx);
  if (kind === 'shapes') return new ShapesPanel(name, ctx);
  return new GridPanel(name, ctx);
}
