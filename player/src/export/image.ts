/**
 * Still images (C17, additive): one recorded frame drawn off screen with the video exports' compositor (compose.ts)
 * and encoded as PNG by the browser's canvas. The web app uses it for simulation thumbnails. Like the videos, it never
 * captures the screen.
 */

import type { ChangeMark } from '../changes';
import { AbortError, untilAborted } from '../errors';
import { RunningRange } from '../palette';
import type { CanvasTheme } from '../render/theme';
import { ChunkedRecording, type RunInfo } from '../replay';
import type { MetricStore } from '../store';
import type { ChannelIndex, RecordingSource } from '../types';
import { rangeValues } from '../ui/spatial';
import { Compositor } from './compose';
import { EXPORT_LIMITS, checkPanels, integer, planSize, type ExportPanels } from './plan';

export interface ExportImageOptions {
  /** The recorded frame to draw, as an index like `seek(i)` (default: the last one). */
  frame?: number;
  /** Pixels (default 640 x 400; given one, the other keeps 16:10), 64 to 1920 a side. */
  width?: number;
  height?: number;
  /** Which panels to draw (default `'all'`), as for videos. */
  panels?: ExportPanels;
  /** A title drawn at the top left, e.g. the simulation's name. */
  title?: string;
  /** Stops the export; it then rejects with an AbortError. */
  signal?: AbortSignal;
}

export interface ImagePlan {
  width: number;
  height: number;
  /** The recorded frame drawn. */
  frame: number;
}

/** Checks the options against a recording of `recorded` frames; sizes or a frame out of range are a RangeError. */
export function planImage(options: ExportImageOptions, recorded: number): ImagePlan {
  checkPanels(options.panels);
  const { width, height } = planSize(options, [640, 400], EXPORT_LIMITS.imageSide);
  if (recorded < 1) throw new RangeError('the recording has no frames to show');
  const frame = integer('frame', options.frame ?? recorded - 1);
  if (frame < 0 || frame >= recorded) {
    throw new RangeError(`frame must be 0 to ${recorded - 1}, not ${frame}`);
  }
  return { width, height, frame };
}

export interface RenderImageInput {
  source: RecordingSource;
  info: RunInfo;
  /** The channel index to lay out (the player's, which includes metrics found in metrics.csv). */
  index: ChannelIndex;
  metrics: MetricStore;
  theme: CanvasTheme;
  plan: ImagePlan;
  options: ExportImageOptions;
  marks?: readonly ChangeMark[];
  signal?: AbortSignal;
  onError?: (channel: string, error: unknown) => void;
}

/** The canvas as a PNG. */
export function canvasPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('the browser could not encode the image as PNG'));
    }, 'image/png');
  });
}

/**
 * Draws one recorded frame off screen and encodes it as PNG. The recording is read again through its source (the
 * player's own cache and position are left alone), as far as that frame needs: its chunk, and the end states of the
 * chunks before it. Spatial panels scale to the values of the chunks read.
 */
export async function renderImage(input: RenderImageInput): Promise<Blob> {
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
  let compositor: Compositor | null = null;
  try {
    const seq = plan.frame;
    compositor = new Compositor({
      width: plan.width,
      height: plan.height,
      theme: input.theme,
      index: input.index,
      metrics: input.metrics,
      marks: input.marks,
      panels: input.options.panels,
      title: input.options.title,
      history: (name, k) => recording.history(seq, name, k),
      range,
      onError: input.onError,
    });
    recording.pinned = recording.chunkOf(seq);
    await untilAborted(recording.ensure(seq), signal);
    const info = recording.frameInfo(seq);
    compositor.draw({ step: info?.step ?? null, t: info?.t ?? null });
    if (signal?.aborted) throw new AbortError('the export was aborted');
    return await untilAborted(canvasPng(compositor.canvas), signal);
  } finally {
    recording.close();
    compositor?.destroy();
  }
}
