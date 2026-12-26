import { Component, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { errorMessage } from '@jagveerllc/platform/http';
import { Dialog, ToastService } from '@jagveerllc/platform/ui';
import type { ParamJSON, Run, SimulationDetail } from '@/api/types';
import { CommentsComponent } from '@/features/comments/comments.component';
import { RunExportMenuComponent } from './run-export-menu.component';
import { RunReplayComponent } from './run-replay.component';
import {
  formatDuration,
  isActiveRun,
  runKindLabel,
  runOriginLabel,
  runOriginTitle,
  runStatusBadge,
  runStatusLabel,
} from './runs';
import { ThumbnailService } from './thumbnail';

/**
 * A saved run's replay (`app-run-replay`) in a dialog, with its Export menu and, for the members of its workspace, its
 * comments. Escape closes it from its player frame too.
 */
@Component({
  selector: 'app-replay-dialog',
  imports: [CommentsComponent, Dialog, RunExportMenuComponent, RunReplayComponent],
  host: { '(playerescape)': 'closed.emit()' },
  template: `
    <app-dialog
      [heading]="run().name || 'Replay'"
      [detail]="details()"
      panelClass="h-[min(56rem,calc(100dvh-1rem))] max-w-5xl"
      testId="replay-dialog"
      (closed)="closed.emit()"
    >
      <div class="flex flex-wrap items-start gap-x-4 gap-y-2 px-5 pb-3">
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="badge" [class]="badge()">{{ statusLabel() }}</span>
            <span class="badge">{{ kind() }}</span>
            @if (origin(); as label) {
              <span class="badge badge-accent" [title]="originTitle()">{{ label }}</span>
            }
          </div>
          @if (run().note; as note) {
            <p
              class="mt-2 line-clamp-2 text-xs break-words whitespace-pre-line text-fg-2"
              [title]="note"
              data-testid="replay-note"
            >
              {{ note }}
            </p>
          }
        </div>
        @if (pictureFor(); as simulation) {
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            [disabled]="step() === null || settingPicture()"
            [title]="
              simulation.isPublic
                ? 'Everyone sees this frame on the card and in link previews'
                : 'Shows this frame on the card'
            "
            (click)="usePicture(simulation)"
            data-testid="use-as-picture"
          >
            @if (settingPicture()) {
              <span class="spinner spinner-sm"></span>
            }
            Use as picture
          </button>
        }
        @if (run().hasRecording) {
          <app-run-export-menu [run]="run()" align="right" />
        }
      </div>
      <!-- Scrolls when the replay is taller than the dialog: a tab stop, so keyboards can scroll it too. -->
      <div
        class="min-h-0 flex-1 overflow-y-auto border-t border-line focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-fg"
        autofocus
        tabindex="0"
        role="region"
        aria-label="Player panel"
      >
        <app-run-replay
          [initialStep]="initialStep()"
          [initialMetric]="initialMetric()"
          [run]="run()"
          [paramsSchema]="paramsSchema()"
        />
        @if (comments()) {
          <app-comments
            class="border-t border-line p-5"
            kind="run"
            [itemId]="run().id"
            [step]="step()"
            [headingLevel]="3"
            (seek)="replay()?.show($event)"
          />
        }
      </div>
    </app-dialog>
  `,
})
export class ReplayDialogComponent {
  readonly run = input.required<Run>();
  readonly initialStep = input<number | null>(null);
  readonly initialMetric = input<string | null>(null);
  /** The simulation's parameter schema, for the params form (run.json has only the values). */
  readonly paramsSchema = input<ParamJSON[] | null>(null);
  /** The editor's simulation: the frame shown can become its picture. */
  readonly simulation = input<SimulationDetail | null>(null);
  /** The person is in the run's workspace, or has its secret link. */
  readonly comments = input(false);
  readonly closed = output<void>();

  private readonly thumbnails = inject(ThumbnailService);
  private readonly toast = inject(ToastService);
  protected readonly replay = viewChild(RunReplayComponent);
  readonly settingPicture = signal(false);
  readonly step = computed(() => this.replay()?.step() ?? null);
  readonly pictureFor = computed(() => {
    const simulation = this.simulation();
    const run = this.run();
    return this.thumbnails.enabled &&
      simulation?.canEdit &&
      simulation.id === run.simulationId &&
      run.hasRecording &&
      !isActiveRun(run)
      ? simulation
      : null;
  });

  async usePicture(simulation: SimulationDetail): Promise<void> {
    const step = this.step();
    if (step === null || this.settingPicture()) return;
    this.settingPicture.set(true);
    try {
      await this.thumbnails.setFromRun(simulation, this.run(), step);
      this.toast.success(`Step ${step} is the simulation's picture now.`);
    } catch (error) {
      this.toast.error(`The picture couldn't be set: ${errorMessage(error)}`);
    } finally {
      this.settingPicture.set(false);
    }
  }

  readonly statusLabel = computed(() => runStatusLabel(this.run().status));
  readonly badge = computed(() => runStatusBadge(this.run().status));
  readonly kind = computed(() => runKindLabel(this.run()));
  readonly origin = computed(() => runOriginLabel(this.run()));
  readonly originTitle = computed(() => runOriginTitle(this.run()));
  readonly details = computed(() => {
    const run = this.run();
    return [
      `seed ${run.seed}`,
      run.steps ? `${run.stepsCompleted} of ${run.steps} steps` : `${run.stepsCompleted} steps`,
      formatDuration(run.durationSeconds),
      run.runtimeVersion ? `chaox ${run.runtimeVersion}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  });
}
