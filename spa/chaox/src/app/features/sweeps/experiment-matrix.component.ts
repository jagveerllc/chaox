import { Component, computed, input, linkedSignal, output } from '@angular/core';
import type { SweepRunRow } from '@/api/types';
import { hit, outcome, type Experiment, type Scenario } from './experiment';
import { formatMetric, formatStats, type SweepPoint } from './sweep-results';
import { valueText } from './sweep-spec';

const PAGE = 6;
const SEEDS = 20;

@Component({
  selector: 'app-experiment-matrix',
  host: { class: 'block min-w-0' },
  template: `
    @let analysis = data();
    @let metric = analysis.view.metric;
    <div class="divide-y divide-line rounded-xl border border-line bg-surface-2/60 px-3">
      @for (scenario of page(); track scenario.point.point) {
        @let p = scenario.point;
        @let baseline = p.point === analysis.baseline.point.point;
        <div class="space-y-2 py-3" data-testid="experiment-point" [attr.data-point]="p.point">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <button
              type="button"
              class="min-w-0 text-left text-[13px] font-semibold break-words text-fg hover:text-accent-fg"
              (click)="inspect.emit(p.point)"
              [title]="'Open runs for point ' + p.point"
            >
              <span class="mono mr-1 text-xs text-fg-3">#{{ p.point }}</span
              >{{ params(p) }}
            </button>
            @if (baseline) {
              <span class="badge badge-info">Baseline</span>
            } @else {
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                (click)="chooseBaseline.emit(p.point)"
              >
                Set baseline
              </button>
            }
            <span class="mono ml-auto text-right text-xs text-fg">
              {{ stats(p.stats[metric]) }}
              @if (scenario.delta !== null && !baseline) {
                <span class="text-fg-2" title="Difference in mean from the baseline">
                  · Δ {{ scenario.delta > 0 ? '+' : '' }}{{ fmt(scenario.delta) }}</span
                >
              }
            </span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <div
              class="flex min-w-0 flex-1 flex-wrap gap-0.5"
              role="group"
              [attr.aria-label]="'Point ' + p.point + ' seeds'"
            >
              @for (seed of seeds(); track seed) {
                @let row = scenario.rows.get(seed);
                @let value = recorded(row, metric);
                @let met = reached(value, analysis.view);
                <button
                  type="button"
                  class="seed mono"
                  data-testid="experiment-seed"
                  [class.missing]="value === null"
                  [class.met]="met === true"
                  [class.missed]="met === false"
                  [class.chosen]="chosen()?.row === row && !!row"
                  [disabled]="!row"
                  [attr.aria-pressed]="chosen()?.row === row && !!row"
                  [attr.aria-label]="label(row, seed, value, met)"
                  [title]="label(row, seed, value, met)"
                  (click)="row && chosen.set({ scenario, row })"
                >
                  {{ met === true ? '✓' : met === false ? '×' : value === null ? '–' : '·' }}
                </button>
              }
            </div>
            <span class="mono text-xs text-fg-2" data-testid="experiment-rate">
              @if (scenario.met !== null) {
                {{ scenario.met }}/{{ scenario.valid }} met
                @if (scenario.valid) {
                  · {{ rate(scenario) }}
                }
              } @else {
                {{ scenario.valid }}/{{ analysis.seeds.length }} valid
              }
            </span>
          </div>
        </div>
      }
    </div>
    <div class="mt-2 flex flex-wrap items-center justify-between gap-1 text-xs text-fg-2">
      <p>
        Seeds {{ seedOffset() + 1 }}–{{ seedOffset() + seeds().length }} of
        {{ analysis.seeds.length }}
        @if (analysis.results[0]?.met != null) {
          · ✓ met · × missed
        }
        · – unavailable
      </p>
      @if (analysis.seeds.length > pageSeeds) {
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            [disabled]="!seedOffset()"
            (click)="seedOffset.set(seedOffset() - pageSeeds)"
          >
            Earlier seeds
          </button>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            [disabled]="seedOffset() + pageSeeds >= analysis.seeds.length"
            (click)="seedOffset.set(seedOffset() + pageSeeds)"
          >
            Later seeds
          </button>
        </div>
      }
      @if (analysis.results.length > pageSize) {
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            [disabled]="!offset()"
            (click)="offset.set(offset() - pageSize)"
          >
            Previous points
          </button>
          <span
            >{{ offset() + 1 }}–{{ offset() + page().length }} of
            {{ analysis.results.length }}</span
          >
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            [disabled]="offset() + pageSize >= analysis.results.length"
            (click)="offset.set(offset() + pageSize)"
          >
            More points
          </button>
        </div>
      }
    </div>
    @if (chosen(); as selection) {
      @let row = selection.row;
      @let base = analysis.baseline.rows.get(row.seed);
      <div
        class="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-accent-line bg-accent-soft p-3"
      >
        <div class="min-w-0 flex-1 text-xs break-words text-fg" aria-live="polite">
          <div class="font-medium">
            Point {{ row.point }} · Seed {{ row.seed }} · {{ reason(row) }}
          </div>
          <div class="mono mt-1">
            {{ metric }} {{ row.values[metric] ?? '–' }}
            @if (base && base.point !== row.point) {
              · baseline {{ base.values[metric] ?? '–' }}
            }
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" (click)="replay.emit([row])">
          Replay
        </button>
        @if (base && base.point !== row.point) {
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="experiment-compare"
            (click)="replay.emit([base, row])"
          >
            Compare replays
          </button>
        }
      </div>
    } @else {
      <p class="hint">
        Select a seed for its exact value and replay. Matching seeds can produce different events.
      </p>
    }
  `,
  styles: `
    .seed {
      flex: 1 0 1.5rem;
      max-width: 3rem;
      min-height: 1.6rem;
      border: 1px solid var(--color-accent-line);
      background-color: var(--color-accent-soft);
      color: var(--color-accent-fg);
      border-radius: 0.3rem;
      font-size: 0.8125rem;
      cursor: pointer;
    }
    .seed:disabled {
      cursor: default;
    }
    .seed:enabled:hover,
    .seed.chosen {
      outline: 2px solid var(--color-fg);
      outline-offset: -2px;
    }
    .seed.met {
      color: var(--color-success-fg);
      border-color: currentColor;
      background-color: color-mix(in srgb, currentColor 12%, transparent);
    }
    .seed.missed {
      color: var(--color-warning-fg);
      border-color: currentColor;
      background: repeating-linear-gradient(
        135deg,
        transparent,
        transparent 3px,
        color-mix(in srgb, currentColor 16%, transparent) 3px,
        color-mix(in srgb, currentColor 16%, transparent) 6px
      );
    }
    .seed.missing {
      color: var(--color-fg-3);
      background-color: var(--color-surface-3);
      border-color: var(--color-line);
    }
    @media (pointer: coarse) {
      .seed {
        flex-basis: 2.15rem;
        min-height: 2.25rem;
      }
    }
  `,
})
export class ExperimentMatrixComponent {
  readonly data = input.required<Experiment>();
  readonly chooseBaseline = output<number>();
  readonly inspect = output<number>();
  readonly replay = output<SweepRunRow[]>();
  readonly pageSize = PAGE;
  readonly pageSeeds = SEEDS;
  readonly fmt = formatMetric;
  readonly stats = formatStats;
  readonly recorded = outcome;
  readonly reached = hit;
  readonly offset = linkedSignal<number, number>({
    source: () => this.data().results.length,
    computation: () => 0,
  });
  readonly seedOffset = linkedSignal<number, number>({
    source: () => this.data().seeds.length,
    computation: () => 0,
  });
  readonly page = computed(() => this.data().results.slice(this.offset(), this.offset() + PAGE));
  readonly seeds = computed(() =>
    this.data().seeds.slice(this.seedOffset(), this.seedOffset() + SEEDS)
  );
  readonly chosen = linkedSignal<Experiment, { scenario: Scenario; row: SweepRunRow } | null>({
    source: this.data,
    computation: () => null,
  });
  params(point: SweepPoint): string {
    return Object.entries(point.params)
      .map(([k, v]) => `${k} = ${valueText(v)}`)
      .join(' · ');
  }
  rate(s: Scenario): string {
    if (s.met === null || !s.valid) return '';
    return `${Number(((s.met * 100) / s.valid).toFixed(2))}%`;
  }
  reason(row: SweepRunRow): string {
    if (row.status !== 'completed') return row.status.replace('_', ' ');
    if (row.eligibility === 'short')
      return `Stopped at step ${row.horizon?.stepsCompleted} of ${row.horizon?.steps}`;
    if (row.eligibility === 'unknown' || row.eligibility === 'mixed')
      return 'Different or unknown end time';
    return row.eligibility === 'common' ? 'Completed' : 'Unverified endpoint';
  }
  label(
    row: SweepRunRow | undefined,
    seed: number,
    value: number | null,
    met: boolean | null
  ): string {
    if (!row) return `Seed ${seed} · Not started`;
    return `Point ${row.point} · Seed ${seed} · ${this.reason(row)} · ${value ?? 'No eligible value'}${met === null ? '' : met ? ' · Met' : ' · Missed'}`;
  }
}
