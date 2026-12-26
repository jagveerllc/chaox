import { Component, input, output } from '@angular/core';
import { Dialog } from '@jagveerllc/platform/ui';
import { CodeDiffComponent } from '@/shared/components/code-diff';

/**
 * The draft's code or the readme was saved somewhere else (another tab, a teammate, an assistant) while the person
 * changed it here: both, side by side, to keep one. Closing it changes nothing.
 */
@Component({
  selector: 'app-draft-conflict',
  imports: [CodeDiffComponent, Dialog],
  template: `
    <app-dialog
      [heading]="'The ' + of() + ' has changed'"
      [detail]="
        'A teammate, an assistant or another tab saved ' +
        (of() === 'draft' ? 'other code' : 'another one') +
        ' since you started. Below is what yours changes in it.'
      "
      panelClass="max-w-4xl"
      testId="draft-conflict"
      (closed)="closed.emit()"
    >
      <div class="min-h-0 flex-1 overflow-y-auto border-t border-line p-4">
        <app-code-diff
          [before]="theirs()"
          [after]="mine()"
          [label]="'Changes from the saved ' + (of() === 'draft' ? 'code' : 'readme') + ' to yours'"
        />
      </div>
      <div class="dialog-footer flex-wrap">
        <button type="button" class="btn btn-ghost" (click)="closed.emit()">Not now</button>
        <button
          type="button"
          class="btn btn-secondary"
          data-testid="take-theirs"
          (click)="takeTheirs.emit()"
        >
          Take theirs
        </button>
        <button
          type="button"
          class="btn btn-primary"
          data-testid="keep-mine"
          (click)="keepMine.emit()"
        >
          {{ saves() ? 'Save mine over it' : 'Restore mine' }}
        </button>
      </div>
    </app-dialog>
  `,
})
export class DraftConflictComponent {
  readonly of = input<'draft' | 'readme'>('draft');
  /** What is saved now. */
  readonly theirs = input.required<string>();
  readonly mine = input.required<string>();
  /** Keeping mine saves it. Otherwise it goes to the editor, unsaved. */
  readonly saves = input(true);

  readonly takeTheirs = output<void>();
  readonly keepMine = output<void>();
  readonly closed = output<void>();
}
