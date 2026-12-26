/**
 * Exporting a saved run (C17): a video or GIF of its replay, its metrics as CSV or Parquet, its recording as a zip.
 *
 * Every file comes through the API with the user's credentials (`ApiService.getRunFile`), never from the player
 * page. Videos are drawn by a `@chaox/player` Player in this page, off screen: a recording is data (frames, metrics,
 * logs), never code, so this needs none of the sandbox that running a simulation does. The player library is loaded
 * when an export first needs it, so it isn't part of the app's first load.
 */
import { DOCUMENT, Injectable, InjectionToken, inject } from '@angular/core';
import type { ExportPanel, RecordingSource, VideoFormat } from '@chaox/player';
import { ApiService } from '@/core/services/api.service';
import { isRecordingPath } from '@/player/protocol';
import { apiRecordingFetcher } from '@/player/recording';
import type { Run } from '@/api/types';

export type PlayerModule = typeof import('@chaox/player');

/** Loads `@chaox/player` (a lazy chunk); tests provide a fake. */
export const PLAYER_MODULE = new InjectionToken<() => Promise<PlayerModule>>('PLAYER_MODULE', {
  providedIn: 'root',
  factory: () => () => import('@chaox/player'),
});

export type ExportKind = VideoFormat | 'csv' | 'parquet' | 'zip';

export interface ExportOptions {
  /** Drawn at the top left of a video, e.g. the simulation's name. */
  title?: string | null;
  /** A video's pixels (default: the player's, 1280 × 720, or 640 × 360 for a GIF). */
  width?: number;
  height?: number;
  /** The ids (from {@link RunExporter.panels}) of the panels a video shows; every panel when left out. */
  panels?: readonly string[] | null;
  signal?: AbortSignal;
  /** Frames (video) or files (zip) done, of how many. */
  onProgress?: (done: number, total: number) => void;
}

/** The name an export is saved under: `run-1a2b3c4d.webm`, `run-1a2b3c4d-metrics.parquet`, ... */
export function exportFileName(run: Pick<Run, 'id'>, kind: ExportKind): string {
  const stem = `run-${run.id.slice(0, 8)}`;
  const suffix = {
    webm: '.webm',
    mp4: '.mp4',
    gif: '.gif',
    csv: '-metrics.csv',
    parquet: '-metrics.parquet',
    zip: '.zip',
  };
  return stem + suffix[kind];
}

/** Python that opens an exported recording (the zip) with `chaox.read_run`, and its metrics with pandas. */
export function pythonSnippet(run: Pick<Run, 'id'>): string {
  const zip = exportFileName(run, 'zip');
  const dir = zip.slice(0, -'.zip'.length);
  const parquet = exportFileName(run, 'parquet');
  return [
    '# pip install chaox pandas pyarrow',
    'import zipfile',
    '',
    'import chaox as cx',
    'import pandas as pd',
    '',
    '# The recording: Export → Recording (zip)',
    `zipfile.ZipFile("${zip}").extractall("${dir}")`,
    `rec = cx.read_run("${dir}")`,
    'print(rec.run["status"], rec.run["summary"])',
    '',
    '# One row per metric per step: step, t, name, value',
    `metrics = pd.read_csv("${dir}/metrics.csv")`,
    `# or, from Export → Metrics (Parquet): pd.read_parquet("${parquet}")`,
    'wide = metrics.pivot(index="t", columns="name", values="value")',
    '',
  ].join('\n');
}

/** Saves a Blob as a download. */
export function saveBlob(document: Document, blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  // Long enough for the browser to start the download; the object URL holds the whole file.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * What an export may fetch: the recording files the player page may ask for, and `llm.jsonl` (C18), which only the
 * zip needs (it is what `chaox run --llm-replay` reproduces a run's model calls from).
 */
export function isExportPath(path: string): boolean {
  return isRecordingPath(path) || path === 'llm.jsonl';
}

const MIME: Record<'csv' | 'parquet', string> = {
  csv: 'text/csv',
  parquet: 'application/vnd.apache.parquet',
};

/** Exports runs; see the file comment. */
@Injectable({ providedIn: 'root' })
export class RunExporter {
  private readonly api = inject(ApiService);
  private readonly document = inject(DOCUMENT);
  private readonly loadPlayer = inject(PLAYER_MODULE);
  private formats: Promise<VideoFormat[]> | null = null;

  /** The formats this browser can make: always `gif`; `webm` and `mp4` where WebCodecs encodes them. Checked once. */
  videoFormats(): Promise<VideoFormat[]> {
    this.formats ??= this.loadPlayer()
      .then((player) => player.exportFormats())
      .catch((): VideoFormat[] => ['gif']);
    return this.formats;
  }

  /**
   * The run's recording as a player source, fetched through the API with the user's credentials. Only C4 paths
   * ({@link isExportPath}) are fetched, whatever run.json names (the player checks them too, and the API serves
   * nothing else).
   */
  source(run: Run): RecordingSource {
    const fetch = this.fetcher(run);
    const file = (path: string, signal?: AbortSignal): Promise<ArrayBuffer> =>
      isExportPath(path)
        ? fetch(path, signal)
        : Promise.reject(new Error(`${path} is not a file of a recording.`));
    return {
      runJson: async (options) => {
        const value: unknown = JSON.parse(
          new TextDecoder().decode(await file('run.json', options?.signal))
        );
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw new Error("The run's manifest is not a JSON object.");
        }
        return value;
      },
      file: (path, options) => file(path, options?.signal),
    };
  }

  /**
   * The panels a video of the run can show, from its run.json's channel index. (A metric that only metrics.csv has,
   * which the runtime never writes, would be drawn with every panel but isn't listed.)
   */
  async panels(run: Run, signal?: AbortSignal): Promise<ExportPanel[]> {
    const [player, runJson] = await Promise.all([
      this.loadPlayer(),
      this.source(run).runJson({ signal }),
    ]);
    return player.exportPanels(player.readRunJson(runJson).channels);
  }

  /** Makes one export of a run; rejects with an AbortError when `signal` aborts. */
  async export(run: Run, kind: ExportKind, options: ExportOptions = {}): Promise<Blob> {
    if (kind === 'csv' || kind === 'parquet') {
      const path = kind === 'csv' ? 'metrics.csv' : 'metrics.parquet';
      const data = await this.fetcher(run)(path, options.signal);
      return new Blob([data], { type: MIME[kind] });
    }
    const player = await this.loadPlayer();
    if (options.signal?.aborted) throw new DOMException('The export was canceled.', 'AbortError');
    if (kind === 'zip') {
      return player.exportRecording(this.source(run), {
        signal: options.signal,
        onProgress: (p) => options.onProgress?.(p.files, p.total),
      });
    }
    return this.video(player, run, kind, options);
  }

  /** Draws the run's replay into a video with a Player in this page, kept off screen and out of the way. */
  private async video(
    module: PlayerModule,
    run: Run,
    format: VideoFormat,
    options: ExportOptions
  ): Promise<Blob> {
    const container = this.document.createElement('div');
    container.setAttribute('aria-hidden', 'true');
    container.inert = true;
    container.dataset['testid'] = 'export-player';
    container.style.cssText =
      'position:fixed;left:-10000px;top:0;width:960px;height:540px;overflow:hidden;pointer-events:none';
    this.document.body.append(container);
    // Dark like the thumbnails, whatever theme the page is in.
    const player = new module.Player(container, { theme: 'dark' });
    // Cancelling while the recording loads stops the load too.
    const stop = () => player.destroy();
    options.signal?.addEventListener('abort', stop, { once: true });
    try {
      await player.loadRecording(this.source(run));
      return await player.exportVideo(
        {
          format,
          title: options.title || undefined,
          width: options.width,
          height: options.height,
          panels: options.panels ? [...options.panels] : undefined,
          signal: options.signal,
        },
        (p) => options.onProgress?.(p.frame, p.frames)
      );
    } finally {
      options.signal?.removeEventListener('abort', stop);
      player.destroy();
      container.remove();
    }
  }

  /** One file of the run, with the user's credentials; HTTP errors become messages for people. */
  private fetcher(run: Run): (path: string, signal?: AbortSignal) => Promise<ArrayBuffer> {
    const fetch = apiRecordingFetcher((path) => this.api.getRunFile(run.id, path));
    return (path, signal) => fetch(path, signal ?? new AbortController().signal);
  }
}
