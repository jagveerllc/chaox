import { Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { formatNumber } from '@jagveerllc/platform/i18n';
import { ConfirmDialogComponent, TabListDirective } from '@jagveerllc/platform/ui';
import { APP_CONFIG } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';
import type { ParamJSON, ParamValue, ParamValues, Run, SweepSpec } from '@/api/types';
import { formatDuration } from '@/features/simulations/runs';
import {
  BATCH_DEFAULTS,
  estimateSweep,
  formatCpu,
  initialForm,
  initialSetting,
  paramOptions,
  planSweep,
  sweepRunLimit,
  valueText,
  type BatchCaps,
  type ParamSetting,
  type SweepFormState,
} from './sweep-spec';
import { pointsText } from './sweep-results';

/** Known metrics are all picked at first, up to this many. */
const MAX_DEFAULT_METRICS = 12;

/**
 * A new sweep: which parameters to sweep (a range or values for numbers, options for choices and booleans) and the
 * fixed values of the rest, the mode (grid, random samples, or a search and what it looks for), seeds, steps, dt and
 * kind, and the metrics to collect. It shows the number of runs and the CPU time they'd take (from the last run, when there is one), and
 * says when the sweep is bigger than the workspace allows.
 */
@Component({
  selector: 'app-sweep-form',
  imports: [FormsModule, ConfirmDialogComponent, TabListDirective],
  host: { class: 'block' },
  template: `
    <form class="space-y-6" (ngSubmit)="submit()" data-testid="sweep-form">
      <section aria-labelledby="sweep-params-title">
        <h3 id="sweep-params-title" class="eyebrow mb-1">Parameters</h3>
        <p class="hint mt-0 mb-3">
          Sweep one or more parameters over a range or a list of values; the others stay fixed.
        </p>
        <ul class="space-y-2">
          @for (param of schema(); track param.name) {
            @let setting = settingOf(param);
            <li
              class="panel px-3 py-2.5"
              [class.border-accent-line]="setting.swept"
              [attr.data-param]="param.name"
            >
              <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
                <label class="flex min-w-0 items-center gap-2" [attr.for]="id(param, 'swept')">
                  <input
                    [id]="id(param, 'swept')"
                    [name]="id(param, 'swept')"
                    type="checkbox"
                    class="checkbox"
                    data-testid="sweep-toggle"
                    [ngModel]="setting.swept"
                    (ngModelChange)="patch(param.name, { swept: $event })"
                  />
                  <span class="mono truncate text-[13px] text-fg" [title]="param.name">{{
                    param.name
                  }}</span>
                  <span class="text-xs text-fg-3">{{ kindText(param) }}</span>
                </label>
                @if (!setting.swept) {
                  <div class="ml-auto flex min-w-0 items-center gap-2">
                    <label class="sr-only" [attr.for]="id(param, 'value')"
                      >{{ param.name }} value</label
                    >
                    @switch (param.kind) {
                      @case ('boolean') {
                        <input
                          [id]="id(param, 'value')"
                          [name]="id(param, 'value')"
                          type="checkbox"
                          class="checkbox"
                          [ngModel]="setting.value"
                          (ngModelChange)="patch(param.name, { value: $event })"
                        />
                      }
                      @case ('choice') {
                        <select
                          [id]="id(param, 'value')"
                          [name]="id(param, 'value')"
                          class="select h-8 w-40 text-[13px]"
                          [ngModel]="optionIndex(param, setting.value)"
                          (ngModelChange)="setOption(param, $event)"
                        >
                          @for (option of param.options ?? []; track $index) {
                            <option [ngValue]="$index">{{ option }}</option>
                          }
                        </select>
                      }
                      @default {
                        <input
                          [id]="id(param, 'value')"
                          [name]="id(param, 'value')"
                          type="number"
                          class="input mono h-8 w-32 text-[13px]"
                          [attr.min]="param.min"
                          [attr.max]="param.max"
                          [step]="param.step ?? (param.kind === 'integer' ? 1 : 'any')"
                          [ngModel]="setting.value"
                          (ngModelChange)="setFixedNumber(param, $event)"
                        />
                      }
                    }
                  </div>
                }
              </div>

              @if (setting.swept) {
                <div class="mt-3 space-y-3">
                  @if (param.kind === 'number' || param.kind === 'integer') {
                    <div
                      class="segmented"
                      appTabList
                      role="radiogroup"
                      [attr.aria-label]="param.name + ' values'"
                    >
                      <button
                        type="button"
                        role="radio"
                        class="segment"
                        [class.segment-active]="setting.axisMode === 'range'"
                        [attr.aria-checked]="setting.axisMode === 'range'"
                        [attr.tabindex]="setting.axisMode === 'range' ? 0 : -1"
                        (click)="patch(param.name, { axisMode: 'range' })"
                      >
                        Range
                      </button>
                      <button
                        type="button"
                        role="radio"
                        class="segment"
                        [class.segment-active]="setting.axisMode === 'values'"
                        [attr.aria-checked]="setting.axisMode === 'values'"
                        [attr.tabindex]="setting.axisMode === 'values' ? 0 : -1"
                        (click)="patch(param.name, { axisMode: 'values' })"
                      >
                        Values
                      </button>
                    </div>
                    @if (setting.axisMode === 'range') {
                      <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        <div>
                          <label class="label" [attr.for]="id(param, 'from')">From</label>
                          <input
                            [id]="id(param, 'from')"
                            [name]="id(param, 'from')"
                            type="number"
                            step="any"
                            class="input mono h-8 text-[13px]"
                            [ngModel]="setting.from"
                            (ngModelChange)="patch(param.name, { from: optional($event) })"
                          />
                        </div>
                        <div>
                          <label class="label" [attr.for]="id(param, 'to')">To</label>
                          <input
                            [id]="id(param, 'to')"
                            [name]="id(param, 'to')"
                            type="number"
                            step="any"
                            class="input mono h-8 text-[13px]"
                            [ngModel]="setting.to"
                            (ngModelChange)="patch(param.name, { to: optional($event) })"
                          />
                        </div>
                        <div>
                          <label
                            class="label"
                            [attr.for]="id(param, 'count')"
                            [class.opacity-45]="state().mode !== 'grid'"
                            >Count</label
                          >
                          <input
                            [id]="id(param, 'count')"
                            [name]="id(param, 'count')"
                            type="number"
                            min="1"
                            step="1"
                            class="input mono h-8 text-[13px]"
                            [disabled]="state().mode !== 'grid'"
                            [ngModel]="setting.count"
                            (ngModelChange)="patch(param.name, { count: optional($event) })"
                          />
                        </div>
                        <label
                          class="flex items-center gap-2 self-end pb-1.5 text-[13px] text-fg-2"
                          [attr.for]="id(param, 'log')"
                        >
                          <input
                            [id]="id(param, 'log')"
                            [name]="id(param, 'log')"
                            type="checkbox"
                            class="checkbox"
                            [ngModel]="setting.log"
                            (ngModelChange)="patch(param.name, { log: $event })"
                          />
                          Log scale
                        </label>
                      </div>
                    } @else {
                      <div>
                        <label class="label" [attr.for]="id(param, 'values')">Values</label>
                        <input
                          [id]="id(param, 'values')"
                          [name]="id(param, 'values')"
                          type="text"
                          inputmode="decimal"
                          class="input mono h-8 text-[13px]"
                          placeholder="0.1, 0.2, 0.5"
                          [ngModel]="setting.valuesText"
                          (ngModelChange)="patch(param.name, { valuesText: $event })"
                        />
                      </div>
                    }
                  } @else {
                    <fieldset>
                      <legend class="sr-only">{{ param.name }} values to sweep</legend>
                      <div class="flex flex-wrap gap-x-4 gap-y-2">
                        @for (option of options(param); track $index) {
                          <label
                            class="mono flex items-center gap-2 text-[13px] text-fg-2"
                            [attr.for]="id(param, 'option-' + $index)"
                          >
                            <input
                              [id]="id(param, 'option-' + $index)"
                              [name]="id(param, 'option-' + $index)"
                              type="checkbox"
                              class="checkbox"
                              [ngModel]="setting.picked.includes(option)"
                              (ngModelChange)="togglePicked(param, option, $event)"
                            />
                            {{ text(option) }}
                          </label>
                        }
                      </div>
                    </fieldset>
                  }
                  @if (problemFor('param:' + param.name); as message) {
                    <p class="field-error mt-0" role="alert">{{ message }}</p>
                  } @else if (preview(param.name); as text) {
                    <p class="mono text-xs text-fg-3" data-testid="axis-preview">{{ text }}</p>
                  }
                  @if (param.help) {
                    <p class="hint mt-0">{{ param.help }}</p>
                  }
                </div>
              }
            </li>
          }
        </ul>
        @if (problemFor('axes'); as message) {
          <p class="hint" data-testid="no-axes">{{ message }}</p>
        }
      </section>

      <section aria-labelledby="sweep-settings-title">
        <h3 id="sweep-settings-title" class="eyebrow mb-3">Runs</h3>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <span class="label" id="sweep-mode-label">Points</span>
            <div class="segmented" appTabList role="radiogroup" aria-labelledby="sweep-mode-label">
              @for (mode of modes; track mode.id) {
                <button
                  type="button"
                  role="radio"
                  class="segment"
                  [attr.data-testid]="'mode-' + mode.id"
                  [class.segment-active]="state().mode === mode.id"
                  [attr.aria-checked]="state().mode === mode.id"
                  [attr.tabindex]="state().mode === mode.id ? 0 : -1"
                  (click)="set({ mode: mode.id })"
                >
                  {{ mode.label }}
                </button>
              }
            </div>
            <p class="hint">{{ modeHint() }}</p>
          </div>
          @if (state().mode === 'random') {
            <div>
              <label class="label" for="sweep-samples">Samples</label>
              <input
                id="sweep-samples"
                name="samples"
                type="number"
                min="1"
                step="1"
                class="input mono"
                [ngModel]="state().samples"
                (ngModelChange)="set({ samples: optional($event) })"
              />
              @if (problemFor('samples'); as message) {
                <p class="field-error" role="alert">{{ message }}</p>
              }
            </div>
          }
          @if (state().mode === 'search') {
            <div>
              <label class="label" for="sweep-tries">Tries</label>
              <input
                id="sweep-tries"
                name="tries"
                type="number"
                min="1"
                step="1"
                class="input mono"
                [ngModel]="state().tries"
                (ngModelChange)="set({ tries: optional($event) })"
              />
              @if (problemFor('tries'); as message) {
                <p class="field-error" role="alert">{{ message }}</p>
              } @else {
                <p class="hint">Two parameters need about 60 tries, four about 250.</p>
              }
            </div>
            <div class="sm:col-span-2" data-testid="search-goal">
              <div class="flex flex-wrap items-start gap-3">
                <div>
                  <span class="label" id="sweep-aim-label">Look for</span>
                  <div
                    class="segmented"
                    appTabList
                    role="radiogroup"
                    aria-labelledby="sweep-aim-label"
                  >
                    @for (aim of aims; track aim.id) {
                      <button
                        type="button"
                        role="radio"
                        class="segment"
                        [attr.data-testid]="'aim-' + aim.id"
                        [class.segment-active]="state().goal.aim === aim.id"
                        [attr.aria-checked]="state().goal.aim === aim.id"
                        [attr.tabindex]="state().goal.aim === aim.id ? 0 : -1"
                        (click)="setGoal({ aim: aim.id })"
                      >
                        {{ aim.label }}
                      </button>
                    }
                  </div>
                </div>
                <div class="min-w-0 flex-[2_1_12rem]">
                  <label class="label" for="sweep-goal">Number</label>
                  <input
                    id="sweep-goal"
                    name="goal"
                    type="text"
                    class="input mono"
                    list="sweep-goals"
                    autocomplete="off"
                    [placeholder]="goalOptions()[0] ?? 'infected error'"
                    [ngModel]="state().goal.metric"
                    (ngModelChange)="setGoal({ metric: $event })"
                  />
                  <datalist id="sweep-goals">
                    @for (name of goalOptions(); track name) {
                      <option [value]="name"></option>
                    }
                  </datalist>
                </div>
                @if (state().goal.aim === 'near') {
                  <div class="min-w-0 flex-[1_1_7rem]">
                    <label class="label" for="sweep-goal-target">Near</label>
                    <input
                      id="sweep-goal-target"
                      name="goalTarget"
                      type="number"
                      step="any"
                      class="input mono"
                      [ngModel]="state().goal.target"
                      (ngModelChange)="setGoal({ target: optional($event) })"
                    />
                  </div>
                }
              </div>
              @if (problemFor('goal'); as message) {
                <p class="field-error" role="alert">{{ message }}</p>
              } @else {
                <p class="hint">
                  A number of the run's result, or a metric's last value. For real numbers given
                  with
                  <code class="code">cx.measured</code>, the lowest error is the best fit.
                </p>
              }
            </div>
          }
          <div>
            <span class="label" id="sweep-seeds-label">Seeds</span>
            <div class="flex flex-wrap items-center gap-2">
              <div
                class="segmented"
                appTabList
                role="radiogroup"
                aria-labelledby="sweep-seeds-label"
              >
                <button
                  type="button"
                  role="radio"
                  class="segment"
                  [class.segment-active]="state().seedsMode === 'count'"
                  [attr.aria-checked]="state().seedsMode === 'count'"
                  [attr.tabindex]="state().seedsMode === 'count' ? 0 : -1"
                  (click)="set({ seedsMode: 'count' })"
                >
                  1 to k
                </button>
                <button
                  type="button"
                  role="radio"
                  class="segment"
                  [class.segment-active]="state().seedsMode === 'list'"
                  [attr.aria-checked]="state().seedsMode === 'list'"
                  [attr.tabindex]="state().seedsMode === 'list' ? 0 : -1"
                  (click)="set({ seedsMode: 'list' })"
                >
                  List
                </button>
              </div>
              @if (state().seedsMode === 'count') {
                <label class="sr-only" for="sweep-seed-count">Number of seeds</label>
                <input
                  id="sweep-seed-count"
                  name="seedCount"
                  type="number"
                  min="1"
                  step="1"
                  class="input mono h-8 w-24 text-[13px]"
                  [ngModel]="state().seedCount"
                  (ngModelChange)="set({ seedCount: optional($event) })"
                />
              } @else {
                <label class="sr-only" for="sweep-seed-list">Seeds</label>
                <input
                  id="sweep-seed-list"
                  name="seedList"
                  type="text"
                  inputmode="numeric"
                  class="input mono h-8 min-w-0 flex-1 text-[13px]"
                  placeholder="1, 7, 42"
                  [ngModel]="state().seedList"
                  (ngModelChange)="set({ seedList: $event })"
                />
              }
            </div>
            @if (problemFor('seeds'); as message) {
              <p class="field-error" role="alert">{{ message }}</p>
            } @else {
              <p class="hint">
                {{
                  state().mode === 'search'
                    ? 'Each try runs once per seed, and its average counts.'
                    : 'Each point runs once per seed; the spread over seeds is the error bar.'
                }}
              </p>
            }
          </div>
          <div>
            <span class="label" id="sweep-kind-label">Kind</span>
            <div class="segmented" appTabList role="radiogroup" aria-labelledby="sweep-kind-label">
              <button
                type="button"
                role="radio"
                class="segment"
                [class.segment-active]="state().kind === 'quick'"
                [attr.aria-checked]="state().kind === 'quick'"
                [attr.tabindex]="state().kind === 'quick' ? 0 : -1"
                (click)="set({ kind: 'quick' })"
              >
                Quick
              </button>
              <button
                type="button"
                role="radio"
                class="segment"
                [class.segment-active]="state().kind === 'batch'"
                [attr.aria-checked]="state().kind === 'batch'"
                [attr.tabindex]="state().kind === 'batch' ? 0 : -1"
                (click)="set({ kind: 'batch' })"
              >
                Batch
              </button>
            </div>
            <p class="hint">
              {{
                state().kind === 'quick'
                  ? 'Each run up to ' + quickLimit + ' s.'
                  : 'Each run with the time, CPU and memory below.'
              }}
            </p>
          </div>
          @if (state().kind === 'batch') {
            <div class="grid grid-cols-3 gap-3 sm:col-span-2" data-testid="batch-resources">
              <div>
                <label for="sweep-minutes" class="label">Time limit (min)</label>
                <input
                  id="sweep-minutes"
                  name="minutes"
                  type="number"
                  min="1"
                  [max]="caps().maxMinutes"
                  step="1"
                  class="input mono"
                  [ngModel]="state().minutes"
                  (ngModelChange)="set({ minutes: optional($event) })"
                />
                <p class="hint mono">1–{{ caps().maxMinutes }}</p>
              </div>
              <div>
                <label for="sweep-cores" class="label">CPU cores</label>
                <input
                  id="sweep-cores"
                  name="cores"
                  type="number"
                  min="0.1"
                  [max]="caps().maxCores"
                  step="0.1"
                  class="input mono"
                  [ngModel]="state().cores"
                  (ngModelChange)="set({ cores: optional($event) })"
                />
                <p class="hint mono">0.1–{{ caps().maxCores }}</p>
              </div>
              <div>
                <label for="sweep-memory" class="label">Memory (MB)</label>
                <input
                  id="sweep-memory"
                  name="memory"
                  type="number"
                  min="128"
                  [max]="caps().maxMemoryMb"
                  step="128"
                  class="input mono"
                  [ngModel]="state().memoryMb"
                  (ngModelChange)="set({ memoryMb: optional($event) })"
                />
                <p class="hint mono">128–{{ caps().maxMemoryMb }}</p>
              </div>
              @if (problemFor('resources'); as message) {
                <p class="field-error col-span-3 mt-0" role="alert">{{ message }}</p>
              }
            </div>
          }
          <div>
            <label for="sweep-steps" class="label">Steps</label>
            <input
              id="sweep-steps"
              name="steps"
              type="number"
              min="1"
              max="1000000"
              step="1"
              class="input mono"
              [placeholder]="defaultSteps() ?? 'default'"
              [ngModel]="state().steps"
              (ngModelChange)="set({ steps: optional($event) })"
            />
            @if (problemFor('steps'); as message) {
              <p class="field-error" role="alert">{{ message }}</p>
            }
          </div>
          <div>
            <label for="sweep-dt" class="label">dt</label>
            <input
              id="sweep-dt"
              name="dt"
              type="number"
              min="0"
              step="any"
              class="input mono"
              [placeholder]="defaultDt() ?? 'default'"
              [ngModel]="state().dt"
              (ngModelChange)="set({ dt: optional($event) })"
            />
            @if (problemFor('dt'); as message) {
              <p class="field-error" role="alert">{{ message }}</p>
            }
          </div>
        </div>
      </section>

      <section aria-labelledby="sweep-metrics-title">
        <h3 id="sweep-metrics-title" class="eyebrow mb-1">Metrics</h3>
        <p class="hint mt-0 mb-3">
          The last value of each goes in the results, next to the numbers of the summary.
        </p>
        @if (metricOptions().length > 0) {
          <div class="flex flex-wrap gap-x-4 gap-y-2">
            @for (name of metricOptions(); track name) {
              <label
                class="mono flex items-center gap-2 text-[13px] text-fg-2"
                [attr.for]="'sweep-metric-' + $index"
              >
                <input
                  [id]="'sweep-metric-' + $index"
                  [name]="'sweep-metric-' + $index"
                  type="checkbox"
                  class="checkbox"
                  [ngModel]="state().metrics.includes(name)"
                  (ngModelChange)="toggleMetric(name, $event)"
                />
                {{ name }}
              </label>
            }
          </div>
        } @else {
          <label for="sweep-metrics" class="label">Metric names</label>
          <input
            id="sweep-metrics"
            name="metrics"
            type="text"
            class="input mono"
            placeholder="infected, recovered"
            [ngModel]="metricsText()"
            (ngModelChange)="setMetricsText($event)"
            (blur)="metricsDraft.set(null)"
          />
          <p class="hint">
            Comma-separated. Run the simulation in the player to list its metrics here.
          </p>
        }
        @if (problemFor('metrics'); as message) {
          <p class="field-error" role="alert">{{ message }}</p>
        }
      </section>

      <section class="panel px-4 py-3" aria-live="polite" data-testid="sweep-estimate">
        <p class="text-sm text-fg">
          <span class="mono font-medium" data-testid="run-count">{{ runsText() }}</span>
          @if (sizeText(); as size) {
            <span class="text-fg-3"> · {{ size }}</span>
          }
        </p>
        <p class="mt-1 text-xs text-fg-3" data-testid="cpu-estimate">{{ cpuText() }}</p>
      </section>

      @if (problemFor('limit'); as message) {
        <div class="notice notice-warning" role="alert" data-testid="limit-warning">
          <p class="flex-1">{{ message }}</p>
          @if (upgradeLink; as href) {
            <a class="btn btn-secondary btn-sm" [href]="href">Upgrade</a>
          }
        </div>
      }
      @if (!available()) {
        <div class="notice notice-info" data-testid="sweeps-unavailable">
          <p class="flex-1">{{ unavailableMessage }}</p>
          @if (upgradeLink; as href) {
            <a class="btn btn-secondary btn-sm" [href]="href">Upgrade</a>
          }
        </div>
      }

      <div class="flex flex-wrap items-center justify-end gap-2">
        <button type="button" class="btn btn-ghost" (click)="cancelled.emit()">Cancel</button>
        <button
          type="submit"
          class="btn btn-primary"
          data-testid="start-sweep"
          [disabled]="!canStart()"
        >
          @if (starting()) {
            <span class="spinner spinner-sm"></span>
            Starting…
          } @else {
            Run on server
          }
        </button>
      </div>
    </form>
    @if (reviewing()) {
      <app-confirm-dialog
        title="Run this follow-up experiment?"
        [message]="
          runsText() +
          ' · ' +
          sizeText() +
          '. ' +
          cpuText() +
          ' This new batch uses the current editor code and files and counts against workspace usage.'
        "
        [confirmLabel]="'Start ' + runsText()"
        [destructive]="false"
        (confirmed)="confirm()"
        (cancelled)="reviewing.set(null)"
      />
    }
  `,
})
export class SweepFormComponent implements OnInit {
  readonly schema = input<readonly ParamJSON[]>([]);
  /** The values to start from (the live run's), else the defaults. */
  readonly values = input<ParamValues | null>(null);
  /** The metric channels the simulation emits, when known (from a run in the player). */
  readonly metrics = input<readonly string[] | null>(null);
  /** Numbers its result is known to have, besides the last run's: how far metrics are from what was measured. */
  readonly results = input<readonly string[]>([]);
  readonly defaultSteps = input<number | null>(null);
  readonly defaultDt = input<number | null>(null);
  /** The run the CPU estimate scales from (the last one with a duration). */
  readonly estimateRun = input<Run | null>(null);
  /** The sweep is being created. */
  readonly starting = input(false);
  readonly followUp = input(false);
  readonly reviewing = signal<ReturnType<typeof planSweep> | null>(null);
  /** The form to start from instead of the defaults ("Refine around it"). */
  readonly prefill = input<SweepFormState | null>(null);

  readonly submitted = output<SweepSpec>();
  readonly cancelled = output<void>();

  private readonly config = inject(APP_CONFIG);
  private readonly workspaces = inject(WorkspaceService);

  readonly state = signal<SweepFormState>(initialForm([], null));
  readonly quickLimit = this.config.settings.runs.quickTimeLimitSeconds;
  readonly upgradeLink = this.workspaces.accountUrl('upgrade');
  readonly unavailableMessage = this.workspaces.serverRunsUnavailableMessage();
  /** Sweeps run on the server: on for the server and in the workspace's plan. */
  readonly available = this.workspaces.serverRunsAvailable;

  /** The most runs a sweep may have here: the workspace's `max_sweep_runs`, the server's cap. */
  readonly limit = computed(() =>
    sweepRunLimit(this.workspaces.limit('max_sweep_runs'), this.config.settings.runs.maxSweepRuns)
  );
  /** A batch sweep's caps: the server's, and the workspace's `max_run_minutes`. */
  readonly caps = computed<BatchCaps>(() => {
    const server = Math.floor(this.config.settings.runs.maxTimeLimitSeconds / 60);
    const plan = this.workspaces.limit('max_run_minutes');
    return {
      maxMinutes: Math.max(0, plan === null ? server : Math.min(server, plan)),
      maxCores: this.config.settings.runs.maxCpuMillicores / 1000,
      maxMemoryMb: this.config.settings.runs.maxMemoryMb,
    };
  });
  readonly plan = computed(() => planSweep(this.schema(), this.state(), this.limit(), this.caps()));

  readonly modes = [
    { id: 'grid', label: 'Grid' },
    { id: 'random', label: 'Random' },
    { id: 'search', label: 'Search' },
  ] as const;
  readonly aims = [
    { id: 'lowest', label: 'Lowest' },
    { id: 'highest', label: 'Highest' },
    { id: 'near', label: 'Near' },
  ] as const;
  readonly modeHint = computed(
    () =>
      ({
        grid: 'Every combination of the values.',
        random: 'Points drawn at random from the ranges and values.',
        search: 'Tries settings, learns from the results, and closes in on the best.',
      })[this.state().mode]
  );
  /** What a search can look for, as far as it is known: the numbers of a result first, then the metrics. */
  readonly goalOptions = computed(() => {
    const summary = Object.entries(this.estimateRun()?.summary ?? {});
    const numbers = summary.filter(([, value]) => typeof value === 'number').map(([name]) => name);
    return [...new Set([...this.results(), ...numbers, ...(this.metrics() ?? [])])];
  });
  readonly metricOptions = computed(() => [...(this.metrics() ?? [])]);
  /** The metrics field as typed while it has the focus: tidying it at each key would drop half-typed names. */
  readonly metricsDraft = signal<string | null>(null);
  readonly metricsText = computed(() => this.metricsDraft() ?? this.state().metrics.join(', '));

  readonly canStart = computed(
    () => this.available() && !this.starting() && this.plan().problems.length === 0
  );

  readonly runsText = computed(() => {
    const runs = this.plan().runs;
    return `${formatNumber(runs)} ${runs === 1 ? 'run' : 'runs'}`;
  });

  readonly sizeText = computed(() => {
    const plan = this.plan();
    if (plan.runs === 0) return '';
    return `${pointsText(this.state().mode, plan.points)} × ${plan.seeds} ${plan.seeds === 1 ? 'seed' : 'seeds'}`;
  });

  readonly cpuText = computed(() => {
    const plan = this.plan();
    const state = this.state();
    const batch = state.kind === 'batch';
    const limit = batch ? (state.minutes ?? 0) * 60 : this.quickLimit;
    const cores = batch ? (state.cores ?? 1) : 1;
    const base = this.estimateRun();
    const steps = state.steps ?? this.defaultSteps();
    const estimate = estimateSweep(base, plan.runs, steps, limit, cores);
    if (!estimate || !base) {
      const full = formatCpu(plan.runs * limit * cores);
      const allocation = `${cores} ${cores === 1 ? 'core' : 'cores'}`;
      return `No recent standalone run with timing. If every run uses the full ${formatDuration(limit)} at ${allocation}, the batch uses ${full}.`;
    }
    const baseSteps = `${formatNumber(base.stepsCompleted)} ${base.stepsCompleted === 1 ? 'step' : 'steps'}`;
    return `About ${formatCpu(estimate.cpuSeconds).replace(/^about /, '')}, from the last run (${formatDuration(base.durationSeconds)} for ${baseSteps}).`;
  });

  ngOnInit(): void {
    const prefill = this.prefill();
    if (prefill) {
      this.state.set(prefill);
      return;
    }
    const state = initialForm(this.schema(), this.values());
    const known = this.metrics() ?? [];
    const caps = this.caps();
    const limit = this.limit();
    this.state.set({
      ...state,
      tries:
        limit === null
          ? state.tries
          : Math.max(1, Math.min(state.tries!, Math.floor(limit / state.seedCount!))),
      goal: { ...state.goal, metric: this.goalOptions()[0] ?? '' },
      // The batch defaults, within this server's and workspace's caps.
      minutes: Math.min(state.minutes ?? BATCH_DEFAULTS.minutes, caps.maxMinutes) || null,
      memoryMb: Math.min(state.memoryMb ?? BATCH_DEFAULTS.memoryMb, caps.maxMemoryMb),
      metrics: known.length <= MAX_DEFAULT_METRICS ? [...known] : [],
    });
  }

  /** A parameter's setting; one the schema gained since the form opened starts fixed. */
  settingOf(param: ParamJSON): ParamSetting {
    return (
      this.state().params.find((setting) => setting.name === param.name) ??
      initialSetting(param, this.values()?.[param.name])
    );
  }

  id(param: ParamJSON, part: string): string {
    return `sweep-${param.name}-${part}`;
  }

  kindText(param: ParamJSON): string {
    const bounds =
      param.min !== undefined && param.max !== undefined ? ` ${param.min}–${param.max}` : '';
    return `${param.kind}${bounds}${param.unit ? ` ${param.unit}` : ''}`;
  }

  options(param: ParamJSON): ParamValue[] {
    return paramOptions(param);
  }

  text(value: ParamValue): string {
    return valueText(value);
  }

  set(patch: Partial<SweepFormState>): void {
    this.state.update((state) => ({ ...state, ...patch }));
  }

  setGoal(patch: Partial<SweepFormState['goal']>): void {
    this.state.update((state) => ({ ...state, goal: { ...state.goal, ...patch } }));
  }

  patch(name: string, patch: Partial<ParamSetting>): void {
    const param = this.schema().find((p) => p.name === name);
    this.state.update((state) => {
      const known = state.params.some((setting) => setting.name === name);
      const params = known || !param ? state.params : [...state.params, this.settingOf(param)];
      return {
        ...state,
        params: params.map((setting) =>
          setting.name === name ? { ...setting, ...patch } : setting
        ),
      };
    });
  }

  /** Numbers stay numbers; an emptied field is null. */
  optional(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  }

  /** A fixed number: integers rounded; an emptied field goes back to the default. */
  setFixedNumber(param: ParamJSON, value: unknown): void {
    const number = this.optional(value);
    this.patch(param.name, {
      value:
        number === null ? param.default : param.kind === 'integer' ? Math.round(number) : number,
    });
  }

  optionIndex(param: ParamJSON, value: ParamValue): number {
    return Math.max(0, (param.options ?? []).indexOf(value));
  }

  setOption(param: ParamJSON, index: number): void {
    const option = param.options?.[index];
    if (option !== undefined) this.patch(param.name, { value: option });
  }

  togglePicked(param: ParamJSON, option: ParamValue, on: boolean): void {
    const picked = this.settingOf(param).picked.filter((value) => value !== option);
    this.patch(param.name, { picked: on ? [...picked, option] : picked });
  }

  toggleMetric(name: string, on: boolean): void {
    const metrics = this.state().metrics.filter((metric) => metric !== name);
    this.set({ metrics: on ? [...metrics, name] : metrics });
  }

  setMetricsText(text: string): void {
    this.metricsDraft.set(text);
    const names = text
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '');
    this.set({ metrics: [...new Set(names)] });
  }

  problemFor(field: string): string | null {
    return this.plan().problems.find((problem) => problem.field === field)?.message ?? null;
  }

  /** The values a swept parameter takes: `5 values: 1, 2.5, 4, …` (grid), or `Drawn from 0.1 to 0.5`. */
  preview(name: string): string | null {
    const axis = this.plan().axes.find((a) => a.name === name);
    if (!axis) return null;
    if (this.state().mode !== 'grid' && axis.range) {
      const setting = this.state().params.find((s) => s.name === name);
      const log = setting?.log ? ', on a log scale' : '';
      const how = this.state().mode === 'search' ? 'Anywhere' : 'Drawn';
      return `${how} from ${valueText(axis.values[0])} to ${valueText(axis.values[1])}${log}`;
    }
    const shown = axis.values.slice(0, 8).map((v) => valueText(v));
    const more =
      axis.values.length > 8 ? `, … ${valueText(axis.values[axis.values.length - 1])}` : '';
    const count = axis.values.length;
    return `${count} ${count === 1 ? 'value' : 'values'}: ${shown.join(', ')}${more}`;
  }

  submit(): void {
    if (!this.canStart()) return;
    if (this.followUp()) this.reviewing.set(this.plan());
    else this.submitted.emit(this.plan().spec);
  }

  confirm(): void {
    const reviewed = this.reviewing();
    this.reviewing.set(null);
    if (reviewed && reviewed === this.plan() && this.canStart()) this.submitted.emit(reviewed.spec);
  }
}
