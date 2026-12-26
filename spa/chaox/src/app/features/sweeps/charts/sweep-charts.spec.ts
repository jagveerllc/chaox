import { TestBed } from '@angular/core/testing';
import type { ParamValues, SweepRunRow } from '@/api/types';
import { aggregatePoints, heatmapData, lineChartData, sensitivityData } from '../sweep-results';
import { percentText, tornadoScene } from './chart-geometry';
import { SweepLineChartComponent } from './sweep-line-chart.component';
import { SweepHeatmapComponent } from './sweep-heatmap.component';
import { SweepTornadoComponent } from './sweep-tornado.component';

let id = 0;
function row(point: number, params: ParamValues, value: number, seed: number): SweepRunRow {
  return {
    point,
    seed,
    status: 'completed',
    eligibility: 'common',
    runId: `r${++id}`,
    params,
    values: { infected: value },
  };
}

function points() {
  const rows: SweepRunRow[] = [];
  let point = 0;
  for (const n of [100, 200])
    for (const beta of [0.1, 0.2, 0.3]) {
      for (const seed of [1, 2, 3])
        rows.push(row(point, { beta, n }, 100 * beta + n / 10 + seed, seed));
      point++;
    }
  return aggregatePoints(rows, ['infected']);
}

describe('SweepLineChartComponent', () => {
  function render(lineParam: string | null) {
    const fixture = TestBed.createComponent(SweepLineChartComponent);
    fixture.componentRef.setInput(
      'data',
      lineChartData(points(), 'infected', 'beta', lineParam, ['beta', 'n'])
    );
    fixture.detectChanges();
    return { fixture, element: fixture.nativeElement as HTMLElement };
  }

  it('draws a line per value with a marker per point, and a legend', () => {
    const { element } = render('n');
    const svg = element.querySelector('svg[data-testid="line-chart"]')!;
    expect(svg).not.toBeNull();
    expect(svg.querySelectorAll('[data-series]')).toHaveLength(2);
    expect(svg.querySelectorAll('[data-testid="chart-marker"]')).toHaveLength(6);
    const legend = element.querySelector('ul[aria-label="Lines"]')!;
    expect(legend.textContent).toContain('n = 100');
    expect(legend.textContent).toContain('n = 200');
  });

  it('is an image with a text alternative, and says what the error bars are', () => {
    const { element } = render('n');
    const svg = element.querySelector('svg')!;
    expect(svg.getAttribute('role')).toBe('img');
    const label = svg.getAttribute('aria-label')!;
    expect(label).toBe(
      'Line chart of infected against beta, one line per value of n (2), 6 points. Means from 22 to 52. The results table lists every value.'
    );
    expect(svg.querySelector('title')!.textContent).toBe(label);
    expect(element.querySelector('figcaption')!.textContent).toContain(
      'Error bars: one standard deviation over the seeds.'
    );
    // Each marker names its point and value for its tooltip.
    expect(svg.querySelector('[data-testid="chart-marker"] title')!.textContent).toBe(
      'beta = 0.1, n = 100: infected 22 ± 1 (3 runs)'
    );
  });

  it('has no legend for one line, and says what it pools', () => {
    const { element } = render(null);
    expect(element.querySelector('ul[aria-label="Lines"]')).toBeNull();
    expect(element.querySelector('figcaption')!.textContent).toContain(
      'Each point pools the runs over n.'
    );
  });

  it('picks the points under a clicked marker', () => {
    const { fixture, element } = render('n');
    const picked: number[][] = [];
    fixture.componentInstance.pick.subscribe((p) => picked.push(p));
    element
      .querySelector<SVGGElement>('[data-testid="chart-marker"]')!
      .dispatchEvent(new MouseEvent('click'));
    expect(picked).toEqual([[0]]);
  });

  it('says so when there is nothing to draw', () => {
    const fixture = TestBed.createComponent(SweepLineChartComponent);
    fixture.componentRef.setInput('data', {
      metric: 'infected',
      x: 'beta',
      numericX: true,
      lineParam: null,
      series: [],
      pooled: [],
    });
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('svg')).toBeNull();
    expect(element.querySelector('[data-testid="chart-empty"]')!.textContent).toContain(
      'No results for infected yet.'
    );
  });
});

describe('SweepHeatmapComponent', () => {
  function render() {
    const fixture = TestBed.createComponent(SweepHeatmapComponent);
    fixture.componentRef.setInput('data', heatmapData(points(), 'infected', 'beta', 'n', []));
    fixture.detectChanges();
    return { fixture, element: fixture.nativeElement as HTMLElement };
  }

  it('draws a cell per pair of values, with a colour scale', () => {
    const { element } = render();
    const svg = element.querySelector('svg[data-testid="heatmap"]')!;
    expect(svg.querySelectorAll('[data-testid="heatmap-cell"]')).toHaveLength(6);
    const gradient = svg.querySelector('linearGradient')!;
    expect(gradient.querySelectorAll('stop')).toHaveLength(9);
    expect(svg.querySelector(`rect[fill="url(#${gradient.id})"]`)).not.toBeNull();
  });

  it('is an image with a text alternative', () => {
    const { element } = render();
    const svg = element.querySelector('svg')!;
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toBe(
      'Heatmap of the mean infected over beta (3 columns) and n (2 rows), from 22 (dark) to 52 (light). The results table lists every value.'
    );
    expect(element.querySelector('figcaption')!.textContent).toContain(
      'Columns: beta; rows: n, lowest at the bottom.'
    );
    expect(svg.querySelector('[data-testid="heatmap-cell"] title')!.textContent).toBe(
      'beta 0.1, n 100: infected 22 ± 1 (3 runs)'
    );
  });

  it('picks the points in a clicked cell', () => {
    const { fixture, element } = render();
    const picked: number[][] = [];
    fixture.componentInstance.pick.subscribe((p) => picked.push(p));
    const cells = element.querySelectorAll<SVGGElement>('[data-testid="heatmap-cell"]');
    cells[cells.length - 1].dispatchEvent(new MouseEvent('click'));
    expect(picked).toEqual([[5]]);
  });

  it('gives each heatmap its own colour scale id', () => {
    const a = render().element.querySelector('linearGradient')!.id;
    const b = render().element.querySelector('linearGradient')!.id;
    expect(a).not.toBe(b);
  });
});

describe('SweepTornadoComponent', () => {
  const swept = [
    { name: 'beta', log: false },
    { name: 'n', log: false },
  ];
  function render() {
    const fixture = TestBed.createComponent(SweepTornadoComponent);
    fixture.componentRef.setInput('data', sensitivityData(points(), 'infected', swept)!);
    fixture.detectChanges();
    return { fixture, element: fixture.nativeElement as HTMLElement };
  }

  it('draws a bar per parameter, largest effect first, and the overall mean', () => {
    const { element } = render();
    const svg = element.querySelector('svg[data-testid="tornado"]')!;
    const bars = [...svg.querySelectorAll('[data-testid="tornado-bar"]')];
    expect(bars.map((b) => b.getAttribute('data-param'))).toEqual(['beta', 'n']);
    expect(bars[0].textContent).toContain('0.1');
    expect(bars[0].textContent).toContain('0.3');
    const [beta, n] = bars.map((b) => Number(b.querySelector('rect.bar')!.getAttribute('width')));
    expect(beta).toBeCloseTo(2 * n, 0);
    expect(svg.querySelector('[data-testid="tornado-mean"]')).not.toBeNull();
    expect(svg.textContent).toContain('mean 37');
  });

  it('is an image with a text alternative that lists every bar', () => {
    const { element } = render();
    const svg = element.querySelector('svg')!;
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toBe(
      'Tornado chart of how far each swept parameter moves the mean infected, largest first: beta from 27 at 0.1 to 47 at 0.3 (73% of the spread); n from 32 at 100 to 42 at 200 (27% of the spread). The overall mean is 37.'
    );
    expect(svg.querySelector('[data-testid="tornado-bar"] title')!.textContent).toBe(
      'beta: infected 27 at beta 0.1, 47 at beta 0.3; 73% of the spread between points.'
    );
    expect(element.querySelector('figcaption')!.textContent).toContain(
      'Interactions between parameters show in the heatmap.'
    );
  });

  it('picks the parameter of a clicked bar', () => {
    const { fixture, element } = render();
    const picked: string[] = [];
    fixture.componentInstance.pick.subscribe((name) => picked.push(name));
    element
      .querySelectorAll('[data-testid="tornado-bar"]')[1]
      .dispatchEvent(new MouseEvent('click'));
    expect(picked).toEqual(['n']);
  });

  it('keeps a bar for no effect visible, and the labels inside a narrow chart', () => {
    const data = sensitivityData(points(), 'infected', swept)!;
    const flat = {
      ...data,
      effects: [{ ...data.effects[1], high: data.effects[1].low, range: 0, share: 0 }],
    };
    const scene = tornadoScene(flat, 200)!;
    expect(scene.rows[0].w).toBe(2);
    expect(scene.overall.labelPos).toBeLessThanOrEqual(200);
    expect(scene.plot.right - scene.plot.left).toBeGreaterThanOrEqual(60);
    expect(tornadoScene({ ...data, effects: [] }, 640)).toBeNull();
    expect([percentText(0), percentText(0.004), percentText(0.726)]).toEqual(['0%', '< 1%', '73%']);
  });
});
