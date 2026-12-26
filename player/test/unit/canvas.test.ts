// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axisAround } from '../../src/render/axes';
import { BarsView } from '../../src/render/bars';
import { ChartView } from '../../src/render/chart';
import { readTheme } from '../../src/render/theme';
import { MetricStore } from '../../src/store';
import type { BarsPayload } from '../../src';

/** What was drawn: a context that only notes the texts and the boxes, and refuses what a browser's refuses. */
let texts: string[] = [];
let boxes: number[][] = [];

function context(): CanvasRenderingContext2D {
  const calls: Record<string, unknown> = {
    measureText: (text: string) => ({ width: text.length * 6 }),
    fillText: (text: string) => texts.push(text),
    roundRect: (x: number, y: number, width: number, height: number, radii: number[]) => {
      if (radii.some((r) => r < 0)) throw new RangeError('Radius value is negative.');
      boxes.push([x, y, width, height]);
    },
  };
  return new Proxy(calls, {
    get: (target, name: string) => target[name] ?? (() => undefined),
    set: () => true,
  }) as unknown as CanvasRenderingContext2D;
}

beforeEach(() => {
  texts = [];
  boxes = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(context as never);
});
afterEach(() => vi.restoreAllMocks());

const theme = readTheme(document.createElement('div'));

describe('a chart', () => {
  /** The numbers beside the lines for a metric with these values. */
  function numbers(values: number[], step = 1): string[] {
    const metrics = new MetricStore();
    values.forEach((value, i) => metrics.add(i, i * step, 'total', value));
    const chart = new ChartView(document.createElement('div'), () => undefined);
    chart.surface.fix(400, 200);
    texts = [];
    chart.draw([{ series: metrics.series.get('total'), color: 'red', measured: null }], '1', theme, '', null);
    return texts;
  }

  it('shows a total that changes in its last digit only as one that stays', () => {
    const drawn = numbers([1, 0.9999999999999999, 1.0000000000000002]);
    expect(drawn).toContain('1.00');
    expect(drawn.length).toBeLessThan(20);
    expect(numbers([5e-324, 0, 5e-324]).length).toBeLessThan(20);
    expect(numbers([1e300, 1e300]).length).toBeLessThan(20);
  });

  it('draws a run that explodes to both sides', () => {
    const drawn = numbers([-1.7e308, 0, 1.7e308]);
    expect(drawn).toContain('0');
    expect(drawn.length).toBeLessThan(20);
  });

  it('writes numbers that differ, however large they are', () => {
    const drawn = numbers([1_002_500, 1_012_500]);
    expect(drawn).toContain('1.004e6');
    expect(new Set(drawn).size).toBe(drawn.length);
  });

  it('has an axis when time has gone too far for its own steps', () => {
    expect(numbers([1], 1e17).length).toBeLessThan(20);
    expect(numbers([1, 2], 1e-300).length).toBeLessThan(20);
  });

  it('leaves some room around the values, and more around equal ones', () => {
    expect(axisAround(0, 100)).toEqual({ lo: -6, hi: 106 });
    expect(axisAround(0, 0)).toEqual({ lo: -1, hi: 1 });
    expect(axisAround(-20, -20)).toEqual({ lo: -22, hi: -18 });
  });
});

describe('bars', () => {
  it.each([3, 143, 1000])('draws %i of them with names, in a panel of any width', (n) => {
    const payload = {
      kind: 'bars',
      values: { data: Float32Array.from({ length: n }, (_, i) => i + 1), shape: [n] },
      labels: Array.from({ length: n }, (_, i) => `item ${i}`),
    } as unknown as BarsPayload;
    for (const width of [40, 285, 900]) {
      const bars = new BarsView(document.createElement('div'), () => undefined);
      bars.surface.fix(width, 200);
      boxes = [];
      bars.draw(payload, theme);
      expect(boxes).toHaveLength(n);
      if (width > 40) expect(boxes.every(([, , wide]) => wide! > 0)).toBe(true);
    }
  });
});
