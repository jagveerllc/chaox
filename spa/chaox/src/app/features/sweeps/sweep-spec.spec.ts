import type { ParamJSON, Run, SweepSpec } from '@/api/types';
import {
  axisFor,
  estimateBase,
  estimateSweep,
  formatCpu,
  initialForm,
  initialSetting,
  parseNumberList,
  planSweep,
  rangeValues,
  refinableSpec,
  refineForm,
  seedsFor,
  sweepRunLimit,
  tidy,
  type SweepFormState,
} from './sweep-spec';

const SCHEMA: ParamJSON[] = [
  { name: 'beta', kind: 'number', default: 0.3, min: 0, max: 1 },
  { name: 'n', kind: 'integer', default: 300, min: 10, max: 5000 },
  { name: 'wrap', kind: 'boolean', default: true },
  { name: 'layout', kind: 'choice', default: 'random', options: ['random', 'grid', 'ring'] },
];

function form(overrides: Partial<SweepFormState> = {}): SweepFormState {
  return { ...initialForm(SCHEMA, null), ...overrides };
}

/** The form with `name` swept, with these setting changes. */
function sweeping(
  state: SweepFormState,
  name: string,
  patch: Partial<SweepFormState['params'][number]> = {}
): SweepFormState {
  return {
    ...state,
    params: state.params.map((s) => (s.name === name ? { ...s, swept: true, ...patch } : s)),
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
    durationSeconds: 3,
    expiresAtUtc: null,
    ...overrides,
  };
}

describe('rangeValues', () => {
  it('spaces count values evenly, ends included and exact', () => {
    expect(rangeValues(0, 1, 5)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(rangeValues(0.1, 0.7, 4)).toEqual([0.1, 0.3, 0.5, 0.7]);
    expect(rangeValues(2, 2, 1)).toEqual([2]);
    expect(rangeValues(5, 1, 3)).toEqual([5, 3, 1]);
  });

  it('spaces them on a log scale', () => {
    expect(rangeValues(1, 1000, 4, true)).toEqual([1, 10, 100, 1000]);
    expect(rangeValues(0.01, 1, 3, true)).toEqual([0.01, 0.1, 1]);
  });

  it('rounds integers and keeps a value rounding repeats once', () => {
    expect(rangeValues(100, 1000, 4, false, true)).toEqual([100, 400, 700, 1000]);
    expect(rangeValues(1, 3, 5, false, true)).toEqual([1, 2, 3]);
    expect(rangeValues(10, 1000, 3, true, true)).toEqual([10, 100, 1000]);
    expect(rangeValues(1, 10, 4, true, true)).toEqual([1, 2, 5, 10]);
  });

  it('tidies floating-point noise', () => {
    expect(tidy(0.1 + 0.2)).toBe(0.3);
    expect(rangeValues(0, 0.3, 4)).toEqual([0, 0.1, 0.2, 0.3]);
  });
});

describe('parseNumberList', () => {
  it('reads numbers separated by commas or spaces', () => {
    expect(parseNumberList('0.1, 0.2 ,0.5')).toEqual([0.1, 0.2, 0.5]);
    expect(parseNumberList('1 2  3')).toEqual([1, 2, 3]);
    expect(parseNumberList('')).toEqual([]);
  });

  it('refuses text that is not a number', () => {
    expect(parseNumberList('1, two')).toBeNull();
  });
});

describe('axisFor', () => {
  const [beta, n, wrap, layout] = SCHEMA;

  it('lists the values of a grid range', () => {
    const setting = { ...initialSetting(beta), from: 0.1, to: 0.5, count: 3 };
    expect(axisFor(beta, setting, 'grid')).toEqual({
      axis: [0.1, 0.3, 0.5],
      values: [0.1, 0.3, 0.5],
      range: true,
    });
  });

  it('sends a range as it is for random draws', () => {
    const setting = { ...initialSetting(n), from: 100, to: 1000, count: 4, log: true };
    expect(axisFor(n, setting, 'random')).toEqual({
      axis: { from: 100, to: 1000, count: 4, log: true },
      values: [100, 1000],
      range: true,
    });
  });

  it('checks a range against the bounds, both ends, and log scales', () => {
    const base = initialSetting(beta);
    expect(axisFor(beta, { ...base, from: 0, to: 2 }, 'grid').problem).toBe(
      'The range is from 0 to 1.'
    );
    expect(axisFor(beta, { ...base, from: null }, 'grid').problem).toBe(
      'Give both ends of the range.'
    );
    expect(axisFor(beta, { ...base, from: 0.5, to: 0.5 }, 'grid').problem).toBe(
      'The range needs two different ends.'
    );
    expect(axisFor(beta, { ...base, from: 0, to: 1, log: true }, 'grid').problem).toBe(
      'A log scale needs both ends above 0.'
    );
    expect(axisFor(beta, { ...base, count: 0 }, 'grid').problem).toContain('The count');
    expect(axisFor(beta, { ...base, count: 2.5 }, 'grid').problem).toContain('The count');
  });

  it('reads a list of values, rounding integers once each', () => {
    const setting = {
      ...initialSetting(n),
      axisMode: 'values' as const,
      valuesText: '10, 20.4, 20',
    };
    expect(axisFor(n, setting, 'grid').axis).toEqual([10, 20]);
    expect(axisFor(n, { ...setting, valuesText: '5, 20' }, 'grid').problem).toBe(
      'Each value is from 10 to 5000.'
    );
    expect(axisFor(n, { ...setting, valuesText: 'a' }, 'grid').problem).toContain('numbers');
    expect(axisFor(n, { ...setting, valuesText: ' ' }, 'grid').problem).toBe(
      'Give at least one value.'
    );
  });

  it("sweeps a boolean's and a choice's picked options, in their order", () => {
    expect(axisFor(wrap, initialSetting(wrap), 'grid').axis).toEqual([false, true]);
    const picked = { ...initialSetting(layout), picked: ['ring', 'random'] };
    expect(axisFor(layout, picked, 'grid').axis).toEqual(['random', 'ring']);
    expect(axisFor(layout, { ...picked, picked: [] }, 'grid').problem).toBe(
      'Pick at least one value.'
    );
  });
});

describe('initialSetting', () => {
  it("starts fixed at the editor's value, its range at the parameter's bounds", () => {
    const setting = initialSetting(SCHEMA[1], 500);
    expect(setting).toMatchObject({ swept: false, value: 500, from: 10, to: 5000, count: 5 });
  });

  it('starts a range around the default without bounds', () => {
    const setting = initialSetting({ name: 'speed', kind: 'number', default: 2 });
    expect(setting).toMatchObject({ value: 2, from: 2, to: 4 });
  });
});

describe('seedsFor', () => {
  it('runs seeds 1..k', () => {
    expect(seedsFor(form({ seedCount: 4 }))).toEqual({ seeds: 4, count: 4 });
    expect(seedsFor(form({ seedCount: 0 })).problem).toContain('Seeds');
  });

  it('runs a list of seeds once each', () => {
    expect(seedsFor(form({ seedsMode: 'list', seedList: '7, 42, 7' }))).toEqual({
      seeds: [7, 42],
      count: 2,
    });
    expect(seedsFor(form({ seedsMode: 'list', seedList: '-1' })).problem).toContain(
      'whole numbers'
    );
    expect(seedsFor(form({ seedsMode: 'list', seedList: '' })).problem).toContain('whole numbers');
  });
});

describe('planSweep', () => {
  it("multiplies a grid's axes and the seeds, and fixes the other parameters", () => {
    let state = sweeping(form({ seedCount: 3 }), 'beta', { from: 0.1, to: 0.5, count: 5 });
    state = sweeping(state, 'n', { axisMode: 'values', valuesText: '100, 200' });
    const plan = planSweep(SCHEMA, state, null);

    expect(plan.problems).toEqual([]);
    expect(plan.points).toBe(10);
    expect(plan.runs).toBe(30);
    expect(plan.spec).toEqual({
      axes: { beta: [0.1, 0.2, 0.3, 0.4, 0.5], n: [100, 200] },
      mode: 'grid',
      seeds: 3,
      params: { wrap: true, layout: 'random' },
      kind: 'quick',
    });
  });

  it('counts random samples × seeds, and sends the ranges with steps, dt, kind and metrics', () => {
    let state = sweeping(
      form({ mode: 'random', samples: 50, seedCount: 2, steps: 500, dt: 0.05, kind: 'batch' }),
      'beta',
      { from: 0.1, to: 0.9 }
    );
    state = { ...state, metrics: ['infected'] };
    const plan = planSweep(SCHEMA, state, null);

    expect(plan.runs).toBe(100);
    expect(plan.spec).toEqual({
      axes: { beta: { from: 0.1, to: 0.9, count: 5 } },
      mode: 'random',
      samples: 50,
      seeds: 2,
      params: { n: 300, wrap: true, layout: 'random' },
      steps: 500,
      dt: 0.05,
      kind: 'batch',
      timeLimitSeconds: 600,
      cpuMillicores: 1000,
      memoryMb: 2048,
      metrics: ['infected'],
    });
  });

  it('plans a search: the ranges, the tries and the goal', () => {
    const goal = { metric: ' peak ', aim: 'near' as const, target: 200 };
    const state = sweeping(form({ mode: 'search', tries: 40, seedCount: 2, goal }), 'beta', {
      from: 0.1,
      to: 0.5,
      count: null,
    });
    const plan = planSweep(SCHEMA, state, null);
    expect(plan.problems).toEqual([]);
    expect(plan.runs).toBe(80);
    expect(plan.spec).toMatchObject({
      mode: 'search',
      samples: 40,
      goal: { metric: 'peak', aim: 200 },
      axes: { beta: { from: 0.1, to: 0.5 } },
    });

    const problems = (patch: Partial<SweepFormState>) =>
      planSweep(SCHEMA, { ...state, ...patch }, 60).problems.map((p) => [p.field, p.message]);
    expect(problems({ goal: { ...goal, metric: ' ' }, tries: 1 })).toEqual([
      ['goal', 'Name the number to look for.'],
    ]);
    expect(problems({ goal: { ...goal, target: null }, tries: 0 })).toEqual([
      ['goal', 'Give the number to come near.'],
      ['tries', 'Tries is a whole number from 1 to 100000.'],
    ]);
    expect(problems({})).toEqual([['limit', expect.stringContaining('Use fewer tries or seeds.')]]);
    // Another mode has no goal.
    expect(planSweep(SCHEMA, { ...state, mode: 'random' }, null).spec.goal).toBeUndefined();
  });

  it("checks a batch sweep's resources against the caps", () => {
    const caps = { maxMinutes: 30, maxCores: 2, maxMemoryMb: 4096 };
    const batch = sweeping(form({ kind: 'batch' }), 'wrap');
    const problem = (patch: Partial<SweepFormState>, c = caps) =>
      planSweep(SCHEMA, { ...batch, ...patch }, null, c).problems.map((p) => p.message);

    expect(problem({ minutes: 20, cores: 1.5, memoryMb: 1024 })).toEqual([]);
    expect(
      planSweep(SCHEMA, { ...batch, minutes: 20, cores: 1.5, memoryMb: 1024 }, null, caps).spec
    ).toMatchObject({
      timeLimitSeconds: 1200,
      cpuMillicores: 1500,
      memoryMb: 1024,
    });
    expect(problem({ minutes: 45 })).toEqual([
      'The time limit is a whole number of minutes from 1 to 30.',
    ]);
    expect(problem({ cores: 3 })).toEqual(['CPU is 0.1 to 2 cores.']);
    expect(problem({ memoryMb: 100 })).toEqual(['Memory is 128 to 4096 MB.']);
    expect(problem({}, { ...caps, maxMinutes: 0 })).toEqual([
      "This workspace's plan doesn't allow server runs this long.",
    ]);
    // Quick sweeps have no resources to check or send.
    const quick = planSweep(SCHEMA, { ...batch, kind: 'quick', minutes: 999 }, null, caps);
    expect(quick.problems).toEqual([]);
    expect(quick.spec.timeLimitSeconds).toBeUndefined();
  });

  it('needs a swept parameter', () => {
    const plan = planSweep(SCHEMA, form(), null);
    expect(plan.runs).toBe(0);
    expect(plan.problems).toContainEqual({
      field: 'axes',
      message: 'Pick at least one parameter to sweep.',
    });
  });

  it("says which parameter's values are wrong, and counts no runs for it", () => {
    const state = sweeping(form(), 'beta', { from: 0.5, to: 3 });
    const plan = planSweep(SCHEMA, state, null);
    expect(plan.problems).toEqual([{ field: 'param:beta', message: 'The range is from 0 to 1.' }]);
    expect(plan.points).toBe(0);
  });

  it('checks samples, steps and dt', () => {
    const state = sweeping(form({ mode: 'random', samples: 0, steps: 2.5, dt: -1 }), 'wrap');
    const fields = planSweep(SCHEMA, state, null).problems.map((p) => p.field);
    expect(fields).toEqual(['samples', 'steps', 'dt']);
  });

  it('warns above the most runs a sweep may have', () => {
    const state = sweeping(form({ seedCount: 3 }), 'beta', { from: 0, to: 1, count: 100 });
    expect(planSweep(SCHEMA, state, 300).problems).toEqual([]);
    const plan = planSweep(SCHEMA, state, 200);
    expect(plan.runs).toBe(300);
    expect(plan.problems).toEqual([
      {
        field: 'limit',
        message:
          "That's 300 runs, more than the 200 a sweep may have here. Sweep fewer values or seeds.",
      },
    ]);
  });

  it("keeps to the server's caps: swept parameters, values per list, metrics", () => {
    const many: ParamJSON[] = Array.from({ length: 17 }, (_, i) => ({
      name: `p${i}`,
      kind: 'boolean',
      default: false,
    }));
    const all = initialForm(many, null);
    const swept = { ...all, params: all.params.map((p) => ({ ...p, swept: true })) };
    expect(planSweep(many, swept, null).problems).toContainEqual({
      field: 'axes',
      message: 'A sweep varies at most 16 parameters.',
    });

    const list = Array.from({ length: 1001 }, (_, i) => i / 1000).join(',');
    const values = sweeping(form(), 'beta', { axisMode: 'values', valuesText: list });
    expect(planSweep(SCHEMA, values, null).problems).toEqual([
      { field: 'param:beta', message: 'At most 1000 values.' },
    ]);

    const metrics = {
      ...sweeping(form(), 'wrap'),
      metrics: Array.from({ length: 65 }, (_, i) => `m${i}`),
    };
    expect(planSweep(SCHEMA, metrics, null).problems).toEqual([
      { field: 'metrics', message: 'At most 64 metrics.' },
    ]);
  });

  it('sends only the parameters the schema declares', () => {
    const state = sweeping(initialForm(SCHEMA, { n: 50, other: 1 }), 'beta');
    expect(planSweep(SCHEMA, state, null).spec.params).toEqual({
      n: 50,
      wrap: true,
      layout: 'random',
    });
  });
});

describe('sweepRunLimit', () => {
  it("takes the lower of the workspace's and the server's caps", () => {
    expect(sweepRunLimit(null, null)).toBeNull();
    expect(sweepRunLimit(200, null)).toBe(200);
    expect(sweepRunLimit(null, 500)).toBe(500);
    expect(sweepRunLimit(800, 500)).toBe(500);
  });
});

describe('the estimate', () => {
  it('starts from the newest ended server run with a duration, else a browser run', () => {
    const runs = [
      run({ id: 'browser', kind: 'browser', createdAtUtc: '2026-11-03T00:00:00Z' }),
      run({ id: 'old', createdAtUtc: '2026-11-01T00:00:00Z' }),
      run({ id: 'running', status: 'running', createdAtUtc: '2026-11-04T00:00:00Z' }),
      run({ id: 'failed', status: 'failed', createdAtUtc: '2026-11-04T00:00:00Z' }),
      run({ id: 'new', createdAtUtc: '2026-11-02T00:00:00Z' }),
    ];
    expect(estimateBase(runs)?.id).toBe('new');
    expect(estimateBase([runs[0]])?.id).toBe('browser');
    expect(estimateBase([run({ durationSeconds: null })])).toBeNull();
    expect(estimateBase([])).toBeNull();
  });

  it("scales the base run's duration to the sweep's steps, on one core per run", () => {
    const base = run({ durationSeconds: 3, stepsCompleted: 600 });
    expect(estimateSweep(base, 30, null, 60)).toEqual({ perRunSeconds: 3, cpuSeconds: 90 });
    expect(estimateSweep(base, 30, 1200, 60)).toEqual({ perRunSeconds: 6, cpuSeconds: 180 });
  });

  it('caps each run at its time limit, and has nothing to go on without a base run', () => {
    const base = run({ durationSeconds: 30, stepsCompleted: 100 });
    expect(estimateSweep(base, 10, 1000, 60)).toEqual({ perRunSeconds: 60, cpuSeconds: 600 });
    expect(estimateSweep(null, 10, null, 60)).toBeNull();
  });

  it('counts the cores each run asks for', () => {
    const base = run({ durationSeconds: 3, stepsCompleted: 600 });
    expect(estimateSweep(base, 10, null, 600, 2)).toEqual({ perRunSeconds: 3, cpuSeconds: 60 });
  });

  it('reads CPU time in seconds, minutes or hours', () => {
    expect(formatCpu(90)).toBe('90 CPU-seconds');
    expect(formatCpu(840)).toBe('about 14 CPU-minutes');
    expect(formatCpu(9000)).toBe('about 2.5 CPU-hours');
  });
});

describe('refineForm', () => {
  const grid: SweepSpec = {
    axes: { beta: [0.1, 0.2, 0.3, 0.4, 0.5], layout: ['random', 'ring'] },
    mode: 'grid',
    seeds: 3,
    params: { n: 500, wrap: false },
    steps: 400,
    metrics: ['infected'],
    kind: 'quick',
  };
  const setting = (state: SweepFormState, name: string) =>
    state.params.find((s) => s.name === name)!;

  it('narrows a swept number to the values next to the point, keeping it at the centre', () => {
    const state = refineForm(SCHEMA, grid, { beta: 0.3, layout: 'ring' }, null);
    expect(setting(state, 'beta')).toMatchObject({
      swept: true,
      axisMode: 'range',
      from: 0.2,
      to: 0.4,
      count: 5,
      log: false,
      value: 0.3,
    });
    const plan = planSweep(SCHEMA, state, null);
    expect(plan.problems).toEqual([]);
    expect(plan.spec.axes).toEqual({ beta: [0.2, 0.25, 0.3, 0.35, 0.4] });
  });

  it("fixes a swept choice at the point's, and keeps what the sweep held fixed", () => {
    const state = refineForm(SCHEMA, grid, { beta: 0.3, layout: 'ring' }, { n: 50 });
    expect(setting(state, 'layout')).toMatchObject({ swept: false, value: 'ring' });
    expect(setting(state, 'n')).toMatchObject({ swept: false, value: 500 });
    expect(setting(state, 'wrap')).toMatchObject({ swept: false, value: false });
    expect(state).toMatchObject({
      mode: 'grid',
      seedsMode: 'count',
      seedCount: 3,
      steps: 400,
      dt: null,
      kind: 'quick',
      metrics: ['infected'],
    });
  });

  it("starts a parameter the sweep didn't know from the values given", () => {
    const state = refineForm(SCHEMA, { ...grid, params: {} }, { beta: 0.3 }, { n: 50 });
    expect(setting(state, 'n')).toMatchObject({ swept: false, value: 50 });
    expect(setting(state, 'wrap')).toMatchObject({ swept: false, value: true });
  });

  it("reaches past an end of the range by a step, within the parameter's bounds", () => {
    expect(setting(refineForm(SCHEMA, grid, { beta: 0.5 }, null), 'beta')).toMatchObject({
      from: 0.4,
      to: 0.6,
    });
    const bounded = refineForm(
      SCHEMA,
      { ...grid, axes: { beta: [0.6, 0.8, 1] } },
      { beta: 1 },
      null
    );
    expect(setting(bounded, 'beta')).toMatchObject({ from: 0.8, to: 1 });
    const floor = refineForm(SCHEMA, { ...grid, axes: { beta: [0, 0.5, 1] } }, { beta: 0 }, null);
    expect(setting(floor, 'beta')).toMatchObject({ from: 0, to: 0.5 });
  });

  it('keeps a log scale, and a larger grid its size (odd)', () => {
    const logSchema: ParamJSON[] = [{ name: 'rate', kind: 'number', default: 1, min: 0 }];
    const spec: SweepSpec = {
      axes: { rate: rangeValues(0.001, 1000, 7, true) },
      mode: 'grid',
      seeds: 1,
    };
    expect(setting(refineForm(logSchema, spec, { rate: 1 }, null), 'rate')).toMatchObject({
      from: 0.1,
      to: 10,
      count: 7,
      log: true,
    });
    // At the low end: a step below, by ratio.
    expect(setting(refineForm(logSchema, spec, { rate: 0.001 }, null), 'rate')).toMatchObject({
      from: 0.0001,
      to: 0.01,
    });
    const wide: SweepSpec = { axes: { rate: rangeValues(1, 2, 10) }, mode: 'grid', seeds: 1 };
    expect(setting(refineForm(logSchema, wide, { rate: 1.5555555555 }, null), 'rate').count).toBe(
      11
    );
  });

  it('keeps an integer range whole, with at most one value per whole number', () => {
    const spec: SweepSpec = { axes: { n: [100, 102, 104] }, mode: 'grid', seeds: 1 };
    const state = refineForm(SCHEMA, spec, { n: 102 }, null);
    expect(setting(state, 'n')).toMatchObject({ from: 100, to: 104, count: 5 });
    const tight = refineForm(SCHEMA, { ...spec, axes: { n: [10, 11, 12] } }, { n: 11 }, null);
    expect(setting(tight, 'n')).toMatchObject({ from: 10, to: 12, count: 3 });
    expect(planSweep(SCHEMA, tight, null).spec.axes).toEqual({ n: [10, 11, 12] });
  });

  it("shrinks a random sweep's range to a quarter of its width around the point", () => {
    const spec: SweepSpec = {
      axes: { beta: { from: 0, to: 0.8 }, n: { from: 10, to: 1010, integer: true } },
      mode: 'random',
      samples: 40,
      seeds: [7, 9],
      kind: 'batch',
      timeLimitSeconds: 1200,
      cpuMillicores: 500,
      memoryMb: 1024,
    };
    const state = refineForm(SCHEMA, spec, { beta: 0.4, n: 500.5 }, null);
    expect(setting(state, 'beta')).toMatchObject({ swept: true, from: 0.3, to: 0.5 });
    expect(setting(state, 'n')).toMatchObject({ swept: true, from: 375, to: 626 });
    expect(state).toMatchObject({
      mode: 'random',
      samples: 40,
      seedsMode: 'list',
      seedList: '7, 9',
      kind: 'batch',
      minutes: 20,
      cores: 0.5,
      memoryMb: 1024,
    });
  });

  it('searches again in a quarter of the ranges, for the same goal', () => {
    const spec: SweepSpec = {
      axes: { beta: { from: 0, to: 0.8 } },
      mode: 'search',
      samples: 40,
      goal: { metric: 'peak', aim: 200 },
      seeds: [1],
    };
    const state = refineForm(SCHEMA, spec, { beta: 0.4 }, null);
    expect(state).toMatchObject({
      mode: 'search',
      tries: 40,
      samples: 20,
      goal: { metric: 'peak', aim: 'near', target: 200 },
    });
    expect(state.params[0]).toMatchObject({ swept: true, from: 0.3, to: 0.5 });
  });

  it('leaves a number fixed when the sweep ran one value of it', () => {
    const spec: SweepSpec = {
      axes: { beta: [0.3], layout: ['grid', 'ring'] },
      mode: 'grid',
      seeds: 1,
    };
    expect(
      setting(refineForm(SCHEMA, spec, { beta: 0.3, layout: 'grid' }, null), 'beta')
    ).toMatchObject({
      swept: false,
      value: 0.3,
    });
    expect(refinableSpec(spec)).toBe(false);
    expect(refinableSpec(grid)).toBe(true);
    expect(refinableSpec({ axes: { beta: { from: 0, to: 1 } }, mode: 'random', seeds: 1 })).toBe(
      true
    );
  });
});
