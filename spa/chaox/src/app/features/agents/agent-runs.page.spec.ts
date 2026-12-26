import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { Router } from '@angular/router';
import { ToastService } from '@jagveerllc/platform/ui';
import { WorkspaceService } from '@/core/workspace.service';
import type { Run } from '@/api/types';
import type { WorkspaceRole } from '@jagveerllc/platform/shell';
import { AgentRunsPageComponent } from './agent-runs.page';
import { suggestedName } from './save-run-dialog.component';
import { EndNotices } from '@/features/simulations/end-notices';
import { formatDate } from '@jagveerllc/platform/i18n';
import { listPage } from '@/api/types.testing';

const settle = () => new Promise((resolve) => setTimeout(resolve));
// Uint8Array.from: a buffer of this realm (the HTTP testing backend checks instanceof ArrayBuffer).
const bytes = (text: string) => Uint8Array.from(new TextEncoder().encode(text)).buffer;

const SOURCE = `"""Predator and prey.

Lotka-Volterra on a grid.
"""
import chaox as cx
`;

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    simulationId: null,
    simulationVersionId: null,
    sweepId: null,
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    kind: 'quick',
    origin: 'mcp',
    status: 'completed',
    codeSha256: 'abc',
    params: {},
    seed: 7,
    steps: 200,
    dt: 1,
    recordEvery: 1,
    resources: { cpuMillicores: 1000, memoryMb: 1024, timeLimitSeconds: 60 },
    stepsCompleted: 200,
    summary: { prey: 41 },
    error: null,
    runtimeVersion: '0.3.0',
    hasRecording: true,
    createdAtUtc: '2026-11-04T10:00:00Z',
    startedAtUtc: '2026-11-04T10:00:01Z',
    completedAtUtc: '2026-11-04T10:00:03Z',
    durationSeconds: 2,
    expiresAtUtc: null,
    ...overrides,
  };
}

const isList = (url: string) => url === '/api/workspaces/acme/runs';

function render(role: WorkspaceRole = 'Member', twoWorkspaces = false) {
  TestBed.configureTestingModule({
    imports: [AgentRunsPageComponent],
    providers: [
      provideTestChaox({
        workspaces: [
          testWorkspace({ role }),
          ...(twoWorkspaces ? [testWorkspace({ id: 'ws-2', slug: 'beta', name: 'Beta' })] : []),
        ],
      }),
      { provide: EndNotices, useValue: { ids: signal(null), ensureLoaded: () => undefined } },
    ],
  });
  const fixture = TestBed.createComponent(AgentRunsPageComponent);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const update = async () => {
    await answered();
    TestBed.tick();
    fixture.detectChanges();
  };
  const rows = () => Array.from(element.querySelectorAll<HTMLElement>('[data-testid="agent-run"]'));
  const q = <T extends HTMLElement = HTMLElement>(testId: string, root: ParentNode = element) =>
    root.querySelector<T>(`[data-testid="${testId}"]`);
  const list = async (runs: Run[], nextCursor: string | null = null) => {
    http.expectOne((req) => isList(req.url)).flush(listPage(runs, nextCursor));
    await update();
  };
  const more = () => element.querySelector<HTMLButtonElement>('app-load-more button');
  return {
    fixture,
    component: fixture.componentInstance,
    element,
    http,
    update,
    rows,
    q,
    list,
    more,
  };
}

const isSweepList = (url: string) => /^\/api\/workspaces\/[^/]+\/sweeps$/.test(url);

describe('AgentRunsPageComponent', () => {
  afterEach(() => {
    const http = TestBed.inject(HttpTestingController);
    // The agent sweeps section (features/sweeps) lists its own; none here unless a test says so.
    for (const req of http.match((r) => isSweepList(r.url))) req.flush(listPage([]));
    http.verify();
  });

  it('opens an exact linked step outside the current page after verifying the workspace', async () => {
    const view = render();
    await view.list([]);
    const id = '01010101-eeee-bbbb-aaaa-ffffff000003';
    await TestBed.inject(Router).navigate([], {
      queryParams: { run: id, step: 0, metric: 'mean speed' },
    });
    await view.update();
    view.http.expectOne('/api/runs/' + id).flush(run({ id }));
    expect(view.component.replaying()?.id).toBe(id);
    expect(view.component.linkedStep()).toBe(0);
    expect(view.component.linkedMetric()).toBe('mean speed');
    view.component.closeReplay();
    expect(view.component.replaying()).toBeNull();
  });

  it('refuses a linked step from another workspace or beyond the recording', async () => {
    const view = render();
    await view.list([]);
    const id = '01010101-eeee-bbbb-aaaa-ffffff000003';
    const router = TestBed.inject(Router);
    await router.navigate([], { queryParams: { run: id, step: 10 } });
    await view.update();
    view.http.expectOne('/api/runs/' + id).flush(run({ id, workspaceId: 'ws-2' }));
    expect(view.component.replaying()).toBeNull();
    await router.navigate([], { queryParams: { run: id, step: 201 } });
    await view.update();
    view.http.expectOne('/api/runs/' + id).flush(run({ id }));
    expect(view.component.replaying()).toBeNull();
  });

  it("shows the agents' scratch sweeps below the runs", async () => {
    const view = render();
    await view.list([run()]);
    const req = view.http.expectOne((r) => isSweepList(r.url));
    expect(req.request.params.get('scratch')).toBe('true');
    req.flush(
      listPage([
        {
          id: 'sw-1',
          simulationId: null,
          simulationVersionId: null,
          workspaceId: 'ws-1',
          createdByUserId: 'u1',
          origin: 'mcp',
          status: 'completed',
          codeSha256: 'abc',
          spec: { axes: { beta: [0.1, 0.2] }, mode: 'grid', seeds: 2 },
          total: 4,
          done: 4,
          failed: 0,
          createdAtUtc: '2026-11-04T10:00:00Z',
          startedAtUtc: null,
          completedAtUtc: null,
        },
      ])
    );
    await view.update();

    expect(view.q('agent-sweeps')!.textContent).toContain('Agent sweeps');
    expect(view.q('agent-sweep')!.textContent).toContain('4 runs: 2 points × 2 seeds');
    expect(view.rows()).toHaveLength(1);
  });

  it("lists the workspace's scratch runs with status, origin and summary", async () => {
    const view = render();
    const req = view.http.expectOne((r) => isList(r.url));
    expect(req.request.params.get('scratch')).toBe('true');
    expect(req.request.params.has('cursor')).toBe(false);
    req.flush(
      listPage([
        run({ llm: { calls: 24, inputTokens: 5210, outputTokens: 960 } }),
        run({
          id: 'run-2',
          origin: 'ai',
          status: 'failed',
          error: {
            phase: 'step',
            message: 'ZeroDivisionError: division by zero',
            line: 9,
            step: 4,
          },
          createdAtUtc: '2026-11-04T09:00:00Z',
        }),
      ])
    );
    await view.update();

    const [first, second] = view.rows();
    expect(first.textContent).toContain('Completed');
    expect(view.q('run-origin', first)!.textContent).toContain('via MCP');
    expect(view.q('run-origin', first)!.getAttribute('title')).toBe('Started by an agent over MCP');
    expect(first.textContent).toContain('200 of 200 steps · 2 s · seed 7');
    expect(view.q('run-summary', first)!.textContent).toContain('prey');
    expect(view.q('run-llm-count', first)!.textContent!.trim()).toBe('24 model calls sent');
    expect(view.q('run-llm-count', second)).toBeNull();
    expect(view.q('run-llm-capped', first)).toBeNull();
    expect(view.q('run-origin', second)!.textContent).toContain('via AI');
    expect(second.textContent).toContain(
      'Failed in step() after 4 steps, line 9: ZeroDivisionError'
    );
  });

  it('says how runs get here when there are none', async () => {
    const view = render();
    await view.list([]);
    expect(view.q('no-agent-runs')!.textContent).toContain('Connect an assistant');
  });

  it("says when the runs couldn't be loaded", async () => {
    const view = render();
    view.http
      .expectOne((r) => isList(r.url))
      .flush({ title: 'Not found' }, { status: 404, statusText: 'Not Found' });
    await view.update();
    expect(view.element.querySelector('[role="alert"]')!.textContent).toContain(
      "couldn't be loaded"
    );
  });

  it('replays a run in the replay dialog', async () => {
    const view = render();
    await view.list([run()]);
    view.q<HTMLButtonElement>('replay-run')!.click();
    await view.update();
    expect(view.q('replay-dialog')!.textContent).toContain('via MCP');
    // The player page asks for run.json once it has started; nothing is fetched before.
    view.q<HTMLButtonElement>('close-dialog')!.click();
    await view.update();
    expect(view.q('replay-dialog')).toBeNull();
  });

  it('offers Viewers replay only', async () => {
    const view = render('Viewer');
    await view.list([run(), run({ id: 'run-2', status: 'running', hasRecording: false })]);
    for (const row of view.rows()) {
      expect(view.q('save-run', row)).toBeNull();
      expect(view.q('delete-run', row)).toBeNull();
      expect(view.q('cancel-run', row)).toBeNull();
      expect(view.q('name-run', row)).toBeNull();
    }
    expect(view.q('replay-run', view.rows()[0])).not.toBeNull();
    // Exporting is reading: Viewers may.
    expect(view.q('export-run', view.rows()[0])).not.toBeNull();
    expect(view.q('export-run', view.rows()[1])).toBeNull();
  });

  it('names runs, and filters them by status, agent and a search', async () => {
    vi.useFakeTimers();
    try {
      const view = render();
      await view.list([
        run({ name: 'Predator and prey', note: 'First try.' }),
        run({ id: 'run-2', origin: 'ai' }),
      ]);
      expect(view.q('run-name', view.rows()[0])?.textContent?.trim()).toBe('Predator and prey');
      expect(view.q('run-note', view.rows()[0])?.textContent).toContain('First try.');
      expect(view.q('name-run', view.rows()[1])?.textContent?.trim()).toBe('Name');

      // Scratch runs come from agents only: no browser or server choices.
      const source = view.q<HTMLSelectElement>('run-source-filter')!;
      expect(Array.from(source.options).map((o) => o.value)).toEqual(['', 'ai', 'mcp']);
      source.value = 'ai';
      source.dispatchEvent(new Event('change'));
      await view.update();
      let req = view.http.expectOne((r) => isList(r.url));
      expect(req.request.params.get('scratch')).toBe('true');
      expect(req.request.params.get('origin')).toBe('ai');
      req.flush(listPage([run({ id: 'run-2', origin: 'ai' })]));
      await view.update();

      const search = view.q<HTMLInputElement>('run-search')!;
      search.value = 'nothing';
      search.dispatchEvent(new Event('input'));
      vi.advanceTimersByTime(300);
      await view.update();
      req = view.http.expectOne((r) => isList(r.url));
      expect(req.request.params.get('q')).toBe('nothing');
      req.flush(listPage([]));
      await view.update();
      expect(view.q('no-agent-runs')?.textContent).toContain('No agent runs match these filters.');
      expect(view.q('run-filters')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a run that has not ended', async () => {
    const view = render();
    await view.list([run({ status: 'running', hasRecording: false })]);
    expect(view.q('delete-run')).toBeNull();
    expect(view.q('save-run')).toBeNull();

    view.q<HTMLButtonElement>('cancel-run')!.click();
    view.http
      .expectOne({ method: 'POST', url: '/api/runs/run-1/cancel' })
      .flush(run({ status: 'canceled', hasRecording: false }));
    await settle();
    await view.update();
    expect(view.rows()[0].getAttribute('data-status')).toBe('canceled');
  });

  it('deletes a run after asking', async () => {
    const view = render();
    await view.list([run(), run({ id: 'run-2' })]);
    view.q<HTMLButtonElement>('delete-run', view.rows()[0])!.click();
    await view.update();
    view.q<HTMLButtonElement>('confirm')!.click();
    view.http
      .expectOne({ method: 'DELETE', url: '/api/runs/run-1' })
      .flush(null, { status: 204, statusText: 'No Content' });
    await settle();
    await view.update();
    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['run-2']);
  });

  it('checks on runs that have not ended until they do', async () => {
    vi.useFakeTimers();
    try {
      const view = render();
      await view.list([run({ status: 'queued', hasRecording: false })]);
      vi.advanceTimersByTime(3000);
      view.http.expectOne((r) => isList(r.url)).flush(listPage([run()]));
      await view.update();
      vi.advanceTimersByTime(9000);
      view.http.expectNone((r) => isList(r.url));
      expect(view.component.runs()[0].status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts over, paging included, in another workspace', async () => {
    const view = render('Member', true);
    await view.list([run()], 'c2');
    expect(view.more()).not.toBeNull();

    TestBed.inject(WorkspaceService).select('beta');
    await view.update();
    expect(view.rows()).toHaveLength(0);
    // beta's first page fails: nothing of acme's paging is left to offer.
    view.http
      .expectOne((r) => r.url === '/api/workspaces/beta/runs')
      .flush({ title: 'Unavailable' }, { status: 429, statusText: 'Too Many Requests' });
    await view.update();
    expect(view.more()).toBeNull();

    Array.from(view.element.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('Try again'))!
      .click();
    view.http
      .expectOne((r) => r.url === '/api/workspaces/beta/runs')
      .flush(listPage([run({ id: 'beta-run' })]));
    await view.update();
    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['beta-run']);
  });

  it('ignores a cancel that answers after the switch to another workspace', async () => {
    const view = render('Member', true);
    await view.list([run({ id: 'acme-run', status: 'running', hasRecording: false })]);
    view.q<HTMLButtonElement>('cancel-run')!.click();
    const cancel = view.http.expectOne({ method: 'POST', url: '/api/runs/acme-run/cancel' });

    TestBed.inject(WorkspaceService).select('beta');
    await view.update();
    const beta = view.http.expectOne((r) => r.url === '/api/workspaces/beta/runs');
    // The cancel answers first: it must not drop beta's list on its way.
    cancel.flush(run({ id: 'acme-run', status: 'canceled', hasRecording: false }));
    await settle();
    beta.flush(listPage([run({ id: 'beta-run' })]));
    await view.update();

    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['beta-run']);
  });

  it('loads older runs a page at a time', async () => {
    const view = render();
    await view.list([run()], 'c2');
    view.more()!.click();
    const next = view.http.expectOne((r) => isList(r.url));
    expect(next.request.params.get('cursor')).toBe('c2');
    expect(next.request.params.get('scratch')).toBe('true');
    next.flush(listPage([run({ id: 'old' })]));
    await view.update();
    expect(view.rows().map((row) => row.getAttribute('data-run-id'))).toEqual(['run-1', 'old']);
    expect(view.more()).toBeNull();
  });

  describe('Save as simulation', () => {
    it("creates a private simulation from the run's sim.py and opens it", async () => {
      const view = render();
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      const success = vi.spyOn(TestBed.inject(ToastService), 'success');
      await view.list([run()]);

      view.q<HTMLButtonElement>('save-run')!.click();
      await view.update();
      view.http
        .expectOne({ method: 'GET', url: '/api/runs/run-1/files/sim.py' })
        .flush(bytes(SOURCE));
      await settle();
      await view.update();

      const dialog = view.q('save-run-dialog')!;
      expect(view.q('save-run-code', dialog)!.textContent).toBe(SOURCE);
      expect(view.q<HTMLInputElement>('save-run-name', dialog)!.value).toBe('Predator and prey');

      view.q<HTMLButtonElement>('save-run-submit')!.click();
      const create = view.http.expectOne({
        method: 'POST',
        url: '/api/workspaces/acme/simulations',
      });
      expect(create.request.body).toEqual({
        name: 'Predator and prey',
        sourceCode: SOURCE,
        isPublic: false,
      });
      create.flush({ id: 'sim-9' });
      await settle();
      await view.update();

      expect(success).toHaveBeenCalledWith('Saved as Predator and prey.');
      expect(navigate).toHaveBeenCalledWith(['/w', 'acme', 'simulations', 'sim-9']);
      expect(view.q('save-run-dialog')).toBeNull();
    });

    it('keeps the dialog when the workspace is at its limit', async () => {
      const view = render();
      await view.list([run()]);
      view.q<HTMLButtonElement>('save-run')!.click();
      await view.update();
      view.http.expectOne('/api/runs/run-1/files/sim.py').flush(bytes('import chaox as cx\n'));
      await settle();
      await view.update();
      expect(view.q<HTMLInputElement>('save-run-name')!.value).toBe(
        `Agent run, ${formatDate('2026-11-04T10:00:00Z', 'monthDayTime')}`
      );

      view.q<HTMLButtonElement>('save-run-submit')!.click();
      view.http.expectOne({ method: 'POST', url: '/api/workspaces/acme/simulations' }).flush(
        {
          type: 'limit-reached',
          title: 'Limit reached',
          detail: 'This workspace has 3 of 3 simulations.',
        },
        { status: 402, statusText: 'Payment Required' }
      );
      await settle();
      await view.update();
      expect(view.q('save-run-dialog')).not.toBeNull();
      expect(view.q<HTMLButtonElement>('save-run-submit')!.disabled).toBe(false);
    });

    it("says when the run's code couldn't be loaded", async () => {
      const view = render();
      await view.list([run()]);
      view.q<HTMLButtonElement>('save-run')!.click();
      await view.update();
      view.http
        .expectOne('/api/runs/run-1/files/sim.py')
        .flush(null, { status: 404, statusText: 'Not Found' });
      await settle();
      await view.update();
      expect(view.q('save-run-dialog')!.querySelector('[role="alert"]')!.textContent).toContain(
        "couldn't be loaded"
      );
      expect(view.q<HTMLButtonElement>('save-run-submit')!.disabled).toBe(true);
    });
  });
});

describe('suggestedName', () => {
  const at = { createdAtUtc: '2026-11-04T10:00:00Z' };

  it("uses the docstring's or a leading comment's first line", () => {
    expect(suggestedName('"""Boids flocking."""\n', at)).toBe('Boids flocking');
    expect(suggestedName("'''\nSIR epidemic: three compartments\n'''", at)).toBe(
      'SIR epidemic: three compartments'
    );
    expect(suggestedName('# Traffic jam\nimport chaox as cx', at)).toBe('Traffic jam');
  });

  it('falls back to when it ran', () => {
    const fallback = `Agent run, ${formatDate(at.createdAtUtc, 'monthDayTime')}`;
    expect(suggestedName('#!/usr/bin/env python\nimport chaox', at)).toBe(fallback);
    expect(suggestedName('', at)).toBe(fallback);
    expect(suggestedName('"""\n"""\nimport chaox', at)).toBe(fallback);
  });

  it('reads past a #! line, and a docstring prefix', () => {
    expect(suggestedName('#!/usr/bin/env python\n\n# Forest fire\n', at)).toBe('Forest fire');
    expect(suggestedName('r"""Raw docstring."""', at)).toBe('Raw docstring');
  });

  it('takes no longer on long runs of spaces (code from an agent is untrusted)', () => {
    const fallback = `Agent run, ${formatDate(at.createdAtUtc, 'monthDayTime')}`;
    const hostile = [
      `"""${' '.repeat(200_000)}`,
      `"""${' '.repeat(100_000)}x${' '.repeat(100_000)}`,
      `'''${'\t '.repeat(100_000)}'''`,
      `#${' '.repeat(200_000)}`,
      `${' \n'.repeat(100_000)}"""`,
      `"""\n${' '.repeat(200_000)}\n`,
    ];
    const started = performance.now();
    const names = hostile.map((source) => suggestedName(source, at));
    expect(performance.now() - started).toBeLessThan(250);
    expect(names[0]).toBe(fallback);
    expect(names[3]).toBe(fallback);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(200);
  });
});
