import { Component, input, output } from '@angular/core';
import { Dialog } from '@jagveerllc/platform/ui';
import type { ParamJSON, Sweep } from '@/api/types';
import { SweepDetailComponent } from './sweep-detail.component';

/**
 * A sweep's progress and results (`app-sweep-detail`) in a dialog, for pages without room for them (the Agent
 * runs page).
 */
@Component({
  selector: 'app-sweep-dialog',
  imports: [Dialog, SweepDetailComponent],
  template: `
    <app-dialog
      heading="Sweep"
      panelClass="h-[min(56rem,calc(100dvh-1rem))] max-w-4xl"
      testId="sweep-dialog"
      (closed)="closed.emit()"
    >
      <div
        autofocus
        tabindex="-1"
        class="min-h-0 flex-1 overflow-y-auto border-t border-line p-5 outline-none"
      >
        <app-sweep-detail
          [sweepId]="sweepId()"
          [initial]="initial()"
          [paramsSchema]="paramsSchema()"
          [canEdit]="canEdit()"
          (changed)="changed.emit($event)"
        />
      </div>
    </app-dialog>
  `,
})
export class SweepDialogComponent {
  readonly sweepId = input.required<string>();
  /** The sweep as the caller has it, shown until it is fetched. */
  readonly initial = input<Sweep | null>(null);
  readonly paramsSchema = input<ParamJSON[] | null>(null);
  readonly canEdit = input(false);
  readonly closed = output<void>();
  readonly changed = output<Sweep>();
}
