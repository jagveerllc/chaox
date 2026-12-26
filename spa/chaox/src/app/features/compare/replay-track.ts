import type { RunInfo } from '@chaox/player';
import type { RecordingFetcher } from '@/player/player-host';

export interface ReplayTrack {
  label: string;
  color: string;
  manifest: Record<string, unknown>;
  fetch: RecordingFetcher;
  dt: number;
  end: number;
  stride: number;
}

/** Use the recording, not the original request. Missing dt, malformed frame ranges or a
 * nonuniform time axis cannot safely be synchronized by step. */
export function timeline(info: RunInfo): Pick<ReplayTrack, 'dt' | 'end' | 'stride'> {
  const { dt, frameCount, stepsCompleted, t, chunks } = info;
  const last = chunks.at(-1)?.lastStep;
  if (
    dt === null ||
    dt <= 0 ||
    !Number.isFinite(dt) ||
    frameCount < 2 ||
    stepsCompleted === null ||
    !Number.isSafeInteger(stepsCompleted) ||
    stepsCompleted < 1 ||
    !Number.isSafeInteger(last) ||
    last === undefined ||
    last < 1 ||
    last > stepsCompleted ||
    chunks[0]?.firstStep !== 0 ||
    !Number.isFinite(dt * stepsCompleted) ||
    (t !== null && Math.abs(t - dt * stepsCompleted) > 1e-8 * dt * stepsCompleted)
  )
    throw new Error('The recording has no shared time scale or too few frames.');
  return { dt, end: dt * last, stride: Math.max(1, Math.round(last / (frameCount - 1))) };
}

/** Never round forward to a future step. Allow only roundoff around an exact multiple. */
export function stepAtTime(t: number, track: Pick<ReplayTrack, 'dt' | 'end'>): number {
  const step = Math.min(track.end, Math.max(0, t)) / track.dt;
  return Math.floor(step + Math.min(1e-7, Number.EPSILON * Math.max(1, step) * 2));
}

/** Advance whole ticks by index. Repeatedly adding decimal dt can leave the
 * clock just short of a frame and skip the next one, even at normal speeds.
 * Seeking between ticks keeps the chosen offset. */
export function moveInterval(time: number, interval: number, direction: 1 | -1): number {
  const tick = time / interval;
  const index = Math.round(tick);
  return Math.abs(tick - index) <= Number.EPSILON * Math.max(1, index) * 2
    ? (index + direction) * interval
    : time + direction * interval;
}
