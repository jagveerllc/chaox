import {
  Component,
  DOCUMENT,
  computed,
  inject,
  input,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { TabDirective, TabListDirective } from '@jagveerllc/platform/ui';
import type { SharedItem, SimulationDetail, SimulationError } from '@/api/types';
import { ClassChangesComponent } from '@/features/classes/class-changes.component';
import { CommentsComponent, draftCommentsAsked } from '@/features/comments/comments.component';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { FilesPanelComponent } from '@/features/data-files/files-panel.component';
import { GuideComponent } from '@/features/guide/guide.component';
import { SharedHeaderComponent } from '@/features/links/shared-header.component';
import { CodeEditorComponent } from '@/shared/components';
import type { LineMarker } from '@/shared/components/code-editor/code-editor.component';
import { LivePlayerComponent } from './live-player.component';
import {
  RunPromptComponent,
  type RunPromptSimulation,
  prefersLowData,
} from './run-prompt.component';

type Tab = 'player' | 'code' | 'changes' | 'files' | 'about' | 'comments';

export type PreviewedSimulation = RunPromptSimulation &
  Pick<SimulationDetail, 'name' | 'currentSourceCode' | 'readme'>;

/**
 * A simulation that has no page of its own for the person who looks at it: a draft behind a secret link, or a file on
 * GitHub. It runs in the browser, with its code, files and readme to read. The page around it provides the
 * {@link DataFilesStore} with its files, and puts its own actions beside Run.
 */
@Component({
  selector: 'app-simulation-preview',
  host: { class: 'flex min-h-0 flex-1 flex-col' },
  imports: [
    ClassChangesComponent,
    CodeEditorComponent,
    CommentsComponent,
    FilesPanelComponent,
    GuideComponent,
    LivePlayerComponent,
    RunPromptComponent,
    SharedHeaderComponent,
    TabDirective,
    TabListDirective,
  ],
  template: `
    <app-shared-header [name]="simulation().name" [detail]="detail()">
      <ng-content />
      <button
        type="button"
        class="btn btn-primary btn-sm"
        [disabled]="!runReady()"
        (click)="toggleRun()"
        data-testid="run"
      >
        {{ isRunning() ? 'Pause' : 'Run' }}
      </button>
    </app-shared-header>
    <div
      appTabList
      aria-label="Simulation"
      class="flex shrink-0 gap-1 overflow-x-auto border-b border-line px-2"
    >
      @for (item of tabs(); track item.id) {
        <button
          type="button"
          class="tab"
          [class.tab-active]="tab() === item.id"
          [appTab]="tab() === item.id"
          controls="preview-panel"
          [id]="'preview-tab-' + item.id"
          (click)="tab.set(item.id)"
        >
          {{ item.label }}
        </button>
      }
    </div>
    <div
      id="preview-panel"
      role="tabpanel"
      class="flex min-h-0 flex-1 flex-col"
      [attr.aria-labelledby]="'preview-tab-' + tab()"
    >
      <!-- The player stays while another tab is open, so that a run goes on. -->
      <div class="flex min-h-0 flex-1 flex-col" [class.hidden]="tab() !== 'player'">
        @if (live()) {
          <app-live-player
            class="min-h-0 flex-1"
            [source]="simulation().currentSourceCode"
            [autoPlay]="true"
            [data]="dataFiles"
            (goToLine)="goToLine($event)"
            (failureChange)="failure.set($event)"
          />
        } @else {
          <app-run-prompt [simulation]="simulation()" (run)="live.set(true)" />
        }
      </div>
      <div class="flex min-h-0 flex-1 flex-col" [class.hidden]="tab() !== 'code'">
        <app-code-editor
          class="min-h-0 flex-1"
          [code]="simulation().currentSourceCode"
          label="Simulation code"
          [readonly]="true"
          [markers]="markers()"
        />
      </div>
      @if (tab() === 'changes' && copyOf(); as from) {
        <div class="min-h-0 flex-1 overflow-y-auto p-4">
          <app-class-changes
            [from]="from"
            [code]="simulation().currentSourceCode"
            [files]="dataFiles.files()"
          />
        </div>
      }
      @if (tab() === 'files') {
        <app-files-panel class="min-h-0 flex-1 overflow-y-auto p-4" />
      }
      @if (tab() === 'about') {
        <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          @if (simulation().description; as description) {
            <p class="max-w-3xl text-sm text-fg-2">{{ description }}</p>
          }
          @if (simulation().readme; as readme) {
            <app-guide
              class="card max-w-3xl text-sm text-fg-2"
              [text]="readme"
              [headingLevel]="2"
            />
          }
        </div>
      }
      @if (tab() === 'comments' && commentsOn(); as draft) {
        <div class="min-h-0 flex-1 overflow-y-auto p-4">
          <app-comments
            class="max-w-3xl"
            kind="draft"
            [itemId]="draft"
            [className]="copyOf()?.name ?? null"
          />
        </div>
      }
    </div>
  `,
})
export class SimulationPreviewComponent {
  readonly simulation = input.required<PreviewedSimulation>();
  /** Where it comes from, below its name. */
  readonly detail = input.required<string>();
  /** Nothing runs until the person presses Run. */
  readonly waits = input(false);
  /** The simulation whose draft it is, to show the comments on it. */
  readonly commentsOn = input<string | null>(null);
  /** The class whose copy it is, to show what was changed in it. */
  readonly copyOf = input<SharedItem['class']>(null);

  protected readonly dataFiles = inject(DataFilesStore);
  private readonly player = viewChild(LivePlayerComponent);
  private readonly editor = viewChild.required(CodeEditorComponent);

  private readonly commentsFirst = draftCommentsAsked(inject(ActivatedRoute));
  protected readonly tab = linkedSignal<Tab>(() =>
    this.commentsFirst && this.commentsOn() ? 'comments' : 'player'
  );
  protected readonly tabs = computed<{ id: Tab; label: string }[]>(() => {
    const { description, readme } = this.simulation();
    return [
      { id: 'player', label: 'Player' },
      { id: 'code', label: 'Code' },
      ...(this.copyOf() ? [{ id: 'changes' as const, label: 'Changes' }] : []),
      ...(this.dataFiles.files()?.length ? [{ id: 'files' as const, label: 'Files' }] : []),
      ...(description || readme ? [{ id: 'about' as const, label: 'About' }] : []),
      ...(this.commentsOn() ? [{ id: 'comments' as const, label: 'Comments' }] : []),
    ];
  });

  private readonly lowData = prefersLowData(inject(DOCUMENT).defaultView);
  protected readonly live = linkedSignal(
    () => !this.waits() && !this.lowData && !this.commentsFirst
  );
  protected readonly isRunning = computed(() => this.player()?.isRunning() ?? false);
  protected readonly runReady = computed(
    () => !this.live() || this.player()?.phase() !== 'starting'
  );
  protected readonly failure = signal<SimulationError | null>(null);
  protected readonly markers = computed<LineMarker[]>(() => {
    const failure = this.failure();
    return failure?.line
      ? [{ line: failure.line, severity: 'error', message: failure.message }]
      : [];
  });

  protected toggleRun(): void {
    const player = this.player();
    if (player && this.isRunning()) return player.pause();
    this.tab.set('player');
    if (player) player.run();
    else this.live.set(true);
  }

  protected goToLine(line: number): void {
    this.tab.set('code');
    setTimeout(() => this.editor().goToLine(line));
  }
}
