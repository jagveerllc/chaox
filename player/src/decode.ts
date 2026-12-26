/**
 * Decoders for frames (CONTRACTS.md C3) and CXF chunks (C4).
 *
 * A frame header is JSON in which arrays are `{"$buf": i, "dtype": "f32" | "i32", "shape": [...]}` references to
 * the i-th binary buffer. Decoding validates the structure, resolves the references into typed arrays and checks
 * every shape a renderer relies on, so malformed input fails here with a FormatError instead of later in a draw.
 */

import { FormatError, describe } from './errors';
import type { Bounds, ChannelPayload, Frame, LogEntry, NDArray } from './types';

export type BufferInput = ArrayBuffer | ArrayBufferView;

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const MAGIC = [0x43, 0x58, 0x46, 0x31]; // "CXF1"
const GZIP_MAGIC = [0x1f, 0x8b];
const MAX_DIMS = 4;

/**
 * Decompressed chunks larger than this are refused. A chunk holds about 8 MB of arrays plus its header, and up to
 * three chunks decode at once.
 */
export const DEFAULT_MAX_CHUNK_BYTES = 128 * 1024 * 1024;

/** Networks with more nodes are refused: C1 allows 100k per frame; this leaves headroom. */
export const MAX_NODES = 250_000;

/** Maps with more shapes, or more points in them, are refused: C1 allows 20k and 250k per frame. */
export const MAX_SHAPES = 50_000;
export const MAX_SHAPE_POINTS = 1_000_000;

/** Charts with more bars are refused: C1 allows 1,000 per frame. */
export const MAX_BARS = 10_000;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tag(value: unknown): string {
  return Object.prototype.toString.call(value);
}

function bytesOf(input: unknown, what: string): Uint8Array {
  // Tag checks rather than instanceof: buffers can come from another realm (a worker, an iframe, jsdom).
  if (tag(input) === '[object ArrayBuffer]') return new Uint8Array(input as ArrayBuffer);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new FormatError(`${what} must be an ArrayBuffer or a typed array, got ${tag(input).slice(8, -1)}`);
}

function isRef(value: unknown): value is Json {
  return isObject(value) && '$buf' in value;
}

/** A frame's binary buffers. Unaligned (or big-endian) bytes are copied once per buffer, however often referenced. */
class Buffers {
  private readonly copies = new Map<string, Float32Array | Int32Array>();
  /** Arrays by reference: frames that refer to the same buffer get the same array. */
  readonly arrays = new Map<string, NDArray>();

  constructor(readonly list: Uint8Array[]) {}

  get length(): number {
    return this.list.length;
  }

  array(index: number, dtype: 'f32' | 'i32', count: number): Float32Array | Int32Array {
    const bytes = this.list[index]!;
    if (LITTLE_ENDIAN && bytes.byteOffset % 4 === 0) {
      return dtype === 'f32'
        ? new Float32Array(bytes.buffer, bytes.byteOffset, count)
        : new Int32Array(bytes.buffer, bytes.byteOffset, count);
    }
    const key = `${index}:${dtype}`;
    let data = this.copies.get(key);
    if (!data) {
      // Copied through a DataView, which reads little-endian explicitly.
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (dtype === 'f32') {
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
        data = out;
      } else {
        const out = new Int32Array(count);
        for (let i = 0; i < count; i++) out[i] = view.getInt32(i * 4, true);
        data = out;
      }
      this.copies.set(key, data);
    }
    return data;
  }
}

function decodeArray(ref: Json, buffers: Buffers, where: string): NDArray {
  const index = ref['$buf'];
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= buffers.length) {
    throw new FormatError(
      `${where}: $buf ${JSON.stringify(index)} is out of range (there ${buffers.length === 1 ? 'is 1 buffer' : `are ${buffers.length} buffers`})`,
    );
  }
  const dtype = ref['dtype'];
  if (dtype !== 'f32' && dtype !== 'i32') {
    throw new FormatError(`${where}: unsupported dtype ${JSON.stringify(dtype)} (expected "f32" or "i32")`);
  }
  const shape = ref['shape'];
  if (
    !Array.isArray(shape) ||
    shape.length === 0 ||
    shape.length > MAX_DIMS ||
    !shape.every((d) => typeof d === 'number' && Number.isSafeInteger(d) && d >= 0)
  ) {
    throw new FormatError(`${where}: shape must be a list of 1 to ${MAX_DIMS} non-negative integers`);
  }
  const dims = shape as number[];
  const count = dims.reduce((a, b) => a * b, 1);
  const bytes = buffers.list[index]!;
  if (bytes.byteLength !== count * 4) {
    throw new FormatError(
      `${where}: buffer ${index} has ${bytes.byteLength} bytes, but ${dtype} with shape [${dims.join(', ')}] needs ${count * 4}`,
    );
  }
  const key = `${index}:${dtype}:${dims.join(',')}`;
  let array = buffers.arrays.get(key);
  if (!array) buffers.arrays.set(key, (array = { dtype, shape: dims, data: buffers.array(index, dtype, count) }));
  return array;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkBounds(value: unknown, where: string): Bounds {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(finite)) {
    throw new FormatError(`${where}: bounds must be [xmin, ymin, xmax, ymax] numbers`);
  }
  const b = value as Bounds;
  if (!(b[0] < b[2] && b[1] < b[3])) throw new FormatError(`${where}: bounds need xmin < xmax and ymin < ymax`);
  return b;
}

/** One text for every item, or one per item. */
function checkLabels(value: unknown, n: number, where: string): void {
  if (typeof value === 'string') return;
  checkTexts(value, n, where);
}

function checkTexts(value: unknown, n: number, where: string): string[] {
  if (!Array.isArray(value) || !value.every((s) => typeof s === 'string')) {
    throw new FormatError(`${where} must be a list of text`);
  }
  if (value.length !== n) throw new FormatError(`${where} has ${value.length} entries for ${n} items`);
  return value as string[];
}

function checkPerItem(value: unknown, n: number, where: string, text: boolean): void {
  if (value === undefined) return;
  if (finite(value)) return;
  if (typeof value === 'string') {
    if (!text) throw new FormatError(`${where} must be a number, got text`);
    return;
  }
  if (Array.isArray(value)) {
    if (!text) throw new FormatError(`${where} must be numbers`);
    checkTexts(value, n, where);
    return;
  }
  if (isNDArray(value)) {
    if (value.shape.length !== 1 || value.shape[0] !== n) {
      throw new FormatError(`${where} has shape [${value.shape.join(', ')}] but there are ${n} items`);
    }
    return;
  }
  throw new FormatError(`${where} must be ${text ? 'a color, a number' : 'a number'} or one per item`);
}

export function isNDArray(value: unknown): value is NDArray {
  if (!isObject(value)) return false;
  const kind = tag(value['data']);
  return kind === '[object Float32Array]' || kind === '[object Int32Array]';
}

function checkPairs(value: unknown, where: string): number {
  if (!isNDArray(value)) throw new FormatError(`${where} must be an array ($buf)`);
  if (value.shape.length !== 2 || value.shape[1] !== 2) {
    throw new FormatError(`${where} must have shape (n, 2), got [${value.shape.join(', ')}]`);
  }
  return value.shape[0]!;
}

function checkPalette(payload: Json, where: string): void {
  if (payload['palette'] !== undefined && typeof payload['palette'] !== 'string') {
    throw new FormatError(`${where}: palette must be text`);
  }
  for (const key of ['vmin', 'vmax']) {
    if (payload[key] !== undefined && !finite(payload[key])) throw new FormatError(`${where}: ${key} must be a number`);
  }
}

/** Named states: names with a color each, and whole numbers from 0 that say which one an item is in. */
function checkStates(payload: Json, values: unknown, where: string): void {
  const states = payload['states'];
  const colors = payload['state_colors'];
  if (states === undefined && colors === undefined) return;
  const numbers = isNDArray(values) ? values.data : [values];
  if (
    !Array.isArray(states) ||
    states.length < 1 ||
    states.length > 32 ||
    !states.every((name: unknown) => typeof name === 'string' && !!name.trim() && Array.from(name).length <= 48) ||
    !Array.isArray(colors) ||
    colors.length !== states.length ||
    !colors.every((color: unknown) => typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) ||
    !Array.prototype.every.call(numbers, (v) => Number.isInteger(v) && v >= 0 && v < states.length)
  )
    throw new FormatError(`${where}: states need valid state indices, names and #RRGGBB colors`);
}

function checkAxisLabels(payload: Json, where: string): void {
  for (const key of ['x_label', 'y_label']) {
    if (payload[key] !== undefined && typeof payload[key] !== 'string')
      throw new FormatError(`${where}: ${key} must be text`);
  }
}

/** Shapes: parts that follow each other through the points, each belonging to a shape. */
function checkShapes(payload: Json, where: string): void {
  const { shapes, parts, fill } = payload;
  if (typeof shapes !== 'number' || !Number.isSafeInteger(shapes) || shapes < 0)
    throw new FormatError(`${where}: shapes must be the number of shapes`);
  const points = checkPairs(payload['xy'], `${where}: xy`);
  if (shapes > MAX_SHAPES || points > MAX_SHAPE_POINTS)
    throw new FormatError(
      `${where}: ${shapes} shapes with ${points} points are more than the ${MAX_SHAPES} with ${MAX_SHAPE_POINTS} the player draws`,
    );
  if (!isNDArray(parts) || parts.dtype !== 'i32' || parts.shape.length !== 2 || parts.shape[1] !== 3)
    throw new FormatError(`${where}: parts must be an i32 array of shape (n, 3)`);
  const rows = parts.data;
  for (let i = 0; i < rows.length; i += 3) {
    const [shape, first, how] = [rows[i]!, rows[i + 1]!, rows[i + 2]!];
    const after = i > 0 ? shape >= rows[i - 3]! && first > rows[i - 2]! : shape >= 0 && first === 0;
    if (!after || shape >= shapes || first >= points || how < 0 || how > 2)
      throw new FormatError(`${where}: part ${i / 3} isn't a line or outline of one of the ${shapes} shapes, in order`);
  }
  checkPerItem(payload['color'], shapes, `${where}: color`, true);
  checkPerItem(payload['width'], shapes, `${where}: width`, false);
  if (fill !== undefined && typeof fill !== 'boolean') throw new FormatError(`${where}: fill must be true or false`);
  if (payload['label'] !== undefined) checkTexts(payload['label'], shapes, `${where}: label`);
  checkPalette(payload, where);
  checkStates(payload, payload['color'], where);
}

/** Bars: numbers with a name each, or on an axis of increasing edges. */
function checkBars(payload: Json, where: string): void {
  const { values, labels, edges, color, vmin, vmax, outside } = payload;
  if (!isNDArray(values) || values.shape.length !== 1)
    throw new FormatError(`${where}: values must be a list of numbers`);
  const n = values.shape[0]!;
  if (n > MAX_BARS) throw new FormatError(`${where}: ${n} bars is more than the ${MAX_BARS} the player draws`);
  if (labels !== undefined) checkTexts(labels, n, `${where}: labels`);
  if (edges !== undefined) {
    if (
      labels !== undefined ||
      !isNDArray(edges) ||
      edges.shape.length !== 1 ||
      edges.shape[0] !== n + 1 ||
      !Array.prototype.every.call(edges.data, (v, i) => Number.isFinite(v) && (i === 0 || v > edges.data[i - 1]!))
    )
      throw new FormatError(`${where}: edges must be ${n + 1} increasing numbers, without labels`);
  }
  if (color !== undefined && typeof color !== 'string') checkTexts(color, n, `${where}: color`);
  checkPalette(payload, where);
  if (finite(vmin) && finite(vmax) && vmin >= vmax) throw new FormatError(`${where}: vmin must be less than vmax`);
  checkAxisLabels(payload, where);
  if (outside !== undefined && !(Number.isSafeInteger(outside) && (outside as number) >= 0))
    throw new FormatError(`${where}: outside must be a count`);
}

/** Checks a channel payload whose arrays are already decoded. Unknown kinds pass through. */
export function validatePayload(payload: Json, where: string): void {
  const kind = payload['kind'];
  if (payload['bounds'] !== undefined) checkBounds(payload['bounds'], where);
  if (kind === 'points') {
    const n = checkPairs(payload['xy'], `${where}: xy`);
    checkPerItem(payload['color'], n, `${where}: color`, true);
    checkPerItem(payload['size'], n, `${where}: size`, false);
    if (payload['label'] !== undefined) checkLabels(payload['label'], n, `${where}: label`);
    const ids = payload['ids'];
    if (ids !== undefined) {
      if (
        !isNDArray(ids) ||
        ids.dtype !== 'i32' ||
        ids.shape.length !== 1 ||
        ids.shape[0] !== n ||
        n > 250_000 ||
        new Set(ids.data).size !== n
      ) {
        throw new FormatError(`${where}: ids must give one unique i32 key per point`);
      }
    }
    const heading = payload['heading'];
    checkPerItem(heading, n, `${where}: heading`, false);
    if (isNDArray(heading) && !heading.data.every(Number.isFinite))
      throw new FormatError(`${where}: heading must be finite`);
    const glyph = payload['glyph'];
    if (glyph !== undefined && (heading !== undefined || (glyph !== 'person' && glyph !== 'station')))
      throw new FormatError(`${where}: glyph must be person or station without heading`);
    const sight = payload['sight'];
    if (sight !== undefined && (!finite(sight) || sight <= 0))
      throw new FormatError(`${where}: sight must be positive`);
    const wrap = payload['wrap'];
    if (wrap !== undefined && (typeof wrap !== 'boolean' || (wrap && !payload['bounds'])))
      throw new FormatError(`${where}: wrap must be boolean, and wrapping requires bounds`);
    const trail = payload['trail'];
    if (trail !== undefined && !(typeof trail === 'number' && Number.isInteger(trail) && trail >= 0)) {
      throw new FormatError(`${where}: trail must be a whole number`);
    }
    checkAxisLabels(payload, where);
    checkPalette(payload, where);
    checkStates(payload, payload['color'], where);
  } else if (kind === 'network') {
    const nodes = payload['nodes'];
    if (typeof nodes !== 'number' || !Number.isSafeInteger(nodes) || nodes < 0) {
      throw new FormatError(`${where}: nodes must be the number of nodes`);
    }
    if (nodes > MAX_NODES)
      throw new FormatError(`${where}: ${nodes} nodes is more than the ${MAX_NODES} the player draws`);
    checkPairs(payload['edges'], `${where}: edges`);
    const edges = payload['edges'] as NDArray;
    if (edges.dtype !== 'i32') throw new FormatError(`${where}: edges must be i32 node indices`);
    const e = edges.data;
    for (let i = 0; i < e.length; i++) {
      const v = e[i]!;
      if (v < 0 || v >= nodes)
        throw new FormatError(`${where}: edge refers to node ${v}, but there are ${nodes} nodes`);
    }
    if (payload['pos'] !== undefined) {
      const n = checkPairs(payload['pos'], `${where}: pos`);
      if (n !== nodes) throw new FormatError(`${where}: pos has ${n} positions for ${nodes} nodes`);
    }
    checkPerItem(payload['color'], nodes, `${where}: color`, true);
    checkPerItem(payload['size'], nodes, `${where}: size`, false);
    if (payload['labels'] !== undefined) checkLabels(payload['labels'], nodes, `${where}: labels`);
    checkPalette(payload, where);
    checkStates(payload, payload['color'], where);
  } else if (kind === 'grid') {
    const values = payload['values'];
    if (!isNDArray(values) || values.shape.length !== 2 || values.shape[0] === 0 || values.shape[1] === 0) {
      throw new FormatError(`${where}: values must be a non-empty 2D array`);
    }
    checkPalette(payload, where);
    checkStates(payload, values, where);
  } else if (kind === 'shapes') {
    checkShapes(payload, where);
  } else if (kind === 'bars') {
    checkBars(payload, where);
  } else if (kind === 'value') {
    if (!('value' in payload)) throw new FormatError(`${where}: a value channel needs "value"`);
  }
}

function decodeChannel(name: string, raw: unknown, buffers: Buffers, where: string): ChannelPayload {
  const at = `${where} channel ${JSON.stringify(name)}`;
  if (!isObject(raw) || typeof raw['kind'] !== 'string') throw new FormatError(`${at}: must be an object with a kind`);
  // No prototype: keys such as "__proto__" or "constructor" stay plain data.
  const out: Json = Object.create(null) as Json;
  for (const [key, value] of Object.entries(raw)) {
    // Only top-level arrays are references; a value channel's JSON is the user's own data and stays as it is.
    out[key] = raw['kind'] !== 'value' && isRef(value) ? decodeArray(value, buffers, `${at}: ${key}`) : value;
  }
  validatePayload(out, at);
  return out as unknown as ChannelPayload;
}

function decodeMetrics(raw: unknown, where: string): [string, number | null][] {
  if (!Array.isArray(raw)) throw new FormatError(`${where}: metrics must be a list`);
  return raw.map((entry, i) => {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new FormatError(`${where}: metrics[${i}] must be [name, value]`);
    }
    const value = entry[1];
    if (value !== null && typeof value !== 'number')
      throw new FormatError(`${where}: metrics[${i}] value must be a number or null`);
    return [entry[0], value === null || Number.isFinite(value) ? value : null];
  });
}

/** Checks new parameter values by name (live frames and run.json `changes`). */
export function checkValues(raw: unknown, where: string): Record<string, unknown> {
  if (!isObject(raw)) throw new FormatError(`${where}: changed parameters must be an object`);
  // No prototype: a parameter named "__proto__" stays a plain key.
  const values = Object.create(null) as Record<string, unknown>;
  for (const [name, value] of Object.entries(raw)) {
    if (!finite(value) && typeof value !== 'boolean' && typeof value !== 'string')
      throw new FormatError(`${where}: ${JSON.stringify(name)} needs a number, a boolean or text`);
    values[name] = value;
  }
  return values;
}

/** Checks one log entry (live frames and logs.jsonl). */
export function checkLogEntry(raw: unknown, where: string): LogEntry {
  if (!isObject(raw)) throw new FormatError(`${where}: a log entry must be an object`);
  const { step, t, level, message } = raw;
  if (!finite(step) || !finite(t)) throw new FormatError(`${where}: a log entry needs numeric step and t`);
  if (typeof message !== 'string') throw new FormatError(`${where}: a log entry needs a message`);
  return { step, t, level: typeof level === 'string' ? level : 'info', message };
}

function decodeFrameWith(header: unknown, buffers: Buffers, where: string): Frame {
  if (!isObject(header)) throw new FormatError(`${where}: a frame must be a JSON object`);
  const { step, t, channels } = header;
  if (!finite(step) || !finite(t)) throw new FormatError(`${where}: a frame needs numeric step and t`);
  if (channels !== undefined && !isObject(channels)) throw new FormatError(`${where}: channels must be an object`);
  // Channel names are user text: a name like "constructor" or "__proto__" must stay a plain key.
  const frame: Frame = { step, t, channels: Object.create(null) as Frame['channels'] };
  for (const [name, raw] of Object.entries(channels ?? {})) {
    frame.channels[name] = decodeChannel(name, raw, buffers, where);
  }
  if (header['metrics'] !== undefined) frame.metrics = decodeMetrics(header['metrics'], where);
  if (header['logs'] !== undefined) {
    if (!Array.isArray(header['logs'])) throw new FormatError(`${where}: logs must be a list`);
    frame.logs = header['logs'].map((entry, i) => checkLogEntry(entry, `${where}: logs[${i}]`));
  }
  if (header['changed'] !== undefined) frame.changed = checkValues(header['changed'], where);
  return frame;
}

/**
 * Decodes one C3 frame: `header` is the JSON (an object, or its text) and `buffers[i]` the bytes of `$buf: i`.
 * Arrays are views on the buffers when they are 4-byte aligned, so don't reuse the buffers afterwards.
 */
export function decodeFrame(header: object | string, buffers: BufferInput[] = []): Frame {
  let parsed: unknown = header;
  if (typeof header === 'string') {
    try {
      parsed = JSON.parse(header);
    } catch (error) {
      throw new FormatError(`frame header is not valid JSON: ${describe(error)}`);
    }
  }
  if (!Array.isArray(buffers)) throw new FormatError('buffers must be a list');
  const bytes = buffers.map((b, i) => bytesOf(b, `buffer ${i}`));
  return decodeFrameWith(parsed, new Buffers(bytes), 'frame');
}

async function gunzip(input: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new FormatError('this browser cannot decompress gzip (no DecompressionStream)');
  }
  if (input.length < 2 || input[0] !== GZIP_MAGIC[0] || input[1] !== GZIP_MAGIC[1]) {
    throw new FormatError('chunk is not gzip data');
  }
  if (input.length < 18) throw new FormatError(`chunk is truncated (${input.length} bytes of gzip)`);
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(input as Uint8Array<ArrayBuffer>);
      controller.close();
    },
  });
  const reader = source.pipeThrough<Uint8Array>(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new FormatError(`chunk decompresses to more than ${maxBytes} bytes`);
      }
      parts.push(value);
    }
  } catch (error) {
    if (error instanceof FormatError) throw error;
    throw new FormatError(`chunk could not be decompressed (truncated or corrupt gzip): ${describe(error)}`);
  }
  // One fresh buffer, so offsets in it are aligned as the format promises.
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export interface ChunkOptions {
  /** Refuse chunks that decompress to more than this many bytes, or whose arrays need more (default 128 MB). */
  maxBytes?: number;
}

/** Decodes the frames of an uncompressed CXF chunk (`"CXF1"`, header length, header JSON, padding, blob). */
export function decodeCxf(bytes: Uint8Array, options: ChunkOptions = {}): Frame[] {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CHUNK_BYTES;
  if (bytes.length > maxBytes) throw new FormatError(`chunk is larger than ${maxBytes} bytes`);
  if (bytes.length < 8) throw new FormatError(`chunk is too short (${bytes.length} bytes) to be CXF`);
  if (!MAGIC.every((b, i) => bytes[i] === b)) {
    const seen = Array.from(bytes.subarray(0, 4), (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '?')).join('');
    throw new FormatError(`not a CXF chunk (magic is ${JSON.stringify(seen)}, expected "CXF1")`);
  }
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, 8).getUint32(4, true);
  if (8 + headerLength > bytes.length) {
    throw new FormatError(`CXF header length ${headerLength} runs past the end of the chunk (${bytes.length} bytes)`);
  }
  let header: unknown;
  try {
    header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(8, 8 + headerLength)));
  } catch (error) {
    throw new FormatError(`CXF header is not valid UTF-8 JSON: ${describe(error)}`);
  }
  if (!isObject(header) || !Array.isArray(header['frames']) || !Array.isArray(header['buffers'])) {
    throw new FormatError('CXF header must have "frames" and "buffers" lists');
  }
  const blobStart = Math.ceil((8 + headerLength) / 8) * 8;
  const blobLength = Math.max(0, bytes.length - blobStart);
  const entries = header['buffers'].map((entry: unknown, i: number) => {
    if (!isObject(entry)) throw new FormatError(`CXF buffers[${i}] must be {offset, length}`);
    const { offset, length } = entry;
    if (
      typeof offset !== 'number' ||
      typeof length !== 'number' ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0
    ) {
      throw new FormatError(`CXF buffers[${i}] needs a non-negative integer offset and length`);
    }
    if (offset % 8 !== 0) throw new FormatError(`CXF buffers[${i}] offset ${offset} is not 8-byte aligned`);
    if (offset + length > blobLength) {
      throw new FormatError(
        `CXF buffers[${i}] (offset ${offset}, length ${length}) runs past the end of the blob (${blobLength} bytes)`,
      );
    }
    return { offset, length, i };
  });
  // Buffers must not overlap: every one is copied, so repeating a range would multiply a small chunk's memory.
  const sorted = [...entries].sort((a, b) => a.offset - b.offset || a.length - b.length);
  let end = 0;
  let copied = 0;
  for (const e of sorted) {
    if (e.offset < end && e.length > 0) {
      throw new FormatError(`CXF buffers[${e.i}] (offset ${e.offset}) overlaps another buffer`);
    }
    end = Math.max(end, e.offset + e.length);
    copied += e.length;
  }
  if (copied > maxBytes) throw new FormatError(`chunk arrays need more than ${maxBytes} bytes`);
  // A copy per array: a payload kept for later frames then holds only its own bytes, not the whole chunk.
  const buffers = new Buffers(entries.map((e) => bytes.slice(blobStart + e.offset, blobStart + e.offset + e.length)));
  return header['frames'].map((frame: unknown, i: number) => decodeFrameWith(frame, buffers, `frame ${i}`));
}

/** Decodes one gzipped CXF chunk (`frames/NNNNNN.cxf.gz`) into its frames. */
export async function decodeChunk(gz: BufferInput, options: ChunkOptions = {}): Promise<Frame[]> {
  const bytes = await gunzip(bytesOf(gz, 'chunk'), options.maxBytes ?? DEFAULT_MAX_CHUNK_BYTES);
  return decodeCxf(bytes, options);
}

function valueBytes(value: unknown, depth: number): number {
  if (value === null || typeof value !== 'object') return typeof value === 'string' ? 16 + value.length * 2 : 8;
  if (isNDArray(value)) return 64 + value.data.byteLength;
  if (depth > 32) return 64;
  let total = 32;
  if (Array.isArray(value)) {
    for (const item of value) total += 8 + valueBytes(item, depth + 1);
  } else {
    for (const [key, item] of Object.entries(value)) total += 24 + key.length * 2 + valueBytes(item, depth + 1);
  }
  return total;
}

/**
 * About how many bytes a payload holds: its arrays, and its text, lists and JSON (for history and cache budgets). The
 * arrays it has in common with the channel's payload `before` it count there.
 */
export function payloadBytes(payload: ChannelPayload, before?: ChannelPayload): number {
  try {
    let bytes = valueBytes(payload, 0);
    if (before) {
      const earlier = before as unknown as Json;
      for (const [key, value] of Object.entries(payload)) {
        if (isNDArray(value) && value === earlier[key]) bytes -= value.data.byteLength;
      }
    }
    return bytes;
  } catch {
    return 4096; // a value that can't be walked (a host's own object with a throwing getter, say)
  }
}
