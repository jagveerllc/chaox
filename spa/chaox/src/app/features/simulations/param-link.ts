/**
 * Parameters in a simulation's link: ?p.<name>=<value>&seed=<n>&steps=<n>&dt=<n> presets the run, so
 * "look what happens at 0.3" is a link. Values are read as the runtime reads `chaox run -p name=value`
 * (`ParamSpec.parse`), and checked against the declared parameters: a name the simulation doesn't declare, or a value
 * its parameter refuses, is left out (the runtime would refuse the whole run).
 */
import type {
  ParamJSON,
  ParamValue,
  ParamValues,
  SimulationDetail,
  SimulationVersionDetail,
} from '@/api/types';

/**
 * Published revisions are positive version numbers. An explicit invalid revision
 * must fail closed, never open a different version or substitute a working draft.
 */
export function requestedVersion(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw);
  return /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(n) ? n : NaN;
}

export function pinnedQuery(query: string, version: number | null): string {
  if (version === null) return query;
  const values = new URLSearchParams(query);
  values.set('version', String(version));
  return values.toString();
}

/** A query key for a parameter: `p.` and its name. */
export const PARAM_PREFIX = 'p.';
/** The largest seed (the runtime's seeds are 32-bit). */
export const MAX_SEED = 2 ** 32 - 1;

/** Values applied on load and any settings or parameters that could not be used. */
export interface LinkPreset {
  params: ParamValues;
  seed: number | null;
  steps?: number;
  dt?: number;
  ignored: string[];
}

/** The query a link carries, as the router gives it (`ActivatedRoute.snapshot.queryParamMap`, URLSearchParams). */
export interface QueryLike {
  keys: readonly string[];
  get(name: string): string | null;
}

/** A value from a link for `param`, or undefined when the parameter would refuse it. */
export function parseParam(param: ParamJSON, raw: string): ParamValue | undefined {
  const text = raw.trim();
  switch (param.kind) {
    case 'boolean': {
      const lowered = text.toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(lowered)) return true;
      if (['false', '0', 'no', 'off'].includes(lowered)) return false;
      return undefined;
    }
    case 'choice':
      return (param.options ?? []).find((option) => String(option) === text);
    case 'integer':
    case 'number': {
      if (text === '') return undefined;
      const value = Number(text);
      if (!Number.isFinite(value)) return undefined;
      if (param.kind === 'integer' && !Number.isInteger(value)) return undefined;
      if (param.min !== undefined && value < param.min) return undefined;
      if (param.max !== undefined && value > param.max) return undefined;
      return value;
    }
    default:
      return undefined;
  }
}

/** A seed from a link: a whole number from 0 to 2^32 - 1, else null. */
export function parseSeed(raw: string | null): number | null {
  if (raw === null || !/^\s*\d+\s*$/.test(raw)) return null;
  const seed = Number(raw);
  return Number.isSafeInteger(seed) && seed <= MAX_SEED ? seed : null;
}

export function isPresetKey(key: string): boolean {
  return key.startsWith(PARAM_PREFIX) || key === 'seed' || key === 'steps' || key === 'dt';
}

export function hasPreset(query: QueryLike): boolean {
  return query.keys.some(isPresetKey);
}

/** Accept positive decimal numbers, including scientific notation, and only safe integers for the step count. */
export function runSetting(raw: unknown, integer: boolean): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  if (typeof raw === 'string' && !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()))
    return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && (!integer || Number.isSafeInteger(value))
    ? value
    : null;
}

/**
 * What a link presets for a simulation with the parameters `schema`: null when it carries nothing. Without a schema
 * (a version saved before parameters were recorded) only the run settings are used.
 */
export function readPreset(query: QueryLike, schema: ParamJSON[] | null): LinkPreset | null {
  if (!hasPreset(query)) return null;
  const byName = new Map((schema ?? []).map((param) => [param.name, param]));
  const params: ParamValues = {};
  const ignored: string[] = [];
  for (const key of query.keys) {
    if (!key.startsWith(PARAM_PREFIX)) continue;
    const param = byName.get(key.slice(PARAM_PREFIX.length));
    const raw = query.get(key);
    const value = param && raw !== null ? parseParam(param, raw) : undefined;
    if (param && value !== undefined) params[param.name] = value;
    else ignored.push(key);
  }
  const rawSeed = query.get('seed');
  const seed = parseSeed(rawSeed);
  if (rawSeed !== null && seed === null) ignored.push('seed');
  const preset: LinkPreset = { params, seed, ignored };
  for (const key of ['steps', 'dt'] as const) {
    const raw = query.get(key);
    if (raw === null) continue;
    const value = runSetting(raw, key === 'steps');
    if (value === null) ignored.push(key);
    else preset[key] = value;
  }
  return preset;
}

/** A value as a link writes it: numbers in JavaScript's shortest exact form, booleans as true and false. */
export function valueParam(value: ParamValue): string {
  return String(value);
}

/**
 * A link's query for `values` (only those that differ from their parameter's default, in the schema's order) and
 * `seed`: `p.rate=0.3&seed=7`. Empty with nothing to say.
 */
export function presetQuery(
  values: ParamValues | null,
  schema: ParamJSON[] | null,
  seed: number | null,
  settings?: { steps?: number | null; dt?: number | null } | null
): string {
  const query = new URLSearchParams();
  for (const param of schema ?? []) {
    const value = values?.[param.name];
    if (value === undefined || value === null || value === param.default) continue;
    query.append(`${PARAM_PREFIX}${param.name}`, valueParam(value));
  }
  if (seed !== null && Number.isInteger(seed)) query.append('seed', String(seed));
  for (const key of ['steps', 'dt'] as const) {
    const value = runSetting(settings?.[key], key === 'steps');
    if (value !== null) query.append(key, String(value));
  }
  return query.toString();
}

/** `base` (an absolute URL or a path) with a preset's query, replacing any query it had. */
export function presetLink(base: string, query: string): string {
  const path = base.split(/[?#]/)[0];
  return query ? `${path}?${query}` : path;
}
