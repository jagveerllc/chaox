/**
 * A deterministic "simulation" that emits every channel kind, for fixtures: a flock of points with trails and
 * numeric colors, a contact network without positions (CSS colors per node), a heat grid emitted every other
 * step, a map of districts under a walker, landmarks emitted only at setup, a value card, bars with names, a
 * histogram, grouped and ungrouped metrics, and logs.
 */

import { f32, i32, rng, type FrameInput, type RecordingInput } from './encoder';

export interface Scenario {
  channels: RecordingInput['channels'];
  frames: FrameInput[];
  metrics: { step: number; t: number; name: string; value: number | null }[];
  logs: { step: number; t: number; level: string; message: string }[];
  params: Record<string, unknown>;
}

export const SCENARIO_PARAMS = [
  { name: 'n', kind: 'integer', default: 300, min: 10, max: 2000, step: 10, help: 'Number of boids' },
  { name: 'radius', kind: 'number', default: 8, min: 1, max: 30, unit: 'm' },
  { name: 'wrap', kind: 'boolean', default: true },
  { name: 'layout', kind: 'choice', default: 'random', options: ['random', 'grid'] },
  { name: 'speed', kind: 'number', default: 2 },
] as const;

export function scenario(steps = 60, n = 300, dt = 0.1): Scenario {
  const random = rng(42);
  const pos = new Float32Array(n * 2);
  const vel = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    pos[i * 2] = random() * 100;
    pos[i * 2 + 1] = random() * 100;
    const a = random() * Math.PI * 2;
    vel[i * 2] = Math.cos(a) * 20;
    vel[i * 2 + 1] = Math.sin(a) * 20;
  }
  // A small-world contact network: a ring plus a few chords.
  const nodes = 60;
  const edges: number[] = [];
  for (let i = 0; i < nodes; i++) edges.push(i, (i + 1) % nodes, i, (i + 2) % nodes);
  for (let k = 0; k < 12; k++) edges.push(Math.floor(random() * nodes), Math.floor(random() * nodes));
  const state = new Array<number>(nodes).fill(0); // 0 S, 1 I, 2 R
  state[0] = 1;
  const rows = 32;
  const cols = 48;
  let heat = new Float32Array(rows * cols);

  // Two districts, one with a lake in it, and a road.
  const parts = i32([0, 0, 2, 1, 4, 2, 1, 8, 2, 2, 12, 0], [4, 3]);
  const outlines = f32(
    [0, 0, 50, 0, 50, 60, 0, 60, 50, 0, 100, 0, 100, 60, 50, 60, 70, 20, 80, 20, 80, 30, 70, 30, 0, 80, 100, 70],
    [14, 2],
  );

  const frames: FrameInput[] = [];
  const metrics: Scenario['metrics'] = [];
  const logs: Scenario['logs'] = [];
  for (let step = 0; step <= steps; step++) {
    const t = Number((step * dt).toFixed(6));
    if (step > 0) {
      for (let i = 0; i < n; i++) {
        pos[i * 2] = (((pos[i * 2]! + vel[i * 2]! * dt) % 100) + 100) % 100;
        pos[i * 2 + 1] = (((pos[i * 2 + 1]! + vel[i * 2 + 1]! * dt) % 100) + 100) % 100;
      }
      const next = [...state];
      for (let e = 0; e < edges.length; e += 2) {
        const [a, b] = [edges[e]!, edges[e + 1]!];
        if (state[a] === 1 && state[b] === 0 && random() < 0.3) next[b] = 1;
        if (state[b] === 1 && state[a] === 0 && random() < 0.3) next[a] = 1;
      }
      for (let i = 0; i < nodes; i++) if (state[i] === 1 && random() < 0.1) next[i] = 2;
      state.splice(0, nodes, ...next);
      const out = new Float32Array(rows * cols);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const v = (dr: number, dc: number): number =>
            heat[((r + dr + rows) % rows) * cols + ((c + dc + cols) % cols)]!;
          out[r * cols + c] = 0.6 * v(0, 0) + 0.1 * (v(1, 0) + v(-1, 0) + v(0, 1) + v(0, -1));
        }
      }
      heat = out;
    }
    heat[4 * cols + 6] = 1; // a hot spot near the bottom left (row 4 from the bottom)
    const speed = new Float32Array(n);
    for (let i = 0; i < n; i++) speed[i] = Math.hypot(vel[i * 2]!, vel[i * 2 + 1]!) * (0.5 + (i % 7) / 7);
    const channels: FrameInput['channels'] = {
      flock: {
        kind: 'points',
        xy: f32(pos, [n, 2]),
        color: f32(speed),
        trail: 6,
        bounds: [0, 0, 100, 100],
        palette: 'viridis',
      },
      contacts: {
        kind: 'network',
        nodes,
        edges: i32(edges, [edges.length / 2, 2]),
        color: state.map((s) => ['#4c78a8', '#e45756', '#54a24b'][s]!),
      },
      states: {
        kind: 'bars',
        values: f32([count(state, 0), count(state, 1), count(state, 2)]),
        labels: ['Susceptible', 'Infected', 'Recovered'],
        color: ['#4c78a8', '#e45756', '#54a24b'],
        y_label: 'people',
      },
      speeds: {
        kind: 'bars',
        values: f32(Array.from({ length: 10 }, (_, k) => speed.filter((v) => v >= k * 3 && v < k * 3 + 3).length)),
        edges: f32(Array.from({ length: 11 }, (_, k) => k * 3)),
        outside: speed.filter((v) => v >= 30).length,
        x_label: 'm/s',
      },
      districts: {
        kind: 'shapes',
        shapes: 3,
        parts,
        xy: outlines,
        color: f32([step / steps, 1 - step / steps, 0.5]),
        label: ['West', 'East', ''],
        bounds: [0, 0, 100, 100],
        vmin: 0,
        vmax: 1,
      },
      walker: {
        kind: 'points',
        xy: f32([(step * 100) / steps, 40], [1, 2]),
        color: 'hotpink',
        size: 6,
        bounds: [0, 0, 100, 100],
      },
      stats: { kind: 'value', value: { susceptible: count(state, 0), infected: count(state, 1), step } },
    };
    if (step % 2 === 0) {
      channels['heat'] = { kind: 'grid', values: f32(heat, [rows, cols]), palette: 'magma', vmin: 0, vmax: 1 };
    }
    if (step === 0) {
      channels['landmarks'] = {
        kind: 'points',
        xy: f32([10, 10, 90, 10, 50, 90], [3, 2]),
        color: ['tomato', '#fbbf24', 'rgb(56, 189, 248)'],
        size: 7,
        label: ['A', 'B', 'C'],
        bounds: [0, 0, 100, 100],
      };
    }
    const S = count(state, 0);
    const I = count(state, 1);
    const R = count(state, 2);
    let mean = 0;
    for (let i = 0; i < n; i++) mean += speed[i]!;
    mean /= n;
    const stepMetrics: [string, number | null][] = [
      ['S', S],
      ['I', I],
      ['R', R],
      ['mean speed', step === 5 ? null : mean],
    ];
    for (const [name, value] of stepMetrics) metrics.push({ step, t, name, value });
    const stepLogs: Scenario['logs'] = [];
    if (step === 0) stepLogs.push({ step, t, level: 'info', message: 'setup: 300 boids, 60 people' });
    else if (step % 10 === 0) stepLogs.push({ step, t, level: 'info', message: `step ${step}: ${I} infected` });
    if (step === 25) stepLogs.push({ step, t, level: 'warn', message: 'heat source <b>saturated</b>' });
    logs.push(...stepLogs);
    frames.push({ step, t, channels, metrics: stepMetrics, logs: stepLogs });
  }
  return {
    channels: {
      order: [
        ...['flock', 'contacts', 'stats', 'heat', 'landmarks', 'districts', 'walker'],
        ...['S', 'I', 'R', 'mean speed', 'states', 'speeds'],
      ],
      items: {
        flock: { kind: 'points' },
        contacts: { kind: 'network' },
        stats: { kind: 'value' },
        heat: { kind: 'grid' },
        landmarks: { kind: 'points' },
        districts: { kind: 'shapes' },
        walker: { kind: 'points', layer_on: 'districts' },
        S: { kind: 'metric', group: 'SIR', unit: null },
        I: { kind: 'metric', group: 'SIR', unit: null },
        R: { kind: 'metric', group: 'SIR', unit: null },
        'mean speed': { kind: 'metric', group: null, unit: 'm/s' },
        states: { kind: 'bars' },
        speeds: { kind: 'bars' },
      },
    },
    frames,
    metrics,
    logs,
    params: { n, radius: 8, wrap: true, layout: 'random', speed: 2 },
  };
}

function count(state: number[], s: number): number {
  return state.filter((x) => x === s).length;
}
