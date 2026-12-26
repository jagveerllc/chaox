import {
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
} from '@angular/core';
import { errorMessage } from '@jagveerllc/platform/http';
import { LoadMore, pagedList } from '@jagveerllc/platform/lists';
import { Dialog, LoadErrorComponent } from '@jagveerllc/platform/ui';
import { firstValueFrom } from 'rxjs';
import { formatDate } from '@jagveerllc/platform/i18n';
import type { Run, Sweep } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import {
  MAX_COMPARE,
  isComparable,
  metricNames,
  paramRows,
  paramText,
} from '@/features/compare/compare-runs';
import { RecordedRun } from '@/features/compare/recorded-run';
import { PLAYER_MODULE } from '@/features/simulations/run-export';
import { runFacts, runTitle } from '@/features/simulations/runs';
import {
  isActiveSweep,
  metricNames as sweepMetricNames,
  specSummary,
  sweepSizeText,
  sweptParams,
} from '@/features/sweeps/sweep-results';
import { liveMarkdown } from './guide-parts';

type Kind = 'runs' | 'sweeps';

/** What the dialog lists: a saved run or a sweep, by the names that people know it by. */
interface Choice {
  id: string;
  title: string;
  detail: string;
}

/**
 * Picks saved runs or sweeps for a readme. Emits the Markdown that shows them: a secret link to each, on a line of
 * its own.
 */
@Component({
  selector: 'app-insert-live-dialog',
  imports: [Dialog, LoadErrorComponent, LoadMore],
  template: `
    <app-dialog
      heading="Insert a run or sweep"
      [detail]="'Up to ' + max + ' runs play side by side. A sweep shows as its chart.'"
      [busy]="busy()"
      testId="insert-live-dialog"
      (closed)="closed.emit()"
    >
      <div class="dialog-body space-y-4">
        <div class="segmented" role="group" aria-label="Insert">
          @for (option of kinds; track option.id) {
            <button
              type="button"
              class="segment"
              [class.segment-active]="kind() === option.id"
              [attr.aria-pressed]="kind() === option.id"
              [attr.data-testid]="'insert-' + option.id"
              (click)="kind.set(option.id)"
            >
              {{ option.label }}
            </button>
          }
        </div>

        @let pages = list();
        @if (pages.error(); as detail) {
          <app-load-error
            compact
            message="The list couldn't be loaded."
            [detail]="detail"
            (retry)="pages.load()"
          />
        } @else if (pages.loading()) {
          <p class="flex justify-center py-6" role="status">
            <span class="spinner text-accent-fg" aria-hidden="true"></span>
            <span class="sr-only">Loading…</span>
          </p>
        } @else {
          @if (choices().length > 0) {
            <ul
              #items
              class="max-h-64 divide-y divide-line overflow-y-auto rounded-lg border border-line"
              [attr.aria-label]="kind() === 'runs' ? 'Saved runs' : 'Sweeps'"
            >
              @for (choice of choices(); track choice.id) {
                <li>
                  <label
                    class="flex cursor-pointer items-start gap-2.5 px-3 py-2 text-sm hover:bg-white/5"
                  >
                    <input
                      type="checkbox"
                      class="checkbox mt-0.5"
                      [checked]="picked().includes(choice.id)"
                      [disabled]="full() && !picked().includes(choice.id)"
                      (change)="toggle(choice.id)"
                    />
                    <span class="min-w-0">
                      <span class="block break-words text-fg">{{ choice.title }}</span>
                      <span class="mono block text-xs break-words text-fg-3">{{
                        choice.detail
                      }}</span>
                    </span>
                  </label>
                </li>
              }
            </ul>
          } @else {
            <p class="py-6 text-center text-sm text-fg-3" data-testid="insert-empty">
              {{
                kind() === 'runs'
                  ? 'No saved run with a recording yet. Run the simulation and save the run first.'
                  : 'No finished sweep yet.'
              }}
            </p>
          }
          <app-load-more [list]="pages" [quiet]="true" />
        }

        @if (metrics.error(); as error) {
          <p class="text-sm text-danger-fg" role="alert">
            The metrics couldn't be read. {{ message(error) }}
          </p>
        } @else if (metrics.isLoading()) {
          <p class="flex items-center gap-2 text-sm text-fg-3" role="status">
            <span class="spinner spinner-sm"></span>
            Reading the metrics…
          </p>
        } @else if (names().length > 0) {
          <div>
            <label class="label" for="insert-metric">Chart</label>
            <select
              #select
              id="insert-metric"
              class="select mono text-[13px]"
              data-testid="insert-metric"
              (change)="metric.set(select.value)"
            >
              @for (name of names(); track name) {
                <option [value]="name" [selected]="name === metric()">{{ name }}</option>
              }
            </select>
            <p class="hint">What the chart shows first. Readers can choose another metric.</p>
          </div>
        }
      </div>

      <div class="dialog-footer">
        <p class="hint mr-auto basis-full">
          Everyone who can read the readme will see what you insert, and the code that ran. Each is
          a secret link: switch it off under Share to take it off the page.
        </p>
        <button type="button" class="btn btn-ghost" [disabled]="busy()" (click)="closed.emit()">
          Cancel
        </button>
        <button
          type="button"
          class="btn btn-primary"
          [disabled]="picked().length === 0 || metrics.isLoading() || busy()"
          data-testid="insert-live"
          (click)="insert()"
        >
          @if (busy()) {
            <span class="spinner spinner-sm"></span>
          }
          Insert
        </button>
      </div>
    </app-dialog>
  `,
})
export class InsertLiveDialogComponent {
  private readonly api = inject(ApiService);
  private readonly loadPlayer = inject(PLAYER_MODULE);

  readonly simulationId = input.required<string>();
  readonly inserted = output<string>();
  readonly closed = output<void>();

  protected readonly max = MAX_COMPARE;
  protected readonly message = errorMessage;
  protected readonly kinds: readonly { id: Kind; label: string }[] = [
    { id: 'runs', label: 'Runs' },
    { id: 'sweeps', label: 'Sweeps' },
  ];
  protected readonly kind = signal<Kind>('runs');
  protected readonly busy = signal(false);

  private readonly runs = pagedList<Run>({
    fetch: (cursor) => firstValueFrom(this.api.listRuns(this.simulationId(), { cursor })),
    noun: ['run', 'runs'],
  });
  private readonly sweeps = pagedList<Sweep>({
    fetch: (cursor) => firstValueFrom(this.api.listSweeps(this.simulationId(), { cursor })),
    noun: ['sweep', 'sweeps'],
  });
  protected readonly list = computed(() => (this.kind() === 'runs' ? this.runs : this.sweeps));
  protected readonly choices = computed<Choice[]>(() =>
    this.kind() === 'runs'
      ? this.runs
          .items()
          .filter(isComparable)
          .map((run) => ({ id: run.id, title: runTitle(run), detail: runFacts(run) }))
      : this.sweeps
          .items()
          .filter((sweep) => !isActiveSweep(sweep) && sweep.done > sweep.failed)
          .map((sweep) => ({
            id: sweep.id,
            title: `${sweepSizeText(sweep)}, ${formatDate(sweep.createdAtUtc, 'monthDayTime')}`,
            detail: specSummary(sweep.spec),
          }))
  );

  /** In the order they were picked, which is the order they show in. */
  protected readonly picked = linkedSignal<Kind, string[]>({
    source: this.kind,
    computation: () => [],
  });
  protected readonly full = computed(() => this.picked().length >= MAX_COMPARE);

  /** The metrics of the first one picked. */
  protected readonly metrics = resource({
    params: () => this.picked()[0] as string | undefined,
    loader: ({ params }) => this.readMetrics(params),
  });
  protected readonly names = computed(() => (this.metrics.hasValue() ? this.metrics.value() : []));
  protected readonly metric = linkedSignal<string[], string | null>({
    source: this.names,
    computation: (names, previous) =>
      previous?.value && names.includes(previous.value) ? previous.value : (names[0] ?? null),
  });

  constructor() {
    queueMicrotask(() => {
      void this.runs.load();
      void this.sweeps.load();
    });
  }

  protected toggle(id: string): void {
    this.picked.update((ids) =>
      ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]
    );
  }

  protected async insert(): Promise<void> {
    const kind = this.kind();
    const ids = this.picked();
    const labels = kind === 'runs' ? this.runLabels(ids) : this.sweepLabels(ids);
    this.busy.set(true);
    try {
      const lines = await Promise.all(
        ids.map(async (id, i) => {
          const item = kind === 'runs' ? { runId: id } : { sweepId: id };
          const link = await firstValueFrom(this.api.createSecretLink(this.simulationId(), item));
          return liveMarkdown(link.url, labels[i], this.metric());
        })
      );
      // Runs of one paragraph play together. Every sweep stands on its own.
      this.inserted.emit(lines.join(kind === 'runs' ? '\n' : '\n\n'));
    } catch {
      // The interceptor has said why.
    } finally {
      this.busy.set(false);
    }
  }

  private async readMetrics(id: string): Promise<string[]> {
    if (this.kind() === 'runs') {
      const run = this.runs.items().find((r) => r.id === id);
      if (!run) return [];
      return metricNames([await new RecordedRun(this.api, await this.loadPlayer(), run).metrics()]);
    }
    const results = await firstValueFrom(this.api.getSweepRunResults(id));
    const sweep = this.sweeps.items().find((s) => s.id === id);
    return sweepMetricNames(results.rows, sweep?.spec, results.columns);
  }

  /** A run's name, else what sets it apart from the others picked, else when it ran. */
  private runLabels(ids: readonly string[]): string[] {
    const runs = ids.flatMap((id) => this.runs.items().find((run) => run.id === id) ?? []);
    const differing = paramRows(runs).filter((row) => row.differs);
    return runs.map((run, i) =>
      run.name?.trim() || differing.length === 0
        ? runTitle(run)
        : differing.map((row) => `${row.name} ${paramText(row.values[i])}`).join(', ')
    );
  }

  private sweepLabels(ids: readonly string[]): string[] {
    return ids.map((id) => {
      const sweep = this.sweeps.items().find((s) => s.id === id);
      const swept = sweep ? sweptParams(sweep.spec).map(({ name }) => name) : [];
      const metric = this.metric();
      if (!metric || swept.length === 0) return 'Sweep';
      return `${metric} by ${swept.join(' and ')}`;
    });
  }
}
