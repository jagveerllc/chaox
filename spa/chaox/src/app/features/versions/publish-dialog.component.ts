import {
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '@/core/services/api.service';
import { CodeDiffComponent } from '@/shared/components/code-diff';
import { Dialog, TabListDirective } from '@jagveerllc/platform/ui';
import { MAX_VERSION_NOTES, type PublishVersionRequest, type SimulationDetail } from '@/api/types';
import { SimulationThumbnailComponent } from '@/features/simulations/simulation-thumbnail.component';
import {
  AUDIENCES,
  dataFileChanges,
  dataFileChangesText,
  latestPublished,
  openToEveryone,
  published,
} from './versions';

/** What the author chose in the Publish dialog. */
export type PublishChoice = Pick<PublishVersionRequest, 'notes' | 'thumbnail'> &
  Required<Pick<PublishVersionRequest, 'isPublic' | 'hideEarlier'>>;

/**
 * Publish's confirmation: who can open the simulation, the changes since the latest published version (the saved
 * draft's code against it, and its data files), and optional notes on what changed, which the version keeps and its
 * version lists show. When it opens to everyone, the author also chooses whether earlier versions and the picture go
 * with it. Emits `confirmed`, or `cancelled` (Escape, the backdrop, Cancel: not while `busy`).
 */
@Component({
  selector: 'app-publish-dialog',
  imports: [FormsModule, CodeDiffComponent, Dialog, SimulationThumbnailComponent, TabListDirective],
  template: `
    <app-dialog
      [heading]="'Publish v' + draft()?.versionNumber + '?'"
      detail="Publishing locks this code and its files, and starts a new draft that only the workspace sees."
      panelClass="max-w-2xl"
      [busy]="busy()"
      testId="publish-dialog"
      (closed)="cancelled.emit()"
    >
      <form class="contents" (ngSubmit)="confirm()">
        <div class="dialog-body min-h-0 overflow-y-auto">
          <section class="rounded-lg border border-line p-3">
            <h3 id="publish-audience" class="label">Who can open it</h3>
            <div class="segmented" appTabList role="radiogroup" aria-labelledby="publish-audience">
              @for (audience of audiences; track audience.id) {
                <button
                  type="button"
                  role="radio"
                  class="segment"
                  [class.segment-active]="everyone() === (audience.id === 'everyone')"
                  [attr.aria-checked]="everyone() === (audience.id === 'everyone')"
                  [attr.tabindex]="everyone() === (audience.id === 'everyone') ? 0 : -1"
                  (click)="everyone.set(audience.id === 'everyone')"
                  [attr.data-testid]="'publish-' + audience.id"
                >
                  {{ audience.label }}
                </button>
              }
            </div>
            <p class="hint" role="status" data-testid="publish-audience-hint">
              @if (everyone()) {
                Anyone can run and copy this version, read its code and notes, and download its
                files. They also see the name, the description and the readme.
              } @else if (simulation().isPublic) {
                Everyone else loses access. The public page, links to it and embeds stop working.
              } @else {
                Only members of this workspace can run it and see its code and files.
              }
            </p>
            @if (opens()) {
              @if (earlier(); as count) {
                <label class="mt-3 flex items-start gap-2 text-sm text-fg">
                  <input
                    type="checkbox"
                    class="checkbox mt-0.5"
                    [checked]="shareEarlier()"
                    (change)="shareEarlier.set($any($event.target).checked)"
                    data-testid="share-earlier"
                  />
                  <span>
                    Open the
                    {{ count === 1 ? 'version' : count + ' versions' }} published before too
                    <span class="block text-xs text-fg-3">
                      Otherwise {{ count === 1 ? 'it becomes a' : 'they become' }} private
                      {{ count === 1 ? 'checkpoint' : 'checkpoints' }}.
                    </span>
                  </span>
                </label>
              }
              @if (simulation().thumbnail) {
                <label class="mt-3 flex items-start gap-2 text-sm text-fg">
                  <input
                    type="checkbox"
                    class="checkbox mt-0.5"
                    [checked]="sharePicture()"
                    (change)="sharePicture.set($any($event.target).checked)"
                    data-testid="share-picture"
                  />
                  <span class="flex-1">Show this picture on its card and in link previews</span>
                  <app-simulation-thumbnail
                    class="aspect-[16/10] w-32 shrink-0 rounded-md border border-line"
                    [class.opacity-45]="!sharePicture()"
                    [simulation]="simulation()"
                  />
                </label>
              }
            }
          </section>

          <section class="mt-4 rounded-lg border border-line p-3">
            <details class="text-sm">
              <summary class="cursor-pointer font-medium">Review saved code</summary>
              <pre class="mono mt-2 max-h-56 overflow-auto text-xs" data-testid="publish-code">{{
                simulation().currentSourceCode
              }}</pre>
            </details>
            <h3 class="mt-3 text-sm font-medium">
              Included files ({{ draft()?.dataFiles?.length ?? 0 }})
            </h3>
            @for (file of draft()?.dataFiles ?? []; track file.name) {
              <div
                class="mt-1 flex flex-wrap justify-between gap-x-3 text-xs"
                data-testid="publish-file"
              >
                <span class="mono break-all">{{ file.name }}</span>
                <span class="text-fg-3" [title]="file.sha256"
                  >{{ file.size }} bytes · SHA-256 {{ file.sha256.slice(0, 12) }}</span
                >
              </div>
            }
          </section>

          <div class="field mt-4">
            <label for="publish-notes" class="label"
              >What changed <span class="font-normal text-fg-3">(optional)</span></label
            >
            <textarea
              id="publish-notes"
              name="notes"
              rows="3"
              class="textarea"
              [maxlength]="maxNotes"
              [ngModel]="notes()"
              (ngModelChange)="notes.set($event)"
              (keydown.meta.enter)="confirm(); $event.preventDefault()"
              (keydown.control.enter)="confirm(); $event.preventDefault()"
              aria-describedby="publish-notes-hint"
              placeholder="Faster walkers; n now defaults to 10."
              data-testid="publish-notes"
              autofocus
            ></textarea>
            <p id="publish-notes-hint" class="hint">
              Plain text, shown in the version list{{
                everyone() ? ' to anyone who opens the simulation' : ''
              }}.
              @if (notes().length > maxNotes - 200) {
                <span data-testid="notes-count">{{ notes().length }} / {{ maxNotes }}</span>
              }
            </p>
          </div>

          <section class="mt-4" aria-labelledby="publish-changes-title">
            <h3 id="publish-changes-title" class="eyebrow mb-2">
              @if (previous(); as before) {
                Changes since v{{ before.versionNumber }}
              } @else {
                Changes
              }
            </h3>
            @if (!previous()) {
              <p class="text-sm text-fg-3" data-testid="first-publish">
                This is the first published version.
              </p>
            } @else if (failed()) {
              <p class="text-sm text-fg-3" role="status">
                The code of v{{ previous()!.versionNumber }} couldn't be loaded to compare.
              </p>
            } @else if (previousCode() === undefined) {
              <div class="flex justify-center py-4" role="status">
                <div class="spinner text-accent-fg" aria-hidden="true"></div>
                <span class="sr-only">Loading the changes…</span>
              </div>
            } @else {
              @if (filesText(); as text) {
                <p class="mb-1 text-xs text-fg-3" data-testid="publish-file-changes">
                  {{ text }}
                </p>
              }
              <app-code-diff
                class="block max-h-72 overflow-y-auto"
                [before]="previousCode()!"
                [after]="simulation().currentSourceCode"
                [label]="'Changes since v' + previous()!.versionNumber"
                [sameText]="'Same code as v' + previous()!.versionNumber + '.'"
              />
            }
          </section>
        </div>
        @if (failure(); as error) {
          <p class="notice notice-danger mx-4" role="alert" data-testid="publish-error">
            {{ error }}
          </p>
        }
        <div class="dialog-footer">
          <button
            type="button"
            class="btn btn-ghost"
            (click)="cancelled.emit()"
            [disabled]="busy()"
          >
            Cancel
          </button>
          <button
            type="submit"
            class="btn btn-primary"
            [disabled]="busy()"
            data-testid="confirm-publish"
          >
            @if (busy()) {
              <span class="spinner spinner-sm"></span>
              Publishing…
            } @else {
              Publish
            }
          </button>
        </div>
      </form>
    </app-dialog>
  `,
})
export class PublishDialogComponent {
  private readonly api = inject(ApiService);

  /** As saved: its draft is what publishing locks. */
  readonly simulation = input.required<SimulationDetail>();
  /** Publishing is under way: it can't be confirmed again or closed. */
  readonly busy = input(false);
  readonly failure = input<string | null>(null);

  readonly confirmed = output<PublishChoice>();
  readonly cancelled = output<void>();

  readonly maxNotes = MAX_VERSION_NOTES;
  protected readonly audiences = AUDIENCES;
  readonly notes = signal('');
  /** Who can open it from now on: everyone, or only the workspace. */
  readonly everyone = linkedSignal(() => this.simulation().isPublic);
  readonly shareEarlier = signal(false);
  readonly sharePicture = signal(true);
  readonly previousCode = signal<string | undefined>(undefined);
  readonly failed = signal(false);

  readonly draft = computed(() => this.simulation().versions.find((v) => !v.isLocked) ?? null);
  readonly previous = computed(() => latestPublished(this.simulation().versions));
  /** Publishing lets everyone in who can't open the simulation yet. */
  readonly opens = computed(() => this.everyone() && !openToEveryone(this.simulation()));
  /** The published versions that everyone would see for the first time. */
  readonly earlier = computed(() => published(this.simulation().versions).length);
  readonly filesText = computed(() => {
    const changes = dataFileChanges(this.previous()?.dataFiles, this.draft()?.dataFiles);
    return changes ? dataFileChangesText(changes) : null;
  });

  private loadedFor: string | null = null;

  constructor() {
    // The latest published version's code, once, to compare the draft with.
    effect(() => {
      const previous = this.previous();
      const id = this.simulation().id;
      if (!previous || previous.id === this.loadedFor) return;
      this.loadedFor = previous.id;
      untracked(() =>
        this.api.getSimulationVersion(id, previous.id).subscribe({
          next: (version) => this.previousCode.set(version.sourceCode),
          error: () => this.failed.set(true),
        })
      );
    });
  }

  confirm(): void {
    if (this.busy()) return;
    const opens = this.opens();
    this.confirmed.emit({
      notes: this.notes().trim() || undefined,
      isPublic: this.everyone(),
      hideEarlier: opens && this.earlier() > 0 && !this.shareEarlier(),
      thumbnail: opens && this.sharePicture() ? this.simulation().thumbnail?.sha256 : undefined,
    });
  }
}
