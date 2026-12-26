import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  input,
  linkedSignal,
  signal,
  viewChild,
} from '@angular/core';
import type { SimulationDetail } from '@/api/types';
import { GuideComponent } from './guide.component';
import { InsertLiveDialogComponent } from './insert-live-dialog.component';
import { ReadmeDraft } from './readme-draft';

interface Format {
  label: string;
  before: string;
  after: string;
  icon: string;
}

/** The simulation's readme in the editor's Info tab. */
@Component({
  selector: 'app-readme-editor',
  imports: [GuideComponent, InsertLiveDialogComponent],
  host: { class: 'block' },
  template: `
    <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h2 class="eyebrow">Readme</h2>
      <div class="flex flex-wrap items-center gap-1">
        @if (draft.editing()) {
          <button type="button" class="btn btn-ghost btn-sm" (click)="draft.cancel()">
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            [disabled]="draft.saving()"
            data-testid="save-readme"
            (click)="draft.save()"
          >
            @if (draft.saving()) {
              <span class="spinner spinner-sm"></span>
              Saving…
            } @else {
              Save
            }
          </button>
        } @else {
          <button
            type="button"
            class="btn btn-ghost btn-sm -mr-2"
            data-testid="edit-readme"
            (click)="draft.editing.set(true)"
          >
            Edit
          </button>
        }
      </div>
    </div>

    @if (draft.editing()) {
      <div class="mb-2 flex flex-wrap items-center gap-2">
        <div class="segmented" role="group" aria-label="Readme view">
          @for (option of [false, true]; track option) {
            <button
              type="button"
              class="segment"
              [class.segment-active]="preview() === option"
              [attr.aria-pressed]="preview() === option"
              (click)="preview.set(option)"
            >
              {{ option ? 'Preview' : 'Write' }}
            </button>
          }
        </div>
        @if (!preview()) {
          <div class="flex items-center" role="toolbar" aria-label="Formatting">
            @for (format of formats; track format.label) {
              <button
                type="button"
                class="btn btn-ghost btn-icon btn-sm"
                [title]="format.label"
                [attr.aria-label]="format.label"
                (mousedown)="$event.preventDefault()"
                (click)="wrap(format.before, format.after)"
              >
                <svg
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path stroke-linecap="round" stroke-linejoin="round" [attr.d]="format.icon" />
                </svg>
              </button>
            }
          </div>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-testid="open-insert-live"
            (click)="inserting.set(true)"
          >
            Insert a run or sweep
          </button>
        }
      </div>
      @if (preview()) {
        <app-guide class="card text-sm text-fg-2" [text]="draft.text()" [headingLevel]="3" />
      } @else {
        <label class="sr-only" for="readme-editor">Readme (Markdown)</label>
        <textarea
          #editor
          id="readme-editor"
          class="textarea mono h-72 resize-y text-[13px]"
          placeholder="# Title&#10;&#10;What the simulation models, how to run it, and what its parameters do."
          [value]="draft.text()"
          (input)="draft.write(editor.value)"
        ></textarea>
      }
      <p class="hint">
        Markdown. A run or sweep on a line of its own shows live.
        @if (simulation().isPublic) {
          A public simulation with one opens on this readme. Anyone can read changes as soon as you
          save.
        }
      </p>
    } @else if (simulation().readme; as readme) {
      <app-guide
        class="card max-h-80 overflow-y-auto text-sm text-fg-2"
        [text]="readme"
        [headingLevel]="3"
      />
    } @else {
      <div class="panel px-4 py-6 text-center">
        <p class="text-sm text-fg-3">
          No readme yet. A readme tells people what the simulation models and how to use it, and can
          show runs and sweeps live.
        </p>
        <button
          type="button"
          class="btn btn-secondary btn-sm mt-3"
          (click)="draft.editing.set(true)"
        >
          Write a readme
        </button>
      </div>
    }

    @if (inserting()) {
      <app-insert-live-dialog
        [simulationId]="simulation().id"
        (inserted)="insertLive($event)"
        (closed)="inserting.set(false)"
      />
    }
  `,
})
export class ReadmeEditorComponent {
  readonly simulation = input.required<SimulationDetail>();

  protected readonly draft = inject(ReadmeDraft);
  private readonly injector = inject(Injector);
  private readonly editor = viewChild<ElementRef<HTMLTextAreaElement>>('editor');

  protected readonly preview = linkedSignal({
    source: this.draft.editing,
    computation: () => false,
  });
  protected readonly inserting = signal(false);

  protected readonly formats: readonly Format[] = [
    {
      label: 'Bold',
      before: '**',
      after: '**',
      icon: 'M6.75 3.744h-.753v8.25h7.125a4.125 4.125 0 000-8.25H6.75zm0 0v.38m0 16.122h6.747a4.5 4.5 0 000-9.001h-7.5v9h.753zm0 0v-.37m0-15.751h6a3.75 3.75 0 110 7.5h-6m0-7.5v7.5m0 0v8.25m0-8.25h6.375a4.125 4.125 0 010 8.25H6.75m.747-15.38h4.875a3.375 3.375 0 010 6.75H7.497v-6.75zm0 7.5h5.25a3.75 3.75 0 010 7.5h-5.25v-7.5z',
    },
    {
      label: 'Italic',
      before: '*',
      after: '*',
      icon: 'M5.248 20.246H9.05m0 0h3.696m-3.696 0l5.893-16.502m0 0h-3.697m3.697 0h3.803',
    },
    {
      label: 'Code',
      before: '`',
      after: '`',
      icon: 'M17.25 6.75L22.5 12l-5.25 5.25m-10.5 0L1.5 12l5.25-5.25m7.5-3l-4.5 16.5',
    },
    {
      label: 'Link',
      before: '[',
      after: '](url)',
      icon: 'M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244',
    },
  ];

  /** Puts the signs around what is selected. The cursor goes after it, or between them when nothing is. */
  protected wrap(before: string, after: string): void {
    const { start, end, text } = this.selection();
    const selected = text.slice(start, end);
    this.replace(
      start,
      end,
      before + selected + after,
      start + before.length + (selected ? selected.length + after.length : 0)
    );
  }

  /** Puts the links in a paragraph of their own at the cursor. */
  protected insertLive(markdown: string): void {
    this.inserting.set(false);
    const { start, end, text } = this.selection();
    const before = text.slice(0, start).trimEnd();
    const after = text.slice(end).trimStart();
    const inserted = `${before && '\n\n'}${markdown}\n${after && '\n'}`;
    this.replace(
      before.length,
      text.length - after.length,
      inserted,
      before.length + inserted.length
    );
  }

  private selection(): { start: number; end: number; text: string } {
    const editor = this.editor()?.nativeElement;
    const text = this.draft.text();
    return {
      start: editor?.selectionStart ?? text.length,
      end: editor?.selectionEnd ?? text.length,
      text,
    };
  }

  private replace(start: number, end: number, replacement: string, cursor: number): void {
    const text = this.draft.text();
    this.draft.write(text.slice(0, start) + replacement + text.slice(end));
    afterNextRender(
      () => {
        const editor = this.editor()?.nativeElement;
        editor?.focus();
        editor?.setSelectionRange(cursor, cursor);
      },
      { injector: this.injector }
    );
  }
}
