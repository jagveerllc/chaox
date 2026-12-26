/**
 * Replaying a C4 recording: run.json describes the frame chunks; chunks are fetched and decoded only when
 * playback or a seek needs them, and decoded chunks are kept in a bounded cache.
 *
 * A recorded frame only carries the channels emitted since the previous recorded frame, so the state at the start
 * of chunk c is the end state of chunk c - 1. Seeking far ahead therefore reads the chunks in between once (their
 * end states are kept, their frames may be dropped again); seeking back reuses the kept end states.
 */

import type { RunChange } from './changes';
import { checkValues, decodeChunk } from './decode';
import { AbortError, FormatError, untilAborted } from './errors';
import { checkMetricCounts } from './parse';
import { checkRecordingPath } from './source';
import { Segment, type ChannelState } from './store';
import type { ChannelIndex, ChannelPayload, Frame, RecordingSource, RunError } from './types';

export interface ChunkInfo {
  file: string;
  firstStep: number;
  lastStep: number;
  frames: number;
  /** Sequence number (frame index in the recording) of the chunk's first frame. */
  start: number;
}

export interface RunInfo {
  channels: ChannelIndex;
  chunks: ChunkInfo[];
  frameCount: number;
  metricsFile: string | null;
  metricRows?: number;
  logsFile: string | null;
  logEntries?: number;
  logsTruncated: boolean;
  status: string;
  error: RunError | null;
  stepsCompleted: number | null;
  t: number | null;
  dt: number | null;
  /** The values it started with. */
  params: Record<string, unknown>;
  /** What changed while it ran, in step order. */
  changes: RunChange[];
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readIndex(value: unknown): ChannelIndex {
  const raw = obj(value);
  // No prototype: a channel named "constructor" or "__proto__" stays a plain key.
  const items = Object.create(null) as ChannelIndex['items'];
  if (!raw) return { order: [], items };
  for (const [name, info] of Object.entries(obj(raw['items']) ?? {})) {
    const entry = obj(info);
    if (entry && typeof entry['kind'] === 'string') items[name] = { ...entry, kind: entry['kind'] };
  }
  const order = Array.isArray(raw['order']) ? raw['order'].filter((n): n is string => typeof n === 'string') : [];
  return { order, items };
}

function readChanges(raw: unknown): RunChange[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new FormatError('run.json changes must be a list');
  let last = 0;
  return raw.map((entry: unknown, i) => {
    const step = num(obj(entry)?.['step']);
    if (step === null || !Number.isSafeInteger(step) || step <= last)
      throw new FormatError(`run.json changes[${i}] needs a step after the one before it`);
    last = step;
    return { step, params: checkValues(obj(entry)?.['params'], `run.json changes[${i}]`) };
  });
}

/** Reads what the player needs from run.json, checking the parts it relies on. */
export function readRunJson(runJson: object): RunInfo {
  const raw = runJson as Json;
  const format = raw['format'];
  if (typeof format !== 'string' || !/^chaox-run\/1(\.|$)/.test(format)) {
    throw new FormatError(`unsupported recording format ${JSON.stringify(format)} (this player reads chaox-run/1)`);
  }
  const frames = obj(raw['frames']);
  const chunks: ChunkInfo[] = [];
  let start = 0;
  if (frames) {
    if (!Array.isArray(frames['chunks'])) throw new FormatError('run.json frames.chunks must be a list');
    frames['chunks'].forEach((entry: unknown, i: number) => {
      const chunk = obj(entry);
      const count = num(chunk?.['frames']);
      const firstStep = num(chunk?.['first_step']);
      const lastStep = num(chunk?.['last_step']);
      if (
        !chunk ||
        count === null ||
        !Number.isSafeInteger(start + count) ||
        count <= 0 ||
        firstStep === null ||
        !Number.isSafeInteger(firstStep) ||
        firstStep < 0 ||
        lastStep === null ||
        !Number.isSafeInteger(lastStep) ||
        lastStep < firstStep ||
        (i > 0 && firstStep <= chunks[i - 1]!.lastStep)
      ) {
        throw new FormatError(`run.json frames.chunks[${i}] needs file, first_step, last_step and frames`);
      }
      chunks.push({ file: checkRecordingPath(chunk['file']), firstStep, lastStep, frames: count, start });
      start += count;
    });
  }
  if (frames?.['count'] !== undefined && frames['count'] !== start)
    throw new FormatError(`run.json frames.count disagrees with its chunks (${start} frames)`);
  const file = (key: 'metrics' | 'logs', field: 'rows' | 'entries') => {
    const section = obj(raw[key]);
    const path = section?.['file'];
    const count = section?.[field];
    if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0))
      throw new FormatError(`run.json ${key}.${field} must be a non-negative integer`);
    if (count && path == null) throw new FormatError(`run.json ${key} is missing a file`);
    return { file: path == null ? null : checkRecordingPath(path), count };
  };
  const metrics = file('metrics', 'rows');
  const stepsCompleted = num(raw['steps_completed']);
  if (metrics.file !== null) checkMetricCounts(metrics.count, stepsCompleted);
  const logs = file('logs', 'entries');
  const error = obj(raw['error']);
  return {
    channels: readIndex(raw['channels']),
    chunks,
    frameCount: start,
    metricsFile: metrics.file,
    metricRows: metrics.count,
    logsFile: logs.file,
    logEntries: logs.count,
    logsTruncated: obj(raw['logs'])?.['truncated'] === true,
    status: typeof raw['status'] === 'string' ? raw['status'] : 'completed',
    error: error && typeof error['message'] === 'string' ? (error as unknown as RunError) : null,
    stepsCompleted,
    t: num(raw['t']),
    dt: num(raw['dt']),
    params: obj(raw['params']) ?? {},
    changes: readChanges(raw['changes']),
  };
}

export interface RecordingOptions {
  /** Bytes of decoded frames to keep (default 256 MB); the chunk being shown is always kept. */
  cacheBytes?: number;
  /** Called with each chunk's frames when they are decoded. */
  onFrames?: (frames: Frame[]) => void;
  /** Stops all fetching and decoding when aborted. */
  signal?: AbortSignal;
}

/** How many chunks ahead of the one being decoded may be fetched (compressed) at the same time. */
const LOOKAHEAD = 2;
/** How long a chunk that failed isn't fetched ahead again (ms); showing it asks for it at once. */
const RETRY_AFTER = 5000;

/**
 * A recording's frames, by sequence number 0..frameCount-1, loaded chunk by chunk.
 *
 * To show frame i in chunk c, the state at the end of chunk c - 1 must be known. When it isn't, the chunks from
 * the first unknown one up to c are decoded in order, one at a time: each one's end state is kept and its frames
 * are dropped again (unless it is c), so a seek to the end of a long recording holds one decoded chunk at a time.
 * Only the compressed bytes of the next LOOKAHEAD chunks are fetched ahead.
 */
export class ChunkedRecording {
  readonly chunks: ChunkInfo[];
  readonly count: number;
  private readonly segments: (Segment | null)[];
  private readonly ends: (ChannelState | null)[];
  /** Chunks being loaded for display, and who waits for the walker to work out which end states. */
  private readonly loadWork = new Map<number, Promise<void>>();
  private readonly endWaiters = new Map<
    number,
    { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void }
  >();
  private walking = false;
  private walkTarget = -1;
  /** The chunk the walker is decoding, and chunks a display load took over from it. */
  private readonly walkDecoding = new Map<number, Promise<Segment>>();
  private readonly adopted = new Set<number>();
  private readonly raw = new Map<number, Promise<ArrayBuffer>>();
  private readonly cacheBytes: number;
  private readonly abort = new AbortController();
  private used: number[] = [];
  private retryAt = 0;
  /** The chunk the player shows; never evicted. */
  pinned = -1;
  /** For tests and diagnostics: decoded chunks held now and at most, decodes in all, and the fetch order. */
  readonly stats = { decoded: 0, maxDecoded: 0, decodes: 0, fetches: [] as number[] };

  constructor(
    private readonly source: RecordingSource,
    info: RunInfo,
    private readonly options: RecordingOptions = {},
  ) {
    this.chunks = info.chunks;
    this.count = info.frameCount;
    this.segments = info.chunks.map(() => null);
    this.ends = info.chunks.map(() => null);
    this.cacheBytes = options.cacheBytes ?? 256 * 1024 * 1024;
    const outer = options.signal;
    if (outer) {
      if (outer.aborted) this.abort.abort();
      else outer.addEventListener('abort', () => this.abort.abort(), { once: true });
    }
  }

  get first(): number {
    return 0;
  }

  get last(): number {
    return this.count - 1;
  }

  /** Stops fetching and decoding; pending loads reject with an AbortError. */
  close(): void {
    this.abort.abort();
  }

  get closed(): boolean {
    return this.abort.signal.aborted;
  }

  chunkOf(seq: number): number {
    let lo = 0;
    let hi = this.chunks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.chunks[mid]!.start <= seq) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** Only the preceding chunk's index is needed to find a step between chunks. */
  chunkAtStep(step: number): ChunkInfo {
    let lo = 0;
    let hi = this.chunks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.chunks[mid]!.firstStep <= step) lo = mid;
      else hi = mid - 1;
    }
    return this.chunks[lo]!;
  }

  isReady(seq: number): boolean {
    return this.segments[this.chunkOf(seq)] != null;
  }

  isLoaded(chunk: number): boolean {
    return this.segments[chunk] != null;
  }

  /** Step and time of a frame: exact once its chunk is loaded, else estimated from the chunk's step range. */
  frameInfo(seq: number): { step: number; t: number | null; exact: boolean } | null {
    if (seq < 0 || seq >= this.count) return null;
    const c = this.chunkOf(seq);
    const frame = this.segments[c]?.frame(seq);
    if (frame) return { step: frame.step, t: frame.t, exact: true };
    const chunk = this.chunks[c]!;
    const f = chunk.frames > 1 ? (seq - chunk.start) / (chunk.frames - 1) : 0;
    return { step: Math.round(chunk.firstStep + (chunk.lastStep - chunk.firstStep) * f), t: null, exact: false };
  }

  history(seq: number, name: string, k: number): ChannelPayload[] {
    const segment = this.segments[this.chunkOf(seq)];
    return segment ? segment.history(seq, name, k) : [];
  }

  payload(seq: number, name: string): ChannelPayload | undefined {
    return this.segments[this.chunkOf(seq)]?.payload(seq, name);
  }

  /** Channel names known at `seq` (empty until its chunk is loaded). */
  names(seq: number): string[] {
    return this.segments[this.chunkOf(seq)]?.names() ?? [];
  }

  /** Loads what frame `seq` needs: its chunk, after the end states of the chunks before it. */
  async ensure(seq: number): Promise<void> {
    if (this.count === 0) return;
    this.check();
    const c = this.chunkOf(Math.max(0, Math.min(seq, this.count - 1)));
    if (!this.segments[c]) {
      let work = this.loadWork.get(c);
      if (!work) {
        work = this.track(this.loadWork, c, async () => {
          if (c > 0) await this.endOf(c - 1);
          if (this.segments[c]) return;
          // The walker may be decoding this very chunk: take its result rather than decode it a second time.
          const walking = this.walkDecoding.get(c);
          let segment: Segment;
          if (walking) {
            this.adopted.add(c);
            try {
              segment = await walking;
            } finally {
              this.adopted.delete(c);
            }
          } else {
            segment = await this.decode(c);
          }
          this.segments[c] = segment;
          this.ends[c] ??= segment.endState();
        });
      }
      await untilAborted(work, this.abort.signal);
    }
    this.touch(c);
  }

  /** Loads chunk c before it is needed, if there is one. Whoever plays calls this at every frame. */
  prefetch(c: number): void {
    const chunk = this.chunks[c];
    if (!chunk || this.segments[c] || this.loadWork.has(c) || performance.now() < this.retryAt) return;
    this.ensure(chunk.start).catch(() => (this.retryAt = performance.now() + RETRY_AFTER));
  }

  /**
   * Makes the end state of chunk c known. One walker goes forward from the first chunk whose end state isn't
   * known, up to the furthest chunk anyone asked for, settling each chunk's waiters as it passes; two far seeks
   * therefore never decode the same chunks side by side.
   */
  private endOf(c: number): Promise<void> {
    if (this.ends[c]) return Promise.resolve();
    let waiter = this.endWaiters.get(c);
    if (!waiter) {
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      promise.catch(() => undefined);
      waiter = { promise, resolve, reject };
      this.endWaiters.set(c, waiter);
    }
    this.walkTarget = Math.max(this.walkTarget, c);
    if (!this.walking) {
      this.walking = true;
      void this.walk();
    }
    return waiter.promise;
  }

  private async walk(): Promise<void> {
    let k = 0;
    try {
      for (;;) {
        while (k <= this.walkTarget && this.ends[k]) this.settle(k++);
        if (k > this.walkTarget) {
          this.walking = false; // in the same turn as the check, so no request can slip in between
          return;
        }
        // The end state of k - 1 is known: chunk k can be read.
        const loading = this.loadWork.get(k);
        const loaded = this.segments[k];
        if (loading) {
          await loading; // it only waited for k - 1, which is settled
        } else if (loaded) {
          this.ends[k] = loaded.endState();
        } else {
          // Fetch ahead up to the chunk after the furthest end state wanted: that's the one a seek shows.
          const decoding = this.decode(k, this.walkTarget + 1);
          this.walkDecoding.set(k, decoding);
          let segment: Segment;
          try {
            segment = await decoding;
          } finally {
            this.walkDecoding.delete(k);
          }
          this.ends[k] ??= segment.endState();
          // Only its end state is needed, so its frames go, unless a display load took the chunk meanwhile.
          if (!this.adopted.has(k)) this.release();
        }
      }
    } catch (error) {
      this.walking = false;
      this.walkTarget = -1;
      for (const waiter of this.endWaiters.values()) waiter.reject(error);
      this.endWaiters.clear();
    }
  }

  private settle(c: number): void {
    const waiter = this.endWaiters.get(c);
    if (!waiter) return;
    this.endWaiters.delete(c);
    waiter.resolve();
  }

  private track(map: Map<number, Promise<void>>, c: number, run: () => Promise<void>): Promise<void> {
    const work = run();
    map.set(c, work);
    // Not unhandled when nobody awaits it (a prefetch); whoever awaits still sees the error.
    work.catch(() => undefined);
    void work.then(
      () => map.delete(c),
      () => map.delete(c),
    );
    return work;
  }

  /**
   * Decodes chunk c on top of the end state of c - 1 (which must be known). While walking towards `until`, the
   * compressed bytes of the next chunks up to it (at most LOOKAHEAD) are fetched meanwhile.
   */
  private async decode(c: number, until = c): Promise<Segment> {
    const pending = this.rawOf(c);
    for (let k = c + 1; k <= Math.min(this.chunks.length - 1, c + LOOKAHEAD, until); k++) {
      if (!this.segments[k]) this.rawOf(k).catch(() => undefined);
    }
    const bytes = await pending;
    this.raw.delete(c);
    this.check();
    const chunk = this.chunks[c]!;
    const frames = await decodeChunk(bytes);
    this.check();
    if (frames.length !== chunk.frames) {
      throw new FormatError(`${chunk.file} has ${frames.length} frames; run.json says ${chunk.frames}`);
    }
    if (
      frames[0]?.step !== chunk.firstStep ||
      frames.at(-1)?.step !== chunk.lastStep ||
      frames.some((frame, i) => !Number.isSafeInteger(frame.step) || (i > 0 && frame.step <= frames[i - 1]!.step))
    ) {
      throw new FormatError(`${chunk.file} frame steps must increase and match run.json`);
    }
    this.stats.decoded++;
    this.stats.decodes++;
    this.stats.maxDecoded = Math.max(this.stats.maxDecoded, this.stats.decoded);
    this.options.onFrames?.(frames);
    const segment = new Segment(chunk.start, c > 0 ? this.ends[c - 1]! : new Map());
    for (const frame of frames) segment.add(frame);
    return segment;
  }

  /** A decoded chunk that isn't kept. */
  private release(): void {
    this.stats.decoded--;
  }

  /** The compressed bytes of chunk c (fetched once, a few chunks ahead at most). */
  private rawOf(c: number): Promise<ArrayBuffer> {
    let pending = this.raw.get(c);
    if (!pending) {
      this.check();
      this.stats.fetches.push(c);
      // Raced against the signal: a source that never answers must not hold the walker forever.
      pending = untilAborted(this.source.file(this.chunks[c]!.file, { signal: this.abort.signal }), this.abort.signal);
      this.raw.set(c, pending);
      pending.catch(() => this.raw.delete(c));
      // Bytes fetched ahead for a seek that went elsewhere are let go (a pending decode keeps its own reference).
      for (const key of this.raw.keys()) {
        if (this.raw.size <= LOOKAHEAD + 1) break;
        if (key !== c) this.raw.delete(key);
      }
    }
    return pending;
  }

  private check(): void {
    if (this.abort.signal.aborted) throw new AbortError('the recording was closed');
  }

  private touch(c: number): void {
    this.used = this.used.filter((x) => x !== c);
    this.used.push(c);
    let total = 0;
    for (const i of this.used) total += this.segments[i]?.totalBytes ?? 0;
    // Drop least recently used chunks over budget; their end states stay, so seeking back is cheap.
    for (let i = 0; i < this.used.length - 1 && total > this.cacheBytes;) {
      const victim = this.used[i]!;
      if (victim === this.pinned) {
        i++;
        continue;
      }
      total -= this.segments[victim]?.totalBytes ?? 0;
      if (this.segments[victim]) this.release();
      this.segments[victim] = null;
      this.used.splice(i, 1);
    }
  }
}
