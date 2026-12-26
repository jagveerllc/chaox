import type { ParamValues, RunStatus, Sweep, SweepGoal, SweepRunRow, SweepSpec } from '@/api/types';
import {
  aggregatePoints,
  distinctValues,
  formatMetric,
  formatStats,
  goalText,
  heatAxis,
  heatmapData,
  isActiveSweep,
  lineChartData,
  metricNames,
  sensitivityData,
  sortPoints,
  specSummary,
  stats,
  sweepSizeText,
  sweepStatusBadge,
  sweepStatusLabel,
  MAX_HEATMAP_BINS,
} from './sweep-results';

let nextRun = 0;
function row(
  point: number,
  params: ParamValues,
  values: Record<string, number | null>,
  seed = 1,
  status: RunStatus = 'completed'
): SweepRunRow {
  return {
    point,
    seed,
    status,
    eligibility: status === 'completed' ? 'common' : 'incomplete',
    runId: `run-${++nextRun}`,
    params,
    values,
  };
}

/** A 2 × 2 grid of beta × n with 2 seeds each: infected = 100·beta + n/100 + seed. */
function grid(): SweepRunRow[] {
  const rows: SweepRunRow[] = [];
  let point = 0;
  for (const beta of [0.1, 0.2]) {
    for (const n of [100, 200]) {
      for (const seed of [1, 2]) {
        rows.push(row(point, { beta, n }, { infected: 100 * beta + n / 100 + seed }, seed));
      }
      point++;
    }
  }
  return rows;
}

describe('stats', () => {
  it('gives the mean, the sample standard deviation, min and max', () => {
    const s = stats([2, 4, 4, 4, 5, 5, 7, 9])!;
    expect(s.n).toBe(8);
    expect(s.mean).toBe(5);
    expect(s.std).toBeCloseTo(2.138, 3);
    expect([s.min, s.max]).toEqual([2, 9]);
  });

  it('has no sample spread for one value, and nothing for none', () => {
    expect(stats([3])).toEqual({ n: 1, mean: 3, std: null, min: 3, max: 3 });
    expect(stats([])).toBeNull();
  });
});

describe('aggregatePoints', () => {
  it('groups the runs by point and aggregates each metric over the seeds', () => {
    const points = aggregatePoints(grid(), ['infected']);
    expect(points.map((p) => p.point)).toEqual([0, 1, 2, 3]);
    expect(points[0].params).toEqual({ beta: 0.1, n: 100 });
    expect(points[0].n).toBe(2);
    expect(points[0].stats['infected']).toEqual({
      n: 2,
      mean: 12.5,
      std: Math.SQRT1_2,
      min: 12,
      max: 13,
    });
  });

  it('counts only runs that ended with a result, and their finite values', () => {
    const rows = [
      row(0, { beta: 0.1 }, { infected: 10 }, 1),
      row(0, { beta: 0.1 }, { infected: 12 }, 2, 'time_limit'),
      row(0, { beta: 0.1 }, { infected: 99 }, 3, 'failed'),
      row(0, { beta: 0.1 }, {}, 4, 'running'),
      row(0, { beta: 0.1 }, { infected: null }, 5),
      row(1, { beta: 0.2 }, {}, 1, 'error'),
    ];
    const [first, second] = aggregatePoints(rows, ['infected']);
    expect(first.runs.map((r) => r.seed)).toEqual([1, 2, 3, 4, 5]);
    expect(first.n).toBe(2);
    expect(first.failed).toBe(1);
    expect(first.stats['infected']).toMatchObject({ n: 1, mean: 10 });
    expect(second.stats['infected']).toBeNull();
    expect(second.failed).toBe(1);
  });
});

describe('metricNames', () => {
  it("lists the spec's metrics first, then the summary values as the rows name them", () => {
    const rows = [
      row(0, {}, { 'summary.peak': 1, infected: 2 }),
      row(1, {}, { 'summary.days': 3 }),
    ];
    expect(
      metricNames(rows, { axes: {}, mode: 'grid', seeds: 1, metrics: ['infected', 'r'] })
    ).toEqual(['infected', 'r', 'summary.peak', 'summary.days']);
  });
});

describe("metricNames with the server's columns", () => {
  it('keeps their order, and adds what the rows have besides', () => {
    const rows = [row(0, {}, { b: 1, a: 2, extra: 3 })];
    expect(metricNames(rows, undefined, ['a', 'b'])).toEqual(['a', 'b', 'extra']);
  });
});

describe('sortPoints', () => {
  const points = aggregatePoints(
    [
      row(0, { beta: 0.3, layout: 'b' }, { infected: 5 }),
      row(1, { beta: 0.1, layout: 'a' }, { infected: 9 }),
      row(2, { beta: 0.2, layout: 'c' }, {}, 1, 'failed'),
    ],
    ['infected']
  );

  it('sorts by a parameter, either way', () => {
    expect(sortPoints(points, { kind: 'param', name: 'beta' }, false).map((p) => p.point)).toEqual([
      1, 2, 0,
    ]);
    expect(sortPoints(points, { kind: 'param', name: 'beta' }, true).map((p) => p.point)).toEqual([
      0, 2, 1,
    ]);
    expect(
      sortPoints(points, { kind: 'param', name: 'layout' }, false).map((p) => p.point)
    ).toEqual([1, 0, 2]);
  });

  it("sorts by a metric's mean with the points that have none last, both ways", () => {
    expect(
      sortPoints(points, { kind: 'metric', name: 'infected' }, true).map((p) => p.point)
    ).toEqual([1, 0, 2]);
    expect(
      sortPoints(points, { kind: 'metric', name: 'infected' }, false).map((p) => p.point)
    ).toEqual([0, 1, 2]);
  });

  it('sorts by point and by the runs with results', () => {
    expect(sortPoints(points, { kind: 'point' }, true).map((p) => p.point)).toEqual([2, 1, 0]);
    expect(sortPoints(points, { kind: 'n' }, false).map((p) => p.point)).toEqual([2, 0, 1]);
  });
});

describe('formatting', () => {
  it('writes mean ± std, the mean alone for one run, a dash for none', () => {
    expect(formatStats({ n: 3, mean: 12.3456, std: 0.4321, min: 0, max: 0 })).toBe(
      '12.35 ± 0.4321'
    );
    expect(formatStats({ n: 1, mean: 7, std: 0, min: 7, max: 7 })).toBe('7');
    expect(formatStats(null)).toBe('–');
  });

  it('writes numbers to 4 significant digits, large and small ones in exponent form', () => {
    expect(formatMetric(1234.5678)).toBe('1235');
    expect(formatMetric(42)).toBe('42');
    expect(formatMetric(0.000123)).toBe('1.23e-4');
    expect(formatMetric(2.5e9)).toBe('2.50e9');
    expect(formatMetric(1234567.8)).toBe('1.23e6');
  });

  it('describes a sweep: status, size, spec', () => {
    const sweep = {
      status: 'running',
      total: 24,
      spec: {
        axes: { beta: [0.1, 0.2, 0.3, 0.4], n: { from: 100, to: 1000, count: 2, log: true } },
        mode: 'grid',
        seeds: 3,
        steps: 500,
        kind: 'batch',
      },
    } as unknown as Sweep;
    expect(isActiveSweep(sweep)).toBe(true);
    expect(isActiveSweep({ status: 'partial' })).toBe(false);
    expect(sweepStatusLabel('partial')).toBe('Partial');
    expect(sweepStatusBadge('completed')).toBe('badge-success');
    expect(sweepStatusBadge('failed')).toBe('badge-danger');
    expect(sweepSizeText(sweep)).toBe('24 runs: 8 points × 3 seeds');
    expect(specSummary(sweep.spec)).toBe(
      'beta: 0.1, 0.2, 0.3, 0.4 · n: 100 to 1000 (2, log) · 3 seeds · 500 steps · batch'
    );
    const random = {
      total: 40,
      spec: { axes: {}, mode: 'random', samples: 20, seeds: [1, 9] },
    } as unknown as Sweep;
    expect(sweepSizeText(random)).toBe('40 runs: 20 samples × 2 seeds');
    expect(specSummary(random.spec)).toBe('20 random samples · seeds 1, 9');
    expect(
      specSummary({
        axes: { k: { from: 1, to: 9, integer: true } },
        mode: 'random',
        samples: 5,
        sampleSeed: 77,
        seeds: [1],
      })
    ).toBe('k: 1 to 9 · 5 random samples · sample seed 77 · seeds 1');
  });
});

describe('lineChartData', () => {
  it('draws a metric against one parameter, a line per value of another', () => {
    const points = aggregatePoints(grid(), ['infected']);
    const data = lineChartData(points, 'infected', 'beta', 'n', ['beta', 'n']);

    expect(data.numericX).toBe(true);
    expect(data.pooled).toEqual([]);
    expect(data.series.map((s) => s.label)).toEqual(['n = 100', 'n = 200']);
    expect(data.series[0].points).toEqual([
      { x: 0.1, mean: 12.5, std: Math.SQRT1_2, n: 2, points: [0] },
      { x: 0.2, mean: 22.5, std: Math.SQRT1_2, n: 2, points: [2] },
    ]);
  });

  it('pools the runs over the other swept parameters into one line', () => {
    const points = aggregatePoints(grid(), ['infected']);
    const data = lineChartData(points, 'infected', 'beta', null, ['beta', 'n']);

    expect(data.pooled).toEqual(['n']);
    expect(data.series).toHaveLength(1);
    expect(data.series[0].label).toBe('infected');
    // beta 0.1: 12, 13 (n 100) and 13, 14 (n 200).
    expect(data.series[0].points[0]).toMatchObject({ x: 0.1, mean: 13, n: 4, points: [0, 1] });
  });

  it('puts categories in order and leaves out lines without results', () => {
    const points = aggregatePoints(
      [
        row(0, { layout: 'ring', wrap: true }, { v: 3 }),
        row(1, { layout: 'grid', wrap: true }, { v: 2 }),
        row(2, { layout: 'grid', wrap: false }, {}, 1, 'failed'),
      ],
      ['v']
    );
    const data = lineChartData(points, 'v', 'layout', 'wrap', ['layout', 'wrap']);
    expect(data.numericX).toBe(false);
    expect(data.series.map((s) => s.value)).toEqual([true]);
    expect(data.series[0].points.map((p) => p.x)).toEqual(['grid', 'ring']);
  });
});

describe('heatmapData', () => {
  it('gives the mean in each (x, y) cell', () => {
    const points = aggregatePoints(grid(), ['infected']);
    const data = heatmapData(points, 'infected', 'beta', 'n', [
      { name: 'beta', log: false },
      { name: 'n', log: false },
    ]);

    expect(data.x.labels).toEqual(['0.1', '0.2']);
    expect(data.y.labels).toEqual(['100', '200']);
    expect(data.cells).toContainEqual({
      col: 1,
      row: 1,
      mean: 23.5,
      std: Math.SQRT1_2,
      n: 2,
      points: [3],
    });
    expect([data.min, data.max]).toEqual([12.5, 23.5]);
  });

  it('bins a numeric parameter with many values (random sweeps)', () => {
    const rows = Array.from({ length: 40 }, (_, i) =>
      row(i, { beta: i / 39, layout: 'a' }, { v: i })
    );
    const points = aggregatePoints(rows, ['v']);
    const axis = heatAxis(points, 'beta');

    expect(axis.binned).toBe(true);
    expect(axis.labels).toHaveLength(MAX_HEATMAP_BINS);
    expect(axis.labels[0]).toBe('0–0.08333');
    expect(axis.index(0)).toBe(0);
    expect(axis.index(1)).toBe(MAX_HEATMAP_BINS - 1);
    expect(axis.index('x')).toBe(-1);

    const data = heatmapData(points, 'v', 'beta', 'layout', []);
    expect(data.cells.reduce((n, c) => n + c.n, 0)).toBe(40);
    expect(distinctValues(points, 'layout')).toEqual(['a']);
  });

  it('bins on a log scale for a log axis', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(i, { k: 10 ** (i / 29) * 10 }, { v: i }));
    const axis = heatAxis(aggregatePoints(rows, ['v']), 'k', true);
    // From 10 to 100 in equal steps of log k: the middle bin starts near √1000.
    expect(axis.labels[6].startsWith('31.6')).toBe(true);
  });
});

describe('sensitivityData', () => {
  const swept = [
    { name: 'beta', log: false },
    { name: 'n', log: false },
  ];

  it("ranks the parameters by how far their values move the metric's mean", () => {
    const data = sensitivityData(aggregatePoints(grid(), ['infected']), 'infected', swept)!;

    expect(data.overall).toBe(18);
    expect(data.points).toBe(4);
    expect(data.effects.map((e) => e.name)).toEqual(['beta', 'n']);
    const [beta, n] = data.effects;
    expect(beta.levels).toEqual([
      { label: '0.1', mean: 13, points: 2 },
      { label: '0.2', mean: 23, points: 2 },
    ]);
    expect([beta.low.label, beta.high.label, beta.range]).toEqual(['0.1', '0.2', 10]);
    expect(beta.share).toBeCloseTo(100 / 101);
    expect([n.low.mean, n.high.mean, n.range]).toEqual([17.5, 18.5, 1]);
    expect(n.share).toBeCloseTo(1 / 101);
    expect([data.min, data.max]).toEqual([13, 23]);
  });

  it('finds the low and high ends whatever their order, and counts each point once', () => {
    const rows = [
      // Three seeds at one point and one at the others: the point's mean counts once.
      row(0, { layout: 'ring', k: 1 }, { v: 10 }, 1),
      row(0, { layout: 'ring', k: 1 }, { v: 12 }, 2),
      row(0, { layout: 'ring', k: 1 }, { v: 14 }, 3),
      row(1, { layout: 'grid', k: 1 }, { v: 2 }),
      row(2, { layout: 'star', k: 1 }, { v: 30 }),
      row(3, { layout: 'star', k: 1 }, { v: null }, 1, 'failed'),
    ];
    const data = sensitivityData(aggregatePoints(rows, ['v']), 'v', [
      { name: 'layout', log: false },
      { name: 'k', log: false },
    ])!;

    // k has one value: no effect to show.
    expect(data.effects.map((e) => e.name)).toEqual(['layout']);
    const [layout] = data.effects;
    expect(layout.levels.map((l) => [l.label, l.mean])).toEqual([
      ['grid', 2],
      ['ring', 12],
      ['star', 30],
    ]);
    expect([layout.low.label, layout.high.label, layout.range]).toEqual(['grid', 'star', 28]);
    expect(layout.share).toBeCloseTo(1);
    expect(data.points).toBe(3);
  });

  it('bins a numeric parameter with many values, and needs two points with a result', () => {
    const rows = Array.from({ length: 48 }, (_, i) =>
      row(i, { beta: i / 47, noise: i % 2 }, { v: 2 * i + (i % 2) })
    );
    const data = sensitivityData(aggregatePoints(rows, ['v']), 'v', [
      { name: 'beta', log: false },
      { name: 'noise', log: false },
    ])!;
    const beta = data.effects[0];
    expect(beta.name).toBe('beta');
    expect(beta.binned).toBe(true);
    expect(beta.levels).toHaveLength(MAX_HEATMAP_BINS);
    expect(beta.share).toBeGreaterThan(0.99);
    expect(data.effects[1].name).toBe('noise');

    expect(sensitivityData(aggregatePoints(rows.slice(0, 1), ['v']), 'v', swept)).toBeNull();
    expect(sensitivityData(aggregatePoints(grid(), ['infected']), 'other', swept)).toBeNull();
  });
});

describe('a search', () => {
  const spec: SweepSpec = {
    axes: { beta: { from: 0, to: 1 } },
    mode: 'search',
    samples: 40,
    sampleSeed: 7,
    goal: { metric: 'infected error' },
    seeds: [1, 2],
  };

  it('is described by its goal and its tries', () => {
    expect(sweepSizeText({ total: 80, spec })).toBe('80 runs: 40 tries × 2 seeds');
    expect(specSummary(spec)).toBe(
      'search for the lowest infected error · beta: 0 to 1 · 40 tries · sample seed 7 · seeds 1, 2'
    );
    expect(goalText({ metric: 'peak', aim: 'highest' })).toBe('highest peak');
    expect(goalText({ metric: 'peak', aim: 200 })).toBe('peak nearest 200');
  });

  it('puts the best try first and those without the number last', () => {
    const runs = [0, 1, 2, 3].map((p) => row(p, { beta: p / 10 }, { peak: p }));
    const points = aggregatePoints(runs, ['peak'], [180, null, 230, 205]);
    const order = (aim: SweepGoal['aim'], descending = false) =>
      sortPoints(points, { kind: 'goal', goal: { metric: 'peak', aim } }, descending).map(
        (p) => p.point
      );
    expect(order('lowest')).toEqual([0, 3, 2, 1]);
    expect(order('highest')).toEqual([2, 3, 0, 1]);
    expect(order(200)).toEqual([3, 0, 2, 1]);
    expect(order(200, true)).toEqual([2, 0, 3, 1]);
  });
});
