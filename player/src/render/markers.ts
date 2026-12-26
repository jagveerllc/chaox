/**
 * Drawing many points (cx.points, and network nodes) on a 2D canvas.
 *
 * Up to VECTOR_LIMIT points are drawn as anti-aliased circles, batched into one path per color. Above that, points
 * are written straight into an ImageData (opaque discs, a few pixels each), which keeps 250k points at interactive
 * frame rates. Neither path allocates per point: positions are read from the typed arrays, per-point colors are
 * indexes into a small style table, and scratch buffers are reused between frames.
 */

import type { ResolvedColors } from '../color';
import { parseColor } from '../color';
import { pack } from '../palette';
import type { Bounds, NDArray } from '../types';
import type { Surface } from './surface';
import type { Transform } from './viewport';

export const VECTOR_LIMIT = 15_000;
const TWO_PI = Math.PI * 2;
const MAX_RADIUS = 40;
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Buffers a panel keeps between frames. */
export class Scratch {
  index = new Uint32Array(0);
  order = new Uint32Array(0);
  image: ImageData | null = null;
  private discs = new Map<string, Disc>();

  ensure(n: number): void {
    if (this.index.length < n) {
      const size = Math.max(n, this.index.length * 2, 1024);
      this.index = new Uint32Array(size);
      this.order = new Uint32Array(size);
    }
  }

  imageFor(ctx: CanvasRenderingContext2D, width: number, height: number): ImageData {
    if (!this.image || this.image.width !== width || this.image.height !== height) {
      this.image = ctx.createImageData(width, height);
    }
    return this.image;
  }

  /** A disc of radius r device pixels: pixel offsets (dy * rowWidth + dx), the (dx, dy) pairs, and its extent. */
  disc(r: number, rowWidth: number): Disc {
    const rq = Math.max(0.5, Math.round(r * 2) / 2);
    const key = `${rq}:${rowWidth}`;
    let d = this.discs.get(key);
    if (d) return d;
    const pairs: number[] = [];
    const R = Math.ceil(rq);
    const r2 = rq * rq + 0.25;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) if (dx * dx + dy * dy <= r2) pairs.push(dx, dy);
    const count = pairs.length / 2;
    const offsets = new Int32Array(count);
    for (let i = 0; i < count; i++) offsets[i] = pairs[i * 2 + 1]! * rowWidth + pairs[i * 2]!;
    d = { offsets, pairs: Int32Array.from(pairs), count, extent: R };
    if (this.discs.size > 64) this.discs.clear();
    this.discs.set(key, d);
    return d;
  }
}

export interface Disc {
  offsets: Int32Array;
  pairs: Int32Array;
  count: number;
  extent: number;
}

/** The default radius for n points when no size is given. */
export function defaultRadius(n: number): number {
  return n <= 500 ? 4 : n <= 5_000 ? 3 : n <= 20_000 ? 2 : 1.5;
}

function radiusOf(size: number | NDArray | undefined, i: number, fallback: number): number {
  if (size === undefined) return fallback;
  const r = typeof size === 'number' ? size : size.data[i]!;
  return r > MAX_RADIUS ? MAX_RADIUS : r;
}

/** Sorts item indexes by style (counting sort into scratch.order); returns the start of each style's run. */
function groupByStyle(colors: ResolvedColors, n: number, groups: number, scratch: Scratch): Uint32Array {
  const styles = colors.css.length;
  const starts = new Uint32Array(groups + 1);
  const index = colors.index!;
  const g = (i: number): number => (groups === styles ? index[i]! : Math.floor((index[i]! * groups) / styles));
  for (let i = 0; i < n; i++) starts[g(i) + 1]!++;
  for (let s = 0; s < groups; s++) starts[s + 1]! += starts[s]!;
  const fill = starts.slice(0, groups);
  const order = scratch.order;
  for (let i = 0; i < n; i++) order[fill[g(i)]!++] = i;
  return starts;
}

function groupCss(colors: ResolvedColors, groups: number, g: number): string {
  const styles = colors.css.length;
  return groups === styles
    ? colors.css[g]!
    : colors.css[Math.min(styles - 1, Math.floor(((g + 0.5) * styles) / groups))]!;
}

export interface MarkerInput {
  surface: Surface;
  t: Transform;
  xy: ArrayLike<number>;
  n: number;
  colors: ResolvedColors;
  size: number | NDArray | undefined;
  radius: number;
  scratch: Scratch;
}

/** Anti-aliased circles, one path per style. */
export function drawMarkersVector(ctx: CanvasRenderingContext2D, input: MarkerInput): void {
  const { surface, t, xy, n, colors, size, radius, scratch } = input;
  const { ax, bx, ay, by } = t;
  const w = surface.width;
  const h = surface.height;
  const one = (i: number): void => {
    const x = xy[i * 2]! * ax + bx;
    const y = xy[i * 2 + 1]! * ay + by;
    const r = radiusOf(size, i, radius);
    if (!(r > 0) || x < -r || y < -r || x > w + r || y > h + r) return; // also skips NaN
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, TWO_PI);
  };
  if (!colors.index) {
    ctx.fillStyle = colors.css[0]!;
    ctx.beginPath();
    for (let i = 0; i < n; i++) one(i);
    ctx.fill();
    return;
  }
  scratch.ensure(n);
  const groups = colors.css.length;
  const starts = groupByStyle(colors, n, groups, scratch);
  const order = scratch.order;
  for (let s = 0; s < groups; s++) {
    if (starts[s] === starts[s + 1]) continue;
    ctx.fillStyle = colors.css[s]!;
    ctx.beginPath();
    for (let k = starts[s]!; k < starts[s + 1]!; k++) one(order[k]!);
    ctx.fill();
  }
}

/** Opaque discs written into `image` (device pixels). */
export function drawMarkersPixels(image: ImageData, input: MarkerInput): void {
  const { surface, t, xy, n, colors, size, radius, scratch } = input;
  const W = image.width;
  const H = image.height;
  const u32 = new Uint32Array(image.data.buffer);
  const dpr = surface.dpr;
  const ax = t.ax * dpr;
  const bx = t.bx * dpr;
  const ay = t.ay * dpr;
  const by = t.by * dpr;
  const index = colors.index;
  const packed = colors.packed;
  const uniformSize = typeof size !== 'object';
  let disc = scratch.disc(radiusOf(size as number | undefined, 0, radius) * dpr, W);
  for (let i = 0; i < n; i++) {
    if (!uniformSize) {
      const r = radiusOf(size, i, radius);
      if (!(r > 0)) continue;
      disc = scratch.disc(r * dpr, W);
    }
    const R = disc.extent;
    const fx = xy[i * 2]! * ax + bx;
    const fy = xy[i * 2 + 1]! * ay + by;
    if (!(fx > -R && fy > -R && fx < W + R && fy < H + R)) continue; // off screen, or NaN
    const x = Math.floor(fx);
    const y = Math.floor(fy);
    const color = packed[index ? index[i]! : 0]!;
    const { offsets, pairs, count } = disc;
    if (x >= R && y >= R && x < W - R && y < H - R) {
      const base = y * W + x;
      for (let k = 0; k < count; k++) u32[base + offsets[k]!] = color;
    } else {
      for (let k = 0; k < count; k++) {
        const px = x + pairs[k * 2]!;
        const py = y + pairs[k * 2 + 1]!;
        if (px >= 0 && py >= 0 && px < W && py < H) u32[py * W + px] = color;
      }
    }
  }
}

export interface TrailInput {
  surface: Surface;
  t: Transform;
  /** Positions, oldest first; the last is the current frame. All have n points. */
  steps: ArrayLike<number>[];
  n: number;
  colors: ResolvedColors;
  scratch: Scratch;
  /** Segments longer than this (world units) are skipped: a point that wrapped around a periodic boundary. */
  jump: [number, number];
  /** Fade the old positions of oriented glyphs faster so the current heading stays legible. */
  oriented?: boolean;
}

function trailAlpha(j: number, segments: number, oriented = false): number {
  const age = (j + 1) / segments;
  return oriented ? 0.02 + 0.4 * age * age : 0.12 + 0.5 * age;
}

/** Fading polylines behind each point, one path per style and age. */
export function drawTrailsVector(ctx: CanvasRenderingContext2D, input: TrailInput): void {
  const { t, steps, n, colors, scratch, jump } = input;
  const { ax, bx, ay, by } = t;
  const segments = steps.length - 1;
  if (segments < 1) return;
  const groups = colors.index ? Math.min(colors.css.length, 32) : 1;
  let starts: Uint32Array | null = null;
  if (colors.index) {
    scratch.ensure(n);
    starts = groupByStyle(colors, n, groups, scratch);
  }
  const order = scratch.order;
  ctx.lineWidth = 1.25;
  ctx.lineCap = 'round';
  for (let j = 0; j < segments; j++) {
    const a = steps[j]!;
    const b = steps[j + 1]!;
    ctx.globalAlpha = trailAlpha(j, segments, input.oriented);
    for (let g = 0; g < groups; g++) {
      const from = starts ? starts[g]! : 0;
      const to = starts ? starts[g + 1]! : n;
      if (from === to) continue;
      ctx.strokeStyle = groupCss(colors, groups, g);
      ctx.beginPath();
      for (let k = from; k < to; k++) {
        const i = starts ? order[k]! : k;
        const x0 = a[i * 2]!;
        const y0 = a[i * 2 + 1]!;
        const x1 = b[i * 2]!;
        const y1 = b[i * 2 + 1]!;
        if (!(Math.abs(x1 - x0) <= jump[0] && Math.abs(y1 - y0) <= jump[1])) continue;
        ctx.moveTo(x0 * ax + bx, y0 * ay + by);
        ctx.lineTo(x1 * ax + bx, y1 * ay + by);
      }
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

/** Earlier positions as dots blended over the background. */
export function drawTrailsPixels(image: ImageData, input: TrailInput): void {
  const { surface, t, steps, n, colors } = input;
  const W = image.width;
  const H = image.height;
  const data = image.data;
  const dpr = surface.dpr;
  const ax = t.ax * dpr;
  const bx = t.bx * dpr;
  const ay = t.ay * dpr;
  const by = t.by * dpr;
  const index = colors.index;
  const packed = colors.packed;
  const segments = steps.length - 1;
  for (let j = 0; j < segments; j++) {
    const p = steps[j]!;
    const alpha = trailAlpha(j, segments, input.oriented);
    for (let i = 0; i < n; i++) {
      const fx = p[i * 2]! * ax + bx;
      const fy = p[i * 2 + 1]! * ay + by;
      if (!(fx >= 0 && fy >= 0 && fx < W && fy < H)) continue;
      const c = packed[index ? index[i]! : 0]!;
      const r = LITTLE_ENDIAN ? c & 255 : c >>> 24;
      const g = LITTLE_ENDIAN ? (c >>> 8) & 255 : (c >>> 16) & 255;
      const b = LITTLE_ENDIAN ? (c >>> 16) & 255 : (c >>> 8) & 255;
      const o = ((fy | 0) * W + (fx | 0)) * 4;
      data[o] = data[o]! + (r - data[o]!) * alpha;
      data[o + 1] = data[o + 1]! + (g - data[o + 1]!) * alpha;
      data[o + 2] = data[o + 2]! + (b - data[o + 2]!) * alpha;
    }
  }
}

/** Fills an ImageData with one opaque CSS color. */
export function clearImage(image: ImageData, color: string): void {
  const rgba = parseColor(color) ?? [10, 14, 21, 255];
  new Uint32Array(image.data.buffer).fill(pack(rgba[0], rgba[1], rgba[2], 255));
}

/** Text labels next to points (only for a few hundred points): one text per point, or one for all. */
export function drawLabels(
  ctx: CanvasRenderingContext2D,
  input: Pick<MarkerInput, 'surface' | 't' | 'xy' | 'n' | 'size' | 'radius'>,
  labels: string | string[],
  color: string,
  font: string,
): void {
  const { t, xy, n, size, radius, surface } = input;
  ctx.fillStyle = color;
  ctx.font = `10px ${font}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  const clip = (label: string): string => (label.length > 24 ? `${label.slice(0, 23)}…` : label);
  const shared = typeof labels === 'string' ? clip(labels) : null;
  if (shared === '') return;
  for (let i = 0; i < n; i++) {
    const label = shared ?? (labels as string[])[i];
    if (!label) continue;
    const x = xy[i * 2]! * t.ax + t.bx;
    const y = xy[i * 2 + 1]! * t.ay + t.by;
    if (!(x >= 0 && y >= 0 && x <= surface.width && y <= surface.height)) continue;
    ctx.fillText(shared ?? clip(label), x + radiusOf(size, i, radius) + 3, y);
  }
}

/** World extent of positions (finite values only), or null when there are none. */
export function extentOf(xy: ArrayLike<number>, n: number): Bounds | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = xy[i * 2]!;
    const y = xy[i * 2 + 1]!;
    // Comparisons with NaN are false, so this also skips NaN.
    if (!(x > -Infinity && x < Infinity && y > -Infinity && y < Infinity)) continue;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  return x0 <= x1 && y0 <= y1 ? [x0, y0, x1, y1] : null;
}
