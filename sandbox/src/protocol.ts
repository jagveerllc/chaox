// Messages between the host (the page that embeds the player in an iframe) and the player page
// (CONTRACTS.md C9). Every message is `{chaox: 1, type, ...}`.

export const PROTOCOL = 1;

export type Theme = 'dark' | 'light';
export type Params = Record<string, unknown>;

/** The C1 error JSON. */
export interface RunError {
  phase: string;
  message: string;
  line?: number | null;
  step?: number | null;
  source_line?: string | null;
  traceback?: string;
  /** Set when the error is cx.data's FileNotFoundError: the data file the simulation doesn't have (C16). */
  data_file?: string;
}

export interface LogEntry {
  step: number;
  t: number;
  level: string;
  message: string;
}

export type Status = 'loading-runtime' | 'ready' | 'running' | 'paused' | 'completed' | 'failed';
export type ControlAction = 'play' | 'pause' | 'step' | 'reset' | 'stop';

export interface LiveSettings {
  /** Steps before the run completes; `null` runs until stopped. Defaults to the simulation's settings. */
  steps?: number | null;
  dt?: number;
}

export interface InitMessage {
  type: 'init';
  mode: 'live' | 'replay';
  theme?: Theme;
  sceneOnly?: boolean;
}
/** `fill`: the iframe has a height of its own, which the player fills; otherwise it is as high as its contents. */
export interface LayoutMessage {
  type: 'layout';
  fill: boolean;
}
/** The host's theme changed. The run goes on. */
export interface ThemeMessage {
  type: 'theme';
  theme: Theme;
}
export interface LoadMessage {
  type: 'load';
  /** The host's id for this load, echoed unchanged as `loadId` on what belongs to it (see LoadId). */
  id?: LoadId;
  source: string;
  params?: Params;
  /** Values of an earlier run: each is used where the source still declares the parameter and allows the value. */
  keep?: Params;
  seed?: number;
  settings?: LiveSettings;
  autoplay?: boolean;
  filename?: string;
  /** The simulation's data files (C16), transferred; the host fetches them with its own credentials. */
  files?: Record<string, ArrayBuffer>;
  /** Set by parseHostMessage when `files` is wrong (a name, the total): the load then fails, phase load. */
  filesError?: string;
}
/** Replay: all files at once (`files`), or `lazy` (the page asks for each file with `file-request`). */
export interface RecordingMessage {
  type: 'recording';
  runJson: Record<string, unknown>;
  files?: Record<string, ArrayBuffer>;
  lazy?: boolean;
  /** The parameter schema (ParamJSON[]), to show the params form; run.json has only the values. */
  params?: unknown[];
}
/** The host's answer to a `file-request`. */
export interface FileMessage {
  type: 'file';
  id: number;
  path: string;
  data?: ArrayBuffer;
  error?: string;
}
export type ControlMessage =
  | { type: 'control'; action: ControlAction; params?: Params }
  | { type: 'control'; action: 'seek'; step: number; id: number }
  /** An addition to C9: playback speed, as a multiple of 30 steps per second; 0 runs as fast as possible. */
  | { type: 'control'; action: 'speed'; value: number };
export interface ExportMessage {
  type: 'export';
}

export type HostMessage =
  | InitMessage
  | LayoutMessage
  | ThemeMessage
  | LoadMessage
  | RecordingMessage
  | FileMessage
  | ControlMessage
  | ExportMessage;

export interface Info {
  params: unknown[];
  settings: Record<string, unknown>;
  seed: number;
  channels: { order: string[]; items: Record<string, unknown> };
  /** The parameter values this run started with. */
  values?: Params;
}

/** New values of live parameters from one step on. */
export interface Change {
  step: number;
  params: Params;
}

export interface StatusUpdate {
  status: Status;
  step: number;
  t: number;
  error?: RunError;
  /** The simulation's code has run for STUCK_AFTER_MS without returning (`stop` ends it). */
  stuck?: boolean;
  /** The host's `id` of the load this status belongs to. */
  loadId?: LoadId;
}

/**
 * A load's id from the host: a positive safe integer (the web app numbers its loads) or text of 1 to 64
 * characters. The page doesn't interpret it; it only echoes it.
 */
export type LoadId = number | string;

export const isLoadId = (value: unknown): value is LoadId =>
  (Number.isSafeInteger(value) && (value as number) > 0) ||
  (typeof value === 'string' && value.length >= 1 && value.length <= 64);

/** On info, changed, log and recording messages: the host's `id` of the load they belong to. */
export interface LoadTag {
  loadId?: LoadId;
}

export type PageMessage =
  | { type: 'ready'; version: string; runtime: RuntimeVersions }
  /** Live mode: `changes` is what changed while the run went on, so far; `changed` adds to it. */
  | ({ type: 'info'; changes?: Change[] } & Info & LoadTag)
  | ({ type: 'changed' } & Change & LoadTag)
  | ({ type: 'status' } & StatusUpdate)
  | ({ type: 'log' } & LogEntry & LoadTag)
  | { type: 'seeked'; id: number; step: number | null; t: number | null }
  | { type: 'resize'; height: number }
  /** Escape pressed in the page and not used by it: the host may close a dialog the player is in. */
  | { type: 'key'; key: 'Escape' }
  | ({ type: 'recording'; files: Record<string, ArrayBuffer>; error?: RunError } & LoadTag)
  /** Live mode: Pyodide, chaox and numpy are loaded (or failed to), before any simulation is loaded. */
  | { type: 'runtime'; ready: boolean; versions?: RuntimeVersions; error?: RunError }
  | { type: 'file-request'; id: number; path: string };

export interface RuntimeVersions {
  chaox: string;
  pyodide: string;
  python: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A data file name (C16): flat, at most 100 characters, not ending in '.'. */
const DATA_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const DATA_NAME_RULE = "names are flat: letters, digits, '.', '_' and '-', not ending in '.'";
/** The most a load's data files may hold together: a Chaox server's default per version. */
export const MAX_DATA_BYTES = 100 * 1024 * 1024;

export const isDataName = (name: string): boolean => DATA_NAME.test(name) && !name.endsWith('.');

/**
 * A load's `files` (C16): an object of ArrayBuffers whose names follow the rule and that hold at most
 * MAX_DATA_BYTES together. Returns them (in a fresh object) or what is wrong, for a load error.
 */
export function checkDataFiles(value: unknown): { files: Record<string, ArrayBuffer> } | { error: string } {
  if (!isObject(value)) return { error: 'The data files must be an object of name: ArrayBuffer' };
  const files: Record<string, ArrayBuffer> = Object.create(null) as Record<string, ArrayBuffer>;
  let total = 0;
  for (const [name, content] of Object.entries(value)) {
    const shown = JSON.stringify(name.length > 100 ? `${name.slice(0, 100)}…` : name);
    if (!isDataName(name)) return { error: `The data file name ${shown} isn't allowed: ${DATA_NAME_RULE}` };
    if (!(content instanceof ArrayBuffer)) return { error: `The data file ${shown} isn't an ArrayBuffer` };
    total += content.byteLength;
    if (total > MAX_DATA_BYTES) {
      return { error: `The data files hold more than ${MAX_DATA_BYTES} bytes (100 MB), the most a run may have` };
    }
    files[name] = content;
  }
  return { files };
}
const isParams = (value: unknown): value is Params | undefined => value === undefined || isObject(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/**
 * Validates a message from the host. Returns null for anything that is not a well-formed C9 message, which
 * the page then ignores.
 */
export function parseHostMessage(data: unknown): HostMessage | null {
  if (!isObject(data) || data.chaox !== PROTOCOL || typeof data.type !== 'string') return null;
  switch (data.type) {
    case 'init':
      if (data.mode !== 'live' && data.mode !== 'replay') return null;
      if (data.theme !== undefined && data.theme !== 'dark' && data.theme !== 'light') return null;
      return { type: 'init', mode: data.mode, theme: data.theme, ...(data.sceneOnly === true ? { sceneOnly: true } : {}) };
    case 'layout':
      return typeof data.fill === 'boolean' ? { type: 'layout', fill: data.fill } : null;
    case 'theme':
      return data.theme === 'dark' || data.theme === 'light' ? { type: 'theme', theme: data.theme } : null;
    case 'load': {
      if (typeof data.source !== 'string' || !isParams(data.params) || !isParams(data.keep)) return null;
      if (data.id !== undefined && !isLoadId(data.id)) return null;
      if (data.seed !== undefined && !(Number.isInteger(data.seed) && (data.seed as number) >= 0)) return null;
      if (data.filename !== undefined && typeof data.filename !== 'string') return null;
      let settings: LiveSettings | undefined;
      if (data.settings !== undefined) {
        if (!isObject(data.settings)) return null;
        const { steps, dt } = data.settings;
        if (steps !== undefined && steps !== null && !(Number.isInteger(steps) && (steps as number) >= 1)) return null;
        if (dt !== undefined && !(isFiniteNumber(dt) && dt > 0)) return null;
        settings = { steps: steps as number | null | undefined, dt: dt as number | undefined };
      }
      const files = data.files === undefined ? undefined : checkDataFiles(data.files);
      return {
        type: 'load',
        ...(data.id !== undefined ? { id: data.id as LoadId } : {}),
        source: data.source,
        params: data.params,
        keep: data.keep,
        seed: data.seed as number | undefined,
        settings,
        autoplay: data.autoplay === true,
        filename: data.filename as string | undefined,
        ...(files === undefined ? {} : 'error' in files ? { filesError: files.error } : { files: files.files }),
      };
    }
    case 'recording': {
      if (!isObject(data.runJson)) return null;
      if (data.params !== undefined && !Array.isArray(data.params)) return null;
      if (data.lazy === true) return { type: 'recording', runJson: data.runJson, lazy: true, params: data.params };
      if (!isObject(data.files)) return null;
      const files: Record<string, ArrayBuffer> = {};
      for (const [path, content] of Object.entries(data.files)) {
        if (!(content instanceof ArrayBuffer)) return null;
        files[path] = content;
      }
      return { type: 'recording', runJson: data.runJson, files, params: data.params };
    }
    case 'file': {
      if (!Number.isInteger(data.id) || typeof data.path !== 'string') return null;
      if (data.data !== undefined && !(data.data instanceof ArrayBuffer)) return null;
      if (data.data === undefined && data.error === undefined) return null;
      return {
        type: 'file',
        id: data.id as number,
        path: data.path,
        ...(data.data !== undefined ? { data: data.data } : { error: String(data.error) }),
      };
    }
    case 'control':
      if (data.action === 'seek') {
        const { step, id } = data;
        if (!isFiniteNumber(step) || !Number.isSafeInteger(step) || step < 0 ||
            !isFiniteNumber(id) || !Number.isSafeInteger(id) || id < 1) return null;
        return { type: 'control', action: 'seek', step, id };
      }
      if (data.action === 'speed') {
        if (!isFiniteNumber(data.value) || data.value < 0) return null;
        return { type: 'control', action: 'speed', value: data.value };
      }
      if (!['play', 'pause', 'step', 'reset', 'stop'].includes(data.action as string) || !isParams(data.params)) return null;
      return { type: 'control', action: data.action as ControlAction, params: data.params };
    case 'export':
      return { type: 'export' };
    default:
      return null;
  }
}
