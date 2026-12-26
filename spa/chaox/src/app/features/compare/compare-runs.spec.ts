import { forEachMetricRow } from '@chaox/player';
import {
  compareScene,
  isComparable,
  metricNames,
  paramRows,
  paramText,
  pickIndices,
  readMetrics,
} from './compare-runs';

describe('compare runs', () => {
  it('reads metrics.csv into series: statistics over every value, at most the points asked for', () => {
    const rows = ['step,t,name,value'];
    for (let step = 0; step < 1000; step++) {
      rows.push(`${step},${step / 2},x,${step === 3 ? 'nan' : step}`);
      if (step % 2 === 0) rows.push(`${step},${step / 2},y,1`);
    }
    const metrics = readMetrics(rows.join('\n') + '\n', forEachMetricRow, 100);

    expect([...metrics.keys()]).toEqual(['x', 'y']);
    const x = metrics.get('x')!;
    expect(x.rows).toBe(1000);
    expect(x.points.length).toBe(100);
    expect(x.points[0]).toEqual([0, 0]);
    expect(x.points[99]).toEqual([499.5, 999]);
    expect([x.last, x.min, x.max]).toEqual([999, 0, 999]);
    expect(x.mean).toBeCloseTo((999 * 1000) / 2 / 999 - 3 / 999, 6);
    expect(metrics.get('y')!.points.length).toBe(100);
  });

  it('keeps the mean and chart finite for very large observations', () => {
    const metrics = readMetrics('step,t,name,value\n0,0,x,1e308\n1,1,x,1e308\n', forEachMetricRow);
    expect(metrics.get('x')?.mean).toBe(1e308);
    const scene = compareScene(
      'x',
      [
        {
          label: 'A',
          points: [
            [0, -1e308],
            [1, 1e308],
          ],
        },
      ],
      600,
      300
    )!;
    expect(scene.series[0].path).not.toMatch(/Infinity|NaN/);
    expect(scene.series[0].end?.cy).toBeGreaterThanOrEqual(scene.plot.top);
    expect(scene.series[0].end?.cy).toBeLessThanOrEqual(scene.plot.bottom);
  });

  it('picks indices as C12 picks a run’s points', () => {
    expect(pickIndices(3, 5)).toEqual([0, 1, 2]);
    expect(pickIndices(100, 4)).toEqual([0, 33, 66, 99]);
    expect(pickIndices(10, 1)).toEqual([9]);
    expect(pickIndices(10, 0)).toEqual([]);
  });

  it('puts the parameters that differ apart from those every run shares, then the seed', () => {
    const rows = paramRows([
      { params: { n: 10, rate: 0.2, wrap: true }, seed: 1, steps: 100, dt: 0.5 },
      { params: { n: 10, rate: 0.4 }, seed: 1, steps: 200, dt: 0.5 },
    ]);
    expect(rows.map((r) => [r.name, r.differs])).toEqual([
      ['n', false],
      ['rate', true],
      ['wrap', true],
      ['seed', false],
      ['steps', true],
    ]);
    expect(rows[2].values.map(paramText)).toEqual(['true', '—']);
  });

  it('says what changed while the runs went on, once one of them has changes', () => {
    const rows = paramRows([
      { params: { n: 1 }, changes: [{ step: 5, params: { n: 2 } }], seed: 1, steps: 9, dt: 1 },
      { params: { n: 1 }, changes: null, seed: 1, steps: 9, dt: 1 },
    ]);
    expect(rows.map((r) => r.name)).toEqual(['n', 'seed', 'changes']);
    expect(rows[2]).toMatchObject({ differs: true, values: ['step 5: n = 2', 'none'] });
  });

  it('compares runs that ended with a recording', () => {
    expect(isComparable({ hasRecording: true, status: 'completed' })).toBe(true);
    expect(isComparable({ hasRecording: true, status: 'failed' })).toBe(true);
    expect(isComparable({ hasRecording: true, status: 'running' })).toBe(false);
    expect(isComparable({ hasRecording: false, status: 'completed' })).toBe(false);
  });

  it('lists metric names in the order the runs recorded them', () => {
    const series = { points: [], last: null, min: null, max: null, mean: null, rows: 0 };
    expect(
      metricNames([
        new Map([['b', series]]),
        null,
        new Map([
          ['a', series],
          ['b', series],
        ]),
      ])
    ).toEqual(['b', 'a']);
  });

  it('draws a line per run, broken at gaps, with a marker on each run’s last value', () => {
    const scene = compareScene(
      'x',
      [
        {
          label: 'Run A',
          points: [
            [0, 1],
            [1, null],
            [2, 3],
            [3, 4],
          ],
        },
        null,
        {
          label: 'Run C',
          points: [
            [0, 2],
            [4, 2],
          ],
        },
      ],
      640,
      240
    )!;
    expect(scene.series.map((s) => s.label)).toEqual(['Run A', 'Run C']);
    expect(scene.series[0].path.match(/M/g)!.length).toBe(2);
    expect(scene.series[0].color).toBe('var(--color-data-1)');
    expect(scene.series[1].color).toBe('var(--color-data-3)');
    expect(scene.series[1].shape).toBe('triangle');
    expect(scene.series[0].end!.title).toBe('Run A: x 4 at t = 3');
    expect([scene.x0, scene.x1]).toEqual([0, 4]);
    expect(scene.xTicks.length).toBeGreaterThan(1);
    expect(compareScene('x', [{ label: 'A', points: [[0, null]] }], 640, 240)).toBeNull();
  });
});
