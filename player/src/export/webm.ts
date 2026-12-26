/**
 * A minimal WebM (Matroska) writer for one video track of VP8 or VP9 frames from WebCodecs: an EBML header, then
 * one Segment with a SeekHead, Info (with the duration), Tracks, a Cluster per keyframe and Cues for seeking.
 *
 * Every size is known when `finish()` assembles the file, so all elements have exact sizes (no "unknown size"
 * live-streaming form) and the Cues let players seek. Frame data is kept as Blob parts, never copied.
 */

import { ByteWriter } from './bytes';

export interface WebmOptions {
  codec: 'V_VP8' | 'V_VP9';
  width: number;
  height: number;
  fps: number;
}

const ID = {
  EBML: 0x1a45dfa3,
  EBMLVersion: 0x4286,
  EBMLReadVersion: 0x42f7,
  EBMLMaxIDLength: 0x42f2,
  EBMLMaxSizeLength: 0x42f3,
  DocType: 0x4282,
  DocTypeVersion: 0x4287,
  DocTypeReadVersion: 0x4285,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Duration: 0x4489,
  MuxingApp: 0x4d80,
  WritingApp: 0x5741,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackUID: 0x73c5,
  TrackType: 0x83,
  FlagLacing: 0x9c,
  CodecID: 0x86,
  DefaultDuration: 0x23e383,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Cluster: 0x1f43b675,
  Timestamp: 0xe7,
  SimpleBlock: 0xa3,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
} as const;

/** Writes an element ID (its marker bits are part of the value). */
function writeId(w: ByteWriter, id: number): void {
  if (id >= 0x1000000) w.u32(id);
  else if (id >= 0x10000) w.u24(id);
  else if (id >= 0x100) w.u16(id);
  else w.u8(id);
}

/** An element size as an EBML variable-length integer: the shortest form, or `width` bytes. */
function writeSize(w: ByteWriter, size: number, width = 0): void {
  let n = 1;
  while (n < 8 && size >= 2 ** (7 * n) - 1) n++;
  if (width > n) n = width;
  // The first byte holds the length marker (a 1 bit after n - 1 zero bits) and the top bits of the value.
  const hi = Math.floor(size / 2 ** (8 * (n - 1)));
  w.u8((1 << (8 - n)) | hi);
  for (let i = n - 2; i >= 0; i--) w.u8(Math.floor(size / 2 ** (8 * i)) & 0xff);
}

/** A complete element from its payload. */
function element(id: number, payload: Uint8Array, sizeWidth = 0): Uint8Array<ArrayBuffer> {
  const w = new ByteWriter(payload.length + 12);
  writeId(w, id);
  writeSize(w, payload.length, sizeWidth);
  w.bytes(payload);
  return w.finish();
}

/** An unsigned integer element: the fewest bytes, or exactly `width`. */
function uint(id: number, value: number, width = 0): Uint8Array<ArrayBuffer> {
  let n = 1;
  while (n < 8 && value >= 2 ** (8 * n)) n++;
  if (width > n) n = width;
  const p = new ByteWriter(n);
  for (let i = n - 1; i >= 0; i--) p.u8(Math.floor(value / 2 ** (8 * i)) & 0xff);
  return element(id, p.finish());
}

function float(id: number, value: number): Uint8Array<ArrayBuffer> {
  return element(id, new ByteWriter(8).f64(value).finish());
}

function text(id: number, value: string): Uint8Array<ArrayBuffer> {
  return element(id, new TextEncoder().encode(value));
}

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const w = new ByteWriter(parts.reduce((n, p) => n + p.length, 0));
  for (const p of parts) w.bytes(p);
  return w.finish();
}

function idBytes(id: number): Uint8Array<ArrayBuffer> {
  const w = new ByteWriter(4);
  writeId(w, id);
  return w.finish();
}

interface Cluster {
  /** Milliseconds. */
  timestamp: number;
  /** Starts with a keyframe (listed in the Cues). */
  key: boolean;
  /** The Timestamp element, then each SimpleBlock's header and data. */
  parts: Uint8Array<ArrayBuffer>[];
  size: number;
}

/** The longest cluster, in milliseconds: block timestamps are 16-bit offsets from their cluster's. */
const MAX_CLUSTER_MS = 30_000;

export class WebmMuxer {
  private readonly clusters: Cluster[] = [];
  private current: Cluster | null = null;
  private end = 0;
  frames = 0;

  constructor(private readonly options: WebmOptions) {}

  /** Adds an encoded frame: `timestamp` and `duration` in microseconds, as WebCodecs gives them. */
  add(data: Uint8Array<ArrayBuffer>, timestamp: number, duration: number, key: boolean): void {
    const ms = Math.round(timestamp / 1000);
    let cluster = this.current;
    if (!cluster || (key && cluster.parts.length > 1) || ms - cluster.timestamp > MAX_CLUSTER_MS) {
      cluster = { timestamp: ms, key, parts: [uint(ID.Timestamp, ms)], size: 0 };
      cluster.size = cluster.parts[0]!.length;
      this.clusters.push(cluster);
      this.current = cluster;
    }
    const relative = ms - cluster.timestamp;
    const head = new ByteWriter(16);
    writeId(head, ID.SimpleBlock);
    writeSize(head, data.length + 4);
    head
      .u8(0x81) // track number 1, as a variable-length integer
      .u16(relative & 0xffff)
      .u8(key ? 0x80 : 0);
    const header = head.finish();
    cluster.parts.push(header, data);
    cluster.size += header.length + data.length;
    this.end = Math.max(this.end, ms + Math.round(duration / 1000));
    this.frames++;
  }

  finish(): Blob {
    const { codec, width, height, fps } = this.options;
    const ebml = element(
      ID.EBML,
      join([
        uint(ID.EBMLVersion, 1),
        uint(ID.EBMLReadVersion, 1),
        uint(ID.EBMLMaxIDLength, 4),
        uint(ID.EBMLMaxSizeLength, 8),
        text(ID.DocType, 'webm'),
        uint(ID.DocTypeVersion, 4),
        uint(ID.DocTypeReadVersion, 2),
      ]),
    );
    const info = element(
      ID.Info,
      join([
        uint(ID.TimestampScale, 1_000_000), // timestamps in milliseconds
        text(ID.MuxingApp, '@chaox/player'),
        text(ID.WritingApp, '@chaox/player'),
        float(ID.Duration, this.end),
      ]),
    );
    const tracks = element(
      ID.Tracks,
      element(
        ID.TrackEntry,
        join([
          uint(ID.TrackNumber, 1),
          uint(ID.TrackUID, 1),
          uint(ID.TrackType, 1), // video
          uint(ID.FlagLacing, 0),
          text(ID.CodecID, codec),
          uint(ID.DefaultDuration, Math.round(1e9 / fps)),
          element(ID.Video, join([uint(ID.PixelWidth, width), uint(ID.PixelHeight, height)])),
        ]),
      ),
    );
    // Positions are relative to the start of the Segment's data. They are written 8 bytes wide, so the SeekHead's
    // size doesn't depend on them and can be counted before they are known.
    const seek = (id: number, position: number): Uint8Array =>
      element(ID.Seek, join([element(ID.SeekID, idBytes(id)), uint(ID.SeekPosition, position, 8)]));
    const seekHead = (info: number, tracks: number, cues: number | null): Uint8Array<ArrayBuffer> =>
      element(
        ID.SeekHead,
        join([seek(ID.Info, info), seek(ID.Tracks, tracks), ...(cues === null ? [] : [seek(ID.Cues, cues)])]),
      );
    const hasCues = this.clusters.some((c) => c.key);
    const infoAt = seekHead(0, 0, hasCues ? 0 : null).length;
    const tracksAt = infoAt + info.length;
    let at = tracksAt + tracks.length;
    const clusterHeads: Uint8Array<ArrayBuffer>[] = [];
    const cuePoints: Uint8Array[] = [];
    for (const cluster of this.clusters) {
      const head = new ByteWriter(12);
      writeId(head, ID.Cluster);
      writeSize(head, cluster.size, 8);
      const bytes = head.finish();
      clusterHeads.push(bytes);
      if (cluster.key) {
        cuePoints.push(
          element(
            ID.CuePoint,
            join([
              uint(ID.CueTime, cluster.timestamp),
              element(ID.CueTrackPositions, join([uint(ID.CueTrack, 1), uint(ID.CueClusterPosition, at, 8)])),
            ]),
          ),
        );
      }
      at += bytes.length + cluster.size;
    }
    const cues = hasCues ? element(ID.Cues, join(cuePoints)) : null;
    const head = seekHead(infoAt, tracksAt, hasCues ? at : null);
    const segment = new ByteWriter(12);
    writeId(segment, ID.Segment);
    writeSize(segment, at + (cues?.length ?? 0), 8);
    const parts: BlobPart[] = [ebml, segment.finish(), head, info, tracks];
    this.clusters.forEach((cluster, i) => parts.push(clusterHeads[i]!, ...cluster.parts));
    if (cues) parts.push(cues);
    return new Blob(parts, { type: 'video/webm' });
  }
}
