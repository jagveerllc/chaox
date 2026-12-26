import { describe, expect, it } from 'vitest';
import { parseColor, resolveColors, stateColors } from '../../src/color';
import { PALETTES, RunningRange, pack, palette, paletteGradient, paletteIndex } from '../../src/palette';
import { f32 } from '../fixtures/encoder';

const nd = (values: number[]) => {
  const a = f32(values);
  return { dtype: a.dtype, shape: a.shape, data: a.data };
};

describe('palettes', () => {
  it('has the C1 palettes, each 256 entries', () => {
    expect(PALETTES).toEqual([
      'viridis',
      'magma',
      'inferno',
      'plasma',
      'cividis',
      'turbo',
      'gray',
      'coolwarm',
      'bearing',
    ]);
    expect(palette('bearing').css[0]).toBe(palette('bearing').css[255]);
    for (const name of PALETTES) {
      const p = palette(name);
      expect(p.rgb.length).toBe(256 * 3);
      expect(p.packed.length).toBe(256);
      expect(p.css.length).toBe(256);
    }
  });

  it("matches matplotlib's endpoints", () => {
    const ends = (name: string) => {
      const p = palette(name);
      return [Array.from(p.rgb.subarray(0, 3)), Array.from(p.rgb.subarray(765, 768))];
    };
    expect(ends('viridis')).toEqual([
      [0x44, 0x01, 0x54],
      [0xfd, 0xe7, 0x25],
    ]);
    expect(ends('magma')).toEqual([
      [0x00, 0x00, 0x04],
      [0xfc, 0xfd, 0xbf],
    ]);
    expect(ends('gray')).toEqual([
      [0, 0, 0],
      [255, 255, 255],
    ]);
    expect(ends('coolwarm')).toEqual([
      [0x3b, 0x4c, 0xc0],
      [0xb4, 0x04, 0x26],
    ]);
  });

  it('falls back to viridis for unknown names', () => {
    expect(palette('rainbow').name).toBe('viridis');
    expect(palette(undefined).name).toBe('viridis');
  });

  it('packs colors as ImageData bytes read them', () => {
    const bytes = new Uint8Array(Uint32Array.of(pack(1, 2, 3, 4)).buffer);
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4]);
  });

  it('builds a CSS gradient', () => {
    expect(paletteGradient('gray')).toMatch(
      /^linear-gradient\(to right, rgb\(0,0,0\) 0%, .* rgb\(255,255,255\) 100%\)$/,
    );
  });
});

describe('paletteIndex', () => {
  it('maps lo..hi onto 0..255 and clamps outside it', () => {
    expect(paletteIndex(0, 0, 1)).toBe(0);
    expect(paletteIndex(1, 0, 1)).toBe(255);
    expect(paletteIndex(0.5, 0, 1)).toBe(128);
    expect(paletteIndex(-5, 0, 1)).toBe(0);
    expect(paletteIndex(5, 0, 1)).toBe(255);
    expect(paletteIndex(15, 10, 20)).toBe(128);
  });

  it('maps a degenerate range to the bottom color (top above it) and NaN to no data', () => {
    expect(paletteIndex(3, 3, 3)).toBe(0);
    expect(paletteIndex(4, 3, 3)).toBe(255);
    expect(paletteIndex(2, 3, 3)).toBe(0);
    expect(paletteIndex(3, 5, 1)).toBe(255); // vmin >= vmax: above vmax
    expect(paletteIndex(0, 5, 1)).toBe(0);
    expect(paletteIndex(NaN, 0, 1)).toBe(-1);
  });
});

describe('RunningRange', () => {
  it('widens over what it sees, ignoring NaN and infinities', () => {
    const r = new RunningRange();
    expect(r.empty).toBe(true);
    expect(r.resolve()).toEqual([0, 1]);
    r.add([NaN, 2, Infinity, -Infinity, 5]);
    r.add(Float32Array.of(3, NaN));
    expect([r.min, r.max]).toEqual([2, 5]);
    r.addOne(-1);
    r.addOne(NaN);
    expect(r.resolve()).toEqual([-1, 5]);
  });

  it('lets vmin and vmax win', () => {
    const r = new RunningRange();
    r.add([2, 5]);
    expect(r.resolve(0, undefined)).toEqual([0, 5]);
    expect(r.resolve(undefined, 10)).toEqual([2, 10]);
  });
});

describe('parseColor', () => {
  it.each([
    ['#fff', [255, 255, 255, 255]],
    ['#4c78a8', [0x4c, 0x78, 0xa8, 255]],
    ['#4c78a880', [0x4c, 0x78, 0xa8, 0x80]],
    ['#abcd', [0xaa, 0xbb, 0xcc, 0xdd]],
    ['rgb(1, 2, 3)', [1, 2, 3, 255]],
    ['rgba(1,2,3,0.5)', [1, 2, 3, 128]],
    ['rgb(148 163 184 / 0.14)', [148, 163, 184, 36]],
    ['RGB(100%, 0%, 50%)', [255, 0, 128, 255]],
  ])('parses %s', (text, rgba) => {
    expect(parseColor(text)).toEqual(rgba);
  });

  it('returns null for what it cannot read without a canvas', () => {
    expect(parseColor('not a color')).toBeNull();
    expect(parseColor('#12')).toBeNull();
  });
});

describe('resolveColors', () => {
  const viridis = palette('viridis');

  it('uses the fallback when no color is given', () => {
    const c = resolveColors(undefined, 3, undefined, [0, 1], '#22d3ee');
    expect(c.index).toBeNull();
    expect(c.css).toEqual(['rgb(34,211,238)']);
    expect(c.mapped).toBe(false);
  });

  it('uses one CSS color for all, falling back when it is invalid', () => {
    expect(resolveColors('#ff0000', 3, undefined, [0, 1], '#000').css).toEqual(['rgb(255,0,0)']);
    expect(resolveColors('bogus!', 3, undefined, [0, 1], '#00ff00').css).toEqual(['rgb(0,255,0)']);
  });

  it('maps one number through the palette', () => {
    const c = resolveColors(1, 3, 'viridis', [0, 1], '#000');
    expect(c.css).toEqual([viridis.css[255]]);
    expect(c.mapped).toBe(true);
  });

  it('maps numbers per item through the palette with the given range; NaN is "no data"', () => {
    const c = resolveColors(nd([0, 5, 10, NaN]), 4, 'viridis', [0, 10], '#000');
    expect(Array.from(c.index!)).toEqual([0, 128, 255, 256]);
    expect(c.css.length).toBe(257);
    expect(c.packed[0]).toBe(viridis.packed[0]);
    expect(c.mapped).toBe(true);
  });

  it('turns CSS colors per item into a table of distinct styles', () => {
    const c = resolveColors(['#f00', 'blue?', '#f00', '#00f'], 4, undefined, [0, 1], '#0f0');
    expect(Array.from(c.index!)).toEqual([0, 1, 0, 2]);
    expect(c.css).toEqual(['rgb(255,0,0)', 'rgb(0,255,0)', 'rgb(0,0,255)']);
    expect(c.mapped).toBe(false);
  });

  it('reuses a scratch buffer that is large enough', () => {
    const scratch = new Uint32Array(10);
    const c = resolveColors(nd([0, 1]), 2, 'gray', [0, 1], '#000', scratch);
    expect(c.index!.buffer).toBe(scratch.buffer);
    expect(Array.from(c.index!)).toEqual([0, 255]);
  });
});

describe('stateColors', () => {
  const colors = ['#010203', '#040506', '#070809'];

  it('gives each item the color of its state', () => {
    const c = stateColors(f32([2, 0, 2]), 3, colors);
    expect(Array.from(c.index!, (i) => c.css[i])).toEqual(['rgb(7,8,9)', 'rgb(1,2,3)', 'rgb(7,8,9)']);
    expect(Array.from(c.index!, (i) => c.packed[i])).toEqual([
      pack(7, 8, 9, 255),
      pack(1, 2, 3, 255),
      pack(7, 8, 9, 255),
    ]);
  });

  it('gives everything one color for one number', () => {
    const c = stateColors(1, 3, colors);
    expect(c).toMatchObject({ index: null, css: ['rgb(4,5,6)'], mapped: false });
  });
});

describe('one-sided vmin or vmax', () => {
  it('keeps the seen bound on the right side of the given one', () => {
    const r = new RunningRange();
    r.add([2, 5]);
    // vmin above everything seen: the range is [10, 10], so every value gets the bottom color, not the middle.
    expect(r.resolve(10, undefined)).toEqual([10, 10]);
    expect(paletteIndex(5, 10, 10)).toBe(0);
    expect(paletteIndex(12, 10, 10)).toBe(255);
    // vmax below everything seen.
    expect(r.resolve(undefined, 1)).toEqual([1, 1]);
    // Inside the seen range, the other bound is the seen one.
    expect(r.resolve(3, undefined)).toEqual([3, 5]);
    expect(r.resolve(undefined, 4)).toEqual([2, 4]);
  });

  it('works before anything was seen', () => {
    const r = new RunningRange();
    expect(r.resolve(5, undefined)).toEqual([5, 5]);
    expect(r.resolve(undefined, -3)).toEqual([-3, -3]);
    expect(r.resolve(undefined, 0.5)).toEqual([0, 0.5]);
  });
});
