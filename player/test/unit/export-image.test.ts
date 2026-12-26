// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AbortError, EXPORT_LIMITS, Player, recordingFromFiles } from '../../src';
import { planImage } from '../../src/export/image';
import { buildRecording } from '../fixtures/encoder';
import { scenario } from '../fixtures/scenario';

beforeAll(() => {
  // jsdom has no canvas: the player keeps its DOM and skips drawing.
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as HTMLCanvasElement['getContext'];
});

describe('planImage', () => {
  it('defaults to the last frame at 640 x 400', () => {
    expect(planImage({}, 61)).toEqual({ width: 640, height: 400, frame: 60 });
    expect(planImage({ frame: 0 }, 61)).toEqual({ width: 640, height: 400, frame: 0 });
  });

  it('keeps 16:10 when given one side', () => {
    expect(planImage({ width: 480 }, 3)).toMatchObject({ width: 480, height: 300 });
    expect(planImage({ height: 200 }, 3)).toMatchObject({ width: 320, height: 200 });
    expect(planImage({ width: 641, height: 361 }, 3)).toMatchObject({ width: 641, height: 361 });
  });

  it('refuses sizes, frames and panels out of bounds, with messages that say why', () => {
    const bad: [Parameters<typeof planImage>[0], number, RegExp][] = [
      [{ width: EXPORT_LIMITS.imageSide + 1 }, 3, /width must be 64 to 1920 pixels/],
      [{ width: 32, height: 32 }, 3, /64 to 1920/],
      [{ width: 640.5 }, 3, /whole number/],
      [{ frame: 3 }, 3, /frame must be 0 to 2/],
      [{ frame: -1 }, 3, /frame must be 0 to 2/],
      [{ frame: 1.5 }, 3, /frame must be a whole number/],
      [{ panels: 'some' as 'all' }, 3, /panels must be/],
      [{}, 0, /no frames/],
    ];
    for (const [options, recorded, message] of bad) {
      expect(() => planImage(options, recorded)).toThrow(RangeError);
      expect(() => planImage(options, recorded)).toThrow(message);
    }
  });
});

describe('Player.exportImage', () => {
  let player: Player | null = null;
  afterEach(() => {
    player?.destroy();
    player = null;
  });

  it('needs a loaded recording', async () => {
    player = new Player(document.createElement('div'));
    await expect(player.exportImage()).rejects.toThrow(/needs a loaded recording/);
    player.reset({ channels: { order: [], items: {} } });
    await expect(player.exportImage()).rejects.toThrow(/needs a loaded recording/);
  });

  it('checks the options against the recording before drawing anything', async () => {
    player = new Player(document.createElement('div'));
    await player.loadRecording(recordingFromFiles(buildRecording({ ...scenario(20), framesPerChunk: 10 })));
    await expect(player.exportImage({ frame: 21 })).rejects.toThrow(/frame must be 0 to 20/);
    await expect(player.exportImage({ width: 2000 })).rejects.toThrow(RangeError);
  });

  it('rejects with an AbortError after destroy(), or when its signal aborts', async () => {
    player = new Player(document.createElement('div'));
    await player.loadRecording(recordingFromFiles(buildRecording({ ...scenario(5) })));
    await expect(player.exportImage({ signal: AbortSignal.abort() })).rejects.toThrow(AbortError);
    player.destroy();
    await expect(player.exportImage()).rejects.toThrow(AbortError);
  });
});
