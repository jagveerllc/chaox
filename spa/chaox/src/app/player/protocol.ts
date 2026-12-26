/**
 * Messages between the app and the player page (CONTRACTS.md C9, sandbox/README.md). Every message is
 * `{chaox: 1, type, ...}`.
 *
 * The player page runs user code (simulations in Pyodide), so everything it sends is untrusted: each message
 * is validated here and reduced to known fields of the right types and sizes before the app uses it.
 */
import type {
  ChannelIndex,
  ParamJSON,
  ParamValue,
  ParamValues,
  RunChange,
  RunSettings,
  SimulationError,
} from '@/api/types';

export const PLAYER_PROTOCOL = 1;

export type PlayerMode = 'live' | 'replay';
export type PlayerTheme = 'dark' | 'light';
export type PlayerStatus =
  'loading-runtime' | 'ready' | 'running' | 'paused' | 'completed' | 'failed';
export type PlayerControl = 'play' | 'pause' | 'step' | 'reset' | 'stop';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Only the files the player page can request for lazy replay. The recording API also serves
 * model calls (llm.jsonl) and generated metrics.parquet. Neither is available through this channel.
 */
export const RECORDING_PATH =
  /^(?:run\.json|sim\.py|metrics\.csv|logs\.jsonl|frames\/[0-9]{6,9}\.cxf\.gz)$/;

export function isRecordingPath(path: unknown): path is string {
  return typeof path === 'string' && RECORDING_PATH.test(path);
}

/** An ArrayBuffer from any realm (`instanceof` fails for one made in another window or worker). */
export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

export interface RuntimeVersions {
  chaox: string;
  pyodide: string;
  python: string;
}

/** What the page reports after a load: the simulation's schema, settings, seed, channels and this run's values. */
export interface PlayerInfo {
  /** The `load` this describes (C9 `loadId`); null from a page that doesn't say. */
  loadId: number | null;
  params: ParamJSON[];
  settings: RunSettings;
  seed: number;
  channels: ChannelIndex;
  /** The parameter values this run started with (null when the page didn't say). */
  values: ParamValues | null;
  /** What changed while it went on, so far (C9 `changed` adds to it). */
  changes: RunChange[];
}

export interface PlayerStatusUpdate {
  /** The `load` this is about (C9 `loadId`); null from a page that doesn't say, and before any load. */
  loadId: number | null;
  status: PlayerStatus;
  step: number;
  t: number;
  error: SimulationError | null;
  /** The simulation's code has run for seconds without returning; the `stop` control ends it. */
  stuck: boolean;
}

export interface PlayerLogEntry {
  loadId: number | null;
  step: number;
  t: number;
  level: LogLevel;
  message: string;
}

export interface RecordedPosition {
  id: number;
  step: number | null;
  t: number | null;
}

export type PageMessage =
  | ({ type: 'seeked' } & RecordedPosition)
  | { type: 'ready'; version: string; runtime: RuntimeVersions | null }
  | ({ type: 'info' } & PlayerInfo)
  | ({ type: 'changed'; loadId: number | null } & RunChange)
  | ({ type: 'status' } & PlayerStatusUpdate)
  | { type: 'runtime'; ready: true; versions: RuntimeVersions }
  | { type: 'runtime'; ready: false; error: SimulationError }
  | { type: 'key'; key: 'Escape' }
  | ({ type: 'log' } & PlayerLogEntry)
  | { type: 'resize'; height: number }
  | {
      type: 'recording';
      loadId: number | null;
      files: Record<string, ArrayBuffer>;
      error: SimulationError | null;
    }
  | { type: 'file-request'; id: number; path: string };

/** Live mode: the source to run and how. */
export interface LoadRequest {
  source: string;
  params?: ParamValues;
  /** Values of an earlier run, used where the source still declares the parameter and allows the value. */
  keep?: ParamValues;
  seed?: number;
  /** `steps: null` runs until stopped; left out, the simulation's `cx.settings` apply. */
  settings?: { steps?: number | null; dt?: number };
  autoplay?: boolean;
  filename?: string;
  /**
   * The simulation's data files by name (C16), which the code reads with `cx.data(name)`. They are transferred to
   * the page, which keeps them for resets; a load without them has none.
   */
  files?: Record<string, ArrayBuffer>;
}

export type HostMessage =
  | { type: 'init'; mode: PlayerMode; theme?: PlayerTheme; sceneOnly?: boolean }
  /** `fill`: the player fills the iframe's height, instead of the iframe following the player's. */
  | { type: 'layout'; fill: boolean }
  /** The host's theme changed; nothing else on the page does. */
  | { type: 'theme'; theme: PlayerTheme }
  /** `id` numbers the loads, so what the page reports can be matched to the newest one (C9 `loadId`). */
  | ({ type: 'load'; id: number } & LoadRequest)
  | { type: 'recording'; runJson: Record<string, unknown>; lazy: true; params?: ParamJSON[] }
  | { type: 'file'; id: number; path: string; data: ArrayBuffer }
  | { type: 'file'; id: number; path: string; error: string }
  | { type: 'control'; action: 'seek'; step: number; id: number }
  | { type: 'control'; action: PlayerControl; params?: ParamValues }
  | { type: 'control'; action: 'speed'; value: number }
  | { type: 'export' };

const STATUSES: readonly PlayerStatus[] = [
  'loading-runtime',
  'ready',
  'running',
  'paused',
  'completed',
  'failed',
];
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
const PARAM_KINDS: readonly ParamJSON['kind'][] = ['number', 'integer', 'boolean', 'choice'];
const MAX_TEXT = 4000;
const MAX_LOG = 2000;
const MAX_TRACEBACK = 20000;
const MAX_PARAMS = 200;
/** The most steps of a run with changes (the runtime's limit). */
const MAX_CHANGES = 1000;
const MAX_CHANNELS = 256;
const MAX_HEIGHT = 100_000;

/**
 * Validates a message from the player page. Returns null for anything that isn't a well-formed C9 message,
 * which the host then ignores.
 */
export function parsePageMessage(data: unknown): PageMessage | null {
  if (!isObject(data) || data['chaox'] !== PLAYER_PROTOCOL || typeof data['type'] !== 'string')
    return null;
  switch (data['type']) {
    case 'ready':
      return {
        type: 'ready',
        version: text(data['version'], 64) ?? '',
        runtime: runtimeVersions(data['runtime']),
      };
    case 'info':
      return { type: 'info', ...info(data) };
    case 'changed': {
      const change = runChange(data);
      return change ? { type: 'changed', loadId: loadId(data['loadId']), ...change } : null;
    }
    case 'status': {
      const status = data['status'];
      if (!STATUSES.includes(status as PlayerStatus)) return null;
      return {
        type: 'status',
        loadId: loadId(data['loadId']),
        status: status as PlayerStatus,
        step: count(data['step']),
        t: finite(data['t']) ?? 0,
        error:
          data['error'] === undefined || data['error'] === null
            ? null
            : simulationError(data['error']),
        stuck: data['stuck'] === true,
      };
    }
    case 'key':
      return data['key'] === 'Escape' ? { type: 'key', key: 'Escape' } : null;
    case 'runtime': {
      if (data['ready'] === false && isObject(data['error']))
        return { type: 'runtime', ready: false, error: simulationError(data['error']) };
      const versions = runtimeVersions(data['versions']);
      return data['ready'] === true && versions ? { type: 'runtime', ready: true, versions } : null;
    }
    case 'log':
      return {
        type: 'log',
        loadId: loadId(data['loadId']),
        step: count(data['step']),
        t: finite(data['t']) ?? 0,
        level: LOG_LEVELS.includes(data['level'] as LogLevel)
          ? (data['level'] as LogLevel)
          : 'info',
        message: text(data['message'], MAX_LOG) ?? '',
      };
    case 'seeked': {
      const id = loadId(data['id']);
      const step = finite(data['step']);
      const t = finite(data['t']);
      if (id === null) return null;
      if (data['step'] === null && data['t'] === null)
        return { type: 'seeked', id, step: null, t: null };
      if (step === null || step < 0 || !Number.isSafeInteger(step) || t === null) return null;
      return { type: 'seeked', id, step, t };
    }
    case 'resize': {
      const height = finite(data['height']);
      if (height === null || height < 0) return null;
      return { type: 'resize', height: Math.min(Math.ceil(height), MAX_HEIGHT) };
    }
    case 'recording': {
      // Keys the page chose: a map without a prototype, so "__proto__" is only a (refused) path.
      const files = Object.create(null) as Record<string, ArrayBuffer>;
      if (isObject(data['files'])) {
        for (const [path, content] of Object.entries(data['files'])) {
          if (isArrayBuffer(content)) files[path] = content;
        }
      }
      return {
        type: 'recording',
        loadId: loadId(data['loadId']),
        files,
        error:
          data['error'] === undefined || data['error'] === null
            ? null
            : simulationError(data['error']),
      };
    }
    case 'file-request': {
      const id = data['id'];
      const path = data['path'];
      if (!Number.isSafeInteger(id) || typeof path !== 'string' || path.length > 64) return null;
      return { type: 'file-request', id: id as number, path };
    }
    default:
      return null;
  }
}

function info(data: Record<string, unknown>): PlayerInfo {
  const settings = isObject(data['settings']) ? data['settings'] : {};
  const steps = settings['steps'];
  const dt = finite(settings['dt']);
  const recordEvery = settings['record_every'];
  return {
    loadId: loadId(data['loadId']),
    params: Array.isArray(data['params'])
      ? data['params']
          .slice(0, MAX_PARAMS)
          .map(paramJson)
          .filter((p): p is ParamJSON => p !== null)
      : [],
    settings: {
      ...(steps === null || (Number.isSafeInteger(steps) && (steps as number) > 0)
        ? { steps: steps as number | null }
        : {}),
      ...(dt !== null && dt > 0 ? { dt } : {}),
      ...(Number.isSafeInteger(recordEvery) && (recordEvery as number) > 0
        ? { record_every: recordEvery as number }
        : {}),
    },
    seed: count(data['seed']),
    channels: channelIndex(data['channels']),
    values: isObject(data['values']) ? paramValues(data['values']) : null,
    changes: Array.isArray(data['changes'])
      ? data['changes']
          .slice(0, MAX_CHANGES)
          .map(runChange)
          .filter((change): change is RunChange => change !== null)
      : [],
  };
}

function runChange(value: unknown): RunChange | null {
  if (!isObject(value) || !isObject(value['params'])) return null;
  const step = count(value['step']);
  const params = paramValues(value['params']);
  return step > 0 && Object.keys(params).length > 0 ? { step, params } : null;
}

/** A ParamJSON with its known keys only, or null when it isn't one. */
export function paramJson(value: unknown): ParamJSON | null {
  if (!isObject(value)) return null;
  const name = text(value['name'], 64);
  const kind = value['kind'] as ParamJSON['kind'];
  const defaultValue = paramValue(value['default']);
  if (!name || !PARAM_KINDS.includes(kind) || defaultValue === null) return null;
  const param: ParamJSON = { name, kind, default: defaultValue };
  for (const key of ['min', 'max', 'step'] as const) {
    const number = finite(value[key]);
    if (number !== null) param[key] = number;
  }
  if (Array.isArray(value['options'])) {
    param.options = value['options']
      .slice(0, 100)
      .map(paramValue)
      .filter((option): option is ParamValue => option !== null);
  }
  const help = text(value['help'], 2000);
  if (help) param.help = help;
  const unit = text(value['unit'], 100);
  if (unit) param.unit = unit;
  if (value['live'] === true) param.live = true;
  return param;
}

function paramValues(values: Record<string, unknown>): ParamValues {
  const result = Object.create(null) as ParamValues;
  for (const [name, value] of Object.entries(values).slice(0, MAX_PARAMS)) {
    const parsed = paramValue(value);
    if (parsed !== null) result[name] = parsed;
  }
  return result;
}

function paramValue(value: unknown): ParamValue | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.slice(0, 200);
  return null;
}

/** The channel index: each channel's kind, a metric's group and unit, and whether it has measured numbers; nothing else. */
function channelIndex(value: unknown): ChannelIndex {
  const index = isObject(value) ? value : {};
  const items = Object.create(null) as ChannelIndex['items'];
  const source = isObject(index['items']) ? index['items'] : {};
  for (const [name, item] of Object.entries(source).slice(0, MAX_CHANNELS)) {
    if (!isObject(item)) continue;
    const kind = text(item['kind'], 32);
    if (!kind) continue;
    items[name.slice(0, 200)] = {
      kind,
      ...(item['group'] === null || typeof item['group'] === 'string'
        ? { group: text(item['group'], 200) }
        : {}),
      ...(item['unit'] === null || typeof item['unit'] === 'string'
        ? { unit: text(item['unit'], 100) }
        : {}),
      ...(isObject(item['measured']) ? { measured: true } : {}),
    };
  }
  const order = Array.isArray(index['order'])
    ? index['order']
        .filter((name): name is string => typeof name === 'string')
        .slice(0, MAX_CHANNELS)
    : [];
  return { order, items };
}

/** The C1 error JSON, reduced to its fields with bounded sizes. */
export function simulationError(value: unknown): SimulationError {
  const error = isObject(value) ? value : {};
  const line = error['line'];
  const step = error['step'];
  const dataFile = text(error['data_file'], 200);
  return {
    phase: text(error['phase'], 32) ?? 'step',
    message: text(error['message'], MAX_TEXT) ?? 'Unknown error',
    line: Number.isSafeInteger(line) && (line as number) > 0 ? (line as number) : null,
    step: Number.isSafeInteger(step) && (step as number) >= 0 ? (step as number) : null,
    source_line: text(error['source_line'], MAX_TEXT),
    traceback: text(error['traceback'], MAX_TRACEBACK),
    // C16: the data file the simulation reads and doesn't have.
    ...(dataFile ? { data_file: dataFile } : {}),
  };
}

function runtimeVersions(value: unknown): RuntimeVersions | null {
  if (!isObject(value)) return null;
  const chaox = text(value['chaox'], 64);
  if (!chaox) return null;
  return {
    chaox,
    pyodide: text(value['pyodide'], 64) ?? '',
    python: text(value['python'], 64) ?? '',
  };
}

/** A load's id as the page echoes it, or null when it doesn't. */
function loadId(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function count(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : 0;
}
