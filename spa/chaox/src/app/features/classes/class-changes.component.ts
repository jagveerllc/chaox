import { Component, computed, inject, input } from '@angular/core';
import { rxResource } from '@angular/core/rxjs-interop';
import { LoadErrorComponent } from '@jagveerllc/platform/ui';
import type { DataFile, SharedItem } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { dataFileChanges, dataFileChangesText } from '@/features/versions/versions';
import { CodeDiffComponent } from '@/shared/components/code-diff';

/** What someone changed in their copy since the class handed it out. */
@Component({
  selector: 'app-class-changes',
  imports: [CodeDiffComponent, LoadErrorComponent],
  host: { class: 'block' },
  template: `
    @if (handedOut.error()) {
      <app-load-error
        [compact]="true"
        message="What the class handed out couldn't be loaded."
        [busy]="handedOut.isLoading()"
        (retry)="handedOut.reload()"
      />
    } @else if (handedOut.value(); as before) {
      @if (filesText(); as text) {
        <p class="mb-1 text-xs text-fg-3" data-testid="data-file-changes">{{ text }}</p>
      }
      <app-code-diff
        [before]="before.sourceCode"
        [after]="code()"
        label="Changes to what the class handed out"
        sameText="No changes to sim.py."
      />
    } @else {
      <div class="flex justify-center py-10" role="status">
        <div class="spinner text-accent-fg" aria-hidden="true"></div>
        <span class="sr-only">Loading the changes…</span>
      </div>
    }
  `,
})
export class ClassChangesComponent {
  private readonly api = inject(ApiService);

  readonly from = input.required<NonNullable<SharedItem['class']>>();
  readonly code = input.required<string>();
  readonly files = input<readonly DataFile[] | null>(null);

  protected readonly handedOut = rxResource({
    params: () => this.from(),
    stream: ({ params: { simulationId, versionId } }) =>
      this.api.getSimulationVersion(simulationId, versionId),
  });
  protected readonly filesText = computed(() => {
    const before = this.handedOut.hasValue() ? this.handedOut.value().dataFiles : undefined;
    const changes = dataFileChanges(before, this.files() ?? undefined);
    return changes?.length ? dataFileChangesText(changes) : null;
  });
}
