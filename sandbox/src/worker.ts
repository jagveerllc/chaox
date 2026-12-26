// The Pyodide worker: loads the runtime from ./runtime/ (same origin as the page, never a CDN), loads the
// packages a simulation imports, and steps a chaox.Session, streaming encoded frames (C3) to the page.
//
// One worker runs one simulation: `random`, `np.random`, imported modules and anything the code changed
// are process-wide, so a reset or another load gets a new worker (the page keeps a warm spare ready).
//
// It is started from a blob: URL by the page, so it shares the page's opaque origin and Content-Security-
// Policy. User code runs here; nothing in this worker is trusted by the page.

import type { PyodideInterface } from 'pyodide';
import type { PyCallable, PyProxy } from 'pyodide/ffi';
import bridgeSource from './bridge.py';
import { isDataName, type Info, type LogEntry, type Params, type RunError, type Status } from './protocol';
import type { FromWorker, LoadRequest, ToWorker } from './worker-protocol';

declare const __PYODIDE_VERSION__: string;
/** The standard library with its bytecode (scripts/build.mjs), in the Pyodide directory. */
declare const __STDLIB_FILE__: string;

/** Frames in flight to the page before the worker waits for it to catch up. */
const WINDOW = 4;
/** Steps per second at speed 1 (the player's replay speed is 30 recorded frames per second). */
const BASE_RATE = 30;
/** Where exports are written in the worker's in-memory file system. */
const EXPORT_DIR = '/tmp/chaox-export';
/** Where a run's data files (C16) are, read-only: its data_dir. */
const DATA_DIR = '/home/pyodide/data';

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (message: FromWorker, transfer: Transferable[] = []) => scope.postMessage(message, transfer);

interface Runtime {
  py: PyodideInterface;
  bridge: PyProxy;
}

/** bridge.Live. setup() and step() return ("ok", (header_json, buffers)) | ("error", failure_json). */
interface LiveProxy {
  info(): string;
  channels(): string;
  setup(): PyProxy;
  step(): PyProxy;
  done(): boolean;
  finished(): boolean;
  change(values: string): string;
  export: PyCallable;
  destroy(): void;
}

interface Run {
  live: LiveProxy;
  request: LoadRequest;
  info: Info;
  channels: Set<string>;
  step: number;
  t: number;
  status: Status;
}

let runtime: Promise<Runtime> | null = null;
let run: Run | null = null;
/** The last load that failed before a session existed (its export is a failed recording). */
let failedLoad: LoadRequest | null = null;
/** DATA_DIR once the run's data files are written there, else undefined (None: no data files). */
let dataDir: string | undefined;
let playing = false;
let speed = 1;
let inflight = 0;
let loopRunning = false;
let wake: (() => void) | null = null;
/** The newest load received; older ones still queued are skipped. */
let latestLoad = 0;
/** Set once user code has run here; later loads are refused (`used`). */
let used = false;

function log(level: string, message: string): void {
  const entry: LogEntry = { step: run?.step ?? 0, t: run?.t ?? 0, level, message };
  post({ type: 'log', ...entry });
}

function setStatus(status: Status, error?: RunError): void {
  if (run) run.status = status;
  post({ type: 'status', status, step: run?.step ?? 0, t: run?.t ?? 0, ...(error ? { error } : {}) });
}

function fail(error: RunError): void {
  playing = false;
  setStatus('failed', error);
}

function loadError(message: string): RunError {
  return { phase: 'load', message, line: null, step: null, source_line: null, traceback: '' };
}

/**
 * Writes the run's data files into a fresh DATA_DIR, read-only (the files and the directory), and returns it;
 * undefined when the run has none. The page checked them; the names are checked again before any path is made.
 */
function writeDataFiles(py: PyodideInterface, files: Record<string, ArrayBuffer> | undefined): string | undefined {
  const entries = Object.entries(files ?? {});
  if (!entries.length) return undefined;
  const { FS } = py;
  if (FS.analyzePath(DATA_DIR).exists) throw new Error(`${DATA_DIR} exists already`);
  FS.mkdirTree(DATA_DIR);
  for (const [name, content] of entries) {
    if (!isDataName(name) || !(content instanceof ArrayBuffer)) {
      throw new Error(`the data file name ${JSON.stringify(name)} isn't allowed`);
    }
    const path = `${DATA_DIR}/${name}`;
    FS.writeFile(path, new Uint8Array(content));
    FS.chmod(path, 0o444);
  }
  FS.chmod(DATA_DIR, 0o555);
  return DATA_DIR;
}

/** Waits until woken (an ack, a control) or until `ms` pass. */
function sleep(ms?: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = ms === undefined ? undefined : setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      if (wake === done) wake = null;
      resolve();
    }
    wake = done;
  });
}

function nudge(): void {
  wake?.();
}

/** Lets queued messages run between steps (setTimeout would be clamped to 4 ms). */
function yieldTask(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

async function startRuntime(runtimeUrl: string, preload?: string): Promise<Runtime> {
  const t0 = performance.now();
  const indexURL = `${runtimeUrl}pyodide-${__PYODIDE_VERSION__}/`;
  const { loadPyodide } = (await import(`${indexURL}pyodide.mjs`)) as typeof import('pyodide');
  const py = await loadPyodide({
    indexURL,
    stdLibURL: `${indexURL}${__STDLIB_FILE__}`,
    lockFileURL: `${runtimeUrl}pyodide-lock.json`,
    packageBaseUrl: runtimeUrl,
    // Downloaded while the interpreter starts; chaox needs numpy, so every simulation does.
    packages: ['chaox'],
    // No hash randomization: set and dict-of-hash orders are the same in every run of this runtime.
    env: { PYTHONHASHSEED: '0' },
    // Output outside setup() and step() (which chaox captures as log entries), e.g. while packages import.
    stdout: (line) => log('info', line),
    stderr: (line) => log('warn', line),
  });
  const loaded = performance.now();
  const bridge = py.globals.get('dict')() as PyProxy;
  py.runPython(bridgeSource, { globals: bridge });
  const versions = JSON.parse((bridge.get('versions') as PyCallable)() as string) as { chaox: string; python: string };
  post({
    type: 'runtime',
    versions: { ...versions, pyodide: py.version },
    timings: { runtime: loaded - t0, chaox: performance.now() - loaded },
  });
  if (preload !== undefined) {
    // A spare worker: load what the current simulation imports, so the next run starts at once.
    await py.loadPackagesFromImports(preload, { messageCallback: () => {} }).catch(() => {});
    post({ type: 'warm' });
  }
  return { py, bridge };
}

type Result<T> = { ok: true; value: T } | { ok: false; error: RunError; logs: LogEntry[] };

/** Unpacks a bridge result: ("ok", value) or ("error", {"error": C1 error, "logs": [...]}). */
function result<T>(proxy: PyProxy): Result<T> {
  try {
    const kind = proxy.get(0) as string;
    const value = proxy.get(1) as T;
    if (kind === 'ok') return { ok: true, value };
    const failure = JSON.parse(value as string) as { error: RunError; logs: LogEntry[] };
    return { ok: false, error: failure.error, logs: failure.logs ?? [] };
  } finally {
    proxy.destroy();
  }
}

/** Reports a failed call: what it logged first, then the error. */
function failWith(failure: { error: RunError; logs: LogEntry[] }): void {
  for (const entry of failure.logs) post({ type: 'log', ...entry });
  fail(failure.error);
}

/** Copies Python bytes into an ArrayBuffer that can be transferred. */
function toArrayBuffer(item: PyProxy): ArrayBuffer {
  const view = (item as PyProxy & { getBuffer(type: string): { data: Uint8Array; release(): void } }).getBuffer('u8');
  try {
    return view.data.slice().buffer as ArrayBuffer;
  } finally {
    view.release();
  }
}

function emitFrame(encoded: PyProxy): void {
  const header = JSON.parse(encoded.get(0) as string) as Record<string, unknown> & { step: number; t: number };
  const list = encoded.get(1) as PyProxy & { length: number };
  const buffers: ArrayBuffer[] = [];
  try {
    for (let i = 0; i < list.length; i++) {
      const item = list.get(i) as PyProxy;
      buffers.push(toArrayBuffer(item));
      item.destroy();
    }
  } finally {
    list.destroy();
    encoded.destroy();
  }
  if (run) {
    run.step = header.step;
    run.t = header.t;
    const channels = header.channels as Record<string, unknown> | undefined;
    const metrics = header.metrics as [string, unknown][] | undefined;
    const names = [...Object.keys(channels ?? {}), ...(metrics ?? []).map(([name]) => name)];
    if (names.some((name) => !run!.channels.has(name))) {
      for (const name of names) run.channels.add(name);
      // Channels that appear after setup: the host and the player get the grown index.
      run.info = { ...run.info, channels: JSON.parse(run.live.channels()) };
      post({ type: 'info', ...run.info });
    }
  }
  inflight++;
  post({ type: 'frame', header, buffers }, buffers);
}

async function load(id: number, request: LoadRequest): Promise<void> {
  if (used) return post({ type: 'used', id });
  if (!runtime) return fail(loadError('The runtime was not started'));
  post({ type: 'status', status: 'loading-runtime', step: 0, t: 0 });
  let rt: Runtime;
  try {
    rt = await runtime;
    await rt.py.loadPackagesFromImports(request.source, {
      messageCallback: () => {},
      errorCallback: (message) => log('warn', message),
    });
  } catch (error) {
    // A syntax error stops import detection; the session reports it with its line below.
    if (!(error instanceof Error && error.name === 'PythonError' && /SyntaxError/.test(error.message))) {
      if (id === latestLoad) fail(loadError(`Could not load the Python runtime: ${String(error)}`));
      return;
    }
    rt = await runtime;
  }
  if (id !== latestLoad) return;
  if (used) return post({ type: 'used', id });
  used = true;
  // Before any user code runs: if the file's top level or setup() never returns, the page knows to replace
  // this worker rather than send it the next run.
  post({ type: 'busy', id });
  try {
    dataDir = writeDataFiles(rt.py, request.files);
  } catch (error) {
    return fail(loadError(`Could not write the data files: ${String(error).slice(0, 1000)}`));
  }

  const steps = request.settings?.steps;
  const opened = result<LiveProxy>(
    (rt.bridge.get('open_session') as PyCallable)(
      // undefined becomes None; null would become pyodide's jsnull.
      request.source,
      request.params ? JSON.stringify(request.params) : undefined,
      request.keep ? JSON.stringify(request.keep) : undefined,
      request.seed ?? undefined,
      steps ?? undefined,
      steps === null,
      request.settings?.dt ?? undefined,
      request.filename,
      dataDir,
    ) as PyProxy,
  );
  if (!opened.ok) {
    failedLoad = request;
    return failWith(opened);
  }
  const live = opened.value;
  const info = JSON.parse(live.info()) as Info;
  run = { live, request, info, channels: new Set(info.channels.order), step: 0, t: 0, status: 'loading-runtime' };
  // From here on, errors outside the bridge's own handling (a broken frame, say) fail the run.

  const setup = result<PyProxy>(live.setup());
  if (!setup.ok) {
    post({ type: 'info', ...run.info });
    return failWith(setup);
  }
  // The channel index after setup, so the player lays out what setup emitted.
  run.info = { ...run.info, channels: JSON.parse(live.channels()) };
  for (const name of run.info.channels.order) run.channels.add(name);
  post({ type: 'info', ...run.info });
  inflight = 0;
  emitFrame(setup.value);
  if (finished()) return;
  if (request.autoplay) play();
  else setStatus('ready');
}

/** Marks the run completed when it reached its steps or done() returned true. */
function finished(): boolean {
  if (!run) return true;
  if (run.status === 'failed' || run.status === 'completed') return true;
  if (run.live.finished()) {
    playing = false;
    setStatus('completed');
    return true;
  }
  return false;
}

function stepOnce(): boolean {
  try {
    if (!run || finished()) return false;
    const stepped = result<PyProxy>(run.live.step());
    if (!stepped.ok) {
      failWith(stepped);
      return false;
    }
    emitFrame(stepped.value);
    return !finished();
  } catch (error) {
    // Not the simulation's error (the bridge reports those): the runtime itself broke.
    fail(internalError(error));
    return false;
  }
}

function internalError(error: unknown): RunError {
  return {
    phase: 'step',
    message: `Internal error: ${String(error).slice(0, 1000)}`,
    line: null,
    step: run?.step ?? null,
    source_line: null,
    traceback: '',
  };
}

function play(): void {
  if (!run || run.status === 'failed' || run.status === 'completed') return;
  playing = true;
  setStatus('running');
  if (!loopRunning) void loop();
}

async function loop(): Promise<void> {
  loopRunning = true;
  let next = performance.now();
  try {
    while (playing && run) {
      if (inflight >= WINDOW) {
        await sleep();
        continue;
      }
      const interval = speed > 0 && Number.isFinite(speed) ? 1000 / (BASE_RATE * speed) : 0;
      const now = performance.now();
      if (interval > 0 && now < next) {
        await sleep(next - now);
        continue;
      }
      next = interval > 0 ? Math.max(next, now - interval) + interval : now;
      if (!stepOnce()) break;
      await yieldTask();
    }
  } catch (error) {
    fail(internalError(error));
  } finally {
    loopRunning = false;
  }
}

function control(action: 'play' | 'pause' | 'step'): void {
  if (!run) return;
  if (action === 'play') return play();
  if (action === 'pause') {
    if (run.status !== 'running') return;
    playing = false;
    nudge();
    return setStatus('paused');
  }
  playing = false;
  nudge();
  if (run.status === 'failed' || run.status === 'completed') return;
  if (stepOnce()) setStatus('paused');
}

/** Live parameters get new values. The player asks only for what they take, up to the limit; a race can still be late. */
function change(params: Params): void {
  if (!run || run.status === 'failed' || run.status === 'completed') return;
  const refused = run.live.change(JSON.stringify(params));
  if (refused) log('warn', `Not changed: ${refused}`);
}

/** Answers an export. Whatever goes wrong becomes an export error: the run itself goes on. */
async function exportRun(id: number): Promise<void> {
  try {
    await writeExport(id);
  } catch (error) {
    const message = `Could not export the run: ${String(error).slice(0, 1000)}`;
    // Not a simulation error (C1 phases): the export itself broke.
    post({ type: 'recording', id, files: {}, error: { ...loadError(message), phase: 'export' } });
  }
}

async function writeExport(id: number): Promise<void> {
  const reply = (files: Record<string, ArrayBuffer>, error?: RunError) =>
    post({ type: 'recording', id, files, ...(error ? { error } : {}) }, Object.values(files));
  const rt = runtime ? await runtime.catch(() => null) : null;
  let exported: Result<PyProxy> | null = null;
  if (rt && run) {
    const method = run.live.export;
    try {
      exported = result<PyProxy>((rt.bridge.get('call') as PyCallable)(method, EXPORT_DIR) as PyProxy);
    } finally {
      method.destroy();
    }
  } else if (rt && failedLoad) {
    const r = failedLoad;
    exported = result<PyProxy>(
      (rt.bridge.get('export_failed_load') as PyCallable)(
        r.source,
        r.params ? JSON.stringify(r.params) : undefined,
        r.seed ?? undefined,
        r.filename,
        EXPORT_DIR,
        dataDir,
      ) as PyProxy,
    );
  }
  if (!exported) return reply({}, { ...loadError('There is no run to export'), phase: 'export' });
  if (!exported.ok) return reply({}, exported.error);
  const files: Record<string, ArrayBuffer> = {};
  const list = exported.value as PyProxy & { length: number };
  try {
    for (let i = 0; i < list.length; i++) {
      const pair = list.get(i) as PyProxy;
      const content = pair.get(1) as PyProxy;
      files[pair.get(0) as string] = toArrayBuffer(content);
      content.destroy();
      pair.destroy();
    }
  } finally {
    list.destroy();
  }
  reply(files);
}

let queue: Promise<void> = Promise.resolve();
function enqueue(task: () => Promise<void> | void): void {
  queue = queue.then(task).catch((error: unknown) => {
    fail(run ? internalError(error) : loadError(`Internal error: ${String(error).slice(0, 1000)}`));
  });
}

scope.onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case 'ack':
      inflight = Math.max(0, inflight - 1);
      nudge();
      return;
    case 'ping':
      return post({ type: 'pong' });
    case 'speed':
      speed = message.value;
      nudge();
      return;
    case 'start':
      if (!runtime) {
        runtime = startRuntime(message.runtimeUrl, message.preload);
        // Also reported by a load that awaits it.
        runtime.catch((error: unknown) => post({ type: 'runtime-error', message: String(error).slice(0, 1000) }));
      }
      return;
    case 'load':
      latestLoad = message.id;
      // Only the newest load runs (a source edited quickly): older ones still queued are skipped.
      enqueue(() => (message.id === latestLoad ? load(message.id, message) : undefined));
      return;
    case 'control':
      enqueue(() => control(message.action));
      return;
    case 'change':
      enqueue(() => change(message.params));
      return;
    case 'export':
      enqueue(() => exportRun(message.id));
      return;
  }
};
