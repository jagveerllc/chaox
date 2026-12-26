import {
  Component,
  DestroyRef,
  EnvironmentInjector,
  computed,
  createEnvironmentInjector,
  inject,
  input,
  linkedSignal,
  resource,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom, forkJoin } from 'rxjs';
import { errorMessage, isNotFound } from '@jagveerllc/platform/http';
import { LoadErrorComponent } from '@jagveerllc/platform/ui';
import type { Run, Sweep } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { CompareChartComponent } from '@/features/compare/compare-chart.component';
import { MAX_COMPARE, type MetricSeries, metricNames } from '@/features/compare/compare-runs';
import { LinkedPlaybackComponent } from '@/features/compare/linked-playback.component';
import { RecordedRun } from '@/features/compare/recorded-run';
import type { ReplayTrack } from '@/features/compare/replay-track';
import { OpenedLink, SECRET_LINK_PROVIDERS } from '@/features/links/secret-link';
import { PLAYER_MODULE } from '@/features/simulations/run-export';
import { runTitle } from '@/features/simulations/runs';
import { SERIES_COLORS } from '@/features/sweeps/charts/chart-geometry';
import { SweepChartComponent } from '@/features/sweeps/charts/sweep-chart.component';
import {
  type SweepPoint,
  aggregatePoints,
  metricNames as sweepMetricNames,
} from '@/features/sweeps/sweep-results';
import type { LiveLink } from './guide-parts';

interface ShownRun {
  link: LiveLink;
  track: ReplayTrack;
  metrics: Map<string, MetricSeries>;
}

interface ShownSweep {
  link: LiveLink;
  sweep: Sweep;
  points: SweepPoint[];
  metrics: string[];
}

interface Shown {
  runs: ShownRun[];
  sweeps: ShownSweep[];
  /** What can't be drawn here, but opens on a page of its own. */
  others: LiveLink[];
  /** Switched off, or deleted. */
  gone: LiveLink[];
}

/**
 * The runs and sweeps of one paragraph of links in a guide. The runs play side by side on one clock, over a chart of
 * one metric; each sweep is a chart. Every request goes with the link that the author put there and nothing else, so
 * a reader sees what the link opens and no more.
 */
@Component({
  selector: 'app-guide-live',
  imports: [
    CompareChartComponent,
    LinkedPlaybackComponent,
    LoadErrorComponent,
    RouterLink,
    SweepChartComponent,
  ],
  host: { class: 'block space-y-5' },
  template: `
    @if (shown.error(); as error) {
      <app-load-error
        compact
        message="A part of this guide couldn't be loaded."
        [detail]="message(error)"
        [busy]="shown.isLoading()"
        (retry)="shown.reload()"
      />
    } @else if (shown.value(); as it) {
      @if (it.runs.length > 0) {
        <div data-testid="guide-runs">
          <app-linked-playback #playback [tracks]="tracks()" [(time)]="time" />
          @if (metric(); as name) {
            @if (names().length > 1) {
              <label class="mt-4 flex items-center gap-2 text-xs text-fg-3">
                Metric
                <select
                  #select
                  class="select mono h-8 w-auto text-[13px]"
                  data-testid="guide-metric"
                  (change)="metric.set(select.value)"
                >
                  @for (option of names(); track option) {
                    <option [value]="option" [selected]="option === name">{{ option }}</option>
                  }
                </select>
              </label>
            }
            <app-compare-chart
              class="mt-3"
              [metric]="name"
              [series]="series()"
              [lasts]="lasts()"
              [time]="time()"
              (seekTime)="playback.seek($event)"
            />
          }
          <p class="hint mt-2">
            Open
            @for (run of it.runs; track run; let last = $last) {
              <a class="link" routerLink="/shared" [fragment]="run.link.key">{{
                run.track.label
              }}</a>{{ last ? '' : ', ' }}
            }
            to see everything that was recorded, and the code.
          </p>
        </div>
      }
      @for (item of it.sweeps; track item) {
        <div data-testid="guide-sweep">
          <p class="mb-2 text-sm font-medium text-fg">{{ item.link.label || 'Sweep' }}</p>
          <app-sweep-chart
            [alone]="true"
            [sweep]="item.sweep"
            [points]="item.points"
            [metrics]="item.metrics"
            [metric]="item.link.metric"
          />
          <p class="hint mt-2">
            <a class="link" routerLink="/shared" [fragment]="item.link.key">Open the sweep</a>
            to see every result, and to replay its runs.
          </p>
        </div>
      }
      @for (link of it.others; track link) {
        <p class="text-sm">
          <a class="link" routerLink="/shared" [fragment]="link.key">{{
            link.label || 'Open the recording'
          }}</a>
        </p>
      }
      @for (link of it.gone; track link) {
        <p class="panel px-4 py-3 text-sm text-fg-3" data-testid="guide-gone">
          {{ link.label ? '“' + link.label + '”' : 'What was here' }} isn't available any more.
        </p>
      }
    } @else {
      <p class="panel flex h-80 items-center justify-center gap-2 text-sm text-fg-3" role="status">
        <span class="spinner spinner-sm text-accent-fg"></span>
        Loading…
      </p>
    }
  `,
})
export class GuideLiveComponent {
  readonly links = input.required<LiveLink[]>();

  private readonly environment = inject(EnvironmentInjector);
  private readonly loadPlayer = inject(PLAYER_MODULE);
  private readonly opened = new Set<EnvironmentInjector>();

  protected readonly message = errorMessage;
  protected readonly time = signal(0);
  protected readonly shown = resource<Shown, LiveLink[]>({
    params: () => this.links(),
    loader: ({ params }) => this.load(params),
  });

  private readonly runs = computed(() => (this.shown.hasValue() ? this.shown.value().runs : []));
  protected readonly tracks = computed(() => this.runs().map((run) => run.track));
  protected readonly names = computed(() => metricNames(this.runs().map((run) => run.metrics)));
  protected readonly metric = linkedSignal(() => {
    const names = this.names();
    const wanted = this.runs().find((run) => run.link.metric)?.link.metric;
    return wanted && names.includes(wanted) ? wanted : (names[0] ?? null);
  });
  private readonly drawn = computed(() =>
    this.runs().map((run) => run.metrics.get(this.metric() ?? '') ?? null)
  );
  protected readonly series = computed(() =>
    this.drawn().map((one, i) => one && { label: this.tracks()[i].label, points: one.points })
  );
  protected readonly lasts = computed(() => this.drawn().map((one) => one?.last ?? null));

  constructor() {
    inject(DestroyRef).onDestroy(() => this.closeAll());
  }

  private async load(links: LiveLink[]): Promise<Shown> {
    this.closeAll();
    const shown: Shown = { runs: [], sweeps: [], others: [], gone: [] };
    const items = await Promise.all(links.map((link) => this.open(link)));
    for (const [i, item] of items.entries()) {
      const link = links[i];
      if (item === 'gone') shown.gone.push(link);
      else if (!item || shown.runs.length === MAX_COMPARE) shown.others.push(link);
      else if (item instanceof RecordedRun) {
        // The recording may have too few frames, or steps of different lengths: it plays only on its own.
        try {
          const [metrics, track] = await Promise.all([
            item.metrics(),
            item.track(link.label || runTitle(item.run), SERIES_COLORS[shown.runs.length]),
          ]);
          shown.runs.push({ link, track, metrics });
        } catch {
          shown.others.push(link);
        }
      } else shown.sweeps.push({ link, ...item });
    }
    return shown;
  }

  /** What the link opens, asked for with this link alone. Null when it can't be drawn here. */
  private async open(
    link: LiveLink
  ): Promise<RecordedRun | Omit<ShownSweep, 'link'> | 'gone' | null> {
    const injector = createEnvironmentInjector(SECRET_LINK_PROVIDERS, this.environment);
    this.opened.add(injector);
    injector.get(OpenedLink).key.set(link.key);
    const api = injector.get(ApiService);
    try {
      const { runId, sweepId } = await firstValueFrom(api.getSharedItem());
      if (runId) {
        const run: Run = await firstValueFrom(api.getRun(runId));
        return run.hasRecording ? new RecordedRun(api, await this.loadPlayer(), run) : null;
      }
      if (!sweepId) return null;
      const [sweep, results] = await firstValueFrom(
        forkJoin([api.getSweep(sweepId), api.getSweepRunResults(sweepId)])
      );
      const metrics = sweepMetricNames(results.rows, sweep.spec, results.columns);
      const points = aggregatePoints(results.rows, metrics);
      return points.length > 0 && metrics.length > 0 ? { sweep, points, metrics } : null;
    } catch (error) {
      if (isNotFound(error)) return 'gone';
      throw error;
    }
  }

  private closeAll(): void {
    for (const injector of this.opened) injector.destroy();
    this.opened.clear();
  }
}
