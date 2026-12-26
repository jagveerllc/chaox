/** Turning a grid's values into pixels for a heatmap image. */

import { pack, paletteIndex } from '../palette';

/** Canvases larger than this per side may fail to draw, so bigger grids are sampled down to it. */
export const MAX_GRID_SIDE = 8192;

export interface GridPixels {
  width: number;
  height: number;
  /** Packed colors (see `pack`), top row first. */
  pixels: Uint32Array;
  /** Whether the grid was sampled down to fit. */
  sampled: boolean;
}

/**
 * The image of a `rows` x `cols` grid (row-major `values`, row 0 drawn at the bottom), colored through `lut` over
 * `[lo, hi]`; NaN is transparent. A side longer than `maxSide` is sampled down (nearest cell).
 */
export function paintGrid(
  values: ArrayLike<number>,
  rows: number,
  cols: number,
  lut: Uint32Array,
  lo: number,
  hi: number,
  maxSide = MAX_GRID_SIDE,
  states?: Uint32Array,
): GridPixels {
  const width = Math.min(cols, maxSide);
  const height = Math.min(rows, maxSide);
  const pixels = new Uint32Array(width * height);
  const transparent = pack(0, 0, 0, 0);
  const sampled = width !== cols || height !== rows;
  for (let y = 0; y < height; y++) {
    const r = rows - 1 - (sampled ? Math.floor(((y + 0.5) * rows) / height) : y); // row 0 at the bottom
    const src = r * cols;
    const dst = y * width;
    for (let x = 0; x < width; x++) {
      const c = sampled ? Math.floor(((x + 0.5) * cols) / width) : x;
      const value = values[src + c]!;
      if (states) {
        pixels[dst + x] = states[value] ?? transparent;
        continue;
      }
      const k = paletteIndex(value, lo, hi);
      pixels[dst + x] = k < 0 ? transparent : lut[k]!;
    }
  }
  return { width, height, pixels, sampled };
}
