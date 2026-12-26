// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeFrame, FormatError, Player, readRunJson, recordingFromFiles } from '../../src';
import type { ParamJSON, RunMeta } from '../../src';
import { ChangeLog, MAX_CHANGES } from '../../src/changes';
import { buildRecording } from '../fixtures/encoder';
import { scenario } from '../fixtures/scenario';

const PARAMS: ParamJSON[] = [
  { name: 'rate', kind: 'number', default: 0.4, min: 0, max: 1, step: 0.1, live: true },
  { name: 'wrap', kind: 'boolean', default: true, live: true },
  { name: 'n', kind: 'integer', default: 10, min: 1, max: 20 },
];
const META: RunMeta = { channels: { order: ['x'], items: { x: { kind: 'metric' } } }, params: PARAMS };

let container: HTMLElement;
let player: Player;
let restarts: Record<string, unknown>[];
let changes: Record<string, unknown>[];

beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as HTMLCanvasElement['getContext'];
});

function open(): void {
  container = document.createElement('div');
  document.body.append(container);
  player = new Player(container);
  [restarts, changes] = [[], []];
  player.on('params', (values) => restarts.push(values));
  player.on('change', (values) => changes.push(values));
}

afterEach(() => {
  player.destroy();
  container.remove();
});

const $ = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
const field = (name: string, control = 'input') => $<HTMLInputElement>(`[data-param="${name}"] ${control}`);
const list = () => [...container.querySelectorAll('.cxp-changes li')].map((li) => li.textContent);

function push(step: number, changed?: Record<string, unknown>): void {
  player.pushFrame(decodeFrame({ step, t: step / 10, channels: {}, metrics: [['x', step]], changed }, []));
  vi.advanceTimersByTime(20);
}

function move(name: string, value: number, event: 'input' | 'change'): void {
  field(name).value = String(value);
  field(name).dispatchEvent(new Event(event));
}

describe('live parameters', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    open(); // its frames are drawn by the timers it was made with
  });
  afterEach(() => void vi.useRealTimers());

  it('start the run again until it has taken a step, and change it from then on', () => {
    player.reset(META);
    push(0);
    move('rate', 0.6, 'input');
    expect([changes, restarts]).toEqual([[], []]);
    move('rate', 0.6, 'change');
    expect([changes, restarts]).toEqual([[], [{ rate: 0.6, wrap: true, n: 10 }]]);

    push(1);
    player.setStatus({ status: 'running' });
    move('rate', 0.8, 'change');
    field('wrap').click();
    expect(changes).toEqual([{ rate: 0.8 }, { wrap: false }]);
    expect(restarts).toHaveLength(1);

    move('n', 12, 'change');
    expect(restarts[1]).toEqual({ rate: 0.8, wrap: false, n: 12 });
  });

  it('start an ended run again', () => {
    player.reset(META);
    push(5);
    player.setStatus({ status: 'completed' });
    move('rate', 0.8, 'change');
    expect([changes, restarts.length]).toEqual([[], 1]);
  });

  it('follow a moving slider a few times a second and take its last value', () => {
    player.reset(META);
    push(1);
    for (const value of [0.5, 0.6, 0.7]) move('rate', value, 'input');
    expect(changes).toEqual([{ rate: 0.5 }]);
    vi.advanceTimersByTime(100);
    expect(changes).toEqual([{ rate: 0.5 }, { rate: 0.7 }]);
    move('rate', 0.8, 'input');
    move('rate', 0.9, 'change');
    vi.advanceTimersByTime(500);
    expect(changes.slice(2)).toEqual([{ rate: 0.9 }]);
    expect(restarts).toEqual([]);
  });

  it('go back to their defaults without a restart, unless another one has to change too', () => {
    player.reset({ ...META, values: { rate: 0.9, wrap: false, n: 10 } });
    push(1);
    $('.cxp-params-head button').click();
    expect([changes, restarts]).toEqual([[{ rate: 0.4, wrap: true }], []]);
    move('n', 3, 'change');
    $('.cxp-params-head button').click();
    expect(restarts.at(-1)).toEqual({ rate: 0.4, wrap: true, n: 10 });
  });

  it('are marked, and what changed is listed', () => {
    player.reset(META);
    const marked = [...container.querySelectorAll('.cxp-field .cxp-badge')].map((badge) =>
      badge.closest('.cxp-field')!.getAttribute('data-param')!,
    );
    expect(marked).toEqual(['rate', 'wrap']);
    expect($('.cxp-params > .cxp-hint').textContent).toContain('marked live change while it runs');
    expect($('.cxp-changes').hidden).toBe(true);
    push(1);
    push(5, { rate: 0.5 });
    push(8, { rate: 0.7, wrap: false });
    push(60, { rate: 0.1 });
    expect($('.cxp-changes').hidden).toBe(false);
    expect($('.cxp-changes summary').textContent).toBe('Changed while it ran (2)');
    expect(list()).toEqual(['Step 60rate 0.7 → 0.1', 'Steps 5 to 8rate 0.4 → 0.7, wrap true → false']);
    player.reset(META);
    vi.advanceTimersByTime(20);
    expect($('.cxp-changes').hidden).toBe(true);
  });

  it('stop with a note when the run has changed as often as it can', () => {
    player.reset(META);
    for (let step = 1; step < MAX_CHANGES; step++) push(step, { rate: step % 2 ? 0.5 : 0.6 });
    expect(field('rate').disabled).toBe(false);
    move('rate', 0.9, 'change');
    push(MAX_CHANGES, { rate: 0.3 });
    expect(field('rate').disabled && field('wrap').disabled).toBe(true);
    expect(field('n').disabled).toBe(false);
    expect(field('rate').value).toBe('0.3'); // what the run has, not what was asked for too late
    expect($('.cxp-params > .cxp-hint').textContent).toContain('1,000 steps, and this one has');
    player.setStatus({ status: 'completed' });
    vi.advanceTimersByTime(20);
    expect(field('rate').disabled).toBe(false);
  });
});

describe('changes in a recording', () => {
  beforeEach(open);

  it('leave no trace of live parameters in the form, which runs it again', async () => {
    await player.loadRecording(recordingFromFiles(buildRecording({ ...scenario(3), params: {} })), { params: PARAMS });
    expect(container.querySelector('.cxp-field .cxp-badge')).toBeNull();
    expect($('.cxp-params > .cxp-hint').hidden).toBe(true);
    move('rate', 0.8, 'input');
    move('rate', 0.8, 'change');
    expect([changes, restarts]).toEqual([[], [{ rate: 0.8, wrap: true, n: 10 }]]);
  });

  const changesOf = (changes: unknown) => readRunJson({ format: 'chaox-run/1', changes }).changes;

  it("are listed with the run's starting values", async () => {
    const files = buildRecording({ ...scenario(3), params: { rate: 0.4, wrap: true, n: 10 } });
    const run = JSON.parse(new TextDecoder().decode(files['run.json'] as Uint8Array)) as object;
    files['run.json'] = new TextEncoder().encode(
      JSON.stringify({ ...run, changes: [{ step: 2, params: { rate: 1 } }] }),
    );
    await player.loadRecording(recordingFromFiles(files), { params: PARAMS, paramsReadOnly: true });
    await vi.waitFor(() => expect(list()).toEqual(['Step 2rate 0.4 → 1']));
    expect($('[data-param="rate"] .cxp-param-value').textContent).toBe('0.4');
  });

  it('are checked', () => {
    expect(changesOf(undefined)).toEqual([]);
    for (const wrong of [
      {},
      [{ step: 0, params: {} }],
      [
        { step: 3, params: { a: 1 } },
        { step: 3, params: { a: 2 } },
      ],
      [{ step: 1 }],
      [{ step: 1, params: { a: null } }],
      [{ step: 1, params: { a: [1] } }],
    ]) {
      expect(() => changesOf(wrong), JSON.stringify(wrong)).toThrow(FormatError);
    }
    expect(() => decodeFrame({ step: 1, t: 1, channels: {}, changed: { a: {} } }, [])).toThrow(FormatError);
  });

  it('keep the time their first step started at', () => {
    const log = new ChangeLog({ a: 1 });
    log.add({ step: 41, params: { a: 2 } }, 0.5);
    log.add({ step: 50, params: { a: 'fast' } }, 0.5);
    expect(log.marks).toEqual([{ from: 41, to: 50, t: 20, text: 'a 1 → fast' }]);
    expect(log.current).toEqual({ a: 'fast' });
  });
});
