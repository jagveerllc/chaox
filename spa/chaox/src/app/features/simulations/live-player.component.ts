import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { APP_CONFIG } from '@/core/settings';
import { ApiService } from '@/core/services/api.service';
import { ToastService } from '@jagveerllc/platform/ui';
import { WorkspaceService } from '@/core/workspace.service';
import { valuesAfter } from '@/player/changes';
import { PlayerFrameComponent } from '@/player/player-frame.component';
import type { LoadRequest, PlayerInfo } from '@/player/protocol';
import {
  checkRecording,
  formatBytes,
  RecordingError,
  recordingForm,
  type CheckedRecording,
} from '@/player/recording';
import type { ParamJSON, ParamValues, Run, SimulationError } from '@/api/types';
import { DataFilesStore, fingerprint } from '@/features/data-files/data-files.store';
import { DataFileError } from '@/features/data-files/data-file-cache';
import { errorWhere, formatDuration, reportRequestError } from './runs';
import { pinnedQuery, presetLink, presetQuery, runSetting, type LinkPreset } from './param-link';
import { observeWidth } from '@/shared/utils/observe-width';
import { CopyFallbackComponent } from '@/features/simulations/copy-fallback.component';

/** A run that took this long is worth a reminder to save it. */
const LONG_RUN_MS = 30_000;

/** Values to run with, and its settings (null: the simulation's own). */
export interface RunWith {
  params: ParamValues;
  seed: number | null;
  steps: number | null;
  dt: number | null;
}

/** What a load ran, to tell whether the next Run is the same run again. */
interface LoadedRun {
  key: string;
  /** The source with its data files: what a followed source is compared by. */
  content: string;
}

/**
 * Runs a simulation in the browser: the player page (C9) in live mode, with the run settings (steps, dt,
 * seed) the host keeps, the runtime's status, a run's failure with its line, and Save run. The page renders
 * the parameters form and the playback controls itself.
 *
 * The page gets `init` as soon as it loads, so Pyodide, chaox and numpy load while the person is still
 * reading or typing; Run then only waits for the simulation's other imports and its setup.
 *
 * With `data` (the page's data files, C16), each load first gets the files' list again and their bytes (from
 * memory when it has them) and passes them in `load.files`; the first load waits until the list is known.
 */
@Component({
  selector: 'app-live-player',
  imports: [CopyFallbackComponent, FormsModule, PlayerFrameComponent],
  host: { class: 'flex min-h-0 flex-col' },
  template: `
    <div
      class="relative shrink-0 border-b border-line px-4 py-1.5 max-sm:px-2.5 max-sm:py-1"
      data-testid="run-status"
    >
      <!-- Only the phase is announced: the elapsed time changes too often. The player's bar has the step. -->
      <span class="sr-only" role="status" aria-live="polite" data-testid="run-phase">{{
        phaseLabel()
      }}</span>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 max-sm:gap-1">
        <span
          class="flex min-w-0 flex-1 items-center gap-2 text-sm max-sm:gap-1.5 max-sm:text-xs"
          [class.max-sm:basis-full]="
            phase() === 'starting' ||
            phase() === 'files' ||
            phase() === 'loading' ||
            phase() === 'idle'
          "
        >
          @switch (phase()) {
            @case ('starting') {
              <span class="spinner spinner-sm text-accent-fg"></span>
              <span class="text-fg-2">Starting the player…</span>
            }
            @case ('files') {
              <span class="spinner spinner-sm text-accent-fg"></span>
              <span class="text-fg-2" data-testid="loading-files">Loading the data files…</span>
            }
            @case ('loading') {
              <span class="spinner spinner-sm text-accent-fg"></span>
              <span class="text-fg-2">
                {{
                  stuck()
                    ? 'The setup is taking a long time'
                    : loadRequested()
                      ? 'Loading Python and the simulation'
                      : 'Loading Python, chaox and numpy'
                }}
                <span class="mono text-fg-3">· {{ elapsed() }}</span>
              </span>
            }
            @case ('idle') {
              <span class="size-2 shrink-0 rounded-full bg-success-fg" aria-hidden="true"></span>
              <span class="text-fg-2">
                Python is ready
                @if (runtimeVersion(); as version) {
                  <span class="mono text-fg-3">· chaox {{ version }}</span>
                }
              </span>
            }
            @case ('running') {
              <span
                class="size-2 shrink-0 animate-pulse rounded-full bg-info-fg"
                aria-hidden="true"
              ></span>
              <span class="text-fg">{{
                stuck() ? 'This step is taking a long time' : 'Running'
              }}</span>
            }
            @case ('paused') {
              <span
                class="size-2 shrink-0 rounded-full"
                [class]="status()?.status === 'ready' ? 'bg-success-fg' : 'bg-warning-fg'"
                aria-hidden="true"
              ></span>
              <span class="text-fg">{{ status()?.status === 'ready' ? 'Ready' : 'Paused' }}</span>
            }
            @case ('completed') {
              <svg
                class="size-4 shrink-0 text-success-fg"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path stroke-linecap="round" stroke-linejoin="round" d="M4.5 12.75l6 6 9-13.5" />
              </svg>
              <span class="text-fg">Completed</span>
            }
            @case ('failed') {
              <svg
                class="size-4 shrink-0 text-danger-fg"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z"
                />
              </svg>
              <span class="text-danger-fg">{{ stopped() ? 'Stopped' : 'Failed' }}</span>
            }
          }
          @if (stuck()) {
            <button
              type="button"
              class="btn btn-secondary btn-sm shrink-0"
              data-testid="stop-run"
              title="End the run here. The player keeps what it has drawn."
              (click)="stop()"
            >
              Stop
            </button>
          }
          @if (outdated()) {
            <span
              class="badge badge-warning shrink-0"
              data-testid="earlier-code"
              title="The code changed after this run started. Press Run to run it as it is now."
              >From earlier code</span
            >
          }
        </span>
        <ng-content />
        <button
          type="button"
          class="btn btn-ghost btn-sm px-2"
          title="Steps, time step and seed of the next run"
          aria-controls="run-settings"
          [attr.aria-expanded]="settingsOpen()"
          (click)="settingsOpen.set(!settingsOpen())"
        >
          <span
            ><span class="max-sm:sr-only">Run </span
            ><span class="max-sm:inline-block max-sm:capitalize">settings</span
            >{{ changedSettings() ? ' (' + changedSettings() + ')' : '' }}</span
          >
          <svg
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            aria-hidden="true"
            [class.rotate-180]="settingsOpen()"
          >
            <path
              d="m5 8 5 5 5-5"
              stroke-linecap="round"
              stroke-linejoin="round"
              stroke-width="1.6"
            />
          </svg>
        </button>
        @if (linkTo() && info()) {
          <button
            type="button"
            class="btn btn-ghost btn-sm max-sm:px-1 max-sm:text-xs max-sm:[&>svg]:hidden"
            data-testid="copy-values-link"
            title="Copy a link with this run’s parameters, seed, steps and time step"
            (click)="copyLink(fallback)"
          >
            <svg
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.6"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244"
              />
            </svg>
            Copy run settings
          </button>
          <app-copy-fallback #fallback [scope]="linkTo()!" />
        }
        @if (canSaveRun()) {
          <button
            type="button"
            class="btn btn-ghost btn-sm -mr-2 max-sm:mr-0 max-sm:px-2"
            data-testid="save-run"
            (click)="saveRun()"
            [disabled]="!canExport() || savingRun()"
            title="Save this run's recording, so workspace members can replay it without running again"
          >
            @if (savingRun()) {
              <span class="spinner spinner-sm"></span>
              Saving…
            } @else {
              <svg
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="1.6"
                aria-hidden="true"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3"
                />
              </svg>
              Save run
            }
          </button>
        }
      </div>
      @if (phase() === 'loading' || phase() === 'starting' || phase() === 'files') {
        <div class="absolute inset-x-0 -bottom-px h-0.5 overflow-hidden" aria-hidden="true">
          <div class="loading-bar h-full w-1/3 bg-accent"></div>
        </div>
      } @else if (progress() !== null && (phase() === 'running' || phase() === 'paused')) {
        <div
          class="absolute inset-x-0 -bottom-px h-0.5"
          role="progressbar"
          aria-label="Run progress"
          aria-valuemin="0"
          aria-valuemax="100"
          [attr.aria-valuenow]="roundedProgress()"
        >
          <div
            class="h-full bg-accent transition-all duration-200"
            [style.width.%]="progress()"
          ></div>
        </div>
      }
    </div>

    @if (settingsOpen()) {
      <form
        id="run-settings"
        class="flex shrink-0 flex-wrap items-end gap-3 border-b border-line px-4 py-2.5 max-sm:gap-2 max-sm:px-2.5 max-sm:py-1 max-sm:[&>div]:min-w-0 max-sm:[&>div]:flex-1 max-sm:[&_.input]:px-1.5"
        (ngSubmit)="run()"
        aria-label="Run settings"
      >
        <div class="w-24">
          <label for="run-steps" class="text-xs text-fg-3">Steps</label>
          <input
            id="run-steps"
            name="steps"
            type="number"
            min="1"
            step="1"
            class="input mono h-8 text-sm"
            [placeholder]="defaultSteps()"
            [ngModel]="steps()"
            (ngModelChange)="steps.set(positive($event, true))"
          />
        </div>
        <div class="w-24">
          <label for="run-dt" class="text-xs text-fg-3">dt</label>
          <input
            id="run-dt"
            name="dt"
            type="number"
            min="0"
            step="any"
            class="input mono h-8 text-sm"
            [placeholder]="defaultDt()"
            [ngModel]="dt()"
            (ngModelChange)="dt.set(positive($event, false))"
          />
        </div>
        <div class="w-32">
          <label for="run-seed" class="text-xs text-fg-3">Seed</label>
          <input
            id="run-seed"
            name="seed"
            type="number"
            min="0"
            step="1"
            class="input mono h-8 text-sm"
            placeholder="random"
            [ngModel]="seed()"
            (ngModelChange)="seed.set(seedValue($event))"
          />
        </div>
        <p class="hint mb-1.5 w-full min-w-0 sm:w-auto sm:flex-1">
          @if (info(); as runInfo) {
            Seed {{ runInfo.seed }}.
          }
          Settings apply on the next run. Adjust model parameters in the player.
        </p>
      </form>
    }

    @if (failure(); as error) {
      <!-- The player shows the error with its source line and traceback; this says where, and goes there. -->
      <div
        class="flex shrink-0 items-start gap-3 border-b border-danger-fg/25 bg-danger/8 px-4 py-2.5 text-sm"
        role="alert"
        data-testid="run-error"
      >
        <div class="min-w-0 flex-1">
          <p class="font-medium text-danger-fg">
            {{ stopped() ? 'Stopped' : 'Failed ' + where(error) }}
          </p>
          @if (error.data_file; as name) {
            <!-- C16: only a data file is missing; say that instead of the traceback's words. -->
            <p class="mt-0.5 text-xs text-fg-2" data-testid="missing-data-file">
              The code reads <span class="mono">{{ name }}</span>, which
              {{ filesTab() ? "this simulation doesn't have yet." : "this version doesn't have." }}
            </p>
          } @else {
            <p class="mono mt-0.5 truncate text-xs text-fg-2" [title]="error.message">
              {{ error.message }}
            </p>
          }
        </div>
        @if (error.data_file && filesTab()) {
          <button
            type="button"
            class="btn btn-secondary btn-sm shrink-0"
            data-testid="upload-missing-file"
            (click)="openFiles.emit(error.data_file)"
          >
            Upload {{ error.data_file }}
          </button>
        }
        @if (error.line) {
          <button
            type="button"
            class="btn btn-secondary btn-sm shrink-0"
            data-testid="go-to-line"
            (click)="goToLine.emit(error.line)"
          >
            Go to line {{ error.line }}
          </button>
        }
      </div>
    }

    @if (longRun(); as took) {
      <div
        class="flex shrink-0 items-center gap-3 border-b border-line px-4 py-2 text-sm text-fg-2"
        role="status"
        data-testid="long-run"
      >
        <p class="min-w-0 flex-1">
          This run took {{ took }} and isn't saved. Save it to replay it without running it again.
        </p>
        <button
          type="button"
          class="btn btn-secondary btn-sm shrink-0"
          data-testid="save-long-run"
          [disabled]="savingRun()"
          (click)="saveRun()"
        >
          {{ savingRun() ? 'Saving…' : 'Save run' }}
        </button>
      </div>
    }

    <!-- Scrolls when the player is taller than the panel: a tab stop, so keyboards can scroll it too. -->
    <div
      class="min-h-0 flex-1 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-fg"
      tabindex="0"
      role="region"
      aria-label="Player panel"
    >
      <app-player-frame
        mode="live"
        label="Simulation player"
        [fill]="wide()"
        [minHeight]="360"
        (started)="onStarted()"
      />
    </div>
  `,
  styles: `
    .loading-bar {
      animation: loading 1.4s ease-in-out infinite;
    }
    @keyframes loading {
      from {
        transform: translateX(-100%);
      }
      to {
        transform: translateX(300%);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .loading-bar {
        animation: none;
        width: 100%;
        opacity: 0.4;
      }
    }
  `,
})
export class LivePlayerComponent {
  /** The code Run runs (the editor's, saved or not). */
  readonly source = input.required<string>();
  /**
   * Load the source as soon as the page starts, so the first frame (and the parameters form) shows without a
   * click, and the page's spare worker is warm for the next run.
   */
  readonly autoLoad = input(true);
  /** Play the source loaded at start (the read-only page); the editor waits for Run. */
  readonly autoPlay = input(false);
  /** Load the source again whenever it changes (another version on the read-only page; never the editor's). */
  readonly followSource = input(false);
  readonly settingsOpen = signal(false);
  /** The simulation that Save run uploads to; null hides Save run (no storage, or the caller can't edit). */
  readonly saveRunTo = input<string | null>(null);
  /** The data files runs get (the page's store, bound to the version shown); null: none. */
  readonly data = input<DataFilesStore | null>(null);
  /** The page has a Files tab where a missing data file can be uploaded (the editor). */
  readonly filesTab = input(false);
  /**
   * Values and a seed to start with (a link's `?p.<name>=...&seed=`): the first load of the source uses them; later
   * runs keep what the player's form shows.
   */
  readonly preset = input<LinkPreset | null>(null);
  readonly publishedVersion = input<number | null>(null);
  /** The model URL for Copy run settings. Null hides the action. */
  readonly linkTo = input<string | null>(null);

  /** Go to a line of the source (a failure's). */
  readonly goToLine = output<number>();
  /** The current run's failure changed (null when there's none). */
  readonly failureChange = output<SimulationError | null>();
  readonly runSaved = output<Run>();
  /** A run of the current load completed (every step done): once per load. */
  readonly completed = output<void>();
  /** Upload the data file a run missed (its name), in the page's Files tab. */
  readonly openFiles = output<string>();

  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly workspaces = inject(WorkspaceService);
  private readonly limits = inject(APP_CONFIG).settings.runs;

  private readonly frame = viewChild(PlayerFrameComponent);
  private readonly width = observeWidth();
  /** Room for the parameters beside the picture (from the same width on as in the player's own styles). */
  readonly wide = computed(() => this.width() >= 900);

  readonly steps = signal<number | null>(null);
  readonly dt = signal<number | null>(null);
  readonly seed = signal<number | null>(null);
  /** How many settings the next run doesn't take from the simulation. */
  readonly changedSettings = computed(
    () => [this.steps(), this.dt(), this.seed()].filter((value) => value !== null).length
  );
  readonly savingRun = signal(false);
  /** This load's run has been saved. */
  private readonly saved = signal(false);
  /** For how long this load's run has played so far, without its pauses. */
  private readonly ranMs = signal(0);
  private playingSince: number | null = null;

  /** Stop ended this load's run: its recording went with it. */
  readonly stopped = signal(false);
  /** Values the person has set in the player's form (or a link did): they outlive an edit of the code. */
  private chosen: ParamValues = {};

  private readonly started = signal(false);
  private readonly loaded = signal<LoadedRun | null>(null);
  /** A load is getting its data files. */
  private readonly fetchingFiles = signal(false);
  /** Run was pressed meanwhile. */
  private playOnceLoaded = false;
  /** Why the last load's data files couldn't be had. */
  private readonly filesError = signal<string | null>(null);
  private loadGeneration = 0;
  /** The preset a load has used (each preset is used once, by the first load after it is set). */
  private usedPreset: LinkPreset | null = null;
  /** The load whose completion was announced. */
  private completedLoad = -1;
  private readonly loadingSince = signal(Date.now());
  private readonly now = signal(Date.now());

  readonly status = computed(() => this.frame()?.status() ?? null);
  // The frame still describes the previous run while a new load is collecting its files.
  readonly info = computed(() =>
    this.fetchingFiles() || this.filesError() ? null : (this.frame()?.info() ?? null)
  );
  /** The values the run has now: those it started with, then what changed while it went on. */
  readonly values = computed<ParamValues | null>(() => {
    const info = this.info();
    return info?.values ? valuesAfter(info.values, info.changes) : null;
  });
  readonly runtimeVersion = computed(() => this.frame()?.runtime()?.chaox ?? null);
  /** A load was sent and the page hasn't reported a status of its run yet. */
  readonly loadRequested = computed(() => this.loaded() !== null);
  /** A run of the current load has done at least one step: there is something worth saving. */
  readonly canExport = computed(() => {
    const status = this.status();
    return (
      this.loaded() !== null &&
      !this.stopped() &&
      !this.fetchingFiles() &&
      !this.filesError() &&
      !!status &&
      status.status !== 'loading-runtime' &&
      status.step >= 1
    );
  });
  readonly canSaveRun = computed(() => this.saveRunTo() !== null);
  /** How long the run took that has just ended, when that was long, it can be saved and nobody has. */
  readonly longRun = computed(() => {
    const ended = this.phase() === 'completed' || this.phase() === 'failed';
    return ended &&
      this.canSaveRun() &&
      this.canExport() &&
      !this.saved() &&
      this.ranMs() >= LONG_RUN_MS
      ? formatDuration(this.ranMs() / 1000)
      : null;
  });

  /** What the status line shows. */
  readonly phase = computed(() => {
    if (!this.started()) return 'starting';
    if (this.filesError()) return 'failed';
    // A version without data files (a new simulation's) still asks for the list; that's part of loading it.
    if (this.fetchingFiles()) return (this.data()?.files()?.length ?? 0) > 0 ? 'files' : 'loading';
    const status = this.status()?.status ?? 'loading-runtime';
    if (status === 'loading-runtime') return 'loading';
    if (status === 'failed') return 'failed';
    if (!this.loaded()) return 'idle';
    if (status === 'ready' || status === 'paused') return 'paused';
    return status;
  });

  /** The simulation's code hasn't returned for seconds: a slow step, or a loop that never ends. */
  readonly stuck = computed(() => !this.fetchingFiles() && (this.status()?.stuck ?? false));
  /** What the player shows ran other code (or data files) than Run would run now. */
  readonly outdated = computed(() => {
    const loaded = this.loaded();
    return loaded !== null && !this.followSource() && loaded.content !== this.content();
  });
  /** Playing exactly what Run would run now, so the page's button pauses it instead. */
  readonly isRunning = computed(
    () => this.phase() === 'running' && this.loaded()?.key === this.key()
  );
  readonly failure = computed<SimulationError | null>(() => {
    const files = this.filesError();
    if (files) return { phase: 'load', message: files, line: null, step: null };
    return this.phase() === 'failed' ? (this.status()?.error ?? null) : null;
  });

  readonly elapsed = computed(() => `${((this.now() - this.loadingSince()) / 1000).toFixed(1)} s`);
  readonly plannedSteps = computed(() => {
    const steps = this.info()?.settings.steps;
    return typeof steps === 'number' && steps > 0 ? steps : null;
  });
  readonly progress = computed(() => {
    const planned = this.plannedSteps();
    const step = this.status()?.step ?? 0;
    return planned ? Math.min(100, (step / planned) * 100) : null;
  });
  readonly roundedProgress = computed(() => Math.round(this.progress() ?? 0));
  /** The phase in words, for the live region (no counters). */
  readonly phaseLabel = computed(() => {
    switch (this.phase()) {
      case 'starting':
        return 'Starting the player';
      case 'files':
        return 'Loading the data files';
      case 'loading':
        if (this.stuck()) return 'The setup is taking a long time';
        return this.loadRequested() ? 'Loading Python and the simulation' : 'Loading Python';
      case 'idle':
        return 'Python is ready';
      case 'running':
        return this.stuck() ? 'This step is taking a long time' : 'Running';
      case 'paused':
        return this.status()?.status === 'ready' ? 'Ready' : 'Paused';
      case 'completed':
        return 'Completed';
      case 'failed': {
        const error = this.failure();
        return error ? `Failed ${errorWhere(error)}: ${error.message}` : 'Failed';
      }
      default:
        return '';
    }
  });

  readonly defaultSteps = computed(() => {
    const steps = this.info()?.settings.steps;
    return steps === null ? 'until stopped' : String(steps ?? 'default');
  });
  readonly defaultDt = computed(() => String(this.info()?.settings.dt ?? 'default'));

  constructor() {
    // The elapsed time while Python loads.
    const timer = setInterval(() => {
      if (this.phase() === 'loading' || this.phase() === 'starting') this.now.set(Date.now());
    }, 200);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));

    effect(() => this.failureChange.emit(this.failure()));
    effect(() => {
      const values = this.values();
      if (values) this.chosen = changedValues(values, this.info()?.params ?? []);
    });

    effect(() => {
      const running = this.phase() === 'running';
      untracked(() => {
        const since = this.playingSince;
        if (running) this.playingSince ??= Date.now();
        else if (since !== null) {
          this.playingSince = null;
          this.ranMs.update((ms) => ms + Date.now() - since);
        }
      });
    });

    // The form and the initial load must agree, including when only run settings were shared.
    effect(() => {
      const preset = this.preset();
      this.seed.set(preset?.seed ?? null);
      this.steps.set(preset?.steps ?? null);
      this.dt.set(preset?.dt ?? null);
    });

    effect(() => {
      if (this.phase() !== 'completed' || !this.canExport()) return;
      untracked(() => {
        if (this.completedLoad === this.loadGeneration) return;
        this.completedLoad = this.loadGeneration;
        this.completed.emit();
      });
    });

    // Once the page has started and the source (and the list of data files) is there, load it: once per page
    // start, or on each change of source or files when following them.
    effect(() => {
      const source = this.source();
      if (!this.autoLoad() || !this.started() || !source) return;
      const data = this.data();
      if (data && !data.settled()) return;
      const loaded = this.loaded();
      if (loaded && (!this.followSource() || loaded.content === this.content())) return;
      untracked(() => this.load(this.autoPlay()));
    });
  }

  onStarted(): void {
    // The page (re)started: whatever it ran is gone, and it is loading Python again. A load still getting its
    // files is dropped too (the page loads the source again once it is ready).
    this.loadGeneration++;
    this.fetchingFiles.set(false);
    this.filesError.set(null);
    this.loaded.set(null);
    this.loadingSince.set(Date.now());
    this.now.set(Date.now());
    this.started.set(true);
  }

  /**
   * Run: plays a loaded run that is ready or paused; otherwise loads the source (and plays it). The parameter values
   * set in the player are kept, also after an edit of the code where it still takes them.
   */
  run(): void {
    if (!this.started()) return;
    if (this.fetchingFiles()) {
      this.playOnceLoaded = true;
      return;
    }
    const status = this.status()?.status;
    const loaded = this.loaded();
    if (
      loaded &&
      !this.filesError() &&
      loaded.key === this.key() &&
      (status === 'ready' || status === 'paused')
    ) {
      this.frame()?.control('play');
      return;
    }
    this.load(true);
  }

  /** Run from the start with these values and settings instead of the ones set in the player. */
  runWith({ params, seed, steps, dt }: RunWith): void {
    this.seed.set(seed);
    this.steps.set(steps);
    this.dt.set(dt);
    this.load(true, params);
  }

  pause(): void {
    this.frame()?.control('pause');
  }

  stop(): void {
    this.stopped.set(true);
    this.frame()?.control('stop');
  }

  /**
   * The parameter schema and runtime version the page reported for exactly `source`, for saving with it; null
   * when the last run was of other code (or hasn't reported).
   */
  schemaFor(source: string): { paramsSchema: ParamJSON[]; runtimeVersion: string | null } | null {
    const info = this.infoFor(source);
    return info ? { paramsSchema: info.params, runtimeVersion: this.runtimeVersion() } : null;
  }

  /** The info and parameter values of the last run of exactly `source`, for a server run of the same. */
  infoFor(source: string): PlayerInfo | null {
    if (this.data()?.enabled && this.data()?.files() === null) return null;
    return this.loaded()?.content === JSON.stringify([source, this.files()]) ? this.info() : null;
  }

  /**
   * The current run's recording from the player page, checked (C4 paths only: the page runs user code). Rejects with
   * a RecordingError when there is none or it fails the checks.
   */
  async recording(): Promise<CheckedRecording> {
    const frame = this.frame();
    if (!frame) throw new Error('The player is not open.');
    const exported = await frame.exportRecording();
    if (Object.keys(exported.files).length === 0) {
      throw new RecordingError(exported.error?.message ?? 'There is no run to save yet.');
    }
    return checkRecording(exported.files);
  }

  async saveRun(): Promise<void> {
    const simulationId = this.saveRunTo();
    // Nothing has run yet: a recording of setup alone isn't worth keeping (or sharing).
    if (!simulationId || this.savingRun() || !this.canExport()) return;
    const generation = this.loadGeneration;
    this.savingRun.set(true);
    try {
      const recording = await this.recording();
      if (recording.bytes > this.limits.maxUploadBytes) {
        this.toast.warning(
          `This run's recording is ${formatBytes(recording.bytes)}; the server saves at most ${formatBytes(this.limits.maxUploadBytes)}. Fewer steps make it smaller.`,
          8000
        );
        return;
      }
      const run = await firstValueFrom(
        this.api.uploadRun(simulationId, recordingForm(recording.files))
      );
      if (generation === this.loadGeneration) this.saved.set(true);
      this.toast.success('Run saved. Workspace members can replay it from Runs.');
      this.runSaved.emit(run);
    } catch (error) {
      if (error instanceof Error) {
        // The recording failed its checks, or the page didn't export it.
        this.toast.error(error.message || "The run couldn't be saved.");
      } else {
        reportRequestError(error, this.toast, this.workspaces, "The run couldn't be saved.");
      }
    } finally {
      this.savingRun.set(false);
    }
  }

  /** Use the settings the player actually ran, not pending edits to the next run. */
  valuesQuery(): string | null {
    const info = this.info();
    return info ? presetQuery(this.values(), info.params, info.seed, info.settings) : null;
  }

  valuesLink(): string | null {
    const base = this.linkTo();
    const query = this.valuesQuery();
    if (!base || query === null) return null;
    const absolute = /^https?:\/\//.test(base) ? base : `${window.location.origin}${base}`;
    return presetLink(absolute, pinnedQuery(query, this.publishedVersion()));
  }

  async copyLink(fallback: CopyFallbackComponent): Promise<void> {
    const link = this.valuesLink();
    if (!link) return;
    await fallback.copy(link, 'Link with run settings copied.');
  }

  where(error: SimulationError): string {
    return errorWhere(error);
  }

  positive(value: unknown, integer: boolean): number | null {
    return runSetting(value, integer);
  }

  seedValue(value: unknown): number | null {
    const number = typeof value === 'number' ? value : Number(value);
    if (
      value === null ||
      value === '' ||
      !Number.isInteger(number) ||
      number < 0 ||
      number > 2 ** 32 - 1
    )
      return null;
    return number;
  }

  /** What makes a run the same run again: the source, its data files and the run settings. */
  private key(): string {
    return runKey(this.source(), this.files(), this.steps(), this.dt(), this.seed());
  }

  private content(): string {
    return JSON.stringify([this.source(), this.files()]);
  }

  /** The data files' names and hashes as the page's store lists them now. */
  private files(): string {
    return this.data()?.fingerprint() ?? '';
  }

  private load(autoplay: boolean, values?: ParamValues): void {
    const source = this.source();
    // A link's values go to the first load after it arrived.
    const preset = this.preset();
    if (!values && preset && preset !== this.usedPreset) {
      this.usedPreset = preset;
      if (Object.keys(preset.params).length > 0) values = preset.params;
    }
    const steps = this.steps();
    const dt = this.dt();
    const seed = this.seed();
    const request: LoadRequest = {
      source,
      autoplay: autoplay || this.playOnceLoaded,
      ...(values ? { params: values } : {}),
      ...(Object.keys(this.chosen).length > 0 ? { keep: this.chosen } : {}),
      ...(seed !== null ? { seed } : {}),
      ...(steps !== null || dt !== null
        ? { settings: { ...(steps !== null ? { steps } : {}), ...(dt !== null ? { dt } : {}) } }
        : {}),
    };
    const generation = ++this.loadGeneration;
    // Keyed by what this load sends, even if the editor or the settings change while its files load.
    const loadedRun = (files: string): LoadedRun => ({
      key: runKey(source, files, steps, dt, seed),
      content: JSON.stringify([source, files]),
    });
    this.playOnceLoaded = false;
    this.filesError.set(null);
    this.stopped.set(false);
    this.saved.set(false);
    this.ranMs.set(0);
    this.playingSince = null;
    this.loaded.set(loadedRun(this.files()));
    const data = this.data();
    if (!data?.enabled) {
      this.fetchingFiles.set(false);
      this.frame()?.load(request);
      return;
    }
    this.fetchingFiles.set(true);
    data.forRun().then(
      ({ files, data: bytes }) => {
        if (generation !== this.loadGeneration) return;
        // What ran: the files as the server listed them for this load.
        this.loaded.set(loadedRun(fingerprint(files)));
        this.fetchingFiles.set(false);
        if (this.playOnceLoaded) {
          // Run plays the code of now, which may have changed since.
          if (this.loaded()?.key !== this.key()) return this.load(true);
          this.playOnceLoaded = false;
          request.autoplay = true;
        }
        this.frame()?.load(files.length > 0 ? { ...request, files: bytes } : request);
      },
      (error: unknown) => {
        if (generation !== this.loadGeneration) return;
        this.playOnceLoaded = false;
        this.fetchingFiles.set(false);
        this.filesError.set(
          error instanceof DataFileError
            ? error.message
            : `The data files couldn't be loaded: ${String(error)}`
        );
      }
    );
  }
}

function runKey(
  source: string,
  files: string,
  steps: number | null,
  dt: number | null,
  seed: number | null
): string {
  return JSON.stringify([source, files, steps, dt, seed]);
}

/** The values that aren't their parameter's default: the ones someone chose. */
function changedValues(values: ParamValues, params: readonly ParamJSON[]): ParamValues {
  const defaults = new Map(params.map((param) => [param.name, param.default]));
  return Object.fromEntries(
    Object.entries(values).filter(([name, value]) => value !== defaults.get(name))
  );
}
