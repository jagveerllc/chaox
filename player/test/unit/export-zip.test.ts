import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { AbortError, FormatError } from '../../src/errors';
import { crc32 } from '../../src/export/bytes';
import { dosDateTime, exportRecording } from '../../src/export/zip';
import { recordingFromFiles } from '../../src/source';
import type { RecordingSource } from '../../src/types';
import { buildRecording } from '../fixtures/encoder';
import { scenario } from '../fixtures/scenario';

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  size: number;
  date: number;
  time: number;
  mode: number;
  data: Uint8Array;
}

/** Reads a zip the way an unzipper does: from the end record to the central directory, then each local header. */
function readZip(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  const cdSize = view.getUint32(end + 12, true);
  let p = view.getUint32(end + 16, true);
  expect(p + cdSize).toBe(end);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    expect(view.getUint32(p, true)).toBe(0x02014b50);
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const time = view.getUint16(p + 12, true);
    const date = view.getUint16(p + 14, true);
    const crc = view.getUint32(p + 16, true);
    const size = view.getUint32(p + 24, true);
    expect(view.getUint32(p + 20, true)).toBe(size); // stored: compressed size = size
    const nameLength = view.getUint16(p + 28, true);
    const extra = view.getUint16(p + 30, true);
    const comment = view.getUint16(p + 32, true);
    const mode = view.getUint32(p + 38, true) >>> 16;
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLength));
    p += 46 + nameLength + extra + comment;
    // The local header says the same.
    expect(view.getUint32(local, true)).toBe(0x04034b50);
    expect(view.getUint32(local + 14, true)).toBe(crc);
    expect(view.getUint32(local + 22, true)).toBe(size);
    const localName = view.getUint16(local + 26, true);
    const localExtra = view.getUint16(local + 28, true);
    expect(new TextDecoder().decode(bytes.subarray(local + 30, local + 30 + localName))).toBe(name);
    const start = local + 30 + localName + localExtra;
    entries.push({ name, method, flags, crc, size, date, time, mode, data: bytes.subarray(start, start + size) });
  }
  return entries;
}

const files = buildRecording({ ...scenario(25), framesPerChunk: 10, dt: 0.1 });

async function zipOf(source: RecordingSource, options = {}): Promise<Uint8Array> {
  return new Uint8Array(await (await exportRecording(source, options)).arrayBuffer());
}

describe('exportRecording', () => {
  it('writes every C4 file, stored, with CRCs, in the order a reader expects', async () => {
    const blob = await exportRecording(recordingFromFiles(files));
    expect(blob.type).toBe('application/zip');
    const entries = readZip(new Uint8Array(await blob.arrayBuffer()));
    expect(entries.map((e) => e.name)).toEqual([
      'run.json',
      'sim.py',
      'metrics.csv',
      'logs.jsonl',
      'frames/000000.cxf.gz',
      'frames/000001.cxf.gz',
      'frames/000002.cxf.gz',
    ]);
    for (const entry of entries) {
      expect(entry.method).toBe(0); // stored
      expect(entry.flags & 0x0800).toBe(0x0800); // UTF-8 names
      expect(entry.mode).toBe(0o100644);
      // Compared as bytes: toEqual walks a typed array element by element, slowly enough to time out on a busy machine.
      expect(Buffer.from(entry.data).equals(Buffer.from(files[entry.name]!))).toBe(true);
      expect(entry.crc).toBe(nodeCrc32(entry.data));
    }
    // Dated when the run started (2026-11-01T00:00:00Z).
    expect(entries[0]!.date).toBe(dosDateTime('2026-11-01T00:00:00Z').date);
  });

  it('opens with Python zipfile (when python3 is installed)', async (context) => {
    const python = spawnSync('python3', ['--version']);
    if (python.status !== 0) context.skip();
    const dir = mkdtempSync(join(tmpdir(), 'cxp-zip-'));
    try {
      const path = join(dir, 'run.zip');
      writeFileSync(path, await zipOf(recordingFromFiles(files)));
      const script = [
        'import json, sys, zipfile',
        'z = zipfile.ZipFile(sys.argv[1])',
        'assert z.testzip() is None',
        'run = json.loads(z.read("run.json"))',
        'print(json.dumps({"names": z.namelist(), "format": run["format"], "chunks": len(run["frames"]["chunks"])}))',
      ].join('\n');
      const out = spawnSync('python3', ['-I', '-c', script, path], { encoding: 'utf8' });
      expect(out.stderr).toBe('');
      expect(JSON.parse(out.stdout)).toEqual({
        names: Object.keys(files).sort((a, b) => order(a) - order(b) || a.localeCompare(b)),
        format: 'chaox-run/1',
        chunks: 3,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes run.json back from the source's object when the source has no run.json file", async () => {
    const { ['run.json']: manifest, ...rest } = files;
    const runJson = JSON.parse(new TextDecoder().decode(manifest)) as object;
    const entries = readZip(await zipOf(recordingFromFiles(rest, { runJson })));
    expect(entries[0]!.name).toBe('run.json');
    expect(JSON.parse(new TextDecoder().decode(entries[0]!.data))).toEqual(runJson);
  });

  it('adds other files run.json names when the source has them, and goes without them when not', async () => {
    const runJson = {
      ...JSON.parse(new TextDecoder().decode(files['run.json'])),
      llm: { file: 'llm.jsonl', calls: 1 },
    };
    const manifest = new TextEncoder().encode(JSON.stringify(runJson));
    const llm = new TextEncoder().encode('{"i":0}\n');
    const withLlm = readZip(await zipOf(recordingFromFiles({ ...files, 'run.json': manifest, 'llm.jsonl': llm })));
    expect(withLlm.map((e) => e.name)).toContain('llm.jsonl');
    expect(withLlm.find((e) => e.name === 'llm.jsonl')!.data).toEqual(llm);
    const without = readZip(await zipOf(recordingFromFiles({ ...files, 'run.json': manifest })));
    expect(without.map((e) => e.name)).not.toContain('llm.jsonl');
  });

  it('fails, naming the file, when a file run.json lists can not be read', async () => {
    const without = (path: string) =>
      recordingFromFiles(Object.fromEntries(Object.entries(files).filter(([p]) => p !== path)));
    await expect(exportRecording(without('sim.py'))).rejects.toThrow(/could not read sim\.py/);
    await expect(exportRecording(without('frames/000001.cxf.gz'))).rejects.toThrow(/frames\/000001\.cxf\.gz/);
  });

  it('checks the paths in run.json before fetching anything', async () => {
    const runJson = JSON.parse(new TextDecoder().decode(files['run.json']));
    runJson.frames.chunks[1].file = '../../api/me/tokens';
    const fetched: string[] = [];
    const source: RecordingSource = {
      runJson: async () => runJson,
      file: async (path) => {
        fetched.push(path);
        return new ArrayBuffer(1);
      },
    };
    await expect(exportRecording(source)).rejects.toThrow(FormatError);
    expect(fetched).toEqual([]);
    // Nor in the extra files.
    const extra = { ...JSON.parse(new TextDecoder().decode(files['run.json'])), llm: { file: '/etc/passwd' } };
    await expect(exportRecording({ ...source, runJson: async () => extra })).rejects.toThrow(FormatError);
    expect(fetched).toEqual([]);
  });

  it('refuses a manifest that is not chaox-run/1', async () => {
    const source = recordingFromFiles({ ...files, 'run.json': new TextEncoder().encode('{"format":"other/2"}') });
    await expect(exportRecording(source)).rejects.toThrow(FormatError);
  });

  it('reports progress per file and stops when aborted', async () => {
    const progress: number[] = [];
    await zipOf(recordingFromFiles(files), {
      onProgress: (p: { files: number; total: number }) => progress.push(p.files),
    });
    expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7]);

    const controller = new AbortController();
    const fetched: string[] = [];
    const inner = recordingFromFiles(files);
    const source: RecordingSource = {
      runJson: (o) => inner.runJson(o),
      file: async (path, o) => {
        fetched.push(path);
        if (path === 'metrics.csv') controller.abort();
        return inner.file(path, o);
      },
    };
    await expect(exportRecording(source, { signal: controller.signal })).rejects.toThrow(AbortError);
    expect(fetched).toEqual(['run.json', 'sim.py', 'metrics.csv']);
    await expect(exportRecording(inner, { signal: AbortSignal.abort() })).rejects.toThrow(AbortError);
  });
});

function order(name: string): number {
  return ['run.json', 'sim.py', 'metrics.csv', 'logs.jsonl'].indexOf(name) >>> 0;
}

describe('crc32', () => {
  it('matches the standard check value and zlib', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    const data = Uint8Array.from({ length: 10_000 }, (_, i) => (i * 31) & 255);
    expect(crc32(data)).toBe(nodeCrc32(data));
    expect(crc32(new Uint8Array(0))).toBe(0);
  });
});

describe('dosDateTime', () => {
  it('is the UTC date and time in DOS form, or 1980-01-01 without one', () => {
    const { date, time } = dosDateTime('2026-11-02T10:20:31Z');
    expect([(date >> 9) + 1980, (date >> 5) & 15, date & 31]).toEqual([2026, 11, 2]);
    expect([time >> 11, (time >> 5) & 63, (time & 31) * 2]).toEqual([10, 20, 30]);
    expect(dosDateTime(undefined)).toEqual({ date: (1 << 5) | 1, time: 0 });
    expect(dosDateTime('not a date')).toEqual({ date: (1 << 5) | 1, time: 0 });
  });
});
