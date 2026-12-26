import type { ParamValues, SweepRunRow } from '@/api/types';
import { aggregatePoints, heatmapData, lineChartData } from '../sweep-results';
import {
  MARKER_SHAPES,
  SERIES_COLORS,
  formatTick,
  axisFraction,
  paddedRange,
  heatScene,
  lineScene,
  linearTicks,
  logTicks,
  markerPath,
  niceStep,
  searchScene,
  viridis,
} from './chart-geometry';

let id = 0;
function row(point: number, params: ParamValues, value: number, seed = 1): SweepRunRow {
  return {
    point,
    seed,
    status: 'completed',
    eligibility: 'common',
    runId: `r${++id}`,
    params,
    values: { m: value },
  };
}

/** m = 10·beta + seed over beta 0.1..0.5 and n 1, 2 (n shifts it by 5), two seeds. */
function points() {
  const rows: SweepRunRow[] = [];
  let point = 0;
  for (const n of [1, 2])
    for (const beta of [0.1, 0.2, 0.3, 0.4, 0.5]) {
      rows.push(row(point, { beta, n }, 10 * beta + 5 * (n - 1) + 1, 1));
      rows.push(row(point, { beta, n }, 10 * beta + 5 * (n - 1) + 2, 2));
      point++;
    }
  return aggregatePoints(rows, ['m']);
}

describe('scales and ticks', () => {
  it('picks steps of 1, 2 or 5 × 10^k', () => {
    expect(niceStep(10, 5)).toBe(2);
    expect(niceStep(1, 4)).toBe(0.2);
    expect(niceStep(700, 3)).toBe(200);
    expect(niceStep(0, 3)).toBe(1);
  });

  it('places linear ticks on multiples of the step inside the range', () => {
    expect(linearTicks(0.03, 0.97, 5)).toEqual({ ticks: [0.2, 0.4, 0.6, 0.8], step: 0.2 });
    expect(linearTicks(-1, 1, 4).ticks).toEqual([-1, -0.5, 0, 0.5, 1]);
  });

  it('keeps tick loops finite when the step rounds away or the domain exceeds a finite span', () => {
    const max = Number.MAX_VALUE,
      tiny = Number.MIN_VALUE;
    for (const [lo, hi] of [
      [1e16, 1e16 + 2],
      [-max, max],
      [max, max],
      [0, tiny],
      [tiny, tiny],
      [-tiny, tiny],
      [0, 0],
    ]) {
      const [lower, upper] = paddedRange(lo, hi);
      expect(Number.isFinite(lower) && Number.isFinite(upper) && lower < upper).toBe(true);
      expect(lower).toBeLessThanOrEqual(lo);
      expect(upper).toBeGreaterThanOrEqual(hi);
      const { ticks, step } = linearTicks(lower, upper, 4);
      expect(Number.isFinite(step) && step > 0).toBe(true);
      expect(ticks.length).toBeGreaterThan(0);
      expect(ticks.length).toBeLessThan(12);
      expect(ticks.every((tick) => Number.isFinite(tick) && lower <= tick && tick <= upper)).toBe(
        true
      );
      expect(new Set(ticks).size).toBe(ticks.length);
    }
    expect(linearTicks(1e16, 1e16 + 2, 4).ticks).toEqual([1e16, 1e16 + 2]);
    expect(axisFraction(0, -max, max)).toBe(0.5);
    expect(logTicks(tiny, max).every((t) => Number.isFinite(t) && t > 0)).toBe(true);
  });

  it('places log ticks on powers of ten, with 2 and 5 over short ranges', () => {
    expect(logTicks(1, 10000)).toEqual([1, 10, 100, 1000, 10000]);
    expect(logTicks(1, 100)).toEqual([1, 2, 5, 10, 20, 50, 100]);
    expect(logTicks(0, 10)).toEqual([0]);
  });

  it('labels ticks with the decimals their step needs', () => {
    expect(formatTick(0.4, 0.2)).toBe('0.4');
    expect(formatTick(250, 50)).toBe('250');
    expect(formatTick(1e-12, 0.5)).toBe('0');
    expect(formatTick(2e6, 1e6)).toBe('2e6');
    expect(formatTick(1_002_500, 500)).toBe('1.0025e6');
  });

  it('draws a path for every marker shape, and has a colour for each', () => {
    expect(SERIES_COLORS).toHaveLength(MARKER_SHAPES.length);
    for (const shape of MARKER_SHAPES) expect(markerPath(shape, 10, 10, 4)).toMatch(/^M.*Z$/);
  });
});

describe('lineScene', () => {
  it('maps extreme means and parameters to finite coordinates within the plot', () => {
    const max = Number.MAX_VALUE;
    for (const values of [
      [-max, 0, max],
      [max, max],
      [Number.MIN_VALUE, 2 * Number.MIN_VALUE],
      [1e16, 1e16 + 2],
    ]) {
      const rows = values.map((v, i) => row(i, { x: v }, v));
      const data = lineChartData(aggregatePoints(rows, ['m']), 'm', 'x', null, ['x']);
      const scene = lineScene(data, 600, 300)!;
      for (const point of scene.series[0].markers) {
        expect(point.cx).toBeGreaterThanOrEqual(scene.plot.left);
        expect(point.cx).toBeLessThanOrEqual(scene.plot.right);
        expect(point.cy).toBeGreaterThanOrEqual(scene.plot.top);
        expect(point.cy).toBeLessThanOrEqual(scene.plot.bottom);
        expect(point.d).not.toMatch(/Infinity|NaN/);
      }
    }
  });

  it('puts each marker at its x and mean, inside the plot, with its error bar', () => {
    const data = lineChartData(points(), 'm', 'beta', 'n', ['beta', 'n']);
    const scene = lineScene(data, 600, 300)!;

    expect(scene.series).toHaveLength(2);
    expect(scene.series.map((s) => s.color)).toEqual([SERIES_COLORS[0], SERIES_COLORS[1]]);
    expect(scene.series.map((s) => s.shape)).toEqual(['circle', 'square']);
    const markers = scene.series[0].markers;
    expect(markers).toHaveLength(5);
    // x grows with beta; y (down the screen) shrinks as m grows.
    for (let i = 1; i < markers.length; i++) {
      expect(markers[i].cx).toBeGreaterThan(markers[i - 1].cx);
      expect(markers[i].cy).toBeLessThan(markers[i - 1].cy);
    }
    for (const m of markers) {
      expect(m.cx).toBeGreaterThanOrEqual(scene.plot.left);
      expect(m.cx).toBeLessThanOrEqual(scene.plot.right);
      expect(m.y1).toBeLessThan(m.cy);
      expect(m.y2).toBeGreaterThan(m.cy);
      expect(m.y1).toBeGreaterThanOrEqual(scene.plot.top);
      expect(m.y2).toBeLessThanOrEqual(scene.plot.bottom);
    }
    expect(markers[0].title).toBe('beta = 0.1, n = 1: m 2.5 ± 0.7071 (2 runs)');
    expect(markers[0].points).toEqual([0]);
    expect(scene.series[0].path.startsWith('M')).toBe(true);
    expect(scene.yTicks.length).toBeGreaterThan(1);
    // A grid's few values: a tick at each.
    expect(scene.xTicks.map((t) => t.label)).toEqual(['0.1', '0.2', '0.3', '0.4', '0.5']);
    scene.xTicks.forEach((t, i) => expect(t.pos).toBeCloseTo(markers[i].cx, 1));
  });

  it('draws categories as bands, and a log x with log ticks', () => {
    const rows = ['a', 'b', 'c'].map((layout, i) => row(i, { layout }, i));
    const cats = lineScene(
      lineChartData(aggregatePoints(rows, ['m']), 'm', 'layout', null, ['layout']),
      300,
      200
    )!;
    expect(cats.xTicks.map((t) => t.label)).toEqual(['a', 'b', 'c']);
    cats.series[0].markers.forEach((m, i) => expect(m.cx).toBeCloseTo(cats.xTicks[i].pos, 1));

    const logRows = [1, 10, 100, 1000].map((k, i) => row(i, { k }, i));
    const log = lineScene(
      lineChartData(aggregatePoints(logRows, ['m']), 'm', 'k', null, ['k']),
      600,
      300,
      true
    )!;
    const xs = log.series[0].markers.map((m) => m.cx);
    // Evenly apart on a log scale.
    expect(xs[1] - xs[0]).toBeCloseTo(xs[3] - xs[2], 1);
    expect(log.xTicks.map((t) => t.label)).toEqual(['1', '10', '100', '1000']);
  });

  it('uses nice ticks for many values (random sweeps)', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(i, { k: i * 3.3 }, i));
    const scene = lineScene(
      lineChartData(aggregatePoints(rows, ['m']), 'm', 'k', null, ['k']),
      600,
      300
    )!;
    const labels = scene.xTicks.map((t) => t.label);
    expect(labels).toContain('0');
    // Not one per value (30): a nice step.
    expect(labels).toEqual(['0', '10', '20', '30', '40', '50', '60', '70', '80', '90']);
  });

  it('has nothing to draw without results', () => {
    expect(
      lineScene(
        { metric: 'm', x: 'k', numericX: true, lineParam: null, series: [], pooled: [] },
        600,
        300
      )
    ).toBeNull();
  });
});

describe('heatScene', () => {
  it('draws a cell per (x, y) with results, the first row at the bottom, coloured by the mean', () => {
    const data = heatmapData(points(), 'm', 'beta', 'n', []);
    const scene = heatScene(data, 600)!;

    expect(scene.cells).toHaveLength(10);
    const low = scene.cells.find((c) => c.title.startsWith('beta 0.1, n 1:'))!;
    const high = scene.cells.find((c) => c.title.startsWith('beta 0.5, n 2:'))!;
    expect(low.fill).toBe(viridis(0));
    expect(high.fill).toBe(viridis(1));
    // n 1 is the bottom row.
    expect(low.y).toBeGreaterThan(high.y);
    expect(low.title).toBe('beta 0.1, n 1: m 2.5 ± 0.7071 (2 runs)');
    expect(low.text).toBe('2.5');
    expect(scene.legend).toMatchObject({ min: '2.5', max: '11.5' });
    expect(scene.xLabels.map((l) => l.label)).toEqual(['0.1', '0.2', '0.3', '0.4', '0.5']);
    expect(scene.yLabels.map((l) => l.label)).toEqual(['1', '2']);
  });

  it('leaves the values out of cells too small for them', () => {
    const data = heatmapData(points(), 'm', 'beta', 'n', []);
    const scene = heatScene(data, 120)!;
    expect(scene.cells.every((c) => c.text === null)).toBe(true);
  });

  it('runs viridis from dark purple to yellow', () => {
    expect(viridis(0)).toBe('rgb(68,1,84)');
    expect(viridis(1)).toBe('rgb(253,231,37)');
    expect(viridis(-1)).toBe(viridis(0));
  });
});

describe('searchScene', () => {
  it('draws each try, and the best so far as steps', () => {
    const scene = searchScene([8, null, 4, 6, 2], { metric: 'error' }, 640, 240)!;
    expect(scene.tries.map((t) => t.point)).toEqual([0, 2, 3, 4]);
    expect(scene.tries[1].title).toBe('Point 2: error 4');
    const [a, b, , d] = scene.tries;
    // Down at each better try only, and on to the last one.
    expect(scene.best).toBe(`M${a.cx},${a.cy}H${b.cx}V${b.cy}H${d.cx}V${d.cy}H${d.cx}`);
    expect(scene.log).toBe(false);
    expect(scene.target).toBeNull();
    expect(scene.xTicks.map((t) => t.label)).toEqual(['0', '1', '2', '3', '4']);
  });

  it('goes up for the highest, and nearer for a number, which it marks', () => {
    const up = searchScene([1, 3, 2], { metric: 'm', aim: 'highest' }, 640, 240)!;
    expect(up.best).toContain(`V${up.tries[1].cy}`);
    expect(up.best).not.toContain(`V${up.tries[2].cy}`);
    const near = searchScene([10, 30, 19], { metric: 'm', aim: 20 }, 640, 240)!;
    expect(near.best).toContain(`V${near.tries[2].cy}`);
    expect(near.target).toBeGreaterThan(near.tries[1].cy);
    expect(near.target).toBeLessThan(near.tries[2].cy);
  });

  it('takes a log scale for positive numbers far apart, and one try alone', () => {
    const scene = searchScene([5000, 40, 2], { metric: 'm' }, 640, 240)!;
    expect(scene.log).toBe(true);
    expect(scene.yTicks.map((t) => t.label)).toContain('100');
    const one = searchScene([3], { metric: 'm' }, 640, 240)!;
    expect(one.tries).toHaveLength(1);
    expect(one.best).not.toContain('NaN');
    expect(searchScene([null], { metric: 'm' }, 640, 240)).toBeNull();
  });
});
