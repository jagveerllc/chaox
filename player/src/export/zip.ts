/**
 * A recording as one file (CONTRACTS.md C17): a store-only zip of the C4 files, in the layout `chaox.read_run` reads
 * once extracted. Files are fetched one at a time through the recording's source; frame chunks are gzip already, so
 * nothing is compressed again.
 */

import { AbortError, FormatError, describe } from '../errors';
import { readRunJson } from '../replay';
import { checkRecordingPath } from '../source';
import type { RecordingSource } from '../types';
import { ByteWriter, crc32 } from './bytes';

export interface ExportRecordingOptions {
  /** Stops the export; it then rejects with an AbortError. */
  signal?: AbortSignal;
  /** Called after each file: how many are in, of how many, and the bytes so far. */
  onProgress?: (progress: { files: number; total: number; bytes: number }) => void;
}

/** Zip without Zip64: at most 65,535 entries and 4 GiB. A recording is at most 1 GB (C2 limits). */
const MAX_ENTRIES = 0xffff;
const MAX_BYTES = 0xffffffff;

/** DOS date and time (UTC fields) of an ISO timestamp, or 1980-01-01 00:00 when there is none. */
export function dosDateTime(iso: unknown): { date: number; time: number } {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  const d = new Date(Number.isFinite(ms) ? ms : Date.UTC(1980, 0, 1));
  const year = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
  return {
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
  };
}

interface Entry {
  name: Uint8Array;
  crc: number;
  size: number;
  offset: number;
}

/** Writes a store-only zip entry by entry; the file data is kept as Blob parts, never copied. */
export class ZipWriter {
  private readonly parts: BlobPart[] = [];
  private readonly entries: Entry[] = [];
  private readonly names = new Set<string>();
  private offset = 0;

  constructor(private readonly stamp = dosDateTime(null)) {}

  get bytes(): number {
    return this.offset;
  }

  add(path: string, data: Uint8Array<ArrayBuffer>): void {
    if (this.names.has(path)) throw new FormatError(`the zip already has ${path}`);
    if (this.entries.length >= MAX_ENTRIES) throw new RangeError(`a zip holds at most ${MAX_ENTRIES} files`);
    const name = new TextEncoder().encode(path);
    const header = new ByteWriter(30 + name.length);
    const crc = crc32(data);
    header
      .u32le(0x04034b50) // local file header
      .u16le(10) // version needed: 1.0 (stored)
      .u16le(0x0800) // flags: UTF-8 names
      .u16le(0) // stored
      .u16le(this.stamp.time)
      .u16le(this.stamp.date)
      .u32le(crc)
      .u32le(data.length)
      .u32le(data.length)
      .u16le(name.length)
      .u16le(0)
      .bytes(name);
    const size = header.length + data.length;
    if (this.offset + size > MAX_BYTES) throw new RangeError('the recording is too large for a zip (4 GiB)');
    this.entries.push({ name, crc, size: data.length, offset: this.offset });
    this.names.add(path);
    this.parts.push(header.finish(), data);
    this.offset += size;
  }

  /** The central directory and its end record; the zip as a Blob. */
  finish(): Blob {
    const central = new ByteWriter(64 * this.entries.length + 22);
    for (const e of this.entries) {
      central
        .u32le(0x02014b50) // central directory header
        .u16le((3 << 8) | 20) // made by: Unix, 2.0 (so the mode below applies)
        .u16le(10)
        .u16le(0x0800)
        .u16le(0)
        .u16le(this.stamp.time)
        .u16le(this.stamp.date)
        .u32le(e.crc)
        .u32le(e.size)
        .u32le(e.size)
        .u16le(e.name.length)
        .u16le(0) // extra
        .u16le(0) // comment
        .u16le(0) // disk
        .u16le(0) // internal attributes
        .u32le((0o100644 << 16) >>> 0) // a regular file, rw-r--r--
        .u32le(e.offset)
        .bytes(e.name);
    }
    const cdSize = central.length;
    if (this.offset + cdSize + 22 > MAX_BYTES) throw new RangeError('the recording is too large for a zip (4 GiB)');
    central
      .u32le(0x06054b50) // end of central directory
      .u16le(0)
      .u16le(0)
      .u16le(this.entries.length)
      .u16le(this.entries.length)
      .u32le(cdSize)
      .u32le(this.offset)
      .u16le(0);
    return new Blob([...this.parts, central.finish()], { type: 'application/zip' });
  }
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AbortError('the export was aborted');
}

function bytesOf(buffer: ArrayBuffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(buffer);
}

/**
 * A recording's files as a store-only zip (C17): run.json, sim.py, metrics, logs and every frame chunk run.json
 * lists, plus other files run.json names (such as `llm.jsonl`) when the source has them. Paths come from run.json,
 * which is untrusted, so each is checked (relative, plain segments) before it is fetched.
 */
export async function exportRecording(source: RecordingSource, options: ExportRecordingOptions = {}): Promise<Blob> {
  const { signal, onProgress } = options;
  checkAborted(signal);
  const runJson = (await source.runJson({ signal })) as Record<string, unknown>;
  checkAborted(signal);
  const info = readRunJson(runJson);

  const required: string[] = ['run.json', 'sim.py'];
  if (info.metricsFile) required.push(info.metricsFile);
  if (info.logsFile) required.push(info.logsFile);
  for (const chunk of info.chunks) required.push(chunk.file);
  // Files that later formats add (C18's llm.jsonl, ...): kept when the source serves them.
  const optional: string[] = [];
  for (const [key, section] of Object.entries(runJson)) {
    if (key === 'metrics' || key === 'logs' || key === 'frames') continue;
    const file = typeof section === 'object' && section !== null ? (section as Record<string, unknown>)['file'] : null;
    if (typeof file === 'string') optional.push(checkRecordingPath(file));
  }
  const paths = [...new Set(required)];
  const extra = [...new Set(optional)].filter((p) => !paths.includes(p));
  const total = paths.length + extra.length;

  const zip = new ZipWriter(dosDateTime(runJson['started_at']));
  let done = 0;
  const progress = (): void => onProgress?.({ files: ++done, total, bytes: zip.bytes });

  for (const path of paths) {
    checkAborted(signal);
    let data: Uint8Array<ArrayBuffer>;
    if (path === 'run.json') {
      try {
        data = bytesOf(await source.file('run.json', { signal }));
      } catch (error) {
        if (signal?.aborted || error instanceof AbortError) throw error;
        // A source that hands run.json over as an object (the player page's `recording` message): write it back.
        data = new TextEncoder().encode(`${JSON.stringify(runJson, null, 2)}\n`);
      }
    } else {
      try {
        data = bytesOf(await source.file(path, { signal }));
      } catch (error) {
        if (signal?.aborted || error instanceof AbortError) throw new AbortError('the export was aborted');
        throw new Error(`could not read ${path}: ${describe(error)}`, { cause: error });
      }
    }
    zip.add(path, data);
    progress();
  }
  for (const path of extra) {
    checkAborted(signal);
    try {
      zip.add(path, bytesOf(await source.file(path, { signal })));
    } catch (error) {
      if (signal?.aborted || error instanceof AbortError) throw new AbortError('the export was aborted');
      // Not served (a file this server doesn't keep): the zip goes without it.
    }
    progress();
  }
  checkAborted(signal);
  return zip.finish();
}
