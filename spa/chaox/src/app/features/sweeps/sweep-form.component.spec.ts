import { type TestOptions, provideTestChaox, testWorkspace } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import type { ParamJSON, Run, SweepSpec } from '@/api/types';
import type { Workspace } from '@jagveerllc/platform/shell';
import { SweepFormComponent } from './sweep-form.component';
import { refineForm, type SweepFormState } from './sweep-spec';

const SCHEMA: ParamJSON[] = [
  { name: 'beta', kind: 'number', default: 0.3, min: 0, max: 1, help: 'Infection rate' },
  { name: 'n', kind: 'integer', default: 300, min: 10, max: 5000 },
  { name: 'wrap', kind: 'boolean', default: true },
  { name: 'layout', kind: 'choice', default: 'random', options: ['random', 'grid'] },
];

const settle = () => new Promise((resolve) => setTimeout(resolve));

function baseRun(overrides: Partial<Run> = {}): Run {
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
    steps: 600,
    dt: 0.1,
    recordEvery: 1,
    resources: null,
    stepsCompleted: 600,
    summary: null,
    error: null,
    runtimeVersion: '0.3.0',
    hasRecording: true,
    createdAtUtc: '2026-11-02T10:00:00Z',
    startedAtUtc: null,
    completedAtUtc: null,
    durationSeconds: 2,
    expiresAtUtc: null,
    ...overrides,
  };
}

async function render(
  options: {
    workspace?: Workspace;
    settings?: TestOptions['settings'];
    estimateRun?: Run | null;
    metrics?: string[] | null;
    prefill?: SweepFormState | null;
  } = {}
) {
  TestBed.configureTestingModule({
    imports: [SweepFormComponent],
    providers: [
      provideTestChaox({
        settings: options.settings,
        workspaces: [options.workspace ?? testWorkspace()],
      }),
    ],
  });
  const fixture = TestBed.createComponent(SweepFormComponent);
  fixture.componentRef.setInput('schema', SCHEMA);
  fixture.componentRef.setInput('values', { n: 500 });
  fixture.componentRef.setInput('metrics', options.metrics ?? ['infected', 'recovered']);
  fixture.componentRef.setInput('defaultSteps', 600);
  fixture.componentRef.setInput('estimateRun', options.estimateRun ?? null);
  fixture.componentRef.setInput('prefill', options.prefill ?? null);
  fixture.detectChanges();
  await fixture.whenStable();
  const element = fixture.nativeElement as HTMLElement;
  const component = fixture.componentInstance;
  const update = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const param = (name: string) => element.querySelector<HTMLElement>(`[data-param="${name}"]`)!;
  const input = (id: string) => element.querySelector<HTMLInputElement>(`#${id}`)!;
  const type = async (id: string, value: string) => {
    const field = input(id);
    field.value = value;
    field.dispatchEvent(new Event('input'));
    await update();
  };
  const check = async (target: HTMLInputElement, on = true) => {
    target.checked = on;
    target.dispatchEvent(new Event('change'));
    await update();
  };
  const query = (testId: string) => element.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const start = () => query('start-sweep') as HTMLButtonElement;
  const emitted: SweepSpec[] = [];
  component.submitted.subscribe((spec) => emitted.push(spec));
  return { fixture, component, element, update, param, input, type, check, query, start, emitted };
}

describe('SweepFormComponent', () => {
  it('previews the batch and requires confirmation on every follow-up', async () => {
    const view = await render();
    view.fixture.componentRef.setInput('followUp', true);
    await view.check(
      view.param('beta').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    view.start().click();
    await view.update();
    expect(view.emitted).toHaveLength(0);
    expect(view.query('confirm')?.textContent).toContain(view.component.runsText());
    view.query('confirm')!.click();
    await view.update();
    expect(view.emitted).toHaveLength(1);
    view.start().click();
    await view.update();
    expect(view.emitted).toHaveLength(1);
    view.element.querySelector<HTMLButtonElement>('app-confirm-dialog [autofocus]')!.click();
    await view.update();
    expect(view.emitted).toHaveLength(1);
  });

  it("lists every parameter, fixed at the editor's values, and can't start without a swept one", async () => {
    const view = await render();

    expect(view.param('beta').textContent).toContain('number 0–1');
    expect(view.input('sweep-n-value').value).toBe('500');
    expect(view.input('sweep-wrap-value').checked).toBe(true);
    expect(view.query('no-axes')!.textContent).toContain('Pick at least one parameter to sweep.');
    expect(view.query('run-count')!.textContent).toBe('0 runs');
    expect(view.start().disabled).toBe(true);
  });

  it('sweeps a number over a range, previews its values and counts the runs', async () => {
    const view = await render();
    await view.check(
      view.param('beta').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    await view.type('sweep-beta-from', '0.1');
    await view.type('sweep-beta-to', '0.5');
    await view.type('sweep-beta-count', '3');

    expect(view.param('beta').querySelector('[data-testid="axis-preview"]')!.textContent).toBe(
      '3 values: 0.1, 0.3, 0.5'
    );
    expect(view.param('beta').textContent).toContain('Infection rate');
    expect(view.query('run-count')!.textContent).toBe('9 runs');
    expect(view.query('sweep-estimate')!.textContent).toContain('3 points × 3 seeds');
    expect(view.start().disabled).toBe(false);
  });

  it('rounds an integer range, and says when values leave the bounds', async () => {
    const view = await render();
    await view.check(
      view.param('n').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    await view.type('sweep-n-from', '10');
    await view.type('sweep-n-to', '13');
    await view.type('sweep-n-count', '7');

    expect(view.param('n').querySelector('[data-testid="axis-preview"]')!.textContent).toBe(
      '4 values: 10, 11, 12, 13'
    );

    await view.type('sweep-n-to', '9000');
    expect(view.param('n').querySelector('[role="alert"]')!.textContent).toBe(
      'The range is from 10 to 5000.'
    );
    expect(view.start().disabled).toBe(true);
  });

  it('takes a list of values instead of a range', async () => {
    const view = await render();
    await view.check(
      view.param('beta').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    view.param('beta').querySelectorAll<HTMLButtonElement>('[role="radio"]')[1].click();
    await view.update();
    await view.type('sweep-beta-values', '0.1, 0.25');

    expect(view.param('beta').querySelector('[data-testid="axis-preview"]')!.textContent).toBe(
      '2 values: 0.1, 0.25'
    );
  });

  it('offers checkboxes for the values of choices and booleans', async () => {
    const view = await render();
    await view.check(
      view.param('layout').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    expect(view.query('run-count')!.textContent).toBe('12 runs');

    await view.check(view.input('sweep-layout-option-1'), false);
    expect(view.query('run-count')!.textContent).toBe('6 runs');
    await view.check(view.input('sweep-layout-option-0'), false);
    expect(view.param('layout').querySelector('[role="alert"]')!.textContent).toBe(
      'Pick at least one value.'
    );
  });

  it('counts random samples × seeds, and seeds given as a list', async () => {
    const view = await render();
    await view.check(
      view.param('beta').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    view.query('mode-random')!.click();
    await view.update();
    await view.type('sweep-samples', '40');
    expect(view.query('run-count')!.textContent).toBe('120 runs');
    expect(view.param('beta').querySelector('[data-testid="axis-preview"]')!.textContent).toBe(
      'Drawn from 0 to 1'
    );
    expect(view.input('sweep-beta-count').disabled).toBe(true);

    view.element
      .querySelector<HTMLButtonElement>(
        '[aria-labelledby="sweep-seeds-label"] [role="radio"]:last-child'
      )!
      .click();
    await view.update();
    await view.type('sweep-seed-list', '7, 42');
    expect(view.query('run-count')!.textContent).toBe('80 runs');
  });

  it('estimates CPU time from the last run, scaled to the steps', async () => {
    const view = await render({
      estimateRun: baseRun({ durationSeconds: 2, stepsCompleted: 600 }),
    });
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );

    // 2 points × 3 seeds × 2 s.
    expect(view.query('cpu-estimate')!.textContent).toBe(
      'About 12 CPU-seconds, from the last run (2 s for 600 steps).'
    );
    await view.type('sweep-steps', '1200');
    expect(view.query('cpu-estimate')!.textContent).toContain('About 24 CPU-seconds');
  });

  it('shows the timing assumptions when a completed sweep has no standalone run', async () => {
    const view = await render();
    view.fixture.componentRef.setInput('followUp', true);
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    const explanation =
      'No recent standalone run with timing. If every run uses the full 1 min at 1 core, the batch uses about 6 CPU-minutes.';
    expect(view.query('cpu-estimate')!.textContent).toBe(explanation);
    view.start().click();
    await view.update();
    expect(view.element.querySelector('[id^="confirm-message-"]')?.textContent).toContain(
      explanation
    );
    expect(view.emitted).toHaveLength(0);
  });

  it("warns above the workspace's max_sweep_runs and won't start", async () => {
    const view = await render({
      workspace: testWorkspace({
        entitlements: {
          tier: 'free',
          features: ['cloud'],
          limits: { max_sweep_runs: 5 },
          included: true,
        },
      }),
    });
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );

    expect(view.query('limit-warning')!.textContent).toContain(
      "That's 6 runs, more than the 5 a sweep may have here."
    );
    expect(view.start().disabled).toBe(true);
    await view.type('sweep-seed-count', '2');
    expect(view.query('limit-warning')).toBeNull();
    expect(view.start().disabled).toBe(false);
  });

  it("applies the server's cap when it is lower", async () => {
    const view = await render({ settings: { runs: { maxSweepRuns: 4 } } });
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    expect(view.query('limit-warning')!.textContent).toContain('more than the 4');
  });

  it("can't start without the workspace's cloud feature, and says why", async () => {
    const view = await render({
      workspace: testWorkspace({
        entitlements: { tier: 'free', features: ['ai'], limits: {}, included: true },
      }),
    });
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );

    expect(view.query('sweeps-unavailable')!.textContent).toContain(
      "Server runs aren't included in this workspace's plan."
    );
    expect(view.start().disabled).toBe(true);
  });

  it('starts with the spec: swept values, fixed parameters, seeds, settings and metrics', async () => {
    const view = await render();
    await view.check(
      view.param('beta').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    await view.type('sweep-beta-from', '0.2');
    await view.type('sweep-beta-to', '0.4');
    await view.type('sweep-beta-count', '2');
    await view.type('sweep-dt', '0.05');
    await view.check(view.input('sweep-metric-1'), false);
    view.element
      .querySelector<HTMLButtonElement>(
        '[aria-labelledby="sweep-kind-label"] [role="radio"]:last-child'
      )!
      .click();
    await view.update();

    view.start().click();
    await view.update();
    await settle();

    expect(view.emitted).toEqual([
      {
        axes: { beta: [0.2, 0.4] },
        mode: 'grid',
        seeds: 3,
        params: { n: 500, wrap: true, layout: 'random' },
        dt: 0.05,
        kind: 'batch',
        timeLimitSeconds: 600,
        cpuMillicores: 1000,
        memoryMb: 2048,
        metrics: ['infected'],
      },
    ]);
  });

  it("asks a batch sweep's runs for time, CPU and memory, within the workspace's max_run_minutes", async () => {
    const view = await render({
      workspace: testWorkspace({
        entitlements: {
          tier: 'pro',
          features: ['cloud'],
          limits: { max_run_minutes: 5 },
          included: true,
        },
      }),
      estimateRun: baseRun({ durationSeconds: 2, stepsCompleted: 600 }),
    });
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    expect(view.query('batch-resources')).toBeNull();
    view.element
      .querySelector<HTMLButtonElement>(
        '[aria-labelledby="sweep-kind-label"] [role="radio"]:last-child'
      )!
      .click();
    await view.update();

    expect(view.query('batch-resources')!.textContent).toContain('1–5');
    // The default 10 minutes, within the plan's 5.
    expect(view.input('sweep-minutes').value).toBe('5');
    await view.type('sweep-cores', '2');
    // 6 runs × 2 s × 2 cores.
    expect(view.query('cpu-estimate')!.textContent).toContain('About 24 CPU-seconds');
    await view.type('sweep-minutes', '9');
    expect(view.query('batch-resources')!.textContent).toContain(
      'The time limit is a whole number of minutes from 1 to 5.'
    );
    expect(view.start().disabled).toBe(true);
  });

  it("takes metric names as text when the simulation's metrics aren't known", async () => {
    const view = await render({ metrics: [] });
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    await view.type('sweep-metrics', 'infected, , peak');
    view.start().click();
    await view.update();
    expect(view.emitted[0].metrics).toEqual(['infected', 'peak']);
  });

  it('keeps a metric whose name begins like one before it, however it is typed', async () => {
    const view = await render({ metrics: [] });
    const text = 'queue, queue_max, queue';
    for (let end = 1; end <= text.length; end++) {
      // Like a key press: the text goes on from what the field shows.
      const field = view.input('sweep-metrics');
      await view.type('sweep-metrics', field.value + text[end - 1]);
    }
    expect(view.input('sweep-metrics').value).toBe(text);
    expect(view.component.state().metrics).toEqual(['queue', 'queue_max']);

    view.input('sweep-metrics').dispatchEvent(new Event('blur'));
    await view.update();
    expect(view.input('sweep-metrics').value).toBe('queue, queue_max');
  });

  it("doesn't start twice while the sweep is being created", async () => {
    const view = await render();
    await view.check(
      view.param('wrap').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    view.fixture.componentRef.setInput('starting', true);
    await view.update();
    expect(view.start().disabled).toBe(true);
    expect(view.start().textContent).toContain('Starting…');
    view.component.submit();
    expect(view.emitted).toEqual([]);
  });
  it('starts from a refinement instead of the defaults', async () => {
    const prefill = refineForm(
      SCHEMA,
      {
        axes: { beta: [0.1, 0.2, 0.3], layout: ['random', 'grid'] },
        mode: 'grid',
        seeds: [4, 5],
        steps: 50,
      },
      { beta: 0.2, layout: 'grid' },
      null
    );
    const view = await render({ prefill });
    expect(view.component.state()).toEqual(prefill);
    view.start().click();
    await view.update();
    expect(view.emitted).toEqual([
      {
        axes: { beta: [0.1, 0.15, 0.2, 0.25, 0.3] },
        mode: 'grid',
        seeds: [4, 5],
        params: { n: 300, wrap: true, layout: 'grid' },
        steps: 50,
        kind: 'quick',
      },
    ]);
  });

  it('searches for the best settings, for a number it knows or one that is typed', async () => {
    const view = await render({
      estimateRun: baseRun({ summary: { 'infected error': 12, note: 'x', steps_seen: 5 } }),
      settings: { runs: { maxSweepRuns: 90 } },
    });
    await view.check(
      view.param('beta').querySelector<HTMLInputElement>('[data-testid="sweep-toggle"]')!
    );
    view.query('mode-search')!.click();
    await view.update();

    expect(view.input('sweep-beta-count').disabled).toBe(true);
    expect(view.query('axis-preview')!.textContent).toBe('Anywhere from 0 to 1');
    expect(
      Array.from(view.element.querySelectorAll<HTMLOptionElement>('#sweep-goals option')).map(
        (option) => option.value
      )
    ).toEqual(['infected error', 'steps_seen', 'infected', 'recovered']);
    // The tries start within what a sweep may have here.
    expect(view.query('sweep-estimate')!.textContent).toContain('30 tries × 3 seeds');

    view.query('aim-near')!.click();
    await view.update();
    expect(view.query('search-goal')!.textContent).toContain('Give the number to come near.');
    expect(view.start().disabled).toBe(true);
    await view.type('sweep-goal', 'recovered');
    await view.type('sweep-goal-target', '250');
    view.start().click();
    expect(view.emitted[0]).toMatchObject({
      mode: 'search',
      samples: 30,
      goal: { metric: 'recovered', aim: 250 },
    });
  });
});
