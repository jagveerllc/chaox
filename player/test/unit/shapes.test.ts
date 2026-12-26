import { describe, expect, it } from 'vitest';
import { decodeCxf, decodeFrame, type ShapesPayload } from '../../src';
import type { ResolvedColors } from '../../src/color';
import { drawShapeLabels, drawShapes, middle, outlineShape, shapeAt } from '../../src/render/shapes';
import type { CanvasTheme } from '../../src/render/theme';
import { encodeCxf, f32, i32, liveFrame, type FrameInput } from '../fixtures/encoder';

type Input = FrameInput['channels'][string];

/** Parts as [shape, how, ...points]. */
function shapes(parts: [number, number, ...[number, number][]][], extra: Record<string, unknown> = {}): Input {
  const rows: number[] = [];
  const xy: number[] = [];
  for (const [shape, how, ...points] of parts) {
    rows.push(shape, xy.length / 2, how);
    xy.push(...points.flat());
  }
  return {
    kind: 'shapes',
    shapes: parts.length ? parts.at(-1)![0] + 1 : 0,
    parts: i32(rows, [parts.length, 3]),
    xy: f32(xy, [xy.length / 2, 2]),
    ...extra,
  };
}

function decode(channel: Input): ShapesPayload {
  const { header, buffers } = liveFrame({ step: 0, t: 0, channels: { s: channel } });
  return decodeFrame(header, buffers).channels['s'] as ShapesPayload;
}

const LINE = 0;
const ARROW = 1;
const AREA = 2;
const square = (x: number, y: number, size: number): [number, number][] => [
  [x, y],
  [x + size, y],
  [x + size, y + size],
  [x, y + size],
];
/** An area with a hole, a line over its corner, and an arrow. */
const SCENE = shapes([
  [0, AREA, ...square(0, 0, 10)],
  [0, AREA, ...square(4, 4, 2)],
  [1, LINE, [0, 9], [9, 0]],
  [2, ARROW, [20, 0], [20, 10]],
]);
/** World coordinates ten times as large on the canvas, with y up from 200. */
const T = { ax: 10, bx: 0, ay: -10, by: 200 };
const at = (x: number, y: number): [number, number] => [x * 10, 200 - y * 10];

describe('shapes payloads', () => {
  it('reads areas, lines and arrows, and a channel without any', () => {
    const p = decode(SCENE);
    expect([p.shapes, p.parts.shape, p.xy.shape]).toEqual([3, [4, 3], [12, 2]]);
    expect(decode(shapes([])).shapes).toBe(0);
    // A feature without a geometry is a shape without parts.
    expect(decode(shapes([[1, LINE, [0, 0], [1, 1]]], { shapes: 5, label: ['', 'a', '', '', ''] })).shapes).toBe(5);
  });

  const two = shapes([
    [0, LINE, [0, 0], [1, 1]],
    [1, LINE, [0, 0], [1, 1]],
  ]);
  const wrong: [string, Record<string, unknown>, RegExp][] = [
    ['no count', { shapes: undefined }, /shapes must be the number of shapes/],
    ['too many', { shapes: 50_001 }, /50001 shapes with 4 points are more than/],
    ['parts that are not whole numbers', { parts: f32([0, 0, 0], [1, 3]) }, /parts must be an i32 array/],
    ['points that are no pairs', { xy: f32([0, 0, 0]) }, /xy must have shape \(n, 2\)/],
    ['a part of no shape', { shapes: 1 }, /part 1 isn't a line or outline of one of the 1 shapes/],
    ['a part that starts after the points', { parts: i32([0, 0, 0, 1, 4, 0], [2, 3]) }, /part 1 isn't/],
    ['parts out of order', { parts: i32([0, 0, 0, 1, 0, 0], [2, 3]) }, /part 1 isn't/],
    ['points before the first part', { parts: i32([0, 1, 0], [1, 3]) }, /part 0 isn't/],
    ['a way of drawing it does not know', { parts: i32([0, 0, 3], [1, 3]) }, /part 0 isn't/],
    ['a color too few', { color: ['red'] }, /color has 1 entries for 2 items/],
    ['a width that is text', { width: 'thick' }, /width must be a number/],
    ['one label for all', { label: 'x' }, /label must be a list of text/],
    ['a fill that is a color', { fill: 'red' }, /fill must be true or false/],
    ['a state that is missing', { color: f32([0, 2]), states: ['a'], state_colors: ['#ffffff'] }, /states need valid/],
  ];
  it.each(wrong)('refuses %s', (_, change, message) => {
    expect(() => decode({ ...two, ...change })).toThrow(message);
  });

  it('gives frames that refer to one array the same array', () => {
    const frames = decodeCxf(
      encodeCxf([0, 1].map((step) => ({ step, t: step, channels: { s: { ...SCENE, color: f32([step, 0, 0]) } } }))),
    );
    const [a, b] = frames.map((f) => f.channels['s'] as ShapesPayload);
    expect(b!.xy).toBe(a!.xy);
    expect(b!.parts).toBe(a!.parts);
    expect(b!.color).not.toBe(a!.color);
  });
});

/** A canvas that writes down what is drawn on it. */
function recorder(): { calls: string[]; ctx: CanvasRenderingContext2D } {
  const calls: string[] = [];
  const say =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args.map((a) => (typeof a === 'number' ? Math.round(a * 10) / 10 : String(a)))].join(' '));
    };
  const ctx: Record<string, unknown> = {
    fill(this: Record<string, unknown>, rule = '') {
      calls.push(`fill ${String(this['fillStyle'])} ${rule}`.trim());
    },
    stroke(this: Record<string, unknown>) {
      calls.push(`stroke ${String(this['strokeStyle'])} ${String(this['lineWidth'])}`);
    },
  };
  for (const name of ['beginPath', 'closePath', 'moveTo', 'lineTo', 'fillText', 'strokeText']) ctx[name] = say(name);
  return { calls, ctx: ctx as unknown as CanvasRenderingContext2D };
}

const THEME = { plot: 'plot', grid: 'grid', edge: 'edge', label: 'label', fg: 'fg', mono: 'm' } as CanvasTheme;
const painted = (calls: string[]): string[] => calls.filter((c) => /^(fill|stroke) /.test(c));
const colors = (...css: string[]): ResolvedColors => ({
  css,
  index: Uint32Array.from(css, (_, i) => i),
  packed: new Uint32Array(css.length),
  mapped: false,
});

describe('drawing shapes', () => {
  it('fills an area around its hole, and keeps neighbors apart', () => {
    const { calls, ctx } = recorder();
    drawShapes(ctx, decode(SCENE), T, colors('red', 'green', 'blue'), THEME);
    expect(painted(calls)).toEqual([
      'fill red evenodd',
      'stroke plot 0.75',
      'stroke green 2',
      'stroke blue 2',
      'fill blue',
    ]);
    // Both outlines are in the path that is filled.
    const first = calls.slice(0, calls.indexOf('fill red evenodd'));
    expect(first.filter((c) => c === 'closePath')).toHaveLength(2);
    expect(first.slice(1, 6)).toEqual([
      'moveTo 0 200',
      'lineTo 100 200',
      'lineTo 100 100',
      'lineTo 0 100',
      'closePath',
    ]);
  });

  it('is gray without colors, and only outlines without fill', () => {
    const gray = recorder();
    drawShapes(gray.ctx, decode(SCENE), T, null, THEME);
    expect(painted(gray.calls).slice(0, 3)).toEqual(['fill grid evenodd', 'stroke edge 1', 'stroke label 2']);
    const outlines = recorder();
    const width = f32([3, 1, 1]);
    drawShapes(outlines.ctx, decode({ ...SCENE, fill: false, width }), T, colors('red', 'green', 'blue'), THEME);
    expect(painted(outlines.calls).slice(0, 2)).toEqual(['stroke red 3', 'stroke green 1']);
  });

  it('ends an arrow in a head, a smaller one when it is short', () => {
    const heads = (to: number): string[] => {
      const { calls, ctx } = recorder();
      const arrow = decode(shapes([[0, ARROW, [20, 0], [20, to]]]));
      drawShapes(ctx, arrow, T, colors('blue'), THEME);
      return calls.slice(calls.indexOf('stroke blue 2') + 2, -2);
    };
    expect(heads(10)).toEqual(['moveTo 200 100', 'lineTo 204.5 110', 'lineTo 200 108', 'lineTo 195.5 110']);
    expect(heads(0.5)).toEqual(['moveTo 200 195', 'lineTo 202.3 200', 'lineTo 200 199', 'lineTo 197.8 200']);
    expect(heads(0)).toEqual([]); // no direction, no head
  });

  it('leaves out points too near each other to see, never the last one', () => {
    const { calls, ctx } = recorder();
    const fine = Array.from({ length: 1001 }, (_, i): [number, number] => [i / 1000, 0]);
    drawShapes(ctx, decode(shapes([[0, LINE, ...fine]])), T, null, THEME);
    const lines = calls.filter((c) => c.startsWith('lineTo'));
    expect(lines.length).toBeLessThan(30);
    expect(lines.at(-1)).toBe('lineTo 10 200');
  });

  it('writes labels where they fit', () => {
    const text = (label: string[], t = T): string[] => {
      const { calls, ctx } = recorder();
      drawShapeLabels(ctx, decode({ ...SCENE, label }), t, THEME);
      return calls.filter((c) => c.startsWith('fillText'));
    };
    expect(text(['Area', '', 'way in'])).toEqual(['fillText Area 50 150', 'fillText way in 200 141']);
    expect(text(['A name too long to fit', '', ''])).toEqual([]);
    expect(text(['Area', '', ''], { ax: 1, bx: 0, ay: -1, by: 20 })).toEqual([]);
  });
});

describe('where shapes are', () => {
  it('finds the topmost shape at a point, not in holes', () => {
    const p = decode(SCENE);
    const hit = (x: number, y: number): number | null => shapeAt(p, T, ...at(x, y));
    expect(hit(1, 1)).toBe(0);
    expect(hit(5.5, 5.5)).toBeNull(); // the hole
    expect(hit(4, 5.2)).toBe(1); // near the line that lies over it
    expect(hit(20.5, 5)).toBe(2);
    expect(hit(20, 11)).toBeNull(); // past the arrow's end
    expect(hit(15, 5)).toBeNull();
  });

  it('knows the middle of the largest part, far from the origin too', () => {
    const far = decode(
      shapes([
        [0, AREA, ...square(500_000, 4_000_000, 4)],
        [0, AREA, ...square(500_020, 4_000_000, 16)],
        [1, LINE, [0, 0], [6, 0], [6, 2]],
        [2, AREA, [0, 0], [2, 2], [4, 4]],
      ]),
    );
    expect(middle(far, 0, 2)).toEqual({ x: 500_028, y: 4_000_008, area: true, width: 16, height: 16 });
    expect(middle(far, 2, 3)).toMatchObject({ x: 4, y: 0, area: false });
    expect(middle(far, 3, 4)).toMatchObject({ x: 2, y: 2 });
  });

  it('outlines one shape, and says what it is', () => {
    const { calls, ctx } = recorder();
    const p = decode({ ...SCENE, shapes: 4 });
    expect([0, 1, 2].map((i) => outlineShape(ctx, p, i, T))).toEqual(['area', 'line', 'line']);
    expect(outlineShape(ctx, p, 3, T)).toBeNull();
    expect(calls.filter((c) => c.startsWith('moveTo'))).toHaveLength(4);
  });
});
