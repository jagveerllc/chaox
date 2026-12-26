import { Component, inject, input, OnInit, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { RegionDatePipe, RegionNumberPipe } from '@jagveerllc/platform/i18n';
import { ApiService } from '@/core/services/api.service';
import { Dialog } from '@jagveerllc/platform/ui';
import type { Run } from '@/api/types';

/** The API's limits (C11 "Naming a run"). */
export const MAX_RUN_NAME = 100;
export const MAX_RUN_NOTE = 2000;

/** A name is one line: control characters (a pasted tab) become spaces. */
export function cleanRunName(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
}

/** A note keeps its lines and tabs; other control characters go. */
export function cleanRunNote(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').trim();
}

/**
 * Names a run and keeps a note on it, for the members of its workspace (Member and up): what it tried, what came of
 * it. An empty field removes the name or note. Emits the run as the server saved it.
 */
@Component({
  selector: 'app-run-name-dialog',
  imports: [Dialog, RegionDatePipe, RegionNumberPipe],
  template: `
    <app-dialog
      heading="Name this run"
      [detail]="
        'The run of ' +
        (run().createdAtUtc | regionDate: 'monthDayTime') +
        '. Everyone who can see the run sees its name and note.'
      "
      [busy]="saving()"
      testId="run-name-dialog"
      (closed)="closed.emit()"
    >
      <form class="contents" (submit)="$event.preventDefault(); save()" novalidate>
        <div class="dialog-body space-y-5">
          <div>
            <label class="label" for="run-name-input"
              >Name <span class="text-fg-4">(optional)</span></label
            >
            <input
              id="run-name-input"
              type="text"
              class="input"
              autocomplete="off"
              placeholder="Baseline, 30 agents"
              [attr.maxlength]="maxName"
              [value]="name()"
              (input)="name.set($any($event.target).value)"
              data-testid="run-name-input"
            />
          </div>
          <div>
            <label class="label" for="run-note-input"
              >Note <span class="text-fg-4">(optional)</span></label
            >
            <textarea
              id="run-note-input"
              class="textarea min-h-24"
              rows="4"
              placeholder="What this run tried, and what came of it."
              [attr.maxlength]="maxNote"
              [value]="note()"
              (input)="note.set($any($event.target).value)"
              aria-describedby="run-note-count"
              data-testid="run-note-input"
            ></textarea>
            <p id="run-note-count" class="hint mt-1">
              {{ note().length | regionNumber }} of {{ maxNote | regionNumber }} characters
            </p>
          </div>
        </div>
        <div class="dialog-footer">
          <button type="button" class="btn btn-ghost" [disabled]="saving()" (click)="closed.emit()">
            Cancel
          </button>
          <button
            type="submit"
            class="btn btn-primary"
            [disabled]="saving()"
            data-testid="run-name-save"
          >
            @if (saving()) {
              <span class="spinner spinner-sm"></span>
              Saving…
            } @else {
              Save
            }
          </button>
        </div>
      </form>
    </app-dialog>
  `,
})
export class RunNameDialogComponent implements OnInit {
  readonly run = input.required<Run>();

  readonly closed = output<void>();
  /** The run as the server saved it. */
  readonly saved = output<Run>();

  private readonly api = inject(ApiService);

  readonly maxName = MAX_RUN_NAME;
  readonly maxNote = MAX_RUN_NOTE;

  readonly name = signal('');
  readonly note = signal('');
  readonly saving = signal(false);

  ngOnInit(): void {
    this.name.set(this.run().name ?? '');
    this.note.set(this.run().note ?? '');
  }

  async save(): Promise<void> {
    if (this.saving()) return;
    const name = cleanRunName(this.name()).slice(0, MAX_RUN_NAME);
    const note = cleanRunNote(this.note()).slice(0, MAX_RUN_NOTE);
    this.saving.set(true);
    try {
      const run = await firstValueFrom(
        this.api.updateRun(this.run().id, { name: name || null, note: note || null })
      );
      this.saved.emit(run);
    } catch {
      // The error interceptor showed why (no longer a member, the run was deleted); the dialog stays open.
    } finally {
      this.saving.set(false);
    }
  }
}
