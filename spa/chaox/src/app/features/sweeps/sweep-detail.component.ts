import { SecretLinkButtonComponent } from '@/features/links/secret-link-button.component';
import { CopyFallbackComponent } from '@/features/simulations/copy-fallback.component';
import {
  Component,
  DOCUMENT,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CompareRunsDialogComponent } from '@/features/compare/compare-runs-dialog.component';
import { isComparable } from '@/features/compare/compare-runs';
import { NgTemplateOutlet } from '@angular/common';
import type { RunWith } from '@/features/simulations/live-player.component';
import {
  ConfirmDialogComponent,
  LoadErrorComponent,
  ToastService,
  scrollBehavior,
} from '@jagveerllc/platform/ui';
import {
  experiment,
  experimentReport,
  isThreshold,
  parseExperiment,
  type Experiment,
  type Objective,
} from './experiment';
import { ExperimentMatrixComponent } from './experiment-matrix.component';
import { FormsModule } from '@angular/forms';
import { catchError, firstValueFrom, forkJoin, of } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { RegionDatePipe, RegionNumberPipe } from '@jagveerllc/platform/i18n';
import { ApiService } from '@/core/services/api.service';
import type { ParamJSON, ParamValue, Run, Sweep, SweepGoal, SweepRunRow } from '@/api/types';
import { CommentsComponent } from '@/features/comments/comments.component';
import { EndNoticeComponent } from '@/features/simulations/end-notice.component';
import { ReplayDialogComponent } from '@/features/simulations/replay-dialog.component';
import {
  LLM_CAPPED_TITLE,
  llmCallsText,
  llmCallsTitle,
  llmCapped,
} from '@/features/simulations/run-llm';
import { formatDuration, runStatusBadge, runStatusLabel } from '@/features/simulations/runs';
import {
  aggregatePoints,
  axisScales,
  formatMetric,
  formatStats,
  goalText,
  heatmapData,
  sensitivityData,
  isActiveSweep,
  metricNames,
  sortPoints,
  specSummary,
  sweepSizeText,
  sweepStatusBadge,
  sweepStatusLabel,
  sweptParams,
  type SortKey,
  type SweepPoint,
} from './sweep-results';
import { refinableSpec, valueText } from './sweep-spec';

/** "Refine around it": the sweep, and the point to zoom in on. */
export interface SweepRefinement {
  sweep: Sweep;
  point: SweepPoint;
}
import { SearchChartComponent } from './charts/search-chart.component';
import { SweepChartComponent } from './charts/sweep-chart.component';
import { SweepHeatmapComponent } from './charts/sweep-heatmap.component';
import { SweepTornadoComponent } from './charts/sweep-tornado.component';

/** How often a sweep that hasn't ended is checked. */
export const SWEEP_POLL_MS = 3000;
/** Rows of the results table shown before "Show all". */
const TABLE_ROWS = 200;
/** The most runs a point's list fetches. */
const MAX_POINT_RUNS = 60;

/**
 * One sweep: its progress (done, failed, total) with Cancel while it runs, polled until it ends; then its results:
 * a sortable table per point (the accessible view, with CSV downloads), a chart of a metric against a swept
 * parameter (a line per value of a second one, error bars over seeds) and a heatmap over two. A point (a table
 * row, a marker, a cell) lists its runs, which replay in the player. Only verified, complete comparisons with
 * an explicit objective have a leader. A search shows its best settings and how it got there instead. Refinement
 * prepares a new batch for review.
 */
@Component({
  selector: 'app-sweep-detail',
  imports: [
    CommentsComponent,
    CopyFallbackComponent,
    FormsModule,
    LoadErrorComponent,
    EndNoticeComponent,
    ExperimentMatrixComponent,
    ConfirmDialogComponent,
    CompareRunsDialogComponent,
    NgTemplateOutlet,
    ReplayDialogComponent,
    SearchChartComponent,
    SweepChartComponent,
    SweepTornadoComponent,
    SweepHeatmapComponent,
    SecretLinkButtonComponent,
    RegionDatePipe,
    RegionNumberPipe,
  ],
  host: { class: 'block' },
  template: `
    @if (sweep(); as s) {
      <div class="space-y-5" [attr.data-sweep-id]="s.id" data-testid="sweep-detail">
        <header>
          <div class="flex flex-wrap items-center gap-2">
            <span class="badge" [class]="statusBadge(s)" data-testid="sweep-status">
              @if (active(s)) {
                <span class="spinner spinner-sm"></span>
              }
              {{ statusLabel(s) }}
            </span>
            <span class="text-sm text-fg">{{ sizeText(s) }}</span>
            @if (queueTime(); as waited) {
              <span class="text-xs text-fg-2" data-testid="queue-delay">{{ waited }}</span>
            }
            <span class="ml-auto text-xs text-fg-3" [title]="s.createdAtUtc">{{
              s.createdAtUtc | regionDate: 'monthDayTime'
            }}</span>
            @if (s.simulationId && !bySecretLink()) {
              <div class="flex flex-wrap items-center gap-1.5">
                <span class="badge" data-testid="sweep-audience">Workspace only</span>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="copy-sweep-link"
                  (click)="copyLink(s, fallback)"
                >
                  {{ !active(s) && analysis() ? 'Copy experiment link' : 'Copy sweep link' }}
                </button>
                <app-copy-fallback #fallback [scope]="s.id" />
                @if (canEdit()) {
                  <app-secret-link-button
                    [simulationId]="s.simulationId"
                    kind="sweep"
                    [itemId]="s.id"
                  />
                }
              </div>
            }
          </div>
          @if (canEdit() && s.inputsPinned) {
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              data-testid="download-inputs"
              (click)="exporting.set(s)"
            >
              Export private inputs
            </button>
          }
          <p class="mono mt-2 text-xs break-words text-fg-2">{{ summary(s) }}</p>
        </header>

        <section aria-label="Progress" data-testid="sweep-progress">
          <div class="flex flex-wrap items-center justify-between gap-2 text-sm">
            <!-- Going: runs done. Ended: runs with a result, so canceled runs never read as done. -->
            <p class="text-fg-2">
              <span class="mono text-fg" data-testid="sweep-counts"
                >{{ (active(s) ? s.done : withResult(s)) | regionNumber }} of
                {{ s.total | regionNumber }}</span
              >
              {{ active(s) ? 'runs done' : 'runs with a result' }}
              @if (s.failed > 0) {
                ·
                <span class="mono text-danger-fg"
                  >{{ s.failed | regionNumber }} without a result</span
                >
              }
              @if (active(s) && s.running) {
                ·
                <span class="mono text-info-fg" data-testid="sweep-running"
                  >{{ s.running }} running</span
                >
              }
              @if (!active(s) && s.total > s.done) {
                ·
                <span class="mono" data-testid="sweep-not-run"
                  >{{ s.total - s.done | regionNumber }} not run</span
                >
              }
            </p>
            <div class="flex flex-wrap items-center gap-1.5">
              <app-end-notice kind="sweep" [item]="s" />
              @if (canEdit() && active(s)) {
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="cancel-sweep"
                  [disabled]="canceling()"
                  (click)="cancel()"
                >
                  @if (canceling()) {
                    <span class="spinner spinner-sm"></span>
                  }
                  Cancel sweep
                </button>
              }
            </div>
          </div>
          <div
            class="mt-2 flex h-2 overflow-hidden rounded-full bg-surface-3"
            role="progressbar"
            aria-label="Runs done"
            [attr.aria-valuemin]="0"
            [attr.aria-valuemax]="s.total"
            [attr.aria-valuenow]="s.done"
            [attr.aria-valuetext]="progressText(s)"
          >
            <div class="h-full bg-accent transition-[width]" [style.width.%]="okPercent(s)"></div>
            <div
              class="h-full bg-danger transition-[width]"
              [style.width.%]="failedPercent(s)"
            ></div>
          </div>
          @if (s.error?.message; as message) {
            <p class="hint text-warning-fg" data-testid="sweep-error">{{ message }}</p>
          } @else if (s.status === 'partial') {
            <p class="hint">
              The sweep stopped before every run could start (a plan or usage limit). Its results so
              far are kept.
            </p>
          }
          @if (active(s)) {
            <p class="hint">
              {{
                goal()
                  ? 'The settings are chosen in rounds, each from the results before it.'
                  : 'All points run the first seed before the next.'
              }}
              With two or more workspace slots, sweeps leave one free for interactive work.
            </p>
          }
        </section>

        @if (resultsError(); as detail) {
          <app-load-error
            class="block"
            compact
            message="The results couldn't be loaded."
            [detail]="detail"
            (retry)="loadResults()"
          />
        } @else if (rows().length === 0 && resultsLoading()) {
          <div class="flex justify-center py-6">
            <div role="status">
              <div class="spinner text-accent-fg" aria-hidden="true"></div>
              <span class="sr-only">Loading…</span>
            </div>
          </div>
        } @else if (points().length === 0) {
          <p class="py-4 text-center text-sm text-fg-3" data-testid="no-results">
            {{ active(s) ? 'Results show up here as runs finish.' : 'This sweep has no results.' }}
          </p>
        } @else {
          @if (goal(); as g) {
            <section
              aria-labelledby="search-title"
              class="panel min-w-0 space-y-4 p-4"
              data-testid="search"
            >
              <header class="flex flex-wrap items-baseline justify-between gap-2">
                <h3 id="search-title" class="section-title text-base">
                  {{ active(s) ? 'Best settings so far' : 'Best settings' }}
                </h3>
                <p class="text-xs text-fg-2">for the {{ goalWords(g) }}</p>
              </header>
              @if (best(); as b) {
                <div class="space-y-3" data-testid="sweep-best" [attr.data-point]="b.point">
                  <dl class="flex flex-wrap gap-x-8 gap-y-3" data-testid="best-params">
                    @for (name of swept(); track name) {
                      <div class="min-w-0">
                        <dt class="mono truncate text-xs text-fg-3">{{ name }}</dt>
                        <dd class="mono text-lg text-fg" [title]="text(b.params[name])">
                          {{ short(b.params[name]) }}
                        </dd>
                      </div>
                    }
                    <div class="min-w-0 border-l border-line pl-8">
                      <dt class="mono truncate text-xs text-fg-3">{{ g.metric }}</dt>
                      <dd class="mono text-lg text-fg" data-testid="best-value">
                        {{ short(b.goal) }}
                      </dd>
                    </div>
                  </dl>
                  <p class="text-xs text-fg-2">
                    Point {{ b.point
                    }}{{
                      b.runs.length > 1 ? ', the average over ' + b.runs.length + ' seeds' : ''
                    }}
                  </p>
                  <ng-container
                    [ngTemplateOutlet]="actions"
                    [ngTemplateOutletContext]="{ $implicit: b, sweep: s }"
                  />
                </div>
                <app-search-chart [goals]="goals()" [goal]="g" (pick)="openPoints($event)" />
              } @else {
                <p class="text-sm text-fg-2" data-testid="no-best">
                  {{
                    active(s)
                      ? 'No finished try has given this number yet.'
                      : 'No try gave this number.'
                  }}
                </p>
              }
            </section>
          }
          @if (analysis(); as experiment) {
            <section
              aria-labelledby="experiment-title"
              class="panel min-w-0 space-y-3 p-4"
              data-testid="experiment"
            >
              <header class="flex flex-wrap items-center justify-between gap-2">
                <h3 id="experiment-title" class="section-title text-base">Compare scenarios</h3>
                @if (experiment.endpoint; as horizon) {
                  <span class="badge"
                    >{{ horizon.stepsCompleted }} steps · dt {{ horizon.dt }}</span
                  >
                }
                @if (!active(s)) {
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-testid="experiment-report"
                    (click)="report(s, experiment)"
                  >
                    Report JSON
                  </button>
                }
              </header>
              <div class="flex flex-wrap items-end gap-2">
                <div class="min-w-0 flex-[2_1_10rem]">
                  <label class="label" for="best-metric">Measure</label>
                  <select
                    id="best-metric"
                    name="bestMetric"
                    class="select mono w-full text-[13px]"
                    data-testid="best-metric"
                    [ngModel]="bestMetric()"
                    (ngModelChange)="chooseMeasure($event)"
                  >
                    @for (name of metrics(); track name) {
                      <option [ngValue]="name">{{ name }}</option>
                    }
                  </select>
                </div>
                <div class="min-w-0 flex-[1_1_10rem]">
                  <label class="label" for="best-goal">Objective</label>
                  <select
                    id="best-goal"
                    name="bestGoal"
                    class="select w-full text-[13px]"
                    data-testid="best-goal"
                    [ngModel]="bestGoal()"
                    (ngModelChange)="bestGoalChoice.set($event)"
                  >
                    <option [ngValue]="null">Compare only</option>
                    <option [ngValue]="'min'">Lowest mean</option>
                    <option [ngValue]="'max'">Highest mean</option>
                    <option [ngValue]="'atMost'">At most (≤)</option>
                    <option [ngValue]="'atLeast'">At least (≥)</option>
                  </select>
                </div>
                @if (usesTarget()) {
                  <div class="min-w-0 flex-[1_1_6rem]">
                    <label class="label" for="experiment-target">Target</label>
                    <input
                      type="number"
                      class="input mono w-full"
                      id="experiment-target"
                      name="experimentTarget"
                      step="any"
                      data-testid="experiment-target"
                      [ngModel]="target()"
                      (ngModelChange)="target.set($event)"
                    />
                  </div>
                }
              </div>
              <p class="text-xs text-fg-2" aria-live="polite" data-testid="coverage">
                <span class="mono text-fg">{{ experiment.included }}/{{ s.total }}</span> valid ·
                mean ± sample SD
                @if (experiment.timedOut) {
                  · {{ experiment.timedOut }} timed out
                }
                @if (experiment.excluded) {
                  · {{ experiment.excluded }} excluded by end time
                }
                @if (experiment.missing) {
                  · {{ experiment.missing }} missing this measure
                }
                @if (experiment.mixed) {
                  · Incompatible time horizons. Inspect individual recordings.
                }
              </p>
              @if (usesTarget()) {
                <p class="hint">
                  Use the model’s own units. Rates count valid observations only. A single seed
                  cannot establish reliability.
                </p>
              }
              <app-experiment-matrix
                [data]="experiment"
                (chooseBaseline)="baselineChoice.set($event)"
                (inspect)="openPoints([$event])"
                (replay)="openRecordings($event)"
              />
              @if (best(); as b) {
                <div
                  class="space-y-2 border-t border-line pt-3"
                  data-testid="sweep-best"
                  [attr.data-point]="b.point"
                >
                  <h4 class="eyebrow">
                    {{
                      usesTarget()
                        ? 'Most runs on target'
                        : bestGoal() === 'min'
                          ? 'Lowest observed mean'
                          : 'Highest observed mean'
                    }}
                  </h4>
                  <p class="text-sm text-fg">
                    Point {{ b.point
                    }}<span class="mono text-fg-2" data-testid="best-params">{{
                      pointParams(b) ? ': ' + pointParams(b) : ''
                    }}</span>
                  </p>
                  <p class="mono text-xs text-fg-2" data-testid="best-value">
                    {{ bestValueText(b) }}
                  </p>
                  <ng-container
                    [ngTemplateOutlet]="actions"
                    [ngTemplateOutletContext]="{ $implicit: b, sweep: s }"
                  />
                </div>
              } @else if (experiment.leaders.length > 1) {
                <p class="hint">{{ experiment.leaders.length }} scenarios tie on this objective.</p>
              } @else if (bestGoal() && !experiment.comparable) {
                <p class="hint">
                  Ranking needs a complete sweep with a verified value for every planned seed.
                </p>
              }
            </section>
          }

          <ng-template #actions let-b let-s="sweep">
            <div class="flex flex-wrap gap-1.5">
              @if (canRefine()) {
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid="use-settings"
                  title="Runs these settings in the player"
                  (click)="useSettings(s, b)"
                >
                  Use these settings
                </button>
                @if (refinable()) {
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-testid="refine-sweep"
                    (click)="refine.emit({ sweep: s, point: b })"
                  >
                    Refine around it
                  </button>
                }
              }
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-testid="best-runs"
                (click)="openPoints([b.point])"
              >
                Its runs
              </button>
            </div>
          </ng-template>

          @if (metrics().length > 0 && swept().length > 0) {
            <section aria-labelledby="sweep-chart-title" class="space-y-3">
              <h3 id="sweep-chart-title" class="eyebrow focus:outline-none" tabindex="-1">Chart</h3>
              <app-sweep-chart
                [sweep]="s"
                [points]="points()"
                [metrics]="metrics()"
                [(metric)]="metricChoice"
                (pick)="openPoints($event)"
              />
            </section>

            @if (sensitivity(); as data) {
              <section aria-labelledby="sweep-sensitivity-title" class="space-y-3">
                <h3 id="sweep-sensitivity-title" class="eyebrow">Sensitivity</h3>
                <p class="hint">Which parameters move {{ data.metric }} most.</p>
                <app-sweep-tornado [data]="data" (pick)="chartAgainst($event)" />
              </section>
            }

            @if (swept().length > 1) {
              <section aria-labelledby="sweep-heatmap-title" class="space-y-3">
                <h3 id="sweep-heatmap-title" class="eyebrow">Heatmap</h3>
                <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <label class="label" for="heat-x">Columns</label>
                    <select
                      id="heat-x"
                      name="heatX"
                      class="select mono h-8 text-[13px]"
                      [ngModel]="heatX()"
                      (ngModelChange)="heatXChoice.set($event)"
                    >
                      @for (name of swept(); track name) {
                        <option [ngValue]="name">{{ name }}</option>
                      }
                    </select>
                  </div>
                  <div>
                    <label class="label" for="heat-y">Rows</label>
                    <select
                      id="heat-y"
                      name="heatY"
                      class="select mono h-8 text-[13px]"
                      [ngModel]="heatY()"
                      (ngModelChange)="heatYChoice.set($event)"
                    >
                      @for (name of swept(); track name) {
                        @if (name !== heatX()) {
                          <option [ngValue]="name">{{ name }}</option>
                        }
                      }
                    </select>
                  </div>
                </div>
                @if (heatData(); as data) {
                  <app-sweep-heatmap [data]="data" (pick)="openPoints($event)" />
                }
              </section>
            }
          }

          <section aria-labelledby="sweep-table-title" class="space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 id="sweep-table-title" class="eyebrow">Results per point</h3>
              <div class="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="download-points"
                  title="Mean, std, min and max of each value over the seeds, one row per point"
                  (click)="download('point')"
                >
                  points.csv
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="download-runs"
                  title="Every run's parameters, seed, status and values"
                  (click)="download('run')"
                >
                  runs.csv
                </button>
              </div>
            </div>
            <!-- relative: keeps the sr-only labels inside the scroller (absolute ones escape it otherwise). -->
            <div class="table-wrap relative">
              <table class="data-table" data-testid="results-table">
                <caption class="sr-only">
                  {{
                    tableCaption()
                  }}
                </caption>
                <thead>
                  <tr>
                    @for (column of columns(); track column.id) {
                      <th scope="col" [attr.aria-sort]="ariaSort(column.key)">
                        <button
                          type="button"
                          class="inline-flex items-center gap-1 hover:text-fg"
                          [class.mono]="column.mono"
                          [attr.data-sort]="column.id"
                          (click)="sortBy(column.key)"
                        >
                          {{ column.label }}
                          @if (ariaSort(column.key); as order) {
                            <span aria-hidden="true">{{ arrows[order] }}</span>
                          }
                        </button>
                      </th>
                    }
                    <th scope="col"><span class="sr-only">Runs</span></th>
                  </tr>
                </thead>
                <tbody>
                  @for (point of shownPoints(); track point.point) {
                    <tr
                      data-testid="result-row"
                      [attr.data-point]="point.point"
                      [attr.data-best]="point.point === best()?.point ? 'true' : null"
                      [class.bg-accent-soft]="selected().includes(point.point)"
                    >
                      <td class="mono whitespace-nowrap text-fg-3">
                        {{ point.point }}
                        @if (point.point === best()?.point) {
                          <span class="badge badge-success ml-1" data-testid="best-badge"
                            >best</span
                          >
                        }
                      </td>
                      @for (name of swept(); track name) {
                        <td class="mono whitespace-nowrap text-fg">
                          {{ text(point.params[name]) }}
                        </td>
                      }
                      <td class="mono text-fg-2">
                        {{ point.n }}/{{ point.runs.length }}
                        @if (point.failed > 0) {
                          <span class="text-danger-fg" [title]="point.failed + ' failed'">!</span>
                        }
                      </td>
                      @if (goal()) {
                        <td class="mono whitespace-nowrap text-fg" data-testid="goal-value">
                          {{ point.goal === null ? '–' : short(point.goal) }}
                        </td>
                      }
                      @for (name of tableMetrics(); track name) {
                        <td
                          class="mono whitespace-nowrap text-fg"
                          [attr.title]="statTitle(point, name)"
                        >
                          {{ stat(point, name) }}
                        </td>
                      }
                      <td class="text-right">
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          data-testid="point-runs"
                          [attr.aria-label]="'Runs of point ' + point.point"
                          (click)="openPoints([point.point])"
                        >
                          Runs
                        </button>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
            @if (sortedPoints().length > shownPoints().length) {
              <div class="flex justify-center">
                <button type="button" class="btn btn-ghost btn-sm" (click)="showAll.set(true)">
                  Show all {{ sortedPoints().length | regionNumber }} points
                </button>
              </div>
            }
          </section>
        }

        @if (selected().length > 0) {
          <section
            class="panel px-4 py-3"
            aria-labelledby="point-runs-title"
            data-testid="point-runs-panel"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3
                id="point-runs-title"
                class="section-title text-sm focus:outline-none"
                tabindex="-1"
              >
                {{ selectedTitle() }}
              </h3>
              <button type="button" class="btn btn-ghost btn-sm -mr-2" (click)="closePoints()">
                Close
              </button>
            </div>
            @if (selectedParams(); as params) {
              <p class="mono mt-1 text-xs text-fg-3">{{ params }}</p>
            }
            @if (pointRunsLoading()) {
              <div class="flex justify-center py-4">
                <div role="status">
                  <div class="spinner text-accent-fg" aria-hidden="true"></div>
                  <span class="sr-only">Loading…</span>
                </div>
              </div>
            } @else {
              <ul class="mt-3 space-y-2" aria-label="Runs of the point">
                @for (item of pointRuns(); track item.row.runId) {
                  <li
                    class="flex flex-wrap items-center gap-2 border-t border-line pt-2 first:border-t-0 first:pt-0"
                    data-testid="point-run"
                    [attr.data-run-id]="item.row.runId"
                  >
                    <span class="badge" [class]="badge(item.run?.status ?? item.row.status)">
                      {{ runStatus(item.run?.status ?? item.row.status) }}
                    </span>
                    <span class="mono text-xs text-fg-2">seed {{ item.row.seed }}</span>
                    @if (llmCalls(item.run); as calls) {
                      <span
                        class="mono text-xs text-fg-3"
                        [title]="llmTitle(item.run)"
                        data-testid="run-llm-count"
                        >{{ calls }}</span
                      >
                    }
                    @if (item.run && llmCapped(item.run)) {
                      <span
                        class="badge badge-warning"
                        [title]="cappedTitle"
                        data-testid="run-llm-capped"
                        >capped</span
                      >
                    }
                    @if (selected().length > 1) {
                      <span class="mono text-xs text-fg-3">point {{ item.row.point }}</span>
                    }
                    <span class="mono min-w-0 flex-1 truncate text-xs text-fg-3">{{
                      valuesText(item.row)
                    }}</span>
                    @if (item.run?.hasRecording) {
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        data-testid="replay-point-run"
                        (click)="replaying.set(item.run)"
                      >
                        Replay
                      </button>
                    } @else if (item.missing) {
                      <span class="text-xs text-fg-3">Deleted</span>
                    }
                  </li>
                }
              </ul>
              @if (pointRunsTruncated()) {
                <p class="hint">Only the first {{ maxPointRuns }} runs are listed.</p>
              }
            }
          </section>
        }

        @if (s.simulationId) {
          <app-comments
            class="border-t border-line pt-5"
            kind="sweep"
            [itemId]="s.id"
            [headingLevel]="3"
          />
        }
      </div>
    } @else if (elsewhere()) {
      <p class="notice notice-danger" role="alert">
        This experiment belongs to another simulation.
      </p>
    } @else if (loadError(); as detail) {
      <app-load-error
        message="The experiment couldn't be loaded."
        [detail]="detail"
        (retry)="load()"
      />
    } @else {
      <div class="flex justify-center py-8">
        <div role="status">
          <div class="spinner text-accent-fg" aria-hidden="true"></div>
          <span class="sr-only">Loading…</span>
        </div>
      </div>
    }

    @if (exporting(); as item) {
      <app-confirm-dialog
        title="Download private experiment inputs?"
        message="The ZIP includes the original code and input files. It can contain private data and stays on this device after the experiment is deleted. Keep it private."
        confirmLabel="Download ZIP"
        [destructive]="false"
        (confirmed)="downloadInputs(item)"
        (cancelled)="exporting.set(null)"
      />
    }
    @if (comparison(); as runs) {
      <app-compare-runs-dialog [runs]="runs" (closed)="comparison.set(null)" />
    }
    @if (replaying(); as run) {
      <app-replay-dialog
        [run]="run"
        [paramsSchema]="paramsSchema()"
        [comments]="!!sweep()?.simulationId && !bySecretLink()"
        (closed)="replaying.set(null)"
      />
    }
  `,
})
export class SweepDetailComponent {
  readonly sweepId = input.required<string>();
  /** Never let a link refine one model using another model's results. */
  readonly expectedSimulationId = input<string | null>(null);
  /** The sweep as the caller has it (shown at once; then fetched and polled). */
  readonly initial = input<Sweep | null>(null);
  /** The simulation's parameter schema, for the replay's params form. */
  readonly paramsSchema = input<ParamJSON[] | null>(null);
  /** Cancel (Members, Admins and Owners of the workspace). */
  readonly canEdit = input(false);
  /** Offer "Refine around it" (the caller can start a sweep of the simulation). */
  readonly canRefine = input(false);
  /** Opened with a secret link: what only members can open is left out. */
  readonly bySecretLink = input(false);

  /** The sweep, each time a fetch or a cancel changes it. */
  readonly changed = output<Sweep>();
  /** "Refine around it": a new sweep zoomed in on the best point. */
  readonly refine = output<SweepRefinement>();
  /** "Use these settings": run the best point in the caller's player. */
  readonly use = output<RunWith>();

  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  private readonly chart = viewChild(SweepChartComponent);

  readonly sweep = signal<Sweep | null>(null);
  readonly loadError = signal<string | null>(null);
  /** The link names a sweep of another simulation. */
  readonly elsewhere = signal(false);
  readonly canceling = signal(false);

  readonly rows = signal<SweepRunRow[]>([]);
  /** The value columns in the server's order. */
  readonly valueColumns = signal<string[] | null>(null);
  /** A search's number for each try. */
  readonly goals = signal<(number | null)[]>([]);
  readonly resultsLoading = signal(false);
  readonly resultsError = signal<string | null>(null);
  /** The `done` count the shown results are from (results are fetched again when it grows). */
  private resultsDone = -1;
  /** The shown results were fetched after the sweep ended (so they are final). */
  private resultsAfterEnd = false;
  private resultsInFlight = false;
  private sweepGeneration = 0;

  /** Admission means the first child was created, independent of when its worker actually began. */
  readonly queueTime = computed(() => {
    const s = this.sweep();
    if (!s || (!s.startedAtUtc && s.status !== 'queued')) return null;
    const elapsed =
      (s.startedAtUtc ? Date.parse(s.startedAtUtc) : Date.now()) - Date.parse(s.createdAtUtc);
    if (!Number.isFinite(elapsed) || elapsed < 0) return null;
    return (
      (s.startedAtUtc ? 'First run queued after ' : 'Waiting for a run slot · ') +
      formatDuration(elapsed / 1000)
    );
  });

  readonly metricChoice = signal<string | null>(null);
  readonly heatXChoice = signal<string | null>(null);
  readonly heatYChoice = signal<string | null>(null);
  readonly bestMetricChoice = signal<string | null>(null);
  readonly bestGoalChoice = signal<Objective>(null);
  readonly bestGoal = this.bestGoalChoice.asReadonly();
  readonly baselineChoice = signal<number | null>(null);
  readonly target = signal<number | null>(null);
  readonly usesTarget = computed(() => isThreshold(this.bestGoal()));
  readonly exporting = signal<Sweep | null>(null);
  readonly comparison = signal<Run[] | null>(null);
  private selectionGeneration = 0;
  private restored = false;

  private readonly sortChoice = signal<SortKey | null>(null);
  readonly sortKey = computed<SortKey>(() => {
    const goal = this.goal();
    return this.sortChoice() ?? (goal ? { kind: 'goal', goal } : { kind: 'point' });
  });
  readonly sortDescending = signal(false);
  readonly showAll = signal(false);

  readonly selected = signal<number[]>([]);
  readonly pointRuns = signal<{ row: SweepRunRow; run: Run | null; missing: boolean }[]>([]);
  readonly pointRunsLoading = signal(false);
  readonly pointRunsTruncated = signal(false);
  readonly maxPointRuns = MAX_POINT_RUNS;
  readonly replaying = signal<Run | null>(null);

  /** What a search looks for; null for another sweep. */
  readonly goal = computed(() => this.sweep()?.spec.goal ?? null);
  readonly swept = computed(() =>
    this.sweep() ? sweptParams(this.sweep()!.spec).map((s) => s.name) : []
  );
  readonly metrics = computed(() =>
    metricNames(this.rows(), this.sweep()?.spec, this.valueColumns())
  );
  readonly points = computed(() =>
    aggregatePoints(this.rows(), this.metrics(), this.goal() ? this.goals() : null)
  );
  /** The table's metrics: a search has its goal in a column of its own (the first of the server's columns). */
  readonly tableMetrics = computed(() => {
    const metric = this.goal()?.metric;
    return this.metrics().filter((name) => name !== metric && name !== `summary.${metric}`);
  });

  readonly metric = computed(() => {
    const choice = this.metricChoice();
    return choice && this.metrics().includes(choice) ? choice : (this.metrics()[0] ?? null);
  });
  readonly bestMetric = computed(() => {
    const choice = this.bestMetricChoice();
    return choice && this.metrics().includes(choice) ? choice : (this.metrics()[0] ?? null);
  });

  readonly analysis = computed(() => {
    const s = this.sweep();
    const metric = this.bestMetric();
    const points = this.points();
    if (!s || !metric || !points.length || this.goal()) return null;
    const baseline = this.baselineChoice() ?? points[0].point;
    return experiment(s, points, {
      metric,
      baseline,
      goal: this.bestGoal(),
      target: this.usesTarget() ? this.target() : null,
    });
  });
  readonly best = computed(() => {
    const goal = this.goal();
    if (goal) {
      const [first] = sortPoints(this.points(), { kind: 'goal', goal }, false);
      return typeof first?.goal === 'number' ? first : null;
    }
    const leaders = this.analysis()?.leaders;
    return leaders?.length === 1 ? leaders[0].point : null;
  });

  chooseMeasure(metric: string): void {
    this.bestMetricChoice.set(metric);
    this.metricChoice.set(metric);
    this.bestGoalChoice.set(null);
    this.target.set(null);
  }

  /** The sweep varied a number, so there is a range to narrow around the best point. */
  readonly refinable = computed(() => {
    const sweep = this.sweep();
    return !!sweep && refinableSpec(sweep.spec);
  });

  /** The swept parameters ranked by how far they move the chosen metric (with two or more swept). */
  readonly sensitivity = computed(() => {
    const metric = this.metric();
    // A search's points crowd around the best, so their averages say little about a parameter.
    if (!metric || this.swept().length < 2 || this.goal()) return null;
    return sensitivityData(this.points(), metric, this.axisScales());
  });

  private readonly axisScales = computed(() =>
    this.sweep() ? axisScales(this.sweep()!.spec, this.points()) : []
  );

  readonly heatX = computed(() => {
    const choice = this.heatXChoice();
    return choice && this.swept().includes(choice) ? choice : (this.swept()[0] ?? null);
  });
  readonly heatY = computed(() => {
    const choice = this.heatYChoice();
    const others = this.swept().filter((name) => name !== this.heatX());
    return choice && others.includes(choice) ? choice : (others[0] ?? null);
  });
  readonly heatData = computed(() => {
    const metric = this.metric();
    const x = this.heatX();
    const y = this.heatY();
    if (!metric || !x || !y) return null;
    return heatmapData(this.points(), metric, x, y, this.axisScales());
  });

  readonly columns = computed((): { id: string; label: string; key: SortKey; mono: boolean }[] => [
    { id: 'point', label: '#', key: { kind: 'point' }, mono: false },
    ...this.swept().map((name) => ({
      id: `param:${name}`,
      label: name,
      key: { kind: 'param' as const, name },
      mono: true,
    })),
    { id: 'n', label: 'Runs', key: { kind: 'n' }, mono: false },
    ...this.goalColumn(),
    ...this.tableMetrics().map((name) => ({
      id: `metric:${name}`,
      label: name,
      key: { kind: 'metric' as const, name },
      mono: true,
    })),
  ]);
  readonly sortedPoints = computed(() =>
    sortPoints(this.points(), this.sortKey(), this.sortDescending())
  );
  readonly shownPoints = computed(() =>
    this.showAll() ? this.sortedPoints() : this.sortedPoints().slice(0, TABLE_ROWS)
  );
  readonly tableCaption = computed(
    () =>
      `Results per point: the swept parameters, the runs with results out of the point's runs, and each value as the mean ± standard deviation over the seeds. ${this.points().length} points${this.goal() ? ', the best first' : ''}.`
  );

  readonly selectedTitle = computed(() => {
    const ids = this.selected();
    return ids.length === 1 ? `Runs of point ${ids[0]}` : `Runs of ${ids.length} points`;
  });
  readonly selectedParams = computed(() => {
    const ids = this.selected();
    if (ids.length !== 1) return null;
    const point = this.points().find((p) => p.point === ids[0]);
    return point ? this.pointParams(point) || null : null;
  });

  constructor() {
    // Another sweep: start over with it.
    effect(() => {
      const id = this.sweepId();
      const expected = this.expectedSimulationId();
      untracked(() => {
        // The caller's copy is only a head start: it changes as the caller hears of updates.
        const initial = this.initial();
        this.sweep.set(
          initial && initial.id === id && (!expected || initial.simulationId === expected)
            ? initial
            : null
        );
        this.elsewhere.set(false);
        this.rows.set([]);
        this.valueColumns.set(null);
        this.goals.set([]);
        this.sortChoice.set(null);
        this.sortDescending.set(false);
        this.resultsError.set(null);
        this.sweepGeneration++;
        this.resultsDone = -1;
        this.resultsInFlight = false;
        this.resultsLoading.set(false);
        this.resultsAfterEnd = false;
        this.selected.set([]);
        this.pointRuns.set([]);
        this.replaying.set(null);
        this.comparison.set(null);
        this.exporting.set(null);
        this.selectionGeneration++;
        this.restored = false;
        this.bestMetricChoice.set(null);
        this.metricChoice.set(null);
        this.bestGoalChoice.set(null);
        this.target.set(null);
        this.baselineChoice.set(null);
        this.showAll.set(false);
        // With a copy to show, its results needn't wait for the fetch.
        if (this.sweep()) this.loadResults();
        this.load();
      });
    });

    // While the sweep hasn't ended, check on it (and on its results as runs finish).
    const timer = setInterval(() => {
      const sweep = this.sweep();
      if (sweep && isActiveSweep(sweep)) this.fetch(sweep.id);
    }, SWEEP_POLL_MS);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  load(): void {
    this.loadError.set(null);
    this.fetch(this.sweepId());
  }

  private fetch(id: string): void {
    const generation = this.sweepGeneration;
    this.api.getSweep(id).subscribe({
      next: (sweep) => {
        if (generation !== this.sweepGeneration || id !== this.sweepId()) return;
        if (this.expectedSimulationId() && this.expectedSimulationId() !== sweep.simulationId) {
          this.sweep.set(null);
          this.elsewhere.set(true);
          return;
        }
        const current = this.sweep();
        if (
          current &&
          (current.done > sweep.done || (!isActiveSweep(current) && isActiveSweep(sweep)))
        )
          return;
        this.update(sweep);
      },
      error: (error: unknown) => {
        if (generation !== this.sweepGeneration || id !== this.sweepId() || this.sweep()) return;
        this.loadError.set(errorMessage(error));
      },
    });
  }

  private update(sweep: Sweep): void {
    this.sweep.set(sweep);
    this.changed.emit(sweep);
    if (this.resultsStale()) this.loadResults();
  }

  /** Results change only as runs end: they are stale when more have ended, and until fetched after the end. */
  private resultsStale(): boolean {
    const sweep = this.sweep();
    return (
      !!sweep &&
      (sweep.done !== this.resultsDone || (!isActiveSweep(sweep) && !this.resultsAfterEnd))
    );
  }

  loadResults(): void {
    const sweep = this.sweep();
    if (!sweep || this.resultsInFlight) return;
    const id = sweep.id;
    const done = sweep.done;
    const ended = !isActiveSweep(sweep);
    const generation = this.sweepGeneration;
    this.resultsInFlight = true;
    this.resultsLoading.set(true);
    this.api.getSweepRunResults(id).subscribe({
      next: (results) => {
        if (generation !== this.sweepGeneration || id !== this.sweepId()) return;
        this.resultsInFlight = false;
        this.resultsLoading.set(false);
        this.resultsDone = done;
        this.resultsAfterEnd = ended;
        this.rows.set(Array.isArray(results?.rows) ? results.rows : []);
        this.valueColumns.set(Array.isArray(results?.columns) ? results.columns : null);
        this.goals.set(results?.goals ?? []);
        if (ended && !this.restored) {
          this.restored = true;
          const query = new URLSearchParams(this.document.location.search);
          const view =
            query.get('sweep') === id
              ? parseExperiment(query.get('experiment'), this.points(), this.metrics())
              : null;
          if (view) {
            this.chooseMeasure(view.metric);
            this.bestGoalChoice.set(view.goal);
            this.target.set(view.target);
            this.baselineChoice.set(view.baseline);
          }
        }
        this.resultsError.set(null);
        // The sweep moved on while this was on its way (polling may have stopped since).
        if (this.resultsStale()) this.loadResults();
      },
      error: (error: unknown) => {
        if (generation !== this.sweepGeneration || id !== this.sweepId()) return;
        this.resultsInFlight = false;
        this.resultsLoading.set(false);
        // Never present a stale subset as a final report after polling has stopped.
        if (this.resultsStale() && this.sweep() && !isActiveSweep(this.sweep()!) && !ended) {
          this.loadResults();
          return;
        }
        if (ended || this.rows().length === 0) this.resultsError.set(errorMessage(error));
      },
    });
  }

  async cancel(): Promise<void> {
    const sweep = this.sweep();
    if (!sweep || this.canceling()) return;
    this.canceling.set(true);
    try {
      const ended = await firstValueFrom(this.api.cancelSweep(sweep.id));
      if (ended.id === this.sweepId()) {
        this.update(ended);
        this.toast.success('Sweep canceled. The runs that finished keep their results.');
      }
    } catch {
      // The error interceptor explained it (RunNotStopped: the sweep is canceled, a run is still going). Show
      // the sweep as it is now.
      this.fetch(sweep.id);
    } finally {
      this.canceling.set(false);
    }
  }

  /** The point's run again: its values over the fixed ones, the first seed, and the sweep's steps and dt. */
  useSettings({ spec }: Sweep, point: SweepPoint): void {
    this.use.emit({
      params: { ...spec.params, ...point.params },
      seed: point.runs[0]?.seed ?? null,
      steps: spec.steps ?? null,
      dt: spec.dt ?? null,
    });
  }

  copyLink(sweep: Sweep, fallback: CopyFallbackComponent): void {
    const query = new URLSearchParams({ sweep: sweep.id });
    const view = this.analysis()?.view;
    if (!this.active(sweep) && view) query.set('experiment', JSON.stringify(view));
    const url = `${this.document.location.origin}/simulations/${sweep.simulationId}?${query.toString()}`;
    void fallback.copy(url, 'Link copied. Only workspace members can open this sweep.');
  }

  async openRecordings(rows: SweepRunRow[]): Promise<void> {
    const generation = ++this.selectionGeneration;
    try {
      const runs = await firstValueFrom(forkJoin(rows.map((row) => this.api.getRun(row.runId))));
      if (generation !== this.selectionGeneration) return;
      if (!runs.every((run, i) => run.id === rows[i].runId && isComparable(run))) {
        this.toast.error('One or more recordings are unavailable.');
        return;
      }
      if (runs.length === 1) this.replaying.set(runs[0]);
      else this.comparison.set(runs);
    } catch {
      if (generation === this.selectionGeneration)
        this.toast.error('One or more recordings are unavailable.');
    }
  }

  async downloadInputs(sweep: Sweep): Promise<void> {
    this.exporting.set(null);
    if (!this.canEdit() || !sweep.inputsPinned || this.sweepId() !== sweep.id) return;
    try {
      const data = await firstValueFrom(this.api.getSweepInputs(sweep.id));
      if (this.sweepId() === sweep.id) this.save(data, `sweep-${sweep.id}-inputs.zip`);
    } catch (error) {
      this.toast.error(`The inputs couldn't be downloaded: ${errorMessage(error)}`);
    }
  }

  report(sweep: Sweep, analysis: Experiment): void {
    const data = new Blob([JSON.stringify(experimentReport(sweep, analysis), null, 2)], {
      type: 'application/json',
    });
    this.save(data, `experiment-${sweep.id}.json`);
  }

  private save(data: Blob, filename: string): void {
    const url = URL.createObjectURL(data);
    const link = this.document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /** The server's results as CSV, with the user's credentials. */
  async download(aggregate: 'run' | 'point'): Promise<void> {
    const sweep = this.sweep();
    if (!sweep) return;
    try {
      const data = await firstValueFrom(this.api.getSweepResultsCsv(sweep.id, aggregate));
      this.save(
        new Blob([data], { type: 'text/csv' }),
        `sweep-${sweep.id.slice(0, 8)}-${aggregate === 'point' ? 'points' : 'runs'}.csv`
      );
    } catch (error) {
      this.toast.error(`The results couldn't be downloaded: ${errorMessage(error)}`);
    }
  }

  /** Charts the metric against a parameter (a bar of the sensitivity chart), and brings the chart into view. */
  chartAgainst(name: string): void {
    this.chart()?.against(name);
    setTimeout(() => {
      const heading = this.host.querySelector<HTMLElement>('#sweep-chart-title');
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() });
    });
  }

  /** Lists the runs of these points (fetched, so they can replay). */
  openPoints(ids: number[]): void {
    const wanted = new Set(ids);
    const rows = this.points()
      .filter((p) => wanted.has(p.point))
      .flatMap((p) => p.runs);
    this.selected.set([...wanted].sort((a, b) => a - b));
    // The list is below the table: bring it into view, and keyboard focus with it.
    setTimeout(() => {
      const heading = this.host.querySelector<HTMLElement>('#point-runs-title');
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() });
    });
    this.pointRunsTruncated.set(rows.length > MAX_POINT_RUNS);
    const listed = rows.slice(0, MAX_POINT_RUNS);
    this.pointRuns.set(listed.map((row) => ({ row, run: null, missing: false })));
    if (listed.length === 0) return;
    this.pointRunsLoading.set(true);
    const generation = this.sweepGeneration;
    const key = this.selected().join(',');
    forkJoin(
      listed.map((row) =>
        row.runId ? this.api.getRun(row.runId).pipe(catchError(() => of(null))) : of(null)
      )
    ).subscribe((runs) => {
      if (generation !== this.sweepGeneration || this.selected().join(',') !== key) return;
      this.pointRunsLoading.set(false);
      this.pointRuns.set(
        listed.map((row, i) => ({ row, run: runs[i], missing: runs[i] === null }))
      );
    });
  }

  closePoints(): void {
    this.selected.set([]);
    this.pointRuns.set([]);
  }

  sortBy(key: SortKey): void {
    if (this.isSorted(key)) this.sortDescending.update((d) => !d);
    else {
      this.sortChoice.set(key);
      // Metrics read best largest first; the rest in order.
      this.sortDescending.set(key.kind === 'metric');
    }
  }

  isSorted(key: SortKey): boolean {
    const current = this.sortKey();
    return (
      current.kind === key.kind &&
      ('name' in current ? current.name : null) === ('name' in key ? key.name : null)
    );
  }

  readonly arrows = { ascending: '↑', descending: '↓', other: '≈' } as const;

  /** How the column's numbers are in order. A goal's best come first: the highest, or the nearest (`other`). */
  ariaSort(key: SortKey): keyof typeof this.arrows | null {
    if (!this.isSorted(key)) return null;
    const aim = key.kind === 'goal' ? key.goal.aim : null;
    if (typeof aim === 'number') return 'other';
    return this.sortDescending() === (aim === 'highest') ? 'ascending' : 'descending';
  }

  private goalColumn(): { id: string; label: string; key: SortKey; mono: boolean }[] {
    const goal = this.goal();
    return goal
      ? [{ id: 'goal', label: goal.metric, key: { kind: 'goal', goal }, mono: true }]
      : [];
  }

  goalWords(goal: SweepGoal): string {
    return goalText(goal);
  }

  /** A value in a few digits. */
  short(value: ParamValue | null | undefined): string {
    return typeof value === 'number' ? formatMetric(value) : valueText(value);
  }

  /** A point run's model calls (the API's count), once it is fetched; null when it made none. */
  llmCalls(run: Run | null): string | null {
    return run ? llmCallsText(run) : null;
  }

  readonly cappedTitle = LLM_CAPPED_TITLE;

  llmCapped(run: Run): boolean {
    return llmCapped(run);
  }

  llmTitle(run: Run | null): string {
    return run ? llmCallsTitle(run) : '';
  }

  stat(point: SweepPoint, metric: string): string {
    return formatStats(point.stats[metric]);
  }

  /** A value's spread in full: over how many runs (a run may not have every value), min and max. */
  statTitle(point: SweepPoint, metric: string): string | null {
    const s = point.stats[metric];
    if (!s) return null;
    return `${s.n} ${s.n === 1 ? 'run' : 'runs'} · min ${formatMetric(s.min)} · max ${formatMetric(s.max)}`;
  }

  /** `infected 30 ± 0.7 over 2 runs`: the best point's value of its metric. */
  bestValueText(point: SweepPoint): string {
    const metric = this.bestMetric();
    const s = metric ? point.stats[metric] : null;
    if (!metric || !s) return '';
    return `${metric} ${formatStats(s)} over ${s.n} ${s.n === 1 ? 'run' : 'runs'}`;
  }

  /** `beta = 0.2 · n = 100`: the point's parameters. */
  pointParams(point: SweepPoint): string {
    return Object.entries(point.params)
      .map(([name, value]) => `${name} = ${valueText(value)}`)
      .join(' · ');
  }

  text(value: unknown): string {
    return valueText(value as never);
  }

  valuesText(row: SweepRunRow): string {
    return Object.entries(row.values ?? {})
      .filter(([, value]) => value !== null && value !== undefined)
      .slice(0, 4)
      .map(([name, value]) => `${name} ${formatMetric(value as number)}`)
      .join(' · ');
  }

  active(sweep: Sweep): boolean {
    return isActiveSweep(sweep);
  }

  statusLabel(sweep: Sweep): string {
    return sweepStatusLabel(sweep.status);
  }

  statusBadge(sweep: Sweep): string {
    return sweepStatusBadge(sweep.status);
  }

  runStatus(status: Run['status']): string {
    return runStatusLabel(status);
  }

  badge(status: Run['status']): string {
    return runStatusBadge(status);
  }

  sizeText(sweep: Sweep): string {
    return sweepSizeText(sweep);
  }

  summary(sweep: Sweep): string {
    return specSummary(sweep.spec);
  }

  /** Runs that ended with a result. */
  withResult(sweep: Sweep): number {
    return Math.max(0, sweep.done - sweep.failed);
  }

  progressText(sweep: Sweep): string {
    const failed = sweep.failed ? `, ${sweep.failed} without a result` : '';
    if (this.active(sweep)) return `${sweep.done} of ${sweep.total} runs done${failed}`;
    const notRun = sweep.total > sweep.done ? `, ${sweep.total - sweep.done} not run` : '';
    return `${this.withResult(sweep)} of ${sweep.total} runs with a result${failed}${notRun}`;
  }

  okPercent(sweep: Sweep): number {
    return sweep.total > 0 ? (Math.max(0, sweep.done - sweep.failed) / sweep.total) * 100 : 0;
  }

  failedPercent(sweep: Sweep): number {
    return sweep.total > 0 ? (sweep.failed / sweep.total) * 100 : 0;
  }
}
