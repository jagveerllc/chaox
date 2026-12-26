import { describe, expect, it } from 'vitest';
import { LiveHistory, LogStore, MAX_TRAIL_POINTS, MetricStore, Segment, keepFor } from '../../src/store';
import type { ChannelPayload, Frame, PointsPayload } from '../../src';
import { payloadBytes } from '../../src/decode';

function points(n: number, value = 0, trail?: number): PointsPayload {
  const data = new Float32Array(n * 2).fill(value);
  return { kind: 'points', xy: { dtype: 'f32', shape: [n, 2], data }, ...(trail ? { trail } : {}) };
}

function frame(step: number, channels: Record<string, ChannelPayload>): Frame {
  return { step, t: step / 10, channels };
}

describe('keepFor', () => {
  it('keeps one payload, or the trail plus the current one for points', () => {
    expect(keepFor({ kind: 'value', value: 1 })).toBe(1);
    expect(keepFor(points(10))).toBe(1);
    expect(keepFor(points(10, 0, 5))).toBe(6);
  });

  it('caps trails so points x trail stays bounded', () => {
    expect(keepFor(points(250_000, 0, 1000))).toBe(Math.floor(MAX_TRAIL_POINTS / 250_000) + 1);
    expect(keepFor(points(2_000_000, 0, 10))).toBe(2);
  });
});

describe('Segment', () => {
  it("finds a channel's latest payload at or before a frame, and its history", () => {
    const s = new Segment();
    const a0 = points(1, 0);
    const a2 = points(1, 2);
    const v1 = { kind: 'value', value: 1 } as const;
    s.add(frame(0, { a: a0 }));
    s.add(frame(1, { v: v1 }));
    s.add(frame(2, { a: a2 }));
    expect(s.payload(0, 'a')).toBe(a0);
    expect(s.payload(1, 'a')).toBe(a0);
    expect(s.payload(2, 'a')).toBe(a2);
    expect(s.payload(0, 'v')).toBeUndefined();
    expect(s.payload(2, 'v')).toBe(v1);
    expect(s.history(2, 'a', 5)).toEqual([a0, a2]);
    expect(s.history(1, 'a', 5)).toEqual([a0]);
    expect(s.names().sort()).toEqual(['a', 'v']);
  });

  it('continues from a base state and hands on its end state', () => {
    const base0 = points(1, -1, 3);
    const s = new Segment(10, new Map([['a', [base0]]]));
    const a11 = points(1, 11, 3);
    s.add(frame(10, { v: { kind: 'value', value: 0 } }));
    s.add(frame(11, { a: a11 }));
    expect(s.payload(10, 'a')).toBe(base0);
    expect(s.history(11, 'a', 4)).toEqual([base0, a11]);
    const end = s.endState();
    expect(end.get('a')).toEqual([base0, a11]);
    expect(end.get('v')).toHaveLength(1);
  });
});

describe('LiveHistory', () => {
  it('keeps at most `frames` frames, dropping the oldest', () => {
    const h = new LiveHistory({ frames: 3 });
    for (let i = 0; i < 10; i++) h.push(frame(i, { a: points(1, i) }));
    expect(h.frames.length).toBe(3);
    expect(h.start).toBe(7);
    expect(h.end).toBe(9);
    expect(h.frame(7)!.step).toBe(7);
    expect(h.frame(6)).toBeUndefined();
  });

  it('keeps a channel emitted once (at setup) after its frame is dropped', () => {
    const h = new LiveHistory({ frames: 2 });
    const landmarks = points(3, 5);
    h.push(frame(0, { landmarks, a: points(1, 0) }));
    for (let i = 1; i < 20; i++) h.push(frame(i, { a: points(1, i) }));
    expect(h.start).toBe(18);
    expect(h.payload(18, 'landmarks')).toBe(landmarks);
    expect(h.payload(19, 'landmarks')).toBe(landmarks);
  });

  it('keeps enough dropped payloads for trails', () => {
    const h = new LiveHistory({ frames: 1 });
    const payloads = Array.from({ length: 8 }, (_, i) => points(2, i, 3));
    payloads.forEach((p, i) => h.push(frame(i, { a: p })));
    const trail = h.history(h.end, 'a', 4);
    expect(trail).toEqual(payloads.slice(4));
  });

  it('keeps under a byte budget, but always the newest frame', () => {
    const size = payloadBytes(points(50));
    const h = new LiveHistory({ frames: 100, bytes: size * 2 + 1 });
    for (let i = 0; i < 10; i++) h.push(frame(i, { a: points(50, i) }));
    expect(h.frames.length).toBe(2);
    expect(h.totalBytes).toBe(size * 2);
    const big = new LiveHistory({ frames: 100, bytes: 10 });
    big.push(frame(0, { a: points(50) }));
    big.push(frame(1, { a: points(50) }));
    expect(big.frames.length).toBe(1);
    expect(big.end).toBe(1);
  });

  it('holds an array that stays the same once, and counts it once', () => {
    const h = new LiveHistory();
    const map = (color: number): PointsPayload => ({
      ...points(1000, 7),
      color: { dtype: 'f32', shape: [2], data: Float32Array.of(color, 1) },
    });
    const sizes = [0, 1, 2].map((i) => {
      h.push(frame(i, { a: map(i) }));
      return h.totalBytes;
    });
    const [first, second, third] = h.history(2, 'a', 3) as PointsPayload[];
    expect([second!.xy, third!.xy].map((xy) => xy === first!.xy)).toEqual([true, true]);
    expect(second!.color).not.toBe(first!.color);
    expect(sizes[1]! - sizes[0]!).toBe(payloadBytes(map(1)) - 8000);
    // The same numbers in another shape are another array.
    h.push(frame(3, { a: { kind: 'points', xy: { ...first!.xy, shape: [500, 4] } } }));
    expect((h.payload(3, 'a') as PointsPayload).xy).not.toBe(first!.xy);
  });
});

describe('MetricStore and Series', () => {
  it('appends values, replaces a repeated step, and stores null as NaN', () => {
    const m = new MetricStore();
    const v0 = m.version;
    m.add(0, 0, 'x', 1);
    m.add(1, 0.1, 'x', null);
    m.add(1, 0.1, 'x', 3);
    m.add(2, 0.2, 'x', null);
    expect(m.version).toBeGreaterThan(v0);
    const s = m.get('x')!;
    expect(s.length).toBe(3);
    expect(Array.from(s.values.subarray(0, 3))).toEqual([1, 3, NaN]);
    expect([s.min, s.max]).toEqual([1, 3]);
    expect(s.indexAt(1)).toBe(1);
    expect(s.indexAt(5)).toBe(2);
    expect(s.indexAt(-1)).toBe(-1);
  });

  it('recomputes min and max when a replaced value was one of them', () => {
    const m = new MetricStore();
    m.add(0, 0, 'x', 5);
    m.add(1, 1, 'x', 100);
    m.add(1, 1, 'x', 7); // replaces the 100 of step 1
    const s = m.get('x')!;
    expect([s.min, s.max]).toEqual([5, 7]);
    m.add(1, 1, 'x', 1); // and now the minimum
    expect([s.min, s.max]).toEqual([1, 5]);
    m.add(1, 1, 'x', null);
    expect([s.min, s.max]).toEqual([5, 5]);
  });

  it('counts histories in text and JSON too', () => {
    const h = new LiveHistory({ frames: 100, bytes: 1_000_000 });
    for (let i = 0; i < 10; i++) h.push(frame(i, { v: { kind: 'value', value: 'x'.repeat(200_000) } }));
    expect(h.frames.length).toBe(2); // 400 KB of text per frame
  });

  it('grows past its initial capacity', () => {
    const m = new MetricStore();
    for (let i = 0; i < 1000; i++) m.add(i, i, 'x', i);
    expect(m.get('x')!.length).toBe(1000);
    expect(m.get('x')!.values[999]).toBe(999);
  });
});

describe('LogStore', () => {
  it('counts entries up to a step and drops the oldest past its cap', () => {
    const logs = new LogStore(5);
    logs.add([0, 1, 1, 2, 3, 3, 4].map((step) => ({ step, t: step, level: 'info', message: String(step) })));
    expect(logs.entries.map((e) => e.step)).toEqual([1, 2, 3, 3, 4]);
    expect(logs.dropped).toBe(2);
    expect(logs.countAt(0)).toBe(0);
    expect(logs.countAt(3)).toBe(4);
    expect(logs.countAt(99)).toBe(5);
  });
});
