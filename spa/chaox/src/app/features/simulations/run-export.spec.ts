import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { exportPanels, readRunJson } from '@chaox/player';
import type { Run } from '@/api/types';
import {
  PLAYER_MODULE,
  RunExporter,
  exportFileName,
  pythonSnippet,
  type PlayerModule,
} from './run-export';

const settle = () => new Promise((resolve) => setTimeout(resolve));
// Uint8Array.from: a buffer of this realm (the HTTP testing backend checks instanceof ArrayBuffer).
const bytes = (text: string) => Uint8Array.from(new TextEncoder().encode(text)).buffer;

const RUN = { id: '1a2b3c4d-0000-4000-8000-000000000001', hasRecording: true } as Run;

interface FakePlayer {
  container: HTMLElement;
  loaded: unknown[];
  exported: Record<string, unknown>[];
  destroyed: boolean;
}

/** A stand-in for @chaox/player that records what the exporter asks of it. */
function fakeModule(
  behaviour: { load?: () => Promise<void>; formats?: () => Promise<string[]> } = {}
) {
  const players: FakePlayer[] = [];
  const recordings: unknown[] = [];
  class Player {
    readonly state: FakePlayer;
    constructor(container: HTMLElement) {
      this.state = { container, loaded: [], exported: [], destroyed: false };
      players.push(this.state);
    }
    async loadRecording(source: unknown) {
      this.state.loaded.push(source);
      await (behaviour.load?.() ?? Promise.resolve());
    }
    async exportVideo(
      options: Record<string, unknown>,
      onProgress?: (p: { frame: number; frames: number }) => void
    ) {
      this.state.exported.push(options);
      onProgress?.({ frame: 1, frames: 2 });
      onProgress?.({ frame: 2, frames: 2 });
      return new Blob(['video'], { type: `video/${String(options['format'])}` });
    }
    destroy() {
      this.state.destroyed = true;
    }
  }
  const module = {
    Player,
    readRunJson,
    exportPanels,
    exportFormats: behaviour.formats ?? (async () => ['webm', 'gif']),
    exportRecording: async (
      source: unknown,
      options: { onProgress?: (p: { files: number; total: number; bytes: number }) => void }
    ) => {
      recordings.push(source);
      options.onProgress?.({ files: 1, total: 3, bytes: 10 });
      return new Blob(['zip'], { type: 'application/zip' });
    },
  } as unknown as PlayerModule;
  let loads = 0;
  return {
    players,
    recordings,
    loads: () => loads,
    provider: {
      provide: PLAYER_MODULE,
      useValue: () => {
        loads++;
        return Promise.resolve(module);
      },
    },
  };
}

function setup(fake = fakeModule()) {
  TestBed.configureTestingModule({
    providers: [provideTestChaox(), fake.provider],
  });
  return {
    exporter: TestBed.inject(RunExporter),
    http: TestBed.inject(HttpTestingController),
    fake,
  };
}

describe('RunExporter', () => {
  it('reads the recording through the API', async () => {
    const { exporter, http } = setup();
    const source = exporter.source(RUN);

    const manifest = source.runJson();
    await settle();
    const request = http.expectOne(`/api/runs/${RUN.id}/files/run.json`);
    request.flush(bytes('{"format":"chaox-run/1"}'));
    await expect(manifest).resolves.toEqual({ format: 'chaox-run/1' });

    const chunk = source.file('frames/000001.cxf.gz');
    await settle();
    http.expectOne(`/api/runs/${RUN.id}/files/frames/000001.cxf.gz`).flush(bytes('gz'));
    expect(new TextDecoder().decode(await chunk)).toBe('gz');

    // A run's model calls (C18) go into the zip too.
    const llm = source.file('llm.jsonl');
    await settle();
    http.expectOne(`/api/runs/${RUN.id}/files/llm.jsonl`).flush(bytes('{"i":0}\n'));
    expect(new TextDecoder().decode(await llm)).toBe('{"i":0}\n');
    http.verify();
  });

  it('never fetches a path that is not a recording file, whatever run.json says', async () => {
    const { exporter, http } = setup();
    const source = exporter.source(RUN);
    for (const path of [
      '../../me/tokens',
      'frames/../run.json',
      'https://evil.test/x',
      'events.json',
    ]) {
      await expect(source.file(path)).rejects.toThrow(/not a file of a recording/);
    }
    http.expectNone(() => true);
  });

  it('refuses a manifest that is not a JSON object', async () => {
    const { exporter, http } = setup();
    const manifest = exporter.source(RUN).runJson();
    await settle();
    http.expectOne(`/api/runs/${RUN.id}/files/run.json`).flush(bytes('[1, 2]'));
    await expect(manifest).rejects.toThrow(/not a JSON object/);
  });

  it('downloads the metrics as CSV and as Parquet', async () => {
    const { exporter, http } = setup();

    const csv = exporter.export(RUN, 'csv');
    await settle();
    const csvRequest = http.expectOne(`/api/runs/${RUN.id}/files/metrics.csv`);
    csvRequest.flush(bytes('step,t,name,value\n'));
    const csvBlob = await csv;
    expect(csvBlob.type).toBe('text/csv');
    expect(csvBlob.size).toBe('step,t,name,value\n'.length);

    const parquet = exporter.export(RUN, 'parquet');
    await settle();
    const parquetRequest = http.expectOne(`/api/runs/${RUN.id}/files/metrics.parquet`);
    parquetRequest.flush(bytes('PAR1'));
    expect((await parquet).type).toBe('application/vnd.apache.parquet');
    http.verify();
  });

  it('cancels the request when the export is aborted, and says why it failed otherwise', async () => {
    const { exporter, http } = setup();
    const abort = new AbortController();
    const csv = exporter.export(RUN, 'csv', { signal: abort.signal });
    await settle();
    const request = http.expectOne(`/api/runs/${RUN.id}/files/metrics.csv`);
    abort.abort();
    expect(request.cancelled).toBe(true);
    await expect(csv).rejects.toMatchObject({ name: 'AbortError' });

    const missing = exporter.export(RUN, 'parquet');
    await settle();
    http
      .expectOne(`/api/runs/${RUN.id}/files/metrics.parquet`)
      .flush(null, { status: 404, statusText: 'Not Found' });
    await expect(missing).rejects.toThrow(Error);
  });

  it("zips the recording with the player's exportRecording over the API source", async () => {
    const { exporter, fake } = setup();
    const progress: [number, number][] = [];
    const blob = await exporter.export(RUN, 'zip', { onProgress: (d, t) => progress.push([d, t]) });
    expect(blob.type).toBe('application/zip');
    expect(fake.recordings).toHaveLength(1);
    expect(progress).toEqual([[1, 3]]);
  });

  it('draws videos with a Player in this page, off screen, and lets it go afterwards', async () => {
    const { exporter, fake } = setup();
    const progress: [number, number][] = [];
    let duringExport: HTMLElement | null = null;
    const blob = exporter.export(RUN, 'webm', {
      title: 'Epidemic',
      onProgress: (d, t) => {
        progress.push([d, t]);
        duringExport ??= document.querySelector('[data-testid="export-player"]');
      },
    });
    await expect(blob).resolves.toMatchObject({ type: 'video/webm' });
    const [player] = fake.players;
    expect(player.loaded).toHaveLength(1);
    expect(player.exported).toEqual([{ format: 'webm', title: 'Epidemic', signal: undefined }]);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
    // It was in the document (so its styles apply) but hidden from people and assistive technology.
    expect(duringExport).toBe(player.container);
    expect(player.container.getAttribute('aria-hidden')).toBe('true');
    expect(player.container.inert).toBe(true);
    expect(player.container.style.left).toBe('-10000px');
    expect(player.destroyed).toBe(true);
    expect(document.querySelector('[data-testid="export-player"]')).toBeNull();
  });

  it('makes a video of the size and panels asked for', async () => {
    const { exporter, fake } = setup();
    await exporter.export(RUN, 'gif', {
      title: '',
      width: 800,
      height: 450,
      panels: ['channel:flock', 'group:SIR'],
    });
    expect(fake.players[0].exported).toEqual([
      { format: 'gif', width: 800, height: 450, panels: ['channel:flock', 'group:SIR'] },
    ]);
  });

  it("lists the panels a video can show, from the run's run.json", async () => {
    const { exporter, http } = setup();
    const panels = exporter.panels(RUN);
    await settle();
    http.expectOne(`/api/runs/${RUN.id}/files/run.json`).flush(
      bytes(
        JSON.stringify({
          format: 'chaox-run/1',
          channels: {
            order: ['agents', 'S', 'I', 'stats'],
            items: {
              agents: { kind: 'points' },
              S: { kind: 'metric', group: 'SIR' },
              I: { kind: 'metric', group: 'SIR' },
              stats: { kind: 'value' },
            },
          },
        })
      )
    );
    expect(await panels).toEqual([
      { id: 'channel:agents', kind: 'spatial', title: 'agents', channel: 'points' },
      { id: 'group:SIR', kind: 'chart', title: 'SIR' },
      { id: 'channel:stats', kind: 'value', title: 'stats' },
    ]);
    http.verify();
  });

  it('stops the player when a video export is cancelled while the recording loads', async () => {
    let release!: () => void;
    const fake = fakeModule({ load: () => new Promise<void>((resolve) => (release = resolve)) });
    const { exporter } = setup(fake);
    const abort = new AbortController();
    const result = exporter.export(RUN, 'gif', { signal: abort.signal });
    await settle();
    abort.abort();
    expect(fake.players[0].destroyed).toBe(true);
    release();
    await result.catch(() => undefined);
    expect(document.querySelector('[data-testid="export-player"]')).toBeNull();
  });

  it('checks the video formats once, and falls back to GIF when the player does not load', async () => {
    const { exporter, fake } = setup(fakeModule({ formats: async () => ['webm', 'mp4', 'gif'] }));
    await expect(exporter.videoFormats()).resolves.toEqual(['webm', 'mp4', 'gif']);
    await exporter.videoFormats();
    expect(fake.loads()).toBe(1);

    TestBed.resetTestingModule();
    const failing = setup(
      fakeModule({
        formats: () => Promise.reject(new Error('no')),
      })
    );
    await expect(failing.exporter.videoFormats()).resolves.toEqual(['gif']);
  });
});

describe('exportFileName and pythonSnippet', () => {
  it('names files after the run', () => {
    expect(exportFileName(RUN, 'webm')).toBe('run-1a2b3c4d.webm');
    expect(exportFileName(RUN, 'mp4')).toBe('run-1a2b3c4d.mp4');
    expect(exportFileName(RUN, 'gif')).toBe('run-1a2b3c4d.gif');
    expect(exportFileName(RUN, 'csv')).toBe('run-1a2b3c4d-metrics.csv');
    expect(exportFileName(RUN, 'parquet')).toBe('run-1a2b3c4d-metrics.parquet');
    expect(exportFileName(RUN, 'zip')).toBe('run-1a2b3c4d.zip');
  });

  it('opens the downloaded zip with chaox.read_run and the metrics with pandas', () => {
    const code = pythonSnippet(RUN);
    expect(code).toContain('zipfile.ZipFile("run-1a2b3c4d.zip").extractall("run-1a2b3c4d")');
    expect(code).toContain('rec = cx.read_run("run-1a2b3c4d")');
    expect(code).toContain('pd.read_csv("run-1a2b3c4d/metrics.csv")');
    expect(code).toContain('pd.read_parquet("run-1a2b3c4d-metrics.parquet")');
    expect(code).toContain('import chaox as cx');
  });
});
