/** What a video export makes (C17): its format, size, rate and which recorded frames it shows. */

import { IndexBuilder, layoutFromIndex, type SpatialKind } from '../layout';
import type { ChannelIndex } from '../types';

export type VideoFormat = 'webm' | 'mp4' | 'gif';

/** Which panels a video shows: every panel, the spatial ones, the charts, or panels by name or id. */
export type ExportPanels = 'all' | 'spatial' | 'charts' | string[];

/** A panel that exports can show, as `exportPanels` lists it. */
export interface ExportPanel {
  /**
   * What `panels` takes to keep exactly this panel: `channel:<name>` for a spatial channel, a bar chart or a value card,
   * the chart's id (`group:<name>`, `metric:<name>`) for a chart of metrics.
   */
  id: string;
  kind: 'spatial' | 'chart' | 'value';
  /** The channel's name, or the chart's title (its group, or its metric). */
  title: string;
  /** Spatial panels: what they draw. */
  channel?: SpatialKind;
}

/**
 * The panels a video or image of a recording with this channel index (run.json's `channels`) can show, in the order
 * they are laid out: spatial panels, charts, value cards. Pass some of their ids as `panels` to show only those. Like
 * the player, it reads at most `MAX_CHANNELS` (256) channels of the index: a recording is untrusted data.
 */
export function exportPanels(index: ChannelIndex): ExportPanel[] {
  const builder = new IndexBuilder();
  builder.merge(index);
  const layout = layoutFromIndex(builder.toIndex());
  return [
    ...layout.spatial.map((p): ExportPanel => ({
      id: `channel:${p.name}`,
      kind: 'spatial',
      title: p.name,
      channel: p.kind,
    })),
    ...layout.charts.map((c): ExportPanel => ({ id: c.id, kind: 'chart', title: c.title })),
    ...layout.values.map((name): ExportPanel => ({ id: `channel:${name}`, kind: 'value', title: name })),
  ];
}

export interface ExportVideoOptions {
  format: VideoFormat;
  /** Frames per second of the video (default 30; WebM and MP4 1-60, GIF 1-50). One recorded frame per video frame. */
  fps?: number;
  /** Pixels (default 1280 x 720 for video, 640 x 360 for GIF; given one, the other keeps 16:9). */
  width?: number;
  height?: number;
  /** The first and last recorded frame to show, as indexes like `seek(i)` (default: all of them). */
  from?: number;
  to?: number;
  /** Which panels to draw (default `'all'`): channel names, chart ids (`group:SIR`) or metric names. */
  panels?: ExportPanels;
  /** A title drawn at the top left, e.g. the simulation's name. */
  title?: string;
  /** Stops the export; it then rejects with an AbortError. */
  signal?: AbortSignal;
}

export interface ExportProgress {
  /** Video frames done, of `frames`. */
  frame: number;
  frames: number;
}

/**
 * The caps (C17): about 2 minutes of video at 30 fps; GIFs of at most 600 frames and 800 pixels a side; still images
 * (PNG) of at most 1920 pixels a side.
 */
export const EXPORT_LIMITS = {
  videoFrames: 3600,
  gifFrames: 600,
  videoSide: 1920,
  gifSide: 800,
  imageSide: 1920,
  minSide: 64,
  videoFps: 60,
  gifFps: 50,
} as const;

export interface ExportPlan {
  format: VideoFormat;
  fps: number;
  width: number;
  height: number;
  /** Recorded frames shown, in order (sampled evenly when the range is longer than the cap). */
  count: number;
  from: number;
  to: number;
  /** The recorded frame shown as video frame j. */
  seq(j: number): number;
  /** Whether frames were skipped to fit the cap. */
  sampled: boolean;
}

/** The whole number an option must be. */
export function integer(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new RangeError(`${name} must be a whole number, not ${JSON.stringify(value)}`);
  }
  return value;
}

/** Refuses a choice of panels that isn't one. */
export function checkPanels(panels: unknown): void {
  if (panels === undefined || panels === 'all' || panels === 'spatial' || panels === 'charts') return;
  if (Array.isArray(panels) && panels.every((p) => typeof p === 'string')) return;
  throw new RangeError(`panels must be 'all', 'spatial', 'charts' or a list of names`);
}

/** The size asked for, or `normal`; the side that is left out follows from the other one, as `normal` has them. */
export function planSize(
  asked: { width?: number; height?: number },
  normal: readonly [number, number],
  maxSide: number,
  of = '',
): { width: number; height: number } {
  const [wide, high] = normal;
  let { width, height } = asked;
  if (width === undefined && height === undefined) [width, height] = normal;
  else if (width === undefined) width = Math.round((integer('height', height) * wide) / high);
  else if (height === undefined) height = Math.round((integer('width', width) * high) / wide);
  const size = { width: integer('width', width), height: integer('height', height) };
  for (const [name, side] of Object.entries(size)) {
    if (side < EXPORT_LIMITS.minSide || side > maxSide) {
      throw new RangeError(`${name} must be ${EXPORT_LIMITS.minSide} to ${maxSide} pixels${of}, not ${side}`);
    }
  }
  return size;
}

/**
 * Checks the options against the caps and works out the frames for a recording of `recorded` frames. Out-of-range
 * sizes and rates are errors; a frame range longer than the cap is sampled evenly down to it (keeping the first and
 * last frame), so the video plays faster rather than failing.
 */
export function planExport(options: ExportVideoOptions, recorded: number): ExportPlan {
  const format = options.format;
  if (format !== 'webm' && format !== 'mp4' && format !== 'gif') {
    throw new RangeError(`format must be webm, mp4 or gif, not ${JSON.stringify(format)}`);
  }
  checkPanels(options.panels);
  const gif = format === 'gif';
  const maxFps = gif ? EXPORT_LIMITS.gifFps : EXPORT_LIMITS.videoFps;
  const fps = integer('fps', options.fps ?? 30);
  if (fps < 1 || fps > maxFps) throw new RangeError(`fps must be 1 to ${maxFps} for ${format}, not ${fps}`);

  const normal = gif ? ([640, 360] as const) : ([1280, 720] as const);
  const maxSide = gif ? EXPORT_LIMITS.gifSide : EXPORT_LIMITS.videoSide;
  let { width, height } = planSize(options, normal, maxSide, ` for ${format}`);
  if (!gif) {
    // 4:2:0 video needs even sides.
    width -= width % 2;
    height -= height % 2;
  }

  if (recorded < 1) throw new RangeError('the recording has no frames to show');
  const from = integer('from', options.from ?? 0);
  const to = integer('to', options.to ?? recorded - 1);
  if (from < 0 || to >= recorded || from > to) {
    throw new RangeError(`from and to must be frames 0 to ${recorded - 1}, from <= to (got ${from} and ${to})`);
  }
  const span = to - from + 1;
  const cap = gif ? EXPORT_LIMITS.gifFrames : EXPORT_LIMITS.videoFrames;
  const count = Math.min(span, cap);
  const seq =
    count === span || count === 1
      ? (j: number) => from + j
      : (j: number) => from + Math.round((j * (span - 1)) / (count - 1));
  return { format, fps, width, height, count, from, to, seq, sampled: count < span };
}

/**
 * Which panels a selection keeps: `names` are what may select the panel, i.e. its channel name and `channel:<name>`, or
 * a chart's id (`group:SIR`, `metric:x`), title and metric names.
 */
export function selects(
  panels: ExportPanels | undefined,
  kind: 'spatial' | 'chart' | 'value',
  names: string[],
): boolean {
  if (panels === undefined || panels === 'all') return true;
  if (panels === 'spatial') return kind === 'spatial';
  if (panels === 'charts') return kind === 'chart';
  if (!Array.isArray(panels)) throw new RangeError(`panels must be 'all', 'spatial', 'charts' or a list of names`);
  return names.some((name) => panels.includes(name));
}
