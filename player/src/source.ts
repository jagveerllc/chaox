/** RecordingSource helpers: a recording held in memory (`{path: bytes}`), or one served under a base URL. */

import { AbortError, FormatError, describe } from './errors';
import type { RecordingSource } from './types';

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Checks that a path from a recording stays inside the run directory: relative, `/`-separated, no `.` or `..`
 * segments, plain characters only. run.json is untrusted input, so its file names are checked before use.
 */
export function checkRecordingPath(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 256) {
    throw new FormatError(`invalid recording path ${JSON.stringify(path)}`);
  }
  for (const segment of path.split('/')) {
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
      throw new FormatError(`invalid recording path ${JSON.stringify(path)}`);
    }
  }
  return path;
}

function parseRunJson(bytes: ArrayBuffer): object {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new FormatError(`run.json is not valid JSON: ${describe(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new FormatError('run.json must be a JSON object');
  }
  return parsed;
}

type FileData = ArrayBuffer | ArrayBufferView | string;
type Options = { signal?: AbortSignal };

/**
 * One signal that aborts when any of `signals` does: AbortSignal.any where the browser has it, else a controller
 * wired to each (`dispose` unhooks it once the request is done, so long-lived signals don't collect listeners).
 */
export function anySignal(signals: (AbortSignal | undefined)[]): {
  signal: AbortSignal | undefined;
  dispose: () => void;
} {
  const list = signals.filter((s): s is AbortSignal => !!s);
  if (list.length <= 1) return { signal: list[0], dispose: () => undefined };
  if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any(list), dispose: () => undefined };
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  for (const s of list) {
    if (s.aborted) controller.abort();
    else s.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      for (const s of list) s.removeEventListener('abort', onAbort);
    },
  };
}

function checkSignal(options?: Options): void {
  if (options?.signal?.aborted) throw new AbortError('the read was aborted');
}

function toArrayBuffer(data: FileData): ArrayBuffer {
  if (typeof data === 'string') return new TextEncoder().encode(data).buffer as ArrayBuffer;
  if (ArrayBuffer.isView(data)) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  }
  return data;
}

export interface FilesSourceOptions {
  /** run.json as an object, when it isn't among the files (the C9 `recording` message sends it separately). */
  runJson?: object;
}

/**
 * A recording held in memory, e.g. the `files` of the player page's `recording` message (CONTRACTS.md C9):
 * `{"run.json": ArrayBuffer, "metrics.csv": ..., "frames/000000.cxf.gz": ...}`.
 */
export function recordingFromFiles(
  files: Record<string, FileData> | Map<string, FileData>,
  options: FilesSourceOptions = {},
): RecordingSource {
  const map = files instanceof Map ? files : new Map(Object.entries(files));
  const get = (path: string): ArrayBuffer => {
    const data = map.get(checkRecordingPath(path));
    if (data === undefined) throw new FormatError(`the recording has no ${path}`);
    return toArrayBuffer(data);
  };
  const given = options.runJson;
  return {
    runJson: async (opts?: Options) => {
      checkSignal(opts);
      if (given === undefined) return parseRunJson(get('run.json'));
      if (typeof given !== 'object' || given === null || Array.isArray(given)) {
        throw new FormatError('run.json must be a JSON object');
      }
      return given;
    },
    file: async (path, opts?: Options) => {
      checkSignal(opts);
      return get(path);
    },
  };
}

export interface UrlSourceOptions {
  /** Passed to every fetch (credentials, headers, an AbortSignal...). */
  init?: RequestInit;
  /** A fetch implementation (default: the global fetch). */
  fetch?: typeof fetch;
}

/** A recording served under a base URL: `run.json` is fetched from `<base>/run.json`, and so on. */
export function recordingFromUrl(baseUrl: string | URL, options: UrlSourceOptions = {}): RecordingSource {
  const base = new URL(String(baseUrl), globalThis.location?.href);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const get = async (path: string, opts?: Options): Promise<ArrayBuffer> => {
    const url = new URL(checkRecordingPath(path), base);
    checkSignal(opts);
    // The player's signal (it no longer needs the file) and the caller's own, whichever aborts first.
    const { signal, dispose } = anySignal([opts?.signal, options.init?.signal ?? undefined]);
    // Unhooked only once the body is read, so an abort also stops the transfer of the body.
    try {
      const response = await doFetch(url.href, signal ? { ...options.init, signal } : options.init);
      if (!response.ok) throw new Error(`could not fetch ${path}: HTTP ${response.status}`);
      return await response.arrayBuffer();
    } catch (error) {
      if (opts?.signal?.aborted) throw new AbortError(`fetching ${path} was aborted`);
      if (error instanceof Error && error.message.startsWith('could not fetch')) throw error;
      throw new Error(`could not fetch ${path}: ${describe(error)}`, { cause: error });
    } finally {
      dispose();
    }
  };
  return {
    runJson: async (opts?: Options) => parseRunJson(await get('run.json', opts)),
    file: get,
  };
}
