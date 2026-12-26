import type { Sweep, SweepRunRow } from '@/api/types';
import { experiment, experimentReport, parseExperiment, type ExperimentView } from './experiment';
import { aggregatePoints, lineChartData } from './sweep-results';

const metric = 'summary.p90_wait';
const view: ExperimentView = { metric, goal: 'atMost', target: 1, baseline: 0 };
const sweep: Sweep = {
  simulationId: 'bank',
  simulationVersionId: 'v1',
  workspaceId: 'workspace',
  createdByUserId: 'u1',
  origin: 'web',
  createdAtUtc: '2026-11-05T10:00:00Z',
  startedAtUtc: '2026-11-05T10:00:01Z',
  completedAtUtc: '2026-11-05T10:01:17Z',
  id: 'bank',
  status: 'completed',
  total: 60,
  done: 60,
  failed: 0,
  spec: { seeds: 20, axes: { tellers: [3, 4, 5] }, mode: 'grid' },
  codeSha256: 'abc',
};

function bank(): SweepRunRow[] {
  return [3, 4, 5].flatMap((tellers, point) =>
    Array.from({ length: 20 }, (_, index) => {
      const seed = index + 1;
      return {
        point,
        seed,
        params: { tellers },
        runId: `${point}-${seed}`,
        status: 'completed' as const,
        eligibility: 'common' as const,
        horizon: { steps: 480, stepsCompleted: 480, dt: 1 },
        values: { [metric]: [3, seed === 16 ? 1.047609 : 1, 0.1][point] },
      };
    })
  );
}

function analyze(rows: SweepRunRow[], settings = view) {
  return experiment(sweep, aggregatePoints(rows, [metric]), settings);
}

describe('Experiments', () => {
  it('ranks compensated means, keeps all ties and declines to rank missing metrics', () => {
    const rows = bank().map((row) => ({
      ...row,
      values: {
        [metric]: row.point === 1 ? 0.01 : ([1e16, 1, -1e16][row.seed - 1] ?? 0),
      },
    }));
    const rank = (goal: 'min' | 'max') =>
      analyze(rows, { ...view, goal }).leaders.map((item) => item.point.point);
    expect(rank('max')).toEqual([0, 2]);
    expect(rank('min')).toEqual([1]);
    expect(analyze(rows, { ...view, metric: 'missing', goal: 'max' }).leaders).toEqual([]);
    expect(analyze([], { ...view, goal: 'min' }).leaders).toEqual([]);
  });

  it('applies the threshold in recorded units, including exact equality, and reports the missed seed', () => {
    const report = experimentReport(sweep, analyze(bank()));
    expect(report.scenarios.map((s) => s.met)).toEqual([0, 19, 20]);
    expect(report.scenarios[1].observations[15]).toMatchObject({
      seed: 16,
      value: 1.047609,
      met: false,
      runId: '1-16',
    });
    expect(report.leaders).toEqual([2]);
    expect(report.scenarios[2].deltaFromBaseline).toBeCloseTo(-2.9);
    expect(analyze(bank(), { ...view, goal: null }).leaders).toEqual([]);
    expect(analyze(bank(), { ...view, goal: 'atLeast' }).leaders.map((s) => s.point.point)).toEqual(
      [0, 1]
    );
    expect(analyze(bank(), { ...view, goal: 'atMost', target: null }).leaders).toEqual([]);
  });

  it('keeps failed, timed out, early, missing and unverified rows out of a ranking', () => {
    const rows = bank();
    rows[0].status = 'time_limit';
    rows[1].status = 'failed';
    rows[2].eligibility = 'short';
    rows[3].values[metric] = null;
    const result = analyze(rows);
    expect(result.results[0].valid).toBe(16);
    expect(result.timedOut).toBe(1);
    expect(result.excluded).toBe(1);
    expect(result.missing).toBe(1);
    expect(result.leaders).toEqual([]);
    expect(result.results[1].delta).toBeNull();
    const chart = lineChartData(aggregatePoints(rows, [metric]), metric, 'tellers', null, [
      'tellers',
    ]);
    expect(chart.series[0].points.map((p) => p.n)).toEqual([16, 20, 20]);
    const unknown = analyze(bank().map((r) => ({ ...r, eligibility: 'unknown' as const })));
    expect(unknown.included).toBe(0);
    expect(unknown.leaders).toEqual([]);
    expect(analyze(bank().slice(1)).leaders).toEqual([]);
  });

  it('ignores malformed and inactive link fields, accepting only the known measured column and baseline', () => {
    const points = aggregatePoints(bank(), [metric]);
    const read = (s: string) => parseExperiment(s, points, [metric]);
    expect(read(JSON.stringify({ ...view, start: true, source: 'untrusted' }))).toEqual(view);
    for (const value of [
      { baseline: 100 },
      { metric: 'not real' },
      { goal: 'run' },
      { target: 'NaN' },
    ]) {
      expect(read(JSON.stringify({ ...view, ...value }))).toBeNull();
    }
    expect(read('{')).toBeNull();
    expect(read(' '.repeat(1025))).toBeNull();
  });
});
