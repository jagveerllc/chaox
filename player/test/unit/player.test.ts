// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AbortError, decodeFrame, FormatError, Player, recordingFromFiles } from '../../src';
import type * as Api from '../../src';
import type { ControlEvent, ParamJSON, RunMeta } from '../../src';
import { renderValue } from '../../src/ui/panels';
import { buildRecording, liveFrame } from '../fixtures/encoder';
import { SCENARIO_PARAMS, scenario } from '../fixtures/scenario';

beforeAll(() => {
  // jsdom has no canvas; the player keeps its DOM and skips drawing.
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as HTMLCanvasElement['getContext'];
});

let container: HTMLElement;
let player: Player | null = null;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(() => {
  player?.destroy();
  player = null;
  container.remove();
  document.getElementById('cxp-styles')?.remove();
});

const sim = scenario(30);
const meta: RunMeta = { channels: sim.channels, params: SCENARIO_PARAMS as unknown as ParamJSON[] };
const frames = sim.frames.map((f) => {
  const { header, buffers } = liveFrame(f);
  return decodeFrame(header, buffers);
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));

/** Resolves once the player's state matches `match`: now, or at a later 'state' event. */
function stateWhere(match: (state: Api.PlayerState) => boolean): Promise<void> {
  return new Promise((resolve) => {
    if (match(player!.state)) return resolve();
    const off = player!.on('state', (state) => {
      if (match(state)) {
        off();
        resolve();
      }
    });
  });
}

/**
 * With animation frames faked (`vi.useFakeTimers({ toFake: ['requestAnimationFrame', ...] })`): resolves once the
 * player has asked for a frame. While playback waits for a chunk it asks for none, and asks again once the chunk has
 * loaded, so this waits for the load itself rather than for a while.
 */
async function frameRequested(): Promise<void> {
  while (vi.getTimerCount() === 0) await new Promise((resolve) => setImmediate(resolve));
}
const $ = (sel: string) => container.querySelector<HTMLElement>(sel);
const $$ = (sel: string) => [...container.querySelectorAll<HTMLElement>(sel)];

function create(options = {}): Player {
  player = new Player(container, options);
  return player;
}

describe('Player: filling its container', () => {
  /** The kinds of things in a column, top to bottom. */
  const column = (sel: string): string[] =>
    [...$(sel)!.children].filter((el) => !(el as HTMLElement).hidden).map((el) => el.className.split(' ').at(-1)!);

  it('puts everything but the picture beside it, and back', () => {
    create().reset(meta);
    for (const frame of frames) player!.pushFrame(frame);
    const beside = column('.cxp-main').slice(1);
    expect(column('.cxp-main')[0]).toBe('cxp-grid-space');
    expect(beside).toContain('cxp-grid-charts');
    expect(column('.cxp-side')).toEqual(['cxp-params']);

    player!.setFill(true);
    expect($('.cxp')!.classList).toContain('cxp-fill');
    expect(column('.cxp-main')).toEqual(['cxp-grid-space']);
    expect(column('.cxp-side')).toEqual(['cxp-params', ...beside]);

    player!.setFill(false);
    expect(column('.cxp-main')).toEqual(['cxp-grid-space', ...beside]);
    expect(column('.cxp-side')).toEqual(['cxp-params']);
  });

  it('gives the main column to the charts of a run without a picture', () => {
    const player = create();
    player.setFill(true);
    player.reset({ channels: { order: ['a'], items: { a: { kind: 'metric' } } } });
    expect(column('.cxp-main')).toContain('cxp-grid-charts');
    expect($('.cxp-side')!.hidden).toBe(true);
    expect($('.cxp-body')!.classList).not.toContain('cxp-with-side');
  });
});

describe('Player: construction and theme', () => {
  it.each([
    { memory: 4, lowMemory: undefined, cacheBytes: undefined, scale: 2, expected: 32 * 1024 * 1024 },
    { memory: 8, lowMemory: undefined, cacheBytes: undefined, scale: 3, expected: 256 * 1024 * 1024 },
    { memory: undefined, lowMemory: undefined, cacheBytes: undefined, scale: 3, expected: 256 * 1024 * 1024 },
    { memory: 2, lowMemory: false, cacheBytes: 0, scale: 3, expected: 0 },
    { memory: 8, lowMemory: true, cacheBytes: 2048, scale: 2, expected: 2048 },
  ])('respects explicit memory options and device hints ($memory GiB, lowMemory $lowMemory)', async (item) => {
    vi.stubGlobal('navigator', { deviceMemory: item.memory });
    vi.stubGlobal('devicePixelRatio', 3);
    try {
      const p = create({ lowMemory: item.lowMemory, cacheBytes: item.cacheBytes });
      p.reset(meta);
      for (const frame of frames) p.pushFrame(frame);
      expect(p.state.frames).toBe(frames.length);
      for (const canvas of container.querySelectorAll('canvas')) expect(canvas.width).toBe(400 * item.scale);
      const files = buildRecording({ ...sim, framesPerChunk: 5 });
      await p.loadRecording(recordingFromFiles(files));
      expect((p as unknown as { recording: { cacheBytes: number } }).recording.cacheBytes).toBe(item.expected);
      for (const step of [28, 0, 13, 30]) {
        await p.seekStep(step);
        expect(p.state).toMatchObject({ step, frames: frames.length });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('renders a dark player and injects its stylesheet once', () => {
    create();
    new Player(document.createElement('div')).destroy();
    expect($('.cxp')!.dataset['theme']).toBe('dark');
    expect(document.querySelectorAll('#cxp-styles')).toHaveLength(1);
    expect($('.cxp-empty')!.textContent).toBe('Nothing to show yet.');
    expect(player!.state.mode).toBe('idle');
  });

  it('takes the light theme, can switch, and can leave styles to the page', () => {
    create({ theme: 'light', injectStyles: false });
    expect($('.cxp')!.dataset['theme']).toBe('light');
    expect(document.getElementById('cxp-styles')).toBeNull();
    player!.setTheme('dark');
    expect($('.cxp')!.dataset['theme']).toBe('dark');
  });
});

describe('Player: layout', () => {
  it('shows no empty boxes for errors before anything has run', () => {
    create();
    expect($('.cxp-error')!.hidden).toBe(true);
    expect($('.cxp-notice')!.hidden).toBe(true);
  });

  it('leaves touch scrolling alone until Pan is enabled and restores it with Fit', () => {
    create().reset(meta);
    const pan = $('.cxp-touch-pan')!;
    const canvas = pan.closest('section')!.querySelector('canvas')!;
    const drag = (pointerType: string) => {
      canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType, pointerId: 1 }));
      const move = new PointerEvent('pointermove', { pointerType, pointerId: 1, clientY: 30, cancelable: true });
      canvas.dispatchEvent(move);
      canvas.dispatchEvent(new PointerEvent('pointerup', { pointerType, pointerId: 1 }));
      return move.defaultPrevented;
    };
    expect(drag('touch')).toBe(false);
    expect(drag('mouse')).toBe(true);
    pan.click();
    expect(pan.getAttribute('aria-pressed')).toBe('true');
    expect(drag('touch')).toBe(true);
    pan.closest('section')!.querySelector<HTMLButtonElement>('[title="Fit to view"]')!.click();
    expect(pan.getAttribute('aria-pressed')).toBe('false');
    expect(drag('touch')).toBe(false);
  });

  it('keeps the complete export list when only the spatial scene is visible', () => {
    const p = create({ sceneOnly: true });
    p.reset(meta);
    expect($$('[data-chart]')).toHaveLength(0);
    expect(p.panels.map((panel) => panel.kind)).toEqual([
      'spatial',
      'spatial',
      'spatial',
      'spatial',
      'spatial',
      'chart',
      'chart',
      'chart',
      'chart',
      'value',
    ]);
  });
  it('lays out panels from the channel index', () => {
    create().reset(meta);
    expect($$('[data-kind="points"]').map((e) => e.dataset['channel'])).toEqual(['flock', 'landmarks']);
    expect($$('[data-kind="network"]').map((e) => e.dataset['channel'])).toEqual(['contacts']);
    expect($$('[data-kind="grid"]').map((e) => e.dataset['channel'])).toEqual(['heat']);
    expect($$('[data-kind="shapes"]').map((e) => e.dataset['channel'])).toEqual(['districts']);
    expect($$('[data-chart]').map((e) => e.dataset['chart'])).toEqual(['group:SIR', 'metric:mean speed']);
    expect($$('[data-chart="group:SIR"] .cxp-key-name').map((e) => e.textContent)).toEqual(['S', 'I', 'R']);
    expect($('[data-chart="metric:mean speed"] .cxp-unit')!.textContent).toBe('m/s');
    expect($$('[data-kind="value"]').map((e) => e.dataset['channel'])).toEqual(['stats']);
    expect($('.cxp-empty')!.hidden).toBe(true);
  });

  it('adds panels for channels that first appear in frames, and regroups from a newer index', () => {
    create().reset({ channels: { order: [], items: {} } });
    player!.pushFrame(frames[0]!);
    expect($$('.cxp-panel[data-channel]').map((e) => e.dataset['channel'])).toEqual([
      'flock',
      'contacts',
      'districts',
      'walker',
      'heat',
      'landmarks',
      'states',
      'speeds',
      'stats',
    ]);
    expect($$('[data-chart]').map((e) => e.dataset['chart'])).toEqual([
      'metric:S',
      'metric:I',
      'metric:R',
      'metric:mean speed',
    ]);
    const flockPanel = $('[data-channel="flock"]');
    player!.setChannels(sim.channels);
    expect($$('[data-chart]').map((e) => e.dataset['chart'])).toEqual(['group:SIR', 'metric:mean speed']);
    expect($('[data-channel="flock"]')).toBe(flockPanel); // kept, not rebuilt
  });

  it('lists channels of unknown kinds instead of drawing them', () => {
    create().reset({ channels: { order: ['x'], items: { x: { kind: 'hologram' } } } });
    expect($('.cxp-main > .cxp-hint')!.textContent).toBe('Not shown: x (hologram).');
  });

  it('shows untrusted names and values as text, never as HTML', async () => {
    create().reset({
      channels: {
        order: ['<img src=x onerror=alert(1)>'],
        items: { '<img src=x onerror=alert(1)>': { kind: 'value' } },
      },
    });
    player!.pushFrame({
      step: 0,
      t: 0,
      channels: { '<img src=x onerror=alert(1)>': { kind: 'value', value: '<b>bold</b>' } },
      logs: [{ step: 0, t: 0, level: 'info', message: '<script>x()</script>' }],
    });
    await flush();
    expect(container.querySelector('img, b, script')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(container.textContent).toContain('<script>x()</script>');
  });
});

describe('Player: live mode', () => {
  it('follows the newest frame and keeps metrics, values and logs', async () => {
    create().reset(meta);
    for (const f of frames.slice(0, 21)) player!.pushFrame(f);
    await flush();
    expect(player!.state).toMatchObject({ mode: 'live', frames: 21, frame: 20, step: 20, following: true });
    expect($('.cxp-readout')!.textContent).toBe('step 20 · t 2');
    expect($('[data-channel="stats"] .cxp-kv')!.textContent).toContain('step20');
    expect($('[data-kind="log"]')!.hidden).toBe(false);
    expect($$('.cxp-log').map((e) => e.querySelector('.cxp-log-msg')!.textContent)).toEqual([
      'setup: 300 boids, 60 people',
      expect.stringMatching(/^step 10: \d+ infected$/),
      expect.stringMatching(/^step 20: \d+ infected$/),
    ]);
    const meanSpeed = $('[data-chart="metric:mean speed"] .cxp-chart-now')!.textContent;
    expect(meanSpeed).toMatch(/^\d+(\.\d+)?$/);
  });

  it('scrubs back through a bounded history and returns to live', async () => {
    create({ history: { frames: 5 } }).reset(meta);
    for (const f of frames.slice(0, 12)) player!.pushFrame(f);
    expect(player!.state).toMatchObject({ frames: 5, frame: 4, step: 11 });
    player!.seek(1);
    expect(player!.state).toMatchObject({ frame: 1, step: 8, following: false });
    // Logs and values show the scrubbed step.
    await flush();
    expect($('[data-channel="stats"] .cxp-kv')!.textContent).toContain('step8');
    player!.pushFrame(frames[12]!);
    expect(player!.state).toMatchObject({ frames: 5, frame: 0, step: 8, following: false });
    player!.pushFrame(frames[13]!);
    expect(player!.state).toMatchObject({ frames: 5, frame: 0, step: 9, following: false }); // its frame was dropped
    expect($('.cxp-live')!.getAttribute('aria-pressed')).toBe('false');
    $('.cxp-live')!.click();
    expect(player!.state).toMatchObject({ step: 13, following: true });
  });

  it('emits controls for the host, reflecting the run status', () => {
    create().reset(meta);
    const controls: ControlEvent[] = [];
    const off = player!.on('control', (c) => controls.push(c));
    $('.cxp-play')!.click();
    player!.setStatus({ status: 'running', step: 3, t: 0.3 });
    expect($('.cxp-play')!.getAttribute('aria-label')).toBe('Pause');
    expect($('.cxp-status')!.textContent).toBe('Running');
    $('.cxp-play')!.click();
    $('.cxp-step')!.click();
    $('.cxp-reset')!.click();
    const speed = $('.cxp-speed') as HTMLSelectElement;
    speed.value = '4';
    speed.dispatchEvent(new Event('change'));
    expect(controls).toEqual([
      { action: 'play' },
      { action: 'pause' },
      { action: 'step' },
      { action: 'reset' },
      { action: 'speed', value: 4 },
    ]);
    off();
    $('.cxp-step')!.click();
    expect(controls).toHaveLength(5);
  });

  it('says how far a planned run is, and leaves the status to a host that shows it', () => {
    create({ showStatus: false }).reset({ ...meta, settings: { steps: 600 } });
    player!.pushFrame(frames[3]!);
    player!.setStatus({ status: 'running', step: frames[3]!.step, t: 0.3 });
    expect($('.cxp-readout')!.textContent).toMatch(/^step \d+ \/ 600 · t /);
    expect($('.cxp-status')).toBeNull();
    player!.reset({ ...meta, settings: { steps: null } });
    player!.pushFrame(frames[3]!);
    expect($('.cxp-readout')!.textContent).not.toContain('/');
  });

  it('shows the run status before any frame arrives', () => {
    create().reset(meta);
    player!.setStatus({ status: 'loading-runtime' });
    expect($('.cxp-status')!.textContent).toBe('Loading runtime');
    expect($('.cxp-status')!.dataset['tone']).toBe('busy');
    player!.setStatus({ status: 'paused', step: 7, t: 0.7 });
    expect($('.cxp-readout')!.textContent).toBe('step 7 · t 0.7');
  });

  it('shows a simulation error with its line and step, and clears it', () => {
    create().reset(meta);
    player!.setStatus({
      status: 'failed',
      error: {
        phase: 'step',
        message: 'ZeroDivisionError: division by zero',
        line: 12,
        step: 5,
        source_line: 'x = 1 / n',
        traceback: 'Traceback...',
      },
    });
    const error = $('.cxp-error')!;
    expect(error.hidden).toBe(false);
    expect(error.querySelector('.cxp-error-title')!.textContent).toBe('ZeroDivisionError: division by zero');
    expect(error.querySelector('.cxp-error-meta')!.textContent).toBe('in step · line 12 · step 5');
    expect(error.querySelector('.cxp-error-source')!.textContent).toBe('x = 1 / n');
    expect(error.querySelector('details pre')!.textContent).toBe('Traceback...');
    expect($('.cxp-status')!.dataset['tone']).toBe('danger');
    player!.setStatus({ status: 'ready' });
    expect(error.hidden).toBe(true);
  });

  it('accepts bulk metrics and logs', async () => {
    create().reset(meta);
    player!.addMetrics([{ step: 0, t: 0, name: 'new metric', value: 3 }]);
    player!.addLogs([{ step: 0, t: 0, level: 'error', message: 'boom' }]);
    await flush();
    expect($('[data-chart="metric:new metric"]')).not.toBeNull();
    expect($('.cxp-log[data-level="error"] .cxp-log-msg')!.textContent).toBe('boom');
  });
});

describe('Player: parameters form', () => {
  function setValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
    el.value = value;
    el.dispatchEvent(new Event('input'));
    el.dispatchEvent(new Event('change'));
  }

  it('builds fields from Param JSON and emits all values on a change', () => {
    create().reset(meta);
    const seen: Record<string, unknown>[] = [];
    player!.on('params', (v) => seen.push(v));
    const field = (name: string) => $(`.cxp-field[data-param="${name}"]`)!;
    const n = field('n');
    expect(n.querySelector('label')!.textContent).toBe('n');
    expect(n.querySelector('.cxp-hint')!.textContent).toBe('Number of boids');
    const slider = n.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['10', '2000', '10', '300']);
    expect(slider.getAttribute('aria-describedby')).toBe(n.querySelector('.cxp-hint')!.id);
    setValue(slider, '500');
    expect(n.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe('500');
    expect(field('radius').querySelector('.cxp-unit')!.textContent).toBe('m');
    // Plain values without bounds get a number box only; it clamps and rounds integers.
    expect(field('speed').querySelector('input[type="range"]')).toBeNull();
    setValue(field('n').querySelector<HTMLInputElement>('input[type="number"]')!, '99999');
    setValue(field('wrap').querySelector<HTMLInputElement>('input[type="checkbox"]')!, '');
    const box = field('wrap').querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    setValue(field('layout').querySelector('select')!, '1');
    expect(seen).toEqual([
      { n: 500, radius: 8, wrap: true, layout: 'random', speed: 2 },
      { n: 2000, radius: 8, wrap: true, layout: 'random', speed: 2 },
      { n: 2000, radius: 8, wrap: false, layout: 'random', speed: 2 },
      { n: 2000, radius: 8, wrap: false, layout: 'grid', speed: 2 },
    ]);
    $('.cxp-params .cxp-btn')!.click();
    expect(seen.at(-1)).toEqual({ n: 300, radius: 8, wrap: true, layout: 'random', speed: 2 });
    expect(slider.value).toBe('300');
  });

  it('keeps values that lie between the steps of a slider: a run takes them', () => {
    const params: ParamJSON[] = [
      { name: 'n', kind: 'integer', default: 100, min: 1, max: 1000, step: 10 },
      { name: 'rate', kind: 'number', default: 0.25, min: 0, max: 1, step: 0.1 },
      { name: 'fast', kind: 'boolean', default: false },
    ];
    create().reset({ ...meta, params, values: {} });
    const seen: Record<string, unknown>[] = [];
    player!.on('params', (v) => seen.push(v));
    expect(player!.params()).toEqual({ n: 100, rate: 0.25, fast: false });
    const box = (name: string) => $(`.cxp-field[data-param="${name}"] input[type="number"]`) as HTMLInputElement;
    expect([box('n').value, box('rate').value]).toEqual(['100', '0.25']);
    setValue(box('rate'), '0.33');
    expect(seen.at(-1)).toEqual({ n: 100, rate: 0.33, fast: false });
    ($('.cxp-params .cxp-btn') as HTMLButtonElement).click();
    expect(seen.at(-1)).toEqual({ n: 100, rate: 0.25, fast: false });
  });

  it('has no form without params', () => {
    create().reset({ channels: sim.channels });
    expect($('.cxp-params')).toBeNull();
  });
});

describe('Player: replay', () => {
  const files = buildRecording({ ...sim, framesPerChunk: 10, dt: 0.1 });

  it('loads a recording: layout, metrics, logs, status and the first frame', async () => {
    create();
    await player!.loadRecording(recordingFromFiles(files), { params: SCENARIO_PARAMS as unknown as ParamJSON[] });
    await flush();
    expect(player!.state).toMatchObject({ mode: 'replay', frames: 31, frame: 0, step: 0, playing: false });
    expect($('.cxp-status')!.textContent).toBe('Completed');
    expect($('.cxp-readout')!.textContent).toBe('step 0 / 30 · t 0');
    expect($$('[data-chart]')).toHaveLength(2);
    expect($('[data-chart="group:SIR"] .cxp-key-value')!.textContent).toBe('59');
    // Params show the run's values.
    expect(
      $('.cxp-field[data-param="n"] input[type="number"]')!.getAttribute('value') ??
        (container.querySelector('.cxp-field[data-param="n"] input[type="number"]') as HTMLInputElement).value,
    ).toBe('300');
    // Logs up to the shown step only.
    expect($$('.cxp-log')).toHaveLength(1);
  });

  it('steps, seeks across chunks and plays to the end', async () => {
    // Frames are drawn only when the test advances them, on the fake clock, and chunk loads are awaited as events:
    // nothing here depends on how busy the machine is.
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    try {
      create();
      await player!.loadRecording(recordingFromFiles(files));
      player!.step();
      expect(player!.state.step).toBe(1);
      player!.seek(25);
      expect(player!.state.frame).toBe(25);
      // Until its chunk is decoded the frame's step is estimated from the chunk's range, and its time is unknown.
      await stateWhere((state) => state.t !== null);
      expect(player!.state.step).toBe(25);
      vi.advanceTimersToNextFrame(); // draws it
      expect($('[data-channel="stats"] .cxp-kv')!.textContent).toContain('step25');
      expect($$('.cxp-log')).toHaveLength(4); // setup, 10, 20, the warning at 25
      player!.setSpeed(8);
      player!.play();
      expect(player!.state.playing).toBe(true);
      // A few recorded frames per animation frame at 8x, waiting at the last chunk until it has loaded.
      for (let frames = 0; player!.state.playing; frames++) {
        expect(frames).toBeLessThan(100);
        await frameRequested();
        vi.advanceTimersToNextFrame();
      }
      expect(player!.state).toMatchObject({ frame: 30, playing: false });
      player!.play(); // from the end: starts over
      expect(player!.state.frame).toBe(0);
      player!.pause();
      expect(player!.state.playing).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the buttons and keyboard for its own playback, emitting no controls', async () => {
    create();
    await player!.loadRecording(recordingFromFiles(files));
    const controls = vi.fn();
    player!.on('control', controls);
    $('.cxp-step')!.click();
    expect(player!.state.frame).toBe(1);
    $('.cxp-play')!.click();
    expect(player!.state.playing).toBe(true);
    expect($('.cxp-play')!.getAttribute('aria-label')).toBe('Pause');
    $('.cxp-play')!.click();
    $('.cxp-reset')!.click();
    expect(player!.state).toMatchObject({ frame: 0, playing: false });
    const seek = $('.cxp-seek') as HTMLInputElement;
    seek.value = '12';
    seek.dispatchEvent(new Event('input'));
    expect(player!.state.frame).toBe(12);
    $('.cxp-body')!.dispatchEvent(new KeyboardEvent('keydown', { key: '.', bubbles: true }));
    expect(player!.state.frame).toBe(13);
    $('.cxp-body')!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    expect(player!.state.playing).toBe(true);
    expect(controls).not.toHaveBeenCalled();
  });

  it('shows the error of a failed run', async () => {
    create();
    const failed = buildRecording({
      ...sim,
      frames: sim.frames.slice(0, 6),
      metrics: sim.metrics.filter((m) => m.step <= 5),
      status: 'failed',
      error: { phase: 'step', message: 'ValueError: bad', line: 4, step: 5, source_line: 'raise ValueError("bad")' },
    });
    await player!.loadRecording(recordingFromFiles(failed));
    expect($('.cxp-status')!.textContent).toBe('Failed');
    expect($('.cxp-error-title')!.textContent).toBe('ValueError: bad');
  });

  it('rejects a broken recording and says so in the player', async () => {
    create();
    const broken = { ...files, 'metrics.csv': new TextEncoder().encode('step,t,name,value\n1,x,a,1\n') };
    await expect(player!.loadRecording(recordingFromFiles(broken))).rejects.toThrow(FormatError);
    expect($('.cxp-notice')!.hidden).toBe(false);
    expect($('.cxp-notice')!.textContent).toMatch(/Couldn't load the recording: metrics.csv line 2/);
    await expect(player!.loadRecording(recordingFromFiles({ 'run.json': '{"format":"other"}' }))).rejects.toThrow(
      /unsupported recording format/,
    );
  });

  it.each([
    ['metrics.csv', 'step,t,name,value\n1,0.1,m,1\n'],
    ['metrics.csv', 'step,t,name,value\n1,0.1,m,1\n2,0.2,m,2'],
    ['metrics.csv', 'step,t,name,value\n1,0.1,m,1\n1,0.1,m,2\n'],
    ['metrics.csv', 'step,t,name,value\n1,0.1,m,1\n31,3.1,m,2\n'],
    ['logs.jsonl', ''],
  ])('does not offer a partial replay of a damaged %s (%j)', async (path, contents) => {
    const p = create();
    const broken = buildRecording({ ...sim, metrics: sim.metrics.slice(0, 2), logs: sim.logs.slice(0, 1) });
    broken[path] = new TextEncoder().encode(contents);
    await expect(p.loadRecording(recordingFromFiles(broken))).rejects.toThrow(FormatError);
    expect(p.state.frames).toBe(0);
    expect($('[data-chart]')).toBeNull();
    await p.loadRecording(recordingFromFiles(files));
    expect(p.state.frames).toBe(sim.frames.length);
  });

  it('shows a chunk that fails to load while seeking', async () => {
    create();
    const partial = { ...files };
    delete partial['frames/000002.cxf.gz'];
    await player!.loadRecording(recordingFromFiles(partial));
    player!.seek(25);
    await vi.waitFor(() =>
      expect($('.cxp-notice')!.textContent).toMatch(/Couldn't load frames: the recording has no frames\/000002.cxf.gz/),
    );
    // The next frame that can be shown is no reason to go on saying so.
    player!.seek(3);
    expect($('.cxp-notice')!.hidden).toBe(true);
  });

  it('shows the first frame before the numbers of the charts have come', async () => {
    const p = create();
    const source = recordingFromFiles(files);
    let send = (): void => undefined;
    const waits = new Promise<void>((resolve) => (send = resolve));
    const loading = p.loadRecording({
      runJson: () => source.runJson(),
      file: async (path) => {
        if (path === 'metrics.csv') await waits;
        return source.file(path);
      },
    });
    await vi.waitFor(() => expect(p.state).toMatchObject({ frame: 0, step: 0, t: 0 }));
    expect($('[data-chart="group:SIR"] .cxp-key-value')!.textContent).not.toBe('59');
    send();
    await loading;
    await flush();
    expect($('[data-chart="group:SIR"] .cxp-key-value')!.textContent).toBe('59');
  });

  it('abandons a load that a newer call replaces', async () => {
    create();
    const first = player!.loadRecording(recordingFromFiles(files));
    player!.reset(meta);
    await expect(first).rejects.toBeInstanceOf(AbortError);
    expect(player!.state.mode).toBe('live');
  });

  it('switches to live mode when frames are pushed after a recording', async () => {
    create();
    await player!.loadRecording(recordingFromFiles(files));
    player!.pushFrame(frames[0]!);
    expect(player!.state).toMatchObject({ mode: 'live', frames: 1 });
  });
});

describe('Player: destroy', () => {
  it('removes its DOM, stops listening and ignores later calls', async () => {
    create().reset(meta);
    const load = player!.loadRecording(recordingFromFiles(buildRecording({ ...sim })));
    player!.destroy();
    await expect(load).rejects.toBeInstanceOf(AbortError);
    expect(container.children).toHaveLength(0);
    player!.pushFrame(frames[0]!);
    player!.reset(meta);
    player!.setStatus({ status: 'running' });
    expect(container.children).toHaveLength(0);
    await expect(player!.loadRecording(recordingFromFiles({}))).rejects.toBeInstanceOf(AbortError);
    player = null;
  });
});

describe('renderValue', () => {
  it('shows a number big, an object as a list, records as a table and the rest as JSON', () => {
    expect(renderValue(42).textContent).toBe('42');
    expect(renderValue('hello').className).toBe('cxp-big');
    const kv = renderValue({ alive: 3, ratio: 0.12345678, nested: { a: 1 } });
    expect([...kv.querySelectorAll('dt')].map((e) => e.textContent)).toEqual(['alive', 'ratio', 'nested']);
    expect([...kv.querySelectorAll('dd')].map((e) => e.textContent)).toEqual(['3', '0.123457', '{"a":1}']);
    const table = renderValue([
      { id: 1, name: 'a' },
      { id: 2, extra: true },
    ]);
    expect([...table.querySelectorAll('th')].map((e) => e.textContent)).toEqual(['id', 'name', 'extra']);
    expect([...table.querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ['1', 'a', ''],
      ['2', '', 'true'],
    ]);
    expect(renderValue([1, 2.5, 'x']).textContent).toBe('1, 2.5, x');
    expect(renderValue([[1, 2], [3]]).tagName).toBe('PRE');
    expect(renderValue(null).textContent).toBe('null');
  });
});

describe('Player: limits and odd names', () => {
  it('lays out at most 256 channels and says how many it left out', () => {
    const order = Array.from({ length: 300 }, (_, i) => `v${i}`);
    create().reset({ channels: { order, items: Object.fromEntries(order.map((n) => [n, { kind: 'value' }])) } });
    expect($$('[data-kind="value"]')).toHaveLength(256);
    expect($('.cxp-main > .cxp-hint')!.textContent).toBe('44 more channels not shown (at most 256).');
    // Frames for the left-out channels are ignored, not drawn.
    player!.pushFrame({
      step: 0,
      t: 0,
      channels: { v299: { kind: 'value', value: 1 }, extra: { kind: 'value', value: 2 } },
    });
    expect($$('[data-kind="value"]')).toHaveLength(256);
    expect($('.cxp-main > .cxp-hint')!.textContent).toBe('45 more channels not shown (at most 256).');
  });

  it('loads a metrics.csv with 20,000 names quickly, charting the first ones', async () => {
    create();
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ step: 0, t: 0, name: `m${i}`, value: i }));
    const files = buildRecording({ frames: [], channels: { order: [], items: {} }, metrics: rows });
    const start = performance.now();
    await player!.loadRecording(recordingFromFiles(files));
    expect(performance.now() - start).toBeLessThan(3000);
    expect($$('[data-chart]')).toHaveLength(256);
    expect($('.cxp-main > .cxp-hint')!.textContent).toBe('19744 more channels not shown (at most 256).');
  });

  it('shows channels named like Object.prototype members', async () => {
    create().reset({ channels: { order: [], items: {} } });
    const frame = decodeFrame(
      JSON.parse(
        '{"step":0,"t":0,"channels":{"constructor":{"kind":"value","value":"c"},"toString":{"kind":"value","value":"t"},' +
          '"__proto__":{"kind":"value","value":"p"}},"metrics":[["hasOwnProperty",1],["valueOf",2]]}',
      ),
    );
    player!.pushFrame(frame);
    await flush();
    expect($$('[data-kind="value"]').map((e) => e.dataset['channel'])).toEqual([
      'constructor',
      'toString',
      '__proto__',
    ]);
    expect($$('[data-kind="value"] .cxp-big').map((e) => e.textContent)).toEqual(['c', 't', 'p']);
    expect($$('[data-chart]').map((e) => e.dataset['chart'])).toEqual(['metric:hasOwnProperty', 'metric:valueOf']);
  });
});

describe('Player: state, error and params()', () => {
  const files = buildRecording({ ...sim, framesPerChunk: 10, dt: 0.1 });

  it("emits 'state' as replay playback changes", async () => {
    create();
    const states: Api.PlayerState[] = [];
    player!.on('state', (s) => states.push(s));
    await player!.loadRecording(recordingFromFiles(files));
    expect(states.at(-1)).toMatchObject({ mode: 'replay', playback: 'paused', frame: 0, frames: 31, step: 0 });
    player!.setSpeed(8);
    player!.play();
    expect(states.at(-1)).toMatchObject({ playback: 'playing', speed: 8 });
    await vi.waitFor(() => expect(states.at(-1)).toMatchObject({ playback: 'ended', frame: 30, step: 30 }), {
      timeout: 3000,
    });
    // Frames in between were reported, each once.
    const frames = states.map((s) => s.frame);
    expect(frames.length).toBeGreaterThan(3);
    expect(new Set(states.map((s) => JSON.stringify(s))).size).toBe(states.length);
    player!.seek(3);
    expect(states.at(-1)).toMatchObject({ playback: 'paused', frame: 3 });
  });

  it("emits 'state' in live mode from frames and the run status", () => {
    create().reset(meta);
    const states: Api.PlayerState[] = [];
    player!.on('state', (s) => states.push(s));
    player!.setStatus({ status: 'running' });
    player!.pushFrame(frames[0]!);
    player!.pushFrame(frames[1]!);
    expect(states.at(-1)).toMatchObject({
      mode: 'live',
      playback: 'playing',
      frame: 1,
      step: 1,
      t: 0.1,
      following: true,
    });
    player!.setStatus({ status: 'paused' });
    expect(states.at(-1)!.playback).toBe('paused');
    player!.setStatus({ status: 'completed' });
    expect(states.at(-1)!.playback).toBe('ended');
  });

  it("emits 'error' for a chunk that fails after loading", async () => {
    create();
    const errors: Api.PlayerError[] = [];
    player!.on('error', (e) => errors.push(e));
    const partial = { ...files, 'frames/000002.cxf.gz': new Uint8Array([1, 2, 3]) };
    await player!.loadRecording(recordingFromFiles(partial));
    player!.seek(25);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({ source: 'recording', message: 'chunk is not gzip data' });
  });

  it("isolates a panel that fails to draw and emits 'error' for it", async () => {
    create().reset({ channels: { order: [], items: {} } });
    const errors: Api.PlayerError[] = [];
    player!.on('error', (e) => errors.push(e));
    const bad = {};
    Object.defineProperty(bad, 'boom', {
      enumerable: true,
      get: () => {
        throw new Error('getter failed');
      },
    });
    let deep: unknown = 0;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    player!.pushFrame({
      step: 0,
      t: 0,
      channels: {
        bad: { kind: 'value', value: bad },
        deep: { kind: 'value', value: deep },
        fine: { kind: 'value', value: 42 },
      },
    });
    await flush();
    expect($('[data-channel="bad"] .cxp-hint')!.textContent).toBe("Can't show this value");
    expect($('[data-channel="deep"] pre')!.textContent).toContain('…');
    expect($('[data-channel="fine"] .cxp-big')!.textContent).toBe('42');
    expect(errors).toEqual([expect.objectContaining({ source: 'render', channel: 'bad', message: 'getter failed' })]);
  });

  it("lists a replay's values as text, with nothing to change, when asked to", async () => {
    create();
    const seen: Record<string, unknown>[] = [];
    player!.on('params', (v) => seen.push(v));
    await player!.loadRecording(recordingFromFiles(buildRecording({ ...sim, params: { n: 500, wrap: false } })), {
      params: SCENARIO_PARAMS as unknown as ParamJSON[],
      paramsReadOnly: true,
    });
    const rows = $$('.cxp-params .cxp-param-row').map((row) => [
      row.querySelector('dt')!.textContent,
      row.querySelector('.cxp-param-value')!.textContent,
    ]);
    expect(rows).toEqual([
      ['n', '500'],
      ['radius', '8 m'],
      ['wrap', 'false'],
      ['layout', 'random'],
      ['speed', '2'],
    ]);
    expect($('.cxp-params .cxp-param-row[data-param="n"] .cxp-hint')!.textContent).toBe('Number of boids');
    expect($('.cxp-params .cxp-params-note')!.textContent).toBe("This run's values");
    expect($$('.cxp-params input, .cxp-params select, .cxp-params button')).toEqual([]);
    expect(player!.params()).toEqual({ n: 500, radius: 8, wrap: false, layout: 'random', speed: 2 });
    expect(seen).toEqual([]);

    // A live run's form is editable again.
    player!.reset(meta);
    expect($('.cxp-params .cxp-field[data-param="n"] input[type="range"]')).not.toBeNull();
    expect($('.cxp-params .cxp-param-row')).toBeNull();
  });

  it("a live run's form starts at the values it runs with, and Defaults goes back to the schema's", () => {
    create();
    const seen: Record<string, unknown>[] = [];
    player!.on('params', (v) => seen.push(v));
    player!.reset({ ...meta, values: { n: 500, wrap: false } });
    expect(player!.params()).toEqual({ n: 500, radius: 8, wrap: false, layout: 'random', speed: 2 });
    expect(seen).toEqual([]);
    ($('.cxp-params button[type="button"]') as HTMLButtonElement).click();
    expect(player!.params()).toMatchObject({ n: 300, wrap: true });
    expect(seen).toHaveLength(1);
  });

  it('params() returns the current values, starting with the run or default values', async () => {
    create();
    expect(player!.params()).toEqual({});
    await player!.loadRecording(recordingFromFiles(buildRecording({ ...sim, params: { n: 500, wrap: false } })), {
      params: SCENARIO_PARAMS as unknown as ParamJSON[],
    });
    expect(player!.params()).toEqual({ n: 500, radius: 8, wrap: false, layout: 'random', speed: 2 });
    const choice = $('.cxp-field[data-param="layout"] select') as HTMLSelectElement;
    choice.value = '1';
    choice.dispatchEvent(new Event('change'));
    expect(player!.params()).toMatchObject({ layout: 'grid' });
    player!.reset(meta);
    expect(player!.params()).toEqual({ n: 300, radius: 8, wrap: true, layout: 'random', speed: 2 });
  });

  it('setSpeed() shows the speed in the select, including speeds it does not list', () => {
    create().reset(meta);
    const select = $('.cxp-speed') as HTMLSelectElement;
    player!.setSpeed(4);
    expect(select.value).toBe('4');
    player!.setSpeed(3);
    expect(select.value).toBe('3');
    expect(select.selectedOptions[0]!.textContent).toBe('3×');
    player!.setSpeed(0.5);
    expect(select.value).toBe('0.5');
    expect(select.querySelector('option[data-custom]')).toBeNull();
    player!.setSpeed(-1);
    expect(player!.state.speed).toBe(0.5);
  });
});

describe('Player: stopping reads', () => {
  it('aborts the source and stops reading chunks when destroyed', async () => {
    const files = buildRecording({ ...sim, framesPerChunk: 5 });
    const inner = recordingFromFiles(files);
    const reads: string[] = [];
    const signals: AbortSignal[] = [];
    let gated = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const source: Api.RecordingSource = {
      runJson: (o) => inner.runJson(o),
      file: async (path, options) => {
        if (path.startsWith('frames/')) reads.push(path);
        if (options?.signal) signals.push(options.signal);
        if (gated) await gate; // hold reads open until the player is gone
        return inner.file(path, options);
      },
    };
    create();
    await player!.loadRecording(source);
    gated = true;
    player!.seek(30); // walks every chunk: 1, 2 and 3 are requested (one read plus two ahead)
    await new Promise((r) => setTimeout(r, 5));
    expect(reads).toEqual([
      'frames/000000.cxf.gz',
      'frames/000001.cxf.gz',
      'frames/000002.cxf.gz',
      'frames/000003.cxf.gz',
    ]);
    player!.destroy();
    player = null;
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(reads).toHaveLength(4); // nothing after destroy
    expect(signals.slice(1).every((s) => s.aborted)).toBe(true);
  });

  it('aborts the previous recording when another one loads', async () => {
    create();
    const signals: AbortSignal[] = [];
    const inner = recordingFromFiles(buildRecording({ ...sim }));
    const source: Api.RecordingSource = {
      runJson: (o) => {
        if (o?.signal) signals.push(o.signal);
        return inner.runJson(o);
      },
      file: (path, o) => inner.file(path, o),
    };
    await player!.loadRecording(source);
    await player!.loadRecording(recordingFromFiles(buildRecording({ ...sim })));
    expect(signals[0]!.aborted).toBe(true);
  });
});

describe('Player: sources that never answer', () => {
  const files = buildRecording({ ...sim, framesPerChunk: 10 });
  const forever = new Promise<never>(() => undefined);
  const hanging = (hang: (path: string | null) => boolean): Api.RecordingSource => {
    const inner = recordingFromFiles(files);
    return {
      runJson: (o) => (hang(null) ? forever : inner.runJson(o)),
      file: (path, o) => (hang(path) ? forever : inner.file(path, o)),
    };
  };

  it.each([
    ['run.json', (path: string | null) => path === null],
    ['metrics.csv', (path: string | null) => path === 'metrics.csv'],
    ['the first chunk', (path: string | null) => path === 'frames/000000.cxf.gz'],
  ])('rejects a load stuck on %s with AbortError when another load replaces it', async (_name, hang) => {
    create();
    const stuck = player!.loadRecording(hanging(hang));
    await new Promise((r) => setTimeout(r, 10));
    const next = player!.loadRecording(recordingFromFiles(files));
    await expect(stuck).rejects.toBeInstanceOf(AbortError);
    await next;
    expect(player!.state).toMatchObject({ mode: 'replay', frames: 31 });
  });

  it('rejects a stuck load with AbortError on reset() and on destroy()', async () => {
    create();
    const onReset = player!.loadRecording(hanging((p) => p === 'logs.jsonl'));
    await new Promise((r) => setTimeout(r, 10));
    player!.reset(meta);
    await expect(onReset).rejects.toBeInstanceOf(AbortError);
    const onDestroy = player!.loadRecording(hanging((p) => p === 'frames/000000.cxf.gz'));
    await new Promise((r) => setTimeout(r, 10));
    player!.destroy();
    player = null;
    await expect(onDestroy).rejects.toBeInstanceOf(AbortError);
  });
});

describe('Player: listeners that throw', () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps pushing frames and drawing when a 'state' listener throws", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    create().reset(meta);
    const calls: number[] = [];
    player!.on('state', () => {
      throw new Error('host bug');
    });
    player!.on('state', (s) => calls.push(s.frame));
    expect(() => {
      for (const f of frames.slice(0, 5)) player!.pushFrame(f);
    }).not.toThrow();
    expect(player!.state).toMatchObject({ frames: 5, step: 4 });
    expect(calls.at(-1)).toBe(4); // later listeners still hear about it
    await flush();
    expect($('[data-channel="stats"] .cxp-kv')!.textContent).toContain('step4'); // and the frame was drawn
    expect(errors).toHaveBeenCalledWith("@chaox/player: a 'state' listener threw", expect.any(Error));
  });

  it("plays a recording to the end when a 'state' listener throws on every frame", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    create();
    await player!.loadRecording(recordingFromFiles(buildRecording({ ...sim, framesPerChunk: 10 })));
    player!.on('state', () => {
      throw new Error('host bug');
    });
    player!.setSpeed(8);
    player!.play();
    await vi.waitFor(() => expect(player!.state).toMatchObject({ frame: 30, playback: 'ended' }), { timeout: 3000 });
  });

  it("survives throwing 'control', 'params' and 'error' listeners", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    create().reset(meta);
    const boom = (): never => {
      throw new Error('host bug');
    };
    player!.on('control', boom);
    player!.on('params', boom);
    player!.on('error', boom);
    $('.cxp-step')!.click();
    const box = $('.cxp-field[data-param="wrap"] input') as HTMLInputElement;
    box.checked = false;
    box.dispatchEvent(new Event('change'));
    expect(player!.params()).toMatchObject({ wrap: false });
    const bad = {};
    Object.defineProperty(bad, 'x', {
      enumerable: true,
      get: () => {
        throw new Error('getter');
      },
    });
    player!.pushFrame({ step: 0, t: 0, channels: { bad: { kind: 'value', value: bad } } });
    await flush();
    expect($('[data-channel="bad"] .cxp-hint')!.textContent).toBe("Can't show this value");
    expect(errors.mock.calls.map((c) => c[0])).toEqual([
      "@chaox/player: a 'control' listener threw",
      "@chaox/player: a 'params' listener threw",
      "@chaox/player: a 'error' listener threw",
    ]);
  });
});

describe('linked replay', () => {
  const files = buildRecording({
    ...sim,
    framesPerChunk: 2,
    frames: [0, 4, 9, 10, 13, 25, 29, 30].map((i) => sim.frames[i]!),
  });
  it('loads actual preceding frames on irregular grids and across chunk boundaries', async () => {
    const p = create({ cacheBytes: 0 });
    await p.loadRecording(recordingFromFiles(files));
    p.play();
    for (const [step, expected] of [
      [20, 13],
      [30, 30],
      [31, 30],
      [9, 9],
      [8, 4],
      [0, 0],
    ] as const) {
      await p.seekStep(step);
      expect(p.state).toMatchObject({ step: expected, playing: false });
      expect(p.state.t).not.toBeNull();
    }
    await expect(p.seekStep(-1)).rejects.toThrow(RangeError);
    await expect(p.seekStep(NaN)).rejects.toThrow(RangeError);
  });
  it('never overwrites a later selection with a slower chunk', async () => {
    const p = create();
    await p.loadRecording(recordingFromFiles(files));
    const pending = p.seekStep(29);
    await p.seekStep(4);
    await expect(pending).rejects.toThrow(AbortError);
    expect(p.state.step).toBe(4);
  });
  it('discards a late chunk error after a newer selection succeeds or playback takes over', async () => {
    const p = create();
    const inner = recordingFromFiles(files);
    let reject!: (error: Error) => void;
    const delayed = new Promise<ArrayBuffer>((_, fail) => (reject = fail));
    await p.loadRecording({
      runJson: () => inner.runJson(),
      file: (path) => (path.endsWith('000001.cxf.gz') ? delayed : inner.file(path)),
    });
    const superseded = p.seekStep(9);
    await p.seekStep(4);
    reject(new Error('late file error'));
    await expect(superseded).rejects.toThrow(AbortError);
    expect(p.state.step).toBe(4);
    // The current request must still surface genuine failures.
    await expect(p.seekStep(9)).rejects.toThrow('late file error');
  });
  it('displays actual scene and selected metric steps distinctly', async () => {
    const p = create();
    await p.loadRecording(recordingFromFiles(files));
    await p.seekStep(20);
    await flush();
    expect($('.cxp-seek')!.getAttribute('aria-valuetext')).toContain('sampled frame for step 20');
    expect(p.state.step).toBe(13);
    expect($('.cxp-chart-seek')!.getAttribute('aria-valuenow')).toBe('20');
  });
  it('links spatial-only comparisons and keeps a chart fallback for metric-only recordings', async () => {
    const p = create({ sceneOnly: true });
    await p.loadRecording(recordingFromFiles(files));
    expect($('[data-kind="points"]')).not.toBeNull();
    expect($('[data-chart]')).toBeNull();
    p.reset({ channels: { order: ['m'], items: { m: { kind: 'metric' } } } });
    expect($('[data-chart]')).not.toBeNull();
  });
  it('detects a mismatched declared chunk step before presenting its frame', async () => {
    const manifest = JSON.parse(new TextDecoder().decode(files['run.json'])) as {
      frames: { chunks: { last_step: number }[] };
    };
    manifest.frames.chunks[0]!.last_step = 3;
    const bad = { ...files, 'run.json': new TextEncoder().encode(JSON.stringify(manifest)) };
    await expect(create().loadRecording(recordingFromFiles(bad))).rejects.toThrow(/frame steps/);
  });
});
