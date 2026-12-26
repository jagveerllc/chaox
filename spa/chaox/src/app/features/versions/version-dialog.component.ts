import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { ApiService } from '@/core/services/api.service';
import { CodeEditorComponent } from '@/shared/components/code-editor';
import { CodeDiffComponent } from '@/shared/components/code-diff';
import { Dialog, TabListDirective } from '@jagveerllc/platform/ui';
import type { SimulationVersion } from '@/api/types';
import {
  EDITOR_SIDE,
  dataFileChanges,
  dataFileChangesText,
  defaultComparison,
  newestFirst,
  versionLabel,
  type CompareSide,
} from './versions';

/** What "Open in editor" hands the editor: a version's code, to put there unsaved. */
export interface VersionRestore {
  code: string;
  versionNumber: number;
}

/**
 * A version of a simulation: its notes, its code (read-only), and its changes: a line diff between any two of
 * `versions`, or one of them and the editor's unsaved code (`editorCode`, while `editorUnsaved`), with what changed in
 * the data files. With `restorable`, **Open in editor** emits the version's code for the editor to take unsaved, so
 * restoring is an ordinary save (the version's data files aren't restored). Code is fetched once per version.
 */
@Component({
  selector: 'app-version-dialog',
  imports: [CodeEditorComponent, CodeDiffComponent, Dialog, TabListDirective, RegionDatePipe],
  template: `
    @if (version(); as shown) {
      <app-dialog
        [heading]="'Version ' + shown.versionNumber"
        [detail]="
          (shown.isPublished ? 'Published' : shown.isLocked ? 'Private checkpoint' : 'Draft') +
          ', ' +
          (shown.createdAtUtc | regionDate: 'dateTime')
        "
        panelClass="h-[min(48rem,calc(100dvh-1rem))] max-w-4xl"
        testId="version-dialog"
        (closed)="closed.emit()"
      >
        @if (shown.notes) {
          <p
            class="mb-3 max-h-24 shrink-0 overflow-y-auto px-5 text-sm whitespace-pre-line text-fg-2"
            tabindex="0"
            data-testid="version-notes"
          >
            {{ shown.notes }}
          </p>
        }
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line px-5 py-2.5">
          <div class="segmented" appTabList role="radiogroup" aria-label="Show">
            <button
              type="button"
              role="radio"
              class="segment"
              [class.segment-active]="view() === 'code'"
              [attr.aria-checked]="view() === 'code'"
              [attr.tabindex]="view() === 'code' ? 0 : -1"
              (click)="view.set('code')"
              data-testid="version-code-tab"
            >
              Code
            </button>
            <button
              type="button"
              role="radio"
              class="segment"
              [class.segment-active]="view() === 'changes'"
              [attr.aria-checked]="view() === 'changes'"
              [attr.tabindex]="view() === 'changes' ? 0 : -1"
              (click)="view.set('changes')"
              data-testid="version-changes-tab"
            >
              Changes
            </button>
          </div>
          @if (view() === 'changes' && choices().length > 1) {
            <div class="flex flex-wrap items-center gap-2 text-sm">
              <label for="compare-from" class="text-fg-3">From</label>
              <select
                id="compare-from"
                class="select w-auto"
                data-testid="compare-from"
                (change)="from.set($any($event.target).value)"
              >
                @for (choice of choices(); track choice.side) {
                  <option [value]="choice.side" [selected]="choice.side === from()">
                    {{ choice.label }}
                  </option>
                }
              </select>
              <button
                type="button"
                class="btn btn-ghost btn-icon btn-sm"
                (click)="swap()"
                title="Swap"
                aria-label="Swap the two sides"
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
                    d="M7.5 21L3 16.5m0 0L7.5 12M3 16.5h13.5m0-13.5L21 7.5m0 0L16.5 12M21 7.5H7.5"
                  />
                </svg>
              </button>
              <label for="compare-to" class="text-fg-3">To</label>
              <select
                id="compare-to"
                class="select w-auto"
                data-testid="compare-to"
                (change)="to.set($any($event.target).value)"
              >
                @for (choice of choices(); track choice.side) {
                  <option [value]="choice.side" [selected]="choice.side === to()">
                    {{ choice.label }}
                  </option>
                }
              </select>
            </div>
          }
        </div>

        @if (view() === 'code') {
          <div class="min-h-0 flex-1 overflow-hidden border-t border-line">
            @if (failed()[shown.id]) {
              <p class="notice notice-danger m-4" role="alert">
                This version's code couldn't be loaded.
              </p>
            } @else if (codes()[shown.id] === undefined) {
              <div class="flex h-full items-center justify-center" role="status">
                <div class="spinner text-accent-fg" aria-hidden="true"></div>
                <span class="sr-only">Loading the code…</span>
              </div>
            } @else {
              <app-code-editor [code]="codes()[shown.id]" [readonly]="true" />
            }
          </div>
        } @else {
          <div class="min-h-0 flex-1 overflow-y-auto border-t border-line p-4">
            @if (choices().length < 2) {
              <p class="text-sm text-fg-3" data-testid="nothing-to-compare">
                There is no other version to compare it with yet.
              </p>
            } @else if (failed()[from()] || failed()[to()]) {
              <p class="notice notice-danger" role="alert">
                A version's code couldn't be loaded, so they can't be compared.
              </p>
            } @else if (fromCode() === undefined || toCode() === undefined) {
              <div class="flex justify-center py-10" role="status">
                <div class="spinner text-accent-fg" aria-hidden="true"></div>
                <span class="sr-only">Loading the code…</span>
              </div>
            } @else {
              @if (filesText(); as text) {
                <p class="mb-1 text-xs text-fg-3" data-testid="data-file-changes">{{ text }}</p>
              }
              <app-code-diff
                [before]="fromCode()!"
                [after]="toCode()!"
                [label]="'Changes from ' + sideLabel(from()) + ' to ' + sideLabel(to())"
                sameText="No changes to sim.py."
              />
            }
          </div>
        }

        @if (restorable()) {
          <div class="dialog-footer flex-wrap items-center justify-between gap-3">
            @if (codes()[shown.id] !== undefined && codes()[shown.id] === editorCode()) {
              <p class="text-sm text-fg-3" data-testid="in-editor">
                This is the code in the editor.
              </p>
            } @else {
              <p class="hint m-0 max-w-md" id="restore-hint">
                Puts this version's code in the editor, unsaved: save to keep it. Its data files
                aren't restored; the draft keeps its own.
              </p>
              <button
                type="button"
                class="btn btn-primary"
                [disabled]="codes()[shown.id] === undefined"
                aria-describedby="restore-hint"
                (click)="openInEditor()"
                data-testid="open-in-editor"
              >
                Open in editor
              </button>
            }
          </div>
        }
      </app-dialog>
    }
  `,
})
export class VersionDialogComponent {
  private readonly api = inject(ApiService);

  readonly simulationId = input.required<string>();
  /** The versions it can show and compare (the editor: all; the read-only page: the published ones). */
  readonly versions = input.required<readonly SimulationVersion[]>();
  /** The version it opens on. */
  readonly versionId = input.required<string>();
  /** What it shows first. */
  readonly initialView = input<'code' | 'changes'>('code');
  /** The code in the editor (null on the read-only page). */
  readonly editorCode = input<string | null>(null);
  /** The editor's code differs from the saved draft: it is offered as a side to compare. */
  readonly editorUnsaved = input(false);
  /** Offer "Open in editor". */
  readonly restorable = input(false);

  readonly restore = output<VersionRestore>();
  readonly closed = output<void>();

  readonly view = signal<'code' | 'changes'>('code');
  readonly from = signal<CompareSide>('');
  readonly to = signal<CompareSide>('');
  /** Code by version id, as fetched. */
  readonly codes = signal<Record<string, string>>({});
  readonly failed = signal<Record<string, true>>({});
  private readonly requested = new Set<string>();

  readonly version = computed(() => this.versions().find((v) => v.id === this.versionId()) ?? null);
  readonly choices = computed(() => [
    ...(this.editorUnsaved() && this.editorCode() !== null
      ? [{ side: EDITOR_SIDE, label: 'Editor (unsaved)' }]
      : []),
    ...newestFirst(this.versions()).map((v) => ({
      side: v.id as CompareSide,
      label: versionLabel(v),
    })),
  ]);
  readonly fromCode = computed(() => this.codeOf(this.from()));
  readonly toCode = computed(() => this.codeOf(this.to()));
  /** What changed in the data files, when both sides' files are known. */
  readonly filesText = computed(() => {
    const changes = dataFileChanges(this.filesOf(this.from()), this.filesOf(this.to()));
    return changes ? dataFileChangesText(changes) : null;
  });

  constructor() {
    // The first view and comparison, once the inputs are set.
    effect(() => {
      const version = this.version();
      if (!version) return;
      untracked(() => {
        if (this.from() !== '') return;
        this.view.set(this.initialView());
        const pair = defaultComparison(this.versions(), version, this.editorUnsaved());
        this.from.set(pair?.from ?? version.id);
        this.to.set(pair?.to ?? version.id);
      });
    });
    // Fetch the code the view needs.
    effect(() => {
      const version = this.version();
      if (!version) return;
      const needed = this.view() === 'code' ? [version.id] : [this.from(), this.to()];
      untracked(() => needed.forEach((side) => this.load(side)));
    });
  }

  swap(): void {
    const from = this.from();
    this.from.set(this.to());
    this.to.set(from);
  }

  openInEditor(): void {
    const version = this.version();
    const code = version ? this.codes()[version.id] : undefined;
    if (version && code !== undefined)
      this.restore.emit({ code, versionNumber: version.versionNumber });
  }

  sideLabel(side: CompareSide): string {
    return this.choices().find((choice) => choice.side === side)?.label ?? side;
  }

  private codeOf(side: CompareSide): string | undefined {
    return side === EDITOR_SIDE ? (this.editorCode() ?? undefined) : this.codes()[side];
  }

  /** A side's data files: a version's, or for the editor the draft's (the editor's code runs with them). */
  private filesOf(side: CompareSide) {
    const version =
      side === EDITOR_SIDE
        ? this.versions().find((v) => !v.isLocked)
        : this.versions().find((v) => v.id === side);
    return version?.dataFiles;
  }

  private load(side: CompareSide): void {
    if (side === '' || side === EDITOR_SIDE || this.requested.has(side)) return;
    this.requested.add(side);
    this.api.getSimulationVersion(this.simulationId(), side).subscribe({
      next: (detail) => this.codes.update((codes) => ({ ...codes, [side]: detail.sourceCode })),
      error: () => this.failed.update((failed) => ({ ...failed, [side]: true })),
    });
  }
}
