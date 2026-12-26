import { formatNumber } from '@jagveerllc/platform/i18n';
import type {
  ParamJSON,
  ParamValue,
  ParamValues,
  Run,
  SweepAxis,
  SweepGoal,
  SweepSpec,
} from '@/api/types';

/** The most points a range may have, and the most random samples (the server's own caps still apply). */
export const MAX_AXIS_COUNT = 1000;
export const MAX_SAMPLES = 100_000;
/** The server's caps on a spec (C15): swept parameters, values per list, metrics. */
export const MAX_AXES = 16;
export const MAX_VALUES = 1000;
export const MAX_METRICS = 64;
export const MAX_SEEDS = 1000;
const MAX_SEED = 2 ** 32 - 1;
const MAX_STEPS = 1_000_000;
/** A batch run's floor of CPU and memory (the backend's), and its defaults (`Runs:Batch:*`). */
const MIN_CORES = 0.1;
const MIN_MEMORY_MB = 128;
export const BATCH_DEFAULTS = { minutes: 10, cores: 1, memoryMb: 2048 } as const;

/** What a batch sweep's runs may ask for: the server's caps, and the workspace's `max_run_minutes`. */
export interface BatchCaps {
  maxMinutes: number;
  maxCores: number;
  maxMemoryMb: number;
}

/** How one parameter takes part: fixed at `value`, or swept over a range, a list of numbers, or picked options. */
export interface ParamSetting {
  name: string;
  swept: boolean;
  /** The fixed value. */
  value: ParamValue;
  /** Numbers: a range (`from`, `to`, `count`, `log`) or a list (`valuesText`, comma-separated). */
  axisMode: 'range' | 'values';
  from: number | null;
  to: number | null;
  count: number | null;
  log: boolean;
  valuesText: string;
  /** Choices and booleans: the values to sweep over. */
  picked: ParamValue[];
}

export interface SweepFormState {
  params: ParamSetting[];
  mode: SweepSpec['mode'];
  /** Random mode: the points to draw. */
  samples: number | null;
  /** Search mode: the settings to try, and the number to look for (`target` with `near`). */
  tries: number | null;
  goal: { metric: string; aim: 'lowest' | 'highest' | 'near'; target: number | null };
  /** Seeds 1..`seedCount`, or the seeds in `seedList` (comma-separated). */
  seedsMode: 'count' | 'list';
  seedCount: number | null;
  seedList: string;
  /** Null: the simulation's `cx.settings`. */
  steps: number | null;
  dt: number | null;
  kind: 'quick' | 'batch';
  /** Batch only: each run's time limit, CPU and memory. */
  minutes: number | null;
  cores: number | null;
  memoryMb: number | null;
  metrics: string[];
}

/** A problem with the form; `field` is `param:<name>`, `samples`, `tries`, `goal`, `seeds`, `steps`, `dt`, `axes` or `limit`. */
export interface SweepProblem {
  field: string;
  message: string;
}

/** What the form would start: the spec, the values of each axis (for the preview), and its size. */
export interface SweepPlan {
  spec: SweepSpec;
  /** Each swept parameter's values in a grid (otherwise the bounds or the list that points come from). */
  axes: { name: string; values: ParamValue[]; range: boolean }[];
  points: number;
  seeds: number;
  runs: number;
  problems: SweepProblem[];
}

function isNumeric(param: ParamJSON): boolean {
  return param.kind === 'number' || param.kind === 'integer';
}

/** The values a choice or boolean parameter can take. */
export function paramOptions(param: ParamJSON): ParamValue[] {
  if (param.kind === 'boolean') return [false, true];
  if (param.kind === 'choice') return [...(param.options ?? [])];
  return [];
}

/**
 * A parameter's starting setting: fixed at `value` (the editor's, else the default). Its range starts at the
 * parameter's bounds when it has them, else around the default.
 */
export function initialSetting(param: ParamJSON, value?: ParamValue): ParamSetting {
  const fixed = value ?? param.default;
  const base = typeof param.default === 'number' ? param.default : 0;
  const from = param.min ?? (param.max !== undefined ? Math.min(base, param.max) : base);
  let to = param.max ?? (base === 0 ? 1 : base * 2);
  if (to <= from) to = from + 1;
  return {
    name: param.name,
    swept: false,
    value: fixed,
    axisMode: 'range',
    from: isNumeric(param) ? from : null,
    to: isNumeric(param) ? to : null,
    count: isNumeric(param) ? 5 : null,
    log: false,
    valuesText: isNumeric(param) ? String(fixed) : '',
    picked: paramOptions(param),
  };
}

/** The form's starting state: every parameter fixed, a grid with 3 seeds, the simulation's own steps and dt. */
export function initialForm(
  schema: readonly ParamJSON[],
  values: ParamValues | null
): SweepFormState {
  return {
    params: schema.map((param) => initialSetting(param, values?.[param.name])),
    mode: 'grid',
    samples: 20,
    tries: 60,
    goal: { metric: '', aim: 'lowest', target: null },
    seedsMode: 'count',
    seedCount: 3,
    seedList: '',
    steps: null,
    dt: null,
    kind: 'quick',
    minutes: BATCH_DEFAULTS.minutes,
    cores: BATCH_DEFAULTS.cores,
    memoryMb: BATCH_DEFAULTS.memoryMb,
    metrics: [],
  };
}

/** A number to 12 significant digits, so `0.1 + 0.2` reads 0.3 in a spec and a table. */
export function tidy(value: number): number {
  return Number.isFinite(value) && value !== 0 ? Number(value.toPrecision(12)) : value;
}

/**
 * `count` values from `from` to `to`, evenly spaced or (with `log`) evenly on a log scale. Integers are rounded,
 * and a value that rounding repeats is kept once.
 */
export function rangeValues(
  from: number,
  to: number,
  count: number,
  log = false,
  integer = false
): number[] {
  const values: number[] = [];
  for (let i = 0; i < count; i++) {
    const u = count === 1 ? 0 : i / (count - 1);
    const raw = log ? from * Math.pow(to / from, u) : from + (to - from) * u;
    // The ends are exact, not the last step of a sum.
    const value = i === 0 ? from : i === count - 1 ? to : raw;
    values.push(integer ? Math.round(value) : tidy(value));
  }
  return integer ? [...new Set(values)] : values;
}

/** Evenly spaced on a log scale (and not evenly on a linear one): a log range was swept. */
export function looksLogSpaced(values: readonly unknown[]): boolean {
  const nums = values.filter((v): v is number => typeof v === 'number');
  if (nums.length < 3 || nums.length !== values.length || nums.some((v) => v <= 0)) return false;
  const sorted = [...nums].sort((a, b) => a - b);
  const ratio = sorted[1] / sorted[0];
  const step = sorted[1] - sorted[0];
  const even = (got: number, want: number) => Math.abs(got - want) <= Math.abs(want) * 1e-3;
  let geometric = ratio > 1;
  let linear = true;
  for (let i = 2; i < sorted.length; i++) {
    if (!even(sorted[i] / sorted[i - 1], ratio)) geometric = false;
    if (!even(sorted[i] - sorted[i - 1], step)) linear = false;
  }
  return geometric && !linear;
}

/** Comma- or space-separated numbers; null when one isn't a number. */
export function parseNumberList(text: string): number[] | null {
  const parts = text
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const numbers = parts.map((part) => Number(part));
  return numbers.every((n) => Number.isFinite(n)) ? numbers : null;
}

function within(param: ParamJSON, value: number): boolean {
  return (
    (param.min === undefined || value >= param.min) &&
    (param.max === undefined || value <= param.max)
  );
}

function boundsText(param: ParamJSON): string {
  if (param.min !== undefined && param.max !== undefined)
    return `from ${param.min} to ${param.max}`;
  if (param.min !== undefined) return `at least ${param.min}`;
  return `at most ${param.max}`;
}

interface AxisResult {
  axis?: SweepAxis;
  values: ParamValue[];
  range: boolean;
  problem?: string;
}

/** A swept parameter's axis: what goes in the spec, and the values a grid would run. */
export function axisFor(
  param: ParamJSON,
  setting: ParamSetting,
  mode: SweepSpec['mode']
): AxisResult {
  if (!isNumeric(param)) {
    const options = paramOptions(param);
    const picked = options.filter((option) => setting.picked.includes(option));
    if (picked.length === 0)
      return { values: [], range: false, problem: 'Pick at least one value.' };
    return { axis: picked, values: picked, range: false };
  }
  const integer = param.kind === 'integer';
  if (setting.axisMode === 'values') {
    const list = parseNumberList(setting.valuesText);
    if (list === null)
      return { values: [], range: false, problem: 'The values are numbers, separated by commas.' };
    if (list.length === 0) return { values: [], range: false, problem: 'Give at least one value.' };
    const values = [...new Set(list.map((n) => (integer ? Math.round(n) : n)))];
    if (values.length > MAX_VALUES)
      return { values: [], range: false, problem: `At most ${MAX_VALUES} values.` };
    if (!values.every((n) => within(param, n)))
      return { values: [], range: false, problem: `Each value is ${boundsText(param)}.` };
    return { axis: values, values, range: false };
  }
  const { from, to, count, log } = setting;
  if (from === null || to === null)
    return { values: [], range: true, problem: 'Give both ends of the range.' };
  if (!within(param, from) || !within(param, to))
    return { values: [], range: true, problem: `The range is ${boundsText(param)}.` };
  if (from === to)
    return { values: [], range: true, problem: 'The range needs two different ends.' };
  if (log && (from <= 0 || to <= 0))
    return { values: [], range: true, problem: 'A log scale needs both ends above 0.' };
  if (mode !== 'grid') {
    // The points come from anywhere in the range; its count doesn't matter.
    const axis = { from, to, count: count ?? 2, ...(log ? { log: true } : {}) };
    return { axis, values: [from, to], range: true };
  }
  if (count === null || !Number.isInteger(count) || count < 1 || count > MAX_AXIS_COUNT)
    return {
      values: [],
      range: true,
      problem: `The count is a whole number from 1 to ${MAX_AXIS_COUNT}.`,
    };
  // A grid runs the exact values the preview shows, so the spec lists them.
  const values = rangeValues(from, to, count, log, integer);
  return { axis: values, values, range: true };
}

/** The seeds: 1..k, or a list of whole numbers from 0 to 2^32-1. */
export function seedsFor(state: SweepFormState): {
  seeds?: number | number[];
  count: number;
  problem?: string;
} {
  if (state.seedsMode === 'count') {
    const k = state.seedCount;
    if (k === null || !Number.isInteger(k) || k < 1 || k > MAX_SEEDS)
      return { count: 0, problem: `Seeds is a whole number from 1 to ${MAX_SEEDS}.` };
    return { seeds: k, count: k };
  }
  const list = parseNumberList(state.seedList);
  if (
    list === null ||
    list.length === 0 ||
    !list.every((n) => Number.isInteger(n) && n >= 0 && n <= MAX_SEED)
  )
    return {
      count: 0,
      problem: 'The seeds are whole numbers from 0 to 4294967295, separated by commas.',
    };
  const seeds = [...new Set(list)];
  if (seeds.length > MAX_SEEDS) return { count: 0, problem: `At most ${MAX_SEEDS} seeds.` };
  return { seeds, count: seeds.length };
}

/** What the form's search looks for, or what's missing. */
function goalFor({ goal }: SweepFormState): { goal?: SweepGoal; problem?: string } {
  const metric = goal.metric.trim();
  if (!metric) return { problem: 'Name the number to look for.' };
  if (goal.aim !== 'near') return { goal: { metric, aim: goal.aim } };
  if (goal.target === null) return { problem: 'Give the number to come near.' };
  return { goal: { metric, aim: goal.target } };
}

/**
 * The sweep the form describes, its size, and what's wrong with it. `limit` is the most runs a sweep may have
 * (null: no cap). The fixed parameters go in `params` (only those the schema declares).
 */
export function planSweep(
  schema: readonly ParamJSON[],
  state: SweepFormState,
  limit: number | null,
  caps: BatchCaps | null = null
): SweepPlan {
  const problems: SweepProblem[] = [];
  const axes: SweepPlan['axes'] = [];
  const specAxes: Record<string, SweepAxis> = {};
  const params: ParamValues = {};
  const settings = new Map(state.params.map((setting) => [setting.name, setting]));

  for (const param of schema) {
    const setting = settings.get(param.name) ?? initialSetting(param);
    if (!setting.swept) {
      params[param.name] = setting.value;
      continue;
    }
    const result = axisFor(param, setting, state.mode);
    if (result.problem) {
      problems.push({ field: `param:${param.name}`, message: result.problem });
      continue;
    }
    specAxes[param.name] = result.axis!;
    axes.push({ name: param.name, values: result.values, range: result.range });
  }
  const sweptCount = state.params.filter(
    (s) => s.swept && schema.some((p) => p.name === s.name)
  ).length;
  if (sweptCount === 0)
    problems.push({ field: 'axes', message: 'Pick at least one parameter to sweep.' });
  else if (sweptCount > MAX_AXES)
    problems.push({ field: 'axes', message: `A sweep varies at most ${MAX_AXES} parameters.` });

  let points = 0;
  const search = state.mode === 'search' ? goalFor(state) : null;
  if (search?.problem) problems.push({ field: 'goal', message: search.problem });
  const samples = state.mode === 'search' ? state.tries : state.samples;
  if (state.mode !== 'grid') {
    if (samples === null || !Number.isInteger(samples) || samples < 1 || samples > MAX_SAMPLES)
      problems.push(
        state.mode === 'search'
          ? { field: 'tries', message: `Tries is a whole number from 1 to ${MAX_SAMPLES}.` }
          : { field: 'samples', message: `Samples is a whole number from 1 to ${MAX_SAMPLES}.` }
      );
    else points = samples;
  } else {
    points =
      axes.length === sweptCount && sweptCount > 0
        ? axes.reduce((n, a) => n * a.values.length, 1)
        : 0;
  }

  const seeds = seedsFor(state);
  if (seeds.problem) problems.push({ field: 'seeds', message: seeds.problem });

  const steps = state.steps;
  if (steps !== null && (!Number.isInteger(steps) || steps < 1 || steps > MAX_STEPS))
    problems.push({ field: 'steps', message: 'Steps is a whole number from 1 to 1,000,000.' });
  const dt = state.dt;
  if (dt !== null && !(dt > 0 && Number.isFinite(dt)))
    problems.push({ field: 'dt', message: 'dt is a positive number.' });

  if (state.metrics.length > MAX_METRICS)
    problems.push({ field: 'metrics', message: `At most ${MAX_METRICS} metrics.` });

  const batch = state.kind === 'batch' ? batchProblem(state, caps) : null;
  if (batch) problems.push({ field: 'resources', message: batch });

  const runs = points * seeds.count;
  if (limit !== null && runs > limit)
    problems.push({
      field: 'limit',
      message: `That's ${formatNumber(runs)} runs, more than the ${formatNumber(limit)} a sweep may have here. ${state.mode === 'search' ? 'Use fewer tries or seeds.' : 'Sweep fewer values or seeds.'}`,
    });

  const spec: SweepSpec = {
    axes: specAxes,
    mode: state.mode,
    ...(state.mode !== 'grid' && samples !== null ? { samples } : {}),
    ...(search?.goal ? { goal: search.goal } : {}),
    seeds: seeds.seeds ?? 1,
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...(steps !== null ? { steps } : {}),
    ...(dt !== null ? { dt } : {}),
    kind: state.kind,
    ...(state.kind === 'batch' &&
    state.minutes !== null &&
    state.cores !== null &&
    state.memoryMb !== null
      ? {
          timeLimitSeconds: state.minutes * 60,
          cpuMillicores: Math.round(state.cores * 1000),
          memoryMb: state.memoryMb,
        }
      : {}),
    ...(state.metrics.length > 0 ? { metrics: [...state.metrics] } : {}),
  };
  return { spec, axes, points, seeds: seeds.count, runs, problems };
}

/** What's wrong with a batch sweep's resources, as the batch run form says it. */
function batchProblem(state: SweepFormState, caps: BatchCaps | null): string | null {
  const maxMinutes = caps?.maxMinutes ?? 60;
  if (maxMinutes < 1) return "This workspace's plan doesn't allow server runs this long.";
  const { minutes, cores, memoryMb } = state;
  if (minutes === null || !Number.isInteger(minutes) || minutes < 1 || minutes > maxMinutes)
    return `The time limit is a whole number of minutes from 1 to ${maxMinutes}.`;
  const maxCores = caps?.maxCores ?? 4;
  if (cores === null || cores < MIN_CORES || cores > maxCores)
    return `CPU is ${MIN_CORES} to ${maxCores} cores.`;
  const maxMemory = caps?.maxMemoryMb ?? 8192;
  if (
    memoryMb === null ||
    !Number.isInteger(memoryMb) ||
    memoryMb < MIN_MEMORY_MB ||
    memoryMb > maxMemory
  )
    return `Memory is ${MIN_MEMORY_MB} to ${maxMemory} MB.`;
  return null;
}

/** The most runs a sweep may have: the lower of the workspace's `max_sweep_runs` and the server's cap. */
export function sweepRunLimit(
  workspaceLimit: number | null,
  serverLimit: number | null
): number | null {
  const limits = [workspaceLimit, serverLimit].filter((n): n is number => n !== null && n >= 0);
  return limits.length > 0 ? Math.min(...limits) : null;
}

/** The run an estimate starts from: the newest ended server run with a duration, else the newest browser run. */
export function estimateBase(runs: readonly Run[]): Run | null {
  const timed = runs
    .filter(
      (run) => run.durationSeconds !== null && run.durationSeconds > 0 && run.stepsCompleted > 0
    )
    .filter((run) => run.status === 'completed' || run.status === 'time_limit')
    .sort((a, b) => Date.parse(b.createdAtUtc) - Date.parse(a.createdAtUtc));
  return timed.find((run) => run.kind !== 'browser') ?? timed[0] ?? null;
}

export interface SweepEstimate {
  /** Seconds one run takes, scaled from the base run by steps. */
  perRunSeconds: number;
  /** CPU-seconds for every run (on `cores` each), at most each run's time limit. */
  cpuSeconds: number;
}

/**
 * CPU-seconds the sweep would use: the base run's duration scaled to the sweep's steps (`steps`, else the base
 * run's), each run capped at `timeLimitSeconds`, times the cores each run asks for (1 for quick runs). Usage
 * counts the CPU a run reports, at most what it asked for, so with several cores this is an upper estimate.
 * Null without a base run.
 */
export function estimateSweep(
  base: Run | null,
  runs: number,
  steps: number | null,
  timeLimitSeconds: number | null,
  cores = 1
): SweepEstimate | null {
  if (!base || base.durationSeconds === null || base.stepsCompleted <= 0) return null;
  const scale = steps !== null ? steps / base.stepsCompleted : 1;
  let perRun = base.durationSeconds * scale;
  if (timeLimitSeconds !== null) perRun = Math.min(perRun, timeLimitSeconds);
  return { perRunSeconds: perRun, cpuSeconds: Math.ceil(perRun * cores * runs) };
}

/** `850 CPU-seconds`, `about 14 CPU-minutes`, `about 2.5 CPU-hours`. */
export function formatCpu(seconds: number): string {
  if (seconds < 120) return `${Math.ceil(seconds)} CPU-seconds`;
  if (seconds < 7200) return `about ${Math.round(seconds / 60)} CPU-minutes`;
  return `about ${Math.round((seconds / 3600) * 10) / 10} CPU-hours`;
}

/** A parameter value as text: numbers as numbers, text as is, booleans as true/false. */
export function valueText(value: ParamValue | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(tidy(value));
  return String(value);
}

/** The distinct numbers of a list, sorted; null when an entry isn't a number. */
function numberList(values: readonly ParamValue[]): number[] | null {
  if (!values.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return [...new Set(values as number[])].sort((a, b) => a - b);
}

/** A sweep varied a number over two or more values: a refinement has something to narrow. */
export function refinableSpec(spec: SweepSpec): boolean {
  return Object.values(spec.axes ?? {}).some((axis) =>
    Array.isArray(axis) ? (numberList(axis)?.length ?? 0) >= 2 : axis.from !== axis.to
  );
}

/** `value` within the parameter's bounds. */
function clamp(param: ParamJSON, value: number): number {
  if (param.min !== undefined && value < param.min) return param.min;
  if (param.max !== undefined && value > param.max) return param.max;
  return value;
}

/**
 * The narrower range around `value` for one numeric axis, or null when there is nothing to narrow (the sweep ran
 * one value). A list (or a grid's range) narrows to the values next to it on either side; at an end of the list
 * the range reaches as far past it as the next value is inside (within the parameter's bounds), since the best
 * may lie beyond what was swept. The range of a random sweep or a search shrinks to a quarter of its width, centred on
 * the value.
 */
function refinedRange(
  param: ParamJSON,
  axis: SweepAxis,
  mode: SweepSpec['mode'],
  value: number
): { from: number; to: number; count: number; log: boolean } | null {
  const integer = param.kind === 'integer';
  let from: number;
  let to: number;
  let log: boolean;
  let count = 5;
  if (!Array.isArray(axis) && mode !== 'grid') {
    log = axis.log === true && axis.from > 0 && axis.to > 0;
    if (log) {
      const ratio = Math.pow(axis.to / axis.from, 1 / 8);
      from = value / ratio;
      to = value * ratio;
    } else {
      const half = Math.abs(axis.to - axis.from) / 8;
      from = value - half;
      to = value + half;
    }
  } else {
    const values = Array.isArray(axis)
      ? numberList(axis)
      : rangeValues(axis.from, axis.to, axis.count ?? 2, axis.log === true, integer);
    if (!values || values.length < 2) return null;
    log = Array.isArray(axis) ? looksLogSpaced(values) : axis.log === true;
    // The value the point ran, or the nearest the axis has.
    let at = 0;
    values.forEach((v, i) => {
      if (Math.abs(v - value) < Math.abs(values[at] - value)) at = i;
    });
    const below = values[at - 1];
    const above = values[at + 1];
    from = below ?? (log ? (value * value) / above : 2 * value - above);
    to = above ?? (log ? (value * value) / below : 2 * value - below);
    // Odd, so an evenly spaced grid keeps the point at its centre.
    count = Math.min(MAX_AXIS_COUNT, Math.max(5, values.length | 1));
  }
  from = clamp(param, tidy(from));
  to = clamp(param, tidy(to));
  if (log && from <= 0) from = Math.min(value, to);
  if (integer) {
    from = Math.floor(from);
    to = Math.ceil(to);
    count = Math.min(count, to - from + 1);
  }
  return from < to ? { from, to, count, log } : null;
}

/**
 * A new sweep that zooms in on one point of `spec`'s (its parameters, `point`): each swept number narrowed around
 * the point's value (`refinedRange`), each swept choice or boolean fixed at the point's; the mode, seeds, steps,
 * dt, kind, resources and metrics as the sweep had them. Parameters the sweep held fixed keep their values, and
 * ones it didn't know (the code gained them since) start from `values`, else their defaults.
 */
export function refineForm(
  schema: readonly ParamJSON[],
  spec: SweepSpec,
  point: ParamValues,
  values: ParamValues | null
): SweepFormState {
  const base = initialForm(schema, values);
  const params = schema.map((param) => {
    const axis = spec.axes?.[param.name];
    const ran = point[param.name];
    if (axis === undefined)
      return initialSetting(param, spec.params?.[param.name] ?? values?.[param.name]);
    const setting = initialSetting(param, ran ?? values?.[param.name]);
    if (!isNumeric(param) || typeof ran !== 'number') return setting;
    const range = refinedRange(param, axis, spec.mode, ran);
    return range ? { ...setting, swept: true, axisMode: 'range' as const, ...range } : setting;
  });
  const seedList = Array.isArray(spec.seeds) ? spec.seeds : null;
  const batch = spec.kind === 'batch';
  const aim = spec.goal?.aim ?? 'lowest';
  return {
    ...base,
    params,
    mode: spec.mode,
    ...(spec.samples ? { [spec.mode === 'search' ? 'tries' : 'samples']: spec.samples } : {}),
    ...(spec.goal
      ? {
          goal:
            typeof aim === 'number'
              ? { metric: spec.goal.metric, aim: 'near', target: aim }
              : { metric: spec.goal.metric, aim, target: null },
        }
      : {}),
    seedsMode: seedList ? 'list' : 'count',
    seedCount: seedList ? base.seedCount : (spec.seeds as number),
    seedList: seedList ? seedList.join(', ') : '',
    steps: spec.steps ?? null,
    dt: spec.dt ?? null,
    kind: batch ? 'batch' : 'quick',
    minutes:
      batch && spec.timeLimitSeconds
        ? Math.max(1, Math.round(spec.timeLimitSeconds / 60))
        : base.minutes,
    cores: batch && spec.cpuMillicores ? spec.cpuMillicores / 1000 : base.cores,
    memoryMb: batch && spec.memoryMb ? spec.memoryMb : base.memoryMb,
    metrics: [...(spec.metrics ?? [])],
  };
}
