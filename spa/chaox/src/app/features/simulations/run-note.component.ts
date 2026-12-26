import { Component, computed, input, signal } from '@angular/core';

/** A note longer than this (or with more lines) is shown shortened until opened. */
const LONG_NOTE = 240;
const SHORT_LINES = 3;

let nextId = 0;

/** A run's note in a list: its first lines, and the whole note on request. Plain text, lines kept. */
@Component({
  selector: 'app-run-note',
  host: { class: 'block text-xs text-fg-2' },
  template: `
    <p
      class="break-words whitespace-pre-line"
      [class.line-clamp-3]="long() && !open()"
      [attr.id]="id"
      data-testid="run-note"
    >
      {{ note() }}
    </p>
    @if (long()) {
      <button
        type="button"
        class="link mt-1"
        [attr.aria-expanded]="open()"
        [attr.aria-controls]="id"
        (click)="open.set(!open())"
      >
        {{ open() ? 'Show less' : 'Show the whole note' }}
      </button>
    }
  `,
})
export class RunNoteComponent {
  readonly note = input.required<string>();

  readonly id = `run-note-${++nextId}`;
  readonly open = signal(false);
  readonly long = computed(
    () => this.note().length > LONG_NOTE || this.note().split('\n').length > SHORT_LINES
  );
}
