import { LinkedPlaybackComponent } from './linked-playback.component';
import { RecordedRun } from './recorded-run';
import type { ReplayTrack } from './replay-track';
import {
  Component,
  viewChild,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { ApiService } from '@/core/services/api.service';
import { Dialog } from '@jagveerllc/platform/ui';
import { errorMessage } from '@jagveerllc/platform/http';
import { formatDate } from '@jagveerllc/platform/i18n';
import type { Run } from '@/api/types';
import { MARKER_SHAPES, SERIES_COLORS, markerPath } from '@/features/sweeps/charts/chart-geometry';
import { PLAYER_MODULE } from '@/features/simulations/run-export';
import { runStatusBadge, runStatusLabel, summaryEntries } from '@/features/simulations/runs';
import { CompareChartComponent } from './compare-chart.component';
import {
  metricNames,
  paramRows,
  paramText,
  runLetter,
  statText,
  type MetricSeries,
} from './compare-runs';

/** Charts shown before "Show all". */
const FIRST_CHARTS = 8;

/** What loading one run's metrics came to. */
type Loaded = { metrics: Map<string, MetricSeries> } | { error: string };

/**
 * Two to six saved runs of a simulation side by side: a legend (each run's letter, colour and marker shape), the
 * parameters (those that differ first, then those every run shares), each metric's final value per run, and each
 * metric over simulation time with one line per run. Checks metrics.csv against the run's manifest before showing it.
 */
@Component({
  selector: 'app-compare-runs-dialog',
  imports: [Dialog, CompareChartComponent, LinkedPlaybackComponent],
  template: `
    <app-dialog
      [heading]="'Compare ' + runs().length + ' runs'"
      panelClass="h-[min(56rem,calc(100dvh-1rem))] max-w-5xl"
      testId="compare-dialog"
      (closed)="closed.emit()"
    >
      <div class="min-h-0 flex-1 space-y-6 overflow-y-auto border-t border-line p-5">
        <ul
          class="grid gap-2 sm:grid-cols-2"
          aria-label="Runs compared"
          data-testid="compare-legend"
        >
          @for (run of runs(); track run.id; let i = $index) {
            <li class="panel flex min-w-0 items-center gap-2.5 px-3 py-2 text-sm">
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" class="shrink-0">
                <path [attr.d]="swatch(i)" [style.fill]="color(i)" />
              </svg>
              <span class="mono font-medium text-fg">{{ letter(i) }}</span>
              <span class="badge" [class]="badge(run)">{{ statusLabel(run) }}</span>
              <span class="flex min-w-0 flex-col">
                @if (run.name) {
                  <span
                    class="truncate font-medium text-fg"
                    [title]="run.name"
                    data-testid="compare-run-name"
                    >{{ run.name }}</span
                  >
                }
                <span class="truncate text-xs text-fg-3" [title]="run.createdAtUtc">
                  {{ describe(run) }}
                </span>
              </span>
            </li>
          }
        </ul>

        <section aria-labelledby="linked-scenes">
          <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 id="linked-scenes" class="eyebrow">Synchronized replay</h3>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              data-testid="link-replays"
              [disabled]="linking()"
              (click)="toggleLinked()"
            >
              {{ linking() ? 'Loading…' : tracks().length ? 'Hide replays' : 'Link replays' }}
            </button>
          </div>
          @if (linkError()) {
            <p class="notice notice-danger mb-2 text-sm" role="alert">{{ linkError() }}</p>
          }
          @if (tracks().length) {
            <app-linked-playback [tracks]="tracks()" [(time)]="time" />
            <p class="hint mt-2">
              The clock stops at the shortest recording. Select a point on a chart to inspect that
              time.
            </p>
          } @else {
            <p class="hint">
              Inspect each scene at the same simulation time. Frame data loads on demand.
            </p>
          }
        </section>
        <section aria-labelledby="compare-params">
          <h3 id="compare-params" class="eyebrow mb-2">Parameters</h3>
          @if (differing().length === 0) {
            <p class="mb-2 text-sm text-fg-3" data-testid="no-differences">
              Every run has the same parameter values and seed.
            </p>
          }
          @if (differing().length > 0) {
            <div class="card-flush overflow-x-auto">
              <table class="w-full text-sm" data-testid="param-table">
                <thead>
                  <tr class="border-b border-line text-left text-xs text-fg-3">
                    <th scope="col" class="px-3 py-2 font-medium">Differs</th>
                    @for (run of runs(); track run.id; let i = $index) {
                      <th scope="col" class="mono px-3 py-2 font-medium">{{ letter(i) }}</th>
                    }
                  </tr>
                </thead>
                <tbody>
                  @for (row of differing(); track row.name) {
                    <tr class="border-b border-line last:border-b-0" [attr.data-param]="row.name">
                      <th scope="row" class="mono px-3 py-1.5 text-left font-normal text-fg-2">
                        {{ row.name }}
                      </th>
                      @for (value of row.values; track $index) {
                        <td class="mono px-3 py-1.5 text-fg">{{ text(value) }}</td>
                      }
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
          @if (shared().length > 0) {
            <p class="mt-2 text-xs text-fg-3" data-testid="shared-params">
              Same in every run:
              @for (row of shared(); track row.name; let last = $last) {
                <span class="mono text-fg-2">{{ row.name }} = {{ text(row.values[0]) }}</span
                >{{ last ? '' : ', ' }}
              }
            </p>
          }
        </section>

        <section aria-labelledby="compare-final">
          <h3 id="compare-final" class="eyebrow mb-2">Final values</h3>
          @if (loading()) {
            <div class="flex items-center gap-2 py-4 text-sm text-fg-3" role="status">
              <span class="spinner spinner-sm text-accent-fg"></span> Loading the runs' metrics…
            </div>
          } @else {
            @for (failure of failures(); track failure) {
              <p class="notice notice-danger mb-2 text-sm" role="alert">{{ failure }}</p>
            }
            @if (finalRows().length === 0) {
              <p class="text-sm text-fg-3">These runs recorded no metrics or summary.</p>
            } @else {
              <div class="card-flush overflow-x-auto">
                <table class="w-full text-sm" data-testid="final-table">
                  <thead>
                    <tr class="border-b border-line text-left text-xs text-fg-3">
                      <th scope="col" class="px-3 py-2 font-medium">Metric</th>
                      @for (run of runs(); track run.id; let i = $index) {
                        <th scope="col" class="mono px-3 py-2 font-medium">{{ letter(i) }}</th>
                      }
                    </tr>
                  </thead>
                  <tbody>
                    @for (row of finalRows(); track row.name) {
                      <tr
                        class="border-b border-line last:border-b-0"
                        [attr.data-metric]="row.name"
                      >
                        <th
                          scope="row"
                          class="mono max-w-56 truncate px-3 py-1.5 text-left font-normal text-fg-2"
                          [title]="row.name"
                        >
                          {{ row.name }}
                        </th>
                        @for (value of row.values; track $index) {
                          <td class="mono px-3 py-1.5 text-fg">
                            {{ value.text }}
                          </td>
                        }
                      </tr>
                    }
                  </tbody>
                </table>
              </div>
              <p class="hint mt-1.5">
                Each metric's last recorded value, then the summary's entries.
              </p>
              @if (unequalSteps(); as steps) {
                <p class="notice notice-warning mt-2 text-sm" data-testid="unequal-steps">
                  These runs ended at different steps ({{ steps }}), so their final values aren't
                  from the same moment. The charts below compare them step by step.
                </p>
              }
            }
          }
        </section>

        @if (!loading() && names().length > 0) {
          <section aria-labelledby="compare-charts">
            <h3 id="compare-charts" class="eyebrow mb-2">Over time</h3>
            <div class="grid gap-x-6 gap-y-5 lg:grid-cols-2">
              @for (name of shownNames(); track name) {
                <app-compare-chart
                  [metric]="name"
                  [series]="seriesOf(name)"
                  [lasts]="lastsOf(name)"
                  [time]="tracks().length ? time() : null"
                  (seekTime)="jump($event)"
                />
              }
            </div>
            @if (names().length > shownNames().length) {
              <div class="mt-4 flex justify-center">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="show-all-charts"
                  (click)="showAll.set(true)"
                >
                  Show all {{ names().length }} metrics
                </button>
              </div>
            }
            <p class="hint mt-2">x: simulation time t. A marker shows each run's last value.</p>
          </section>
        }
      </div>
    </app-dialog>
  `,
})
export class CompareRunsDialogComponent {
  /** The runs, in the order they are lettered (A, B, ...). */
  readonly runs = input.required<Run[]>();
  /** Version ids to their numbers, to say which saved version each run ran. */
  readonly versionNumbers = input<Record<string, number>>({});
  readonly closed = output<void>();

  private readonly api = inject(ApiService);
  private readonly loadPlayer = inject(PLAYER_MODULE);

  readonly loading = signal(true);
  readonly loaded = signal<Loaded[]>([]);
  readonly showAll = signal(false);
  private generation = 0;
  private recordings: Promise<RecordedRun[]> = Promise.resolve([]);
  readonly tracks = signal<ReplayTrack[]>([]);
  readonly time = signal(0);
  readonly linking = signal(false);
  readonly linkError = signal<string | null>(null);
  private readonly playback = viewChild(LinkedPlaybackComponent);

  jump(time: number): void {
    this.playback()?.seek(time);
  }

  async toggleLinked(): Promise<void> {
    if (this.tracks().length) {
      this.tracks.set([]);
      return;
    }
    const generation = this.generation;
    this.linking.set(true);
    this.linkError.set(null);
    try {
      const recordings = await this.recordings;
      const tracks = await Promise.all(
        recordings.map((recording, i) => {
          const { name } = recording.run;
          return recording.track(this.letter(i) + (name ? ' · ' + name : ''), this.color(i));
        })
      );
      if (generation === this.generation) {
        this.time.set(0);
        this.tracks.set(tracks);
      }
    } catch {
      if (generation === this.generation)
        this.linkError.set(
          'These recordings could not be linked. Each needs accessible frames and a consistent time scale.'
        );
    } finally {
      if (generation === this.generation) this.linking.set(false);
    }
  }

  readonly rows = computed(() => paramRows(this.runs()));
  readonly differing = computed(() => this.rows().filter((row) => row.differs));
  readonly shared = computed(() => this.rows().filter((row) => !row.differs));

  readonly metrics = computed(() =>
    this.loaded().map((entry) => ('metrics' in entry ? entry.metrics : null))
  );
  readonly failures = computed(() =>
    this.loaded().flatMap((entry, i) =>
      'error' in entry ? [`Run ${runLetter(i)}'s metrics couldn't be loaded: ${entry.error}`] : []
    )
  );
  readonly names = computed(() => metricNames(this.metrics()));
  readonly shownNames = computed(() =>
    this.showAll() ? this.names() : this.names().slice(0, FIRST_CHARTS)
  );

  /** Each metric's last value per run, then each summary entry. No implied ranking. */
  readonly finalRows = computed(() => {
    const metrics = this.metrics();
    const rows = this.names().map((name) => ({
      name,
      numbers: metrics.map((m) => m?.get(name)?.last ?? null),
      texts: null as string[] | null,
    }));
    const summaries = this.runs().map((run) => new Map(summaryEntries(run.summary)));
    const keys = [...new Set(summaries.flatMap((s) => [...s.keys()]))];
    for (const key of keys) {
      const raw = this.runs().map((run) => (run.summary ?? {})[key]);
      // A simulation without summary() has each metric's last value as its summary: already a row.
      if (this.names().includes(key)) continue;
      const name = `summary.${key}`;
      rows.push({
        name,
        numbers: raw.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)),
        texts: summaries.map((s) => s.get(key) ?? '—'),
      });
    }
    return rows.map((row) => {
      return {
        name: row.name,
        values: row.numbers.map((n, i) => ({
          text: row.texts ? row.texts[i] : statText(n),
        })),
      };
    });
  });

  constructor() {
    effect(() => {
      const runs = this.runs();
      untracked(() => void this.load(runs));
    });
    inject(DestroyRef).onDestroy(() => this.generation++);
  }

  private async load(runs: Run[]): Promise<void> {
    const generation = ++this.generation;
    this.linking.set(false);
    this.tracks.set([]);
    this.linkError.set(null);
    this.loading.set(true);
    this.showAll.set(false);
    this.loaded.set([]);
    this.recordings = this.loadPlayer().then((player) =>
      runs.map((run) => new RecordedRun(this.api, player, run))
    );
    let loaded: Loaded[];
    try {
      loaded = await Promise.all(
        (await this.recordings).map(async (recording): Promise<Loaded> => {
          try {
            return { metrics: await recording.metrics() };
          } catch (error) {
            return { error: error instanceof Error ? error.message : errorMessage(error) };
          }
        })
      );
    } catch (error) {
      loaded = runs.map(() => ({ error: String(error) }));
    }
    if (generation !== this.generation) return;
    this.loaded.set(loaded);
    this.loading.set(false);
  }

  seriesOf(name: string): ({ label: string; points: [number, number | null][] } | null)[] {
    return this.metrics().map((m, i) => {
      const series = m?.get(name);
      return series ? { label: `Run ${runLetter(i)}`, points: series.points } : null;
    });
  }

  lastsOf(name: string): (number | null)[] {
    return this.metrics().map((m) => m?.get(name)?.last ?? null);
  }

  letter(i: number): string {
    return runLetter(i);
  }

  color(i: number): string {
    return SERIES_COLORS[i % SERIES_COLORS.length];
  }

  swatch(i: number): string {
    return markerPath(MARKER_SHAPES[i % MARKER_SHAPES.length], 8, 8, 5.5);
  }

  text(value: Parameters<typeof paramText>[0]): string {
    return paramText(value);
  }

  statusLabel(run: Run): string {
    return runStatusLabel(run.status);
  }

  badge(run: Run): string {
    return runStatusBadge(run.status);
  }

  /** `v3 · seed 7 · Dec 10, 02:03 PM`. */
  /** Where each run ended ("A 273, B 500"), when that isn't the same step. */
  readonly unequalSteps = computed(() => {
    const runs = this.runs();
    return runs.every((run) => run.stepsCompleted === runs[0].stepsCompleted)
      ? null
      : runs.map((run, i) => `${this.letter(i)} ${run.stepsCompleted}`).join(', ');
  });

  describe(run: Run): string {
    const version = run.simulationVersionId
      ? this.versionNumbers()[run.simulationVersionId]
      : undefined;
    return [
      run.simulationVersionId ? (version ? `v${version}` : 'saved code') : 'unsaved code',
      `seed ${run.seed}`,
      formatDate(run.createdAtUtc, 'monthDayTime'),
    ].join(' · ');
  }
}
