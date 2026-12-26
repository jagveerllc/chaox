/**
 * World-to-screen mapping for the spatial panels, and pan/zoom (ported from the Angular player's
 * canvas-pan-zoom.ts, on pointer events so mouse, touch and pen share one path).
 *
 * The world rectangle is fitted into the canvas with one scale for x and y (so circles stay round), centered,
 * with y pointing up. Pan/zoom then applies on top in screen pixels.
 */

import type { Bounds } from '../types';

export interface PanZoomState {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export const MIN_SCALE = 0.1;
export const MAX_SCALE = 50;

export function identity(): PanZoomState {
  return { scale: 1, offsetX: 0, offsetY: 0 };
}

/** Zooms by `factor` keeping the screen point (x, y) fixed. */
export function zoomAt(state: PanZoomState, x: number, y: number, factor: number): PanZoomState {
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, state.scale * factor));
  const ratio = scale / state.scale;
  return { scale, offsetX: x - (x - state.offsetX) * ratio, offsetY: y - (y - state.offsetY) * ratio };
}

export function panBy(state: PanZoomState, dx: number, dy: number): PanZoomState {
  return { ...state, offsetX: state.offsetX + dx, offsetY: state.offsetY + dy };
}

/** The affine map screen = (ax * x + bx, ay * y + by), in CSS pixels. */
export interface Transform {
  ax: number;
  bx: number;
  ay: number;
  by: number;
}

/** Fits `world` into a `width` x `height` canvas (with `pad` pixels around it), then applies pan/zoom. */
export function fit(world: Bounds, width: number, height: number, pz: PanZoomState, pad = 12): Transform {
  const [x0, y0, x1, y1] = world;
  const w = x1 - x0;
  const h = y1 - y0;
  const [wide, high] = [Math.max(1, width - 2 * pad), Math.max(1, height - 2 * pad)];
  // Whatever the unit: a picture can be light years or nanometers wide. One that is a line or a dot has a side of 0.
  const s = w > 0 || h > 0 ? Math.min(wide / Math.max(0, w), high / Math.max(0, h)) : Math.min(wide, high);
  const ox = (width - w * s) / 2 - x0 * s;
  const oy = (height + h * s) / 2 + y0 * s;
  return { ax: s * pz.scale, bx: ox * pz.scale + pz.offsetX, ay: -s * pz.scale, by: oy * pz.scale + pz.offsetY };
}

/** Stretches `world` over a rectangle of the canvas, x and y each with a scale of its own, then applies pan/zoom. */
export function stretch(
  world: Bounds,
  area: { left: number; right: number; top: number; bottom: number },
  pz: PanZoomState,
): Transform {
  const [x0, y0, x1, y1] = world;
  const sx = Math.max(1, area.right - area.left) / (x1 - x0 || 1);
  const sy = Math.max(1, area.bottom - area.top) / (y1 - y0 || 1);
  return {
    ax: sx * pz.scale,
    bx: (area.left - x0 * sx) * pz.scale + pz.offsetX,
    ay: -sy * pz.scale,
    by: (area.bottom + y0 * sy) * pz.scale + pz.offsetY,
  };
}

/** The world rectangle visible through a transform. */
export function visibleWorld(t: Transform, width: number, height: number): Bounds {
  const xa = -t.bx / t.ax;
  const xb = (width - t.bx) / t.ax;
  const ya = (height - t.by) / t.ay;
  const yb = -t.by / t.ay;
  return [Math.min(xa, xb), Math.min(ya, yb), Math.max(xa, xb), Math.max(ya, yb)];
}

/** A "nice" step (1, 2 or 5 times a power of ten) near `span / target`. */
export function niceStep(span: number, target: number): number {
  if (!(span > 0) || !Number.isFinite(span)) return 1;
  const raw = span / Math.max(1, target);
  const power = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / power;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * power;
}

/**
 * The multiples of `step` from `lo` to `hi`, at most `most` of them. They are counted first: a step can be too small
 * to change a large number, so going on until `hi` is reached might never end.
 */
export function multiples(lo: number, hi: number, step: number, most = 200): number[] {
  const first = Math.ceil(lo / step);
  const count = Math.min(most, Math.floor(hi / step + 1e-9) - first + 1);
  return count > 0 ? Array.from({ length: count }, (_, i) => (first + i) * step) : [];
}

/**
 * Pointer and wheel handling for a canvas: drag to pan, wheel or pinch to zoom, double-click to reset; with the
 * canvas focused, arrow keys pan, + and - zoom and 0 resets.
 */
export class PanZoomHandler {
  private state = identity();
  private pointers = new Map<number, { x: number; y: number }>();
  private pinchDistance = 0;
  private readonly abort = new AbortController();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onChange: (state: PanZoomState) => void,
  ) {
    const opts = { signal: this.abort.signal };
    canvas.addEventListener('wheel', (e) => this.onWheel(e), { ...opts, passive: false });
    canvas.addEventListener('pointerdown', (e) => this.onDown(e), opts);
    canvas.addEventListener('pointermove', (e) => this.onMove(e), opts);
    canvas.addEventListener('pointerup', (e) => this.onUp(e), opts);
    canvas.addEventListener('pointercancel', (e) => this.onUp(e), opts);
    canvas.addEventListener('dblclick', () => this.reset(), opts);
    canvas.addEventListener('keydown', (e) => this.onKey(e), opts);
  }

  get value(): PanZoomState {
    return this.state;
  }

  get zoomed(): boolean {
    return this.state.scale !== 1 || this.state.offsetX !== 0 || this.state.offsetY !== 0;
  }

  reset(): void {
    this.set(identity());
  }

  destroy(): void {
    this.abort.abort();
  }

  private set(state: PanZoomState): void {
    this.state = state;
    this.onChange(state);
  }

  private local(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const { x, y } = this.local(e);
    const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    this.set(zoomAt(this.state, x, y, Math.exp(-delta * 0.0015)));
  }

  private onDown(e: PointerEvent): void {
    // A scroll can generate pointermove before the browser takes over with pointercancel.
    // Do not move the model even a few pixels unless the person explicitly enabled touch pan.
    if (e.pointerType === 'touch' && !this.canvas.hasAttribute('data-touch-pan')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    this.canvas.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 2) this.pinchDistance = this.distance();
    this.canvas.style.cursor = 'grabbing';
  }

  private onMove(e: PointerEvent): void {
    const last = this.pointers.get(e.pointerId);
    if (!last) return;
    e.preventDefault();
    if (this.pointers.size === 1) {
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.set(panBy(this.state, e.clientX - last.x, e.clientY - last.y));
      return;
    }
    // Two pointers: zoom about their midpoint by the change in their distance, and pan with the midpoint.
    const before = this.midpoint();
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const after = this.midpoint();
    const distance = this.distance();
    let state = panBy(this.state, after.x - before.x, after.y - before.y);
    if (this.pinchDistance > 0 && distance > 0) {
      const { x, y } = this.local({ clientX: after.x, clientY: after.y });
      state = zoomAt(state, x, y, distance / this.pinchDistance);
    }
    this.pinchDistance = distance;
    this.set(state);
  }

  private onUp(e: PointerEvent): void {
    this.pointers.delete(e.pointerId);
    this.pinchDistance = this.pointers.size === 2 ? this.distance() : 0;
    if (this.pointers.size === 0) this.canvas.style.cursor = '';
  }

  private onKey(e: KeyboardEvent): void {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const step = 40;
    const moves: Record<string, () => PanZoomState> = {
      ArrowLeft: () => panBy(this.state, step, 0),
      ArrowRight: () => panBy(this.state, -step, 0),
      ArrowUp: () => panBy(this.state, 0, step),
      ArrowDown: () => panBy(this.state, 0, -step),
      '+': () => zoomAt(this.state, w / 2, h / 2, 1.25),
      '=': () => zoomAt(this.state, w / 2, h / 2, 1.25),
      '-': () => zoomAt(this.state, w / 2, h / 2, 0.8),
      '0': () => identity(),
    };
    const move = moves[e.key];
    if (!move || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    this.set(move());
  }

  private midpoint(): { x: number; y: number } {
    const [a, b] = [...this.pointers.values()];
    return { x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2 };
  }

  private distance(): number {
    const [a, b] = [...this.pointers.values()];
    return Math.hypot(a!.x - b!.x, a!.y - b!.y);
  }
}
