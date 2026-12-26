/**
 * A small encoder for tests, written from CONTRACTS.md C3 and C4 (independently of the runtime's Python writer):
 * frames with binary arrays pulled out as `$buf` references, CXF chunks, and whole recordings.
 */

import { gzipSync } from 'node:zlib';
import type { ChannelIndex } from '../../src/types';

export interface ArrayInput {
  $array: true;
  dtype: 'f32' | 'i32';
  shape: number[];
  data: Float32Array | Int32Array;
}

export function f32(data: ArrayLike<number>, shape?: number[]): ArrayInput {
  const arr = Float32Array.from(data);
  return { $array: true, dtype: 'f32', shape: shape ?? [arr.length], data: arr };
}

export function i32(data: ArrayLike<number>, shape?: number[]): ArrayInput {
  const arr = Int32Array.from(data);
  return { $array: true, dtype: 'i32', shape: shape ?? [arr.length], data: arr };
}

export interface FrameInput {
  step: number;
  t: number;
  channels: Record<string, Record<string, unknown>>;
  metrics?: [string, number | null][];
  logs?: { step: number; t: number; level: string; message: string }[];
}

function isArrayInput(value: unknown): value is ArrayInput {
  return typeof value === 'object' && value !== null && (value as ArrayInput).$array === true;
}

function bytesOf(a: ArrayInput): Uint8Array {
  // Little-endian, as C3 requires (copied through a DataView so this holds on any host).
  const out = new Uint8Array(a.data.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < a.data.length; i++) {
    if (a.dtype === 'f32') view.setFloat32(i * 4, a.data[i]!, true);
    else view.setInt32(i * 4, a.data[i]!, true);
  }
  return out;
}

/**
 * Encodes one frame (C3): the header JSON object and its buffers, numbered from `firstBuffer`. An array in `stored`
 * is referred to there, as recordings do with arrays that don't change.
 */
export function encodeFrame(
  frame: FrameInput,
  firstBuffer = 0,
  stored = new Map<ArrayInput, number>(),
): { header: Record<string, unknown>; buffers: Uint8Array[] } {
  const buffers: Uint8Array[] = [];
  const channels: Record<string, unknown> = {};
  for (const [name, payload] of Object.entries(frame.channels)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
      if (isArrayInput(value)) {
        let index = stored.get(value);
        if (index === undefined) {
          index = firstBuffer + buffers.length;
          stored.set(value, index);
          buffers.push(bytesOf(value));
        }
        out[key] = { $buf: index, dtype: value.dtype, shape: value.shape };
      } else {
        out[key] = value;
      }
    }
    channels[name] = out;
  }
  const header: Record<string, unknown> = { step: frame.step, t: frame.t, channels };
  if (frame.metrics) header['metrics'] = frame.metrics;
  if (frame.logs) header['logs'] = frame.logs;
  return { header, buffers };
}

/** The buffers of an encoded frame as standalone ArrayBuffers (what the browser runtime transfers). */
export function liveFrame(frame: FrameInput): { header: Record<string, unknown>; buffers: ArrayBuffer[] } {
  const { header, buffers } = encodeFrame(frame);
  return { header, buffers: buffers.map((b) => b.slice().buffer) };
}

/** An uncompressed CXF chunk (C4): "CXF1", uint32 LE header length, header JSON, zero padding to 8, blob. */
export function encodeCxf(frames: FrameInput[]): Uint8Array {
  const headers: Record<string, unknown>[] = [];
  const all: Uint8Array[] = [];
  const stored = new Map<ArrayInput, number>();
  for (const frame of frames) {
    // Recorded frames don't carry metrics and logs (they are in metrics.csv and logs.jsonl).
    const recorded = { step: frame.step, t: frame.t, channels: frame.channels };
    const { header, buffers } = encodeFrame(recorded, all.length, stored);
    headers.push(header);
    all.push(...buffers);
  }
  const entries: { offset: number; length: number }[] = [];
  let offset = 0;
  for (const b of all) {
    entries.push({ offset, length: b.length });
    offset += Math.ceil(b.length / 8) * 8;
  }
  const json = new TextEncoder().encode(JSON.stringify({ frames: headers, buffers: entries }));
  const blobStart = Math.ceil((8 + json.length) / 8) * 8;
  const out = new Uint8Array(blobStart + offset);
  out.set([0x43, 0x58, 0x46, 0x31], 0);
  new DataView(out.buffer).setUint32(4, json.length, true);
  out.set(json, 8);
  all.forEach((b, i) => out.set(b, blobStart + entries[i]!.offset));
  return out;
}

export function gzip(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(gzipSync(bytes));
}

export function encodeChunk(frames: FrameInput[]): Uint8Array {
  return gzip(encodeCxf(frames));
}

function csvField(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export interface RecordingInput {
  frames: FrameInput[];
  channels: ChannelIndex;
  metrics?: { step: number; t: number; name: string; value: number | null }[];
  logs?: { step: number; t: number; level: string; message: string }[];
  params?: Record<string, unknown>;
  status?: string;
  error?: Record<string, unknown> | null;
  dt?: number;
  framesPerChunk?: number;
  /** Extra or replaced run.json fields. */
  runJson?: Record<string, unknown>;
}

/** A whole run directory (C4) as `{path: bytes}`. */
export function buildRecording(input: RecordingInput): Record<string, Uint8Array> {
  const per = input.framesPerChunk ?? 100;
  const files: Record<string, Uint8Array> = {};
  const chunks: Record<string, unknown>[] = [];
  for (let i = 0; i * per < input.frames.length; i++) {
    const frames = input.frames.slice(i * per, (i + 1) * per);
    const file = `frames/${String(i).padStart(6, '0')}.cxf.gz`;
    files[file] = encodeChunk(frames);
    chunks.push({
      file,
      first_step: frames[0]!.step,
      last_step: frames[frames.length - 1]!.step,
      frames: frames.length,
    });
  }
  const metrics = input.metrics ?? [];
  const logs = input.logs ?? [];
  files['metrics.csv'] = new TextEncoder().encode(
    ['step,t,name,value', ...metrics.map((r) => `${r.step},${r.t},${csvField(r.name)},${r.value ?? ''}`)].join('\n') +
      '\n',
  );
  files['logs.jsonl'] = new TextEncoder().encode(
    logs.map((l) => JSON.stringify(l)).join('\n') + (logs.length ? '\n' : ''),
  );
  const last = input.frames[input.frames.length - 1];
  const runJson = {
    format: 'chaox-run/1',
    chaox: '0.3.0',
    python: '3.14.2',
    platform: 'linux',
    packages: { numpy: '2.4.6' },
    filename: 'sim.py',
    code_sha256: '0'.repeat(64),
    params: input.params ?? {},
    seed: 1,
    steps: last?.step ?? 0,
    dt: input.dt ?? 1,
    record_every: 1,
    status: input.status ?? 'completed',
    steps_completed: last?.step ?? 0,
    t: last?.t ?? 0,
    started_at: '2026-11-01T00:00:00Z',
    duration_seconds: 1.5,
    summary: {},
    error: input.error ?? null,
    channels: input.channels,
    frames: { count: input.frames.length, chunks },
    metrics: { file: 'metrics.csv', rows: metrics.length, names: [...new Set(metrics.map((m) => m.name))] },
    logs: { file: 'logs.jsonl', entries: logs.length, truncated: false },
    ...input.runJson,
  };
  files['run.json'] = new TextEncoder().encode(JSON.stringify(runJson, null, 1));
  files['sim.py'] = new TextEncoder().encode('# fixture\n');
  return files;
}

/** A deterministic pseudo-random generator (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
