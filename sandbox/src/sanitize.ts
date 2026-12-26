// Checks for what the worker sends. The worker runs user code, which can replace its message handler and post
// anything, so nothing from it reaches the host (or the Player) without passing through here. The host can
// rely on the shapes below.

import type { Change, Info, LogEntry, Params, RunError } from './protocol';

/** The files of a C4 recording: what export may return and what a lazy replay may ask the host for. */
export const C4_PATH = /^(?:run\.json|sim\.py|metrics\.csv|logs\.jsonl|llm\.jsonl|frames\/[0-9]{6}\.cxf\.gz)$/;
/** Export caps: run.json, sim.py, metrics, logs, model calls and up to 1000 chunks; 512 MB in all. */
export const MAX_EXPORT_FILES = 1005;
export const MAX_EXPORT_BYTES = 512 * 1024 * 1024;
/** Log entries per run that reach the host and the player (chaox's own limit), then one notice. */
export const MAX_LOGS = 10_000;
/** Info messages per run that reach the host: the first, and one per grown channel index (at most 256). */
export const MAX_INFOS = 300;
/** At how many steps of a run something can change (chaox's own limit). */
export const MAX_CHANGES = 1000;

const MAX_LOG_LENGTH = 2000;
const MAX_NAME = 200;
const MAX_TEXT = 2000;
const MAX_PARAMS = 256;
const MAX_OPTIONS = 256;
const MAX_CHANNELS = 256;
/** Measured values of all metrics together (chaox's own limit). */
const MAX_MEASURED = 5_000;
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const PHASES = ['load', 'params', 'setup', 'step', 'done', 'summary', 'limit'];
const PARAM_KINDS = ['number', 'integer', 'boolean', 'choice'];
const CHANNEL_KINDS = ['points', 'network', 'grid', 'shapes', 'bars', 'metric', 'value'];

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length <= max ? value : undefined;
const scalar = (value: unknown): string | number | boolean | undefined =>
  finite(value) || typeof value === 'boolean' ? value : text(value, MAX_TEXT);

const numbers = (value: unknown, count: number): value is number[] =>
  Array.isArray(value) && value.length === count && value.every(finite);

/** A finite number, or 0. */
export function number(value: unknown): number {
  return finite(value) ? value : 0;
}

/** ParamJSON (C1), or null when it isn't one. */
function param(raw: unknown): Json | null {
  if (!isObject(raw)) return null;
  const name = text(raw.name, MAX_NAME);
  const kind = raw.kind as string;
  if (!name || !PARAM_KINDS.includes(kind)) return null;
  const out: Json = { name, kind };
  if (kind === 'choice') {
    if (!Array.isArray(raw.options) || raw.options.length > MAX_OPTIONS) return null;
    const options = raw.options.map(scalar);
    if (options.some((option) => option === undefined)) return null;
    out.options = options;
  }
  const value = scalar(raw.default);
  const fits =
    kind === 'boolean'
      ? typeof value === 'boolean'
      : kind === 'choice'
        ? (out.options as unknown[]).includes(value)
        : finite(value) && (kind === 'number' || Number.isInteger(value));
  if (!fits) return null;
  out.default = value;
  for (const key of ['min', 'max', 'step']) if (finite(raw[key])) out[key] = raw[key];
  for (const key of ['help', 'unit']) if (text(raw[key], MAX_TEXT) !== undefined) out[key] = raw[key];
  if (raw.live === true) out.live = true;
  return out;
}

/** The info the host gets: params (ParamJSON), settings, seed, the channel index and the values. */
export function sanitizeInfo(message: unknown): Info {
  const raw = isObject(message) ? message : {};
  const params = (Array.isArray(raw.params) ? raw.params.slice(0, MAX_PARAMS) : []).map(param).filter(Boolean) as Json[];

  const settings: Json = {};
  const given = isObject(raw.settings) ? raw.settings : {};
  if (given.steps === null || (Number.isInteger(given.steps) && (given.steps as number) >= 1)) settings.steps = given.steps;
  if (finite(given.dt) && given.dt > 0) settings.dt = given.dt;
  if (Number.isInteger(given.record_every) && (given.record_every as number) >= 1) settings.record_every = given.record_every;

  const seed = Number.isInteger(raw.seed) && (raw.seed as number) >= 0 && (raw.seed as number) < 2 ** 32 ? raw.seed : 0;

  const index = isObject(raw.channels) ? raw.channels : {};
  const items = isObject(index.items) ? index.items : {};
  const order: string[] = [];
  const kinds: Record<string, Json> = {};
  let measured = 0;
  for (const name of Array.isArray(index.order) ? index.order : []) {
    if (order.length >= MAX_CHANNELS) break;
    const item = items[name as string];
    if (text(name, MAX_NAME) === undefined || Object.hasOwn(kinds, name as string) || !isObject(item) || !CHANNEL_KINDS.includes(item.kind as string)) {
      continue;
    }
    const out: Json = { kind: item.kind };
    if (item.kind === 'metric') {
      out.group = text(item.group, MAX_NAME) ?? null;
      out.unit = text(item.unit, MAX_NAME) ?? null;
      const { t, values } = isObject(item.measured) ? item.measured : {};
      const count = Array.isArray(t) ? t.length : 0;
      if (count > 0 && measured + count <= MAX_MEASURED && numbers(t, count) && numbers(values, count)) {
        out.measured = { t: [...t], values: [...values] };
        measured += count;
      }
    } else if (item.kind === 'points' || item.kind === 'shapes') {
      const parent = text(item.layer_on, MAX_NAME);
      if (parent && Object.hasOwn(kinds, parent)) {
        const base = kinds[parent]!;
        if (['points', 'network', 'grid', 'shapes'].includes(base.kind as string) && base.layer_on === undefined) {
          out.layer_on = parent;
        }
      }
    }
    order.push(name as string);
    kinds[name as string] = out;
  }

  const values = paramValues(raw.values, params);
  return { params, settings, seed: seed as number, channels: { order, items: kinds }, values };
}

/** The values of declared parameters, and nothing else. */
function paramValues(raw: unknown, params: readonly Json[]): Params {
  const given = isObject(raw) ? raw : {};
  const values: Params = {};
  for (const { name } of params) {
    const value = scalar(given[name as string]);
    if (value !== undefined) values[name as string] = value;
  }
  return values;
}

/** What a frame says has changed: new values of the run's live parameters, or null. */
export function sanitizeChange(frame: { step: number; changed?: unknown }, info: Info | null): Change | null {
  const live = ((info?.params ?? []) as Json[]).filter((spec) => spec.live === true);
  const params = paramValues(frame.changed, live);
  return Object.keys(params).length > 0 ? { step: number(frame.step), params } : null;
}

export function sanitizeLog(entry: unknown): LogEntry {
  const raw = isObject(entry) ? entry : {};
  return {
    step: number(raw.step),
    t: number(raw.t),
    level: LOG_LEVELS.includes(raw.level as string) ? (raw.level as string) : 'info',
    message: String(raw.message ?? '').slice(0, MAX_LOG_LENGTH),
  };
}

/** The C1 error JSON. An export reply's error may also have phase "export": the export itself failed. */
export function sanitizeError(error: unknown, also: readonly string[] = []): RunError {
  const raw = isObject(error) ? error : {};
  const clip = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : null);
  const line = Number.isInteger(raw.line) ? (raw.line as number) : null;
  const step = Number.isInteger(raw.step) ? (raw.step as number) : null;
  const dataFile = text(raw.data_file, MAX_NAME);
  return {
    phase: PHASES.includes(raw.phase as string) || also.includes(raw.phase as string) ? (raw.phase as string) : 'step',
    message: clip(raw.message, 4000) || 'Unknown error',
    line,
    step,
    source_line: clip(raw.source_line, 2000),
    traceback: clip(raw.traceback, 20000) ?? '',
    ...(dataFile !== undefined ? { data_file: dataFile } : {}),
  };
}

/** The files of an export: C4 paths only, ArrayBuffers, within the caps, run.json included. */
export function checkExport(files: unknown): { files: Record<string, ArrayBuffer> } | { error: string } {
  if (!isObject(files)) return { error: 'the export has no files' };
  const entries = Object.entries(files);
  if (entries.length > MAX_EXPORT_FILES) return { error: `the export has more than ${MAX_EXPORT_FILES} files` };
  const out: Record<string, ArrayBuffer> = {};
  let total = 0;
  for (const [path, content] of entries) {
    if (!C4_PATH.test(path) || !(content instanceof ArrayBuffer)) {
      return { error: `the export has a file that isn't part of a recording: ${JSON.stringify(path.slice(0, 100))}` };
    }
    total += content.byteLength;
    if (total > MAX_EXPORT_BYTES) return { error: `the export is larger than ${MAX_EXPORT_BYTES / 1024 / 1024} MB` };
    out[path] = content;
  }
  if (!out['run.json']) return { error: 'the export has no run.json' };
  return { files: out };
}
