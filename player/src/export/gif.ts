/**
 * An animated GIF encoder (GIF89a), written for the player's frames: flat backgrounds, a few palettes, anti-aliased
 * edges.
 *
 * - **Palette.** Each frame gets its own color table of up to 256 colors. A frame with at most 256 distinct colors is
 *   kept exactly. Otherwise the colors that cover a lot of the frame (backgrounds, panel surfaces, text) keep their
 *   exact value, and the rest is quantised by median cut over a 15-bit histogram. Without dithering, flat areas stay
 *   flat and compress well. Exact backgrounds also mean that a frame's changed rectangle never shows a seam against
 *   the pixels left from earlier frames.
 * - **Frames.** Only the rectangle that changed since the previous frame is written ("do not dispose"); a frame
 *   that didn't change lengthens the previous one's delay.
 * - **LZW.** Variable-width codes up to 12 bits, a clear code when the table is full, 255-byte sub-blocks.
 *
 * Memory stays bounded: the previous frame's pixels and one encoded frame waiting for its delay.
 */

import { ByteWriter } from './bytes';

export interface Quantized {
  /** RGB triples, `colors` of them. */
  palette: Uint8Array;
  colors: number;
  /** One palette index per pixel, row by row. */
  indices: Uint8Array;
}

/** At most this many exact colors are reserved for the colors that cover a lot of a frame. */
const MAX_RESERVED = 32;
/** A color is reserved when it covers at least this share of the frame. */
const RESERVE_SHARE = 0.002;

const EMPTY = -1;

/**
 * Quantises the `w` x `h` rectangle at (`x0`, `y0`) of an RGBA image `stride` pixels wide to at most `maxColors`
 * colors (alpha is ignored: the player's frames are opaque).
 */
export function quantize(
  rgba: ArrayLike<number>,
  stride: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  maxColors = 256,
): Quantized {
  const exact = quantizeExact(rgba, stride, x0, y0, w, h, maxColors);
  if (exact) return exact;
  return quantizeMedianCut(rgba, stride, x0, y0, w, h, maxColors);
}

/** The frame's own colors when it has at most `maxColors`, else null. */
function quantizeExact(
  rgba: ArrayLike<number>,
  stride: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  maxColors: number,
): Quantized | null {
  const SIZE = 1024; // open addressing; at most 256 of 1024 slots are used
  const keys = new Int32Array(SIZE).fill(EMPTY);
  const slots = new Uint8Array(SIZE);
  const palette = new Uint8Array(maxColors * 3);
  const indices = new Uint8Array(w * h);
  let colors = 0;
  let lastRgb = -1;
  let lastIndex = 0;
  for (let y = 0; y < h; y++) {
    let p = ((y0 + y) * stride + x0) * 4;
    const row = y * w;
    for (let x = 0; x < w; x++, p += 4) {
      const rgb = (rgba[p]! << 16) | (rgba[p + 1]! << 8) | rgba[p + 2]!;
      if (rgb !== lastRgb) {
        let slot = Math.imul(rgb, 0x9e3779b1) >>> 22;
        while (keys[slot] !== EMPTY && keys[slot] !== rgb) slot = (slot + 1) & (SIZE - 1);
        if (keys[slot] === EMPTY) {
          if (colors === maxColors) return null;
          keys[slot] = rgb;
          slots[slot] = colors;
          palette[colors * 3] = rgb >>> 16;
          palette[colors * 3 + 1] = (rgb >>> 8) & 0xff;
          palette[colors * 3 + 2] = rgb & 0xff;
          colors++;
        }
        lastRgb = rgb;
        lastIndex = slots[slot]!;
      }
      indices[row + x] = lastIndex;
    }
  }
  return { palette: palette.subarray(0, Math.max(1, colors) * 3), colors: Math.max(1, colors), indices };
}

const BINS = 32768;

const binOf = (r: number, g: number, b: number): number => ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);

interface Box {
  /** Range in the `order` array of bin ids. */
  start: number;
  end: number;
  count: number;
}

function quantizeMedianCut(
  rgba: ArrayLike<number>,
  stride: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  maxColors: number,
): Quantized {
  const count = new Float64Array(BINS);
  const sumR = new Float64Array(BINS);
  const sumG = new Float64Array(BINS);
  const sumB = new Float64Array(BINS);
  // Per bin, the first exact color seen in it and how many pixels have exactly that color.
  const rep = new Int32Array(BINS).fill(EMPTY);
  const repCount = new Float64Array(BINS);
  for (let y = 0; y < h; y++) {
    let p = ((y0 + y) * stride + x0) * 4;
    for (let x = 0; x < w; x++, p += 4) {
      const r = rgba[p]!;
      const g = rgba[p + 1]!;
      const b = rgba[p + 2]!;
      const bin = binOf(r, g, b);
      count[bin]!++;
      sumR[bin]! += r;
      sumG[bin]! += g;
      sumB[bin]! += b;
      const rgb = (r << 16) | (g << 8) | b;
      if (rep[bin] === EMPTY) {
        rep[bin] = rgb;
        repCount[bin] = 1;
      } else if (rep[bin] === rgb) {
        repCount[bin]!++;
      }
    }
  }

  // Colors that cover a lot of the frame keep their exact value.
  const total = w * h;
  const candidates: number[] = [];
  for (let bin = 0; bin < BINS; bin++) if (repCount[bin]! >= Math.max(2, total * RESERVE_SHARE)) candidates.push(bin);
  candidates.sort((a, b) => repCount[b]! - repCount[a]!);
  const reserved = candidates.slice(0, Math.min(MAX_RESERVED, maxColors >> 2));
  const palette = new Uint8Array(maxColors * 3);
  const reservedIndex = new Int16Array(BINS).fill(EMPTY);
  let colors = 0;
  for (const bin of reserved) {
    const rgb = rep[bin]!;
    const r = rgb >>> 16;
    const g = (rgb >>> 8) & 0xff;
    const b = rgb & 0xff;
    palette[colors * 3] = r;
    palette[colors * 3 + 1] = g;
    palette[colors * 3 + 2] = b;
    reservedIndex[bin] = colors++;
    const n = repCount[bin]!;
    count[bin]! -= n;
    sumR[bin]! -= r * n;
    sumG[bin]! -= g * n;
    sumB[bin]! -= b * n;
  }

  // Median cut over the remaining bins, weighted by their pixel counts.
  let occupied = 0;
  for (let bin = 0; bin < BINS; bin++) if (count[bin]! > 0) occupied++;
  const order = new Int32Array(occupied);
  for (let bin = 0, i = 0; bin < BINS; bin++) if (count[bin]! > 0) order[i++] = bin;
  const boxes: Box[] = [];
  if (occupied > 0) boxes.push({ start: 0, end: occupied, count: sumOf(count, order, 0, occupied) });
  const budget = maxColors - colors;
  while (boxes.length < budget) {
    // Split the box with the most pixels times its widest side.
    let best = -1;
    let bestScore = 0;
    let bestAxis = 0;
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i]!;
      if (box.end - box.start < 2) continue;
      const [axis, extent] = widestAxis(order, box);
      const score = box.count * extent;
      if (score > bestScore) {
        bestScore = score;
        best = i;
        bestAxis = axis;
      }
    }
    if (best < 0) break;
    const box = boxes[best]!;
    const shift = bestAxis === 0 ? 10 : bestAxis === 1 ? 5 : 0;
    const part = order.subarray(box.start, box.end);
    part.sort((a, b) => ((a >> shift) & 31) - ((b >> shift) & 31));
    // The weighted median, keeping at least one bin on each side.
    const half = box.count / 2;
    let acc = 0;
    let cut = box.start + 1;
    for (let k = box.start; k < box.end - 1; k++) {
      acc += count[order[k]!]!;
      cut = k + 1;
      if (acc >= half) break;
    }
    const left: Box = { start: box.start, end: cut, count: sumOf(count, order, box.start, cut) };
    const right: Box = { start: cut, end: box.end, count: box.count - left.count };
    boxes.splice(best, 1, left, right);
  }

  // Each box's color is its mean; each bin maps to its box's color or to a closer reserved color.
  const lut = new Uint8Array(BINS);
  const firstBox = colors;
  for (const box of boxes) {
    let r = 0;
    let g = 0;
    let b = 0;
    for (let k = box.start; k < box.end; k++) {
      const bin = order[k]!;
      r += sumR[bin]!;
      g += sumG[bin]!;
      b += sumB[bin]!;
    }
    palette[colors * 3] = Math.round(r / box.count);
    palette[colors * 3 + 1] = Math.round(g / box.count);
    palette[colors * 3 + 2] = Math.round(b / box.count);
    colors++;
  }
  boxes.forEach((box, i) => {
    const own = firstBox + i;
    for (let k = box.start; k < box.end; k++) {
      const bin = order[k]!;
      const n = count[bin]!;
      const r = sumR[bin]! / n;
      const g = sumG[bin]! / n;
      const b = sumB[bin]! / n;
      let index = own;
      let best = distance(palette, own, r, g, b);
      for (let j = 0; j < firstBox; j++) {
        const d = distance(palette, j, r, g, b);
        if (d < best) {
          best = d;
          index = j;
        }
      }
      lut[bin] = index;
    }
  });
  // Bins whose pixels were all a reserved color map to it.
  for (const bin of reserved) if (count[bin]! <= 0) lut[bin] = reservedIndex[bin]!;

  const indices = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let p = ((y0 + y) * stride + x0) * 4;
    const row = y * w;
    for (let x = 0; x < w; x++, p += 4) {
      const r = rgba[p]!;
      const g = rgba[p + 1]!;
      const b = rgba[p + 2]!;
      const bin = binOf(r, g, b);
      const exact = reservedIndex[bin]!;
      indices[row + x] = exact >= 0 && rep[bin] === ((r << 16) | (g << 8) | b) ? exact : lut[bin]!;
    }
  }
  return { palette: palette.subarray(0, Math.max(1, colors) * 3), colors: Math.max(1, colors), indices };
}

function sumOf(count: Float64Array, order: Int32Array, start: number, end: number): number {
  let n = 0;
  for (let k = start; k < end; k++) n += count[order[k]!]!;
  return n;
}

/** The axis (0 red, 1 green, 2 blue) along which a box's bins spread most, and that spread (in 5-bit steps). */
function widestAxis(order: Int32Array, box: Box): [number, number] {
  let rLo = 31;
  let rHi = 0;
  let gLo = 31;
  let gHi = 0;
  let bLo = 31;
  let bHi = 0;
  for (let k = box.start; k < box.end; k++) {
    const bin = order[k]!;
    const r = bin >> 10;
    const g = (bin >> 5) & 31;
    const b = bin & 31;
    if (r < rLo) rLo = r;
    if (r > rHi) rHi = r;
    if (g < gLo) gLo = g;
    if (g > gHi) gHi = g;
    if (b < bLo) bLo = b;
    if (b > bHi) bHi = b;
  }
  // Green counts a little more, as the eye is most sensitive to it.
  const r = (rHi - rLo) * 1.0;
  const g = (gHi - gLo) * 1.2;
  const b = (bHi - bLo) * 0.8;
  if (g >= r && g >= b) return [1, g + 1];
  if (r >= b) return [0, r + 1];
  return [2, b + 1];
}

function distance(palette: Uint8Array, i: number, r: number, g: number, b: number): number {
  const dr = palette[i * 3]! - r;
  const dg = palette[i * 3 + 1]! - g;
  const db = palette[i * 3 + 2]! - b;
  return 2 * dr * dr + 4 * dg * dg + 3 * db * db;
}

const MAX_CODE = 4096;

/** Reused LZW tables: a code per (prefix, next index), valid when stamped with the current generation. */
class LzwTables {
  readonly stamp = new Int32Array(MAX_CODE << 8);
  readonly code = new Int16Array(MAX_CODE << 8);
  generation = 0;
}

/** GIF's LZW: `indices` (each below 2^minCodeSize) as sub-blocks of at most 255 bytes, then a block terminator. */
export function lzwEncode(indices: Uint8Array, minCodeSize: number, out: ByteWriter, tables = new LzwTables()): void {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = end + 1;
  let bits = 0;
  let acc = 0;
  const block = new Uint8Array(255);
  let blockLength = 0;
  const flushBlock = (): void => {
    if (blockLength === 0) return;
    out.u8(blockLength).bytes(block.subarray(0, blockLength));
    blockLength = 0;
  };
  const emit = (code: number): void => {
    acc |= code << bits;
    bits += codeSize;
    while (bits >= 8) {
      block[blockLength++] = acc & 0xff;
      if (blockLength === 255) flushBlock();
      acc >>>= 8;
      bits -= 8;
    }
  };
  const reset = (): void => {
    tables.generation++;
    codeSize = minCodeSize + 1;
    next = end + 1;
  };

  out.u8(minCodeSize);
  reset();
  emit(clear);
  if (indices.length > 0) {
    const { stamp, code } = tables;
    let gen = tables.generation;
    let prefix = indices[0]!;
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i]!;
      const key = (prefix << 8) | k;
      if (stamp[key] === gen) {
        prefix = code[key]!;
        continue;
      }
      emit(prefix);
      if (next < MAX_CODE) {
        stamp[key] = gen;
        code[key] = next++;
        // The decoder adds this entry one code later, so the width grows when `next` passes the next power of two.
        if (next > 1 << codeSize && codeSize < 12) codeSize++;
      } else {
        emit(clear);
        reset();
        gen = tables.generation;
      }
      prefix = k;
    }
    emit(prefix);
  }
  emit(end);
  if (bits > 0) {
    block[blockLength++] = acc & 0xff;
    if (blockLength === 255) flushBlock();
  }
  flushBlock();
  out.u8(0);
}

export interface GifOptions {
  /** Loop forever (default true). */
  loop?: boolean;
}

/** The bits of a color table holding `colors` entries (at least 2). */
function tableBits(colors: number): number {
  let bits = 1;
  while (1 << bits < colors) bits++;
  return bits;
}

/** Writes an animated GIF frame by frame; `finish()` returns it as a Blob. */
export class GifEncoder {
  private readonly parts: Uint8Array<ArrayBuffer>[] = [];
  private previous: Uint32Array | null = null;
  private pending: { image: Uint8Array<ArrayBuffer>; delay: number } | null = null;
  private readonly tables = new LzwTables();
  private finished = false;
  /** Frames written (a frame identical to the one before is merged into it). */
  frames = 0;

  constructor(
    readonly width: number,
    readonly height: number,
    options: GifOptions = {},
  ) {
    if (!(width >= 1 && width <= 0xffff && height >= 1 && height <= 0xffff)) {
      throw new RangeError(`a GIF is 1 to 65535 pixels a side, not ${width} x ${height}`);
    }
    const head = new ByteWriter(64);
    head
      .ascii('GIF89a')
      .u16le(width)
      .u16le(height)
      .u8(0) // no global color table: every frame has its own
      .u8(0)
      .u8(0);
    if (options.loop !== false) {
      // NETSCAPE2.0: loop forever.
      head.u8(0x21).u8(0xff).u8(11).ascii('NETSCAPE2.0').u8(3).u8(1).u16le(0).u8(0);
    }
    this.parts.push(head.finish());
  }

  /** Adds a frame: `rgba` is width x height RGBA pixels, shown for `delay` hundredths of a second. */
  addFrame(rgba: Uint8Array | Uint8ClampedArray, delay: number): void {
    if (this.finished) throw new Error('the GIF is finished');
    const { width, height } = this;
    if (rgba.length !== width * height * 4) {
      throw new RangeError(`a frame of ${width} x ${height} needs ${width * height * 4} bytes, not ${rgba.length}`);
    }
    // Pixels compared 32 bits at a time (a view needs 4-byte alignment; ImageData is aligned, a slice may not be).
    if (rgba.byteOffset % 4 !== 0) rgba = rgba.slice();
    const pixels = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
    let x0 = 0;
    let y0 = 0;
    let x1 = width - 1;
    let y1 = height - 1;
    if (this.previous) {
      const rect = changedRect(this.previous, pixels, width, height);
      if (!rect) {
        if (this.pending) this.pending.delay += delay;
        return;
      }
      [x0, y0, x1, y1] = rect;
    }
    this.flush();
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const q = quantize(rgba, width, x0, y0, w, h);
    const bits = tableBits(q.colors);
    const image = new ByteWriter(w * h + 1024);
    image
      .u8(0x2c)
      .u16le(x0)
      .u16le(y0)
      .u16le(w)
      .u16le(h)
      .u8(0x80 | (bits - 1)); // a local color table of 2^bits entries
    image.bytes(q.palette).zeros((1 << bits) * 3 - q.palette.length);
    lzwEncode(q.indices, Math.max(2, bits), image, this.tables);
    this.pending = { image: image.finish(), delay };
    if (!this.previous) this.previous = new Uint32Array(width * height);
    this.previous.set(pixels);
  }

  /** Writes the frame waiting for its delay. */
  private flush(): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    // Graphic control extension: "do not dispose", so the next frame's rectangle draws over this one.
    const control = new ByteWriter(8);
    control
      .u8(0x21)
      .u8(0xf9)
      .u8(4)
      .u8(1 << 2)
      .u16le(Math.min(0xffff, Math.max(0, Math.round(pending.delay))))
      .u8(0)
      .u8(0);
    this.parts.push(control.finish(), pending.image);
    this.frames++;
  }

  finish(): Blob {
    if (!this.finished) {
      this.flush();
      this.parts.push(new Uint8Array([0x3b]));
      this.finished = true;
    }
    return new Blob(this.parts, { type: 'image/gif' });
  }
}

/** The bounding box (x0, y0, x1, y1) of the pixels that differ, or null when none do. */
export function changedRect(
  a: Uint32Array,
  b: Uint32Array,
  width: number,
  height: number,
): [number, number, number, number] | null {
  let y0 = -1;
  for (let y = 0; y < height && y0 < 0; y++) {
    for (let x = 0, i = y * width; x < width; x++, i++) {
      if (a[i] !== b[i]) {
        y0 = y;
        break;
      }
    }
  }
  if (y0 < 0) return null;
  let y1 = y0;
  for (let y = height - 1; y > y0; y--) {
    let found = false;
    for (let x = 0, i = y * width; x < width; x++, i++) {
      if (a[i] !== b[i]) {
        found = true;
        break;
      }
    }
    if (found) {
      y1 = y;
      break;
    }
  }
  let x0 = width;
  let x1 = -1;
  for (let y = y0; y <= y1; y++) {
    const row = y * width;
    for (let x = 0; x < x0; x++) {
      if (a[row + x] !== b[row + x]) {
        x0 = x;
        break;
      }
    }
    for (let x = width - 1; x > x1; x--) {
      if (a[row + x] !== b[row + x]) {
        x1 = x;
        break;
      }
    }
  }
  return [x0, y0, x1, y1];
}

/** GIF delays are in hundredths of a second: frame i's delay, spread so the total stays on time. */
export function gifDelay(i: number, fps: number): number {
  return Math.round(((i + 1) * 100) / fps) - Math.round((i * 100) / fps);
}
