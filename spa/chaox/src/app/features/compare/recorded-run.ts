import { firstValueFrom } from 'rxjs';
import type { Run } from '@/api/types';
import type { ApiService } from '@/core/services/api.service';
import type { PlayerModule } from '@/features/simulations/run-export';
import { apiRecordingFetcher } from '@/player/recording';
import { MAX_METRICS_BYTES, type MetricSeries, readMetrics } from './compare-runs';
import { type ReplayTrack, timeline } from './replay-track';

/** A saved run as it is shown next to others: its manifest and metrics are read once, its frames when they are seen. */
export class RecordedRun {
  private reading?: Promise<Record<string, unknown>>;

  constructor(
    private readonly api: ApiService,
    private readonly player: PlayerModule,
    readonly run: Run
  ) {}

  /** Its metrics by name. Empty when it recorded none. */
  async metrics(): Promise<Map<string, MetricSeries>> {
    const info = this.player.readRunJson(await this.manifest());
    if (!info.metricsFile) return new Map();
    // A file that the manifest names has to be there, under the one name it can have.
    if (info.metricsFile !== 'metrics.csv') throw new Error('unexpected metrics file.');
    const text = await this.text('metrics.csv', 'its metrics.csv is over 32 MB.');
    return readMetrics(text, (csv, row) => this.player.forEachMetricRow(csv, row, info));
  }

  /** Its frames, for a replay on one clock with others. Fails when the recording has no even time scale. */
  async track(label: string, color: string): Promise<ReplayTrack> {
    const manifest = await this.manifest();
    return {
      label,
      color,
      manifest,
      fetch: apiRecordingFetcher((path) => this.api.getRunFile(this.run.id, path)),
      ...timeline(this.player.readRunJson(manifest)),
    };
  }

  private manifest(): Promise<Record<string, unknown>> {
    return (this.reading ??= this.text('run.json', 'its manifest is over 32 MB.').then(
      (text) => JSON.parse(text) as Record<string, unknown>
    ));
  }

  private async text(path: string, tooLarge: string): Promise<string> {
    const text = await firstValueFrom(
      this.api.getRunFileText(this.run.id, path, MAX_METRICS_BYTES)
    );
    if (text === null) throw new Error(tooLarge);
    return text;
  }
}
