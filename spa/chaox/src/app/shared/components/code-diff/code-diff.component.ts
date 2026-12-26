import { Component, computed, input } from '@angular/core';
import { diffLines, withContext, type DiffGap, type DiffLine } from './line-diff';

/**
 * A line diff of `before` and `after` (the editor's code and the agent's, or two versions of a simulation): changed
 * lines with three lines of context, longer unchanged runs folded. A table, so screen readers read each line's numbers
 * and whether it was added or removed. Wide lines scroll inside the table (focusable, so keyboards scroll it too), never
 * the page.
 */
@Component({
  selector: 'app-code-diff',
  host: { class: 'block' },
  template: `
    <p class="mb-2 text-xs text-fg-3" data-testid="diff-summary">
      @if (diff().added === 0 && diff().removed === 0) {
        {{ sameText() }}
      } @else {
        <span class="text-success-fg"
          >{{ diff().added }} {{ diff().added === 1 ? 'line' : 'lines' }} added</span
        >,
        <span class="text-danger-fg">{{ diff().removed }} removed</span>
        @if (diff().tooLarge) {
          (too large to compare line by line)
        }
      }
    </p>
    @if (view().length > 0) {
      <div
        class="overflow-x-auto rounded-lg border border-line bg-surface-2"
        tabindex="0"
        role="region"
        [attr.aria-label]="label()"
      >
        <table class="mono w-full border-collapse text-xs leading-5" [attr.aria-label]="label()">
          <thead class="sr-only">
            <tr>
              <th scope="col">Old line</th>
              <th scope="col">New line</th>
              <th scope="col">Change</th>
              <th scope="col">Code</th>
            </tr>
          </thead>
          <tbody>
            @for (row of view(); track $index) {
              @if (isGap(row)) {
                <tr class="bg-surface-3/40 text-fg-4">
                  <td colspan="4" class="px-3 py-0.5 text-center">
                    ⋯ {{ row.lines }} unchanged {{ row.lines === 1 ? 'line' : 'lines' }}
                  </td>
                </tr>
              } @else {
                <tr [class]="rowClass(row)" [attr.data-kind]="row.kind">
                  <td class="w-px px-2 text-right text-fg-4 select-none">
                    {{ row.oldLine ?? '' }}
                  </td>
                  <td class="w-px px-2 text-right text-fg-4 select-none">
                    {{ row.newLine ?? '' }}
                  </td>
                  <td class="w-px px-1 select-none">
                    <span aria-hidden="true">{{
                      row.kind === 'add' ? '+' : row.kind === 'remove' ? '−' : ' '
                    }}</span>
                    <span class="sr-only">{{
                      row.kind === 'add' ? 'added' : row.kind === 'remove' ? 'removed' : 'unchanged'
                    }}</span>
                  </td>
                  <td class="pr-3 whitespace-pre">{{ row.text }}</td>
                </tr>
              }
            }
          </tbody>
        </table>
      </div>
    }
  `,
})
export class CodeDiffComponent {
  readonly before = input('');
  readonly after = input('');
  readonly label = input('Changes to sim.py');
  /** What the summary says when nothing changed. */
  readonly sameText = input('Same as the code in the editor.');

  readonly diff = computed(() => diffLines(this.before(), this.after()));
  readonly view = computed(() => withContext(this.diff()));

  isGap(row: DiffLine | DiffGap): row is DiffGap {
    return row.kind === 'gap';
  }

  rowClass(row: DiffLine): string {
    return row.kind === 'add'
      ? 'bg-success/10 text-success-fg'
      : row.kind === 'remove'
        ? 'bg-danger/10 text-danger-fg'
        : 'text-fg-2';
  }
}
