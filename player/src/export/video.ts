/**
 * Video exports (C17): a recording's frames drawn off screen (compose.ts), one at a time, and encoded as they are
 * drawn. WebM (VP9 or VP8) and MP4 (H.264) go through WebCodecs' VideoEncoder and the small muxers next to this
 * file; GIF through gif.ts. Nothing holds more than the frame being drawn and the encoded output.
 */

import type { ChangeMark } from '../changes';
import { AbortError, untilAborted } from '../errors';
import { RunningRange } from '../palette';
import type { CanvasTheme } from '../render/theme';
import { ChunkedRecording, type RunInfo } from '../replay';
import type { MetricStore } from '../store';
import { inTurns } from '../turns';
import type { ChannelIndex, RecordingSource } from '../types';
import { rangeValues } from '../ui/spatial';
import { Compositor } from './compose';
import { GifEncoder, gifDelay } from './gif';
import { Mp4Muxer } from './mp4';
import type { ExportPlan, ExportProgress, ExportVideoOptions, VideoFormat } from './plan';
import { WebmMuxer } from './webm';

/** The browser can't make this format (no WebCodecs, or no encoder for its codec). */
export class UnsupportedError extends Error {
  override name = 'UnsupportedError';
}

interface CodecChoice {
  config: VideoEncoderConfig;
  /** The WebM CodecID, for WebM. */
  webm?: 'V_VP9' | 'V_VP8';
}

/** The H.264 level (as the codec string's last byte) for a frame size and rate. */
export function avcLevel(width: number, height: number, fps: number): number {
  const frame = Math.ceil(width / 16) * Math.ceil(height / 16);
  const rate = frame * fps;
  // [level_idc, max macroblocks per frame, max macroblocks per second] from H.264 table A-1.
  const levels: [number, number, number][] = [
    [0x1e, 1620, 40500],
    [0x1f, 3600, 108000],
    [0x20, 5120, 216000],
    [0x28, 8192, 245760],
    [0x2a, 8704, 522240],
    [0x32, 22080, 589824],
    [0x33, 36864, 983040],
  ];
  return (levels.find(([, fs, mbps]) => frame <= fs && rate <= mbps) ?? levels[levels.length - 1]!)[0];
}

function candidates(format: 'webm' | 'mp4', width: number, height: number, fps: number): CodecChoice[] {
  const base = {
    width,
    height,
    framerate: fps,
    // Generous for the player's flat graphics; the encoder spends less where frames barely change.
    bitrate: Math.round(Math.min(20e6, Math.max(5e5, width * height * fps * 0.12))),
    latencyMode: 'quality' as const,
  };
  if (format === 'webm') {
    return [
      { config: { ...base, codec: 'vp09.00.40.08' }, webm: 'V_VP9' },
      { config: { ...base, codec: 'vp8' }, webm: 'V_VP8' },
    ];
  }
  const level = avcLevel(width, height, fps).toString(16).padStart(2, '0');
  // High, Main, then Constrained Baseline (the only profile some software encoders have).
  return ['6400', '4d00', '42e0'].map((profile) => ({
    config: { ...base, codec: `avc1.${profile}${level}`, avc: { format: 'avc' as const } },
  }));
}

function webCodecsMissing(): string {
  const secure = typeof isSecureContext === 'undefined' || isSecureContext;
  return secure
    ? "This browser can't encode video (it has no WebCodecs VideoEncoder). Export a GIF instead, or use a current Chrome, Edge, Firefox or Safari."
    : 'Video export needs WebCodecs, which browsers only offer on secure (https or localhost) pages. Export a GIF instead, or open the app over https.';
}

/** The first codec configuration the browser's VideoEncoder supports for the format, or null. */
async function pickCodec(
  format: 'webm' | 'mp4',
  width: number,
  height: number,
  fps: number,
): Promise<CodecChoice | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null;
  for (const choice of candidates(format, width, height, fps)) {
    try {
      const support = await VideoEncoder.isConfigSupported(choice.config);
      if (support.supported) return choice;
    } catch {
      // A configuration this browser can't parse: try the next one.
    }
  }
  return null;
}

/**
 * The formats this browser can export at a size and rate (default 1280 x 720 at 30 fps): `gif` always, `webm` and
 * `mp4` when WebCodecs has an encoder for them (MP4 means H.264, which some browsers lack).
 */
export async function exportFormats(
  options: { width?: number; height?: number; fps?: number } = {},
): Promise<VideoFormat[]> {
  const { width = 1280, height = 720, fps = 30 } = options;
  const formats: VideoFormat[] = [];
  if (await pickCodec('webm', width, height, fps)) formats.push('webm');
  if (await pickCodec('mp4', width, height, fps)) formats.push('mp4');
  formats.push('gif');
  return formats;
}

/** Where drawn frames go. */
export interface FrameSink {
  /** Takes video frame j from the canvas. */
  add(j: number): Promise<void>;
  finish(): Promise<Blob>;
  /** Stops and lets go of the encoder (after an error or an abort). */
  close(): void;
}

/** At most this many frames wait in the encoder; drawing pauses until it catches up. */
const MAX_QUEUE = 4;

class VideoSink implements FrameSink {
  private failure: unknown = null;
  private readonly encoder: VideoEncoder;
  private readonly mux: WebmMuxer | Mp4Muxer;

  constructor(
    private readonly plan: ExportPlan,
    private readonly canvas: HTMLCanvasElement,
    choice: CodecChoice,
  ) {
    const { width, height, fps } = plan;
    const webm = choice.webm;
    const mux = webm ? new WebmMuxer({ codec: webm, width, height, fps }) : new Mp4Muxer({ width, height, fps });
    this.mux = mux;
    this.encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        try {
          const description = metadata?.decoderConfig?.description;
          if (description && mux instanceof Mp4Muxer) mux.setDescription(toBytes(description));
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          const key = chunk.type === 'key';
          if (mux instanceof WebmMuxer) mux.add(data, chunk.timestamp, chunk.duration ?? 1e6 / fps, key);
          else mux.add(data, chunk.timestamp, key);
        } catch (error) {
          this.failure ??= error;
        }
      },
      error: (error) => {
        this.failure ??= error;
      },
    });
    this.encoder.configure(choice.config);
  }

  private check(): void {
    if (this.failure) {
      const reason = this.failure instanceof Error ? this.failure.message : String(this.failure);
      throw new Error(`the video encoder failed: ${reason}`, { cause: this.failure });
    }
  }

  async add(j: number): Promise<void> {
    this.check();
    const { fps } = this.plan;
    const timestamp = Math.round((j * 1e6) / fps);
    const frame = new VideoFrame(this.canvas, {
      timestamp,
      duration: Math.round(((j + 1) * 1e6) / fps) - timestamp,
    });
    try {
      // A keyframe every 2 seconds, so players can seek.
      this.encoder.encode(frame, { keyFrame: j % (fps * 2) === 0 });
    } finally {
      frame.close();
    }
    while (this.encoder.encodeQueueSize > MAX_QUEUE && !this.failure) await dequeued(this.encoder);
    this.check();
  }

  async finish(): Promise<Blob> {
    this.check();
    await this.encoder.flush();
    this.check();
    this.encoder.close();
    return this.mux.finish();
  }

  close(): void {
    if (this.encoder.state !== 'closed') this.encoder.close();
  }
}

/** Resolves when the encoder takes a frame from its queue (or soon, where there's no dequeue event). */
function dequeued(encoder: VideoEncoder): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, 20);
    function done(): void {
      clearTimeout(timer);
      encoder.removeEventListener('dequeue', done);
      resolve();
    }
    encoder.addEventListener('dequeue', done);
  });
}

function toBytes(source: AllowSharedBufferSource): Uint8Array {
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  return new Uint8Array(source);
}

class GifSink implements FrameSink {
  private readonly gif: GifEncoder;

  constructor(
    private readonly plan: ExportPlan,
    private readonly ctx: CanvasRenderingContext2D,
  ) {
    this.gif = new GifEncoder(plan.width, plan.height);
  }

  async add(j: number): Promise<void> {
    const image = this.ctx.getImageData(0, 0, this.plan.width, this.plan.height);
    this.gif.addFrame(image.data, gifDelay(j, this.plan.fps));
  }

  async finish(): Promise<Blob> {
    return this.gif.finish();
  }

  close(): void {}
}

/** The sink for a plan, drawing from `canvas`; fails with UnsupportedError where the browser can't encode it. */
export async function createSink(
  plan: ExportPlan,
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
): Promise<FrameSink> {
  if (plan.format === 'gif') return new GifSink(plan, ctx);
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    throw new UnsupportedError(webCodecsMissing());
  }
  const choice = await pickCodec(plan.format, plan.width, plan.height, plan.fps);
  if (!choice) {
    throw new UnsupportedError(
      plan.format === 'mp4'
        ? "This browser can't encode H.264, so it can't make MP4 videos. Export WebM or a GIF instead."
        : "This browser can't encode VP9 or VP8, so it can't make WebM videos. Export MP4 or a GIF instead.",
    );
  }
  return new VideoSink(plan, canvas, choice);
}

/**
 * Draws and encodes video frames 0..count-1 in order: `draw(j)` puts frame j on the canvas, then the sink takes it.
 * Checks `signal` between frames and yields to the page every few milliseconds; on abort or failure the sink is
 * closed and the promise rejects (AbortError for an abort).
 */
export async function encodeFrames(
  count: number,
  draw: (j: number) => Promise<void>,
  sink: FrameSink,
  options: { signal?: AbortSignal; onProgress?: (progress: ExportProgress) => void } = {},
): Promise<Blob> {
  const { signal, onProgress } = options;
  const aborted = (): void => {
    if (signal?.aborted) throw new AbortError('the export was aborted');
  };
  try {
    const turn = inTurns();
    for (let j = 0; j < count; j++) {
      aborted();
      await untilAborted(draw(j), signal);
      aborted();
      await untilAborted(sink.add(j), signal);
      onProgress?.({ frame: j + 1, frames: count });
      await turn();
    }
    aborted();
    return await untilAborted(sink.finish(), signal);
  } catch (error) {
    sink.close();
    if (signal?.aborted) throw error instanceof AbortError ? error : new AbortError('the export was aborted');
    throw error;
  }
}

export interface RenderVideoInput {
  source: RecordingSource;
  info: RunInfo;
  /** The channel index to lay out (the player's, which includes metrics found in metrics.csv). */
  index: ChannelIndex;
  metrics: MetricStore;
  marks?: readonly ChangeMark[];
  theme: CanvasTheme;
  plan: ExportPlan;
  options: ExportVideoOptions;
  signal?: AbortSignal;
  onProgress?: (progress: ExportProgress) => void;
  onError?: (channel: string, error: unknown) => void;
}

/**
 * Renders a recording's planned frames off screen and encodes them. The recording is read again through its
 * source (the player's own cache and position are left alone), in order, with only the chunk being drawn (and the
 * next one, fetched ahead) decoded at a time.
 */
export async function renderVideo(input: RenderVideoInput): Promise<Blob> {
  const { plan, signal } = input;
  if (signal?.aborted) throw new AbortError('the export was aborted');
  const ranges = new Map<string, RunningRange>();
  const range = (name: string): RunningRange => {
    let r = ranges.get(name);
    if (!r) ranges.set(name, (r = new RunningRange()));
    return r;
  };
  const recording = new ChunkedRecording(input.source, input.info, {
    signal,
    // Only the chunk being drawn is kept (the pinned one), plus one fetched ahead.
    cacheBytes: 1,
    onFrames: (frames) => {
      for (const frame of frames) {
        for (const [name, payload] of Object.entries(frame.channels)) {
          const values = rangeValues(payload);
          if (values) range(name).add(values);
        }
      }
    },
  });
  let cursor = 0;
  let compositor: Compositor | null = null;
  try {
    compositor = new Compositor({
      width: plan.width,
      height: plan.height,
      theme: input.theme,
      index: input.index,
      metrics: input.metrics,
      marks: input.marks,
      panels: input.options.panels,
      title: input.options.title,
      history: (name, k) => recording.history(cursor, name, k),
      range,
      readback: plan.format === 'gif',
      onError: input.onError,
    });
    const view = compositor;
    const sink = await createSink(plan, view.canvas, view.ctx);
    const draw = async (j: number): Promise<void> => {
      const seq = plan.seq(j);
      const c = recording.chunkOf(seq);
      recording.pinned = c;
      await recording.ensure(seq);
      // Halfway through a chunk, fetch and decode the next one the video will show.
      const chunk = recording.chunks[c]!;
      const ahead = plan.seq(Math.min(plan.count - 1, j + 1));
      const next = recording.chunkOf(Math.max(ahead, chunk.start + chunk.frames));
      if (next !== c && seq - chunk.start >= chunk.frames / 2) recording.prefetch(next);
      cursor = seq;
      const info = recording.frameInfo(seq);
      view.draw({ step: info?.step ?? null, t: info?.t ?? null });
    };
    return await encodeFrames(plan.count, draw, sink, { signal, onProgress: input.onProgress });
  } finally {
    recording.close();
    compositor?.destroy();
  }
}
