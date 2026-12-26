/**
 * A minimal MP4 (ISO BMFF) writer for one H.264 video track from WebCodecs (`avc: {format: 'avc'}`, whose decoder
 * config description is the avcC record). The file is `ftyp`, `moov`, `mdat` ("fast start": players can begin
 * before the whole file is read), one sample per chunk, a constant frame rate. Composition offsets (`ctts`) and an
 * edit list are written only if the encoder reorders frames. Frame data is kept as Blob parts, never copied.
 */

import { ByteWriter } from './bytes';

export interface Mp4Options {
  width: number;
  height: number;
  fps: number;
}

interface Sample {
  size: number;
  /** Presentation time in media ticks. */
  pts: number;
  key: boolean;
}

/** A box writer: `open()` reserves the size, `close()` fills it in. */
class Boxes extends ByteWriter {
  private readonly stack: number[] = [];

  open(type: string, version?: number, flags = 0): this {
    this.stack.push(this.length);
    this.u32(0).ascii(type);
    if (version !== undefined) this.u8(version).u24(flags);
    return this;
  }

  close(): this {
    const start = this.stack.pop()!;
    this.setU32(start, this.length - start);
    return this;
  }

  /** The unity transformation matrix (tkhd, mvhd). */
  matrix(): this {
    for (const v of [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000]) this.u32(v);
    return this;
  }
}

const MAX_U32 = 0xffffffff;

export class Mp4Muxer {
  private readonly samples: Sample[] = [];
  private readonly data: Uint8Array<ArrayBuffer>[] = [];
  private bytes = 0;
  private description: Uint8Array | null = null;
  /** Media ticks per second: a frame is exactly 1000 ticks. */
  private readonly timescale: number;

  constructor(private readonly options: Mp4Options) {
    this.timescale = Math.round(options.fps) * 1000;
  }

  get frames(): number {
    return this.samples.length;
  }

  /** The avcC record (the encoder's `decoderConfig.description`). */
  setDescription(description: Uint8Array): void {
    this.description = description.slice();
  }

  /** Adds an encoded frame, in decode order; `timestamp` in microseconds, as WebCodecs gives it. */
  add(data: Uint8Array<ArrayBuffer>, timestamp: number, key: boolean): void {
    if (this.bytes + data.length > MAX_U32 - 1024 * 1024)
      throw new RangeError('the video is too large for MP4 (4 GiB)');
    this.samples.push({ size: data.length, pts: Math.round((timestamp * this.timescale) / 1e6), key });
    this.data.push(data);
    this.bytes += data.length;
  }

  finish(): Blob {
    if (!this.description) throw new Error('the H.264 encoder gave no decoder configuration (avcC)');
    const { width, height } = this.options;
    const n = this.samples.length;
    const tick = 1000; // one frame
    // Decode times are one frame apart; composition offsets say when each frame shows.
    const offsets = this.samples.map((s, i) => s.pts - i * tick);
    const shift = Math.max(0, -Math.min(0, ...offsets));
    const reordered = offsets.some((o) => o !== 0);
    const mediaDuration = n * tick;
    const movieDuration = Math.round((mediaDuration / this.timescale) * 1000); // mvhd and tkhd: milliseconds

    const ftyp = new Boxes(32);
    ftyp.open('ftyp').ascii('isom').u32(0x200);
    for (const brand of ['isom', 'iso2', 'avc1', 'mp41']) ftyp.ascii(brand);
    ftyp.close();
    const head = ftyp.finish();

    // moov's size doesn't depend on the chunk offsets (stco entries are 4 bytes each), so it is written twice:
    // once to learn its size, then with the offsets of the samples in the mdat after it.
    const moov = (dataStart: number): Uint8Array<ArrayBuffer> => {
      const b = new Boxes(1024 + n * 16);
      b.open('moov');
      b.open('mvhd', 0).u32(0).u32(0).u32(1000).u32(movieDuration).u32(0x10000).u16(0x100).zeros(10).matrix();
      b.zeros(24).u32(2).close();
      b.open('trak');
      b.open('tkhd', 0, 0x3).u32(0).u32(0).u32(1).u32(0).u32(movieDuration).zeros(8).u16(0).u16(0).u16(0).u16(0);
      b.matrix()
        .u32(width * 0x10000)
        .u32(height * 0x10000)
        .close();
      if (shift > 0) {
        // Start the presentation at the first frame's composition time.
        b.open('edts').open('elst', 0).u32(1).u32(movieDuration).u32(shift).u16(1).u16(0).close().close();
      }
      b.open('mdia');
      b.open('mdhd', 0).u32(0).u32(0).u32(this.timescale).u32(mediaDuration).u16(0x55c4).u16(0).close(); // und
      b.open('hdlr', 0).u32(0).ascii('vide').zeros(12).ascii('VideoHandler').u8(0).close();
      b.open('minf');
      b.open('vmhd', 0, 1).u16(0).zeros(6).close();
      b.open('dinf').open('dref', 0).u32(1).open('url ', 0, 1).close().close().close();
      b.open('stbl');
      b.open('stsd', 0).u32(1);
      b.open('avc1').zeros(6).u16(1).zeros(16).u16(width).u16(height).u32(0x480000).u32(0x480000).u32(0).u16(1);
      b.zeros(32).u16(0x18).u16(0xffff);
      b.open('avcC').bytes(this.description!).close();
      b.close(); // avc1
      b.close(); // stsd
      b.open('stts', 0).u32(1).u32(n).u32(tick).close();
      if (reordered) {
        b.open('ctts', 0).u32(n);
        for (const o of offsets) b.u32(1).u32(o + shift);
        b.close();
      }
      if (this.samples.some((s) => !s.key)) {
        const keys = this.samples.flatMap((s, i) => (s.key ? [i + 1] : []));
        b.open('stss', 0).u32(keys.length);
        for (const k of keys) b.u32(k);
        b.close();
      }
      b.open('stsc', 0).u32(1).u32(1).u32(1).u32(1).close(); // one sample per chunk
      b.open('stsz', 0).u32(0).u32(n);
      for (const s of this.samples) b.u32(s.size);
      b.close();
      b.open('stco', 0).u32(n);
      let at = dataStart;
      for (const s of this.samples) {
        b.u32(at);
        at += s.size;
      }
      b.close();
      b.close().close().close().close().close(); // stbl, minf, mdia, trak, moov
      return b.finish();
    };
    const moovSize = moov(0).length;
    const mdatHeader = new ByteWriter(8)
      .u32(8 + this.bytes)
      .ascii('mdat')
      .finish();
    const dataStart = head.length + moovSize + mdatHeader.length;
    if (dataStart + this.bytes > MAX_U32) throw new RangeError('the video is too large for MP4 (4 GiB)');
    return new Blob([head, moov(dataStart), mdatHeader, ...this.data], { type: 'video/mp4' });
  }
}
