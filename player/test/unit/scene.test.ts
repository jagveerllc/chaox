import { describe, it, expect } from 'vitest';
import { decodeFrame, FormatError, layoutFromIndex } from '../../src';
import type { PointsPayload, ShapesPayload } from '../../src';
import { alignedPositions } from '../../src/render/glyphs';
import { paintGrid } from '../../src/render/grid';
import { drawTrailsVector, Scratch, type TrailInput } from '../../src/render/markers';
import { neighborhood, pick } from '../../src/ui/inspect';
import { f32, i32, liveFrame } from '../fixtures/encoder';

function points(xy: number[], extra: Record<string, unknown> = {}): PointsPayload {
  const { header, buffers } = liveFrame({
    step: 0,
    t: 0,
    channels: { p: { kind: 'points', xy: f32(xy, [xy.length / 2, 2]), ...extra } },
  });
  return decodeFrame(header, buffers).channels['p'] as PointsPayload;
}

describe('recorded scenes', () => {
  it('does not infer co-location and rejects chains and missing parents', () => {
    const layout = layoutFromIndex({
      order: ['arms', 'tips', 'other', 'self', 'unrecognized'],
      items: {
        arms: { kind: 'network' },
        tips: { kind: 'points', layer_on: 'arms' },
        other: { kind: 'points', layer_on: 'tips' },
        self: { kind: 'points', layer_on: 'self' },
        unrecognized: { kind: 'points', layer_on: 'nowhere' },
      },
    });
    expect(layout.spatial).toEqual([
      { name: 'arms', kind: 'network', layers: ['tips'] },
      { name: 'other', kind: 'points' },
      { name: 'self', kind: 'points' },
      { name: 'unrecognized', kind: 'points' },
    ]);
  });
  it('matches trails by exact integer ID after reordering, preserving gaps', () => {
    const prev = points([1, 2, 3, 4], { ids: i32([1, 2147483647]) });
    const current = points([2, 4, 5, 6, 7, 8], { ids: i32([2147483647, 7, 1]) });
    expect(Array.from(alignedPositions(current, prev))).toEqual([3, 4, NaN, NaN, 1, 2]);
    expect(alignedPositions(prev, prev)).toBe(prev.xy.data);
  });
  it('breaks trails at either periodic edge and fades older heading samples', () => {
    const segments: [number, number, number][] = [];
    const ctx = {
      globalAlpha: 1,
      beginPath() {},
      moveTo() {},
      lineTo(x: number, y: number) {
        segments.push([x, y, this.globalAlpha]);
      },
      stroke() {},
    };
    const trail: TrailInput = {
      surface: {} as TrailInput['surface'],
      t: { ax: 1, ay: -1, bx: 0, by: 100 },
      steps: [
        [96, 97],
        [99, 98],
        [2, 99],
        [4, 2],
        [5, 3],
      ],
      n: 1,
      colors: { index: null, packed: new Uint32Array(1), css: ['red'], mapped: false },
      scratch: new Scratch(),
      jump: [30, 30],
      oriented: true,
    };
    drawTrailsVector(ctx as unknown as CanvasRenderingContext2D, trail);
    expect(segments.map(([x, y]) => [x, y])).toEqual([
      [99, 2],
      [5, 97],
    ]);
    expect(segments[0]![2]).toBeCloseTo(0.045);
    expect(segments[1]![2]).toBeCloseTo(0.42);
    expect(ctx.globalAlpha).toBe(1);
    segments.length = 0;
    drawTrailsVector(ctx as unknown as CanvasRenderingContext2D, { ...trail, oriented: false });
    expect(segments[0]![2]).toBeCloseTo(0.245);
    expect(segments[1]![2]).toBeCloseTo(0.62);
  });
  it('counts neighbors using explicit wrap and excludes coincident and boundary points', () => {
    const payload = points([1, 1, 99, 1, 1, 1, 6, 1, 3, 2], { bounds: [0, 0, 100, 100], sight: 5, wrap: true });
    const matches: [number, boolean][] = [];
    expect(neighborhood(payload, 0, (i, w) => matches.push([i, w]))).toBe(2);
    expect(matches).toEqual([
      [1, true],
      [4, false],
    ]);
    expect(neighborhood({ ...payload, wrap: false }, 0, () => {})).toBe(1);
  });
  it('hit-tests data coordinates after pan/zoom, keeping IDs separate from row indices', () => {
    const payload = points([1, 3, 8, 9], { ids: i32([456, -9]) });
    const scene = {
      t: { ax: 8, bx: 15, ay: -8, by: 101 },
      bounds: payload.bounds ?? ([0, 0, 10, 10] as [number, number, number, number]),
      targets: [{ name: 'p', payload, xy: payload.xy.data }],
    };
    expect(pick(scene, 79, 29)).toEqual({ name: 'p', index: 1, id: -9 });
    expect(pick(scene, -60, -14)).toBeNull();
  });
  it('puts shapes over other channels and others over shapes, and prefers a point to the area around it', () => {
    const items = {
      map: { kind: 'shapes' },
      people: { kind: 'points', layer_on: 'map' },
      roads: { kind: 'shapes', layer_on: 'map' },
      net: { kind: 'network', layer_on: 'map' },
    };
    expect(layoutFromIndex({ order: Object.keys(items), items }).spatial).toEqual([
      { name: 'map', kind: 'shapes', layers: ['people', 'roads'] },
      { name: 'net', kind: 'network' },
    ]);
    const { header, buffers } = liveFrame({
      step: 0,
      t: 0,
      channels: {
        map: {
          kind: 'shapes',
          shapes: 1,
          parts: i32([0, 0, 2], [1, 3]),
          xy: f32([0, 0, 10, 0, 10, 10, 0, 10], [4, 2]),
        },
      },
    });
    const map = decodeFrame(header, buffers).channels['map'] as ShapesPayload;
    const people = points([5, 5]);
    const scene = {
      t: { ax: 10, bx: 0, ay: -10, by: 100 },
      bounds: [0, 0, 10, 10] as [number, number, number, number],
      targets: [
        { name: 'map', payload: map, xy: null },
        { name: 'people', payload: people, xy: people.xy.data },
      ],
    };
    expect(pick(scene, 52, 48)).toEqual({ name: 'people', index: 0 });
    expect(pick(scene, 80, 20)).toEqual({ name: 'map', index: 0 });
    expect(pick(scene, 120, 20)).toBeNull();
  });
  it.each([
    { heading: f32([0]) },
    { heading: f32([0, Infinity]) },
    { glyph: 'person', heading: 4 },
    { ids: i32([1, 1]) },
    { ids: f32([0, 1]) },
    { sight: -1 },
    { wrap: true },
    { glyph: 'unknown' },
    { x_label: 3 },
  ])('refuses invalid point metadata %o', (extra) => {
    expect(() => points([0, 1, 2, 3], extra)).toThrow(FormatError);
  });
  it('maps categorical values exactly with row zero at the bottom and rejects malformed cells', () => {
    const states = Uint32Array.from([1, 7, 9]);
    expect([...paintGrid([2, 0, 1, 2], 2, 2, new Uint32Array(), 0, 1, 8, states).pixels]).toEqual([7, 9, 9, 1]);
    for (const values of [
      [0, 2],
      [0, -1],
      [0, 0.3],
      [0, NaN],
    ]) {
      const { header, buffers } = liveFrame({
        step: 0,
        t: 0,
        channels: {
          land: {
            kind: 'grid',
            values: f32(values, [1, 2]),
            states: ['zero', 'one'],
            state_colors: ['#ffe011', '#2211ee'],
          },
        },
      });
      expect(() => decodeFrame(header, buffers)).toThrow(/state/);
    }
  });

  it('reads named states of points and networks, and refuses numbers that name none', () => {
    const states = { states: ['Healthy', 'Sick'], state_colors: ['#4c78a8', '#e45756'] };
    expect(points([0, 1, 2, 3], { color: f32([0, 1]), ...states })).toMatchObject(states);
    expect(points([0, 1], { color: 1, ...states })).toMatchObject({ color: 1, ...states });
    for (const color of [f32([0, 2]), f32([0, 0.5]), f32([-1, 0]), f32([0, NaN]), 2, 'red', ['red', 'blue'], undefined])
      expect(() => points([0, 1, 2, 3], { color, ...states })).toThrow(/states/);
    const network = (color: unknown) => {
      const net = { kind: 'network', nodes: 2, edges: i32([0, 1], [1, 2]), color, ...states };
      const { header, buffers } = liveFrame({ step: 0, t: 0, channels: { net } } as Parameters<typeof liveFrame>[0]);
      return decodeFrame(header, buffers).channels['net'];
    };
    expect(network(f32([1, 0]))).toMatchObject(states);
    expect(() => network(f32([1, 7]))).toThrow(/states/);
  });
});
