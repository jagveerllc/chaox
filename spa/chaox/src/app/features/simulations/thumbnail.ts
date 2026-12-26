/**
 * Simulation thumbnails ("picture" in the app): one frame of a run's recording, drawn in this page by `@chaox/player`'s off-screen
 * compositor (C17, `exportImage`) and uploaded as a PNG. Never a screen capture, and never drawn on the server. A
 * recording is data (frames, metrics), never code, so drawing it needs none of the sandbox that running a simulation
 * does, as for video exports.
 *
 * A private simulation that has none gets one automatically, the last frame of a run that completes (browser or
 * server) while someone who can edit it watches. Everyone sees a public simulation's, so there it is always someone's
 * choice: "Use as picture" in a saved run's replay.
 */
import { DOCUMENT, Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type { RecordingSource } from '@chaox/player';
import { APP_CONFIG } from '@/core/settings';
import { ApiService } from '@/core/services/api.service';
import { SimulationStore } from '@/core/stores';
import type { Run, SimulationDetail } from '@/api/types';
import { PLAYER_MODULE, RunExporter } from './run-export';

/** The server's cap on a thumbnail. */
export const MAX_THUMBNAIL_BYTES = 256 * 1024;

/** Sizes tried in turn, until the PNG fits the cap (16:10, as the gallery's cards). */
export const THUMBNAIL_SIZES: readonly (readonly [number, number])[] = [
  [800, 500],
  [640, 400],
  [480, 300],
];

/** Sets thumbnails; see the file comment. */
@Injectable({ providedIn: 'root' })
export class ThumbnailService {
  private readonly api = inject(ApiService);
  private readonly store = inject(SimulationStore);
  private readonly exporter = inject(RunExporter);
  private readonly document = inject(DOCUMENT);
  private readonly loadPlayer = inject(PLAYER_MODULE);
  /** Thumbnails need the server's storage, as saved runs do. */
  readonly enabled = inject(APP_CONFIG).settings.runs.saved;
  /** Simulations given (or tried for) an automatic thumbnail in this session: at most once each. */
  private readonly automatic = new Set<string>();

  /** The PNG of a recording's frame at `step` (default: its last frame), as large as fits the cap. */
  async render(source: RecordingSource, step?: number): Promise<Blob> {
    const module = await this.loadPlayer();
    const container = this.document.createElement('div');
    container.setAttribute('aria-hidden', 'true');
    container.inert = true;
    container.style.cssText =
      'position:fixed;left:-10000px;top:0;width:800px;height:500px;overflow:hidden;pointer-events:none';
    this.document.body.append(container);
    const player = new module.Player(container, {
      // Everyone sees this picture, whatever theme its author uses.
      theme: 'dark',
      sceneOnly: true,
      lowMemory: true,
    });
    try {
      await player.loadRecording(source);
      if (step !== undefined) await player.seekStep(step);
      const frame = step === undefined ? undefined : player.state.frame;
      // At card size, reserve the whole frame for spatial views. Chart-only and value-only runs
      // still get thumbnails, and the player's export list keeps overlaid channels together.
      const panels = player.panels.some((panel) => panel.kind === 'spatial') ? 'spatial' : 'all';
      for (const [width, height] of THUMBNAIL_SIZES) {
        const png = await player.exportImage({ frame, width, height, panels });
        if (png.size <= MAX_THUMBNAIL_BYTES) return png;
      }
      throw new Error('This frame has too much detail for a small picture.');
    } finally {
      player.destroy();
      container.remove();
    }
  }

  /** A recording's files, as the player page exports a browser run (C9 `recording`). */
  async fromFiles(files: Record<string, ArrayBuffer>): Promise<RecordingSource> {
    return (await this.loadPlayer()).recordingFromFiles(files);
  }

  /** Draws a frame of the recording and makes it the picture of the simulation, which is as public as `simulation` says. */
  private async set(
    simulation: Pick<SimulationDetail, 'id' | 'isPublic'>,
    source: RecordingSource,
    step?: number
  ): Promise<void> {
    const png = await this.render(source, step);
    const thumbnail = await firstValueFrom(
      this.api.putThumbnail(simulation.id, png, simulation.isPublic)
    );
    this.store.patchCurrent(simulation.id, { thumbnail });
  }

  /** A saved run's recording, fetched through the API with the user's credentials. */
  sourceOf(run: Run): RecordingSource {
    return this.exporter.source(run);
  }

  /** "Use as picture": the saved run's frame at `step`. */
  setFromRun(
    simulation: Pick<SimulationDetail, 'id' | 'isPublic'>,
    run: Run,
    step: number
  ): Promise<void> {
    return this.set(simulation, this.sourceOf(run), step);
  }

  /**
   * After a run completes: gives a private simulation a thumbnail from it when the caller can edit the simulation and
   * it has none yet, once per simulation in this session. Quiet: a thumbnail is a nicety, so failures are only logged.
   */
  async auto(
    simulation: SimulationDetail | null,
    source: () => Promise<RecordingSource>
  ): Promise<void> {
    if (
      !this.enabled ||
      !simulation?.canEdit ||
      simulation.isPublic ||
      simulation.thumbnail ||
      this.automatic.has(simulation.id)
    )
      return;
    this.automatic.add(simulation.id);
    try {
      await this.set(simulation, await source());
    } catch (error) {
      console.warn('[Thumbnail] No thumbnail was set:', error);
    }
  }
}
