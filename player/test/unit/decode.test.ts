import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_CHUNK_BYTES, decodeChunk, decodeCxf, decodeFrame, FormatError } from '../../src';
import { MAX_NODES, payloadBytes } from '../../src/decode';
import type { GridPayload, NetworkPayload, PointsPayload, ValuePayload } from '../../src';
import { encodeChunk, encodeCxf, encodeFrame, f32, gzip, i32, liveFrame, type FrameInput } from '../fixtures/encoder';

const points: FrameInput = {
  step: 12,
  t: 1.2,
  channels: {
    flock: {
      kind: 'points',
      xy: f32([0, 0, 1, 2, 3.5, -4], [3, 2]),
      color: f32([0.1, 0.5, 0.9]),
      size: 3,
      palette: 'viridis',
      trail: 5,
      bounds: [0, 0, 100, 100],
    },
    contacts: {
      kind: 'network',
      nodes: 3,
      edges: i32([0, 1, 1, 2], [2, 2]),
      pos: f32([0, 0, 1, 1, 2, 0], [3, 2]),
      color: ['#4c78a8', 'red', 'blue'],
      labels: ['a', 'b', 'c'],
    },
    heat: { kind: 'grid', values: f32([1, 2, 3, 4, 5, 6], [2, 3]), palette: 'magma', vmin: 0, vmax: 1 },
    stats: { kind: 'value', value: { alive: 120, nested: { $buf: 0, dtype: 'f32', shape: [1] } } },
  },
  metrics: [
    ['mean speed', 1.93],
    ['infected', null],
  ],
  logs: [{ step: 12, t: 1.2, level: 'info', message: 'hello' }],
};

function live(frame: FrameInput = points): { header: Record<string, unknown>; buffers: ArrayBuffer[] } {
  return liveFrame(frame);
}

function expectFormatError(fn: () => unknown, message: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(FormatError);
  expect((caught as Error).message).toMatch(message);
}

describe('decodeFrame', () => {
  it('resolves $buf references into little-endian typed arrays with shapes', () => {
    const { header, buffers } = live();
    const frame = decodeFrame(header, buffers);
    expect(frame.step).toBe(12);
    expect(frame.t).toBe(1.2);
    const flock = frame.channels['flock'] as PointsPayload;
    expect(flock.xy.dtype).toBe('f32');
    expect(flock.xy.shape).toEqual([3, 2]);
    expect(Array.from(flock.xy.data)).toEqual([0, 0, 1, 2, 3.5, -4]);
    expect(flock.color).toMatchObject({ dtype: 'f32', shape: [3] });
    expect(flock.trail).toBe(5);
    expect(flock.bounds).toEqual([0, 0, 100, 100]);
    const net = frame.channels['contacts'] as NetworkPayload;
    expect(net.edges.data).toBeInstanceOf(Int32Array);
    expect(Array.from(net.edges.data)).toEqual([0, 1, 1, 2]);
    expect(net.color).toEqual(['#4c78a8', 'red', 'blue']);
    const grid = frame.channels['heat'] as GridPayload;
    expect(grid.values.shape).toEqual([2, 3]);
    expect(Array.from(grid.values.data)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(frame.metrics).toEqual([
      ['mean speed', 1.93],
      ['infected', null],
    ]);
    expect(frame.logs).toEqual([{ step: 12, t: 1.2, level: 'info', message: 'hello' }]);
  });

  it("leaves a value channel's JSON alone, even when it looks like a reference", () => {
    const { header, buffers } = live();
    const stats = decodeFrame(header, buffers).channels['stats'] as ValuePayload;
    expect(stats.value).toEqual({ alive: 120, nested: { $buf: 0, dtype: 'f32', shape: [1] } });
  });

  it('accepts the header as JSON text and buffers as typed-array views', () => {
    const { header, buffers } = encodeFrame(points);
    const frame = decodeFrame(JSON.stringify(header), buffers);
    expect(Array.from((frame.channels['flock'] as PointsPayload).xy.data)).toEqual([0, 0, 1, 2, 3.5, -4]);
  });

  it('copies arrays whose bytes are not 4-byte aligned', () => {
    const { header, buffers } = encodeFrame({
      step: 0,
      t: 0,
      channels: { g: { kind: 'grid', values: f32([1.5, -2], [1, 2]) } },
    });
    const shifted = new Uint8Array(buffers[0]!.length + 1);
    shifted.set(buffers[0]!, 1);
    const frame = decodeFrame(header, [shifted.subarray(1)]);
    expect(Array.from((frame.channels['g'] as GridPayload).values.data)).toEqual([1.5, -2]);
  });

  it('decodes a frame without channels, metrics or logs', () => {
    expect(decodeFrame({ step: 0, t: 0 })).toEqual({ step: 0, t: 0, channels: {} });
  });

  it('keeps payloads of unknown kinds as they are', () => {
    const frame = decodeFrame({ step: 0, t: 0, channels: { x: { kind: 'future', anything: [1, 2] } } });
    expect(frame.channels['x']).toEqual({ kind: 'future', anything: [1, 2] });
  });

  const malformed: [string, () => unknown, RegExp][] = [
    ['a header that is not an object', () => decodeFrame([] as unknown as object), /must be a JSON object/],
    ['invalid JSON text', () => decodeFrame('{"step":'), /not valid JSON/],
    ['a missing step', () => decodeFrame({ t: 0, channels: {} }), /numeric step and t/],
    ['a channel without kind', () => decodeFrame({ step: 0, t: 0, channels: { a: { xy: 1 } } }), /object with a kind/],
    [
      '$buf out of range',
      () => {
        const { header } = live();
        return decodeFrame(header, []);
      },
      /\$buf 0 is out of range \(there are 0 buffers\)/,
    ],
    [
      'a negative $buf',
      () =>
        decodeFrame(
          { step: 0, t: 0, channels: { g: { kind: 'grid', values: { $buf: -1, dtype: 'f32', shape: [1, 1] } } } },
          [new ArrayBuffer(4)],
        ),
      /out of range/,
    ],
    [
      'an unsupported dtype',
      () =>
        decodeFrame(
          { step: 0, t: 0, channels: { g: { kind: 'grid', values: { $buf: 0, dtype: 'f64', shape: [1, 1] } } } },
          [new ArrayBuffer(8)],
        ),
      /unsupported dtype "f64"/,
    ],
    [
      'a truncated buffer',
      () =>
        decodeFrame(
          { step: 0, t: 0, channels: { g: { kind: 'grid', values: { $buf: 0, dtype: 'f32', shape: [2, 2] } } } },
          [new ArrayBuffer(12)],
        ),
      /buffer 0 has 12 bytes, but f32 with shape \[2, 2\] needs 16/,
    ],
    [
      'a bad shape',
      () =>
        decodeFrame(
          { step: 0, t: 0, channels: { g: { kind: 'grid', values: { $buf: 0, dtype: 'f32', shape: [-1] } } } },
          [new ArrayBuffer(4)],
        ),
      /shape must be/,
    ],
    [
      'a buffer that is not binary',
      () => decodeFrame({ step: 0, t: 0 }, ['nope' as unknown as ArrayBuffer]),
      /buffer 0 must be an ArrayBuffer/,
    ],
    [
      'points xy of the wrong shape',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { p: { kind: 'points', xy: f32([1, 2, 3], [3]) } },
        });
        return decodeFrame(header, buffers);
      },
      /xy must have shape \(n, 2\)/,
    ],
    [
      'a color per point of the wrong length',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { p: { kind: 'points', xy: f32([1, 2], [1, 2]), color: f32([1, 2]) } },
        });
        return decodeFrame(header, buffers);
      },
      /color has shape \[2\] but there are 1 items/,
    ],
    [
      'labels of the wrong length',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { p: { kind: 'points', xy: f32([1, 2], [1, 2]), label: ['a', 'b'] } },
        });
        return decodeFrame(header, buffers);
      },
      /label has 2 entries for 1 items/,
    ],
    [
      'text sizes',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { p: { kind: 'points', xy: f32([1, 2], [1, 2]), size: 'big' } },
        });
        return decodeFrame(header, buffers);
      },
      /size must be a number, got text/,
    ],
    [
      'edges that refer to missing nodes',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { n: { kind: 'network', nodes: 2, edges: i32([0, 2], [1, 2]) } },
        });
        return decodeFrame(header, buffers);
      },
      /edge refers to node 2, but there are 2 nodes/,
    ],
    [
      'float edges',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { n: { kind: 'network', nodes: 2, edges: f32([0, 1], [1, 2]) } },
        });
        return decodeFrame(header, buffers);
      },
      /edges must be i32/,
    ],
    [
      'positions for the wrong number of nodes',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { n: { kind: 'network', nodes: 3, edges: i32([0, 1], [1, 2]), pos: f32([0, 0, 1, 1], [2, 2]) } },
        });
        return decodeFrame(header, buffers);
      },
      /pos has 2 positions for 3 nodes/,
    ],
    [
      'an empty grid',
      () => {
        const { header, buffers } = live({ step: 0, t: 0, channels: { g: { kind: 'grid', values: f32([], [0, 3]) } } });
        return decodeFrame(header, buffers);
      },
      /non-empty 2D array/,
    ],
    [
      'inverted bounds',
      () => {
        const { header, buffers } = live({
          step: 0,
          t: 0,
          channels: { p: { kind: 'points', xy: f32([1, 2], [1, 2]), bounds: [10, 0, 0, 10] } },
        });
        return decodeFrame(header, buffers);
      },
      /xmin < xmax/,
    ],
    [
      'a value channel without value',
      () => decodeFrame({ step: 0, t: 0, channels: { v: { kind: 'value' } } }),
      /needs "value"/,
    ],
    [
      'malformed metrics',
      () => decodeFrame({ step: 0, t: 0, metrics: [['a']] }),
      /metrics\[0\] must be \[name, value\]/,
    ],
    ['a text metric value', () => decodeFrame({ step: 0, t: 0, metrics: [['a', '1']] }), /must be a number or null/],
    ['malformed logs', () => decodeFrame({ step: 0, t: 0, logs: [{ step: 0, t: 0 }] }), /needs a message/],
  ];

  it.each(malformed)('rejects %s with a FormatError', (_name, fn, message) => {
    expectFormatError(fn, message);
  });
});

describe('decodeChunk', () => {
  const frames: FrameInput[] = [0, 1, 2].map((k) => ({
    step: k * 10,
    t: k,
    channels: {
      p: { kind: 'points', xy: f32([k, k + 0.5, k + 1, k + 1.5, 7, 8], [3, 2]), color: 'tomato' },
      ...(k === 1 ? { g: { kind: 'grid', values: f32([1, 2, 3], [1, 3]) } } : {}),
    },
  }));

  it('decodes every frame of a gzipped CXF chunk', async () => {
    const decoded = await decodeChunk(encodeChunk(frames).buffer as ArrayBuffer);
    expect(decoded.map((f) => f.step)).toEqual([0, 10, 20]);
    expect(Array.from((decoded[2]!.channels['p'] as PointsPayload).xy.data)).toEqual([2, 2.5, 3, 3.5, 7, 8]);
    expect(Array.from((decoded[1]!.channels['g'] as GridPayload).values.data)).toEqual([1, 2, 3]);
    expect(decoded[0]!.channels['g']).toBeUndefined();
  });

  it('decodes an empty chunk', async () => {
    expect(await decodeChunk(encodeChunk([]))).toEqual([]);
  });

  it('rejects data that is not gzip', async () => {
    await expect(decodeChunk(encodeCxf(frames))).rejects.toThrow(/not gzip data/);
  });

  it('rejects truncated gzip', async () => {
    const gz = encodeChunk(frames);
    await expect(decodeChunk(gz.subarray(0, gz.length - 20))).rejects.toThrow(FormatError);
    await expect(decodeChunk(gz.subarray(0, 10))).rejects.toThrow(/truncated/);
  });

  it('rejects corrupt gzip', async () => {
    const gz = encodeChunk(frames).slice();
    gz.fill(0xaa, 12, 40);
    await expect(decodeChunk(gz)).rejects.toThrow(/could not be decompressed/);
  });

  it('rejects a bad magic', async () => {
    const cxf = encodeCxf(frames);
    cxf.set([0x50, 0x4b, 0x03, 0x04], 0);
    await expect(decodeChunk(gzip(cxf))).rejects.toThrow(/not a CXF chunk \(magic is "PK\?\?", expected "CXF1"\)/);
  });

  it('rejects a chunk shorter than its header', () => {
    expect(() => decodeCxf(new Uint8Array([0x43, 0x58, 0x46]))).toThrow(/too short/);
    const cxf = encodeCxf(frames);
    expect(() => decodeCxf(cxf.subarray(0, 40))).toThrow(/runs past the end of the chunk/);
  });

  it('rejects a blob shorter than its buffers', () => {
    const cxf = encodeCxf(frames);
    expect(() => decodeCxf(cxf.subarray(0, cxf.length - 8))).toThrow(/runs past the end of the blob/);
  });

  function withHeader(header: unknown): Uint8Array {
    const json = new TextEncoder().encode(typeof header === 'string' ? header : JSON.stringify(header));
    const out = new Uint8Array(Math.ceil((8 + json.length) / 8) * 8 + 16);
    out.set([0x43, 0x58, 0x46, 0x31]);
    new DataView(out.buffer).setUint32(4, json.length, true);
    out.set(json, 8);
    return out;
  }

  it('rejects a header that is not JSON, or lacks frames and buffers', () => {
    expect(() => decodeCxf(withHeader('{nope'))).toThrow(/not valid UTF-8 JSON/);
    expect(() => decodeCxf(withHeader({ frames: [] }))).toThrow(/"frames" and "buffers" lists/);
  });

  it('rejects unaligned and out-of-range buffer entries', () => {
    expect(() => decodeCxf(withHeader({ frames: [], buffers: [{ offset: 4, length: 4 }] }))).toThrow(
      /not 8-byte aligned/,
    );
    expect(() => decodeCxf(withHeader({ frames: [], buffers: [{ offset: 8, length: 16 }] }))).toThrow(
      /past the end of the blob/,
    );
    expect(() => decodeCxf(withHeader({ frames: [], buffers: [{ offset: -8, length: 4 }] }))).toThrow(
      /non-negative integer/,
    );
  });

  it('reports which frame is malformed', () => {
    const header = {
      frames: [{ step: 0, t: 0, channels: { g: { kind: 'grid', values: { $buf: 0, dtype: 'f32', shape: [2, 2] } } } }],
      buffers: [{ offset: 0, length: 4 }],
    };
    expect(() => decodeCxf(withHeader(header))).toThrow(/frame 0 channel "g": values: buffer 0 has 4 bytes/);
  });

  it('refuses chunks that decompress beyond the limit', async () => {
    const big = gzip(new Uint8Array(1 << 20));
    await expect(decodeChunk(big, { maxBytes: 1000 })).rejects.toThrow(/more than 1000 bytes/);
  });
});

describe('decodeFrame: labels, limits and names', () => {
  it('accepts one text label for all points (the runtime writes a single label as text)', () => {
    const { header, buffers } = live({
      step: 0,
      t: 0,
      channels: {
        p: { kind: 'points', xy: f32([1, 2, 3, 4], [2, 2]), label: 'agent', color: ['tomato', '#38bdf8'] },
        n: { kind: 'network', nodes: 2, edges: i32([0, 1], [1, 2]), labels: 'node' },
      },
    });
    const frame = decodeFrame(header, buffers);
    expect((frame.channels['p'] as PointsPayload).label).toBe('agent');
    expect((frame.channels['n'] as NetworkPayload).labels).toBe('node');
    expect(() =>
      decodeFrame(
        { step: 0, t: 0, channels: { p: { kind: 'points', xy: { $buf: 0, dtype: 'f32', shape: [1, 2] }, label: 5 } } },
        [new ArrayBuffer(8)],
      ),
    ).toThrow(/label must be a list of text/);
  });

  it('refuses a network with more nodes than the player draws, before allocating anything', () => {
    const header = {
      step: 0,
      t: 0,
      channels: { n: { kind: 'network', nodes: 20_000_000, edges: { $buf: 0, dtype: 'i32', shape: [0, 2] } } },
    };
    // CPU time, not the wall clock, so a busy machine doesn't count.
    const start = process.cpuUsage();
    expect(() => decodeFrame(header, [new ArrayBuffer(0)])).toThrow(
      `20000000 nodes is more than the ${MAX_NODES} the player draws`,
    );
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1000).toBeLessThan(50);
  });

  it('requires per-node attributes to match the number of nodes', () => {
    const net = (extra: Record<string, unknown>) =>
      live({ step: 0, t: 0, channels: { n: { kind: 'network', nodes: 3, edges: i32([0, 1], [1, 2]), ...extra } } });
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ size: f32([1, 2]) }, /size has shape \[2\] but there are 3 items/],
      [{ color: ['red'] }, /color has 1 entries for 3 items/],
      [{ labels: ['a', 'b'] }, /labels has 2 entries for 3 items/],
      [{ pos: f32([0, 0], [1, 2]) }, /pos has 1 positions for 3 nodes/],
    ];
    for (const [extra, message] of cases) {
      const { header, buffers } = net(extra);
      expect(() => decodeFrame(header, buffers)).toThrow(message);
    }
  });

  it('keeps names like "constructor", "toString" and "__proto__" as plain channels and keys', () => {
    const header = JSON.parse(
      '{"step":0,"t":0,"channels":{"constructor":{"kind":"value","value":1},"toString":{"kind":"value","value":2},' +
        '"__proto__":{"kind":"value","value":3,"__proto__":{"polluted":true}}}}',
    );
    const frame = decodeFrame(header);
    expect(Object.keys(frame.channels).sort()).toEqual(['__proto__', 'constructor', 'toString']);
    expect((frame.channels['constructor'] as ValuePayload).value).toBe(1);
    expect((frame.channels['__proto__'] as ValuePayload).value).toBe(3);
    expect(Object.getPrototypeOf(frame.channels)).toBeNull();
    expect(Object.getPrototypeOf(frame.channels['__proto__'])).toBeNull(); // its "__proto__" key is data
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('copies an unaligned buffer once, however many channels refer to it', () => {
    const { header, buffers } = encodeFrame({
      step: 0,
      t: 0,
      channels: { g: { kind: 'grid', values: f32([1, 2], [1, 2]) } },
    });
    const channels = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [`g${i}`, (header['channels'] as Record<string, unknown>)['g']]),
    );
    const shifted = new Uint8Array(buffers[0]!.length + 1);
    shifted.set(buffers[0]!, 1);
    const frame = decodeFrame({ ...header, channels }, [shifted.subarray(1)]);
    const arrays = new Set(Object.values(frame.channels).map((p) => (p as GridPayload).values.data));
    expect(arrays.size).toBe(1);
    expect(Array.from((frame.channels['g7'] as GridPayload).values.data)).toEqual([1, 2]);
  });
});

describe('decodeChunk: buffer entries', () => {
  function cxf(entries: { offset: number; length: number }[], blob: number, frames: unknown[] = []): Uint8Array {
    const json = new TextEncoder().encode(JSON.stringify({ frames, buffers: entries }));
    const start = Math.ceil((8 + json.length) / 8) * 8;
    const out = new Uint8Array(start + blob);
    out.set([0x43, 0x58, 0x46, 0x31]);
    new DataView(out.buffer).setUint32(4, json.length, true);
    out.set(json, 8);
    return out;
  }

  it('refuses overlapping entries, which would multiply a small chunk into a huge copy', async () => {
    expect(() =>
      decodeCxf(
        cxf(
          [
            { offset: 0, length: 16 },
            { offset: 8, length: 8 },
          ],
          16,
        ),
      ),
    ).toThrow(/overlaps another buffer/);
    // The attack from the review: one range repeated; a 1 MB blob asked for 100k times.
    const entries = Array.from({ length: 100_000 }, () => ({ offset: 0, length: 1 << 20 }));
    const gz = gzip(cxf(entries, 1 << 20));
    expect(gz.length).toBeLessThan(200_000);
    const start = performance.now();
    await expect(decodeChunk(gz)).rejects.toThrow(/overlaps another buffer/);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it('accepts entries in any order and empty ones anywhere', () => {
    const frames = decodeCxf(
      cxf(
        [
          { offset: 8, length: 8 },
          { offset: 0, length: 8 },
          { offset: 8, length: 0 },
        ],
        16,
        [{ step: 0, t: 0, channels: { g: { kind: 'grid', values: { $buf: 1, dtype: 'f32', shape: [1, 2] } } } }],
      ),
    );
    expect(frames).toHaveLength(1);
  });

  it('counts the copies against the size limit', () => {
    const bytes = cxf([{ offset: 0, length: 4096 }], 4096);
    expect(() => decodeCxf(bytes, { maxBytes: 1000 })).toThrow(/larger than 1000 bytes/);
    expect(() => decodeCxf(bytes, { maxBytes: bytes.length + 10 })).not.toThrow();
  });

  it('uses a 128 MB default limit', () => {
    expect(DEFAULT_MAX_CHUNK_BYTES).toBe(128 * 1024 * 1024);
  });
});

describe('payloadBytes', () => {
  it('counts text, lists and JSON as well as arrays', () => {
    const xy = { dtype: 'f32' as const, shape: [1000, 2], data: new Float32Array(2000) };
    const bare = payloadBytes({ kind: 'points', xy });
    expect(bare).toBeGreaterThanOrEqual(8000);
    const labels = Array.from({ length: 1000 }, (_, i) => `label number ${i}`);
    const labelled = payloadBytes({ kind: 'points', xy, label: labels });
    expect(labelled - bare).toBeGreaterThan(labels.join('').length * 2);
    const value = payloadBytes({ kind: 'value', value: { text: 'x'.repeat(50_000), list: Array(1000).fill(1) } });
    expect(value).toBeGreaterThan(100_000);
    // Deep values are estimated without recursing forever.
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(payloadBytes({ kind: 'value', value: deep })).toBeGreaterThan(0);
  });
});
