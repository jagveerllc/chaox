import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { formatNumber } from '@jagveerllc/platform/i18n';
import { ApiService } from '@/core/services/api.service';
import { PlayerFrameComponent } from '@/player/player-frame.component';
import { apiRecordingFetcher } from '@/player/recording';
import type { ParamJSON, Run } from '@/api/types';
import { type RunDataFile, formatBytes, runDataFiles } from '@/features/data-files/data-files';
import { errorWhere, runError } from './runs';
import {
  type RunLlmUsage,
  llmFailuresText,
  LLM_CAPPED_TITLE,
  llmCapped,
  llmTokensText,
  runLlmUsage,
} from './run-llm';

/**
 * A saved run in the player page (C9 replay mode), inline. The recording is lazy: the host fetches run.json,
 * then each file the page asks for (`file-request`), from `/api/runs/{id}/files/{path}` with the user's
 * credentials, and hands the bytes over. Only the recording's own files are ever fetched (the host checks).
 *
 * Above the player it lists the data files the run read (run.json `data`, C16). A replay doesn't need them: the
 * recording has what the run showed. For a run that called a language model (C18) it shows the calls and their tokens
 * (run.json `llm`), and how many got no answer (past the run's cap, refused, failed).
 */
@Component({
  selector: 'app-run-replay',
  imports: [PlayerFrameComponent],
  host: { class: 'block' },
  template: `
    @if (loadError(); as message) {
      <p class="notice notice-danger m-4 text-sm" role="alert">{{ message }}</p>
    } @else if (failure(); as text) {
      <p class="notice notice-danger m-4 text-xs" role="status">{{ text }}</p>
    }
    @if (loading()) {
      <p class="flex items-center gap-2 px-5 py-3 text-sm text-fg-3" role="status">
        <span class="spinner spinner-sm text-accent-fg"></span>
        Loading the recording…
      </p>
    }
    @if (dataFiles().length > 0) {
      <div
        class="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-line px-5 py-2 text-xs"
        data-testid="run-data-files"
      >
        <span class="text-fg-3">Data files</span>
        @for (file of dataFiles(); track file.name) {
          <span class="mono text-fg-2" data-testid="run-data-file" [title]="'sha256 ' + file.sha256"
            >{{ file.name }} <span class="text-fg-3">{{ size(file) }}</span></span
          >
        }
      </div>
    }
    @if (llmUsage(); as usage) {
      <dl
        class="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-line px-5 py-2 text-xs"
        data-testid="run-llm-usage"
      >
        <!-- Every call the simulation made; run lists count only those sent ("model calls sent"). -->
        <div
          class="flex gap-1.5"
          title="Calls the simulation made to cx.llm and cx.llm_batch (each prompt is one), answered or not, including those past the run's cap, which aren't sent"
        >
          <dt class="text-fg-3">Calls made</dt>
          <dd class="mono text-fg-2" data-testid="run-llm-calls">{{ llmCalls() }}</dd>
        </div>
        <div class="flex gap-1.5" title="Input and output tokens the calls used">
          <dt class="text-fg-3">Tokens</dt>
          <dd class="mono text-fg-2" data-testid="run-llm-tokens">{{ llmTokens() }}</dd>
        </div>
        @if (usage.models.length > 0) {
          <div class="flex min-w-0 gap-1.5">
            <dt class="text-fg-3">{{ usage.models.length === 1 ? 'Model' : 'Models' }}</dt>
            <dd class="mono truncate text-fg-2" data-testid="run-llm-models">
              {{ usage.models.join(', ') }}
            </dd>
          </div>
        }
        @if (capped()) {
          <div class="flex gap-1.5" [title]="cappedTitle">
            <dt class="text-fg-3">Cap</dt>
            <dd><span class="badge badge-warning" data-testid="run-llm-capped">capped</span></dd>
          </div>
        }
        @if (llmFailures(); as failures) {
          <div class="flex gap-1.5">
            <dt class="text-fg-3">No answer</dt>
            <dd class="text-warning-fg" data-testid="run-llm-failures">{{ failures }}</dd>
          </div>
        }
      </dl>
    }
    @if (linkedStep() !== null) {
      <div
        class="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-xs"
        role="status"
      >
        <span class="font-medium text-fg">Linked step {{ linkedStep() }}</span>
        @if (linkedStep() === initialStep() && initialMetric()) {
          <span class="mono truncate text-accent-fg">{{ initialMetric() }}</span>
        }
        @if (frame()?.position(); as point) {
          @if (point.step === null) {
            <span class="text-warning-fg">No frame available</span>
          } @else if (point.step !== linkedStep()) {
            <span class="text-warning-fg"
              >Sampled recording · jumped to recorded step {{ point.step }}</span
            >
          }
        }
        <button type="button" class="btn btn-sm btn-ghost" (click)="jump()">Go to step</button>
      </div>
    }
    <app-player-frame
      mode="replay"
      label="Run replay"
      [minHeight]="minHeight()"
      (started)="onStarted()"
    />
  `,
})
export class RunReplayComponent {
  readonly run = input.required<Run>();
  readonly initialStep = input<number | null>(null);
  readonly initialMetric = input<string | null>(null);
  /** The simulation's parameter schema, for the params form (run.json has only the values). */
  readonly paramsSchema = input<ParamJSON[] | null>(null);
  readonly minHeight = input(420);

  private readonly api = inject(ApiService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  readonly frame = viewChild(PlayerFrameComponent);
  /** The step on screen, once the recording is there. */
  readonly step = computed(() => this.frame()?.status()?.step ?? null);
  /** The step that a link asked for last: the page's, or a comment's. */
  protected readonly linkedStep = linkedSignal(() => this.initialStep());

  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  /** The data files the run read, from its run.json. */
  readonly dataFiles = signal<RunDataFile[]>([]);
  /** Its model calls, from its run.json; null when it made none. */
  readonly llmUsage = signal<RunLlmUsage | null>(null);

  readonly llmCalls = computed(() => formatNumber(this.llmUsage()?.calls));
  readonly llmTokens = computed(() => {
    const usage = this.llmUsage();
    return usage ? llmTokensText(usage) : '';
  });
  readonly llmFailures = computed(() => llmFailuresText(this.llmUsage()?.failures ?? null));
  /** It reached its model-call caps: the API says so, or its recording has calls refused for them. */
  readonly capped = computed(
    () => llmCapped(this.run()) || (this.llmUsage()?.failures?.cap ?? 0) > 0
  );
  readonly cappedTitle = LLM_CAPPED_TITLE;

  readonly failure = computed(() => {
    const error = runError(this.run());
    if (!error) return null;
    const where = errorWhere(error);
    return `Failed${where ? ` ${where}` : ''}: ${error.message}`;
  });

  /** How often the page has (re)started; 0 until it first has. */
  private readonly starts = signal(0);

  constructor() {
    // Whenever the page (re)starts, or the run changes (another version on the read-only page), replay it.
    effect(() => {
      const run = this.run();
      if (this.starts() === 0) return;
      untracked(() => void this.replay(run));
    });
  }

  /** The page (re)started in replay mode. */
  onStarted(): void {
    this.starts.update((n) => n + 1);
  }

  /** Brings the replay into view at this step. */
  show(step: number): void {
    this.linkedStep.set(step);
    this.jump();
    this.host.scrollIntoView();
  }

  jump(): void {
    const step = this.linkedStep();
    if (step !== null) this.frame()?.seekStep(step);
  }

  size(file: RunDataFile): string {
    return formatBytes(file.size);
  }

  private async replay(run: Run): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    this.dataFiles.set([]);
    this.llmUsage.set(null);
    try {
      const bytes = await firstValueFrom(this.api.getRunFile(run.id, 'run.json'));
      const runJson: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (typeof runJson !== 'object' || runJson === null || Array.isArray(runJson)) {
        throw new Error("The run's manifest is not a JSON object.");
      }
      // Replaced by another run meanwhile: that one's replay wins.
      if (run !== this.run()) return;
      const manifest = runJson as Record<string, unknown>;
      this.dataFiles.set(runDataFiles(manifest));
      this.llmUsage.set(runLlmUsage(manifest));
      const fetcher = apiRecordingFetcher((path) => this.api.getRunFile(run.id, path));
      this.frame()?.replay(manifest, fetcher, this.paramsSchema() ?? undefined);
      this.jump();
    } catch (error) {
      if (run === this.run()) {
        this.loadError.set(`The recording couldn't be loaded: ${errorMessage(error)}`);
      }
    } finally {
      if (run === this.run()) this.loading.set(false);
    }
  }
}
