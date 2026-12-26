import { Component, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { APP_CONFIG } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';
import { Dialog } from '@jagveerllc/platform/ui';
import { ParamFieldsComponent, defaultParams } from '@/shared/components/param-fields';
import type { CreateRunRequest, ParamJSON, ParamValues, RunChange } from '@/api/types';
import { changesCount, changesText } from './run-changes';

/** The batch defaults (the backend's `Runs:Batch:*`). */
const DEFAULT_TIME_LIMIT_SECONDS = 600;
const DEFAULT_CPU_MILLICORES = 1000;
const DEFAULT_MEMORY_MB = 2048;
const MIN_CPU_MILLICORES = 100;
const MIN_MEMORY_MB = 128;

/**
 * A batch run's settings: steps, dt and seed, the parameters, and its resources (time limit, CPU, memory)
 * within the server's caps (`runs` in `/api/config`) and the workspace's `max_run_minutes`. Enter starts the run.
 */
@Component({
  selector: 'app-batch-run-dialog',
  imports: [Dialog, FormsModule, ParamFieldsComponent],
  template: `
    <app-dialog
      heading="Batch run on the server"
      detail="Runs in the background with the resources you choose, and records every metric. Its CPU time counts towards the workspace's usage."
      panelClass="max-w-xl"
      testId="batch-run-dialog"
      (closed)="dismissed.emit()"
    >
      <form class="contents" (ngSubmit)="submit()">
        <div class="dialog-body">
          <h3 class="eyebrow mb-3">Run</h3>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label for="batch-steps" class="label">Steps</label>
              <input
                id="batch-steps"
                name="steps"
                type="number"
                class="input mono"
                min="1"
                max="1000000"
                step="1"
                [placeholder]="defaultSteps() ?? 'default'"
                [ngModel]="steps()"
                (ngModelChange)="steps.set(optional($event))"
              />
            </div>
            <div>
              <label for="batch-dt" class="label">dt</label>
              <input
                id="batch-dt"
                name="dt"
                type="number"
                class="input mono"
                min="0"
                step="any"
                [placeholder]="defaultDt() ?? 'default'"
                [ngModel]="dt()"
                (ngModelChange)="dt.set(optional($event))"
              />
            </div>
            <div>
              <label for="batch-seed" class="label">Seed</label>
              <input
                id="batch-seed"
                name="seed"
                type="number"
                class="input mono"
                min="0"
                step="1"
                placeholder="random"
                [ngModel]="seed()"
                (ngModelChange)="seed.set(optional($event))"
              />
            </div>
          </div>

          <h3 class="eyebrow mt-6 mb-3">Resources</h3>
          <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label for="batch-time" class="label">Time limit (min)</label>
              <input
                id="batch-time"
                name="time"
                type="number"
                class="input mono"
                min="1"
                [max]="maxMinutes()"
                step="1"
                [ngModel]="minutes()"
                (ngModelChange)="minutes.set(optional($event))"
              />
              <p class="hint mono">1–{{ maxMinutes() }}</p>
            </div>
            <div>
              <label for="batch-cpu" class="label">CPU cores</label>
              <input
                id="batch-cpu"
                name="cpu"
                type="number"
                class="input mono"
                [min]="minCores"
                [max]="maxCores"
                step="0.1"
                [ngModel]="cores()"
                (ngModelChange)="cores.set(optional($event))"
              />
              <p class="hint mono">{{ minCores }}–{{ maxCores }}</p>
            </div>
            <div>
              <label for="batch-memory" class="label">Memory (MB)</label>
              <input
                id="batch-memory"
                name="memory"
                type="number"
                class="input mono"
                [min]="minMemory"
                [max]="maxMemory"
                step="128"
                [ngModel]="memory()"
                (ngModelChange)="memory.set(optional($event))"
              />
              <p class="hint mono">{{ minMemory }}–{{ maxMemory }}</p>
            </div>
          </div>
          @if (problem(); as message) {
            <p class="field-error mt-3" role="alert">{{ message }}</p>
          }

          <app-param-fields idPrefix="batch-param-" [schema]="schema()" [(values)]="paramValues" />
          @if (changes().length > 0) {
            <label class="mt-4 flex items-start gap-2 text-sm text-fg-2">
              <input
                type="checkbox"
                name="repeat"
                class="checkbox mt-0.5"
                data-testid="repeat-changes"
                [ngModel]="repeatChanges()"
                (ngModelChange)="repeatChanges.set($event)"
              />
              <span class="min-w-0">
                Repeat what you changed while it ran ({{ count(changes()) }})
                <span class="mono mt-0.5 block text-xs wrap-anywhere text-fg-3">{{
                  text(changes())
                }}</span>
              </span>
            </label>
          }
        </div>
        <div class="dialog-footer">
          <button type="button" (click)="dismissed.emit()" class="btn btn-ghost">Cancel</button>
          <button
            type="submit"
            class="btn btn-primary"
            [disabled]="problem() !== null"
            data-testid="start-batch-run"
          >
            Start batch run
          </button>
        </div>
      </form>
    </app-dialog>
  `,
})
export class BatchRunDialogComponent implements OnInit {
  readonly schema = input<ParamJSON[]>([]);
  /** The values to start from (the live run's), else the defaults. */
  readonly values = input<ParamValues | null>(null);
  /** What changed while the live run went on. */
  readonly changes = input<RunChange[]>([]);
  readonly defaultSteps = input<number | null>(null);
  readonly defaultDt = input<number | null>(null);
  readonly initialSteps = input<number | null>(null);
  readonly initialDt = input<number | null>(null);
  readonly initialSeed = input<number | null>(null);

  readonly confirmed = output<CreateRunRequest>();
  readonly dismissed = output<void>();

  private readonly limits = inject(APP_CONFIG).settings.runs;
  private readonly workspaces = inject(WorkspaceService);

  readonly minCores = MIN_CPU_MILLICORES / 1000;
  readonly maxCores = this.limits.maxCpuMillicores / 1000;
  readonly minMemory = MIN_MEMORY_MB;
  readonly maxMemory = this.limits.maxMemoryMb;
  /** The server's cap, and the workspace's `max_run_minutes` when it is lower. */
  readonly maxMinutes = computed(() => {
    const server = Math.floor(this.limits.maxTimeLimitSeconds / 60);
    const plan = this.workspaces.limit('max_run_minutes');
    return Math.max(0, plan === null ? server : Math.min(server, plan));
  });

  readonly steps = signal<number | null>(null);
  readonly dt = signal<number | null>(null);
  readonly seed = signal<number | null>(null);
  readonly minutes = signal<number | null>(null);
  readonly cores = signal<number | null>(DEFAULT_CPU_MILLICORES / 1000);
  readonly memory = signal<number | null>(Math.min(DEFAULT_MEMORY_MB, this.limits.maxMemoryMb));
  readonly repeatChanges = signal(true);
  paramValues: ParamValues = {};

  readonly count = changesCount;
  readonly text = changesText;

  readonly problem = computed(() => {
    const max = this.maxMinutes();
    if (max < 1) return "This workspace's plan doesn't allow server runs this long.";
    const minutes = this.minutes();
    if (minutes === null || !Number.isInteger(minutes) || minutes < 1 || minutes > max) {
      return `The time limit is a whole number of minutes from 1 to ${max}.`;
    }
    const cores = this.cores();
    if (cores === null || cores < this.minCores || cores > this.maxCores) {
      return `CPU is ${this.minCores} to ${this.maxCores} cores.`;
    }
    const memory = this.memory();
    if (
      memory === null ||
      !Number.isInteger(memory) ||
      memory < this.minMemory ||
      memory > this.maxMemory
    ) {
      return `Memory is ${this.minMemory} to ${this.maxMemory} MB.`;
    }
    const steps = this.steps();
    if (steps !== null && (!Number.isInteger(steps) || steps < 1 || steps > 1_000_000)) {
      return 'Steps is a whole number from 1 to 1,000,000.';
    }
    const dt = this.dt();
    if (dt !== null && !(dt > 0)) return 'dt is a positive number.';
    const seed = this.seed();
    if (seed !== null && (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 32 - 1)) {
      return 'The seed is a whole number from 0 to 4294967295.';
    }
    return null;
  });

  ngOnInit(): void {
    this.minutes.set(Math.min(DEFAULT_TIME_LIMIT_SECONDS / 60, this.maxMinutes()) || null);
    this.steps.set(this.initialSteps());
    this.dt.set(this.initialDt());
    this.seed.set(this.initialSeed());
    this.paramValues = { ...defaultParams(this.schema()), ...(this.values() ?? {}) };
  }

  optional(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  }

  submit(): void {
    if (this.problem() !== null) return;
    const steps = this.steps();
    const dt = this.dt();
    const seed = this.seed();
    // Only the parameters the schema declares (a value of other code would fail the run).
    const names = new Set(this.schema().map((param) => param.name));
    const params = Object.fromEntries(
      Object.entries(this.paramValues).filter(([name]) => names.has(name))
    );
    this.confirmed.emit({
      kind: 'batch',
      timeLimitSeconds: this.minutes()! * 60,
      cpuMillicores: Math.round(this.cores()! * 1000),
      memoryMb: this.memory()!,
      ...(steps !== null ? { steps } : {}),
      ...(dt !== null ? { dt } : {}),
      ...(seed !== null ? { seed } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {}),
      ...(this.repeatChanges() && this.changes().length > 0 ? { changes: this.changes() } : {}),
    });
  }
}
