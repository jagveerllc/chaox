import { answered, provideTestChaox } from '@/core/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ToastService } from '@jagveerllc/platform/ui';
import type { Run } from '@/api/types';
import { listPage } from '@/api/types.testing';
import { EndNotices } from './end-notices';
import { RunsPanelComponent } from './runs-panel.component';
import { PLAYER_MODULE, type PlayerModule } from './run-export';
import { forEachMetricRow, readRunJson } from '@chaox/player';

const manifest = JSON.stringify({
  format: 'chaox-run/1',
  steps_completed: 1,
  metrics: { file: 'metrics.csv', rows: 2 },
});
const settle = () => new Promise((resolve) => setTimeout(resolve));

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    sweepId: null,
    simulationId: 'sim-1',
    simulationVersionId: 'v1',
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    kind: 'batch',
    origin: 'web',
    status: 'completed',
    codeSha256: 'abc',
    params: {},
    seed: 5,
    steps: 600,
    dt: 0.1,
    recordEvery: 1,
    resources: { cpuMillicores: 2000, memoryMb: 4096, timeLimitSeconds: 600 },
    stepsCompleted: 600,
    summary: { mean_speed: 1.234567, alive: 12 },
    error: null,
    runtimeVersion: '0.3.0',
    hasRecording: true,
    createdAtUtc: '2026-11-02T10:00:00Z',
    startedAtUtc: '2026-11-02T10:00:01Z',
    completedAtUtc: '2026-11-02T10:01:15Z',
    durationSeconds: 74,
    expiresAtUtc: null,
    ...overrides,
  };
}

function render(canEdit = true) {
  TestBed.configureTestingModule({
    imports: [RunsPanelComponent],
    providers: [
      provideTestChaox(),
      { provide: EndNotices, useValue: { ids: signal(null), ensureLoaded: () => undefined } },
      {
        provide: PLAYER_MODULE,
        useValue: () =>
          Promise.resolve({ forEachMetricRow, readRunJson } as unknown as PlayerModule),
      },
    ],
  });
  const fixture = TestBed.createComponent(RunsPanelComponent);
  fixture.componentRef.setInput('simulationId', 'sim-1');
  fixture.componentRef.setInput('canEdit', canEdit);
  fixture.componentRef.setInput('versionNumbers', { v1: 3 });
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const update = async () => {
    await answered();
    TestBed.tick();
    fixture.detectChanges();
  };
  const rows = () => Array.from(element.querySelectorAll<HTMLElement>('[data-testid="run-item"]'));
  const button = (row: HTMLElement, testId: string) =>
    row.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
  const more = () => element.querySelector<HTMLButtonElement>('app-load-more button');
  return {
    fixture,
    component: fixture.componentInstance,
    element,
    http,
    update,
    rows,
    button,
    more,
  };
}

describe('RunsPanelComponent', () => {
  it('labels only verified, stand-alone server runs of public releases as public', async () => {
    const { fixture, component, http, rows, update } = render();
    const sim = {
      id: 'sim-1',
      isPublic: true,
      versions: [
        { id: 'v1', isPublished: true },
        { id: 'v2', isPublished: false },
      ],
    };
    fixture.componentRef.setInput('simulation', sim);
    const verified = run({ publicationVerified: true });
    const browser = run({ id: 'other', kind: 'browser' });
    http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([verified, browser]));
    await update();
    expect(
      rows().map((row) => row.querySelector('[data-testid="run-audience"]')?.textContent?.trim())
    ).toEqual(['Public', 'Workspace only']);
    expect(component.isPublicRun({ ...verified, sweepId: 'sw' })).toBe(false);
    expect(component.isPublicRun({ ...verified, simulationVersionId: 'v2' })).toBe(false);
    expect(component.isPublicRun({ ...verified, kind: 'browser' })).toBe(false);
    expect(component.isPublicRun(run())).toBe(false);
    const toast = vi.spyOn(TestBed.inject(ToastService), 'success');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    rows()[1]!.querySelector<HTMLButtonElement>('[data-testid="copy-run-link"]')!.click();
    await settle();
    expect(toast).toHaveBeenCalledWith('Link copied. Only workspace members can open this run.');
    fixture.componentRef.setInput('simulation', { ...sim, isPublic: false });
    await update();
    expect(component.isPublicRun(verified)).toBe(false);
  });

  it("lists the simulation's runs with status, summary and duration", async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(
        listPage([
          run(),
          run({
            id: 'run-2',
            kind: 'browser',
            simulationVersionId: null,
            resources: null,
            status: 'time_limit',
            stepsCompleted: 300,
            summary: null,
          }),
        ])
      );
    await view.update();

    const [first, second] = view.rows();
    expect(first.textContent).toContain('Completed');
    expect(first.textContent).toContain('Batch');
    expect(first.textContent).toContain('v3');
    expect(first.textContent).toContain('600 of 600 steps · 1 min 14 s · seed 5 · 2 CPU · 4096 MB');
    expect(first.querySelector('[data-testid="run-summary"]')?.textContent).toContain('mean_speed');
    expect(first.querySelector('[data-testid="run-summary"]')?.textContent).toContain('1.235');
    expect(second.textContent).toContain('Time limit');
    expect(second.textContent).toContain('Browser');
    expect(second.textContent).toContain('unsaved code');
  });

  it('compares two to six ended runs with recordings, oldest first', async () => {
    const view = render(false);
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(
        listPage([
          run({
            id: 'new',
            createdAtUtc: '2026-11-03T10:00:00Z',
            seed: 2,
            params: { rate: 0.4, n: 5 },
          }),
          run({
            id: 'old',
            createdAtUtc: '2026-11-02T10:00:00Z',
            seed: 1,
            params: { rate: 0.2, n: 5 },
            stepsCompleted: 273,
          }),
          run({ id: 'going', status: 'running', hasRecording: false }),
        ])
      );
    await view.update();

    const boxes = () =>
      Array.from(view.element.querySelectorAll<HTMLInputElement>('[data-testid="select-run"]'));
    const compare = () =>
      view.element.querySelector<HTMLButtonElement>('[data-testid="compare-runs"]')!;
    expect(boxes().length).toBe(2);
    expect(compare().disabled).toBe(true);
    boxes().forEach((box) => box.click());
    await view.update();
    expect(compare().disabled).toBe(false);
    compare().click();
    await view.update();

    const dialog = view.element.querySelector('[data-testid="compare-dialog"]')!;
    expect(dialog.querySelector('[data-testid="compare-legend"]')!.textContent).toContain('seed 1');
    const params = dialog.querySelector('[data-testid="param-table"]')!;
    const cells = (row: Element | null) =>
      Array.from(row!.querySelectorAll('th, td'))
        .map((cell) => cell.textContent!.trim())
        .join(' ');
    expect(cells(params.querySelector('[data-param="rate"]'))).toBe('rate 0.2 0.4');
    expect(cells(params.querySelector('[data-param="seed"]'))).toBe('seed 1 2');
    expect(dialog.querySelector('[data-testid="shared-params"]')!.textContent).toContain('n = 5');

    // A is the oldest run.
    await settle();
    for (const id of ['old', 'new'])
      view.http.expectOne('/api/runs/' + id + '/files/run.json').flush(manifest);
    await settle();
    view.http
      .expectOne('/api/runs/old/files/metrics.csv')
      .flush('step,t,name,value\n0,0,x,1\n1,1,x,2\n');
    view.http
      .expectOne('/api/runs/new/files/metrics.csv')
      .flush('step,t,name,value\n0,0,x,1\n1,1,x,5\n');
    await settle();
    await settle();
    await view.update();

    const final = dialog.querySelector('[data-testid="final-table"]')!;
    expect(cells(final.querySelector('[data-metric="x"]'))).toBe('x 2 5');
    expect(final.querySelector('[data-metric="summary.mean_speed"]')).not.toBeNull();
    expect(dialog.querySelector('[data-testid="unequal-steps"]')!.textContent).toContain(
      'A 273, B 600'
    );
    expect(dialog.querySelectorAll('[data-testid="compare-chart"]').length).toBe(1);
    expect(
      dialog.querySelectorAll('[data-testid="compare-chart"] path[style*="stroke"]').length
    ).toBe(2);

    (dialog.querySelector('[data-testid="close-dialog"]') as HTMLButtonElement).click();
    await view.update();
    expect(view.element.querySelector('[data-testid="compare-dialog"]')).toBeNull();
  });

  it('does not use an incomplete recording as a final comparison value', async () => {
    const view = render(false);
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage(['short', 'partial', 'empty'].map((id) => run({ id, summary: null }))));
    await view.update();
    view.element
      .querySelectorAll<HTMLInputElement>('[data-testid="select-run"]')
      .forEach((box) => box.click());
    await view.update();
    view.element.querySelector<HTMLButtonElement>('[data-testid="compare-runs"]')!.click();
    await view.update();
    await settle();
    for (const id of ['short', 'partial'])
      view.http.expectOne('/api/runs/' + id + '/files/run.json').flush(manifest);
    view.http.expectOne('/api/runs/empty/files/run.json').flush('{"format":"chaox-run/1"}');
    await settle();
    view.http.expectOne('/api/runs/short/files/metrics.csv').flush('step,t,name,value\n0,0,x,26\n');
    view.http
      .expectOne('/api/runs/partial/files/metrics.csv')
      .flush('step,t,name,value\n0,0,x,1\n1,1,x,33');
    await settle();
    await view.update();
    const dialog = view.element.querySelector('[data-testid="compare-dialog"]')!;
    expect(dialog.querySelectorAll('[role=alert]')).toHaveLength(2);
    expect(dialog.querySelector('[data-metric="x"]')).toBeNull();
    view.http.expectNone('/api/runs/empty/files/metrics.csv');
  });

  it('marks the runs agents started', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(
        listPage([run({ origin: 'mcp' }), run({ id: 'run-2', origin: 'ai' }), run({ id: 'run-3' })])
      );
    await view.update();

    const origins = view.rows().map((row) => row.querySelector('[data-testid="run-origin"]'));
    expect(origins[0]!.textContent).toContain('via MCP');
    expect(origins[0]!.getAttribute('title')).toBe('Started by an agent over MCP');
    expect(origins[1]!.textContent).toContain('via AI');
    expect(origins[2]).toBeNull();
  });

  it('says how many model calls a run made, when it made some', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(
        listPage([
          run({ llm: { calls: 1240, inputTokens: 52100, outputTokens: 9600, capped: true } }),
          run({ id: 'run-2', llm: null }),
        ])
      );
    await view.update();

    const capped = view.rows().map((row) => row.querySelector('[data-testid="run-llm-capped"]'));
    expect(capped[0]!.textContent!.trim()).toBe('capped');
    expect(capped[0]!.getAttribute('title')).toContain('reached its cap on model calls or tokens');
    expect(capped[1]).toBeNull();

    const calls = view.rows().map((row) => row.querySelector('[data-testid="run-llm-count"]'));
    expect(calls[0]!.textContent!.trim()).toBe('1,240 model calls sent');
    expect(calls[0]!.getAttribute('title')).toBe(
      "Model calls sent from cx.llm and cx.llm_batch: 52,100 tokens in, 9,600 out. Calls past the run's cap aren't sent; the replay counts every call made."
    );
    expect(calls[1]).toBeNull();
  });

  it('says so when there are no runs', async () => {
    const view = render();
    view.http.expectOne((req) => req.url === '/api/simulations/sim-1/runs').flush(listPage([]));
    await view.update();
    expect(view.element.querySelector('[data-testid="no-runs"]')).not.toBeNull();
  });

  it('offers replay for runs with a recording, and passes it on', async () => {
    const view = render();
    const replayed: Run[] = [];
    view.component.replay.subscribe((r) => replayed.push(r));
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run(), run({ id: 'run-2', status: 'error', hasRecording: false })]));
    await view.update();

    const [withRecording, without] = view.rows();
    view.button(withRecording, 'replay-run')!.click();
    expect(replayed.map((r) => r.id)).toEqual(['run-1']);
    expect(view.button(without, 'replay-run')).toBeNull();
  });

  it('offers the Export menu for runs with a recording', async () => {
    const view = render(false);
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run(), run({ id: 'run-2', status: 'error', hasRecording: false })]));
    await view.update();

    const [withRecording, without] = view.rows();
    view.button(withRecording, 'export-run')!.click();
    await view.update();
    expect(withRecording.querySelector('[data-testid="export-menu"]')).not.toBeNull();
    expect(view.button(without, 'export-run')).toBeNull();
  });

  it("shows a failed run's error, and goes to its line", async () => {
    const view = render();
    const lines: number[] = [];
    view.component.goToLine.subscribe((line) => lines.push(line));
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(
        listPage([
          run({
            status: 'failed',
            error: { phase: 'setup', message: 'KeyError: x', line: 7, step: null },
          }),
        ])
      );
    await view.update();

    expect(view.rows()[0].textContent).toContain('Failed in setup(), line 7: KeyError: x');
    view.rows()[0].querySelector<HTMLButtonElement>('button.link')!.click();
    expect(lines).toEqual([7]);
  });

  it('cancels a run that has not ended, and shows how it ended', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run({ status: 'running', stepsCompleted: 10 })]));
    await view.update();
    expect(view.button(view.rows()[0], 'delete-run')).toBeNull();

    view.button(view.rows()[0], 'cancel-run')!.click();
    view.http
      .expectOne({ method: 'POST', url: '/api/runs/run-1/cancel' })
      .flush(run({ status: 'canceled', stepsCompleted: 12 }));
    await settle();
    await view.update();

    expect(view.rows()[0].getAttribute('data-status')).toBe('canceled');
    expect(view.button(view.rows()[0], 'cancel-run')).toBeNull();
  });

  it('deletes an ended run after asking', async () => {
    const view = render();
    const success = vi.spyOn(TestBed.inject(ToastService), 'success');
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run()]));
    await view.update();

    view.button(view.rows()[0], 'delete-run')!.click();
    await view.update();
    expect(view.element.textContent).toContain('Delete this run?');
    view.element.querySelector<HTMLButtonElement>('[data-testid="confirm"]')!.click();
    view.http
      .expectOne({ method: 'DELETE', url: '/api/runs/run-1' })
      .flush(null, { status: 204, statusText: 'No Content' });
    await settle();
    await view.update();

    expect(view.rows()).toHaveLength(0);
    expect(success).toHaveBeenCalledWith('Run deleted.');
  });

  it('keeps a run whose delete the server refused', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run()]));
    await view.update();

    const deleting = view.component.confirmDelete(view.component.runs()[0]);
    view.http
      .expectOne({ method: 'DELETE', url: '/api/runs/run-1' })
      .flush(
        { title: 'Service Unavailable', code: 'RunUsageNotSettled' },
        { status: 429, statusText: 'Too Many Requests' }
      );
    await deleting;
    await view.update();

    expect(view.rows()).toHaveLength(1);
  });

  it('removes a deleted run', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run(), run({ id: 'run-2' })]));
    await view.update();

    const deleting = view.component.confirmDelete(view.component.runs()[0]);
    view.http
      .expectOne({ method: 'DELETE', url: '/api/runs/run-1' })
      .flush(null, { status: 204, statusText: 'No Content' });
    await deleting;
    await view.update();

    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['run-2']);
  });

  it('offers no cancel or delete to readers', async () => {
    const view = render(false);
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run(), run({ id: 'run-2', status: 'queued' })]));
    await view.update();

    for (const row of view.rows()) {
      expect(view.button(row, 'cancel-run')).toBeNull();
      expect(view.button(row, 'delete-run')).toBeNull();
    }
  });

  it('checks on runs that have not ended until they do', async () => {
    vi.useFakeTimers();
    try {
      const view = render();
      view.http
        .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
        .flush(listPage([run({ status: 'queued' })]));
      await view.update();
      vi.advanceTimersByTime(3000);
      view.http
        .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
        .flush(listPage([run({ status: 'completed' })]));
      await view.update();
      vi.advanceTimersByTime(9000);

      view.http.expectNone((req) => req.url === '/api/simulations/sim-1/runs');
      expect(view.component.runs()[0].status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts over, paging included, for another simulation', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run()], 'c2'));
    await view.update();
    expect(view.more()).not.toBeNull();

    view.fixture.componentRef.setInput('simulationId', 'sim-2');
    await view.update();
    expect(view.rows()).toHaveLength(0);
    // Its first page fails: nothing of the other simulation's paging is left to offer.
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-2/runs')
      .flush({ title: 'Unavailable' }, { status: 429, statusText: 'Too Many Requests' });
    await view.update();
    expect(view.more()).toBeNull();
    expect(view.element.querySelector('[role="alert"]')?.textContent).toContain(
      "The runs couldn't be loaded."
    );
  });

  it('ignores a cancel that answers after the switch to another simulation', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run({ id: 'sim-1-run', status: 'running' })]));
    await view.update();
    view.button(view.rows()[0], 'cancel-run')!.click();
    const cancel = view.http.expectOne({ method: 'POST', url: '/api/runs/sim-1-run/cancel' });

    view.fixture.componentRef.setInput('simulationId', 'sim-2');
    await view.update();
    const other = view.http.expectOne((req) => req.url === '/api/simulations/sim-2/runs');
    cancel.flush(run({ id: 'sim-1-run', status: 'canceled' }));
    await settle();
    other.flush(listPage([run({ id: 'sim-2-run', simulationId: 'sim-2' })]));
    await view.update();

    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['sim-2-run']);
  });

  it("shows a run's name and note, and lets editors name it", async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(
        listPage([
          run({ name: 'Baseline, 30 agents', note: 'Slow start.\nSettles by step 400.' }),
          run({ id: 'run-2' }),
        ])
      );
    await view.update();

    const [named, unnamed] = view.rows();
    expect(named.querySelector('[data-testid="run-name"]')?.textContent?.trim()).toBe(
      'Baseline, 30 agents'
    );
    expect(named.querySelector('[data-testid="run-note"]')?.textContent).toContain(
      'Settles by step 400.'
    );
    expect(view.button(named, 'name-run')?.textContent?.trim()).toBe('Rename');
    expect(unnamed.querySelector('[data-testid="run-name"]')).toBeNull();
    expect(unnamed.querySelector('[data-testid="select-run"]')?.getAttribute('aria-label')).toMatch(
      /^Compare Run of /
    );

    view.button(unnamed, 'name-run')!.click();
    await view.update();
    const dialog = view.element.querySelector<HTMLElement>('[data-testid="run-name-dialog"]')!;
    const name = dialog.querySelector<HTMLInputElement>('[data-testid="run-name-input"]')!;
    const note = dialog.querySelector<HTMLTextAreaElement>('[data-testid="run-note-input"]')!;
    name.value = '  Tuned\tcohesion ';
    name.dispatchEvent(new Event('input'));
    note.value = '  ';
    note.dispatchEvent(new Event('input'));
    view.button(dialog, 'run-name-save')!.click();

    const patch = view.http.expectOne({ method: 'PATCH', url: '/api/runs/run-2' });
    expect(patch.request.body).toEqual({ name: 'Tuned cohesion', note: null });
    patch.flush(run({ id: 'run-2', name: 'Tuned cohesion' }));
    await settle();
    await view.update();

    expect(view.element.querySelector('[data-testid="run-name-dialog"]')).toBeNull();
    expect(view.rows()[1].querySelector('[data-testid="run-name"]')?.textContent?.trim()).toBe(
      'Tuned cohesion'
    );
  });

  it('offers naming only to editors', async () => {
    const view = render(false);
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run({ name: 'Baseline' })]));
    await view.update();
    expect(view.rows()[0].querySelector('[data-testid="run-name"]')).not.toBeNull();
    expect(view.button(view.rows()[0], 'name-run')).toBeNull();
  });

  it('filters by status, where runs come from and a search, on the server', async () => {
    vi.useFakeTimers();
    try {
      const view = render();
      const loaded: number[] = [];
      view.component.loaded.subscribe((page) => loaded.push(page.length));
      view.http
        .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
        .flush(listPage([run(), run({ id: 'run-2', status: 'failed' })]));
      await view.update();
      expect(loaded).toEqual([2]);

      const filters = view.element.querySelector<HTMLElement>('[data-testid="run-filters"]')!;
      const status = filters.querySelector<HTMLSelectElement>('[data-testid="run-status-filter"]')!;
      status.value = 'failed';
      status.dispatchEvent(new Event('change'));
      await view.update();
      let req = view.http.expectOne((r) => r.url === '/api/simulations/sim-1/runs');
      expect(req.request.params.get('status')).toBe('failed,error');
      expect(req.request.params.has('q')).toBe(false);
      req.flush(listPage([run({ id: 'run-2', status: 'failed' })]));
      await view.update();
      expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['run-2']);

      const source = filters.querySelector<HTMLSelectElement>('[data-testid="run-source-filter"]')!;
      source.value = 'server';
      source.dispatchEvent(new Event('change'));
      await view.update();
      req = view.http.expectOne((r) => r.url === '/api/simulations/sim-1/runs');
      expect(req.request.params.get('kind')).toBe('quick,batch');
      expect(req.request.params.get('origin')).toBe('web');
      req.flush(listPage([run({ id: 'run-2', status: 'failed' })]));

      // The search waits for typing to stop.
      const search = filters.querySelector<HTMLInputElement>('[data-testid="run-search"]')!;
      search.value = 'bas';
      search.dispatchEvent(new Event('input'));
      vi.advanceTimersByTime(100);
      search.value = 'base';
      search.dispatchEvent(new Event('input'));
      await view.update();
      view.http.expectNone((r) => r.url === '/api/simulations/sim-1/runs');
      vi.advanceTimersByTime(300);
      await view.update();
      req = view.http.expectOne((r) => r.url === '/api/simulations/sim-1/runs');
      expect(req.request.params.get('q')).toBe('base');
      req.flush(listPage([]));
      await view.update();

      expect(view.element.querySelector('[data-testid="no-runs"]')?.textContent).toContain(
        'No runs match these filters.'
      );
      // Filtered lists aren't "the newest page".
      expect(loaded).toEqual([2]);

      view.button(view.element, 'clear-run-filters')!.click();
      await view.update();
      req = view.http.expectOne((r) => r.url === '/api/simulations/sim-1/runs');
      expect(req.request.params.keys().sort()).toEqual([]);
      req.flush(listPage([run()]));
      await view.update();
      expect(search.value).toBe('');
      expect(view.rows()).toHaveLength(1);
      expect(loaded).toEqual([2, 1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows every run again when one started here is hidden by the filters', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run()]));
    await view.update();
    view.component.filters.status.set('failed');
    await view.update();
    view.http.expectOne((req) => req.url === '/api/simulations/sim-1/runs').flush(listPage([]));

    view.component.upsert(
      run({ id: 'run-new', status: 'running', createdAtUtc: '2026-11-02T11:00:00Z' })
    );
    await view.update();
    expect(view.component.filters.active()).toBe(false);
    const req = view.http.expectOne((r) => r.url === '/api/simulations/sim-1/runs');
    expect(req.request.params.has('status')).toBe(false);
    req.flush(
      listPage([
        run({ id: 'run-new', status: 'running', createdAtUtc: '2026-11-02T11:00:00Z' }),
        run(),
      ])
    );
    await view.update();
    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['run-new', 'run-1']);
  });

  it('learns how a running run ended when it leaves a filtered list', async () => {
    vi.useFakeTimers();
    try {
      const view = render();
      const ended: string[] = [];
      view.component.ended.subscribe((r) => ended.push(r.id));
      view.http
        .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
        .flush(listPage([run()]));
      view.component.filters.status.set('running');
      await view.update();
      view.http
        .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
        .flush(listPage([run({ id: 'watched', status: 'running' })]));
      await view.update();

      vi.advanceTimersByTime(3000);
      view.http.expectOne((req) => req.url === '/api/simulations/sim-1/runs').flush(listPage([]));
      await view.update();
      view.http
        .expectOne({ method: 'GET', url: '/api/runs/watched' })
        .flush(run({ id: 'watched' }));
      await view.update();
      expect(view.rows()).toHaveLength(0);
      expect(ended).toEqual(['watched']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts another simulation without filters', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run()]));
    view.component.filters.status.set('failed');
    await view.update();
    view.http.expectOne((req) => req.url === '/api/simulations/sim-1/runs').flush(listPage([]));

    view.fixture.componentRef.setInput('simulationId', 'sim-2');
    await view.update();
    const req = view.http.expectOne((r) => r.url === '/api/simulations/sim-2/runs');
    expect(req.request.params.has('status')).toBe(false);
    req.flush(listPage([]));
    view.http.verify();
  });

  it('adds a run that was just started, newest first', async () => {
    const view = render();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run()]));

    view.component.upsert(
      run({ id: 'run-new', createdAtUtc: '2026-11-02T11:00:00Z', status: 'running' })
    );
    await view.update();

    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['run-new', 'run-1']);
  });

  it('loads older runs a page at a time, with the same filters', async () => {
    const view = render();
    view.http.expectOne((req) => req.url === '/api/simulations/sim-1/runs').flush(listPage([]));
    view.component.filters.status.set('failed');
    await view.update();
    view.http
      .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
      .flush(listPage([run({ status: 'failed' })], 'c2'));
    await view.update();

    view.more()!.click();
    const next = view.http.expectOne((req) => req.url === '/api/simulations/sim-1/runs');
    expect(next.request.params.get('cursor')).toBe('c2');
    expect(next.request.params.get('status')).toBe('failed,error');
    next.flush(listPage([run({ id: 'old', status: 'failed' })]));
    await view.update();

    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['run-1', 'old']);
    expect(view.more()).toBeNull();
  });

  it('says when a run it watched completes, and when a run arrives completed', async () => {
    vi.useFakeTimers();
    try {
      const view = render();
      const ended: string[] = [];
      view.component.ended.subscribe((r) => ended.push(r.id));
      view.http
        .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
        .flush(listPage([run({ id: 'old' }), run({ id: 'watched', status: 'running' })]));
      await view.update();
      expect(ended).toEqual([]);

      vi.advanceTimersByTime(3000);
      view.http
        .expectOne((req) => req.url === '/api/simulations/sim-1/runs')
        .flush(listPage([run({ id: 'old' }), run({ id: 'watched' })]));
      await view.update();
      expect(ended).toEqual(['watched']);

      view.component.upsert(run({ id: 'quick' }));
      view.component.upsert(run({ id: 'quick' }));
      view.component.upsert(run({ id: 'failed', status: 'failed' }));
      view.component.upsert(run({ id: 'unrecorded', hasRecording: false }));
      expect(ended).toEqual(['watched', 'quick']);
    } finally {
      vi.useRealTimers();
    }
  });
});
