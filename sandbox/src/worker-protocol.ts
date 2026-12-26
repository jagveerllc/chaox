// Messages between the player page and its Pyodide worker. Internal to the sandbox; the worker runs
// untrusted Python, so the page treats everything it receives from it as untrusted too.

import type { ControlAction, Info, LiveSettings, LoadId, LogEntry, Params, RunError, RuntimeVersions, StatusUpdate } from './protocol';

export interface LoadRequest {
  source: string;
  params?: Params;
  keep?: Params;
  seed?: number;
  settings?: LiveSettings;
  autoplay: boolean;
  filename: string;
  /** The host's id of the load (the page tags its messages with it; the worker doesn't use it). */
  loadId?: LoadId;
  /** The data files (C16), checked by the page; each worker gets its own copy. */
  files?: Record<string, ArrayBuffer>;
}

export type ToWorker =
  /** Load Pyodide, and the packages `preload` imports (a spare worker warming up for the next run). */
  | { type: 'start'; runtimeUrl: string; preload?: string }
  /** The worker's one run. A worker that has run user code answers `used` and the page uses a new one. */
  | ({ type: 'load'; id: number } & LoadRequest)
  | { type: 'control'; action: Exclude<ControlAction, 'reset' | 'stop'> }
  | { type: 'speed'; value: number }
  /** New values of live parameters, from the next step on. */
  | { type: 'change'; params: Params }
  | { type: 'ack' }
  /** Answered with `pong` as soon as no user code is running. */
  | { type: 'ping' }
  | { type: 'export'; id: number };

export type FromWorker =
  | { type: 'used'; id: number }
  /** User code is about to run here (the load `id`): from now on this worker is used. */
  | { type: 'busy'; id: number }
  | { type: 'warm' }
  | { type: 'pong' }
  | ({ type: 'status' } & StatusUpdate)
  | ({ type: 'info' } & Info)
  | { type: 'frame'; header: Record<string, unknown>; buffers: ArrayBuffer[] }
  | ({ type: 'log' } & LogEntry)
  | { type: 'runtime'; versions: RuntimeVersions; timings: Record<string, number> }
  | { type: 'runtime-error'; message: string }
  | { type: 'recording'; id: number; files: Record<string, ArrayBuffer>; error?: RunError };
