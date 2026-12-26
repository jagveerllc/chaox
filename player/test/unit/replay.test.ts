import { describe, expect, it, vi } from 'vitest';
import { AbortError, FormatError, readRunJson, recordingFromFiles } from '../../src';
import type { PointsPayload, RecordingSource } from '../../src';
import { ChunkedRecording } from '../../src/replay';
import { buildRecording, f32, type FrameInput } from '../fixtures/encoder';

const frames: FrameInput[] = Array.from({ length: 25 }, (_, i) => ({
  step: i * 2,
  t: i * 0.2,
  channels: {
    moving: { kind: 'points', xy: f32([i, i], [1, 2]), trail: 3 },
    ...(i === 0 ? { once: { kind: 'points', xy: f32([5, 5], [1, 2]) } } : {}),
    ...(i % 7 === 0 ? { stats: { kind: 'value', value: { i } } } : {}),
  },
}));

function recording(per = 10) {
  return buildRecording({
    frames,
    framesPerChunk: per,
    channels: {
      order: ['moving', 'once', 'stats'],
      items: { moving: { kind: 'points' }, once: { kind: 'points' }, stats: { kind: 'value' } },
    },
    dt: 0.1,
  });
}

/** A source that counts reads per file. */
function counting(files: Record<string, Uint8Array>): RecordingSource & { reads: string[] } {
  const inner = recordingFromFiles(files);
  const reads: string[] = [];
  return {
    reads,
    runJson: () => inner.runJson(),
    file: (path) => {
      reads.push(path);
      return inner.file(path);
    },
  };
}

describe('readRunJson', () => {
  it('reads the channel index, chunks, files and status', async () => {
    const info = readRunJson(await recordingFromFiles(recording()).runJson());
    expect(info.frameCount).toBe(25);
    expect(info.chunks.map((c) => [c.file, c.start, c.frames, c.firstStep, c.lastStep])).toEqual([
      ['frames/000000.cxf.gz', 0, 10, 0, 18],
      ['frames/000001.cxf.gz', 10, 10, 20, 38],
      ['frames/000002.cxf.gz', 20, 5, 40, 48],
    ]);
    expect(info.channels.order).toEqual(['moving', 'once', 'stats']);
    expect(info.metricsFile).toBe('metrics.csv');
    expect(info.logsFile).toBe('logs.jsonl');
    expect(info.status).toBe('completed');
    expect(info.dt).toBe(0.1);
  });

  it('refuses other formats', () => {
    expect(() => readRunJson({})).toThrow(/unsupported recording format undefined/);
    expect(() => readRunJson({ format: 'chaox-run/2' })).toThrow(/unsupported recording format "chaox-run\/2"/);
    expect(readRunJson({ format: 'chaox-run/1.1' }).frameCount).toBe(0);
  });

  it('rejects missing chunks and malformed declared file counts', async () => {
    const raw = await recordingFromFiles(recording()).runJson();
    expect(() => readRunJson({ ...raw, frames: { count: 25, chunks: [] } })).toThrow(/frames.count/);
    expect(() => readRunJson({ ...raw, metrics: { rows: 3 } })).toThrow(/metrics/);
    expect(() => readRunJson({ ...raw, metrics: { file: 'metrics.csv' } })).toThrow(/metrics.rows/);
    expect(() => readRunJson({ ...raw, metrics: { file: 'metrics.csv', rows: 1.5 } })).toThrow(/metrics.rows/);
    expect(() => readRunJson({ ...raw, logs: { file: 'logs.jsonl', entries: -1 } })).toThrow(/logs.entries/);
  });

  it.each([undefined, null, '2', 0.5, -1, Number.MAX_SAFE_INTEGER + 1])(
    'rejects a nonempty metrics file with invalid steps_completed %s',
    (steps_completed) => {
      const metrics = { file: 'metrics.csv', rows: 1 };
      expect(() => readRunJson({ format: 'chaox-run/1', metrics, steps_completed })).toThrow(/steps_completed/);
    },
  );

  it('allows a header-only metrics file without steps_completed', () => {
    const metrics = { file: 'metrics.csv', rows: 0 };
    expect(readRunJson({ format: 'chaox-run/1', metrics }).metricRows).toBe(0);
  });

  it('refuses malformed chunk entries and unsafe file names', () => {
    expect(() => readRunJson({ format: 'chaox-run/1', frames: { chunks: {} } })).toThrow(/must be a list/);
    expect(() => readRunJson({ format: 'chaox-run/1', frames: { chunks: [{ file: 'f' }] } })).toThrow(
      /chunks\[0\] needs/,
    );
    expect(() =>
      readRunJson({
        format: 'chaox-run/1',
        frames: { chunks: [{ file: '../x', first_step: 0, last_step: 0, frames: 1 }] },
      }),
    ).toThrow(FormatError);
    expect(() => readRunJson({ format: 'chaox-run/1', metrics: { file: 'https://evil.test/m.csv' } })).toThrow(
      /invalid recording path/,
    );
  });

  it('tolerates missing optional sections and ignores unknown fields', () => {
    const info = readRunJson({ format: 'chaox-run/1', id: 'abc', resources: { cpu: 1 } });
    expect(info).toMatchObject({ frameCount: 0, metricsFile: null, logsFile: null, status: 'completed', error: null });
    expect(info.channels).toEqual({ order: [], items: {} });
  });

  it('keeps a C1 error', () => {
    const info = readRunJson({
      format: 'chaox-run/1',
      status: 'failed',
      error: { phase: 'step', message: 'ZeroDivisionError', line: 3, step: 5 },
    });
    expect(info.error).toEqual({ phase: 'step', message: 'ZeroDivisionError', line: 3, step: 5 });
  });
});

describe('ChunkedRecording', () => {
  async function open(per = 10, cacheBytes?: number) {
    const source = counting(recording(per));
    const info = readRunJson(await source.runJson());
    return { source, rec: new ChunkedRecording(source, info, { cacheBytes }) };
  }

  it('loads only the chunk a frame needs', async () => {
    const { source, rec } = await open();
    expect(rec.isReady(0)).toBe(false);
    expect(rec.frameInfo(5)).toEqual({ step: 10, t: null, exact: false });
    await rec.ensure(3);
    expect(source.reads).toEqual(['frames/000000.cxf.gz']);
    expect(rec.isReady(9)).toBe(true);
    expect(rec.isReady(10)).toBe(false);
    expect(rec.frameInfo(5)).toEqual({ step: 10, t: 1, exact: true });
  });

  it('carries channel state across chunks (a channel emitted only in the first frame)', async () => {
    const { rec } = await open();
    await rec.ensure(22);
    const once = rec.payload(22, 'once') as PointsPayload;
    expect(Array.from(once.xy.data)).toEqual([5, 5]);
    expect((rec.payload(22, 'stats') as { value: unknown }).value).toEqual({ i: 21 });
    // Trails reach back into the previous chunk.
    const trail = rec.history(21, 'moving', 4) as PointsPayload[];
    expect(trail.map((p) => p.xy.data[0])).toEqual([18, 19, 20, 21]);
  });

  it('reads each chunk once when seeking far ahead, even with concurrent requests', async () => {
    const { source, rec } = await open(5);
    await Promise.all([rec.ensure(24), rec.ensure(12), rec.ensure(23)]);
    expect([...source.reads].sort()).toEqual([
      'frames/000000.cxf.gz',
      'frames/000001.cxf.gz',
      'frames/000002.cxf.gz',
      'frames/000003.cxf.gz',
      'frames/000004.cxf.gz',
    ]);
  });

  it('drops decoded chunks over its budget, keeping their end state', async () => {
    const { source, rec } = await open(5, 1);
    await rec.ensure(24);
    rec.pinned = 4;
    await rec.ensure(24);
    expect(rec.isLoaded(4)).toBe(true);
    expect(rec.isLoaded(0)).toBe(false);
    // Seeking back re-reads just that chunk; seeking to the end again needs nothing before it.
    source.reads.length = 0;
    await rec.ensure(7);
    expect(source.reads).toEqual(['frames/000001.cxf.gz']);
    expect((rec.payload(7, 'once') as PointsPayload).xy.data[0]).toBe(5);
  });

  it('reports a chunk with the wrong number of frames', async () => {
    const files = recording();
    const runJson = JSON.parse(new TextDecoder().decode(files['run.json']));
    runJson.frames.chunks[0].frames = 11;
    runJson.frames.count++; // The manifest agrees with itself, but the downloaded chunk is short.
    files['run.json'] = new TextEncoder().encode(JSON.stringify(runJson));
    const source = recordingFromFiles(files);
    const rec = new ChunkedRecording(source, readRunJson(await source.runJson()));
    await expect(rec.ensure(0)).rejects.toThrow(/frames\/000000.cxf.gz has 10 frames; run.json says 11/);
  });

  it('reports a missing chunk, and can retry', async () => {
    const files = recording();
    const chunk = files['frames/000001.cxf.gz']!;
    delete files['frames/000001.cxf.gz'];
    const source = recordingFromFiles(files);
    const rec = new ChunkedRecording(source, readRunJson(await source.runJson()));
    await expect(rec.ensure(15)).rejects.toThrow(/has no frames\/000001.cxf.gz/);
    expect(rec.isLoaded(0)).toBe(false); // walked past: only its end state is kept
    files['frames/000001.cxf.gz'] = chunk;
    const again = new ChunkedRecording(recordingFromFiles(files), readRunJson(await source.runJson()));
    await again.ensure(15);
    expect(again.isReady(15)).toBe(true);
  });

  it('leaves a chunk that failed alone for a while, unless somebody wants to see it', async () => {
    const files = recording();
    const chunk = files['frames/000001.cxf.gz']!;
    delete files['frames/000001.cxf.gz'];
    const source = recordingFromFiles(files);
    let asked = 0;
    const rec = new ChunkedRecording(
      {
        runJson: () => source.runJson(),
        file: async (path) => {
          if (path !== 'frames/000001.cxf.gz') return source.file(path);
          asked++;
          if (asked > 1) return chunk.slice().buffer;
          throw new Error('503');
        },
      },
      readRunJson(await source.runJson()),
    );
    await rec.ensure(0);
    for (let i = 0; i < 20; i++) {
      rec.prefetch(1);
      await new Promise((resolve) => setTimeout(resolve));
    }
    expect(asked).toBe(1);
    await rec.ensure(15);
    expect(rec.isReady(15)).toBe(true);
    rec.prefetch(99); // there is none
  });

  it('treats a recording without frames as empty', async () => {
    const source = recordingFromFiles(buildRecording({ frames: [], channels: { order: [], items: {} } }));
    const rec = new ChunkedRecording(source, readRunJson(await source.runJson()));
    expect(rec.count).toBe(0);
    await rec.ensure(0);
    expect(rec.frameInfo(0)).toBeNull();
  });
});

describe('ChunkedRecording: memory and aborting', () => {
  const many: FrameInput[] = Array.from({ length: 100 }, (_, i) => ({
    step: i,
    t: i,
    channels: {
      moving: { kind: 'points', xy: f32(Array(2000).fill(i), [1000, 2]) },
      ...(i === 0 ? { once: { kind: 'value', value: 'setup' } } : {}),
    },
  }));
  const files = buildRecording({
    frames: many,
    framesPerChunk: 10,
    channels: { order: ['moving', 'once'], items: { moving: { kind: 'points' }, once: { kind: 'value' } } },
  });

  async function open(cacheBytes?: number, wrap?: (source: RecordingSource) => RecordingSource) {
    const base = counting(files);
    const source = wrap ? wrap(base) : base;
    return { source: base, rec: new ChunkedRecording(source, readRunJson(await base.runJson()), { cacheBytes }) };
  }

  it('seeks to the end holding one decoded chunk at a time, reading forward', async () => {
    const { source, rec } = await open(1); // a cache that keeps only the shown chunk
    rec.pinned = 9;
    await rec.ensure(99);
    expect(rec.stats.maxDecoded).toBeLessThanOrEqual(2);
    expect(rec.stats.decoded).toBe(1); // just the shown chunk
    expect(source.reads).toEqual(Array.from({ length: 10 }, (_, i) => `frames/${String(i).padStart(6, '0')}.cxf.gz`));
    expect([...rec.stats.fetches]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(rec.isLoaded(9)).toBe(true);
    expect(rec.isLoaded(0)).toBe(false);
    expect((rec.payload(99, 'once') as { value: unknown }).value).toBe('setup');
  });

  it('serves two far seeks with one walk, without deadlock or repeated reads', async () => {
    const { source, rec } = await open();
    await Promise.all([rec.ensure(99), rec.ensure(45), rec.ensure(98), rec.ensure(5)]);
    expect([...source.reads].sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => `frames/${String(i).padStart(6, '0')}.cxf.gz`),
    );
    expect(rec.isReady(45) && rec.isReady(99) && rec.isReady(5)).toBe(true);
  });

  it('fetches only a little ahead of what it decodes', async () => {
    let inFlight = 0;
    let most = 0;
    const { rec } = await open(1, (s) => ({
      runJson: () => s.runJson(),
      file: async (path) => {
        inFlight++;
        most = Math.max(most, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight--;
        return s.file(path);
      },
    }));
    await rec.ensure(99);
    expect(most).toBeLessThanOrEqual(3); // the chunk being read plus two ahead
  });

  it('stops fetching and decoding when closed, passing the abort on to the source', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { source, rec } = await open(undefined, (s) => ({
      runJson: () => s.runJson(),
      file: async (path, options) => {
        signals.push(options?.signal);
        await gate;
        return s.file(path);
      },
    }));
    const pending = rec.ensure(99);
    await new Promise((r) => setTimeout(r, 5));
    rec.close();
    release();
    await expect(pending).rejects.toBeInstanceOf(AbortError);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s?.aborted)).toBe(true);
    const reads = source.reads.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(source.reads.length).toBe(reads); // nothing more after closing
    expect(rec.stats.decoded).toBe(0);
    await expect(rec.ensure(0)).rejects.toBeInstanceOf(AbortError);
  });

  it('stops when the signal it was given aborts', async () => {
    const controller = new AbortController();
    const source = recordingFromFiles(files);
    const rec = new ChunkedRecording(source, readRunJson(await source.runJson()), { signal: controller.signal });
    controller.abort();
    expect(rec.closed).toBe(true);
    await expect(rec.ensure(50)).rejects.toBeInstanceOf(AbortError);
  });

  it('rejects every waiter when a chunk on the way fails, and recovers on the next request', async () => {
    const broken = new Map(Object.entries(files));
    broken.delete('frames/000003.cxf.gz');
    const source = recordingFromFiles(broken);
    const rec = new ChunkedRecording(source, readRunJson(await source.runJson()));
    const results = await Promise.allSettled([rec.ensure(99), rec.ensure(60)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    broken.set('frames/000003.cxf.gz', files['frames/000003.cxf.gz']!);
    await rec.ensure(99);
    expect(rec.isReady(99)).toBe(true);
  });
});

describe('ChunkedRecording: stuck sources and shared decodes', () => {
  const frames: FrameInput[] = Array.from({ length: 100 }, (_, i) => ({
    step: i,
    t: i,
    channels: { p: { kind: 'points', xy: f32([i, i], [1, 2]) } },
  }));
  const files = buildRecording({
    frames,
    framesPerChunk: 10,
    channels: { order: ['p'], items: { p: { kind: 'points' } } },
  });

  it('rejects with AbortError when closed while the source never answers', async () => {
    const inner = recordingFromFiles(files);
    const source: RecordingSource = { runJson: () => inner.runJson(), file: () => new Promise<never>(() => undefined) };
    const rec = new ChunkedRecording(source, readRunJson(await inner.runJson()));
    const pending = rec.ensure(55);
    await new Promise((r) => setTimeout(r, 5));
    rec.close();
    await expect(pending).rejects.toBeInstanceOf(AbortError);
  });

  it('decodes a chunk once when a display load arrives while the walker is decoding it', async () => {
    const inner = counting(files);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const requested: string[] = [];
    const source: RecordingSource = {
      runJson: () => inner.runJson(),
      file: async (path, o) => {
        requested.push(path);
        if (path === 'frames/000005.cxf.gz') await gate;
        return inner.file(path, o);
      },
    };
    const rec = new ChunkedRecording(source, readRunJson(await inner.runJson()));
    const far = rec.ensure(99); // walks 0..8, then shows 9
    await vi.waitFor(() => expect(requested).toContain('frames/000005.cxf.gz'));
    await vi.waitFor(() => expect(inner.reads).toContain('frames/000004.cxf.gz'));
    await new Promise((r) => setTimeout(r, 5)); // the walker is now waiting inside its decode of chunk 5
    const near = rec.ensure(55); // shows chunk 5
    release();
    await Promise.all([far, near]);
    expect(requested.filter((r) => r === 'frames/000005.cxf.gz')).toHaveLength(1);
    expect(rec.stats.decodes).toBe(10); // each chunk once
    expect(rec.isLoaded(5) && rec.isLoaded(9)).toBe(true);
    expect(rec.stats.decoded).toBe(2); // the two shown chunks are kept, nothing else
  });
});
