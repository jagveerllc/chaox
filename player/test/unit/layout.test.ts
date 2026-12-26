import { describe, expect, it } from 'vitest';
import { IndexBuilder, MAX_CHANNELS, channelNames, layoutFromIndex, type ChartSpec } from '../../src/layout';
import type { ChannelIndex } from '../../src/types';

const charts = (index: ChannelIndex): ChartSpec[] => layoutFromIndex(index).charts as ChartSpec[];

describe('layoutFromIndex', () => {
  it('lays out spatial panels, charts per group, value cards and unknown kinds in index order', () => {
    const layout = layoutFromIndex({
      order: ['flock', 'S', 'mean speed', 'I', 'contacts', 'stats', 'R', 'heat', 'mystery'],
      items: {
        flock: { kind: 'points' },
        S: { kind: 'metric', group: 'SIR', unit: null },
        'mean speed': { kind: 'metric', group: null, unit: 'm/s' },
        I: { kind: 'metric', group: 'SIR' },
        contacts: { kind: 'network' },
        stats: { kind: 'value' },
        R: { kind: 'metric', group: 'SIR', unit: 'people' },
        heat: { kind: 'grid' },
        mystery: { kind: 'sound' },
      },
    });
    expect(layout.spatial).toEqual([
      { name: 'flock', kind: 'points' },
      { name: 'contacts', kind: 'network' },
      { name: 'heat', kind: 'grid' },
    ]);
    expect(layout.charts).toEqual([
      {
        id: 'group:SIR',
        title: 'SIR',
        group: 'SIR',
        series: ['S', 'I', 'R'],
        units: [null, null, 'people'],
        measured: [null, null, null],
      },
      {
        id: 'metric:mean speed',
        title: 'mean speed',
        group: null,
        series: ['mean speed'],
        units: ['m/s'],
        measured: [null],
      },
    ]);
    expect(layout.values).toEqual(['stats']);
    expect(layout.other).toEqual([{ name: 'mystery', kind: 'sound' }]);
  });

  it('puts bars among the charts, where they first appear', () => {
    const items = { a: { kind: 'metric' }, votes: { kind: 'bars' }, b: { kind: 'metric' } };
    expect(layoutFromIndex({ order: ['a', 'votes', 'b'], items }).charts.map((c) => c.id)).toEqual([
      'metric:a',
      'channel:votes',
      'metric:b',
    ]);
  });

  it('gives every ungrouped metric its own chart', () => {
    const items = { a: { kind: 'metric' }, b: { kind: 'metric', group: '' } };
    expect(charts({ order: ['a', 'b'], items }).map((c) => c.series)).toEqual([['a'], ['b']]);
  });

  it('takes what was measured only when it is as many finite numbers as times', () => {
    const wrong: unknown[] = [
      null,
      'x',
      { t: [1] },
      { t: [1, 2], values: [1] },
      { t: [], values: [] },
      { t: [1], values: [null] },
      { t: [NaN], values: [1] },
      { t: Array(5001).fill(0), values: Array(5001).fill(0) },
    ];
    for (const measured of wrong) {
      const items = { a: { kind: 'metric', measured } } as unknown as ChannelIndex['items'];
      expect(charts({ order: ['a'], items })[0]!.measured).toEqual([null]);
    }
    const measured = { t: [1, 2], values: [3, 4] };
    const items = { a: { kind: 'metric', group: 'G' }, b: { kind: 'metric', group: 'G', measured } };
    expect(charts({ order: ['a', 'b'], items })[0]!.measured).toEqual([null, measured]);
  });

  it('includes items missing from order, and ignores order entries without an item', () => {
    const index = { order: ['b', 'ghost'], items: { a: { kind: 'value' }, b: { kind: 'points' } } };
    expect(channelNames(index)).toEqual(['b', 'a']);
    expect(layoutFromIndex(index).values).toEqual(['a']);
  });

  it('lays out nothing for an empty index', () => {
    expect(layoutFromIndex({ order: [], items: {} })).toEqual({ spatial: [], charts: [], values: [], other: [] });
  });
});

describe('IndexBuilder.merge', () => {
  it('appends new channels and updates known ones', () => {
    const builder = new IndexBuilder(MAX_CHANNELS);
    builder.merge({ order: ['a', 'm'], items: { a: { kind: 'points' }, m: { kind: 'metric' } } });
    builder.merge({ order: ['m', 'b'], items: { m: { kind: 'metric', group: 'G' }, b: { kind: 'grid' } } });
    const merged = builder.toIndex();
    expect(merged.order).toEqual(['a', 'm', 'b']);
    expect(merged.items['m']).toEqual({ kind: 'metric', group: 'G' });
    expect(merged.items['b']).toEqual({ kind: 'grid' });
  });
});

describe('IndexBuilder', () => {
  it('adds names in order, updates known ones and stops at its limit', () => {
    const b = new IndexBuilder(3);
    expect(b.add('a', { kind: 'points' })).toBe(true);
    expect(b.add('m', { kind: 'metric' })).toBe(true);
    expect(b.add('m', { kind: 'metric', group: 'G' })).toBe(true);
    expect(b.add('c', { kind: 'value' })).toBe(true);
    expect(b.add('d', { kind: 'value' })).toBe(false);
    expect(b.add('e', { kind: 'value' })).toBe(false);
    expect(b.add('d', { kind: 'value' })).toBe(false);
    expect(b.dropped).toBe(2);
    const index = b.toIndex();
    expect(index.order).toEqual(['a', 'm', 'c']);
    expect(index.items['m']).toEqual({ kind: 'metric', group: 'G' });
    expect(MAX_CHANNELS).toBe(256);
  });

  it('builds a large index in linear time', () => {
    const b = new IndexBuilder(100_000);
    // CPU time, not the wall clock: what else a busy machine runs doesn't count (quadratic work would take seconds).
    const start = process.cpuUsage();
    for (let i = 0; i < 20_000; i++) b.add(`metric ${i}`, { kind: 'metric' });
    const index = b.toIndex();
    expect(index.order).toHaveLength(20_000);
    expect(layoutFromIndex(index).charts).toHaveLength(20_000);
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1000).toBeLessThan(1000);
  });
});

describe('names that are Object.prototype members', () => {
  it('lays out channels named "constructor", "toString" and "__proto__"', () => {
    const index = JSON.parse(
      '{"order":["constructor","toString","__proto__","hasOwnProperty"],' +
        '"items":{"constructor":{"kind":"value"},"toString":{"kind":"metric"},"__proto__":{"kind":"points"}}}',
    );
    expect(channelNames(index)).toEqual(['constructor', 'toString', '__proto__']); // hasOwnProperty has no item
    const layout = layoutFromIndex(index);
    expect(layout.values).toEqual(['constructor']);
    expect(charts(index).map((c) => c.series)).toEqual([['toString']]);
    expect(layout.spatial).toEqual([{ name: '__proto__', kind: 'points' }]);
    const builder = new IndexBuilder(MAX_CHANNELS);
    builder.merge(index);
    const merged = builder.toIndex();
    expect(Object.keys(merged.items)).toEqual(['constructor', 'toString', '__proto__']);
    expect(Object.getPrototypeOf(merged.items)).toBeNull();
  });
});
