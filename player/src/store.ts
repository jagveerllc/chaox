/**
 * What the player keeps: frames (live history or recorded chunks), metric series and log entries.
 *
 * Everything but metrics holds its last value until emitted again (C1), so a frame only carries the channels emitted
 * since the previous one. To draw frame i, a channel's payload is the latest one at or before i;
 * trails need the few before that. Frames are indexed per channel, and frames that drop out of a bounded history
 * leave their payloads behind in a small "base" state, so a channel emitted once at setup is never lost.
 */

import { isNDArray, payloadBytes } from './decode';
import type { ChannelPayload, Frame, LogEntry } from './types';

/** Per channel, the latest payloads (oldest first); the last one is the channel's current value. */
export type ChannelState = Map<string, ChannelPayload[]>;

/** Trails are capped so that points × trail stays under this. */
export const MAX_TRAIL_POINTS = 1_000_000;

/** How many of a channel's payloads to keep for drawing: the current one plus its trail. */
export function keepFor(payload: ChannelPayload): number {
  if (payload.kind !== 'points' || !payload.trail) return 1;
  const n = Math.max(1, payload.xy.shape[0] ?? 1);
  return Math.max(1, Math.min(payload.trail, Math.floor(MAX_TRAIL_POINTS / n))) + 1;
}

function fold(state: ChannelState, name: string, payload: ChannelPayload): void {
  const list = state.get(name) ?? [];
  list.push(payload);
  const keep = keepFor(payload);
  if (list.length > keep) list.splice(0, list.length - keep);
  state.set(name, list);
}

/**
 * `payload` with the arrays that are the same as in the channel's payload `before` it: the outlines of a map, or the
 * edges of a network, are then held once and not once per frame.
 */
function shareArrays<P extends ChannelPayload>(payload: P, before: ChannelPayload): P {
  let out = payload;
  for (const [key, value] of Object.entries(payload)) {
    const earlier: unknown = (before as unknown as Record<string, unknown>)[key];
    if (!isNDArray(value) || !isNDArray(earlier) || value.dtype !== earlier.dtype) continue;
    if (value.shape.length !== earlier.shape.length || value.shape.some((d, i) => d !== earlier.shape[i])) continue;
    const { data } = value;
    let i = 0;
    while (i < data.length && data[i] === earlier.data[i]) i++;
    if (i === data.length) out = { ...out, [key]: earlier };
  }
  return out;
}

/** The last index in a sorted list whose value is <= x, or -1. */
export function lastAtOrBefore(list: ArrayLike<number>, x: number, length = list.length): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]! <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Frames addressed by a sequence number, each channel indexed, with the state from before the first frame. */
export class Segment {
  readonly frames: Frame[] = [];
  readonly bytes: number[] = [];
  /** Sequence number of frames[0]. */
  start: number;
  private occ = new Map<string, number[]>();
  totalBytes = 0;

  constructor(
    start = 0,
    public base: ChannelState = new Map(),
  ) {
    this.start = start;
  }

  get end(): number {
    return this.start + this.frames.length - 1;
  }

  add(frame: Frame): number {
    const seq = this.start + this.frames.length;
    this.frames.push(frame);
    let size = 0;
    for (const [name, payload] of Object.entries(frame.channels)) {
      let list = this.occ.get(name);
      if (!list) this.occ.set(name, (list = []));
      size += payloadBytes(payload, this.payload(seq - 1, name));
      list.push(seq);
    }
    this.bytes.push(size);
    this.totalBytes += size;
    return seq;
  }

  frame(seq: number): Frame | undefined {
    return this.frames[seq - this.start];
  }

  /** Up to `k` payloads of `name` at or before `seq`, oldest first (the last is the current one). */
  history(seq: number, name: string, k: number): ChannelPayload[] {
    const out: ChannelPayload[] = [];
    const list = this.occ.get(name);
    if (list) {
      for (let p = lastAtOrBefore(list, seq); p >= 0 && out.length < k; p--) {
        out.push(this.frames[list[p]! - this.start]!.channels[name]!);
      }
    }
    const base = this.base.get(name);
    if (base) for (let i = base.length - 1; i >= 0 && out.length < k; i--) out.push(base[i]!);
    return out.reverse();
  }

  /** The payload `name` shows at `seq` (its latest at or before). */
  payload(seq: number, name: string): ChannelPayload | undefined {
    const list = this.occ.get(name);
    if (list) {
      const p = lastAtOrBefore(list, seq);
      if (p >= 0) return this.frames[list[p]! - this.start]!.channels[name];
    }
    const base = this.base.get(name);
    return base?.[base.length - 1];
  }

  /** Every channel this segment knows (its frames' and its base's). */
  names(): string[] {
    return [...new Set([...this.base.keys(), ...this.occ.keys()])];
  }

  /** The state after the last frame: what a following segment starts from. */
  endState(): ChannelState {
    const state: ChannelState = new Map([...this.base].map(([name, list]) => [name, [...list]]));
    for (const frame of this.frames) {
      for (const [name, payload] of Object.entries(frame.channels)) fold(state, name, payload);
    }
    return state;
  }

  /** Drops the oldest frame, folding its payloads into the base state. */
  shift(): void {
    const frame = this.frames.shift();
    if (!frame) return;
    this.totalBytes -= this.bytes.shift() ?? 0;
    for (const [name, payload] of Object.entries(frame.channels)) {
      this.occ.get(name)?.shift();
      fold(this.base, name, payload);
    }
    this.start++;
  }
}

export interface HistoryLimits {
  /** Frames kept for scrubbing a live run (default 1000). */
  frames?: number;
  /**
   * About how many bytes of payloads (arrays, text, JSON) to keep for scrubbing (default 256 MB). The newest frame
   * is always kept.
   */
  bytes?: number;
}

/** A live run's frames: the newest is drawn, and a bounded number before it can be scrubbed back to. */
export class LiveHistory extends Segment {
  readonly maxFrames: number;
  readonly maxBytes: number;

  constructor(limits: HistoryLimits = {}) {
    super();
    this.maxFrames = Math.max(1, Math.floor(limits.frames ?? 1000));
    this.maxBytes = Math.max(0, limits.bytes ?? 256 * 1024 * 1024);
  }

  push(frame: Frame): number {
    const channels = Object.create(null) as Frame['channels'];
    for (const [name, payload] of Object.entries(frame.channels)) {
      const before = this.payload(this.end, name);
      channels[name] = before ? shareArrays(payload, before) : payload;
    }
    const seq = this.add({ ...frame, channels });
    while (this.frames.length > 1 && (this.frames.length > this.maxFrames || this.totalBytes > this.maxBytes)) {
      this.shift();
    }
    return seq;
  }
}

/** One metric's values over time, in growable typed arrays. Null values are NaN (drawn as gaps). */
export class Series {
  steps: Float64Array = new Float64Array(64);
  ts: Float64Array = new Float64Array(64);
  values: Float64Array = new Float64Array(64);
  length = 0;
  min = Infinity;
  max = -Infinity;
  /** Bumped on every change, so a chart redraws only when its own series changed. */
  version = 0;

  constructor(readonly name: string) {}

  push(step: number, t: number, value: number | null): void {
    const v = value === null ? NaN : value;
    if (this.length > 0 && this.steps[this.length - 1] === step) {
      // At most one value per metric per step: a later one replaces it.
      const old = this.values[this.length - 1]!;
      this.ts[this.length - 1] = t;
      this.values[this.length - 1] = v;
      if (old === this.min || old === this.max) this.rescan();
    } else {
      if (this.length === this.steps.length) {
        const grow = (a: Float64Array): Float64Array => {
          const b = new Float64Array(a.length * 2);
          b.set(a);
          return b;
        };
        this.steps = grow(this.steps);
        this.ts = grow(this.ts);
        this.values = grow(this.values);
      }
      this.steps[this.length] = step;
      this.ts[this.length] = t;
      this.values[this.length] = v;
      this.length++;
    }
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
    this.version++;
  }

  /** Recomputes min and max (after a replaced value that was one of them). */
  private rescan(): void {
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < this.length; i++) {
      const x = this.values[i]!;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
    this.min = lo;
    this.max = hi;
  }

  /** The index of the last value at or before `step`, or -1. */
  indexAt(step: number): number {
    return lastAtOrBefore(this.steps, step, this.length);
  }
}

export class MetricStore {
  readonly series = new Map<string, Series>();
  /** Bumped on every change, so charts know when to redraw. */
  version = 0;

  add(step: number, t: number, name: string, value: number | null): void {
    let s = this.series.get(name);
    if (!s) this.series.set(name, (s = new Series(name)));
    s.push(step, t, value);
    this.version++;
  }

  get(name: string): Series | undefined {
    return this.series.get(name);
  }

  clear(): void {
    this.series.clear();
    this.version++;
  }
}

/** Log entries in arrival order, capped (the oldest go first). */
export class LogStore {
  entries: LogEntry[] = [];
  dropped = 0;
  version = 0;

  constructor(readonly max = 20_000) {}

  add(entries: LogEntry[]): void {
    if (entries.length === 0) return;
    for (const entry of entries) this.entries.push(entry);
    if (this.entries.length > this.max) {
      const extra = this.entries.length - this.max;
      this.entries.splice(0, extra);
      this.dropped += extra;
    }
    this.version++;
  }

  /** How many entries have `step <= step` (entries arrive in step order). */
  countAt(step: number): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entries[mid]!.step <= step) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  clear(): void {
    this.entries = [];
    this.dropped = 0;
    this.version++;
  }
}
