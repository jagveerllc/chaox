/**
 * Exports in headless Chromium against the built bundle (C17): WebM and MP4 through WebCodecs and the bundled
 * muxers, played back by the browser's own <video>; GIFs decoded by the browser's ImageDecoder; caps, panels,
 * progress, abort, and a missing WebCodecs.
 */

import { expect, test, type Page } from '@playwright/test';
import type * as Api from '../../src/index';
import { interopNames, setup } from './harness';

declare global {
  interface Window {
    blob: Blob;
    /** Plays a video blob and returns its metadata and pixel statistics of the frames at `times` (seconds). */
    probeVideo: (
      blob: Blob,
      times: number[],
    ) => Promise<{ duration: number; width: number; height: number; frames: { fraction: number; hash: number }[] }>;
    /** Decodes a GIF blob with ImageDecoder. */
    probeGif: (
      blob: Blob,
      frames: number[],
    ) => Promise<{
      count: number;
      width: number;
      height: number;
      duration: number;
      frames: { fraction: number; hash: number }[];
    }>;
    findColor: (index: number, rgb: [number, number, number]) => { x: number; y: number; count: number } | null;
  }
}

async function load(page: Page, name = 'kitchen'): Promise<void> {
  await setup(page);
  await page.evaluate(async (name) => {
    await window.player.loadRecording(window.P.recordingFromUrl(`/runs/${name}/`));
    const canvases: HTMLCanvasElement[] = [];
    // Share of pixels that differ clearly from the most common (background) color, and a hash of the frame.
    const stats = (canvas: HTMLCanvasElement) => {
      const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      const counts = new Map<number, number>();
      let hash = 0;
      for (let i = 0; i < data.length; i += 4) {
        const key = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
        counts.set(key, (counts.get(key) ?? 0) + 1);
        hash = (Math.imul(hash, 31) + (key >> 4)) | 0; // coarse, so codec noise rarely matters
      }
      const bg = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      let differ = 0;
      for (let i = 0; i < data.length; i += 4) {
        const d =
          Math.abs(data[i]! - ((bg >> 16) & 255)) +
          Math.abs(data[i + 1]! - ((bg >> 8) & 255)) +
          Math.abs(data[i + 2]! - (bg & 255));
        if (d > 60) differ++;
      }
      return { fraction: differ / (canvas.width * canvas.height), hash };
    };
    const keep = (draw: (c: CanvasRenderingContext2D) => void, w: number, h: number) => {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      draw(canvas.getContext('2d', { willReadFrequently: true })!);
      canvases.push(canvas);
      return stats(canvas);
    };
    window.probeVideo = async (blob, times) => {
      canvases.length = 0;
      const video = document.createElement('video');
      video.muted = true;
      video.src = URL.createObjectURL(blob);
      await new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve();
        video.onerror = () => reject(new Error(`the video doesn't play: ${video.error?.message}`));
      });
      const frames = [];
      for (const time of times) {
        video.currentTime = time;
        await new Promise((resolve) => (video.onseeked = resolve));
        // On a busy machine the frame can be there to draw only a moment after `seeked`.
        const deadline = performance.now() + 5_000;
        let frame;
        do {
          await new Promise((resolve) => setTimeout(resolve, 20));
          frame = keep((c) => c.drawImage(video, 0, 0), video.videoWidth, video.videoHeight);
        } while (frame.fraction === 0 && performance.now() < deadline);
        frames.push(frame);
      }
      return { duration: video.duration, width: video.videoWidth, height: video.videoHeight, frames };
    };
    window.probeGif = async (blob, indexes) => {
      canvases.length = 0;
      const decoder = new ImageDecoder({ data: blob.stream(), type: 'image/gif' });
      await decoder.tracks.ready;
      await decoder.completed;
      const count = decoder.tracks.selectedTrack!.frameCount;
      let duration = 0;
      for (let i = 0; i < count; i++) duration += (await decoder.decode({ frameIndex: i })).image.duration ?? 0;
      const frames = [];
      let width = 0;
      let height = 0;
      for (const frameIndex of indexes) {
        const { image } = await decoder.decode({ frameIndex });
        width = image.displayWidth;
        height = image.displayHeight;
        frames.push(keep((c) => c.drawImage(image, 0, 0), width, height));
        image.close();
      }
      return { count, width, height, duration: duration / 1e6, frames };
    };
    window.findColor = (index, [r, g, b]) => {
      const canvas = canvases[index]!;
      const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
      let sx = 0;
      let sy = 0;
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i]! - r) + Math.abs(data[i + 1]! - g) + Math.abs(data[i + 2]! - b) <= 40) {
          sx += (i / 4) % canvas.width;
          sy += Math.floor(i / 4 / canvas.width);
          count++;
        }
      }
      return count ? { x: sx / count, y: sy / count, count } : null;
    };
  }, name);
}

test('exports WebM that the browser plays: duration, size and frames of the recording', async ({ page }) => {
  await load(page);
  const size = await page.evaluate(async () => {
    window.blob = await window.player.exportVideo({ format: 'webm', title: 'Kitchen sink' });
    return { size: window.blob.size, type: window.blob.type };
  });
  expect(size.type).toBe('video/webm');
  const probe = await page.evaluate(() => window.probeVideo(window.blob, [0.2, 1.8]));
  expect(probe.width).toBe(1280);
  expect(probe.height).toBe(720);
  expect(probe.duration).toBeCloseTo(61 / 30, 1); // one recorded frame per video frame, at 30 fps
  for (const frame of probe.frames) expect(frame.fraction).toBeGreaterThan(0.02);
  expect(probe.frames[0]!.hash).not.toBe(probe.frames[1]!.hash); // it moves
});

test('exports MP4 (H.264) that the browser plays, where it can encode H.264', async ({ page }) => {
  await load(page);
  const formats = await page.evaluate(() => window.P.exportFormats());
  expect(formats).toContain('webm');
  expect(formats).toContain('gif');
  test.skip(!formats.includes('mp4'), 'this Chromium build has no H.264 encoder');
  const type = await page.evaluate(async () => {
    window.blob = await window.player.exportVideo({ format: 'mp4', width: 960, fps: 24 });
    return window.blob.type;
  });
  expect(type).toBe('video/mp4');
  const probe = await page.evaluate(() => window.probeVideo(window.blob, [0.5, 2.4]));
  expect([probe.width, probe.height]).toEqual([960, 540]);
  expect(probe.duration).toBeCloseTo(61 / 24, 1);
  for (const frame of probe.frames) expect(frame.fraction).toBeGreaterThan(0.02);
  expect(probe.frames[0]!.hash).not.toBe(probe.frames[1]!.hash);
});

test('exports a GIF that decodes: a frame per recorded frame, 640 x 360, on time', async ({ page }) => {
  await load(page);
  const probe = await page.evaluate(async () => {
    window.blob = await window.player.exportVideo({ format: 'gif', fps: 20 });
    return window.probeGif(window.blob, [0, 30, 60]);
  });
  expect(await page.evaluate(() => window.blob.type)).toBe('image/gif');
  expect(probe.count).toBe(61);
  expect([probe.width, probe.height]).toEqual([640, 360]);
  expect(probe.duration).toBeCloseTo(61 / 20, 1);
  for (const frame of probe.frames) expect(frame.fraction).toBeGreaterThan(0.02);
  expect(new Set(probe.frames.map((f) => f.hash)).size).toBe(3);
});

test('exports the frames from..to, and only the panels asked for', async ({ page }) => {
  await load(page);
  const range = await page.evaluate(async () => {
    const blob = await window.player.exportVideo({ format: 'gif', from: 10, to: 19 });
    return (await window.probeGif(blob, [0])).count;
  });
  expect(range).toBe(10);
  // Only the landmarks: A (10, 10) is tomato, C (50, 90) sky blue, so y up puts A low and C high.
  const marks = await page.evaluate(async () => {
    const blob = await window.player.exportVideo({ format: 'gif', panels: ['landmarks'], width: 400, height: 400 });
    await window.probeGif(blob, [0]);
    return { a: window.findColor(0, [255, 99, 71]), c: window.findColor(0, [56, 189, 248]) };
  });
  expect(marks.a && marks.c).toBeTruthy();
  expect(marks.a!.y).toBeGreaterThan(marks.c!.y);
  expect(marks.a!.x).toBeLessThan(marks.c!.x);
  // The charts alone draw their series (S is the first series color, cyan); spatial panels alone don't.
  const charts = await page.evaluate(async () => {
    const out: Record<string, number> = {};
    for (const panels of ['charts', 'spatial'] as const) {
      await window.probeGif(await window.player.exportVideo({ format: 'gif', panels, to: 5 }), [5]);
      out[panels] = window.findColor(0, [34, 211, 238])?.count ?? 0;
    }
    return out;
  });
  expect(charts['charts']).toBeGreaterThan(50);
  expect(charts['spatial']).toBe(0);
  // By the ids exportPanels lists: the SIR chart only, and the landmarks only.
  const byId = await page.evaluate(async () => {
    const out: Record<string, number> = {};
    for (const id of ['group:SIR', 'channel:landmarks']) {
      await window.probeGif(await window.player.exportVideo({ format: 'gif', panels: [id], to: 5 }), [5]);
      out[id] = window.findColor(0, [34, 211, 238])?.count ?? 0;
    }
    return out;
  });
  expect(byId['group:SIR']).toBeGreaterThan(50);
  expect(byId['channel:landmarks']).toBe(0);
  const none = await page.evaluate(() =>
    window.player.exportVideo({ format: 'gif', panels: ['no such channel'] }).then(
      () => 'resolved',
      (e: Error) => `${e.name}: ${e.message}`,
    ),
  );
  expect(none).toMatch(/RangeError: no panels match/);
});

test('reports progress and stops when aborted', async ({ page }) => {
  await load(page);
  const out = await page.evaluate(async () => {
    const controller = new AbortController();
    const progress: number[] = [];
    const error = await window.player
      .exportVideo({ format: 'webm', signal: controller.signal }, (p) => {
        progress.push(p.frame);
        if (p.frame === 10) controller.abort();
      })
      .then(
        () => null,
        (e: Error) => e.name,
      );
    await new Promise((r) => setTimeout(r, 200));
    const done: number[] = [];
    await window.player.exportVideo({ format: 'gif', to: 7 }, (p) => done.push(p.frame + p.frames / 1000));
    return { error, progress, done };
  });
  expect(out.error).toBe('AbortError');
  expect(out.progress).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(out.done).toEqual([1.008, 2.008, 3.008, 4.008, 5.008, 6.008, 7.008, 8.008]);
});

test('aborts when the player loads another recording or is destroyed', async ({ page }) => {
  await load(page);
  const out = await page.evaluate(async () => {
    const first = window.player.exportVideo({ format: 'gif' }).then(
      () => 'resolved',
      (e: Error) => e.name,
    );
    await new Promise((r) => setTimeout(r, 30));
    await window.player.loadRecording(window.P.recordingFromUrl('/runs/kitchen/'));
    const second = window.player.exportVideo({ format: 'gif' }).then(
      () => 'resolved',
      (e: Error) => e.name,
    );
    await new Promise((r) => setTimeout(r, 30));
    window.player.destroy();
    return [await first, await second];
  });
  expect(out).toEqual(['AbortError', 'AbortError']);
});

test('without WebCodecs, video fails with a clear error and GIF still works', async ({ page }) => {
  await load(page);
  const out = await page.evaluate(async () => {
    const saved = { VideoEncoder: window.VideoEncoder, VideoFrame: window.VideoFrame };
    delete (window as Partial<Window & typeof globalThis>).VideoEncoder;
    try {
      const error = await window.player.exportVideo({ format: 'webm' }).then(
        () => null,
        (e: Error) => ({ name: e.name, message: e.message, isClass: e instanceof window.P.UnsupportedError }),
      );
      const formats = await window.P.exportFormats();
      const gif = await window.player.exportVideo({ format: 'gif', to: 3 });
      return { error, formats, gif: gif.size };
    } finally {
      Object.assign(window, saved);
    }
  });
  expect(out.error).toMatchObject({ name: 'UnsupportedError', isClass: true });
  expect(out.error!.message).toMatch(/WebCodecs/);
  expect(out.formats).toEqual(['gif']);
  expect(out.gif).toBeGreaterThan(1000);
});

test('reads each chunk once, in order, at most a chunk ahead of the frame it encodes', async ({ page }) => {
  await load(page);
  const log = await page.evaluate(async () => {
    const inner = window.P.recordingFromUrl('/runs/kitchen/');
    let frame = 0;
    const fetches: [string, number][] = [];
    const source: Api.RecordingSource = {
      runJson: (o) => inner.runJson(o),
      file: (path, o) => {
        fetches.push([path, frame]);
        return inner.file(path, o);
      },
    };
    await window.player.loadRecording(source);
    fetches.length = 0;
    await window.player.exportVideo({ format: 'gif' }, (p) => (frame = p.frame));
    return fetches;
  });
  // 61 frames in chunks of 20: the exporter reads them again, once each, the next one from halfway through a chunk.
  expect(log.map(([path]) => path)).toEqual([
    'frames/000000.cxf.gz',
    'frames/000001.cxf.gz',
    'frames/000002.cxf.gz',
    'frames/000003.cxf.gz',
  ]);
  log.forEach(([, frame], chunk) => expect(frame).toBeGreaterThanOrEqual(Math.max(0, chunk * 20 - 20)));
});

test("exports the runtime's own recordings", async ({ page }) => {
  test.skip(interopNames.length === 0, 'no interop recordings');
  await setup(page);
  for (const name of interopNames) {
    const out = await page.evaluate(async (name) => {
      const source = window.P.recordingFromUrl(`/runs/interop_${name}/`);
      await window.player.loadRecording(source);
      const runJson = (await source.runJson()) as { frames: { count: number } };
      const video = await window.player.exportVideo({ format: 'webm', width: 640 });
      const zip = await window.P.exportRecording(source);
      return { frames: runJson.frames.count, video: video.size, zip: zip.size };
    }, name);
    expect(out.video, name).toBeGreaterThan(1000);
    expect(out.zip, name).toBeGreaterThan(1000);
  }
});

test('exports one frame as a PNG that decodes: the last by default, at 640 x 400', async ({ page }) => {
  await load(page);
  const out = await page.evaluate(async () => {
    const probe = async (blob: Blob) => {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let hash = 0;
      const colors = new Set<number>();
      for (let i = 0; i < data.length; i += 4) {
        const key = (data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!;
        colors.add(key);
        hash = (Math.imul(hash, 31) + key) | 0;
      }
      return { width: bitmap.width, height: bitmap.height, colors: colors.size, hash };
    };
    const last = await window.player.exportImage();
    const first = await window.player.exportImage({ frame: 0 });
    const small = await window.player.exportImage({ width: 320, panels: 'spatial' });
    const bytes = new Uint8Array(await last.arrayBuffer());
    return {
      type: last.type,
      signature: Array.from(bytes.subarray(0, 8)),
      last: await probe(last),
      first: await probe(first),
      small: await probe(small),
      state: window.player.state.frame,
    };
  });
  expect(out.type).toBe('image/png');
  expect(out.signature).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect([out.last.width, out.last.height]).toEqual([640, 400]);
  expect(out.last.colors).toBeGreaterThan(10); // panels, charts and text, not an empty frame
  expect(out.last.hash).not.toBe(out.first.hash); // another frame
  expect([out.small.width, out.small.height]).toEqual([320, 200]);
  expect(out.state).toBe(0); // the player stays where it was
});

test("exports thumbnails of the runtime's own recordings well under 256 KB", async ({ page }) => {
  test.skip(interopNames.length === 0, 'no interop recordings');
  await setup(page);
  for (const name of interopNames) {
    const sizes = await page.evaluate(async (name) => {
      await window.player.loadRecording(window.P.recordingFromUrl(`/runs/interop_${name}/`));
      const a = await window.player.exportImage();
      const b = await window.player.exportImage({ width: 800 });
      return [a.size, b.size];
    }, name);
    expect(sizes[0], name).toBeGreaterThan(1000);
    expect(sizes[0], name).toBeLessThan(160 * 1024);
    expect(sizes[1], name).toBeLessThan(256 * 1024);
  }
});
