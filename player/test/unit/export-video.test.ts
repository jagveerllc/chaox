// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AbortError,
  EXPORT_LIMITS,
  Player,
  UnsupportedError,
  exportFormats,
  exportPanels,
  recordingFromFiles,
} from '../../src';
import { planExport, selects } from '../../src/export/plan';
import { MAX_CHANNELS } from '../../src/layout';
import { avcLevel, createSink, encodeFrames, type FrameSink } from '../../src/export/video';
import { buildRecording } from '../fixtures/encoder';
import { scenario } from '../fixtures/scenario';

beforeAll(() => {
  // jsdom has no canvas: the player keeps its DOM and skips drawing.
  HTMLCanvasElement.prototype.getContext = (() => null) as unknown as HTMLCanvasElement['getContext'];
});

describe('planExport', () => {
  it('defaults to 30 fps, 1280 x 720 video or 640 x 360 GIF, every frame', () => {
    const video = planExport({ format: 'webm' }, 61);
    expect(video).toMatchObject({ fps: 30, width: 1280, height: 720, count: 61, from: 0, to: 60, sampled: false });
    expect([0, 1, 60].map(video.seq)).toEqual([0, 1, 60]);
    expect(planExport({ format: 'gif' }, 61)).toMatchObject({ width: 640, height: 360 });
  });

  it('keeps 16:9 when given one side, and makes video sides even', () => {
    expect(planExport({ format: 'mp4', width: 960 }, 10)).toMatchObject({ width: 960, height: 540 });
    expect(planExport({ format: 'mp4', height: 405 }, 10)).toMatchObject({ width: 720, height: 404 });
    expect(planExport({ format: 'webm', width: 641, height: 361 }, 10)).toMatchObject({ width: 640, height: 360 });
    expect(planExport({ format: 'gif', width: 641, height: 361 }, 10)).toMatchObject({ width: 641, height: 361 });
  });

  it('shows the frames from..to', () => {
    const plan = planExport({ format: 'gif', from: 10, to: 19 }, 61);
    expect(plan).toMatchObject({ count: 10, from: 10, to: 19 });
    expect(Array.from({ length: 10 }, (_, j) => plan.seq(j))).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it('samples a longer range evenly down to the cap, keeping the first and last frame', () => {
    const gif = planExport({ format: 'gif' }, 2000);
    expect(gif).toMatchObject({ count: EXPORT_LIMITS.gifFrames, sampled: true });
    expect(gif.seq(0)).toBe(0);
    expect(gif.seq(gif.count - 1)).toBe(1999);
    const seqs = Array.from({ length: gif.count }, (_, j) => gif.seq(j));
    expect(new Set(seqs).size).toBe(gif.count); // no frame twice
    expect(seqs.every((s, j) => j === 0 || s > seqs[j - 1]!)).toBe(true);
    const video = planExport({ format: 'webm', from: 100, to: 9099 }, 10_000);
    expect(video).toMatchObject({ count: EXPORT_LIMITS.videoFrames, sampled: true });
    expect([video.seq(0), video.seq(video.count - 1)]).toEqual([100, 9099]);
    expect(planExport({ format: 'webm' }, EXPORT_LIMITS.videoFrames).sampled).toBe(false);
  });

  it('refuses sizes, rates and ranges out of bounds, with messages that say why', () => {
    const bad: [Parameters<typeof planExport>[0], RegExp][] = [
      [{ format: 'avi' as 'gif' }, /format must be webm, mp4 or gif/],
      [{ format: 'gif', width: 801 }, /width must be 64 to 800 pixels for gif/],
      [{ format: 'gif', height: 900, width: 400 }, /height must be 64 to 800/],
      [{ format: 'webm', width: 3840, height: 2160 }, /width must be 64 to 1920/],
      [{ format: 'webm', width: 32, height: 32 }, /64 to 1920/],
      [{ format: 'webm', width: 640.5, height: 360 }, /whole number/],
      [{ format: 'webm', fps: 0 }, /fps must be 1 to 60 for webm/],
      [{ format: 'webm', fps: 61 }, /fps must be 1 to 60/],
      [{ format: 'gif', fps: 60 }, /fps must be 1 to 50 for gif/],
      [{ format: 'webm', fps: 29.97 }, /fps must be a whole number/],
      [{ format: 'webm', from: 5, to: 4 }, /from <= to/],
      [{ format: 'webm', to: 61 }, /frames 0 to 60/],
      [{ format: 'webm', from: -1 }, /frames 0 to 60/],
      [{ format: 'webm', panels: 'maps' as 'all' }, /panels must be/],
      [{ format: 'webm', panels: [3] as unknown as string[] }, /panels must be/],
    ];
    for (const [options, message] of bad) expect(() => planExport(options, 61)).toThrow(message);
    expect(() => planExport({ format: 'webm' }, 0)).toThrow(/no frames/);
  });
});

describe('selects', () => {
  it('keeps every panel, the spatial ones, the charts, or the named ones', () => {
    expect(selects(undefined, 'value', ['x'])).toBe(true);
    expect(selects('all', 'chart', ['x'])).toBe(true);
    expect(selects('spatial', 'spatial', ['x'])).toBe(true);
    expect(selects('spatial', 'chart', ['x'])).toBe(false);
    expect(selects('charts', 'chart', ['x'])).toBe(true);
    expect(selects('charts', 'value', ['x'])).toBe(false);
    expect(selects(['flock', 'group:SIR'], 'chart', ['group:SIR', 'SIR', 'S'])).toBe(true);
    expect(selects(['flock'], 'chart', ['group:SIR', 'SIR', 'S'])).toBe(false);
  });
});

describe('exportPanels', () => {
  it('lists the panels a video lays out, with the ids that select exactly them', () => {
    expect(exportPanels(scenario(2).channels)).toEqual([
      { id: 'channel:flock', kind: 'spatial', title: 'flock', channel: 'points' },
      { id: 'channel:contacts', kind: 'spatial', title: 'contacts', channel: 'network' },
      { id: 'channel:heat', kind: 'spatial', title: 'heat', channel: 'grid' },
      { id: 'channel:landmarks', kind: 'spatial', title: 'landmarks', channel: 'points' },
      { id: 'channel:districts', kind: 'spatial', title: 'districts', channel: 'shapes' },
      { id: 'group:SIR', kind: 'chart', title: 'SIR' },
      { id: 'metric:mean speed', kind: 'chart', title: 'mean speed' },
      { id: 'channel:states', kind: 'chart', title: 'states' },
      { id: 'channel:speeds', kind: 'chart', title: 'speeds' },
      { id: 'channel:stats', kind: 'value', title: 'stats' },
    ]);
    expect(exportPanels({ order: [], items: {} })).toEqual([]);
  });

  it('lists at most the 256 channels the player lays out, as it does', () => {
    const names = Array.from({ length: 300 }, (_, i) => `v${i}`);
    const index = { order: names, items: Object.fromEntries(names.map((n) => [n, { kind: 'value' }])) };
    const panels = exportPanels(index);
    expect(panels).toHaveLength(MAX_CHANNELS);
    expect(panels.at(-1)).toEqual({ id: 'channel:v255', kind: 'value', title: 'v255' });
  });

  it("selects a channel by its id even when a chart's group has its name", () => {
    // Points called "agents" and metrics grouped as "agents": the channel's id picks the points only.
    const spatial = ['agents', 'channel:agents'];
    const chart = ['group:agents', 'agents', 'count'];
    expect(selects(['channel:agents'], 'spatial', spatial)).toBe(true);
    expect(selects(['channel:agents'], 'chart', chart)).toBe(false);
    expect(selects(['group:agents'], 'spatial', spatial)).toBe(false);
    expect(selects(['group:agents'], 'chart', chart)).toBe(true);
    // A bare name still picks both, as before.
    expect(selects(['agents'], 'spatial', spatial) && selects(['agents'], 'chart', chart)).toBe(true);
  });
});

describe('avcLevel', () => {
  it('picks the smallest H.264 level for the size and rate', () => {
    expect(avcLevel(640, 360, 30)).toBe(0x1e); // 3.0
    expect(avcLevel(1280, 720, 30)).toBe(0x1f); // 3.1
    expect(avcLevel(1280, 720, 60)).toBe(0x20); // 3.2
    expect(avcLevel(1920, 1080, 30)).toBe(0x28); // 4.0
    expect(avcLevel(1920, 1080, 60)).toBe(0x2a); // 4.2
  });
});

/** A sink that records what it got. */
function fakeSink(options: { failAt?: number } = {}): FrameSink & { added: number[]; closed: boolean } {
  const sink = {
    added: [] as number[],
    closed: false,
    async add(j: number) {
      if (j === options.failAt) throw new Error('encoder broke');
      sink.added.push(j);
    },
    async finish() {
      return new Blob([new Uint8Array(sink.added.length)]);
    },
    close() {
      sink.closed = true;
    },
  };
  return sink;
}

describe('encodeFrames', () => {
  it('draws and adds every frame in order, reporting progress', async () => {
    const drawn: number[] = [];
    const progress: [number, number][] = [];
    const sink = fakeSink();
    const blob = await encodeFrames(5, async (j) => void drawn.push(j), sink, {
      onProgress: (p) => progress.push([p.frame, p.frames]),
    });
    expect(blob.size).toBe(5);
    expect(drawn).toEqual([0, 1, 2, 3, 4]);
    expect(sink.added).toEqual([0, 1, 2, 3, 4]);
    expect(progress).toEqual([
      [1, 5],
      [2, 5],
      [3, 5],
      [4, 5],
      [5, 5],
    ]);
    expect(sink.closed).toBe(false);
  });

  it('stops at an abort: no frame after it is drawn, the sink is closed, and it rejects with an AbortError', async () => {
    const controller = new AbortController();
    const drawn: number[] = [];
    const sink = fakeSink();
    const result = encodeFrames(
      100,
      async (j) => {
        drawn.push(j);
        if (j === 3) controller.abort();
      },
      sink,
      { signal: controller.signal },
    );
    await expect(result).rejects.toThrow(AbortError);
    expect(drawn).toEqual([0, 1, 2, 3]);
    expect(sink.added).toEqual([0, 1, 2]);
    expect(sink.closed).toBe(true);
  });

  it('rejects at once on an abort while a frame is being drawn, even if the draw never ends', async () => {
    const controller = new AbortController();
    const sink = fakeSink();
    const result = encodeFrames(
      10,
      (j) => (j === 2 ? new Promise<void>(() => setTimeout(() => controller.abort(), 5)) : Promise.resolve()),
      sink,
      { signal: controller.signal },
    );
    await expect(result).rejects.toThrow(AbortError);
    expect(sink.closed).toBe(true);
    await expect(encodeFrames(3, async () => undefined, fakeSink(), { signal: AbortSignal.abort() })).rejects.toThrow(
      AbortError,
    );
  });

  it('closes the sink and passes on its errors', async () => {
    const sink = fakeSink({ failAt: 2 });
    await expect(encodeFrames(5, async () => undefined, sink)).rejects.toThrow('encoder broke');
    expect(sink.closed).toBe(true);
    const failing = fakeSink();
    await expect(
      encodeFrames(
        5,
        async (j) => {
          if (j === 1) throw new Error('chunk 3 is corrupt');
        },
        failing,
      ),
    ).rejects.toThrow('chunk 3 is corrupt');
    expect(failing.closed).toBe(true);
  });
});

describe('without WebCodecs', () => {
  const canvas = () => document.createElement('canvas');

  it('fails WebM and MP4 with an UnsupportedError that suggests a GIF, and still offers GIF', async () => {
    expect(typeof globalThis.VideoEncoder).toBe('undefined');
    for (const format of ['webm', 'mp4'] as const) {
      const plan = planExport({ format }, 10);
      const error = await createSink(plan, canvas(), {} as CanvasRenderingContext2D).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UnsupportedError);
      expect((error as Error).name).toBe('UnsupportedError');
      expect((error as Error).message).toMatch(/GIF/);
    }
    await expect(exportFormats()).resolves.toEqual(['gif']);
  });

  it('says WebCodecs needs a secure page when the page is not one', async () => {
    vi.stubGlobal('isSecureContext', false);
    try {
      const error = await createSink(
        planExport({ format: 'webm' }, 10),
        canvas(),
        {} as CanvasRenderingContext2D,
      ).catch((e: unknown) => e);
      expect((error as Error).message).toMatch(/secure \(https or localhost\)/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers only the formats whose encoders say they are supported', async () => {
    const supported = new Set(['vp8', 'avc1.42e01f']);
    vi.stubGlobal('VideoFrame', function VideoFrame() {});
    vi.stubGlobal('VideoEncoder', {
      isConfigSupported: async (config: { codec: string }) => ({ supported: supported.has(config.codec) }),
    });
    try {
      await expect(exportFormats()).resolves.toEqual(['webm', 'mp4', 'gif']);
      supported.delete('avc1.42e01f');
      await expect(exportFormats()).resolves.toEqual(['webm', 'gif']);
      const error = await createSink(planExport({ format: 'mp4' }, 10), canvas(), {} as CanvasRenderingContext2D).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UnsupportedError);
      expect((error as Error).message).toMatch(/H\.264/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Player.exportVideo', () => {
  let player: Player | null = null;
  afterEach(() => {
    player?.destroy();
    player = null;
  });

  it('needs a loaded recording', async () => {
    player = new Player(document.createElement('div'));
    await expect(player.exportVideo({ format: 'gif' })).rejects.toThrow(/needs a loaded recording/);
    player.reset({ channels: { order: [], items: {} } });
    await expect(player.exportVideo({ format: 'gif' })).rejects.toThrow(/needs a loaded recording/);
  });

  it('checks the options against the recording before drawing anything', async () => {
    player = new Player(document.createElement('div'));
    await player.loadRecording(recordingFromFiles(buildRecording({ ...scenario(20), framesPerChunk: 10 })));
    await expect(player.exportVideo({ format: 'gif', to: 21 })).rejects.toThrow(/frames 0 to 20/);
    await expect(player.exportVideo({ format: 'gif', width: 2000 })).rejects.toThrow(RangeError);
  });

  it('rejects with an AbortError after destroy()', async () => {
    player = new Player(document.createElement('div'));
    await player.loadRecording(recordingFromFiles(buildRecording({ ...scenario(5) })));
    player.destroy();
    await expect(player.exportVideo({ format: 'gif' })).rejects.toThrow(AbortError);
  });
});
