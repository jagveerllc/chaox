import { describe, expect, it } from 'vitest';
import { Mp4Muxer } from '../../src/export/mp4';
import { WebmMuxer } from '../../src/export/webm';

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

const frame = (i: number, size = 50 + ((i * 37) % 200)) =>
  Uint8Array.from({ length: size }, (_, k) => (i * 7 + k) & 255);

// ─── WebM ────────────────────────────────────────────────────────────────────────────────────────────────────

interface Ebml {
  id: number;
  /** Offset of the element's header in the file, and of its data. */
  at: number;
  data: number;
  size: number;
  children?: Ebml[];
}

const MASTERS = new Set([
  0x1a45dfa3, 0x18538067, 0x114d9b74, 0x4dbb, 0x1549a966, 0x1654ae6b, 0xae, 0xe0, 0x1f43b675, 0x1c53bb6b, 0xbb, 0xb7,
]);

/** Reads EBML elements in [start, end): IDs keep their marker bits, sizes don't. */
function readEbml(bytes: Uint8Array, start: number, end: number): Ebml[] {
  const out: Ebml[] = [];
  let p = start;
  while (p < end) {
    const at = p;
    const first = bytes[p]!;
    const idLength = Math.clz32(first) - 23;
    let id = 0;
    for (let i = 0; i < idLength; i++) id = id * 256 + bytes[p + i]!;
    p += idLength;
    const sizeLength = Math.clz32(bytes[p]!) - 23;
    expect(sizeLength).toBeGreaterThanOrEqual(1);
    let size = bytes[p]! & (0xff >> sizeLength);
    for (let i = 1; i < sizeLength; i++) size = size * 256 + bytes[p + i]!;
    p += sizeLength;
    const element: Ebml = { id, at, data: p, size };
    expect(p + size, `element 0x${id.toString(16)} fits its parent`).toBeLessThanOrEqual(end);
    if (MASTERS.has(id)) element.children = readEbml(bytes, p, p + size);
    out.push(element);
    p += size;
  }
  expect(p).toBe(end);
  return out;
}

const uintOf = (bytes: Uint8Array, e: Ebml) => {
  let v = 0;
  for (let i = 0; i < e.size; i++) v = v * 256 + bytes[e.data + i]!;
  return v;
};
const child = (e: Ebml, id: number) => e.children!.find((c) => c.id === id)!;

describe('WebmMuxer', () => {
  async function mux(frames: { key: boolean }[], codec: 'V_VP9' | 'V_VP8' = 'V_VP9') {
    const m = new WebmMuxer({ codec, width: 640, height: 360, fps: 30 });
    const data = frames.map((_, i) => frame(i));
    frames.forEach((f, i) => m.add(data[i]!, Math.round((i * 1e6) / 30), 33333, f.key));
    return { bytes: await bytesOf(m.finish()), data };
  }

  it('writes an EBML header and one Segment of exact size', async () => {
    const { bytes } = await mux([{ key: true }, { key: false }]);
    const top = readEbml(bytes, 0, bytes.length);
    expect(top.map((e) => e.id)).toEqual([0x1a45dfa3, 0x18538067]);
    const docType = child(top[0]!, 0x4282);
    expect(new TextDecoder().decode(bytes.subarray(docType.data, docType.data + docType.size))).toBe('webm');
    const segment = top[1]!;
    expect(segment.data + segment.size).toBe(bytes.length);
    expect(segment.children!.map((e) => e.id)).toEqual([0x114d9b74, 0x1549a966, 0x1654ae6b, 0x1f43b675, 0x1c53bb6b]);
  });

  it('describes the track and the duration', async () => {
    const { bytes } = await mux(
      Array.from({ length: 60 }, (_, i) => ({ key: i % 30 === 0 })),
      'V_VP8',
    );
    const segment = readEbml(bytes, 0, bytes.length)[1]!;
    const info = child(segment, 0x1549a966);
    expect(uintOf(bytes, child(info, 0x2ad7b1))).toBe(1_000_000);
    const duration = child(info, 0x4489);
    expect(new DataView(bytes.buffer, duration.data, 8).getFloat64(0)).toBe(2000); // ms
    const track = child(child(segment, 0x1654ae6b), 0xae);
    const codec = child(track, 0x86);
    expect(new TextDecoder().decode(bytes.subarray(codec.data, codec.data + codec.size))).toBe('V_VP8');
    expect(uintOf(bytes, child(track, 0x83))).toBe(1); // video
    expect(uintOf(bytes, child(track, 0x23e383))).toBe(Math.round(1e9 / 30));
    const video = child(track, 0xe0);
    expect([uintOf(bytes, child(video, 0xb0)), uintOf(bytes, child(video, 0xba))]).toEqual([640, 360]);
  });

  it('starts a cluster at each keyframe and keeps every frame, in order, with its timestamp and key flag', async () => {
    const keys = Array.from({ length: 70 }, (_, i) => ({ key: i % 30 === 0 }));
    const { bytes, data } = await mux(keys);
    const segment = readEbml(bytes, 0, bytes.length)[1]!;
    const clusters = segment.children!.filter((e) => e.id === 0x1f43b675);
    expect(clusters).toHaveLength(3);
    let i = 0;
    for (const cluster of clusters) {
      const base = uintOf(bytes, cluster.children![0]!);
      expect(cluster.children![0]!.id).toBe(0xe7); // Timestamp first
      for (const block of cluster.children!.slice(1)) {
        expect(block.id).toBe(0xa3);
        expect(bytes[block.data]).toBe(0x81); // track 1
        const relative = new DataView(bytes.buffer, block.data + 1, 2).getInt16(0);
        expect(base + relative).toBe(Math.round(Math.round((i * 1e6) / 30) / 1000));
        expect(bytes[block.data + 3]! & 0x80).toBe(i % 30 === 0 ? 0x80 : 0);
        expect(bytes.subarray(block.data + 4, block.data + block.size)).toEqual(data[i]);
        i++;
      }
    }
    expect(i).toBe(70);
  });

  it('points the SeekHead and the Cues at the right elements', async () => {
    const { bytes } = await mux(Array.from({ length: 70 }, (_, i) => ({ key: i % 30 === 0 })));
    const segment = readEbml(bytes, 0, bytes.length)[1]!;
    const at = (position: number) => segment.data + position;
    const byOffset = new Map(segment.children!.map((e) => [e.at, e]));
    for (const seek of child(segment, 0x114d9b74).children!) {
      const idElement = child(seek, 0x53ab);
      let id = 0;
      for (let k = 0; k < idElement.size; k++) id = id * 256 + bytes[idElement.data + k]!;
      expect(byOffset.get(at(uintOf(bytes, child(seek, 0x53ac))))?.id).toBe(id);
    }
    const clusters = segment.children!.filter((e) => e.id === 0x1f43b675);
    const cues = child(segment, 0x1c53bb6b).children!;
    expect(cues).toHaveLength(clusters.length);
    cues.forEach((cue, k) => {
      const position = uintOf(bytes, child(child(cue, 0xb7), 0xf1));
      expect(at(position)).toBe(clusters[k]!.at);
      expect(uintOf(bytes, child(cue, 0xb3))).toBe(uintOf(bytes, clusters[k]!.children![0]!));
    });
  });

  it('splits clusters before block timestamps would overflow, and leaves Cues out when no cluster starts with a keyframe', async () => {
    const m = new WebmMuxer({ codec: 'V_VP9', width: 64, height: 64, fps: 1 });
    for (let i = 0; i < 40; i++) m.add(frame(i), i * 1e6, 1e6, false);
    const bytes = await bytesOf(m.finish());
    const segment = readEbml(bytes, 0, bytes.length)[1]!;
    const clusters = segment.children!.filter((e) => e.id === 0x1f43b675);
    expect(clusters.length).toBe(2); // 40 s of frames: one cluster can span 30 s
    expect(segment.children!.some((e) => e.id === 0x1c53bb6b)).toBe(false);
    expect(child(segment, 0x114d9b74).children).toHaveLength(2); // Info and Tracks only
  });
});

// ─── MP4 ─────────────────────────────────────────────────────────────────────────────────────────────────────

interface Box {
  type: string;
  at: number;
  data: number;
  end: number;
  children?: Box[];
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'dinf', 'edts']);

function readBoxes(bytes: Uint8Array, start: number, end: number): Box[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const out: Box[] = [];
  let p = start;
  while (p < end) {
    const size = view.getUint32(p);
    const type = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
    expect(size, `${type} has a size`).toBeGreaterThanOrEqual(8);
    expect(p + size, `${type} fits its parent`).toBeLessThanOrEqual(end);
    const box: Box = { type, at: p, data: p + 8, end: p + size };
    if (CONTAINERS.has(type)) box.children = readBoxes(bytes, p + 8, p + size);
    out.push(box);
    p += size;
  }
  expect(p).toBe(end);
  return out;
}

function find(boxes: Box[], path: string): Box {
  let list = boxes;
  let found: Box | undefined;
  for (const type of path.split('/')) {
    found = list.find((b) => b.type === type);
    if (!found) throw new Error(`no ${type} in ${path}`);
    list = found.children ?? [];
  }
  return found!;
}

/** The uint32 fields of a full box after version/flags. */
function fields(bytes: Uint8Array, box: Box): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const out: number[] = [];
  for (let p = box.data + 4; p + 4 <= box.end; p += 4) out.push(view.getUint32(p));
  return out;
}

describe('Mp4Muxer', () => {
  const avcC = Uint8Array.from([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 2, 0x68, 0xee]);

  async function mux(samples: { pts: number; key: boolean }[], fps = 30) {
    const m = new Mp4Muxer({ width: 1280, height: 720, fps });
    m.setDescription(avcC);
    const data = samples.map((_, i) => frame(i));
    samples.forEach((s, i) => m.add(data[i]!, s.pts, s.key));
    const bytes = await bytesOf(m.finish());
    return { bytes, data, boxes: readBoxes(bytes, 0, bytes.length) };
  }

  const inOrder = (n: number, keyEvery = 60) =>
    Array.from({ length: n }, (_, i) => ({ pts: Math.round((i * 1e6) / 30), key: i % keyEvery === 0 }));

  it('writes ftyp, then moov, then mdat (fast start)', async () => {
    const { boxes } = await mux(inOrder(10));
    expect(boxes.map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat']);
  });

  it('points each chunk offset at its sample in mdat, with the sizes in stsz', async () => {
    const { bytes, boxes, data } = await mux(inOrder(130));
    const stbl = 'moov/trak/mdia/minf/stbl';
    const sizes = fields(bytes, find(boxes, `${stbl}/stsz`));
    expect(sizes.slice(0, 2)).toEqual([0, 130]);
    const offsets = fields(bytes, find(boxes, `${stbl}/stco`));
    expect(offsets[0]).toBe(130);
    const mdat = find(boxes, 'mdat');
    data.forEach((d, i) => {
      expect(sizes[2 + i]).toBe(d.length);
      const at = offsets[1 + i]!;
      expect(at).toBeGreaterThanOrEqual(mdat.data);
      expect(bytes.subarray(at, at + d.length)).toEqual(d);
    });
    expect(offsets[130]! + data[129]!.length).toBe(mdat.end);
    expect(fields(bytes, find(boxes, `${stbl}/stsc`))).toEqual([1, 1, 1, 1]);
  });

  it('records the frame rate, the duration, the keyframes and the H.264 configuration', async () => {
    const { bytes, boxes } = await mux(inOrder(130));
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const mdhd = find(boxes, 'moov/trak/mdia/mdhd');
    expect([view.getUint32(mdhd.data + 12), view.getUint32(mdhd.data + 16)]).toEqual([30_000, 130_000]);
    const mvhd = find(boxes, 'moov/mvhd');
    expect([view.getUint32(mvhd.data + 12), view.getUint32(mvhd.data + 16)]).toEqual([1000, Math.round(130_000 / 30)]);
    const stbl = 'moov/trak/mdia/minf/stbl';
    expect(fields(bytes, find(boxes, `${stbl}/stts`))).toEqual([1, 130, 1000]);
    expect(fields(bytes, find(boxes, `${stbl}/stss`))).toEqual([3, 1, 61, 121]);
    expect(() => find(boxes, `${stbl}/ctts`)).toThrow(); // in order: no composition offsets
    const stsd = find(boxes, `${stbl}/stsd`);
    const entry = stsd.data + 8;
    expect(String.fromCharCode(...bytes.subarray(entry + 4, entry + 8))).toBe('avc1');
    expect([view.getUint16(entry + 8 + 24), view.getUint16(entry + 8 + 26)]).toEqual([1280, 720]);
    const avcCAt = entry + 8 + 78;
    expect(String.fromCharCode(...bytes.subarray(avcCAt + 4, avcCAt + 8))).toBe('avcC');
    expect(bytes.subarray(avcCAt + 8, avcCAt + 8 + avcC.length)).toEqual(avcC);
    const tkhd = find(boxes, 'moov/trak/tkhd');
    expect([view.getUint32(tkhd.end - 8) / 65536, view.getUint32(tkhd.end - 4) / 65536]).toEqual([1280, 720]);
  });

  it('leaves stss out when every frame is a keyframe', async () => {
    const { boxes } = await mux(inOrder(5, 1));
    expect(() => find(boxes, 'moov/trak/mdia/minf/stbl/stss')).toThrow();
  });

  it('writes composition offsets and an edit list when frames come out of display order', async () => {
    // I P B B: decode order 0, 3, 1, 2 (in frames of 1/30 s).
    const pts = [0, 3, 1, 2, 6, 4, 5].map((k) => Math.round((k * 1e6) / 30));
    const { bytes, boxes } = await mux(pts.map((p, i) => ({ pts: p, key: i === 0 })));
    const offsets = fields(bytes, find(boxes, 'moov/trak/mdia/minf/stbl/ctts'));
    expect(offsets[0]).toBe(7);
    // offset_i = pts_i - dts_i + shift, with dts_i = i frames; the most negative offset (-1 frame) sets the shift.
    const expected = [0, 3, 1, 2, 6, 4, 5].map((k, i) => (k - i) * 1000 + 1000);
    expect(offsets.filter((_, i) => i > 0 && i % 2 === 0)).toEqual(expected);
    const elst = find(boxes, 'moov/trak/edts/elst');
    expect(fields(bytes, elst).slice(0, 3)).toEqual([1, Math.round(7000 / 30), 1000]);
  });

  it('needs the decoder configuration', async () => {
    const m = new Mp4Muxer({ width: 64, height: 64, fps: 30 });
    m.add(frame(0), 0, true);
    expect(() => m.finish()).toThrow(/avcC/);
  });
});
