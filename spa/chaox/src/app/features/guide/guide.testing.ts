import type { Provider } from '@angular/core';
import { forEachMetricRow, readRunJson } from '@chaox/player';
import type { Run, Sweep, SweepRunRow } from '@/api/types';
import { PLAYER_MODULE, type PlayerModule } from '@/features/simulations/run-export';

/** What reads recordings, there at once. */
export const RECORDING_READER: Provider = {
  provide: PLAYER_MODULE,
  useValue: () => Promise.resolve({ forEachMetricRow, readRunJson } as unknown as PlayerModule),
};

export function guideRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    simulationId: 'sim-1',
    sweepId: null,
    simulationVersionId: null,
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    kind: 'quick',
    origin: 'web',
    status: 'completed',
    codeSha256: 'c0de',
    params: {},
    seed: 5,
    steps: 10,
    dt: 0.5,
    recordEvery: 1,
    resources: null,
    stepsCompleted: 10,
    summary: null,
    error: null,
    runtimeVersion: '0.20.0',
    hasRecording: true,
    createdAtUtc: '2026-12-22T10:00:00Z',
    startedAtUtc: null,
    completedAtUtc: null,
    durationSeconds: 4,
    expiresAtUtc: null,
    ...overrides,
  };
}

/** The manifest of such a run's recording. */
export const RUN_JSON = JSON.stringify({
  format: 'chaox-run/1',
  dt: 0.5,
  steps_completed: 10,
  frames: {
    count: 11,
    chunks: [{ file: 'frames-000.jsonl', first_step: 0, last_step: 10, frames: 11 }],
  },
  metrics: { file: 'metrics.csv', rows: 4 },
});

export const METRICS_CSV =
  'step,t,name,value\n0,0,order,0.1\n0,0,speed,1\n10,5,order,0.9\n10,5,speed,2\n';

export function guideSweep(overrides: Partial<Sweep> = {}): Sweep {
  return {
    id: 'sweep-1',
    simulationId: 'sim-1',
    simulationVersionId: null,
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    origin: 'web',
    status: 'completed',
    codeSha256: 'c0de',
    spec: { axes: { beta: [0.1, 0.2] }, mode: 'grid', seeds: 1, kind: 'quick', metrics: ['peak'] },
    total: 2,
    done: 2,
    failed: 0,
    createdAtUtc: '2026-12-22T10:00:00Z',
    startedAtUtc: '2026-12-22T10:00:01Z',
    completedAtUtc: '2026-12-22T10:01:00Z',
    ...overrides,
  };
}

export const SWEEP_RESULTS: { columns: string[]; rows: SweepRunRow[] } = {
  columns: ['peak', 'last'],
  rows: [0.1, 0.2].map((beta, point) => ({
    point,
    seed: 1,
    status: 'completed',
    runId: `run-${point}`,
    eligibility: 'common',
    horizon: { steps: 10, stepsCompleted: 10, dt: 0.5 },
    params: { beta },
    values: { peak: beta * 100, last: beta },
  })),
};
