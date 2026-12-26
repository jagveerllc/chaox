import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { finalize } from 'rxjs';
import type { Run, Sweep } from '@/api/types';
import { WorkspaceService } from '@/core/workspace.service';
import { EndNotices } from './end-notices';

/**
 * "Email me when it ends", on a server run or a sweep that is still going. For members of its workspace: nobody else
 * sees it. Accounts sends the email, to people who haven't turned emails off there.
 */
@Component({
  selector: 'app-end-notice',
  host: { class: 'contents' },
  template: `
    @if (offered()) {
      <label class="inline-flex items-center gap-2 px-2 text-xs text-fg-2">
        <input
          type="checkbox"
          class="checkbox"
          [checked]="wanted()"
          [disabled]="busy()"
          (change)="set($any($event.target))"
          data-testid="end-notice"
        />
        Email me when it ends
      </label>
    }
  `,
})
export class EndNoticeComponent {
  private readonly notices = inject(EndNotices);
  private readonly workspaces = inject(WorkspaceService);

  readonly kind = input.required<'run' | 'sweep'>();
  readonly item = input.required<Pick<Run | Sweep, 'id' | 'workspaceId' | 'status'>>();

  protected readonly busy = signal(false);
  private readonly mayAsk = computed(
    () =>
      ['queued', 'running'].includes(this.item().status) &&
      this.workspaces.byId(this.item().workspaceId) !== null
  );
  protected readonly offered = computed(() => this.mayAsk() && this.notices.ids() !== null);
  protected readonly wanted = computed(() => this.notices.ids()?.has(this.item().id) ?? false);

  constructor() {
    effect(() => {
      if (this.mayAsk()) this.notices.ensureLoaded();
    });
  }

  protected set(box: HTMLInputElement): void {
    this.busy.set(true);
    this.notices
      .set(this.kind(), this.item().id, box.checked)
      .pipe(finalize(() => this.busy.set(false)))
      .subscribe({
        // The interceptor has said why. The box shows what is.
        error: () => (box.checked = this.wanted()),
      });
  }
}
