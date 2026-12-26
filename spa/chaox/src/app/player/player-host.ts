/**
 * The host side of the player page protocol (CONTRACTS.md C9): one `PlayerHost` per player iframe.
 *
 * The iframe is always `<iframe sandbox="allow-scripts" src="/player/">`, never with `allow-same-origin`, so
 * the page (and the simulation code it runs) has an opaque origin: no cookies, no tokens, no storage, no
 * access to the app. The two sides only talk through `postMessage`:
 * - Only messages whose `event.source` is this iframe's window are read, and each is validated
 *   (`parsePageMessage`); anything else is ignored.
 * - Messages to the page go to that window only. Its origin is opaque, so the target origin can't be named
 *   and is `*`.
 * - Nothing is sent before the page says `ready` (it would reach the blank document the iframe starts with):
 *   messages wait in a queue until then.
 * - In a lazy replay the page asks for recording files (`file-request`). The host answers only while it is
 *   replaying, only for the recording's own files (run.json, sim.py, metrics.csv, logs.jsonl and the chunks
 *   its manifest lists), at most {@link MAX_FETCHES} at a time, by fetching them itself with the user's
 *   credentials, and transfers the bytes. The page never sees a token or a URL.
 * - A live load may carry the simulation's data files (C16 `load.files`): bytes by name that the host fetched with
 *   the user's credentials and transfers. The page gets no URL for them either.
 * - Loads are numbered (`load.id`), and what the page reports for an older load (its `loadId`) is dropped.
 *   A message without a `loadId` is believed (a page may not echo them, and a crash status or an export's
 *   error must still get through).
 */
import type { ParamJSON, ParamValues, RunChange, SimulationError } from '@/api/types';
import {
  type HostMessage,
  isRecordingPath,
  type LoadRequest,
  parsePageMessage,
  PLAYER_PROTOCOL,
  type PlayerControl,
  type PlayerInfo,
  type PlayerLogEntry,
  type PlayerMode,
  type PlayerStatusUpdate,
  type PlayerTheme,
  type RuntimeVersions,
  type RecordedPosition,
} from './protocol';

/** Fetches one file of the recording being replayed. `path` is already a C4 path. */
export type RecordingFetcher = (path: string, signal: AbortSignal) => Promise<ArrayBuffer>;

/** A recording the page exported (C4 files by path), and the error it reported, if any. */
export interface ExportedRecording {
  files: Record<string, ArrayBuffer>;
  error: SimulationError | null;
}

export interface PlayerHostEvents {
  /** The page loaded (or loaded again) and takes messages. */
  ready: { version: string; runtime: RuntimeVersions | null };
  info: PlayerInfo;
  /** Live parameters of the run going on have new values from this step on. */
  changed: RunChange;
  status: PlayerStatusUpdate;
  log: PlayerLogEntry;
  escape: void;
  runtime: RuntimeVersions;
  /** The page's content height in CSS pixels. */
  resize: number;
  seeked: RecordedPosition;
}

type Listener<K extends keyof PlayerHostEvents> = (value: PlayerHostEvents[K]) => void;

/** How long the page may take to answer `export`. */
const EXPORT_TIMEOUT_MS = 120_000;
/** File requests fetched at once in a lazy replay; more wait their turn. */
export const MAX_FETCHES = 6;
/** A recording's files besides its frame chunks. */
const RECORDING_FILES = ['run.json', 'sim.py', 'metrics.csv', 'logs.jsonl'];

interface Replay {
  fetch: RecordingFetcher;
  controller: AbortController;
  /** The files the page may ask for. */
  files: Set<string>;
  active: number;
  waiting: { id: number; path: string }[];
}

interface PendingExport {
  promise: Promise<ExportedRecording>;
  resolve: (recording: ExportedRecording) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PlayerHost {
  private readonly listeners: { [K in keyof PlayerHostEvents]?: Set<Listener<K>> } = {};
  private readonly queue: { message: HostMessage; transfer: Transferable[] }[] = [];
  private ready = false;
  private destroyed = false;
  private replaying: Replay | null = null;
  private loads = 0;
  private seeks = 0;
  /**
   * Loads older than this are over: the current load's id, or after an `init`, a replay or a reload, the next
   * load's (so every earlier one is over).
   */
  private currentLoad = 1;
  private exporting: PendingExport | null = null;

  private readonly onMessage = (event: MessageEvent) => this.receive(event);

  constructor(
    private readonly frame: HTMLIFrameElement,
    private readonly view: Pick<Window, 'addEventListener' | 'removeEventListener'> = window
  ) {
    view.addEventListener('message', this.onMessage);
  }

  /** The page said `ready` and hasn't been replaced since. */
  get isReady(): boolean {
    return this.ready;
  }

  on<K extends keyof PlayerHostEvents>(type: K, listener: Listener<K>): () => void {
    const listeners = this.listeners as Record<K, Set<Listener<K>> | undefined>;
    const set = (listeners[type] ??= new Set<Listener<K>>());
    set.add(listener);
    return () => set.delete(listener);
  }

  /** Starts live mode (the page starts loading Pyodide at once) or replay mode. Resets the page. */
  init(mode: PlayerMode, theme: PlayerTheme = 'dark', sceneOnly = false): void {
    this.stopReplay();
    this.currentLoad = this.loads + 1;
    this.post({ type: 'init', mode, theme, ...(sceneOnly ? { sceneOnly } : {}) });
  }

  /** Whether the player fills the iframe's height, or the iframe follows the player's (as a page starts). */
  layout(fill: boolean): void {
    this.post({ type: 'layout', fill });
  }

  /** Shows the player in another theme, whatever it is doing. */
  theme(theme: PlayerTheme): void {
    this.post({ type: 'theme', theme });
  }

  /**
   * Live mode: loads `source` and runs `setup`; with `autoplay` it keeps running. `files` (data files) are
   * transferred, so they are unusable here afterwards. Returns the load's id: from now on only what the page
   * reports for it counts.
   */
  load(request: LoadRequest): number {
    const id = ++this.loads;
    this.currentLoad = id;
    // The data files go to the page, not a copy: the caller hands over buffers it won't use again.
    this.post({ type: 'load', id, ...request }, request.files ? Object.values(request.files) : []);
    return id;
  }

  /**
   * Live: play, pause, step, `reset` (the same run again, with any new parameter values) or `stop` (ends the run
   * wherever its code is). Replay: playback.
   */
  control(action: PlayerControl, params?: ParamValues): void {
    this.post({ type: 'control', action, ...(params ? { params } : {}) });
  }

  /** Seek a replay to a simulation step, never a frame index. */
  seekStep(step: number): void {
    if (!this.replaying || !Number.isSafeInteger(step) || step < 0) return;
    this.post({ type: 'control', action: 'seek', id: ++this.seeks, step });
  }

  /** Playback speed: a multiple of 30 steps per second; 0 runs as fast as the page takes frames. */
  speed(value: number): void {
    this.post({ type: 'control', action: 'speed', value });
  }

  /**
   * Replays a recording lazily: the page asks for each file as it needs it, and `fetch` gets it. `runJson` is
   * the recording's manifest (the host fetched it); `params` the parameter schema, for the params form.
   */
  replay(runJson: Record<string, unknown>, fetch: RecordingFetcher, params?: ParamJSON[]): void {
    this.stopReplay();
    this.currentLoad = this.loads + 1;
    this.replaying = {
      fetch,
      controller: new AbortController(),
      files: new Set([...RECORDING_FILES, ...manifestChunks(runJson)]),
      active: 0,
      waiting: [],
    };
    this.post({ type: 'recording', runJson, lazy: true, ...(params ? { params } : {}) });
  }

  /**
   * Asks the page for the current live run as a C4 recording; a second caller gets the export already under way.
   * Rejects when the page doesn't answer in time or the host is destroyed. The files are untrusted: check them
   * (`checkRecording`) before storing them.
   */
  exportRecording(timeoutMs = EXPORT_TIMEOUT_MS): Promise<ExportedRecording> {
    if (this.exporting) return this.exporting.promise;
    let settle!: Pick<PendingExport, 'resolve' | 'reject'>;
    const promise = new Promise<ExportedRecording>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const timer = setTimeout(
      () => this.failExport(new Error("The player didn't export the run in time.")),
      timeoutMs
    );
    this.exporting = { promise, ...settle, timer };
    this.post({ type: 'export' });
    return promise;
  }

  destroy(): void {
    this.destroyed = true;
    this.view.removeEventListener('message', this.onMessage);
    this.stopReplay();
    this.failExport(new Error('The player was closed.'));
    this.queue.length = 0;
    this.ready = false;
    for (const key of Object.keys(this.listeners) as (keyof PlayerHostEvents)[]) {
      this.listeners[key]?.clear();
    }
  }

  private receive(event: MessageEvent): void {
    // C9: only this iframe's page may talk to the host, whatever its origin (an opaque one, "null").
    if (this.destroyed || !event.source || event.source !== this.frame.contentWindow) return;
    const message = parsePageMessage(event.data);
    if (!message) return;
    switch (message.type) {
      case 'ready': {
        if (this.ready) {
          // The page loaded again (a reload): whatever it was doing is gone.
          this.stopReplay();
          this.failExport(new Error('The player restarted.'));
        }
        this.ready = true;
        this.currentLoad = this.loads + 1;
        this.flush();
        this.emit('ready', { version: message.version, runtime: message.runtime });
        return;
      }
      case 'file-request':
        return this.answerFileRequest(message.id, message.path);
      case 'recording': {
        const pending = this.exporting;
        if (!pending) return;
        this.exporting = null;
        clearTimeout(pending.timer);
        if (this.isStale(message.loadId)) {
          pending.reject(new Error('The run changed while it was being exported. Save it again.'));
        } else {
          pending.resolve({ files: message.files, error: message.error });
        }
        return;
      }
      case 'info': {
        if (this.isStale(message.loadId)) return;
        const { type: _type, ...info } = message;
        return this.emit('info', info);
      }
      case 'changed':
        if (this.isStale(message.loadId)) return;
        return this.emit('changed', { step: message.step, params: message.params });
      case 'status': {
        if (this.isStale(message.loadId)) return;
        const { type: _type, ...status } = message;
        return this.emit('status', status);
      }
      case 'key':
        return this.emit('escape', undefined);
      case 'runtime':
        if (message.ready) return this.emit('runtime', message.versions);
        return this.emit('status', {
          loadId: null,
          status: 'failed',
          step: 0,
          t: 0,
          error: message.error,
          stuck: false,
        });
      case 'log': {
        if (this.isStale(message.loadId)) return;
        const { type: _type, ...entry } = message;
        return this.emit('log', entry);
      }
      case 'seeked':
        if (this.replaying && message.id === this.seeks) {
          const { id, step, t } = message;
          this.emit('seeked', { id, step, t });
        }
        return;
      case 'resize':
        return this.emit('resize', message.height);
    }
  }

  /** About a load that is over. A message without a `loadId` is believed. */
  private isStale(loadId: number | null): boolean {
    return loadId !== null && loadId < this.currentLoad;
  }

  private answerFileRequest(id: number, path: string): void {
    const replay = this.replaying;
    if (!replay) {
      this.post({ type: 'file', id, path, error: 'No recording is being replayed.' });
      return;
    }
    if (!isRecordingPath(path) || !replay.files.has(path)) {
      this.post({ type: 'file', id, path, error: 'Not a file of this recording.' });
      return;
    }
    replay.waiting.push({ id, path });
    this.fetchNext(replay);
  }

  /** Starts waiting file requests while fewer than {@link MAX_FETCHES} are being fetched. */
  private fetchNext(replay: Replay): void {
    const current = () => this.replaying === replay && !replay.controller.signal.aborted;
    while (current() && replay.active < MAX_FETCHES && replay.waiting.length > 0) {
      const { id, path } = replay.waiting.shift()!;
      replay.active++;
      replay
        .fetch(path, replay.controller.signal)
        .then(
          (data) => {
            if (current()) this.post({ type: 'file', id, path, data }, [data]);
          },
          (error: unknown) => {
            if (current()) this.post({ type: 'file', id, path, error: errorText(error) });
          }
        )
        .finally(() => {
          replay.active--;
          this.fetchNext(replay);
        });
    }
  }

  private stopReplay(): void {
    if (this.replaying) this.seeks++;
    this.replaying?.controller.abort();
    this.replaying = null;
  }

  private failExport(error: Error): void {
    const pending = this.exporting;
    if (!pending) return;
    this.exporting = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private post(message: HostMessage, transfer: Transferable[] = []): void {
    if (this.destroyed) return;
    if (!this.ready) {
      this.queue.push({ message, transfer });
      return;
    }
    // The page's origin is opaque, so it can't be named as the target; the message goes to this window only.
    this.frame.contentWindow?.postMessage({ chaox: PLAYER_PROTOCOL, ...message }, '*', transfer);
  }

  private flush(): void {
    for (const { message, transfer } of this.queue.splice(0)) this.post(message, transfer);
  }

  private emit<K extends keyof PlayerHostEvents>(type: K, value: PlayerHostEvents[K]): void {
    for (const listener of this.listeners[type] ?? []) (listener as Listener<K>)(value);
  }
}

/** The chunk files a manifest lists (`frames.chunks[].file`), if they are C4 chunk paths. */
function manifestChunks(runJson: Record<string, unknown>): string[] {
  const frames = runJson['frames'];
  const chunks =
    typeof frames === 'object' && frames !== null
      ? (frames as Record<string, unknown>)['chunks']
      : null;
  if (!Array.isArray(chunks)) return [];
  return chunks
    .slice(0, 10_000)
    .map((chunk) =>
      typeof chunk === 'object' && chunk !== null
        ? (chunk as Record<string, unknown>)['file']
        : null
    )
    .filter((file): file is string => isRecordingPath(file) && file.startsWith('frames/'));
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message.slice(0, 500);
  return 'The file could not be fetched.';
}
