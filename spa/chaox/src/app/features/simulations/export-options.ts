/**
 * The export options dialog's choices (C17): a video's format, size and title, and what is remembered of them.
 *
 * Sizes are presets within the player's caps (video sides up to 1920 pixels, GIFs up to 800), 16:9 like the player's
 * defaults, which are the medium ones. The last choice is kept per user in the browser's local storage, a convenience
 * only: storage may be unavailable (private windows) or hold anything, so it is read with care.
 */
import type { VideoFormat } from '@chaox/player';

export type SizePreset = 'small' | 'medium' | 'large';

export const SIZE_PRESETS: readonly SizePreset[] = ['small', 'medium', 'large'];

export interface VideoSize {
  width: number;
  height: number;
}

const VIDEO_SIZES: Record<SizePreset, VideoSize> = {
  small: { width: 640, height: 360 },
  medium: { width: 1280, height: 720 },
  large: { width: 1920, height: 1080 },
};

const GIF_SIZES: Record<SizePreset, VideoSize> = {
  small: { width: 480, height: 270 },
  medium: { width: 640, height: 360 },
  large: { width: 800, height: 450 },
};

/** A preset's pixels for a format (GIFs are smaller: they hold every pixel of every frame). */
export function presetSize(format: VideoFormat, preset: SizePreset): VideoSize {
  return (format === 'gif' ? GIF_SIZES : VIDEO_SIZES)[preset];
}

export const SIZE_LABELS: Record<SizePreset, string> = {
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
};

/** The most characters of a title (it is drawn on one line at the top of the video, and cut to fit there). */
export const MAX_TITLE = 120;

/** What the dialog remembers: the format, the size and whether to draw the title. */
export interface ExportChoice {
  format: VideoFormat;
  size: SizePreset;
  title: boolean;
}

/** The quick defaults: what the menu's video items make in one click. */
export const DEFAULT_CHOICE: ExportChoice = { format: 'webm', size: 'medium', title: true };

const KEY = 'chaox.exportOptions';

/** Each user's own choice (people may share a browser profile). */
export function choiceKey(userId: string | null): string {
  return userId ? `${KEY}:${userId}` : KEY;
}

const FORMATS: readonly VideoFormat[] = ['webm', 'mp4', 'gif'];

/** The stored choice, or null when there is none or it isn't one (another version, edited by hand, ...). */
export function readChoice(storage: Storage | null | undefined, key: string): ExportChoice | null {
  let text: string | null;
  try {
    text = storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
  if (!text) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { format, size, title } = value as Record<string, unknown>;
  if (!FORMATS.includes(format as VideoFormat)) return null;
  if (!SIZE_PRESETS.includes(size as SizePreset)) return null;
  if (typeof title !== 'boolean') return null;
  return { format: format as VideoFormat, size: size as SizePreset, title };
}

export function writeChoice(
  storage: Storage | null | undefined,
  key: string,
  choice: ExportChoice
): void {
  try {
    storage?.setItem(
      key,
      JSON.stringify({ format: choice.format, size: choice.size, title: choice.title })
    );
  } catch {
    // Storage can be unavailable or full; remembering is a convenience.
  }
}

/** The stored choice for this browser's formats: one it can't make falls back to the first it can. */
export function initialChoice(
  stored: ExportChoice | null,
  formats: readonly VideoFormat[]
): ExportChoice {
  const choice = stored ?? DEFAULT_CHOICE;
  const available = formats.length > 0 ? formats : (['gif'] as VideoFormat[]);
  return available.includes(choice.format) ? choice : { ...choice, format: available[0]! };
}
