import { describe, expect, it } from 'vitest';
import { formatNumber, formatTick } from '../../src/format';
import { ForceLayout } from '../../src/render/force';
import { MAX_GRID_SIDE, paintGrid } from '../../src/render/grid';
import { drawLabels, extentOf } from '../../src/render/markers';
import type { Surface } from '../../src/render/surface';
import { safeJson } from '../../src/ui/panels';
import { fit, identity, multiples, niceStep, panBy, stretch, visibleWorld, zoomAt } from '../../src/render/viewport';

describe('viewport', () => {
  it('fits the world with one scale, centered, y up', () => {
    const t = fit([0, 0, 100, 50], 220, 220, identity(), 10);
    // 200 px for 100 units: 2 px per unit in x and y.
    expect(t.ax).toBe(2);
    expect(t.ay).toBe(-2);
    expect(0 * t.ax + t.bx).toBe(10); // xmin at the left padding
    expect(100 * t.ax + t.bx).toBe(210);
    expect(0 * t.ay + t.by).toBe(160); // ymin lower on screen than ymax
    expect(50 * t.ay + t.by).toBe(60);
  });

  it('zooms about a fixed screen point and pans in pixels', () => {
    const z = zoomAt(identity(), 50, 40, 2);
    expect(z.scale).toBe(2);
    // The point under (50, 40) stays there: 50 = 50 * 2 + offsetX.
    expect(z.offsetX).toBe(-50);
    expect(z.offsetY).toBe(-40);
    expect(panBy(z, 5, -5)).toEqual({ scale: 2, offsetX: -45, offsetY: -45 });
    expect(zoomAt(identity(), 0, 0, 1e9).scale).toBe(50);
    expect(zoomAt(identity(), 0, 0, 1e-9).scale).toBe(0.1);
  });

  it('inverts to the visible world', () => {
    const area = { left: 40, right: 240, top: 10, bottom: 110 };
    const s = stretch([0, 1000, 2, 5000], area, identity());
    expect([0 * s.ax + s.bx, 2 * s.ax + s.bx, 1000 * s.ay + s.by, 5000 * s.ay + s.by]).toEqual([40, 240, 110, 10]);
    // Zooming keeps the point under the pointer, as it does with one scale.
    const z = stretch([0, 1000, 2, 5000], area, zoomAt(identity(), 140, 60, 4));
    expect([1 * z.ax + z.bx, 3000 * z.ay + z.by, z.ax / s.ax]).toEqual([140, 60, 4]);

    const t = fit([0, 0, 10, 10], 100, 100, identity(), 0);
    expect(visibleWorld(t, 100, 100).map((v) => Math.round(v * 1e6) / 1e6 + 0)).toEqual([0, 0, 10, 10]);
  });

  it('picks nice steps', () => {
    expect(niceStep(100, 5)).toBe(20);
    expect(niceStep(1, 4)).toBe(0.2);
    expect(niceStep(7, 7)).toBe(1);
    expect(niceStep(0, 5)).toBe(1);
  });

  it('fits a world of any size, also one without a height', () => {
    const width = (world: [number, number, number, number]): number =>
      (world[2] - world[0]) * fit(world, 220, 220, identity(), 10).ax;
    expect(width([0, 0, 9.5e20, 9.5e20])).toBeCloseTo(200);
    expect(width([0, 0, 1e-15, 1e-15])).toBeCloseTo(200);
    expect(width([0, 3, 1e-3, 3])).toBeCloseTo(200);
    expect(fit([5, 5, 5, 5], 220, 220, identity(), 10)).toMatchObject({ ax: 200, bx: 110 - 5 * 200 });
  });

  it('counts the multiples of a step before it writes them', () => {
    expect(multiples(-0.25, 0.3, 0.1).map((v) => Number(v.toFixed(6)))).toEqual([-0.2, -0.1, 0, 0.1, 0.2, 0.3]);
    expect(multiples(1.2, 1.8, 1)).toEqual([]);
    expect(multiples(0.9999999999999999, 1, 2e-17).length).toBeLessThanOrEqual(200);
    expect(multiples(-Infinity, Infinity, 1).length).toBeLessThanOrEqual(200);
    expect(multiples(NaN, 1, 1)).toEqual([]);
  });
});

describe('extentOf', () => {
  it('spans the finite positions', () => {
    // A point with a non-finite coordinate doesn't count at all.
    expect(extentOf([1, 2, -3, 4, NaN, 9, Infinity, 0], 4)).toEqual([-3, 2, 1, 4]);
    expect(extentOf([NaN, NaN], 1)).toBeNull();
  });
});

describe('ForceLayout', () => {
  const ring = (n: number): Int32Array => {
    const edges = new Int32Array(n * 2);
    for (let i = 0; i < n; i++) edges.set([i, (i + 1) % n], i * 2);
    return edges;
  };

  it('settles: alpha cools and positions stay finite', () => {
    const layout = new ForceLayout();
    layout.update(30, ring(30));
    expect(layout.active).toBe(true);
    for (let i = 0; i < 400 && layout.active; i++) layout.tick();
    expect(layout.active).toBe(false);
    expect(Array.from(layout.pos).every(Number.isFinite)).toBe(true);
    // Linked nodes end up near the link distance.
    const d = Math.hypot(layout.pos[0]! - layout.pos[2]!, layout.pos[1]! - layout.pos[3]!);
    expect(d).toBeGreaterThan(10);
    expect(d).toBeLessThan(80);
  });

  it('does not reheat for the same graph, but does for a changed one, keeping positions', () => {
    const layout = new ForceLayout();
    layout.update(10, ring(10));
    for (let i = 0; i < 400; i++) layout.tick();
    const before = Float32Array.from(layout.pos);
    layout.update(10, ring(10));
    expect(layout.active).toBe(false);
    layout.update(12, ring(12));
    expect(layout.active).toBe(true);
    expect(Array.from(layout.pos.subarray(0, 20))).toEqual(Array.from(before));
  });

  it('uses grid repulsion for large graphs and stays finite', () => {
    const layout = new ForceLayout();
    layout.update(3000, ring(3000));
    for (let i = 0; i < 5; i++) layout.tick();
    expect(Array.from(layout.pos).every(Number.isFinite)).toBe(true);
    expect(layout.run(5)).toBe(true);
  });

  it('copes with no nodes and self loops', () => {
    const layout = new ForceLayout();
    layout.update(0, new Int32Array(0));
    expect(layout.active).toBe(false);
    layout.update(2, Int32Array.of(0, 0, 0, 1));
    layout.tick();
    expect(Array.from(layout.pos).every(Number.isFinite)).toBe(true);
  });
});

describe('format', () => {
  it('formats readouts', () => {
    expect(formatNumber(null)).toBe('–');
    expect(formatNumber(NaN)).toBe('–');
    expect(formatNumber(42)).toBe('42');
    expect(formatNumber(1.23456)).toBe('1.235');
    expect(formatNumber(1234567.5)).toBe('1.23e6');
    expect(formatNumber(0.00012)).toBe('1.20e-4');
    expect(formatNumber(Infinity)).toBe('∞');
  });

  it('formats ticks to the precision of their step', () => {
    expect(formatTick(0.30000000000000004, 0.1)).toBe('0.3');
    expect(formatTick(20, 10)).toBe('20');
    expect(formatTick(1e-17, 0.5)).toBe('0');
    expect([1_002_000, 1_004_000].map((v) => formatTick(v, 2000))).toEqual(['1.002e6', '1.004e6']);
    expect(formatTick(2e6, 1e6)).toBe('2e6');
    expect(formatTick(-3.5e-4, 5e-5)).toBe('-3.5e-4');
  });
});

describe('paintGrid', () => {
  const lut = Uint32Array.from({ length: 256 }, (_, i) => i + 1); // a color per palette index, 1..256

  it('puts row 0 at the bottom and leaves NaN transparent', () => {
    // 2 rows x 3 columns: row 0 = [0, 0.5, 1], row 1 = [NaN, 1, 0]
    const { width, height, pixels, sampled } = paintGrid(Float32Array.of(0, 0.5, 1, NaN, 1, 0), 2, 3, lut, 0, 1);
    expect([width, height, sampled]).toEqual([3, 2, false]);
    expect(Array.from(pixels)).toEqual([0, 256, 1, 1, 129, 256]); // top row is row 1
  });

  it('samples a grid wider than a canvas can be down to the limit', () => {
    const cols = 20_000;
    const values = Float32Array.from({ length: cols }, (_, i) => i / (cols - 1));
    const { width, height, pixels, sampled } = paintGrid(values, 1, cols, lut, 0, 1);
    expect([width, height, sampled]).toEqual([MAX_GRID_SIDE, 1, true]);
    expect(pixels[0]).toBe(1);
    expect(pixels[MAX_GRID_SIDE - 1]).toBe(256);
    // Still left to right in order.
    expect(Array.from(pixels).every((p, i, a) => i === 0 || p >= a[i - 1]!)).toBe(true);
  });

  it('samples both sides with a smaller limit', () => {
    const rows = 10;
    const cols = 10;
    const values = Float32Array.from({ length: rows * cols }, (_, i) => Math.floor(i / cols) / (rows - 1)); // by row
    const { width, height, pixels } = paintGrid(values, rows, cols, lut, 0, 1, 4);
    expect([width, height]).toEqual([4, 4]);
    expect(pixels[0]).toBeGreaterThan(pixels[12]!); // the top row holds the highest rows
  });
});

describe('drawLabels', () => {
  function recorder(): { ctx: CanvasRenderingContext2D; texts: string[] } {
    const texts: string[] = [];
    const ctx = { fillText: (text: string) => texts.push(text) } as unknown as CanvasRenderingContext2D;
    return { ctx, texts };
  }
  const input = {
    surface: { width: 100, height: 100 } as Surface,
    t: { ax: 1, bx: 0, ay: -1, by: 100 },
    xy: [10, 10, 20, 20, 30, 30],
    n: 3,
    size: undefined,
    radius: 3,
  };

  it('draws one text label at every point', () => {
    const { ctx, texts } = recorder();
    drawLabels(ctx, input, 'agent', '#fff', 'mono');
    expect(texts).toEqual(['agent', 'agent', 'agent']);
  });

  it('draws one label per point, clipping long ones', () => {
    const { ctx, texts } = recorder();
    drawLabels(ctx, input, ['a', '', 'x'.repeat(40)], '#fff', 'mono');
    expect(texts).toEqual(['a', `${'x'.repeat(23)}…`]);
  });
});

describe('safeJson and renderValue', () => {
  it('stops at a depth instead of recursing without end', () => {
    let deep: unknown = 'bottom';
    for (let i = 0; i < 200_000; i++) deep = { next: deep };
    const text = safeJson(deep, 0, 3);
    expect(text).toBe('{"next":{"next":{"next":"…"}}}');
    expect(() => safeJson(deep)).not.toThrow();
  });

  it('writes JSON like JSON.stringify for ordinary values, and caps the length', () => {
    const value = { a: [1, 2.5, 'x', null, true], b: { c: 'd' }, e: NaN };
    expect(JSON.parse(safeJson(value, 2))).toEqual({ a: [1, 2.5, 'x', null, true], b: { c: 'd' }, e: null });
    expect(safeJson(value, 2)).toBe(JSON.stringify({ ...value, e: null }, null, 2));
    expect(safeJson(Array(10_000).fill('abc'), 0, 20, 100).length).toBeLessThanOrEqual(101);
  });
});
