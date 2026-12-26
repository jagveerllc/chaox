// The player page (CONTRACTS.md C9). Loaded as <iframe sandbox="allow-scripts"> with a sandboxing CSP, so it
// runs in an opaque origin: no cookies, no storage, no access to the host. It talks to the host only through
// postMessage, and runs simulations in a Pyodide worker that it can terminate at any time.

import {
  AbortError,
  checkRecordingPath,
  decodeFrame,
  type ChannelIndex,
  type ParamJSON,
  Player,
  type PlayerError,
  type PlayerState,
  type RecordingSource,
} from '@chaox/player';
import {
  type Change,
  type ControlAction,
  type FileMessage,
  type HostMessage,
  type Info,
  type LoadId,
  type LoadMessage,
  type PageMessage,
  type Params,
  parseHostMessage,
  PROTOCOL,
  type RecordingMessage,
  type RunError,
  type Status,
  type StatusUpdate,
  type Theme,
} from './protocol';
import {
  C4_PATH,
  checkExport,
  MAX_CHANGES,
  MAX_INFOS,
  MAX_LOGS,
  number,
  sanitizeChange,
  sanitizeError,
  sanitizeInfo,
  sanitizeLog,
} from './sanitize';
import type { FromWorker, LoadRequest, ToWorker } from './worker-protocol';

declare const __WORKER_FILE__: string;
declare const __CHAOX_VERSION__: string;
declare const __PYODIDE_VERSION__: string;
declare const __PYTHON_VERSION__: string;

/** How often the host hears the step count while a run plays. */
const PROGRESS_INTERVAL_MS = 250;
const STATUSES: Status[] = ['loading-runtime', 'ready', 'running', 'paused', 'completed', 'failed'];
/** How long the simulation's code may run without returning before the host hears that the run is `stuck`. */
const STUCK_AFTER_MS = 4000;
/** How long the host may take to answer a file-request. */
const FILE_TIMEOUT_MS = 120_000;

/** A Pyodide worker. Each runs one simulation, and is `used` once user code has run in it. */
interface Slot {
  worker: Worker;
  /** The address of the worker's script, there until it has loaded or the worker is stopped. */
  script: string;
  used: boolean;
  /** When it was sent the `ping` it hasn't answered yet: until it does, user code is running. */
  pingedAt?: number;
  /** The host's id of the load this worker runs: what the page tags the worker's messages with. */
  loadId?: LoadId;
}

/** `{loadId}` for messages that belong to the load a worker runs. */
const tag = (slot: Slot | null) => (slot?.loadId !== undefined ? { loadId: slot.loadId } : {});
/** `{loadId}` of the current live load, for what the page itself says about it. */
const currentTag = () => (mode === 'live' && request?.loadId !== undefined ? { loadId: request.loadId } : {});

let mode: 'live' | 'replay' | null = null;
let theme: Theme = 'dark';
let fill = false;
let player: Player | null = null;
/** The worker of the current run, and a spare that loads Pyodide and the packages ahead of the next. */
let current: Slot | null = null;
let spare: Slot | null = null;
let request: LoadRequest | null = null;
let info: Info | null = null;
let awaitingInfo = false;
let status: StatusUpdate = { status: 'loading-runtime', step: 0, t: 0 };
let lastProgress = 0;
let speed = 1;
let replay: RecordingMessage | null = null;
let nextId = 1;
let lastLoad = { id: 0, autoplay: false };
/** Log entries of the current run passed on so far (capped at MAX_LOGS). */
let logCount = 0;
/** The info last passed on, and how many this run has passed on (capped at MAX_INFOS). */
let lastInfo = '';
let infoCount = 0;
/** What changed in the current run so far (capped at MAX_CHANGES). */
let changes: Change[] = [];
/** Whether the host has heard that this live session's runtime is loaded. */
let runtimeAnnounced = false;
const exports = new Set<number>();
const fileRequests = new Map<
  number,
  { path: string; resolve: (data: ArrayBuffer) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

const root = document.getElementById('player') as HTMLElement;
document.getElementById('boot-error')?.remove();

function postToHost(message: PageMessage, transfer: Transferable[] = []): void {
  if (window.parent === window) return;
  window.parent.postMessage({ chaox: PROTOCOL, ...message }, '*', transfer);
}

/**
 * Statuses reach the host in bursts of up to STATUS_BURST, then at STATUS_RATE per second with the latest
 * kept: a run's own transitions pass at once, and a worker posting thousands (user code can) can't flood the
 * host. The page and the player always see the latest at once.
 */
const STATUS_BURST = 8;
const STATUS_RATE = 4;
let statusTokens = STATUS_BURST;
let statusTokensAt = 0;
let heldStatus: StatusUpdate | null = null;
let statusTimer: ReturnType<typeof setTimeout> | undefined;

function setStatus(update: StatusUpdate): void {
  status = update;
  player?.setStatus(update);
  lastProgress = performance.now();
  if (heldStatus) {
    heldStatus = update; // keeps its place behind the timer, so statuses never arrive out of order
    return;
  }
  const now = performance.now();
  statusTokens = Math.min(STATUS_BURST, statusTokens + ((now - statusTokensAt) / 1000) * STATUS_RATE);
  statusTokensAt = now;
  if (statusTokens >= 1) {
    statusTokens -= 1;
    postToHost({ type: 'status', ...update });
    return;
  }
  heldStatus = update;
  statusTimer = setTimeout(releaseStatus, ((1 - statusTokens) / STATUS_RATE) * 1000);
}

function releaseStatus(): void {
  const update = heldStatus;
  statusTimer = undefined;
  heldStatus = null;
  if (update) setStatus(update);
}

function failure(phase: string, message: string): RunError {
  return { phase, message, line: null, step: null, source_line: null, traceback: '' };
}

// --- Workers ---

function toWorker(message: ToWorker): void {
  current?.worker.postMessage(message);
}

function createSlot(preload?: string): Slot {
  const workerUrl = new URL(__WORKER_FILE__, document.baseURI).href;
  // The page's origin is opaque, so a same-origin worker script URL is refused; a blob: URL inherits the
  // page's origin and CSP, and loads the real worker script from the server.
  const script = URL.createObjectURL(
    new Blob([`importScripts(${JSON.stringify(workerUrl)});`], { type: 'text/javascript' }),
  );
  const slot: Slot = { worker: new Worker(script, { name: 'chaox-python' }), script, used: false };
  slot.worker.onmessage = (event: MessageEvent<FromWorker>) => {
    URL.revokeObjectURL(script);
    if (slot === current) onWorkerMessage(slot, event.data);
  };
  slot.worker.onerror = (event) => {
    event.preventDefault();
    if (slot === spare) {
      stopSlot(slot);
      spare = null;
    } else if (slot === current) {
      // The worker crashed (an uncaught error, out of memory): its load failed.
      const phase = status.status === 'loading-runtime' ? 'load' : 'step';
      const loadTag = tag(slot);
      stopCurrent();
      setStatus({
        status: 'failed',
        step: status.step,
        t: status.t,
        error: failure(phase, `The Python runtime stopped: ${event.message}`),
        ...loadTag,
      });
    }
  };
  slot.worker.postMessage({ type: 'start', runtimeUrl: new URL('runtime/', document.baseURI).href, preload });
  return slot;
}

function stopSlot(slot: Slot | null): void {
  if (!slot) return;
  slot.worker.terminate();
  // One stopped before its first message still has it.
  URL.revokeObjectURL(slot.script);
}

/** Stops the current run's worker wherever it is (even in a step that never returns). */
function stopCurrent(): void {
  const loadTag = tag(current);
  stopSlot(current);
  current = null;
  for (let i = 0; i < exports.size; i++) {
    postToHost({ type: 'recording', files: {}, error: failure('export', 'The run was stopped'), ...loadTag });
  }
  exports.clear();
}

function stopWorkers(): void {
  stopCurrent();
  stopSlot(spare);
  spare = null;
}

/**
 * Runs the current request on a worker where no user code has run: the current worker if it is still
 * fresh, else the spare (already warm), else a new one. A used worker is terminated, so a reset also stops
 * a step that never returns.
 */
function startRun(autoplay: boolean): void {
  if (!request) return;
  if (current?.used) stopCurrent();
  if (!current) {
    current = spare ?? createSlot();
    spare = null;
  }
  current.loadId = request.loadId;
  // A status held back from the run this one replaces would be out of date.
  clearTimeout(statusTimer);
  heldStatus = null;
  toWorker({ type: 'speed', value: speed });
  awaitingInfo = true;
  logCount = 0;
  lastInfo = '';
  infoCount = 0;
  changes = [];
  lastLoad = { id: nextId++, autoplay };
  toWorker({ type: 'load', id: lastLoad.id, ...request, autoplay });
  performance.mark('chaox:load-sent');
}

/** Asks the worker for a sign of life; without one for STUCK_AFTER_MS, the run is stuck in user code. */
function watchWorker(): void {
  if (!current?.used) return;
  const now = performance.now();
  if (current.pingedAt === undefined) {
    current.pingedAt = now;
    toWorker({ type: 'ping' });
  } else if (!status.stuck && now - current.pingedAt >= STUCK_AFTER_MS) {
    setStatus({ ...status, stuck: true });
  }
}
setInterval(watchWorker, 1000);

/** Ends the run where it is, even in code that never returns. The player keeps the frames it has. */
function stopRun(): void {
  if (!current?.used || status.status === 'completed' || status.status === 'failed') return;
  const loadTag = tag(current);
  const loading = status.status === 'loading-runtime';
  stopCurrent();
  const { step, t } = status;
  const message = loading
    ? 'Stopped before setup(sim) finished.'
    : `Stopped at step ${step}. If a step never finishes, look for a loop in step(sim, dt) that never ends.`;
  setStatus({ status: 'failed', step, t, error: failure(loading ? 'setup' : 'step', message), ...loadTag });
}

/** Once a run is under way, a spare worker loads Pyodide and its packages for the next one. */
function prepareSpare(): void {
  if (mode === 'live' && !spare && request) spare = createSlot(request.source);
}

/** Passes log entries of the current run on, up to MAX_LOGS and then one notice; returns what passed. */
function takeLogs(entries: readonly unknown[], slot: Slot | null): ReturnType<typeof sanitizeLog>[] {
  const out = [];
  for (const raw of entries) {
    if (logCount > MAX_LOGS) break;
    logCount++;
    const entry =
      logCount > MAX_LOGS
        ? { ...sanitizeLog(raw), level: 'warn', message: `log limit reached (${MAX_LOGS} entries); later entries are dropped` }
        : sanitizeLog(raw);
    out.push(entry);
    postToHost({ type: 'log', ...entry, ...tag(slot) });
  }
  return out;
}

function onWorkerMessage(slot: Slot, message: FromWorker): void {
  if (typeof message !== 'object' || message === null) return;
  switch (message.type) {
    case 'busy': {
      // User code runs in this worker from now on: the next run needs another one, so get a spare ready.
      if (!performance.getEntriesByName('chaox:busy').length) performance.mark('chaox:busy');
      slot.used = true;
      prepareSpare();
      // A newer load or reset sent before this arrived is queued behind user code that may never return:
      // it moves to a fresh worker.
      if (message.id !== lastLoad.id) startRun(lastLoad.autoplay);
      return;
    }
    case 'used': {
      // The worker had already run user code: the newest load moves to a fresh worker.
      slot.used = true;
      if (message.id === lastLoad.id) startRun(lastLoad.autoplay);
      return;
    }
    case 'pong': {
      slot.pingedAt = undefined;
      if (status.stuck) setStatus({ ...status, stuck: undefined });
      return;
    }
    case 'status': {
      if (!STATUSES.includes(message.status)) return;
      if (message.status !== 'loading-runtime') {
        slot.used = true;
        prepareSpare();
      }
      setStatus({
        status: message.status,
        step: number(message.step),
        t: number(message.t),
        ...(message.error ? { error: sanitizeError(message.error) } : {}),
        ...tag(slot),
      });
      if (message.status === 'ready' || message.status === 'running') performance.mark(`chaox:${message.status}`);
      return;
    }
    case 'info': {
      slot.used = true;
      const next = sanitizeInfo(message);
      // Only a changed info, and at most MAX_INFOS a run (a new channel index or values; user code can post more).
      const text = JSON.stringify(next);
      if (text === lastInfo || infoCount >= MAX_INFOS) return;
      lastInfo = text;
      infoCount++;
      info = next;
      const channels = next.channels as unknown as ChannelIndex;
      if (awaitingInfo) {
        awaitingInfo = false;
        player?.reset({
          channels,
          params: next.params as ParamJSON[],
          values: (next.values ?? {}) as Record<string, unknown>,
          settings: next.settings,
        });
      } else {
        player?.setChannels(channels);
      }
      postToHost({ type: 'info', ...next, changes, ...tag(slot) });
      return;
    }
    case 'frame': {
      let frame;
      try {
        frame = decodeFrame(message.header, message.buffers);
      } catch (error) {
        console.warn('chaox: a frame could not be decoded', error);
        toWorker({ type: 'ack' });
        return;
      }
      if (!performance.getEntriesByName('chaox:first-frame').length) performance.mark('chaox:first-frame');
      frame.logs = Array.isArray(frame.logs) ? takeLogs(frame.logs, slot) : [];
      const change = changes.length < MAX_CHANGES ? sanitizeChange(frame, info) : null;
      frame.changed = change?.params;
      if (change) {
        changes.push(change);
        postToHost({ type: 'changed', ...change, ...tag(slot) });
      }
      player?.pushFrame(frame);
      toWorker({ type: 'ack' });
      status = { ...status, step: number(frame.step), t: number(frame.t), ...tag(slot) };
      if (status.status === 'running' && performance.now() - lastProgress >= PROGRESS_INTERVAL_MS) setStatus(status);
      return;
    }
    case 'log': {
      const entries = takeLogs([message], slot);
      if (entries.length) player?.addLogs(entries);
      return;
    }
    case 'runtime': {
      performance.mark('chaox:runtime-loaded');
      if (runtimeAnnounced) return;
      runtimeAnnounced = true;
      // A host can show that Python is ready before any simulation is loaded (init, then load later).
      const version = (value: unknown) => (typeof value === 'string' ? value.slice(0, 40) : '');
      const versions = (message.versions ?? {}) as Partial<Record<'chaox' | 'pyodide' | 'python', unknown>>;
      postToHost({
        type: 'runtime',
        ready: true,
        versions: { chaox: version(versions.chaox), pyodide: version(versions.pyodide), python: version(versions.python) },
      });
      // After a bare init, the status says so too (not tied to any load, so without a loadId).
      if (!request) setStatus({ status: 'ready', step: 0, t: 0 });
      return;
    }
    case 'runtime-error': {
      if (runtimeAnnounced) return;
      runtimeAnnounced = true;
      postToHost({ type: 'runtime', ready: false, error: failure('load', `Could not load the Python runtime: ${String(message.message).slice(0, 1000)}`) });
      return;
    }
    case 'recording': {
      if (!exports.delete(message.id)) return;
      if (message.error) {
        postToHost({ type: 'recording', files: {}, error: sanitizeError(message.error, ['export']), ...tag(slot) });
        return;
      }
      const checked = checkExport(message.files);
      if ('error' in checked) {
        postToHost({
          type: 'recording',
          files: {},
          error: failure('limit', `Could not export the run: ${checked.error}`),
          ...tag(slot),
        });
        return;
      }
      postToHost({ type: 'recording', files: checked.files, ...tag(slot) }, Object.values(checked.files));
      return;
    }
  }
}

// --- Host messages ---

function showTheme(next: Theme): void {
  theme = next;
  document.documentElement.dataset.theme = theme;
  player?.setTheme(theme);
}

function init(nextMode: 'live' | 'replay', nextTheme: Theme | undefined, sceneOnly = false): void {
  stopWorkers();
  cancelFileRequests();
  // A status held back from the previous run isn't sent any more.
  clearTimeout(statusTimer);
  heldStatus = null;
  runtimeAnnounced = false;
  player?.destroy();
  mode = nextMode;
  showTheme(nextTheme ?? theme);
  request = null;
  info = null;
  replay = null;
  seeking = null;
  replayReady = false;
  player = new Player(root, {
    theme,
    // The host says how a live run is going, and what it can do about it.
    showStatus: mode === 'replay',
    ...(mode === 'replay' && sceneOnly ? { sceneOnly: true, cacheBytes: 32 * 1024 * 1024 } : {}),
  });
  player.setFill(fill);
  player.on('control', ({ action, value }) => {
    if (mode !== 'live') return;
    if (action === 'speed') setSpeed(value);
    // The reset button restarts with what the params form shows.
    else if (action === 'reset') control('reset', player?.params());
    else control(action);
  });
  player.on('params', (values) => {
    if (mode === 'live') control('reset', values);
  });
  player.on('change', (values) => {
    if (mode === 'live') toWorker({ type: 'change', params: values });
  });
  player.on('state', (state) => {
    if (mode === 'replay') replayState(state);
  });
  player.on('error', (error) => playerError(error));
  if (mode === 'live') {
    // Start loading Pyodide now, while the host prepares the source.
    current = createSlot();
    setStatus({ status: 'loading-runtime', step: 0, t: 0 });
  }
}

function setSpeed(value: number | undefined): void {
  speed = typeof value === 'number' && Number.isFinite(value) ? value : 1;
  toWorker({ type: 'speed', value: speed });
  if (speed > 0) player?.setSpeed(speed);
}

function load(message: LoadMessage): void {
  if (mode !== 'live') init('live', undefined);
  const loadTag = message.id !== undefined ? { loadId: message.id } : {};
  if (message.filesError !== undefined) {
    // Files the page refuses (a name, the total): this load fails before anything runs, and the run it
    // replaces stops.
    if (current?.used) stopCurrent();
    request = null;
    clearTimeout(statusTimer);
    heldStatus = null;
    setStatus({ status: 'failed', step: 0, t: 0, error: failure('load', message.filesError), ...loadTag });
    return;
  }
  request = {
    source: message.source,
    params: message.params,
    keep: message.keep,
    seed: message.seed,
    settings: message.settings,
    autoplay: message.autoplay ?? false,
    filename: message.filename ?? 'sim.py',
    ...loadTag,
    // The page keeps the files: each worker (a reset starts a new one) gets a copy. A load without files has none.
    ...(message.files !== undefined && Object.keys(message.files).length > 0 ? { files: message.files } : {}),
  };
  startRun(request.autoplay);
}

function control(action: ControlAction, params?: Params): void {
  if (!request) return;
  if (action === 'reset') {
    // The same run again (same seed), with any new parameter values.
    const merged = { ...(request.params ?? {}), ...(params ?? {}) };
    request = { ...request, params: merged, seed: info?.seed ?? request.seed };
    // Keeps playing if the run was playing, or was loading to play.
    startRun(status.status === 'running' || (status.status === 'loading-runtime' && lastLoad.autoplay));
  } else if (action === 'stop') {
    stopRun();
  } else if (!current) {
    // The worker stopped (it crashed): run again, playing if asked to.
    startRun(action === 'play');
  } else {
    toWorker({ type: 'control', action });
  }
}

/** Replay: the host's controls drive the player's own playback. */
function replayControl(action: ControlAction): void {
  if (!player) return;
  if (action === 'play') player.play();
  else if (action === 'pause') player.pause();
  else if (action === 'step') player.step();
  else if (action === 'reset') {
    player.pause();
    player.seek(0);
  }
}

/** Lazy replay: asks the host for one file of the recording. The player aborts what it no longer needs. */
function requestFile(path: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  if (!C4_PATH.test(path)) return Promise.reject(new Error(`${JSON.stringify(path)} is not a file of a recording`));
  if (signal?.aborted) return Promise.reject(signal.reason);
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const done = () => {
      fileRequests.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      done();
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(`the host did not send ${path} in time`));
    }, FILE_TIMEOUT_MS);
    signal?.addEventListener('abort', abort, { once: true });
    fileRequests.set(id, {
      path,
      resolve: (data) => {
        done();
        resolve(data);
      },
      reject: (error) => {
        done();
        reject(error);
      },
      timer,
    });
    postToHost({ type: 'file-request', id, path });
  });
}

function receiveFile(message: FileMessage): void {
  const pending = fileRequests.get(message.id);
  if (!pending || pending.path !== message.path) return;
  if (message.data) pending.resolve(message.data);
  else pending.reject(new Error(`the host could not send ${message.path}: ${message.error}`));
}

function cancelFileRequests(): void {
  for (const pending of [...fileRequests.values()]) pending.reject(new Error('the recording was replaced'));
  fileRequests.clear();
}

/** Replay: C9 status from the player's playback (live status comes from the worker). */
let replayPlayed = false;
let progressTimer: ReturnType<typeof setTimeout> | undefined;
function replayState(state: PlayerState): void {
  if (!replay || !replayReady) return;
  if (state.playback === 'playing') replayPlayed = true;
  const run = replay.runJson as { status?: string; error?: RunError };
  let next: Status = state.playback === 'playing' ? 'running' : replayPlayed ? 'paused' : 'ready';
  let error: RunError | undefined;
  if (state.playback === 'ended') {
    next = run.status === 'failed' ? 'failed' : 'completed';
    if (run.error) error = sanitizeError(run.error);
  }
  const update: StatusUpdate = { status: next, step: state.step ?? 0, t: state.t ?? 0, ...(error ? { error } : {}) };
  // Every change of status, and the step now and then while it plays or someone drags the timeline.
  const wait = PROGRESS_INTERVAL_MS - (performance.now() - lastProgress);
  clearTimeout(progressTimer);
  if (next !== status.status || wait <= 0) setStatus(update);
  else {
    status = update;
    // The step it ends on, too.
    progressTimer = setTimeout(() => status === update && setStatus(update), wait);
  }
}

/**
 * Logs a panel that failed to draw or a file of frames that failed to load. The player shows both, and neither ends
 * the replay: the next try may work.
 */
function playerError(error: PlayerError): void {
  const what = error.source === 'recording' ? 'Could not read the recording: ' : '';
  const where = error.channel ? ` (${error.channel})` : '';
  const message = `${what}${error.message}${where}`;
  const entry = sanitizeLog({ step: status.step, t: status.t, level: 'error', message });
  postToHost({ type: 'log', ...entry, ...currentTag() });
}

// A seek can arrive while loadRecording is still reading the manifest's first chunk. Keep
// only the last request. A replaced recording or superseded seek must never acknowledge it.
let replayReady = false;
let seeking: { step: number; id: number } | null = null;

async function seekReplay(request: NonNullable<typeof seeking>): Promise<void> {
  if (!player || !replay || mode !== 'replay') return;
  seeking = request;
  if (!replayReady) return;
  try {
    await player.seekStep(request.step);
    if (seeking !== request) return;
    const { step, t } = player.state;
    postToHost({ type: 'seeked', id: request.id, step, t });
  } catch (error) {
    // Native Play or another seek may take over while a chunk is still downloading.
    if (seeking !== request || error instanceof AbortError) return;
    playerError({ source: 'recording', message: String(error), error });
    postToHost({ type: 'seeked', id: request.id, step: null, t: null });
  }
}

async function loadRecording(message: RecordingMessage): Promise<void> {
  if (mode !== 'replay') init('replay', undefined);
  cancelFileRequests();
  replay = message;
  replayReady = false;
  seeking = null;
  const { runJson, files } = message;
  replayPlayed = false;
  const source: RecordingSource = {
    runJson: async () => runJson,
    file: async (path: string, options?: { signal?: AbortSignal }) => {
      checkRecordingPath(path);
      if (message.lazy) return requestFile(path, options?.signal);
      const content = files?.[path];
      if (!content) throw new Error(`the recording has no ${path}`);
      return content;
    },
  };
  const run = runJson as { params?: unknown; seed?: unknown; steps?: unknown; dt?: unknown; channels?: unknown };
  const runInfo = sanitizeInfo({
    params: message.params ?? [],
    settings: { steps: run.steps, dt: run.dt },
    seed: run.seed as number,
    channels: run.channels as Info['channels'],
    values: run.params as Record<string, unknown>,
  });
  postToHost({ type: 'info', ...runInfo });
  try {
    // The host doesn't run a replay again with other values, so the form shows the run's values as text.
    await player!.loadRecording(source, { params: runInfo.params as ParamJSON[], paramsReadOnly: true });
    if (replay !== message) return;
    replayReady = true;
    const state = player!.state;
    setStatus({ status: 'ready', step: state.step ?? 0, t: state.t ?? 0 });
    if (seeking) await seekReplay(seeking);
  } catch (error) {
    if (replay !== message) return; // replaced by a newer recording
    setStatus({ status: 'failed', step: 0, t: 0, error: failure('load', `Could not read the recording: ${String(error)}`) });
  }
}

function exportRun(): void {
  if (mode === 'replay' && replay?.files) {
    // The recording the host passed in is already the current run.
    const files = Object.fromEntries(Object.entries(replay.files).map(([path, data]) => [path, data.slice(0)]));
    postToHost({ type: 'recording', files }, Object.values(files));
    return;
  }
  if (mode === 'replay' && replay?.lazy) {
    // The host serves this recording file by file, so it already has all of it.
    postToHost({ type: 'recording', files: {}, error: failure('export', 'The host has this recording (lazy replay)') });
    return;
  }
  if (mode !== 'live' || !current || !request) {
    postToHost({ type: 'recording', files: {}, error: failure('export', 'There is no run to export'), ...currentTag() });
    return;
  }
  const id = nextId++;
  exports.add(id);
  toWorker({ type: 'export', id });
}

function handle(message: HostMessage): void {
  switch (message.type) {
    case 'init':
      return init(message.mode, message.theme, message.sceneOnly);
    case 'layout':
      fill = message.fill;
      document.documentElement.classList.toggle('fill', fill);
      player?.setFill(fill);
      return;
    case 'theme':
      return showTheme(message.theme);
    case 'load':
      return load(message);
    case 'recording':
      void loadRecording(message);
      return;
    case 'file':
      return receiveFile(message);
    case 'control':
      if (message.action === 'seek') return void seekReplay(message);
      if (message.action === 'speed') return setSpeed(message.value);
      if (mode === 'live') control(message.action, message.params);
      else if (mode === 'replay') replayControl(message.action);
      return;
    case 'export':
      return exportRun();
  }
}

window.addEventListener('message', (event: MessageEvent) => {
  // Only the embedding page may drive the player. When the page is not framed, parent is the page itself,
  // and nothing it posts parses as a host message.
  if (event.source !== window.parent) return;
  const message = parseHostMessage(event.data);
  if (message) handle(message);
});

// Escape that nothing in the page used (a handler that uses a key calls preventDefault; an open select's
// popup takes it before the page sees it): the host may close a dialog the player is in.
window.addEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  postToHost({ type: 'key', key: 'Escape' });
});

// The host sizes the iframe from this.
let lastHeight = 0;
new ResizeObserver(() => {
  const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
  if (height !== lastHeight) {
    lastHeight = height;
    postToHost({ type: 'resize', height });
  }
}).observe(document.documentElement);

postToHost({
  type: 'ready',
  version: __CHAOX_VERSION__,
  runtime: { chaox: __CHAOX_VERSION__, pyodide: __PYODIDE_VERSION__, python: __PYTHON_VERSION__ },
});
