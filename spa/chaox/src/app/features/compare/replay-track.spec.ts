import { moveInterval, stepAtTime, timeline } from './replay-track';
import type { RunInfo } from '@chaox/player';

describe('linked playback', () => {
  const info = {
    dt: 0.1,
    stepsCompleted: 100,
    t: 10,
    frameCount: 21,
    chunks: [{ firstStep: 0, lastStep: 100 }],
  } as RunInfo;
  it('uses the recorded horizon and stride, never the requested duration', () => {
    expect(timeline(info)).toEqual({ dt: 0.1, end: 10, stride: 5 });
    expect(timeline({ ...info, chunks: [{ ...info.chunks[0], lastStep: 95 }] }).end).toBe(9.5);
  });
  it('allows floating point roundoff at a step boundary, never a later step', () => {
    const track = timeline(info);
    expect(stepAtTime(0.3, track)).toBe(3);
    expect(stepAtTime(0.29999, track)).toBe(2);
    expect(stepAtTime(1.99, { dt: 0.5, end: 5 })).toBe(3);
    expect(stepAtTime(-1, track)).toBe(0);
    expect(stepAtTime(11, track)).toBe(100);
  });
  it('advances decimal intervals without repeating or skipping a frame', () => {
    const track = { dt: 0.1, end: 100 };
    let time = 0;
    for (let step = 1; step <= 1000; step++) {
      time = moveInterval(time, track.dt, 1);
      expect(stepAtTime(time, track)).toBe(step);
    }
    for (let step = 999; step >= 0; step--) {
      time = moveInterval(time, track.dt, -1);
      expect(stepAtTime(time, track)).toBe(step);
    }
    expect(moveInterval(0.125, 0.1, 1)).toBeCloseTo(0.225);
  });

  it('rejects inconsistent and incomplete axes', () => {
    for (const invalid of [
      { dt: null },
      { dt: 0 },
      { dt: NaN },
      { frameCount: 1 },
      { chunks: [] },
      { stepsCompleted: 95 },
      { t: 4 },
    ]) {
      expect(() => timeline({ ...info, ...invalid })).toThrow();
    }
  });
});
