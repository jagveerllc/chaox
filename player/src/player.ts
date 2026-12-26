/**
 * The Player (CONTRACTS.md C8): lays out panels from a channel index and shows either a live run (frames pushed
 * one by one, with a bounded history to scrub) or a recording (C4, frame chunks fetched as playback needs them).
 *
 * Everything is drawn from one requestAnimationFrame loop: pushing frames, seeking or resizing only marks what
 * changed, so a burst of frames costs one draw.
 */

import { ChangeLog, MAX_CHANGES } from './changes';
import { AbortError, FormatError, describe, notify, untilAborted } from './errors';
import { planImage, renderImage, type ExportImageOptions } from './export/image';
import {
  exportPanels,
  planExport,
  type ExportPanel,
  type ExportProgress,
  type ExportVideoOptions,
} from './export/plan';
import { renderVideo } from './export/video';
import { formatTime } from './format';
import { IndexBuilder, MAX_CHANNELS, layoutFromIndex, type ChartSpec, type SpatialKind } from './layout';
import { RunningRange } from './palette';
import { metricReader, parseLogsJsonl } from './parse';
import { ChunkedRecording, readRunJson, type RunInfo } from './replay';
import { anySignal } from './source';
import { readTheme, type CanvasTheme } from './render/theme';
import { LiveHistory, MetricStore, LogStore, type HistoryLimits } from './store';
import { inTurns } from './turns';
import type {
  ChannelIndex,
  ChannelPayload,
  ControlEvent,
  Frame,
  LogEntry,
  MetricRow,
  ParamJSON,
  RecordingSource,
  RunError,
  RunMeta,
  RunStatus,
} from './types';
import { ICONS, h, icon, setHidden, setText } from './ui/dom';
import { BarsPanel, ChartPanel, LogPanel, ValueCard, type Cursor } from './ui/panels';
import { ParamsForm } from './ui/params';
import { createSpatialPanel, rangeValues, type PanelContext, type SpatialPanel } from './ui/spatial';
import { injectStyles } from './ui/styles';

export type Theme = 'dark' | 'light';

export interface PlayerOptions {
  theme?: Theme;
  /** Externally synchronized replay. Hide independent transport controls and prefer spatial panels. */
  sceneOnly?: boolean;
  /** Show the run's status in the bar (default true). Turn off when the page around the player says it. */
  showStatus?: boolean;
  /** Add the player's stylesheet to the document (default true). Turn off when the page links dist/player.css. */
  injectStyles?: boolean;
  /** Bounds on the live history kept for scrubbing (default 1000 frames, about 256 MB of payloads). */
  history?: HistoryLimits;
  /** Limit interactive canvas resolution and the replay cache. Automatic on devices reporting up to 4 GiB. */
  lowMemory?: boolean;
  /** Bytes of decoded recording frames kept in memory (default 256 MiB, or 32 MiB in low-memory mode). */
  cacheBytes?: number;
}

export interface LoadRecordingOptions {
  /** The parameter schema, to show the parameters form (run.json has only the values). */
  params?: ParamJSON[];
  /**
   * Show the run's parameter values as text instead of a form, for a host that doesn't run the recording again
   * when they change (default false: the form is editable and emits `params`).
   */
  paramsReadOnly?: boolean;
}

type Mode = 'idle' | 'live' | 'replay';

/** Live: the run is going, waiting, or over. Replay: the player is playing, paused, or stopped at the last frame. */
export type Playback = 'playing' | 'paused' | 'ended';

export interface PlayerState {
  mode: Mode;
  playback: Playback;
  /** The shown frame: 0 is the first recorded frame, or the oldest frame kept in a live history; -1 for none. */
  frame: number;
  frames: number;
  step: number | null;
  t: number | null;
  playing: boolean;
  /** Live: whether the newest frame is shown (not scrubbed back). */
  following: boolean;
  speed: number;
}

/** A problem after loadRecording() resolved: a chunk that failed to load or decode, or a panel that failed to draw. */
export interface PlayerError {
  source: 'recording' | 'render';
  message: string;
  /** The channel whose panel failed to draw. */
  channel?: string;
  error: unknown;
}

type ControlListener = (control: ControlEvent) => void;
type ParamsListener = (values: Record<string, unknown>) => void;
type StateListener = (state: PlayerState) => void;
type ErrorListener = (error: PlayerError) => void;

const ENDED = new Set(['completed', 'failed', 'time_limit', 'canceled', 'error']);

/** Recorded frames per second at 1x speed. */
export const REPLAY_FPS = 30;
export const SPEEDS = [0.25, 0.5, 1, 2, 4, 8];

const STATUS_TONES: Record<string, string> = {
  running: 'accent',
  'loading-runtime': 'busy',
  loading: 'busy',
  completed: 'success',
  failed: 'danger',
  error: 'danger',
  time_limit: 'warning',
  canceled: 'warning',
};

const STATUS_LABELS: Record<string, string> = {
  'loading-runtime': 'Loading runtime',
  loading: 'Loading',
  time_limit: 'Time limit',
};

const raf: (cb: (now: number) => void) => number =
  typeof requestAnimationFrame === 'function'
    ? (cb) => requestAnimationFrame(cb)
    : (cb) => setTimeout(() => cb(performance.now()), 16) as unknown as number;
const cancelRaf: (id: number) => void =
  typeof cancelAnimationFrame === 'function' ? (id) => cancelAnimationFrame(id) : (id) => clearTimeout(id);

const EMPTY_INDEX: ChannelIndex = { order: [], items: {} };

export class Player {
  private readonly root: HTMLElement;
  private readonly options: PlayerOptions;
  private readonly ui: {
    play: HTMLButtonElement;
    step: HTMLButtonElement;
    reset: HTMLButtonElement;
    speed: HTMLSelectElement;
    seek: HTMLInputElement;
    readout: HTMLElement;
    live: HTMLButtonElement;
    status: HTMLElement;
    error: HTMLElement;
    notice: HTMLElement;
    body: HTMLElement;
    main: HTMLElement;
    side: HTMLElement;
    spatial: HTMLElement;
    charts: HTMLElement;
    values: HTMLElement;
    other: HTMLElement;
    empty: HTMLElement;
  };
  private mode: Mode = 'idle';
  private index = new IndexBuilder();
  private live: LiveHistory | null = null;
  private recording: ChunkedRecording | null = null;
  private runInfo: RunInfo | null = null;
  /** The recording's source, once loadRecording() has read it (exports read it again). */
  private source: RecordingSource | null = null;
  private readonly metrics = new MetricStore();
  private readonly logs = new LogStore();
  private ranges = new Map<string, RunningRange>();
  private spatial = new Map<string, SpatialPanel>();
  private charts = new Map<string, ChartPanel | BarsPanel>();
  private cards = new Map<string, ValueCard>();
  private readonly logPanel: LogPanel;
  private paramsForm: ParamsForm | null = null;
  private paramSchema: ParamJSON[] = [];
  private changes = new ChangeLog();
  /** How many steps a live run is planned to take; null when it runs until stopped, or nobody said. */
  private plannedSteps: number | null = null;
  private fill = false;
  private cursor = -1;
  private seekRevision = 0;
  private loadRevision = 0;
  private sampledFor: number | null = null;
  private following = true;
  private playing = false;
  private buffering = false;
  private speed = 1;
  private lastTick = 0;
  private carry = 0;
  private runStatus: RunStatus | null = null;
  private generation = 0;
  /** Aborts the current recording's reads when it is replaced or the player is destroyed. */
  private loadAbort: AbortController | null = null;
  private lastState = '';
  private rafId = 0;
  private destroyed = false;
  private theme: CanvasTheme;
  private themeVersion = 0;
  private readonly controlListeners = new Set<ControlListener>();
  private readonly paramsListeners = new Set<ParamsListener>();
  private readonly changeListeners = new Set<ParamsListener>();
  private readonly stateListeners = new Set<StateListener>();
  private readonly errorListeners = new Set<ErrorListener>();
  private readonly panelContext: PanelContext;

  constructor(container: HTMLElement, options: PlayerOptions = {}) {
    // This coarse browser hint is optional. Never infer memory from screen size or the user agent.
    const memory = (container.ownerDocument.defaultView?.navigator as { deviceMemory?: number } | undefined)
      ?.deviceMemory;
    const lowMemory = options.lowMemory ?? (typeof memory === 'number' && memory > 0 && memory <= 4);
    this.options = { ...options, cacheBytes: options.cacheBytes ?? (lowMemory ? 32 * 1024 * 1024 : undefined) };
    this.logPanel = new LogPanel(options.sceneOnly ? undefined : (step) => this.seekChart(step));
    if (options.injectStyles !== false) injectStyles(container.ownerDocument);
    this.panelContext = {
      maxPixelRatio: lowMemory ? 2 : 3,
      theme: () => this.theme,
      themeVersion: () => this.themeVersion,
      history: (name, k) => this.historyAt(name, k),
      range: (name) => this.rangeOf(name),
      requestRender: () => this.requestRender(),
      reportError: (channel, error) => this.reportError('render', error, channel),
    };

    const button = (label: string, paths: string[], onClick: () => void, extra = ''): HTMLButtonElement => {
      const b = h('button', {
        class: `cxp-btn cxp-btn-icon ${extra}`.trim(),
        attrs: { type: 'button', 'aria-label': label, title: label },
        on: { click: onClick },
      });
      b.append(icon(paths));
      return b;
    };
    const play = button('Play', ICONS.play, () => this.onPlayButton(), 'cxp-btn-primary cxp-play');
    const step = button('Step forward', ICONS.step, () => this.onStepButton(), 'cxp-step');
    const reset = button('Reset', ICONS.reset, () => this.onResetButton(), 'cxp-reset');
    const speed = h('select', { class: 'cxp-select cxp-speed', attrs: { 'aria-label': 'Speed', title: 'Speed' } });
    for (const s of SPEEDS) speed.append(h('option', { text: `${s}×`, attrs: { value: String(s) } }));
    speed.value = '1';
    speed.addEventListener('change', () => this.onSpeedChange(Number(speed.value)));
    const seek = h('input', {
      class: 'cxp-range cxp-seek',
      attrs: { type: 'range', min: '0', max: '0', step: '1', value: '0', 'aria-label': 'Frame' },
    });
    seek.addEventListener('input', () => this.seekTo(this.firstSeq() + Number(seek.value), true));
    const readout = h('span', { class: 'cxp-readout', attrs: { 'aria-live': 'off' } });
    const live = h('button', {
      class: 'cxp-btn cxp-btn-ghost cxp-btn-sm cxp-live',
      attrs: { type: 'button', 'aria-pressed': 'true', title: 'Follow the newest frame' },
      on: { click: () => this.seekTo(this.lastSeq(), true) },
    });
    live.append(icon(ICONS.live), 'Live');
    const status = h('span', { class: 'cxp-pill cxp-status', attrs: { role: 'status', 'aria-live': 'polite' } });

    const spatial = h('div', { class: 'cxp-grid cxp-grid-space' });
    const charts = h('div', { class: 'cxp-grid cxp-grid-charts' });
    const values = h('div', { class: 'cxp-grid cxp-grid-cards' });
    const other = h('div', { class: 'cxp-hint' });
    const empty = h('div', { class: 'cxp-empty', text: 'Nothing to show yet.' });
    const main = h('div', { class: 'cxp-main' });
    const side = h('div', { class: 'cxp-side' });
    const body = h('div', { class: 'cxp-body' }, [main, side]);
    const error = h('div', { class: 'cxp-error', attrs: { role: 'alert' } });
    const notice = h('div', { class: 'cxp-notice', attrs: { role: 'alert' } });

    this.root = h('div', { class: 'cxp', attrs: { 'data-theme': options.theme === 'light' ? 'light' : 'dark' } }, [
      h('div', { class: 'cxp-bar', attrs: { role: 'toolbar', 'aria-label': 'Playback' } }, [
        play,
        step,
        reset,
        speed,
        seek,
        readout,
        live,
        ...(options.showStatus === false ? [] : [h('span', { class: 'cxp-spacer' }), status]),
      ]),
      error,
      notice,
      body,
    ]);
    if (options.sceneOnly) this.root.classList.add('cxp-scene-only');
    else this.root.addEventListener('keydown', (e) => this.onKey(e));
    this.ui = {
      play,
      step,
      reset,
      speed,
      seek,
      readout,
      live,
      status,
      error,
      notice,
      body,
      main,
      side,
      spatial,
      charts,
      values,
      other,
      empty,
    };
    container.appendChild(this.root);
    this.theme = readTheme(this.root);
    this.showError(null);
    this.showNotice(null);
    this.syncLayout();
    this.syncControls();
    this.requestRender();
  }

  // ─── Public API (C8) ──────────────────────────────────────────────────────────────────────────────────────

  /** Clears everything and lays out panels from the channel index; frames then come from pushFrame (live). */
  reset(meta: RunMeta): void {
    if (this.destroyed) return;
    this.clear('live');
    this.live = new LiveHistory(this.options.history);
    this.index.merge(meta.channels ?? EMPTY_INDEX);
    const values = meta.values && typeof meta.values === 'object' ? meta.values : {};
    this.setParams(meta.params ?? [], values);
    this.changes = this.startOfChanges(values);
    this.plannedSteps = meta.settings?.steps ?? null;
    this.syncLayout();
    this.syncControls();
    this.requestRender();
  }

  /** Live: takes a decoded frame, shows it (unless the viewer scrubbed back) and keeps it in a bounded history. */
  pushFrame(frame: Frame): void {
    if (this.destroyed) return;
    if (this.mode !== 'live' || !this.live) this.reset({ channels: EMPTY_INDEX });
    const history = this.live!;
    const dropped = this.index.dropped;
    let layoutChanged = false;
    for (const [name, payload] of Object.entries(frame.channels ?? {})) {
      if (!this.index.has(name)) {
        if (!this.index.add(name, { kind: payload.kind })) continue; // over the channel limit
        layoutChanged = true;
      }
      this.track(name, payload);
    }
    for (const [name, value] of frame.metrics ?? []) {
      if (!this.index.has(name)) {
        if (!this.index.add(name, { kind: 'metric' })) continue;
        layoutChanged = true;
      }
      this.metrics.add(frame.step, frame.t, name, value);
    }
    if (frame.logs?.length) this.logs.add(frame.logs);
    if (frame.changed && frame.step > 0)
      this.changes.add({ step: frame.step, params: frame.changed }, frame.t / frame.step);
    if (this.index.dropped !== dropped) layoutChanged = true; // the note counts them
    const seq = history.push(frame);
    if (this.following || this.cursor < history.start) {
      this.cursor = this.following ? seq : history.start;
      this.sampledFor = null;
    }
    if (layoutChanged) this.syncLayout();
    this.syncControls();
    this.requestRender();
  }

  /** Adds metric rows (e.g. from metrics.csv), in step order. */
  addMetrics(rows: MetricRow[]): void {
    if (this.destroyed) return;
    const dropped = this.index.dropped;
    let layoutChanged = false;
    for (const row of rows) {
      if (!this.index.has(row.name)) {
        if (!this.index.add(row.name, { kind: 'metric' })) continue;
        layoutChanged = true;
      }
      this.metrics.add(row.step, row.t, row.name, row.value);
    }
    if (layoutChanged || this.index.dropped !== dropped) this.syncLayout();
    this.requestRender();
  }

  addLogs(entries: LogEntry[]): void {
    if (this.destroyed) return;
    this.logs.add(entries);
    this.requestRender();
  }

  /** Shows the run's status, and its error (C1 error JSON) when it has one. */
  setStatus(s: RunStatus): void {
    if (this.destroyed) return;
    this.runStatus = { ...s };
    this.showError(s.error ?? null);
    this.syncControls();
    this.requestRender();
  }

  /**
   * Replays a C4 recording: reads run.json, metrics and logs, shows the first frame and resolves; later frame
   * chunks are fetched as playback or seeking needs them. Rejects when the recording can't be read (the error is
   * shown in the player too), or with an AbortError when reset(), loadRecording() or destroy() replaces it.
   */
  async loadRecording(source: RecordingSource, options: LoadRecordingOptions = {}): Promise<void> {
    if (this.destroyed) throw new AbortError('the player was destroyed');
    this.clear('replay');
    const generation = this.generation;
    const abort = new AbortController();
    this.loadAbort = abort;
    const signal = abort.signal;
    const current = (): void => {
      if (generation !== this.generation || this.destroyed) throw new AbortError('replaced by a newer load');
    };
    this.runStatus = { status: 'loading' };
    this.syncControls();
    try {
      // Every wait is raced against the signal: a source that stops answering can't leave this load pending.
      const info = readRunJson(await untilAborted(source.runJson({ signal }), signal));
      current();
      this.runInfo = info;
      this.index.merge(info.channels);
      this.setParams(options.params ?? [], info.params, options.paramsReadOnly === true);
      this.changes = this.startOfChanges(info.params);
      for (const change of info.changes) this.changes.add(change, info.dt ?? 1);
      const recording = new ChunkedRecording(source, info, {
        signal,
        cacheBytes: this.options.cacheBytes,
        onFrames: (frames) => {
          if (generation !== this.generation) return;
          for (const frame of frames)
            for (const [name, payload] of Object.entries(frame.channels)) this.track(name, payload);
        },
      });
      this.recording = recording;
      this.syncLayout();
      const files = Promise.all([
        info.metricsFile ? source.file(info.metricsFile, { signal }).then(text) : Promise.resolve(null),
        info.logsFile ? source.file(info.logsFile, { signal }).then(text) : Promise.resolve(null),
      ]);
      files.catch(() => undefined); // awaited after the first picture, which doesn't wait for millions of numbers
      if (recording.count > 0) {
        this.cursor = 0;
        recording.pinned = 0;
        await untilAborted(recording.ensure(0), signal);
        current();
        this.syncControls();
        this.requestRender();
      }
      const [metricsText, logsText] = await untilAborted(files, signal);
      current();
      if (metricsText !== null) {
        // One pass: each name is looked up once (metrics the index didn't list get charts, up to the limit).
        const admitted = new Map<string, boolean>();
        const read = metricReader(
          metricsText,
          (step, t, name, value) => {
            let ok = admitted.get(name);
            if (ok === undefined) {
              ok = this.index.has(name) || this.index.add(name, { kind: 'metric' });
              admitted.set(name, ok);
            }
            if (ok) this.metrics.add(step, t, name, value);
          },
          info,
        );
        const turn = inTurns();
        while (read(5000) === undefined) {
          await turn();
          current();
        }
      }
      if (logsText !== null) {
        const entries = parseLogsJsonl(logsText);
        if (info.logEntries !== undefined && entries.length !== info.logEntries)
          throw new FormatError(`logs.jsonl has ${entries.length} entries; run.json says ${info.logEntries}`);
        this.logs.add(entries);
      }
      this.runStatus = {
        status: info.status,
        ...(info.stepsCompleted !== null ? { step: info.stepsCompleted } : {}),
        ...(info.t !== null ? { t: info.t } : {}),
        error: info.error,
      };
      this.showError(info.error);
      this.syncLayout();
      this.source = source;
      this.syncControls();
      this.requestRender();
    } catch (error) {
      if (error instanceof AbortError || generation !== this.generation || this.destroyed) {
        throw error instanceof AbortError ? error : new AbortError('replaced by a newer load');
      }
      {
        // An incomplete recording must not leave its partial charts or controls available for playback.
        this.clear('replay');
        this.setParams([], {});
        this.syncLayout();
        this.runStatus = { status: 'error' };
        this.showNotice(`Couldn't load the recording: ${describe(error)}`);
        this.syncControls();
      }
      throw error;
    }
  }

  /**
   * Listens to the controls (live mode: the host runs the simulation), the parameters form (`params` starts the run
   * again with every value, `change` gives live parameters new values while it goes on), playback state changes, or errors after loadRecording() resolved. Returns an unsubscribe function.
   */
  on(event: 'control', cb: ControlListener): () => void;
  on(event: 'params' | 'change', cb: ParamsListener): () => void;
  on(event: 'state', cb: StateListener): () => void;
  on(event: 'error', cb: ErrorListener): () => void;
  on(
    event: 'control' | 'params' | 'change' | 'state' | 'error',
    cb: ControlListener | ParamsListener | StateListener | ErrorListener,
  ): () => void {
    const sets = {
      control: this.controlListeners,
      params: this.paramsListeners,
      change: this.changeListeners,
      state: this.stateListeners,
      error: this.errorListeners,
    };
    const set = sets[event] as Set<typeof cb> | undefined;
    if (!set) throw new TypeError(`unknown event ${JSON.stringify(event)}`);
    set.add(cb);
    return () => set.delete(cb);
  }

  /** Removes the player and stops everything it was doing. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.seekRevision++;
    this.sampledFor = null;
    this.generation++;
    this.loadAbort?.abort();
    this.recording?.close();
    if (this.rafId) cancelRaf(this.rafId);
    this.rafId = 0;
    for (const panel of this.spatial.values()) panel.destroy();
    for (const chart of this.charts.values()) chart.destroy();
    this.spatial.clear();
    this.charts.clear();
    this.cards.clear();
    this.controlListeners.clear();
    this.paramsListeners.clear();
    this.changeListeners.clear();
    this.paramsForm?.destroy();
    this.stateListeners.clear();
    this.errorListeners.clear();
    this.recording = null;
    this.live = null;
    this.root.remove();
  }

  // ─── Additions to C8 (see README) ─────────────────────────────────────────────────────────────────────────

  /** Switches between the dark and light theme. */
  setTheme(theme: Theme): void {
    if (this.destroyed) return;
    this.root.dataset['theme'] = theme === 'light' ? 'light' : 'dark';
    this.theme = readTheme(this.root);
    this.themeVersion++;
    this.requestRender();
  }

  /**
   * Takes the height of the container instead of the height of the contents, for a wide container with a height of its
   * own: the picture fills the left side, and the parameters, charts, values and log scroll beside it.
   */
  setFill(fill: boolean): void {
    if (this.destroyed || fill === this.fill) return;
    this.fill = fill;
    this.root.classList.toggle('cxp-fill', fill);
    this.arrange();
    this.requestRender();
  }

  /** Merges a newer channel index (e.g. metric groups known only after setup) without clearing any data. */
  setChannels(index: ChannelIndex): void {
    if (this.destroyed) return;
    this.index.merge(index);
    this.syncLayout();
    this.requestRender();
  }

  /** Replay: starts playback (from the start when at the end). Live mode: no effect (the host runs the simulation). */
  play(): void {
    if (this.mode !== 'replay' || !this.recording || this.recording.count === 0) return;
    if (this.cursor >= this.lastSeq()) this.seekTo(0, false);
    this.showNotice(null); // of a file that couldn't be loaded: it is asked for again
    this.seekRevision++;
    this.sampledFor = null;
    this.playing = true;
    this.lastTick = 0;
    this.carry = 0;
    this.syncControls();
    this.requestRender();
  }

  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    this.syncControls();
  }

  /** Replay: shows the next recorded frame. */
  step(): void {
    if (this.mode !== 'replay') return;
    this.pause();
    this.seekTo(Math.min(this.lastSeq(), this.cursor + 1), false);
  }

  /** Shows frame `index` (0 is the first recorded frame, or the oldest frame in the live history). */
  seek(index: number): void {
    this.seekTo(this.firstSeq() + Math.floor(index), true);
  }

  /**
   * Pause and seek to an actual simulation step, not a frame index. When the requested step was
   * not sampled, use the preceding frame (clamped to retained history) and report its real step.
   * Do not publish an interpolated chunk estimate or let an outstanding read undo a later seek.
   */
  async seekStep(step: number): Promise<void> {
    if (!Number.isSafeInteger(step) || step < 0) throw new RangeError('step must be a non-negative integer');
    if (this.destroyed) throw new AbortError('the player was destroyed');
    if (!this.frameCount()) return;
    const revision = ++this.seekRevision;
    this.pause();
    let lo = this.firstSeq();
    let hi = this.lastSeq();
    const recording = this.recording;
    if (recording) {
      const chunk = recording.chunkAtStep(step);
      lo = chunk.start;
      hi = lo + chunk.frames - 1;
      if (!recording.isReady(lo)) {
        try {
          await recording.ensure(lo);
        } catch (error) {
          if (revision !== this.seekRevision || this.destroyed) throw new AbortError('seek superseded');
          throw error;
        }
      }
    }
    if (revision !== this.seekRevision || this.destroyed) throw new AbortError('seek superseded');
    const stepOf = (seq: number): number => {
      const info = recording?.frameInfo(seq);
      const value = info?.exact ? info.step : this.live?.frame(seq)?.step;
      if (value === undefined) throw new Error('No recorded step available');
      return value;
    };
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (stepOf(mid) <= step) lo = mid;
      else hi = mid - 1;
    }
    this.seekTo(lo, true, stepOf(lo) === step ? null : step);
  }

  private seekChart(step: number): void {
    const generation = this.generation;
    this.seekStep(step).catch((error: unknown) => {
      if (generation !== this.generation || error instanceof AbortError) return;
      this.showNotice(`Couldn't seek to step ${step}: ${describe(error)}`);
      this.reportError('recording', error);
    });
  }

  setSpeed(speed: number): void {
    if (!(speed > 0) || !Number.isFinite(speed)) return;
    this.speed = speed;
    // The select shows it; a speed it doesn't list gets an option of its own.
    const select = this.ui.speed;
    select.querySelector('option[data-custom]')?.remove();
    if (!SPEEDS.includes(speed)) {
      select.append(h('option', { text: `${speed}×`, attrs: { value: String(speed), 'data-custom': '' } }));
    }
    if (select.value !== String(speed)) select.value = String(speed);
    this.syncControls();
  }

  /** The parameters form's current values (the run's values or the defaults until changed); {} without a form. */
  params(): Record<string, unknown> {
    return this.paramsForm?.current ?? {};
  }

  /** What the player shows: mode, frame position and playback state. */
  get state(): PlayerState {
    const info = this.cursorInfo();
    let playback: Playback = 'paused';
    if (this.mode === 'live') {
      const status = this.runStatus?.status ?? '';
      playback = status === 'running' ? 'playing' : ENDED.has(status) ? 'ended' : 'paused';
    } else if (this.mode === 'replay') {
      const count = this.frameCount();
      playback = this.playing ? 'playing' : count > 0 && this.cursor >= this.lastSeq() ? 'ended' : 'paused';
    }
    return {
      mode: this.mode,
      playback,
      frame: this.cursor < 0 ? -1 : this.cursor - this.firstSeq(),
      frames: this.frameCount(),
      step: info?.step ?? null,
      t: info?.t ?? null,
      playing: this.playing,
      following: this.following,
      speed: this.speed,
    };
  }

  /** The player's root element (`.cxp`). */
  get element(): HTMLElement {
    return this.root;
  }

  /** Panels available for export, including any charts hidden by a scene-only view. */
  get panels(): ExportPanel[] {
    return exportPanels(this.index.toIndex());
  }

  /**
   * Exports the loaded recording as a video (C17): WebM or MP4 through WebCodecs, or a GIF. Frames are drawn off
   * screen with the player's renderers at a fixed rate (one recorded frame per video frame, sampled evenly when the
   * range is longer than the cap) and encoded one by one; what the player shows is left alone. Rejects with a
   * RangeError for options out of range, an UnsupportedError where the browser can't encode the format, and an
   * AbortError when `options.signal` aborts or the player loads another recording or is destroyed.
   */
  async exportVideo(options: ExportVideoOptions, onProgress?: (progress: ExportProgress) => void): Promise<Blob> {
    if (this.destroyed) throw new AbortError('the player was destroyed');
    const source = this.source;
    const info = this.runInfo;
    if (this.mode !== 'replay' || !source || !info || !this.loadAbort) {
      throw new Error('exportVideo needs a loaded recording: await loadRecording() first');
    }
    const plan = planExport(options, info.frameCount);
    // Stops with the recording: a newer load, reset() or destroy() aborts it.
    const { signal, dispose } = anySignal([options.signal, this.loadAbort.signal]);
    try {
      return await renderVideo({
        source,
        info,
        index: this.index.toIndex(),
        metrics: this.metrics,
        marks: this.changes.marks,
        theme: this.theme,
        plan,
        options,
        signal,
        onProgress,
        onError: (channel, error) => this.reportError('render', error, channel),
      });
    } finally {
      dispose();
    }
  }

  /**
   * Exports one frame of the loaded recording as a PNG (C17, additive): drawn off screen like a video's frames, by
   * default the last frame at 640 x 400; what the player shows is left alone. Rejects with a RangeError for options out
   * of range, and an AbortError when `options.signal` aborts or the player loads another recording or is destroyed.
   */
  async exportImage(options: ExportImageOptions = {}): Promise<Blob> {
    if (this.destroyed) throw new AbortError('the player was destroyed');
    const source = this.source;
    const info = this.runInfo;
    if (this.mode !== 'replay' || !source || !info || !this.loadAbort) {
      throw new Error('exportImage needs a loaded recording: await loadRecording() first');
    }
    const plan = planImage(options, info.frameCount);
    const { signal, dispose } = anySignal([options.signal, this.loadAbort.signal]);
    try {
      return await renderImage({
        source,
        info,
        index: this.index.toIndex(),
        metrics: this.metrics,
        marks: this.changes.marks,
        theme: this.theme,
        plan,
        options,
        signal,
        onError: (channel, error) => this.reportError('render', error, channel),
      });
    } finally {
      dispose();
    }
  }

  // ─── State ────────────────────────────────────────────────────────────────────────────────────────────────

  private clear(mode: Mode): void {
    this.seekRevision++;
    this.sampledFor = null;
    this.generation++;
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.recording?.close();
    this.mode = mode;
    this.playing = false;
    this.buffering = false;
    this.cursor = -1;
    this.following = true;
    this.live = null;
    this.recording = null;
    this.runInfo = null;
    this.changes = new ChangeLog();
    this.source = null;
    this.runStatus = null;
    this.plannedSteps = null;
    this.lastState = '';
    this.index = new IndexBuilder();
    this.metrics.clear();
    this.logs.clear();
    this.ranges = new Map();
    for (const panel of this.spatial.values()) panel.destroy();
    for (const chart of this.charts.values()) chart.destroy();
    for (const card of this.cards.values()) card.destroy();
    this.spatial.clear();
    this.charts.clear();
    this.cards.clear();
    this.showError(null);
    this.showNotice(null);
  }

  private setParams(schema: ParamJSON[], values: Record<string, unknown>, readOnly = false): void {
    this.paramsForm?.destroy();
    this.paramsForm = null;
    this.paramSchema = Array.isArray(schema) ? schema.filter((p) => p && typeof p.name === 'string') : [];
    if (!this.options.sceneOnly && this.paramSchema.length > 0) {
      this.paramsForm = new ParamsForm(
        this.paramSchema,
        values,
        {
          change: (v) => notify(this.paramsListeners, v, 'params'),
          ...(this.mode === 'live' && this.changeListeners.size > 0
            ? {
                live: (v: Record<string, unknown>) => {
                  if (!this.underWay()) return false;
                  notify(this.changeListeners, v, 'change');
                  return true;
                },
              }
            : {}),
        },
        readOnly,
      );
    }
    this.arrange();
  }

  /** Nothing has changed yet: each parameter has the run's value, or its default. */
  private startOfChanges(values: Record<string, unknown>): ChangeLog {
    const defaults = this.paramSchema.map((param) => [param.name, param.default] as const);
    return new ChangeLog({ ...Object.fromEntries(defaults), ...values });
  }

  /** A live run has taken a step and can take more: its live parameters can change. */
  private underWay(): boolean {
    if (this.mode !== 'live' || !this.live) return false;
    return (this.live.frame(this.live.end)?.step ?? 0) > 0 && !ENDED.has(this.runStatus?.status ?? '');
  }

  /**
   * Puts the parts where they belong: the picture in the main column and the parameters beside it. A player that
   * fills its window has everything else beside the picture too, so nothing takes height from it.
   */
  private arrange(): void {
    const { body, main, side, empty, spatial, charts, values, other } = this.ui;
    const data = [charts, values, this.logPanel.el, other];
    const beside = this.fill && this.spatial.size > 0;
    reorder(main, [empty, spatial, ...(beside ? [] : data)]);
    reorder(side, [...(this.paramsForm ? [this.paramsForm.el] : []), ...(beside ? data : [])]);
    const used = this.paramsForm !== null || beside;
    setHidden(side, !used);
    body.classList.toggle('cxp-with-side', used);
  }

  private rangeOf(name: string): RunningRange {
    let range = this.ranges.get(name);
    if (!range) this.ranges.set(name, (range = new RunningRange()));
    return range;
  }

  /** Widens a channel's running min/max with a payload's numbers. */
  private track(name: string, payload: ChannelPayload): void {
    const values = rangeValues(payload);
    if (values) this.rangeOf(name).add(values);
  }

  private firstSeq(): number {
    if (this.mode === 'live') return this.live?.start ?? 0;
    return 0;
  }

  private lastSeq(): number {
    if (this.mode === 'live') return this.live ? this.live.end : -1;
    if (this.mode === 'replay') return this.recording ? this.recording.last : -1;
    return -1;
  }

  private frameCount(): number {
    return Math.max(0, this.lastSeq() - this.firstSeq() + 1);
  }

  private cursorInfo(): { step: number; t: number | null; exact: boolean } | null {
    if (this.cursor < 0) return null;
    if (this.mode === 'live') {
      const frame = this.live?.frame(this.cursor);
      return frame ? { step: frame.step, t: frame.t, exact: true } : null;
    }
    if (this.mode === 'replay') return this.recording?.frameInfo(this.cursor) ?? null;
    return null;
  }

  private historyAt(name: string, k: number): ChannelPayload[] {
    if (this.cursor < 0) return [];
    if (this.mode === 'live') return this.live?.history(this.cursor, name, k) ?? [];
    if (this.mode === 'replay') return this.recording?.history(this.cursor, name, k) ?? [];
    return [];
  }

  private seekTo(seq: number, fromUser: boolean, sampledFor: number | null = null): void {
    if (this.destroyed || this.frameCount() === 0) return;
    const target = Math.max(this.firstSeq(), Math.min(this.lastSeq(), seq));
    if (fromUser && this.playing) this.pause();
    this.seekRevision++;
    this.sampledFor = sampledFor;
    this.cursor = target;
    this.following = this.mode === 'live' && target === this.lastSeq();
    if (this.mode === 'replay' && this.recording) this.load(target);
    this.syncControls();
    this.requestRender();
  }

  /** Replay: makes sure the frame's chunk is (being) loaded; shows load errors. */
  private load(seq: number): void {
    const recording = this.recording!;
    const revision = ++this.loadRevision;
    this.showNotice(null);
    recording.pinned = recording.chunkOf(seq);
    this.buffering = false;
    if (recording.isReady(seq)) return;
    const generation = this.generation;
    this.buffering = true;
    recording.ensure(seq).then(
      () => {
        if (generation !== this.generation || this.loadRevision !== revision) return;
        this.buffering = false;
        this.syncControls();
        this.requestRender();
      },
      (error: unknown) => {
        if (generation !== this.generation || this.loadRevision !== revision || error instanceof AbortError) return;
        this.buffering = false;
        this.playing = false;
        this.showNotice(`Couldn't load frames: ${describe(error)}`);
        this.reportError('recording', error);
        this.syncControls();
      },
    );
  }

  // ─── Controls ─────────────────────────────────────────────────────────────────────────────────────────────

  private emit(control: ControlEvent): void {
    notify(this.controlListeners, control, 'control');
  }

  private reportError(source: PlayerError['source'], error: unknown, channel?: string): void {
    const event: PlayerError = {
      source,
      message: describe(error),
      error,
      ...(channel !== undefined ? { channel } : {}),
    };
    notify(this.errorListeners, event, 'error');
  }

  /** Tells 'state' listeners when the mode, playback, shown frame or speed changed. */
  private emitState(): void {
    if (this.mode === 'idle' || this.stateListeners.size === 0) return;
    const state = this.state;
    const key = JSON.stringify(state);
    if (key === this.lastState) return;
    this.lastState = key;
    notify(this.stateListeners, state, 'state');
  }

  private onPlayButton(): void {
    if (this.mode === 'replay') {
      if (this.playing) this.pause();
      else this.play();
    } else if (this.mode === 'live') {
      this.emit({ action: this.runStatus?.status === 'running' ? 'pause' : 'play' });
    }
  }

  private onStepButton(): void {
    if (this.mode === 'replay') this.step();
    else if (this.mode === 'live') this.emit({ action: 'step' });
  }

  private onResetButton(): void {
    if (this.mode === 'replay') {
      this.pause();
      this.seekTo(0, false);
    } else if (this.mode === 'live') {
      this.emit({ action: 'reset' });
    }
  }

  private onSpeedChange(speed: number): void {
    this.setSpeed(speed);
    if (this.mode === 'live') this.emit({ action: 'speed', value: speed });
  }

  private onKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    if (e.altKey || e.ctrlKey || e.metaKey || !target) return;
    if (target.closest('input, select, textarea, button, canvas, form, [contenteditable], [role="log"]')) return;
    if (e.key === ' ' || e.key === 'k') this.onPlayButton();
    else if (e.key === '.') this.seekTo(this.cursor + 1, true);
    else if (e.key === ',') this.seekTo(this.cursor - 1, true);
    else return;
    e.preventDefault();
  }

  // ─── View ─────────────────────────────────────────────────────────────────────────────────────────────────

  private syncControls(): void {
    if (this.destroyed) return;
    const { play, step, reset, speed, seek, live, status } = this.ui;
    const live_ = this.mode === 'live';
    const replay = this.mode === 'replay';
    const count = this.frameCount();
    const running = live_ ? this.runStatus?.status === 'running' : this.playing;
    const label = running ? 'Pause' : 'Play';
    if (play.getAttribute('aria-label') !== label) {
      play.setAttribute('aria-label', label);
      play.title = label;
      play.replaceChildren(icon(running ? ICONS.pause : ICONS.play));
    }
    play.disabled = !(live_ || (replay && count > 0));
    step.disabled = !(live_ || (replay && count > 0));
    reset.disabled = !(live_ || (replay && count > 0));
    speed.disabled = this.mode === 'idle';
    seek.disabled = count <= 1;
    const max = String(Math.max(0, count - 1));
    if (seek.max !== max) seek.max = max;
    const value = String(Math.max(0, this.cursor - this.firstSeq()));
    if (seek.value !== value) seek.value = value;
    setHidden(live, !live_);
    const following = live_ && this.following;
    if (live.getAttribute('aria-pressed') !== String(following)) live.setAttribute('aria-pressed', String(following));

    const s = this.runStatus;
    setHidden(status, !s?.status);
    if (s?.status) {
      setText(status, STATUS_LABELS[s.status] ?? s.status.charAt(0).toUpperCase() + s.status.slice(1));
      const tone = this.buffering ? 'busy' : (STATUS_TONES[s.status] ?? '');
      if (status.dataset['tone'] !== tone) status.dataset['tone'] = tone;
    }
    this.syncReadout();
    this.emitState();
  }

  private syncReadout(): void {
    const info = this.cursorInfo();
    let text = '';
    if (info) {
      const total = this.mode === 'replay' ? this.runInfo?.stepsCompleted : this.plannedSteps;
      const steps = total != null ? ` / ${total}` : '';
      const t = info.t !== null ? ` · t ${formatTime(info.t)}` : '';
      text = `step ${info.exact ? '' : '~'}${info.step}${steps}${t}`;
      if (this.sampledFor !== null) text += ` · sampled frame for step ${this.sampledFor}`;
    } else if (this.runStatus?.step !== undefined) {
      text = `step ${this.runStatus.step}${this.runStatus.t !== undefined ? ` · t ${formatTime(this.runStatus.t)}` : ''}`;
    }
    setText(this.ui.readout, text);
    const valueText = text || 'no frames';
    if (this.ui.seek.getAttribute('aria-valuetext') !== valueText)
      this.ui.seek.setAttribute('aria-valuetext', valueText);
  }

  private showError(error: RunError | null): void {
    const box = this.ui.error;
    box.replaceChildren();
    box.hidden = !error;
    if (!error) return;
    const meta: string[] = [];
    if (error.phase) meta.push(`in ${error.phase}`);
    if (error.line !== undefined && error.line !== null) meta.push(`line ${error.line}`);
    if (error.step !== undefined && error.step !== null) meta.push(`step ${error.step}`);
    box.append(h('div', { class: 'cxp-error-title', text: error.message || 'The simulation failed' }));
    if (meta.length) box.append(h('div', { class: 'cxp-error-meta', text: meta.join(' · ') }));
    if (error.source_line) box.append(h('pre', { class: 'cxp-error-source', text: error.source_line }));
    if (error.traceback) {
      box.append(h('details', {}, [h('summary', { text: 'Traceback' }), h('pre', { text: error.traceback })]));
    }
  }

  private showNotice(message: string | null): void {
    setText(this.ui.notice, message ?? '');
    this.ui.notice.hidden = !message;
  }

  /** Builds, keeps or removes panels so they match the channel index (data and views of kept panels survive). */
  private syncLayout(): void {
    if (this.destroyed) return;
    const layout = layoutFromIndex(this.index.toIndex());
    if (this.options.sceneOnly && layout.spatial.length) {
      layout.charts = [];
      layout.values = [];
    }
    const spatial = new Map<string, SpatialPanel>();
    for (const { name, kind, layers } of layout.spatial) {
      let panel = this.spatial.get(name);
      if (panel && panel.kind !== kind) {
        panel.destroy();
        panel = undefined;
      }
      panel ??= createSpatialPanel(name, kind as SpatialKind, this.panelContext);
      panel.setLayers(layers ?? []);
      spatial.set(name, panel);
    }
    for (const [name, panel] of this.spatial) if (spatial.get(name) !== panel) panel.destroy();
    this.spatial = spatial;
    reorder(
      this.ui.spatial,
      [...spatial.values()].map((p) => p.el),
    );

    const charts = new Map<string, ChartPanel | BarsPanel>();
    for (const spec of layout.charts) {
      const old = this.charts.get(spec.id);
      if ('channel' in spec) {
        const { sceneOnly } = this.options;
        charts.set(
          spec.id,
          old ?? new BarsPanel(spec, () => this.requestRender(), !sceneOnly, this.panelContext.maxPixelRatio),
        );
        continue;
      }
      charts.set(
        spec.id,
        old instanceof ChartPanel && sameChart(old.spec, spec)
          ? old
          : new ChartPanel(
              spec,
              () => this.requestRender(),
              this.options.sceneOnly ? undefined : (step) => this.seekChart(step),
              this.panelContext.maxPixelRatio,
            ),
      );
    }
    for (const [id, chart] of this.charts) if (charts.get(id) !== chart) chart.destroy();
    this.charts = charts;
    reorder(
      this.ui.charts,
      [...charts.values()].map((c) => c.el),
    );

    const cards = new Map<string, ValueCard>();
    for (const name of layout.values) cards.set(name, this.cards.get(name) ?? new ValueCard(name));
    for (const [name, card] of this.cards) if (cards.get(name) !== card) card.destroy();
    this.cards = cards;
    reorder(
      this.ui.values,
      [...cards.values()].map((c) => c.el),
    );

    setHidden(this.ui.spatial, spatial.size === 0);
    setHidden(this.ui.charts, charts.size === 0);
    setHidden(this.ui.values, cards.size === 0);
    const notes: string[] = [];
    if (layout.other.length) notes.push(`Not shown: ${layout.other.map((o) => `${o.name} (${o.kind})`).join(', ')}.`);
    if (this.index.dropped) {
      notes.push(
        `${this.index.dropped} more channel${this.index.dropped === 1 ? '' : 's'} not shown (at most ${MAX_CHANNELS}).`,
      );
    }
    setText(this.ui.other, notes.join(' '));
    setHidden(this.ui.other, notes.length === 0);
    this.arrange();
    this.syncEmpty();
  }

  private syncEmpty(): void {
    const nothing =
      this.spatial.size === 0 && this.charts.size === 0 && this.cards.size === 0 && this.logs.entries.length === 0;
    setHidden(this.ui.empty, !nothing);
    if (!nothing) return;
    const message =
      this.mode === 'idle'
        ? 'Nothing to show yet.'
        : this.mode === 'live'
          ? 'Waiting for frames…'
          : this.runStatus?.status === 'loading'
            ? 'Loading the recording…'
            : 'This run emitted no channels.';
    setText(this.ui.empty, message);
  }

  requestRender(): void {
    if (!this.rafId && !this.destroyed) this.rafId = raf((now) => this.frame(now));
  }

  private frame(now: number): void {
    this.rafId = 0;
    if (this.destroyed) return;
    let again = false;
    if (this.playing) again = this.advance(now);
    else this.lastTick = 0;
    for (const panel of this.spatial.values()) {
      if (panel.animating) {
        panel.animate(8);
        again = true;
      }
    }
    this.render();
    if (again) this.requestRender();
  }

  /** Replay playback: moves the cursor by elapsed time x speed, waiting for chunks that aren't loaded yet. */
  private advance(now: number): boolean {
    const recording = this.recording;
    if (!recording || this.mode !== 'replay') {
      this.playing = false;
      return false;
    }
    if (this.lastTick === 0) {
      this.lastTick = now;
      return true;
    }
    const elapsed = Math.min(250, now - this.lastTick);
    this.lastTick = now;
    this.carry += (elapsed / 1000) * REPLAY_FPS * this.speed;
    const frames = Math.floor(this.carry);
    if (frames < 1) return true;
    const target = Math.min(this.lastSeq(), this.cursor + frames);
    if (!recording.isReady(target)) {
      this.carry = 0;
      this.lastTick = 0; // restart the clock once the chunk is there, rather than jump ahead
      this.load(target); // resumes through requestRender once loaded
      this.syncControls();
      return false;
    }
    this.carry -= frames;
    this.cursor = target;
    recording.pinned = recording.chunkOf(target);
    // Fetch the next chunk ahead of time.
    const c = recording.chunkOf(target);
    if (target - recording.chunks[c]!.start >= recording.chunks[c]!.frames / 3) recording.prefetch(c + 1);
    if (target >= this.lastSeq()) this.playing = false;
    this.syncControls();
    return this.playing;
  }

  /** Runs one part of a draw; a failure is reported (and `onError` shows it) instead of stopping the frame. */
  private guard(channel: string, run: () => void, onError?: () => void): void {
    try {
      run();
    } catch (error) {
      onError?.();
      this.reportError('render', error, channel);
    }
  }

  private render(): void {
    const info = this.cursorInfo();
    // While a seek waits for its chunk, panels keep showing the last frame they drew.
    const ready = this.mode !== 'replay' || this.cursor < 0 || (this.recording?.isReady(this.cursor) ?? false);
    if (ready) for (const panel of this.spatial.values()) panel.update();
    let cursor: Cursor | null =
      info && info.t !== null && !(this.mode === 'live' && this.following) ? { step: info.step, t: info.t } : null;
    // Metric samples can be denser than frames. Keep the exact selected time on every
    // chart while the spatial view labels the preceding frame that was actually sampled.
    if (cursor && this.sampledFor !== null) {
      for (const series of this.metrics.series.values()) {
        const i = series.indexAt(this.sampledFor);
        if (i >= 0 && series.steps[i] === this.sampledFor) {
          cursor = { step: this.sampledFor, t: series.ts[i]! };
          break;
        }
      }
    }
    // Each part on its own: one that fails (bad data) shows so, and the rest still draw.
    for (const chart of this.charts.values()) {
      this.guard(chart.spec.title, () => {
        if (chart instanceof ChartPanel)
          chart.update(this.metrics, cursor, this.theme, this.themeVersion, this.changes.marks);
        else if (ready) chart.update(this.historyAt(chart.spec.channel, 1)[0], this.theme, this.themeVersion);
      });
    }
    for (const card of ready ? this.cards.values() : []) {
      this.guard(
        card.name,
        () => {
          const payload = this.historyAt(card.name, 1)[0];
          card.show(payload && payload.kind === 'value' ? payload : undefined);
        },
        () => card.fail(),
      );
    }
    const upTo =
      this.mode === 'live' && this.following
        ? null
        : (this.sampledFor ?? info?.step ?? (this.mode === 'replay' ? -1 : null));
    if (!this.options.sceneOnly || !(this.charts.size || this.spatial.size || this.cards.size))
      this.guard('log', () => this.logPanel.update(this.logs, upTo, this.runInfo?.logsTruncated ?? false));
    this.paramsForm?.showChanges(this.changes, this.changes.count >= MAX_CHANGES && this.underWay());
    this.syncEmpty();
    this.syncReadout();
  }
}

function text(buffer: ArrayBuffer): string {
  return new TextDecoder().decode(buffer);
}

function sameChart(a: ChartSpec, b: ChartSpec): boolean {
  return (
    a.title === b.title &&
    a.series.join('\u0000') === b.series.join('\u0000') &&
    a.units.join() === b.units.join() &&
    JSON.stringify(a.measured) === JSON.stringify(b.measured)
  );
}

/** Puts `children` into `parent` in order, touching the DOM only where the order differs. */
function reorder(parent: HTMLElement, children: HTMLElement[]): void {
  children.forEach((child, i) => {
    if (parent.children[i] !== child) parent.insertBefore(child, parent.children[i] ?? null);
  });
  while (parent.children.length > children.length) parent.lastElementChild!.remove();
}
