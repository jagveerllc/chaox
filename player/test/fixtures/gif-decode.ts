/**
 * A small GIF decoder for tests, written from the GIF89a specification (independently of src/export/gif.ts): it
 * reads every frame's color table, LZW data and graphic control extension and composites the frames onto the
 * logical screen, so a test can compare what a viewer would show with what was encoded.
 */

export interface DecodedGif {
  width: number;
  height: number;
  loops: boolean;
  /** Each frame as the screen shows it (RGBA), with its delay in hundredths of a second. */
  frames: { rgba: Uint8Array; delay: number; rect: [number, number, number, number]; disposal: number }[];
}

function lzwDecode(data: Uint8Array, minCodeSize: number, pixels: number): Uint8Array {
  const out = new Uint8Array(pixels);
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = end + 1;
  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const first = new Uint8Array(4096);
  for (let i = 0; i < clear; i++) {
    suffix[i] = i;
    first[i] = i;
  }
  let prev = -1;
  let bitPos = 0;
  let n = 0;
  const stack = new Uint8Array(4097);
  const read = (): number => {
    let code = 0;
    for (let i = 0; i < codeSize; i++) {
      const byte = data[(bitPos + i) >> 3];
      if (byte === undefined) throw new Error('LZW data ended without an end code');
      code |= ((byte >> ((bitPos + i) & 7)) & 1) << i;
    }
    bitPos += codeSize;
    return code;
  };
  for (;;) {
    const code = read();
    if (code === clear) {
      codeSize = minCodeSize + 1;
      next = end + 1;
      prev = -1;
      continue;
    }
    if (code === end) break;
    if (prev === -1) {
      if (code >= clear) throw new Error(`first code after a clear is ${code}`);
      out[n++] = code;
      prev = code;
      continue;
    }
    let cur = code;
    if (code > next) throw new Error(`code ${code} beyond the table (${next})`);
    let top = 0;
    if (code === next) {
      stack[top++] = first[prev]!;
      cur = prev;
    }
    while (cur >= clear) {
      stack[top++] = suffix[cur]!;
      cur = prefix[cur]!;
    }
    stack[top++] = cur;
    if (next < 4096) {
      prefix[next] = prev;
      suffix[next] = cur;
      first[next] = first[prev]!;
      next++;
      if (next === 1 << codeSize && codeSize < 12) codeSize++;
    }
    while (top > 0) {
      if (n >= pixels) throw new Error('more pixels than the image has');
      out[n++] = stack[--top]!;
    }
    prev = code;
  }
  if (n !== pixels) throw new Error(`decoded ${n} pixels, the image has ${pixels}`);
  return out;
}

export function decodeGif(bytes: Uint8Array): DecodedGif {
  const text = (at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
  if (text(0, 6) !== 'GIF89a') throw new Error(`not a GIF89a: ${text(0, 6)}`);
  const u16 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8);
  const width = u16(6);
  const height = u16(8);
  const packed = bytes[10]!;
  let p = 13;
  let global: Uint8Array | null = null;
  if (packed & 0x80) {
    const size = 3 * (1 << ((packed & 7) + 1));
    global = bytes.subarray(p, p + size);
    p += size;
  }
  const screen = new Uint8Array(width * height * 4);
  const frames: DecodedGif['frames'] = [];
  let loops = false;
  let delay = 0;
  let disposal = 0;
  const subBlocks = (): Uint8Array => {
    const parts: number[] = [];
    for (;;) {
      const length = bytes[p++]!;
      if (length === undefined) throw new Error('truncated sub-blocks');
      if (length === 0) break;
      for (let i = 0; i < length; i++) parts.push(bytes[p + i]!);
      p += length;
    }
    return Uint8Array.from(parts);
  };
  for (;;) {
    const block = bytes[p++];
    if (block === undefined) throw new Error('no trailer');
    if (block === 0x3b) break;
    if (block === 0x21) {
      const label = bytes[p++]!;
      if (label === 0xf9) {
        const ext = subBlocks();
        disposal = (ext[0]! >> 2) & 7;
        delay = ext[1]! | (ext[2]! << 8);
      } else if (label === 0xff) {
        const ext = bytes.subarray(p + 1, p + 1 + bytes[p]!);
        if (String.fromCharCode(...ext) === 'NETSCAPE2.0') loops = true;
        p += 1 + bytes[p]!;
        subBlocks();
      } else {
        subBlocks();
      }
      continue;
    }
    if (block !== 0x2c) throw new Error(`unexpected block 0x${block.toString(16)} at ${p - 1}`);
    const x = u16(p);
    const y = u16(p + 2);
    const w = u16(p + 4);
    const h = u16(p + 6);
    const flags = bytes[p + 8]!;
    p += 9;
    let table = global;
    if (flags & 0x80) {
      const size = 3 * (1 << ((flags & 7) + 1));
      table = bytes.subarray(p, p + size);
      p += size;
    }
    if (!table) throw new Error('a frame without a color table');
    if (flags & 0x40) throw new Error('interlaced frames are not expected');
    if (x + w > width || y + h > height) throw new Error('a frame outside the screen');
    const minCodeSize = bytes[p++]!;
    const indices = lzwDecode(subBlocks(), minCodeSize, w * h);
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const k = indices[row * w + col]!;
        if (k * 3 + 2 >= table.length) throw new Error(`index ${k} beyond the color table`);
        const o = ((y + row) * width + x + col) * 4;
        screen[o] = table[k * 3]!;
        screen[o + 1] = table[k * 3 + 1]!;
        screen[o + 2] = table[k * 3 + 2]!;
        screen[o + 3] = 255;
      }
    }
    frames.push({ rgba: screen.slice(), delay, rect: [x, y, w, h], disposal });
    delay = 0;
    disposal = 0;
  }
  return { width, height, loops, frames };
}
