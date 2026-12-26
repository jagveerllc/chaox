import { describe, expect, it } from 'vitest';
import { ByteWriter } from '../../src/export/bytes';
import { GifEncoder, changedRect, gifDelay, lzwEncode, quantize } from '../../src/export/gif';
import { rng } from '../fixtures/encoder';
import { decodeGif } from '../fixtures/gif-decode';

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Where two byte arrays first differ (their shorter length when one is a prefix of the other), or -1 when they are
 * equal. For large frames: `toEqual` compares a typed array element by element, which takes seconds for 480,000
 * bytes and ran into the test timeout on a busy machine.
 */
function firstDifference(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

/** An RGBA image whose pixels come from `color(x, y)` as [r, g, b]. */
function image(w: number, h: number, color: (x: number, y: number) => [number, number, number]): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = color(x, y);
      out.set([r, g, b, 255], (y * w + x) * 4);
    }
  }
  return out;
}

describe('GIF encoder', () => {
  it('writes a looping GIF89a whose frames decode back exactly when they have at most 256 colors', async () => {
    const random = rng(7);
    const palette = Array.from({ length: 200 }, () => [
      Math.floor(random() * 256),
      Math.floor(random() * 256),
      Math.floor(random() * 256),
    ]) as [number, number, number][];
    const frames = [0, 1, 2].map(() => image(37, 23, () => palette[Math.floor(random() * palette.length)]!));
    const gif = new GifEncoder(37, 23);
    frames.forEach((f) => gif.addFrame(f, 5));
    const decoded = decodeGif(await bytesOf(gif.finish()));
    expect(decoded).toMatchObject({ width: 37, height: 23, loops: true });
    expect(decoded.frames).toHaveLength(3);
    decoded.frames.forEach((frame, i) => {
      expect(frame.rgba).toEqual(frames[i]);
      expect(frame.delay).toBe(5);
      expect(frame.disposal).toBe(1); // do not dispose: later rectangles draw over it
    });
  });

  it('fills the LZW table and clears it on long, noisy frames', async () => {
    // 256 colors at random: almost every pixel starts a new code, so the 4096-entry table fills many times.
    const random = rng(11);
    const colors = Array.from(
      { length: 256 },
      (_, i) => [i, (i * 7) & 255, (i * 13) & 255] as [number, number, number],
    );
    const frame = image(400, 300, () => colors[Math.floor(random() * 256)]!);
    const gif = new GifEncoder(400, 300);
    gif.addFrame(frame, 10);
    const decoded = decodeGif(await bytesOf(gif.finish()));
    expect(firstDifference(decoded.frames[0]!.rgba, frame)).toBe(-1);
  });

  it('encodes one- and two-color frames (the smallest code size)', async () => {
    for (const [w, h, color] of [
      [1, 1, () => [9, 8, 7]],
      [64, 3, (x: number) => (x % 2 ? [255, 255, 255] : [0, 0, 0])],
      [3, 50, (_x: number, y: number) => (y < 25 ? [10, 20, 30] : [200, 100, 0])],
    ] as [number, number, (x: number, y: number) => [number, number, number]][]) {
      const frame = image(w, h, color);
      const gif = new GifEncoder(w, h);
      gif.addFrame(frame, 4);
      const decoded = decodeGif(await bytesOf(gif.finish()));
      expect(decoded.frames[0]!.rgba).toEqual(frame);
    }
  });

  it('keeps colors that cover much of a frame exact and quantises the rest closely', async () => {
    // A flat background with a smooth gradient: far more than 256 colors.
    const w = 120;
    const h = 90;
    const frame = image(w, h, (x, y) => (x < 60 ? [10, 14, 21] : [x * 2, y * 2, (x + y) & 255]));
    expect(
      new Set(Array.from({ length: w * h }, (_, i) => frame.subarray(i * 4, i * 4 + 3).join())).size,
    ).toBeGreaterThan(256);
    const gif = new GifEncoder(w, h);
    gif.addFrame(frame, 3);
    const out = decodeGif(await bytesOf(gif.finish())).frames[0]!.rgba;
    let error = 0;
    for (let i = 0; i < w * h; i++) {
      const x = i % w;
      if (x < 60) {
        expect([out[i * 4], out[i * 4 + 1], out[i * 4 + 2]]).toEqual([10, 14, 21]);
      }
      for (let c = 0; c < 3; c++) error += Math.abs(out[i * 4 + c]! - frame[i * 4 + c]!);
    }
    expect(error / (w * h * 3)).toBeLessThan(4);
  });

  it('writes only the rectangle that changed, and lengthens the delay of a frame shown again', async () => {
    const a = image(50, 40, (x, y) => [(x % 8) * 30, (y % 8) * 30, 100]); // 64 colors: kept exactly
    const b = a.slice();
    for (let y = 10; y < 12; y++) for (let x = 20; x < 23; x++) b.set([255, 0, 0, 255], (y * 50 + x) * 4);
    const gif = new GifEncoder(50, 40);
    gif.addFrame(a, 3);
    gif.addFrame(b, 3);
    gif.addFrame(b.slice(), 4); // unchanged: merged into the previous frame
    const decoded = decodeGif(await bytesOf(gif.finish()));
    expect(gif.frames).toBe(2);
    expect(decoded.frames.map((f) => [f.rect, f.delay])).toEqual([
      [[0, 0, 50, 40], 3],
      [[20, 10, 3, 2], 7],
    ]);
    expect(decoded.frames[1]!.rgba).toEqual(b);
  });

  it('takes frames whose bytes are not 4-byte aligned', async () => {
    const frame = image(5, 4, (x, y) => [x * 40, y * 50, 7]);
    const unaligned = new Uint8Array(frame.length + 1);
    unaligned.set(frame, 1);
    const gif = new GifEncoder(5, 4);
    gif.addFrame(unaligned.subarray(1), 2);
    expect(decodeGif(await bytesOf(gif.finish())).frames[0]!.rgba).toEqual(frame);
  });

  it('refuses frames of the wrong size, sizes a GIF cannot hold, and frames after finish()', () => {
    expect(() => new GifEncoder(0, 10)).toThrow(RangeError);
    expect(() => new GifEncoder(70000, 10)).toThrow(RangeError);
    const gif = new GifEncoder(4, 4);
    expect(() => gif.addFrame(new Uint8Array(4 * 4 * 3), 2)).toThrow(/needs 64 bytes/);
    gif.addFrame(new Uint8Array(64), 2);
    const first = gif.finish();
    expect(gif.finish().size).toBe(first.size); // finishing twice changes nothing
    expect(() => gif.addFrame(new Uint8Array(64), 2)).toThrow(/finished/);
  });

  it('spreads delays so the total stays on time', () => {
    const total = (fps: number, frames: number) =>
      Array.from({ length: frames }, (_, i) => gifDelay(i, fps)).reduce((a, b) => a + b, 0);
    expect(total(30, 30)).toBe(100);
    expect(total(7, 70)).toBe(1000);
    expect(total(50, 50)).toBe(100);
    for (let i = 0; i < 100; i++) expect(gifDelay(i, 30)).toBeGreaterThanOrEqual(3);
  });
});

describe('quantize', () => {
  it('keeps a frame of up to 256 colors exactly', () => {
    const frame = image(16, 16, (x, y) => [x * 16, y * 16, 0]); // 256 colors
    const q = quantize(frame, 16, 0, 0, 16, 16);
    expect(q.colors).toBe(256);
    for (let i = 0; i < 256; i++) {
      const k = q.indices[i]!;
      expect([q.palette[k * 3], q.palette[k * 3 + 1], q.palette[k * 3 + 2]]).toEqual([
        frame[i * 4],
        frame[i * 4 + 1],
        frame[i * 4 + 2],
      ]);
    }
  });

  it('quantises a sub-rectangle of a wider image', () => {
    const frame = image(30, 20, (x, y) => (x >= 10 && x < 15 && y >= 5 && y < 8 ? [1, 2, 3] : [200, 200, 200]));
    const q = quantize(frame, 30, 10, 5, 5, 3);
    expect(q.colors).toBe(1);
    expect(Array.from(q.palette)).toEqual([1, 2, 3]);
    expect(q.indices).toHaveLength(15);
  });

  it('never uses more than 256 colors', () => {
    const random = rng(3);
    const frame = image(
      100,
      100,
      () => [random() * 256, random() * 256, random() * 256].map(Math.floor) as [number, number, number],
    );
    const q = quantize(frame, 100, 0, 0, 100, 100);
    expect(q.colors).toBeLessThanOrEqual(256);
    expect(Math.max(...q.indices)).toBeLessThan(q.colors);
  });
});

describe('changedRect', () => {
  it('finds the bounding box of differing pixels, or null', () => {
    const a = new Uint32Array(20 * 10);
    const b = a.slice();
    expect(changedRect(a, b, 20, 10)).toBeNull();
    b[3 * 20 + 7] = 1;
    b[6 * 20 + 2] = 1;
    expect(changedRect(a, b, 20, 10)).toEqual([2, 3, 7, 6]);
  });
});

describe('lzwEncode', () => {
  it('ends with an end code and a block terminator, in sub-blocks of at most 255 bytes', () => {
    const out = new ByteWriter();
    const random = rng(5);
    lzwEncode(
      Uint8Array.from({ length: 5000 }, () => Math.floor(random() * 4)),
      2,
      out,
    );
    const bytes = out.finish();
    expect(bytes[0]).toBe(2); // the minimum code size
    let p = 1;
    let blocks = 0;
    while (bytes[p] !== 0) {
      expect(bytes[p]).toBeLessThanOrEqual(255);
      p += bytes[p]! + 1;
      blocks++;
    }
    expect(p).toBe(bytes.length - 1);
    expect(blocks).toBeGreaterThan(1);
  });
});
