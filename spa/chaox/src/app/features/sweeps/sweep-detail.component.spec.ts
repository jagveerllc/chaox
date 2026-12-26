import { provideTestChaox } from '@/core/testing';
import { CUSTOM_ELEMENTS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ToastService } from '@jagveerllc/platform/ui';
import type { Run, RunStatus, Sweep, SweepRunRow } from '@/api/types';
import { CommentsComponent } from '@/features/comments/comments.component';
import { EndNotices } from '@/features/simulations/end-notices';
import { SWEEP_POLL_MS, SweepDetailComponent } from './sweep-detail.component';
import { looksLogSpaced } from './sweep-spec';

// jsdom has no object URLs; downloads make one.
URL.createObjectURL ??= () => '';
URL.revokeObjectURL ??= () => undefined;

function sweep(overrides: Partial<Sweep> = {}): Sweep {
  return {
    id: 'sw-1',
    simulationId: 'sim-1',
    simulationVersionId: 'v1',
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    origin: 'web',
    status: 'running',
    codeSha256: 'abc',
    spec: {
      axes: { beta: [0.1, 0.2], n: [100, 200] },
      mode: 'grid',
      seeds: 2,
      kind: 'quick',
      metrics: ['infected'],
    },
    total: 8,
    done: 3,
    failed: 1,
    createdAtUtc: '2026-11-05T10:00:00Z',
    startedAtUtc: '2026-11-05T10:00:01Z',
    completedAtUtc: null,
    ...overrides,
  };
}

/** The 2 × 2 grid's runs: infected = 100·beta + n/100 + seed; `ended` of them have ended. */
function rows(ended = 8, failedPoint = -1): SweepRunRow[] {
  const result: SweepRunRow[] = [];
  let point = 0;
  for (const beta of [0.1, 0.2])
    for (const n of [100, 200]) {
      for (const seed of [1, 2]) {
        const i = result.length;
        const status: RunStatus =
          i >= ended ? 'queued' : point === failedPoint ? 'failed' : 'completed';
        result.push({
          point,
          seed,
          status,
          runId: `run-${point}-${seed}`,
          eligibility: 'common',
          horizon: { steps: 100, stepsCompleted: 100, dt: 0.1 },
          params: { beta, n },
          values:
            status === 'completed'
              ? { infected: 100 * beta + n / 100 + seed, 'summary.peak': point }
              : {},
        });
      }
      point++;
    }
  return result;
}

function run(id: string, overrides: Partial<Run> = {}): Run {
  return {
    id,
    simulationId: 'sim-1',
    sweepId: null,
    simulationVersionId: 'v1',
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    kind: 'quick',
    origin: 'web',
    status: 'completed',
    codeSha256: 'abc',
    params: {},
    seed: 1,
    steps: 100,
    dt: 0.1,
    recordEvery: 1,
    resources: null,
    stepsCompleted: 100,
    summary: null,
    error: null,
    runtimeVersion: '0.3.0',
    hasRecording: true,
    createdAtUtc: '2026-11-05T10:00:00Z',
    startedAtUtc: null,
    completedAtUtc: null,
    durationSeconds: 1,
    expiresAtUtc: null,
    ...overrides,
  };
}

function render(canEdit = true, initial: Sweep | null = null) {
  TestBed.configureTestingModule({
    imports: [SweepDetailComponent],
    providers: [
      provideTestChaox(),
      { provide: EndNotices, useValue: { ids: signal(null), ensureLoaded: () => undefined } },
    ],
  });
  // They have their own tests and requests.
  TestBed.overrideComponent(SweepDetailComponent, {
    remove: { imports: [CommentsComponent] },
    add: { schemas: [CUSTOM_ELEMENTS_SCHEMA] },
  });
  const fixture = TestBed.createComponent(SweepDetailComponent);
  fixture.componentRef.setInput('sweepId', 'sw-1');
  fixture.componentRef.setInput('initial', initial);
  fixture.componentRef.setInput('canEdit', canEdit);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const update = () => {
    TestBed.tick();
    fixture.detectChanges();
  };
  const query = <T extends HTMLElement = HTMLElement>(testId: string) =>
    element.querySelector<T>(`[data-testid="${testId}"]`);
  const sweepRequest = () => http.expectOne({ method: 'GET', url: '/api/sweeps/sw-1' });
  const resultsRequest = () =>
    http.expectOne(
      (req) =>
        req.url === '/api/sweeps/sw-1/results' &&
        req.params.get('format') === 'json' &&
        req.params.get('aggregate') === 'run'
    );
  const select = (testId: string) => query<HTMLSelectElement>(testId)!;
  const choose = (testId: string, value: string) => {
    select(testId).value = value;
    select(testId).dispatchEvent(new Event('change'));
  };
  const tableRows = () =>
    Array.from(element.querySelectorAll<HTMLElement>('[data-testid="result-row"]'));
  return {
    fixture,
    component: fixture.componentInstance,
    element,
    http,
    update,
    query,
    select,
    choose,
    sweepRequest,
    resultsRequest,
    tableRows,
  };
}

describe('SweepDetailComponent', () => {
  it('shows progress: done, failed and total, with a progress bar', () => {
    const view = render();
    view.sweepRequest().flush(sweep());
    view.resultsRequest().flush({ rows: rows(3, 1) });
    view.update();

    expect(view.query('sweep-status')!.textContent).toContain('Running');
    expect(view.query('sweep-counts')!.textContent).toBe('3 of 8');
    expect(view.query('sweep-progress')!.textContent).toContain('1 without a result');
    const bar = view.element.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute('aria-valuenow')).toBe('3');
    expect(bar.getAttribute('aria-valuemax')).toBe('8');
    expect(bar.getAttribute('aria-valuetext')).toBe('3 of 8 runs done, 1 without a result');
    const [ok, failed] = Array.from(bar.children) as HTMLElement[];
    expect(ok.style.width).toBe('25%');
    expect(failed.style.width).toBe('12.5%');
    expect(view.element.textContent).toContain('beta: 0.1, 0.2 · n: 100, 200 · 2 seeds');
  });

  it('polls a running sweep, fetching results as runs end, until it ends', () => {
    vi.useFakeTimers();
    try {
      const view = render();
      view.sweepRequest().flush(sweep({ done: 0, failed: 0 }));
      view.resultsRequest().flush({ rows: rows(0) });

      // Nothing new: no results request.
      vi.advanceTimersByTime(SWEEP_POLL_MS);
      view.sweepRequest().flush(sweep({ done: 0, failed: 0 }));
      view.http.expectNone('/api/sweeps/sw-1/results');

      vi.advanceTimersByTime(SWEEP_POLL_MS);
      view.sweepRequest().flush(sweep({ done: 4, failed: 0 }));
      view.resultsRequest().flush({ rows: rows(4) });
      view.update();
      expect(view.tableRows()).toHaveLength(4);

      vi.advanceTimersByTime(SWEEP_POLL_MS);
      view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
      view.resultsRequest().flush({ rows: rows(8) });
      view.update();
      expect(view.query('sweep-status')!.textContent).toContain('Completed');
      expect(view.query('cancel-sweep')).toBeNull();

      vi.advanceTimersByTime(SWEEP_POLL_MS * 3);
      view.http.expectNone('/api/sweeps/sw-1');
      view.http.verify();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches the results once more after the end, even when the last runs ended before it', () => {
    vi.useFakeTimers();
    try {
      const view = render();
      view.sweepRequest().flush(sweep({ done: 8, failed: 0 }));
      view.resultsRequest().flush({ rows: rows(8) });

      vi.advanceTimersByTime(SWEEP_POLL_MS);
      view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
      view.resultsRequest().flush({ rows: rows(8) });
      vi.advanceTimersByTime(SWEEP_POLL_MS);
      view.http.verify();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a running sweep, and keeps what finished', async () => {
    const view = render();
    const toast = vi.spyOn(TestBed.inject(ToastService), 'success');
    view.sweepRequest().flush(sweep());
    view.resultsRequest().flush({ rows: rows(3) });
    view.update();

    view.query<HTMLButtonElement>('cancel-sweep')!.click();
    const request = view.http.expectOne({ method: 'POST', url: '/api/sweeps/sw-1/cancel' });
    request.flush(sweep({ status: 'canceled', done: 8, failed: 0 }));
    await view.fixture.whenStable();
    view.resultsRequest().flush({ rows: rows(3) });
    view.update();

    expect(view.query('sweep-status')!.textContent).toContain('Canceled');
    expect(view.query('cancel-sweep')).toBeNull();
    expect(toast).toHaveBeenCalledWith(
      'Sweep canceled. The runs that finished keep their results.'
    );
    expect(view.tableRows()).toHaveLength(4);
  });

  it('says how many runs are going now', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ running: 4 }));
    view.resultsRequest().flush({ rows: rows(3) });
    view.update();
    expect(view.query('sweep-running')!.textContent).toContain('4 running');
  });

  it('says why a sweep ended early', () => {
    const ended = render(true, null);
    ended.sweepRequest().flush(
      sweep({
        status: 'partial',
        running: 0,
        error: {
          message: "The workspace's CPU time for this month is used up.",
          code: 'usage-limit',
        },
      })
    );
    ended.resultsRequest().flush({ rows: rows(3) });
    ended.update();
    expect(ended.query('sweep-running')).toBeNull();
    expect(ended.query('sweep-error')!.textContent).toContain('CPU time for this month is used up');
  });

  it('shows the sweep as it is when a cancel is refused', async () => {
    const view = render();
    view.sweepRequest().flush(sweep());
    view.resultsRequest().flush({ rows: rows(3) });
    view.update();

    view.query<HTMLButtonElement>('cancel-sweep')!.click();
    view.http
      .expectOne({ method: 'POST', url: '/api/sweeps/sw-1/cancel' })
      .flush(
        { title: 'Run not stopped', status: 503, code: 'RunNotStopped' },
        { status: 503, statusText: 'Service Unavailable' }
      );
    await view.fixture.whenStable();
    view.sweepRequest().flush(sweep({ status: 'canceled', done: 7 }));
    view.resultsRequest().flush({ rows: rows(7) });
    view.update();
    expect(view.query('sweep-status')!.textContent).toContain('Canceled');
    expect(view.component.canceling()).toBe(false);
  });

  it('counts runs with a result once the sweep has ended, so canceled runs are not "done"', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'canceled', done: 3, failed: 3, running: 0 }));
    view.resultsRequest().flush({ rows: rows(3, 3) });
    view.update();

    expect(view.query('sweep-counts')!.textContent!.replace(/\s+/g, ' ')).toBe('0 of 8');
    const progress = view.query('sweep-progress')!.textContent!.replace(/\s+/g, ' ');
    expect(progress).toContain('0 of 8 runs with a result · 3 without a result · 5 not run');
    expect(progress).not.toContain('done');
    const bar = view.element.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute('aria-valuetext')).toBe(
      '0 of 8 runs with a result, 3 without a result, 5 not run'
    );
  });

  it('ignores a stale response when switching experiments during a results fetch', () => {
    const view = render();
    view.sweepRequest().flush(sweep());
    const earlier = view.resultsRequest();
    view.fixture.componentRef.setInput('sweepId', 'sw-2');
    view.update();
    view.http
      .expectOne('/api/sweeps/sw-2')
      .flush(sweep({ id: 'sw-2', status: 'completed', done: 8, failed: 0 }));
    view.http.expectOne((r) => r.url === '/api/sweeps/sw-2/results').flush({ rows: rows(8) });
    earlier.flush({ rows: rows(1) });
    view.update();
    expect(view.query('coverage')?.textContent).toContain('8/8');
    expect(view.query('queue-delay')?.textContent).toContain('First run queued after 1 s');
    view.http.verify();
  });

  it('rejects a mismatched link before fetching or refining another model’s results', () => {
    const view = render();
    const first = view.sweepRequest();
    view.fixture.componentRef.setInput('expectedSimulationId', 'different-simulation');
    view.update();
    view.sweepRequest().flush(sweep());
    first.flush(sweep());
    view.update();
    expect(view.component.sweep()).toBeNull();
    expect(view.element.textContent).toContain('belongs to another simulation');
    view.http.verify();
  });

  it('copies a link to the sweep', async () => {
    const view = render();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    view.sweepRequest().flush(sweep());
    view.resultsRequest().flush({ rows: rows(3) });
    view.update();

    view.query<HTMLButtonElement>('copy-sweep-link')!.click();
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/simulations/sim-1?sweep=sw-1`);
  });

  it('states sweep access before copying and offers a selectable link when clipboard access fails', async () => {
    const view = render(false);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) },
    });
    view.sweepRequest().flush(sweep());
    view.resultsRequest().flush({ rows: rows(3) });
    view.update();
    expect(view.query('sweep-audience')?.textContent).toContain('Workspace only');
    const copy = view.query<HTMLButtonElement>('copy-sweep-link')!;
    expect(copy.textContent).toContain('Copy sweep link');
    copy.click();
    await view.fixture.whenStable();
    view.update();
    const field = view.query<HTMLInputElement>('manual-copy')!;
    expect(field.value).toBe(location.origin + '/simulations/sim-1?sweep=sw-1');
    field.focus();
    expect(field.selectionEnd).toBe(field.value.length);
    expect(field.selectionStart).toBe(0);
    view.http.verify();
  });

  it('copies an inert view and requires explicit consent before fetching pinned files', () => {
    const view = render();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    view
      .sweepRequest()
      .flush(sweep({ status: 'completed', done: 8, failed: 0, inputsPinned: true }));
    view.resultsRequest().flush({ rows: rows() });
    view.component.bestGoalChoice.set('atMost');
    view.component.target.set(14);
    view.update();
    const rates = view.element.querySelectorAll('[data-testid="experiment-rate"]');
    expect(rates[0].textContent).toContain('2/2 met');
    expect(rates[3].textContent).toContain('0/2 met');
    view.query<HTMLButtonElement>('copy-sweep-link')!.click();
    const link = new URL((writeText.mock.calls as unknown as [string][])[0][0]);
    expect(link.searchParams.get('sweep')).toEqual('sw-1');
    expect(JSON.parse(link.searchParams.get('experiment')!)).toEqual({
      metric: 'infected',
      baseline: 0,
      goal: 'atMost',
      target: 14,
    });
    view.query<HTMLButtonElement>('download-inputs')!.click();
    view.update();
    view.http.expectNone('/api/sweeps/sw-1/inputs.zip');
    expect(view.query('confirm')?.textContent).toContain('Download ZIP');
    view.query<HTMLButtonElement>('confirm')!.click();
    view.http.expectOne({ method: 'GET', url: '/api/sweeps/sw-1/inputs.zip' }).flush(new Blob());
  });

  it('hides private input exports from readers', () => {
    const view = render(false);
    view.sweepRequest().flush(sweep({ inputsPinned: true }));
    view.resultsRequest().flush({ rows: rows() });
    view.update();
    expect(view.query('download-inputs')).toBeNull();
  });

  it('opens only the selected seed and its baseline for comparison', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows() });
    view.update();
    const buttons = view.element.querySelectorAll<HTMLButtonElement>(
      '[data-testid="experiment-seed"]'
    );
    buttons[5].click();
    view.update();
    view.query<HTMLButtonElement>('experiment-compare')!.click();
    view.http.expectOne('/api/runs/run-0-2');
    view.http.expectOne('/api/runs/run-2-2');
    view.http.verify();
  });

  it('has no link for a scratch sweep (it has no page of its own)', () => {
    const scratch = render(true, sweep({ simulationId: null }));
    scratch.resultsRequest().flush({ rows: rows(3) });
    scratch.update();
    expect(scratch.query('copy-sweep-link')).toBeNull();
  });

  it("follows the server's column order, and gives each value's spread in full", () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ columns: ['summary.peak', 'infected'], rows: rows(8) });
    view.update();
    expect(view.component.metrics()).toEqual(['summary.peak', 'infected']);
    const cell = view.tableRows()[0].querySelectorAll('td')[5];
    expect(cell.getAttribute('title')).toBe('2 runs · min 12 · max 13');
  });

  it("offers no cancel to someone who can't edit", () => {
    const view = render(false);
    view.sweepRequest().flush(sweep());
    view.resultsRequest().flush({ rows: rows(3) });
    view.update();
    expect(view.query('cancel-sweep')).toBeNull();
  });

  it('tabulates each point: swept parameters, runs with results, mean ± std per value', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 2 }));
    view.resultsRequest().flush({ rows: rows(8, 3) });
    view.update();

    const table = view.query('results-table')!;
    const text = (el: Element) => el.textContent!.replace(/[↑↓]/g, '').replace(/\s+/g, ' ').trim();
    const headers = Array.from(table.querySelectorAll('th')).map(text);
    expect(headers).toEqual(['#', 'beta', 'n', 'Runs', 'infected', 'summary.peak', 'Runs']);
    const cells = (row: HTMLElement) => Array.from(row.querySelectorAll('td')).map(text);
    const [first, , , last] = view.tableRows();
    expect(cells(first)).toEqual(['0', '0.1', '100', '2/2', '12.5 ± 0.7071', '0 ± 0', 'Runs']);
    expect(cells(last).slice(0, 5)).toEqual(['3', '0.2', '200', '0/2 !', '–']);
    expect(table.querySelector('caption')!.textContent).toContain('4 points');
  });

  it('sorts by a column, and says how in aria-sort', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();
    const header = (id: string) =>
      view.element.querySelector<HTMLButtonElement>(`[data-sort="${id}"]`)!;
    const order = () => view.tableRows().map((r) => r.getAttribute('data-point'));

    header('metric:infected').click();
    view.update();
    expect(order()).toEqual(['3', '2', '1', '0']);
    expect(header('metric:infected').parentElement!.getAttribute('aria-sort')).toBe('descending');

    header('metric:infected').click();
    view.update();
    expect(order()).toEqual(['0', '1', '2', '3']);
    expect(header('metric:infected').parentElement!.getAttribute('aria-sort')).toBe('ascending');

    header('param:n').click();
    view.update();
    expect(order()).toEqual(['0', '2', '1', '3']);
    expect(header('point').parentElement!.getAttribute('aria-sort')).toBeNull();
  });

  it('draws the chart and the heatmap, and changes what they show', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();

    expect(view.element.querySelector('app-sweep-line-chart svg')).not.toBeNull();
    expect(view.element.querySelector('app-sweep-heatmap svg')).not.toBeNull();
    expect(view.select('chart-metric').value).toBe('infected');
    expect(view.select('chart-x').value).toBe('beta');
    expect(view.select('chart-lines').value).toBe('n');
    expect(view.element.querySelectorAll('app-sweep-line-chart [data-series]')).toHaveLength(2);

    view.choose('chart-lines', '');
    view.choose('chart-metric', 'summary.peak');
    view.update();
    expect(view.element.querySelectorAll('app-sweep-line-chart [data-series]')).toHaveLength(1);
    expect(
      view.element.querySelector('app-sweep-line-chart svg')!.getAttribute('aria-label')
    ).toContain('Line chart of summary.peak against beta');
    expect(
      view.element.querySelectorAll('app-sweep-heatmap [data-testid="heatmap-cell"]')
    ).toHaveLength(4);
  });

  it('leads the results with the best point, by the metric and goal chosen', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();

    expect(view.query('sweep-best')).toBeNull();
    expect(view.component.bestGoal()).toBeNull();
    view.component.bestGoalChoice.set('max');
    view.update();

    // infected = 100·beta + n/100 + seed: largest at beta 0.2, n 200 (point 3).
    const best = view.query('sweep-best')!;
    expect(best.getAttribute('data-point')).toBe('3');
    expect(best.textContent).toContain('Highest observed mean');
    expect(view.query('best-params')!.textContent).toBe(': beta = 0.2 · n = 200');
    expect(view.query('best-value')!.textContent!.trim()).toBe(
      'infected 23.5 ± 0.7071 over 2 runs'
    );
    const marked = view.tableRows().filter((row) => row.getAttribute('data-best') === 'true');
    expect(marked.map((row) => row.getAttribute('data-point'))).toEqual(['3']);
    expect(marked[0].querySelector('[data-testid="best-badge"]')).not.toBeNull();

    const goal = view.query<HTMLSelectElement>('best-goal')!;
    goal.value = goal.options[1].value;
    goal.dispatchEvent(new Event('change'));
    view.update();
    expect(view.component.bestGoal()).toBe('min');
    expect(view.query('sweep-best')!.getAttribute('data-point')).toBe('0');

    view.component.bestMetricChoice.set('summary.peak');
    view.component.bestGoalChoice.set('max');
    view.update();
    expect(view.query('sweep-best')!.getAttribute('data-point')).toBe('3');
    expect(view.query('best-value')!.textContent!.trim()).toBe('summary.peak 3 ± 0 over 2 runs');

    view.query<HTMLButtonElement>('best-runs')!.click();
    view.update();
    expect(view.component.selected()).toEqual([3]);
    view.http.match(() => true).forEach((request) => request.flush(run('x')));
  });

  it('keeps an unfinished sweep unranked even with a chosen goal', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ spec: { ...sweep().spec, metrics: ['loss'] } }));
    view.resultsRequest().flush({
      rows: rows(8).map((row) => ({ ...row, values: { loss: 10 - row.point } })),
    });
    view.update();
    expect(view.component.bestGoal()).toBeNull();
    view.component.bestGoalChoice.set('min');
    view.update();
    expect(view.query('sweep-best')).toBeNull();
    expect(view.query('experiment')?.textContent).toContain('Ranking needs a complete sweep');
  });

  it('offers "Refine around it" where the caller allows it, and says which point', () => {
    const view = render();
    const ended = sweep({ status: 'completed', done: 8, failed: 0 });
    view.sweepRequest().flush(ended);
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();
    expect(view.query('refine-sweep')).toBeNull();

    view.fixture.componentRef.setInput('canRefine', true);
    view.component.bestGoalChoice.set('max');
    view.update();
    const refined: { sweep: Sweep; point: number }[] = [];
    view.component.refine.subscribe(({ sweep, point }) =>
      refined.push({ sweep, point: point.point })
    );
    view.query<HTMLButtonElement>('refine-sweep')!.click();
    expect(refined).toEqual([{ sweep: ended, point: 3 }]);
  });

  it('has nothing to refine when the sweep varied no number', () => {
    const view = render();
    view.fixture.componentRef.setInput('canRefine', true);
    view.sweepRequest().flush(
      sweep({
        status: 'completed',
        done: 8,
        failed: 0,
        spec: { ...sweep().spec, axes: { layout: ['a', 'b'] } },
      })
    );
    view.resultsRequest().flush({
      rows: rows(8).map((row) => ({ ...row, params: { layout: row.point % 2 ? 'b' : 'a' } })),
    });
    view.update();
    view.component.bestGoalChoice.set('max');
    view.update();
    expect(view.query('sweep-best')).not.toBeNull();
    expect(view.query('refine-sweep')).toBeNull();
  });

  it('ranks the parameters by their effect, and charts against one when its bar is clicked', async () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();

    const bars = view.element.querySelectorAll<SVGGElement>(
      'app-sweep-tornado [data-testid="tornado-bar"]'
    );
    expect([...bars].map((b) => b.getAttribute('data-param')).sort()).toEqual(['beta', 'n']);
    expect(view.component.sensitivity()!.metric).toBe('infected');

    document.body.appendChild(view.element);
    const n = [...bars].find((b) => b.getAttribute('data-param') === 'n')!;
    n.dispatchEvent(new MouseEvent('click'));
    view.update();
    expect(view.select('chart-x').value).toBe('n');
    expect(view.select('chart-lines').value).toBe('beta');
    await new Promise((resolve) => setTimeout(resolve));
    expect(document.activeElement?.id).toBe('sweep-chart-title');
  });

  it('downloads the results as CSV, per point or per run', async () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();
    const downloads: string[] = [];
    const created = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation((value) =>
        value instanceof Blob && value.type === 'text/csv' ? 'blob:csv' : 'blob:other'
      );
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      if (this.href === 'blob:csv') downloads.push(this.download);
    });
    try {
      view.query<HTMLButtonElement>('download-points')!.click();
      const request = view.http.expectOne(
        (req) =>
          req.url === '/api/sweeps/sw-1/results' &&
          req.params.get('format') === 'csv' &&
          req.params.get('aggregate') === 'point'
      );
      request.flush(new ArrayBuffer(8));
      await view.fixture.whenStable();
      expect(downloads).toEqual(['sweep-sw-1-points.csv']);

      view.query<HTMLButtonElement>('download-runs')!.click();
      view.http
        .expectOne(
          (req) => req.params.get('format') === 'csv' && req.params.get('aggregate') === 'run'
        )
        .flush(new ArrayBuffer(0));
      await view.fixture.whenStable();
      expect(downloads).toEqual(['sweep-sw-1-points.csv', 'sweep-sw-1-runs.csv']);
    } finally {
      created.mockRestore();
      clicked.mockRestore();
    }
  });

  it("lists a point's runs, and replays one", async () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();

    document.body.appendChild(view.element);
    view.tableRows()[1].querySelector<HTMLButtonElement>('[data-testid="point-runs"]')!.click();
    view.update();
    expect(view.query('point-runs-panel')!.textContent).toContain('Runs of point 1');
    // Focus moves to the list (it is below the table).
    await new Promise((resolve) => setTimeout(resolve));
    expect(document.activeElement?.id).toBe('point-runs-title');
    expect(view.query('point-runs-panel')!.textContent).toContain('beta = 0.1 · n = 200');
    view.http.expectOne('/api/runs/run-1-1').flush(
      run('run-1-1', {
        seed: 1,
        llm: { calls: 3, inputTokens: 30, outputTokens: 15, capped: true },
      })
    );
    view.http
      .expectOne('/api/runs/run-1-2')
      .flush({ message: 'gone' }, { status: 404, statusText: 'Not Found' });
    view.update();

    const items = Array.from(
      view.element.querySelectorAll<HTMLElement>('[data-testid="point-run"]')
    );
    expect(items.map((item) => item.getAttribute('data-run-id'))).toEqual(['run-1-1', 'run-1-2']);
    expect(items[0].textContent).toContain('seed 1');
    expect(items[0].textContent).toContain('infected 13');
    expect(items[0].querySelector('[data-testid="run-llm-count"]')!.textContent).toBe(
      '3 model calls sent'
    );
    expect(items[1].textContent).toContain('Deleted');
    expect(items[0].querySelector('[data-testid="run-llm-capped"]')!.textContent!.trim()).toBe(
      'capped'
    );
    expect(items[1].querySelector('[data-testid="run-llm-count"]')).toBeNull();
    expect(items[1].querySelector('[data-testid="replay-point-run"]')).toBeNull();

    items[0].querySelector<HTMLButtonElement>('[data-testid="replay-point-run"]')!.click();
    view.update();
    expect(view.element.querySelector('[data-testid="replay-dialog"]')).not.toBeNull();
    expect(view.component.replaying()?.id).toBe('run-1-1');
  });

  it('lists the runs of the points under a chart marker', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();
    view.choose('chart-lines', '');
    view.update();

    view.element
      .querySelector('app-sweep-line-chart [data-testid="chart-marker"]')!
      .dispatchEvent(new MouseEvent('click'));
    view.update();
    expect(view.query('point-runs-panel')!.textContent).toContain('Runs of 2 points');
    expect(view.http.match((req) => req.url.startsWith('/api/runs/'))).toHaveLength(4);
  });

  it("shows the caller's copy and its results at once", () => {
    const view = render(true, sweep({ done: 5 }));
    view.resultsRequest().flush({ rows: rows(5) });
    view.update();
    expect(view.query('sweep-counts')!.textContent).toBe('5 of 8');
    expect(view.tableRows()).toHaveLength(4);
    // A failed fetch leaves it as it was.
    view.sweepRequest().flush({ message: 'nope' }, { status: 404, statusText: 'Not Found' });
    view.update();
    expect(view.query('sweep-counts')!.textContent).toBe('5 of 8');
  });

  it("says when the experiment can't be loaded, and tries again", () => {
    const view = render(true, null);
    view.sweepRequest().flush({ message: 'nope' }, { status: 404, statusText: 'Not Found' });
    view.update();
    expect(view.element.querySelector('[role="alert"]')!.textContent).toContain(
      "The experiment couldn't be loaded"
    );
    view.element.querySelector<HTMLButtonElement>('app-load-error button')!.click();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view.update();
    expect(view.element.querySelector('app-load-error')).toBeNull();
    expect(view.query('sweep-counts')).not.toBeNull();
  });

  it('says when the results could not be loaded, and tries again', () => {
    const view = render();
    view.sweepRequest().flush(sweep({ status: 'completed', done: 8, failed: 0 }));
    view
      .resultsRequest()
      .flush({ message: 'down' }, { status: 429, statusText: 'Too Many Requests' });
    view.update();
    const alert = view.element.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("The results couldn't be loaded");
    alert.querySelector('button')!.click();
    view.resultsRequest().flush({ rows: rows(8) });
    view.update();
    expect(view.tableRows()).toHaveLength(4);
  });
});

describe('looksLogSpaced', () => {
  it('tells log-spaced values from evenly spaced ones', () => {
    expect(looksLogSpaced([1, 10, 100, 1000])).toBe(true);
    expect(looksLogSpaced([0.01, 0.1, 1])).toBe(true);
    expect(looksLogSpaced([1, 2, 3, 4])).toBe(false);
    expect(looksLogSpaced([1, 10])).toBe(false);
    expect(looksLogSpaced([0, 1, 10])).toBe(false);
    expect(looksLogSpaced(['a', 'b', 'c'])).toBe(false);
  });

  describe('a search', () => {
    const search = (overrides: Partial<Sweep> = {}) =>
      sweep({
        status: 'completed',
        done: 4,
        total: 4,
        failed: 0,
        spec: {
          axes: { beta: { from: 0, to: 1 } },
          mode: 'search',
          samples: 4,
          goal: { metric: 'infected error', aim: 'lowest' },
          seeds: [3],
          params: { n: 100 },
          steps: 50,
        },
        ...overrides,
      });
    const tries = [0.61234567, 0.2, 0.4, 0.45].map((beta, point): SweepRunRow => ({
      point,
      seed: 3,
      status: 'completed',
      runId: `run-${point}`,
      // Ended early: out of the comparisons over seeds, but the goal's number counts.
      eligibility: 'short',
      params: { beta },
      values: { 'summary.infected error': point, peak: 9 },
    }));
    const results = {
      columns: ['summary.infected error', 'peak'],
      rows: tries,
      goals: [80, null, 1234.567, 7],
    };

    it('shows the best settings, runs them in the player, and lists the best first', () => {
      const view = render(true, search());
      view.fixture.componentRef.setInput('canRefine', true);
      const used: unknown[] = [];
      view.component.use.subscribe((run) => used.push(run));
      view.resultsRequest().flush(results);
      view.sweepRequest().flush(search());
      view.update();

      expect(view.query('search')!.textContent).toContain('Best settings');
      expect(view.query('search')!.textContent).toContain('for the lowest infected error');
      expect(view.query('best-params')!.textContent).toMatch(/beta\s*0\.45\s*infected error\s*7/);
      expect(view.query('experiment')).toBeNull();
      expect(view.query('tornado')).toBeNull();
      expect(view.tableRows().map((row) => row.dataset['point'])).toEqual(['3', '0', '2', '1']);
      expect(
        view.tableRows()[0].querySelector('[data-testid="goal-value"]')!.textContent
      ).toContain('7');
      const headers = Array.from(view.element.querySelectorAll('[data-sort]'));
      expect(headers.map((h) => h.getAttribute('data-sort'))).toEqual([
        'point',
        'param:beta',
        'n',
        'goal',
        'metric:peak',
      ]);
      expect(headers[3].closest('th')!.getAttribute('aria-sort')).toBe('ascending');

      view.query('use-settings')!.click();
      expect(used).toEqual([{ params: { n: 100, beta: 0.45 }, seed: 3, steps: 50, dt: null }]);
      expect(view.element.querySelectorAll('[data-testid="search-try"]')).toHaveLength(3);
    });

    it('waits for the first number, and says when there was none', () => {
      const view = render(true, search({ status: 'running', done: 1 }));
      view.resultsRequest().flush({ ...results, rows: tries.slice(0, 1), goals: [null] });
      view.sweepRequest().flush(search({ status: 'running', done: 1 }));
      view.update();
      expect(view.query('search')!.textContent).toContain('Best settings so far');
      expect(view.query('no-best')!.textContent).toContain('No finished try has given this number');
      expect(view.query('search-chart')).toBeNull();
    });

    it('marks an order by nearness as neither up nor down', () => {
      const near = search();
      near.spec = { ...near.spec, goal: { metric: 'peak', aim: 100 } };
      const view = render(true, near);
      view.resultsRequest().flush(results);
      view.update();
      expect(view.query('sweep-best')!.dataset['point']).toBe('0');
      const header = view.element.querySelector('[data-sort="goal"]')!.closest('th')!;
      expect(header.getAttribute('aria-sort')).toBe('other');
      expect(view.query('search-target')).not.toBeNull();
    });
  });
});
