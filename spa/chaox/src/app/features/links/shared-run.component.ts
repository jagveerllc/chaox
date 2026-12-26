import { Component, computed, inject, input, signal } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { LoadErrorComponent, TabDirective, TabListDirective } from '@jagveerllc/platform/ui';
import type { Run } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { CommentsComponent } from '@/features/comments/comments.component';
import { RunExportMenuComponent } from '@/features/simulations/run-export-menu.component';
import { RunNoteComponent } from '@/features/simulations/run-note.component';
import { RunReplayComponent } from '@/features/simulations/run-replay.component';
import { isActiveRun, runFacts, runStatusLabel, runTitle } from '@/features/simulations/runs';
import { CodeEditorComponent } from '@/shared/components';
import { SharedHeaderComponent } from './shared-header.component';

/** The longest source that a run can have. */
const MAX_SOURCE_BYTES = 256 * 1024;

/** A saved run behind a secret link: its replay, the code it ran, and its files to download, with the page's own actions. */
@Component({
  selector: 'app-shared-run',
  host: { class: 'flex min-h-0 flex-1 flex-col' },
  imports: [
    CodeEditorComponent,
    CommentsComponent,
    LoadErrorComponent,
    RunExportMenuComponent,
    RunNoteComponent,
    RunReplayComponent,
    SharedHeaderComponent,
    TabDirective,
    TabListDirective,
  ],
  template: `
    <app-shared-header [name]="name()" [detail]="'Run from a secret link: ' + title()">
      <ng-content />
      @if (run().hasRecording) {
        <app-run-export-menu [run]="run()" [title]="name()" align="right" />
      }
    </app-shared-header>
    @if (run().hasRecording) {
      <div
        appTabList
        aria-label="Run"
        class="flex shrink-0 gap-1 overflow-x-auto border-b border-line px-2"
      >
        <button
          type="button"
          class="tab"
          id="shared-tab-replay"
          controls="shared-panel"
          [class.tab-active]="!showCode()"
          [appTab]="!showCode()"
          (click)="showCode.set(false)"
        >
          Replay
        </button>
        <button
          type="button"
          class="tab"
          id="shared-tab-code"
          controls="shared-panel"
          [class.tab-active]="showCode()"
          [appTab]="showCode()"
          (click)="showCode.set(true)"
        >
          Code
        </button>
      </div>
      <div
        id="shared-panel"
        role="tabpanel"
        tabindex="0"
        class="flex min-h-0 flex-1 flex-col overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-fg"
        [attr.aria-labelledby]="showCode() ? 'shared-tab-code' : 'shared-tab-replay'"
      >
        <div [class.hidden]="showCode()">
          <div class="border-b border-line px-4 py-2 text-xs">
            <p class="mono text-fg-2">{{ facts() }}</p>
            @if (run().note; as note) {
              <app-run-note class="mt-2" [note]="note" />
            }
          </div>
          <app-run-replay #replay [run]="run()" />
          <app-comments
            class="mx-auto max-w-3xl px-4 py-6"
            kind="run"
            [itemId]="run().id"
            [step]="replay.step()"
            (seek)="replay.show($event)"
          />
        </div>
        @if (showCode()) {
          @if (source.error()) {
            <app-load-error
              class="m-4"
              message="The code couldn't be loaded."
              [busy]="source.isLoading()"
              (retry)="source.reload()"
            />
          } @else if (source.value(); as code) {
            <app-code-editor
              class="min-h-0 flex-1"
              [code]="code"
              label="Code of this run"
              [readonly]="true"
            />
          } @else {
            <p class="flex items-center gap-2 p-4 text-sm text-fg-3" role="status">
              <span class="spinner spinner-sm text-accent-fg"></span>
              Loading the code…
            </p>
          }
        }
      </div>
    } @else {
      <section class="empty-state my-auto" data-testid="shared-empty">
        @if (active()) {
          <h2 class="empty-title">{{ status() }}</h2>
          <p class="empty-text">Reload the page when the run is done to see it.</p>
        } @else {
          <h2 class="empty-title">There is no recording to show</h2>
          <p class="empty-text">{{ status() }} · {{ facts() }}</p>
        }
      </section>
    }
  `,
})
export class SharedRunComponent {
  /** The simulation's name. */
  readonly name = input.required<string>();
  readonly run = input.required<Run>();

  private readonly api = inject(ApiService);

  protected readonly showCode = signal(false);
  protected readonly title = computed(() => runTitle(this.run()));
  protected readonly facts = computed(() => runFacts(this.run()));
  protected readonly active = computed(() => isActiveRun(this.run()));
  protected readonly status = computed(() => runStatusLabel(this.run().status));
  /** What ran, from the recording. Asked for when someone opens it. */
  protected readonly source = rxResource({
    params: () => (this.showCode() ? this.run().id : undefined),
    stream: ({ params: id }) => this.api.getRunFileText(id, 'sim.py', MAX_SOURCE_BYTES),
  });
}
