import type { Sweep, SweepRunRow } from '@/api/types';
import { eligible, type BestGoal, type SweepPoint } from './sweep-results';

export type Objective = BestGoal | 'atMost' | 'atLeast' | null;
export interface ExperimentView {
  metric: string;
  goal: Objective;
  target: number | null;
  baseline: number;
}

export interface Scenario {
  point: SweepPoint;
  rows: Map<number, SweepRunRow>;
  valid: number;
  met: number | null;
  complete: boolean;
  delta: number | null;
}

export function isThreshold(goal: Objective): boolean {
  return goal === 'atMost' || goal === 'atLeast';
}

/** The same inclusion rule for chart, summary, per-seed strip and report. */
export function outcome(row: SweepRunRow | undefined, metric: string): number | null {
  const value = row?.values[metric];
  return row && eligible(row) && typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function hit(value: number | null, view: ExperimentView): boolean | null {
  if (value === null || view.target === null || !Number.isFinite(view.target)) return null;
  return view.goal === 'atMost'
    ? value <= view.target
    : view.goal === 'atLeast'
      ? value >= view.target
      : null;
}

export function experiment(sweep: Sweep, points: SweepPoint[], view: ExperimentView) {
  const seeds = Array.isArray(sweep.spec.seeds)
    ? sweep.spec.seeds
    : Array.from({ length: sweep.spec.seeds }, (_, i) => i + 1);
  const { metric, goal, target } = view;
  const threshold = isThreshold(goal);
  const targetSet = threshold && target !== null && Number.isFinite(target);
  let timedOut = 0;
  let excluded = 0;
  let missing = 0;
  let mixed = false;
  let included = 0;
  let endpoint: SweepRunRow['horizon'];
  const results: Scenario[] = points.map((point) => {
    const rows = new Map<number, SweepRunRow>();
    let met = 0;
    let valid = 0;
    for (const row of point.runs) {
      rows.set(row.seed, row);
      if (row.status === 'time_limit') timedOut++;
      if (row.status !== 'completed') continue;
      if (!eligible(row)) {
        excluded++;
        if (row.eligibility === 'mixed') mixed = true;
        continue;
      }
      endpoint ??= row.horizon;
      const value = outcome(row, metric);
      if (value === null) missing++;
      else {
        valid++;
        if (hit(value, view)) met++;
      }
    }
    included += valid;
    const complete =
      valid === seeds.length &&
      rows.size === seeds.length &&
      point.runs.length === seeds.length &&
      seeds.every((seed) => rows.has(seed));
    return { point, rows, valid, met: targetSet ? met : null, complete, delta: null };
  });
  const baseline = results.find((r) => r.point.point === view.baseline) ?? results[0];
  // A delta compares means over identical seed sets, never different incomplete samples.
  const baseMean = baseline?.point.stats[metric]?.mean;
  if (baseline?.complete && baseMean !== undefined) {
    for (const r of results) {
      const mean = r.point.stats[metric]?.mean;
      if (r.complete && mean !== undefined && Number.isFinite(mean - baseMean))
        r.delta = mean - baseMean;
    }
  }
  // Ranking an unfinished sweep or just the survivors of an uneven batch can select a false winner.
  const comparable =
    sweep.status === 'completed' &&
    included === sweep.total &&
    !mixed &&
    seeds.length > 0 &&
    results.length * seeds.length === sweep.total &&
    results.every((r) => r.complete);
  const leaders: Scenario[] = [];
  if (goal !== null && comparable && (!threshold || targetSet)) {
    let best = -Infinity;
    for (const r of results) {
      const mean = r.point.stats[metric]?.mean;
      if (mean === undefined) continue;
      const score = r.met ?? (goal === 'min' ? -mean : mean);
      if (score > best) {
        best = score;
        leaders.length = 0;
      }
      if (score === best) leaders.push(r);
    }
  }
  return {
    view,
    results,
    seeds,
    baseline,
    leaders,
    comparable,
    included,
    excluded,
    timedOut,
    missing,
    mixed,
    endpoint,
  };
}

export type Experiment = ReturnType<typeof experiment>;

/** Only inert view settings. Never carry a token, an executable action or a signed file link. */
export function parseExperiment(
  text: string | null,
  points: SweepPoint[],
  metrics: string[]
): ExperimentView | null {
  if (!text || text.length > 1024) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;
    const { metric, goal, target, baseline } = parsed as ExperimentView;
    if (
      !metrics.includes(metric) ||
      ![null, 'min', 'max', 'atMost', 'atLeast'].includes(goal) ||
      !(target === null || (typeof target === 'number' && Number.isFinite(target))) ||
      !points.some((point) => point.point === baseline)
    )
      return null;
    return { metric, goal, target, baseline };
  } catch {
    return null;
  }
}

/** A snapshot of the visible metric, including every status, interval and missing observation. */
export function experimentReport(sweep: Sweep, analysis: Experiment) {
  return {
    format: 'chaox-experiment/1',
    sweepId: sweep.id,
    simulationVersionId: sweep.simulationVersionId,
    codeSha256: sweep.codeSha256,
    status: sweep.status,
    total: sweep.total,
    spec: sweep.spec,
    view: analysis.view,
    comparable: analysis.comparable,
    leaders: analysis.leaders.map((r) => r.point.point),
    scenarios: analysis.results.map((r) => ({
      point: r.point.point,
      params: r.point.params,
      met: r.met,
      valid: r.valid,
      deltaFromBaseline: r.delta,
      stats: r.point.stats[analysis.view.metric],
      observations: r.point.runs.map((row) => ({
        runId: row.runId,
        status: row.status,
        seed: row.seed,
        horizon: row.horizon ?? null,
        eligibility: row.eligibility,
        value: row.values[analysis.view.metric] ?? null,
        met: hit(outcome(row, analysis.view.metric), analysis.view),
      })),
    })),
  };
}
