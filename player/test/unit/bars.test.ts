import { describe, expect, it } from 'vitest';
import { decodeFrame, type BarsPayload } from '../../src';
import { barName, barsMeta, settle } from '../../src/render/bars';
import { f32, liveFrame, type FrameInput } from '../fixtures/encoder';

type Input = FrameInput['channels'][string];

function decode(channel: Omit<Input, 'kind'>): BarsPayload {
  const { header, buffers } = liveFrame({ step: 0, t: 0, channels: { b: { kind: 'bars', ...channel } as Input } });
  return decodeFrame(header, buffers).channels['b'] as BarsPayload;
}

describe('bars payloads', () => {
  it('reads bars with names, with edges and with neither', () => {
    expect(decode({ values: f32([1, NaN]), labels: ['a', 'b'], color: ['red', 'blue'] }).labels).toEqual(['a', 'b']);
    expect([...decode({ values: f32([1, 2]), edges: f32([0, 1, 5]), outside: 3 }).edges!.data]).toEqual([0, 1, 5]);
    expect(decode({ values: f32([]), color: 'red', vmin: 0, vmax: 2, x_label: 'x' }).vmax).toBe(2);
  });

  const wrong: [string, Omit<Input, 'kind'>, RegExp][] = [
    ['values that are not a list', { values: f32([1, 2], [1, 2]) }, /values must be a list of numbers/],
    ['no values', {}, /values must be a list of numbers/],
    ['too many bars', { values: f32(new Float32Array(10_001)) }, /10001 bars is more than/],
    ['a name too few', { values: f32([1, 2]), labels: ['a'] }, /labels has 1 entries for 2 items/],
    ['one name for all', { values: f32([1, 2]), labels: 'a' }, /labels must be a list of text/],
    ['an edge too few', { values: f32([1, 2]), edges: f32([0, 1]) }, /edges must be 3 increasing numbers/],
    ['edges that go back', { values: f32([1, 2]), edges: f32([0, 2, 1]) }, /edges must be 3 increasing numbers/],
    ['edges that are no numbers', { values: f32([1]), edges: f32([0, NaN]) }, /edges must be 2 increasing/],
    ['edges and names', { values: f32([1]), edges: f32([0, 1]), labels: ['a'] }, /without labels/],
    ['a number for a color', { values: f32([1]), color: 3 }, /color must be a list of text/],
    ['an axis from high to low', { values: f32([1]), vmin: 2, vmax: 1 }, /vmin must be less than vmax/],
    ['an axis label that is no text', { values: f32([1]), x_label: 3 }, /x_label must be text/],
    ['a count that is none', { values: f32([1]), outside: -1 }, /outside must be a count/],
  ];
  it.each(wrong)('refuses %s', (_, channel, message) => {
    expect(() => decode(channel)).toThrow(message);
  });
});

describe('what the panel says', () => {
  it('names a bar by its label, the numbers it covers or its place', () => {
    expect(barName(decode({ values: f32([1]), labels: ['Red'] }), 0)).toBe('Red');
    expect(barName(decode({ values: f32([1, 2]) }), 1)).toBe('1');
    expect(barName(decode({ values: f32([1, 2]), edges: f32([0, 0.1, 0.25]) }), 1)).toBe('0.1 to 0.25');
  });

  it('names bins around whole numbers by the numbers in them', () => {
    expect(barName(decode({ values: f32([1, 2]), edges: f32([-0.5, 0.5, 1.5]) }), 1)).toBe('1');
    expect(barName(decode({ values: f32([1, 2]), edges: f32([-0.5, 9.5, 19.5]) }), 1)).toBe('10 to 19');
  });

  it('counts the bars, or the values of a histogram', () => {
    expect(barsMeta(decode({ values: f32([5]) }))).toBe('1 bar');
    expect(barsMeta(decode({ values: f32([1000, 500]), edges: f32([0, 1, 2]), outside: 0 }))).toBe('1,500 values');
    const some = decode({ values: f32([3, 4]), edges: f32([0, 1, 2]), outside: 2 });
    expect(barsMeta(some)).toBe('9 values · 2 outside the range');
  });
});

describe('the end of the value axis', () => {
  it('stays while the bars fill at least half of it', () => {
    expect(settle(0, 97)).toBe(100);
    expect(settle(120, 61)).toBe(120);
    expect(settle(120, 120)).toBe(120);
    expect(settle(120, 121)).toBe(150);
    expect(settle(120, 40)).toBe(50);
  });

  it('leaves room above any height, and none without bars', () => {
    expect(settle(50, 0)).toBe(0);
    expect(settle(0, NaN)).toBe(0);
    for (const reach of [1e-30, 0.0037, 1, 9.99, 10, 99.9, 1234, 1e30]) {
      const end = settle(0, reach);
      expect(end).toBeGreaterThanOrEqual(reach);
      expect(end).toBeLessThan(reach * 1.5);
    }
  });
});
