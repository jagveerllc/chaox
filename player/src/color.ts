/** Resolving C1 colors (one CSS color, one per item, numbers through a palette) for the renderers. */

import { pack, palette, paletteIndex } from './palette';
import type { ColorSpec, NDArray } from './types';

export type RGBA = [number, number, number, number];

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)(?:[\s,/]+([\d.]+%?))?\s*\)$/i;

const parsed = new Map<string, RGBA | null>();
let probe: CanvasRenderingContext2D | null | undefined;

function channel(text: string, max: number): number {
  const v = text.endsWith('%') ? (parseFloat(text) / 100) * max : parseFloat(text);
  return Math.max(0, Math.min(max, v));
}

function parseDirect(color: string): RGBA | null {
  const hex = HEX.exec(color);
  if (hex) {
    let h = hex[1]!;
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) : 255;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), a];
  }
  const rgb = RGB.exec(color);
  if (rgb) {
    const alpha = rgb[4] === undefined ? 1 : channel(rgb[4], 1);
    return [
      Math.round(channel(rgb[1]!, 255)),
      Math.round(channel(rgb[2]!, 255)),
      Math.round(channel(rgb[3]!, 255)),
      Math.round(alpha * 255),
    ];
  }
  return null;
}

/** Parses a CSS color (hex, rgb(), or anything the browser's canvas understands, such as names and hsl()). */
export function parseColor(color: string): RGBA | null {
  const key = color.trim().toLowerCase();
  const hit = parsed.get(key);
  if (hit !== undefined) return hit;
  let rgba = parseDirect(key);
  if (!rgba) {
    if (probe === undefined) {
      probe = typeof document !== 'undefined' ? (document.createElement('canvas').getContext('2d') ?? null) : null;
    }
    if (probe) {
      // An invalid color leaves fillStyle unchanged, so set a sentinel first.
      probe.fillStyle = '#010203';
      probe.fillStyle = key;
      const normalized = String(probe.fillStyle);
      rgba = normalized === '#010203' && key !== '#010203' ? null : parseDirect(normalized);
    }
  }
  if (parsed.size > 4096) parsed.clear();
  parsed.set(key, rgba);
  return rgba;
}

/** Per-item colors as indexes into a small table of styles, so renderers can batch by style. */
export interface ResolvedColors {
  /** Index per item into `css`/`packed`; null when every item has style 0. */
  index: Uint32Array | null;
  css: string[];
  packed: Uint32Array;
  /** Whether numbers were mapped through a palette (the panel then shows a legend). */
  mapped: boolean;
}

function isArray(value: unknown): value is NDArray {
  return typeof value === 'object' && value !== null && 'data' in value && 'shape' in value;
}

function cssOf(rgba: RGBA): string {
  return rgba[3] === 255
    ? `rgb(${rgba[0]},${rgba[1]},${rgba[2]})`
    : `rgba(${rgba[0]},${rgba[1]},${rgba[2]},${rgba[3] / 255})`;
}

const NO_DATA: RGBA = [128, 128, 128, 160];

/**
 * Resolves a color spec for `n` items. Numbers map through `paletteName` over `[lo, hi]`; NaN shows as gray. An
 * invalid CSS color falls back to `fallback`. `scratch` is reused between calls when it is large enough.
 */
export function resolveColors(
  spec: ColorSpec | undefined,
  n: number,
  paletteName: string | undefined,
  range: [number, number],
  fallback: string,
  scratch?: Uint32Array,
): ResolvedColors {
  const fallbackRgba = parseColor(fallback) ?? [34, 211, 238, 255];
  const single = (rgba: RGBA, mapped = false): ResolvedColors => ({
    index: null,
    css: [cssOf(rgba)],
    packed: Uint32Array.of(pack(rgba[0], rgba[1], rgba[2], rgba[3])),
    mapped,
  });
  if (spec === undefined) return single(fallbackRgba);
  if (typeof spec === 'string') return single(parseColor(spec) ?? fallbackRgba);
  const p = palette(paletteName);
  const [lo, hi] = range;
  if (typeof spec === 'number') {
    const i = paletteIndex(spec, lo, hi);
    return single(i < 0 ? NO_DATA : [p.rgb[i * 3]!, p.rgb[i * 3 + 1]!, p.rgb[i * 3 + 2]!, 255], true);
  }
  const index = scratch && scratch.length >= n ? scratch.subarray(0, n) : new Uint32Array(n);
  if (isArray(spec)) {
    // 256 palette entries, then "no data" at 256.
    const values = spec.data;
    const count = Math.min(n, values.length);
    for (let i = 0; i < count; i++) {
      const k = paletteIndex(values[i]!, lo, hi);
      index[i] = k < 0 ? 256 : k;
    }
    for (let i = count; i < n; i++) index[i] = 256;
    const packed = new Uint32Array(257);
    packed.set(p.packed);
    packed[256] = pack(NO_DATA[0], NO_DATA[1], NO_DATA[2], NO_DATA[3]);
    return { index, css: [...p.css, cssOf(NO_DATA)], packed, mapped: true };
  }
  // One CSS color per item: a table of the distinct colors.
  const styles = new Map<string, number>();
  const rgbas: RGBA[] = [];
  for (let i = 0; i < n; i++) {
    const color = spec[i] ?? fallback;
    let k = styles.get(color);
    if (k === undefined) {
      k = rgbas.length;
      styles.set(color, k);
      rgbas.push(parseColor(color) ?? fallbackRgba);
    }
    index[i] = k;
  }
  return {
    index,
    css: rgbas.map(cssOf),
    packed: Uint32Array.from(rgbas, (c) => pack(c[0], c[1], c[2], c[3])),
    mapped: false,
  };
}

/** The colors of items that each are in a named state: `spec` indexes `colors` (checked when the frame was decoded). */
export function stateColors(
  spec: ColorSpec | undefined,
  n: number,
  colors: string[],
  scratch?: Uint32Array,
): ResolvedColors {
  const rgbas = colors.map((color) => parseColor(color) ?? NO_DATA);
  const css = rgbas.map(cssOf);
  const packed = Uint32Array.from(rgbas, (c) => pack(c[0], c[1], c[2], c[3]));
  if (!isArray(spec)) {
    const i = typeof spec === 'number' ? spec : 0;
    return { index: null, css: [css[i]!], packed: Uint32Array.of(packed[i]!), mapped: false };
  }
  const index = scratch && scratch.length >= n ? scratch.subarray(0, n) : new Uint32Array(n);
  index.set(spec.data.subarray(0, n));
  return { index, css, packed, mapped: false };
}

/** The range numbers in a color spec span, for running min/max (null when the spec isn't numeric). */
export function numericColors(spec: ColorSpec | undefined): ArrayLike<number> | null {
  if (typeof spec === 'number') return [spec];
  if (isArray(spec)) return spec.data;
  return null;
}
