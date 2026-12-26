import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { ToastService } from '@jagveerllc/platform/ui';
import type { ParamJSON, Run, Sweep } from '@/api/types';
import type { Workspace } from '@jagveerllc/platform/shell';
import { listPage } from '@/api/types.testing';
import { SweepsPanelComponent } from './sweeps-panel.component';

const SCHEMA: ParamJSON[] = [{ name: 'beta', kind: 'number', default: 0.3, min: 0, max: 1 }];

function sweep(overrides: Partial<Sweep> = {}): Sweep {
  return {
    id: 'sw-1',
    simulationId: 'sim-1',
    simulationVersionId: 'v1',
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    origin: 'web',
    status: 'completed',
    codeSha256: 'abc',
    spec: { axes: { beta: [0.1, 0.2] }, mode: 'grid', seeds: 3, kind: 'quick' },
    total: 6,
    done: 6,
    failed: 0,
    createdAtUtc: '2026-11-05T10:00:00Z',
    startedAtUtc: null,
    completedAtUtc: null,
    ...overrides,
  };
}

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    sweepId: null,
    simulationId: 'sim-1',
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
    createdAtUtc: '2026-11-05T09:00:00Z',
    startedAtUtc: null,
    completedAtUtc: null,
    durationSeconds: 5,
    expiresAtUtc: null,
    ...overrides,
  };
}

function render(
  inputs: { schema?: ParamJSON[] | null; source?: string | null } = {},
  workspace: Workspace = testWorkspace(),
  queryParams: Record<string, string> = {}
) {
  TestBed.configureTestingModule({
    imports: [SweepsPanelComponent],
    providers: [
      provideTestChaox({ workspaces: [workspace] }),
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: convertToParamMap(queryParams) } },
      },
    ],
  });
  // The panel keeps the open sweep in the URL.
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(SweepsPanelComponent);
  fixture.componentRef.setInput('simulationId', 'sim-1');
  fixture.componentRef.setInput('schema', inputs.schema === undefined ? SCHEMA : inputs.schema);
  fixture.componentRef.setInput('source', inputs.source ?? null);
  fixture.componentRef.setInput('canEdit', true);
  fixture.componentRef.setInput('versionNumbers', { v1: 2 });
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const update = async () => {
    await answered();
    TestBed.tick();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const query = <T extends HTMLElement = HTMLElement>(testId: string) =>
    element.querySelector<T>(`[data-testid="${testId}"]`);
  const more = () => element.querySelector<HTMLButtonElement>('app-load-more button');
  const list = () =>
    http.expectOne((req) => req.method === 'GET' && req.url === '/api/simulations/sim-1/sweeps');
  const runs = () => http.expectOne((req) => req.url === '/api/simulations/sim-1/runs');
  return {
    fixture,
    component: fixture.componentInstance,
    element,
    http,
    update,
    query,
    more,
    list,
    runs,
    navigate,
  };
}

describe('SweepsPanelComponent', () => {
  it("lists the simulation's sweeps with status, size, progress and date", async () => {
    const view = render();
    view.list().flush(
      listPage([
        sweep({
          id: 'sw-2',
          status: 'running',
          done: 2,
          failed: 1,
          simulationVersionId: null,
          origin: 'mcp',
          createdAtUtc: '2026-11-05T11:00:00Z',
        }),
        sweep(),
      ])
    );
    view.runs().flush(listPage([]));
    await view.update();

    const items = Array.from(
      view.element.querySelectorAll<HTMLElement>('[data-testid="sweep-item"]')
    );
    expect(items.map((i) => i.getAttribute('data-sweep-id'))).toEqual(['sw-2', 'sw-1']);
    expect(items[0].textContent).toContain('Running');
    expect(items[0].textContent).toContain('via MCP');
    expect(items[0].textContent).toContain('unsaved code');
    expect(items[0].textContent).toContain('6 runs: 2 points × 3 seeds · 2/6 done');
    expect(items[0].textContent).toContain('1 without a result');
    expect(items[1].textContent).toContain('Completed');
    // Ended: runs with a result, not runs "done".
    expect(items[1].textContent).toContain('6 runs: 2 points × 3 seeds · 6/6 with a result');
    expect(items[1].textContent).not.toContain('not run');
    expect(items[1].textContent).toContain('v2');
    expect(items[1].textContent).toContain('Nov 5');
  });

  it('says when there are none, and when they could not be loaded', async () => {
    const view = render();
    view.list().flush({ message: 'down' }, { status: 429, statusText: 'Too Many Requests' });
    view.runs().flush(listPage([]));
    await view.update();
    expect(view.element.querySelector('[role="alert"]')!.textContent).toContain(
      "The sweeps couldn't be loaded"
    );

    view.element.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    view.list().flush(listPage([]));
    await view.update();
    expect(view.query('no-sweeps')).not.toBeNull();
  });

  it('opens a sweep, and goes back to the list', async () => {
    const view = render();
    view.list().flush(listPage([sweep()]));
    view.runs().flush(listPage([]));
    await view.update();

    view.query<HTMLButtonElement>('open-sweep')!.click();
    await view.update();
    expect(view.query('sweep-detail')!.getAttribute('data-sweep-id')).toBe('sw-1');
    view.http.expectOne('/api/sweeps/sw-1').flush(sweep());
    view.http.expectOne((req) => req.url === '/api/sweeps/sw-1/results').flush({ rows: [] });

    // The URL names it, and stops naming it back on the list.
    expect(view.navigate).toHaveBeenLastCalledWith(
      [],
      expect.objectContaining({
        queryParams: { sweep: 'sw-1', experiment: null },
        replaceUrl: true,
      })
    );

    view.element.querySelector<HTMLButtonElement>('button.btn-ghost')!.click();
    await view.update();
    expect(view.query('sweep-detail')).toBeNull();
    expect(view.query('sweep-item')).not.toBeNull();
    expect(view.navigate).toHaveBeenLastCalledWith(
      [],
      expect.objectContaining({ queryParams: { sweep: null, experiment: null } })
    );
  });

  it('opens the sweep a link names (?sweep=)', async () => {
    const view = render({}, testWorkspace(), { sweep: 'sw-7' });
    view.list().flush(listPage([sweep()]));
    view.runs().flush(listPage([]));
    view.http.expectOne('/api/sweeps/sw-7').flush(sweep({ id: 'sw-7' }));
    view.http.expectOne((req) => req.url === '/api/sweeps/sw-7/results').flush({ rows: [] });
    await view.update();
    expect(view.query('sweep-detail')!.getAttribute('data-sweep-id')).toBe('sw-7');
    // Already in the URL.
    expect(view.navigate).not.toHaveBeenCalled();
  });

  it('loads older sweeps a page at a time, and keeps them when it checks on running ones', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const view = render();
      const at = (minutes: number) =>
        new Date(Date.UTC(2026, 10, 5) - minutes * 60_000).toISOString();
      const newest = Array.from({ length: 50 }, (_, i) =>
        sweep({ id: `new-${i}`, createdAtUtc: at(i), status: i === 0 ? 'running' : 'completed' })
      );
      const items = () => view.element.querySelectorAll('[data-testid="sweep-item"]').length;
      view.list().flush(listPage(newest, 'c2'));
      view.runs().flush(listPage([]));
      await view.update();
      expect(items()).toBe(50);

      view.more()!.click();
      const next = view.list();
      expect(next.request.params.get('cursor')).toBe('c2');
      next.flush(listPage([sweep({ id: 'old', createdAtUtc: at(90) })]));
      await view.update();
      expect(items()).toBe(51);
      expect(view.more()).toBeNull();

      vi.advanceTimersByTime(3000);
      view.list().flush(
        listPage(
          newest.map((s) => ({ ...s, status: 'completed' })),
          'c2'
        )
      );
      await view.update();
      expect(items()).toBe(51);
      expect(view.more()).toBeNull();
      expect(view.element.querySelectorAll('[data-status="running"]')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes a sweep after asking', async () => {
    const view = render();
    const toast = vi.spyOn(TestBed.inject(ToastService), 'success');
    view.list().flush(listPage([sweep({ status: 'running', done: 1 })]));
    view.runs().flush(listPage([]));
    await view.update();

    view.query<HTMLButtonElement>('delete-sweep')!.click();
    await view.update();
    expect(view.element.textContent).toContain(
      "Its 6 runs and their recordings are deleted with it, after the ones still going are canceled. This can't be undone."
    );
    view.query<HTMLButtonElement>('confirm')!.click();
    view.http
      .expectOne({ method: 'DELETE', url: '/api/sweeps/sw-1' })
      .flush(null, { status: 204, statusText: 'No Content' });
    await view.update();

    expect(view.query('sweep-item')).toBeNull();
    expect(toast).toHaveBeenCalledWith('Sweep deleted.');
  });

  it('starts a sweep of unsaved code with its spec, then opens it', async () => {
    const view = render({ source: 'x = 1\n' });
    view.list().flush(listPage([]));
    view.runs().flush(listPage([run({ durationSeconds: 5 })]));
    await view.update();

    view.query<HTMLButtonElement>('new-sweep')!.click();
    await view.update();
    expect(view.query('sweep-form')).not.toBeNull();
    // The estimate comes from the last run.
    expect(view.query('cpu-estimate')!.textContent).toContain(
      'from the last run (5 s for 100 steps)'
    );

    void view.component.start({
      axes: { beta: [0.1, 0.2] },
      mode: 'grid',
      seeds: 3,
      kind: 'quick',
    });
    const request = view.http.expectOne({ method: 'POST', url: '/api/simulations/sim-1/sweeps' });
    expect(request.request.body).toEqual({
      axes: { beta: [0.1, 0.2] },
      mode: 'grid',
      seeds: 3,
      kind: 'quick',
      source: 'x = 1\n',
    });
    request.flush(sweep({ id: 'sw-9', status: 'queued', done: 0 }));
    await view.update();

    expect(view.query('sweep-detail')!.getAttribute('data-sweep-id')).toBe('sw-9');
    view.http.expectOne('/api/sweeps/sw-9');
    view.http.expectOne((req) => req.url === '/api/sweeps/sw-9/results');
  });

  it('refines around the best point: a form zoomed in on it, and back to the sweep', async () => {
    const view = render();
    const ended = sweep({
      spec: { ...sweep().spec, metrics: ['infected'], seeds: 1 },
      total: 2,
      done: 2,
    });
    view.list().flush(listPage([ended]));
    view.runs().flush(listPage([]));
    await view.update();
    view.query<HTMLButtonElement>('open-sweep')!.click();
    await view.update();
    view.http.expectOne('/api/sweeps/sw-1').flush(ended);
    view.http
      .expectOne((req) => req.url === '/api/sweeps/sw-1/results')
      .flush({
        rows: [0.1, 0.2].map((beta, point) => ({
          point,
          seed: 1,
          eligibility: 'common',
          status: 'completed',
          runId: `run-${point}`,
          params: { beta },
          values: { infected: 10 * beta },
        })),
      });
    await view.update();

    const goal = view.query<HTMLSelectElement>('best-goal')!;
    goal.value = goal.options[2].value;
    goal.dispatchEvent(new Event('change'));
    await view.update();
    view.query<HTMLButtonElement>('refine-sweep')!.click();
    await view.update();
    expect(view.query('new-sweep-title')!.textContent).toContain('Refine around point 1');
    expect(view.query('refine-hint')).not.toBeNull();
    // beta = 0.2 was the top of [0.1, 0.2]: the range reaches a step past it.
    const from = view.element.querySelector<HTMLInputElement>('#sweep-beta-from')!;
    const to = view.element.querySelector<HTMLInputElement>('#sweep-beta-to')!;
    expect([from.value, to.value]).toEqual(['0.1', '0.3']);
    expect(view.query('axis-preview')!.textContent).toContain('0.1, 0.15, 0.2, 0.25, 0.3');
    expect(view.navigate).toHaveBeenLastCalledWith(
      [],
      expect.objectContaining({ queryParams: { sweep: null, experiment: null } })
    );

    view.element.querySelector<HTMLButtonElement>('button.btn-ghost')!.click();
    await view.update();
    expect(view.query('sweep-detail')!.getAttribute('data-sweep-id')).toBe('sw-1');
    expect(view.navigate).toHaveBeenLastCalledWith(
      [],
      expect.objectContaining({ queryParams: { sweep: 'sw-1', experiment: null } })
    );
    view.http.match(() => true);
  });

  it("explains instead of refining without the workspace's cloud feature", async () => {
    const view = render(
      {},
      testWorkspace({ entitlements: { tier: 'free', features: [], limits: {}, included: true } })
    );
    const info = vi.spyOn(TestBed.inject(ToastService), 'info');
    view.list().flush(listPage([sweep()]));
    view.runs().flush(listPage([]));
    await view.update();
    view.component.refine({
      sweep: sweep(),
      point: { point: 1, params: { beta: 0.2 }, runs: [], n: 1, failed: 0, stats: {} },
    });
    await view.update();
    expect(view.query('sweep-form')).toBeNull();
    expect(info).toHaveBeenCalled();
  });

  it('keeps the form when the server refuses the sweep', async () => {
    const view = render();
    view.list().flush(listPage([]));
    view.runs().flush(listPage([]));
    view.component.newSweep();
    await view.update();

    const starting = view.component.start({ axes: { beta: [0.1] }, mode: 'grid', seeds: 1 });
    view.http
      .expectOne({ method: 'POST', url: '/api/simulations/sim-1/sweeps' })
      .flush(
        { type: 'limit-reached', limit: 'max_sweep_runs' },
        { status: 402, statusText: 'Payment Required' }
      );
    await starting;
    await view.update();
    expect(view.query('sweep-form')).not.toBeNull();
    expect(view.component.starting()).toBe(false);
  });

  it("explains instead of opening the form without the workspace's cloud feature", async () => {
    const view = render(
      {},
      testWorkspace({ entitlements: { tier: 'free', features: [], limits: {}, included: true } })
    );
    const info = vi.spyOn(TestBed.inject(ToastService), 'info');
    view.list().flush(listPage([sweep()]));
    view.runs().flush(listPage([]));
    await view.update();

    expect(view.query('new-sweep')!.getAttribute('aria-disabled')).toBe('true');
    view.query<HTMLButtonElement>('new-sweep')!.click();
    await view.update();
    expect(view.query('sweep-form')).toBeNull();
    expect(info).toHaveBeenCalledWith(
      "Server runs aren't included in this workspace's plan. You can still run simulations in your browser.",
      6000
    );
    // Earlier sweeps stay readable.
    expect(view.query('sweep-item')).not.toBeNull();
  });

  it("asks for a run first when the code's parameters aren't known, and says when there are none", async () => {
    const unknown = render({ schema: null });
    unknown.list().flush(listPage([]));
    unknown.runs().flush(listPage([]));
    unknown.component.newSweep();
    await unknown.update();
    expect(unknown.query('params-unknown')).not.toBeNull();
    expect(unknown.query('sweep-form')).toBeNull();
  });

  it('says there is nothing to sweep without parameters', async () => {
    const view = render({ schema: [] });
    view.list().flush(listPage([]));
    view.runs().flush(listPage([]));
    view.component.newSweep();
    await view.update();
    expect(view.query('no-params')).not.toBeNull();
  });

  it('polls the list while a sweep runs', async () => {
    vi.useFakeTimers();
    try {
      const view = render();
      view.list().flush(listPage([sweep({ status: 'running', done: 1 })]));
      view.runs().flush(listPage([]));
      await answered();
      vi.advanceTimersByTime(3000);
      view.list().flush(listPage([sweep({ status: 'completed' })]));
      await answered();
      vi.advanceTimersByTime(9000);
      view.http.expectNone((req) => req.url === '/api/simulations/sim-1/sweeps');
      expect(view.component.sweeps()[0].status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });
});
