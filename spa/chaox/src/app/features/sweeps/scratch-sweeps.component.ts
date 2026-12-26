import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { ApiService } from '@/core/services/api.service';
import { LoadMore } from '@jagveerllc/platform/lists';
import { ToastService, ConfirmDialogComponent, LoadErrorComponent } from '@jagveerllc/platform/ui';
import { liveList } from '@/core/live-list';
import { WorkspaceService } from '@/core/workspace.service';
import type { Sweep } from '@/api/types';
import { SweepDialogComponent } from './sweep-dialog.component';
import {
  isActiveSweep,
  specSummary,
  sweepProgress,
  sweepSizeText,
  sweepStatusBadge,
  sweepStatusLabel,
  type SweepProgress,
} from './sweep-results';

/**
 * The workspace's scratch sweeps (an agent's `sweep` over code it didn't save), for the Agent runs page: status,
 * size and progress, polled while one runs; open one for its progress and results, or delete it (not Viewers).
 * Shown only when there are some (or they couldn't be loaded).
 */
@Component({
  selector: 'app-scratch-sweeps',
  imports: [
    ConfirmDialogComponent,
    LoadErrorComponent,
    LoadMore,
    SweepDialogComponent,
    RegionDatePipe,
  ],
  host: { class: 'block' },
  template: `
    @if (list.error(); as detail) {
      <app-load-error
        class="mt-8 block"
        compact
        message="The agent sweeps couldn't be loaded."
        [detail]="detail"
        (retry)="list.load()"
      />
    } @else if (sweeps().length > 0) {
      <section class="mt-10" aria-labelledby="agent-sweeps-title" data-testid="agent-sweeps">
        <h2 id="agent-sweeps-title" class="section-title">Agent sweeps</h2>
        <p class="mt-1 mb-4 text-sm text-fg-3">
          Parameter sweeps agents ran over code they didn't save: each point with several seeds.
        </p>
        <ul #items class="space-y-3" aria-label="Agent sweeps">
          @for (sweep of sweeps(); track sweep.id) {
            <li
              class="panel px-4 py-3"
              data-testid="agent-sweep"
              [attr.data-sweep-id]="sweep.id"
              [attr.data-status]="sweep.status"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="badge" [class]="badge(sweep)">
                  @if (active(sweep)) {
                    <span class="spinner spinner-sm"></span>
                  }
                  {{ statusLabel(sweep) }}
                </span>
                @if (sweep.origin !== 'web') {
                  <span class="badge badge-accent">{{
                    sweep.origin === 'mcp' ? 'via MCP' : 'via AI'
                  }}</span>
                }
                <span class="ml-auto text-xs text-fg-3" [title]="sweep.createdAtUtc">{{
                  sweep.createdAtUtc | regionDate: 'monthDayTime'
                }}</span>
              </div>
              @let p = progress(sweep);
              <p class="mono mt-2 text-xs text-fg-2" data-testid="sweep-row-progress">
                {{ size(sweep) }} · {{ p.main }}
                @if (p.failed; as failed) {
                  · <span class="text-danger-fg">{{ failed }}</span>
                }
                @if (p.notRun; as notRun) {
                  · {{ notRun }}
                }
              </p>
              <p class="mono mt-1 truncate text-xs text-fg-3">{{ summary(sweep) }}</p>
              <div class="mt-3 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid="open-sweep"
                  (click)="opened.set(sweep)"
                >
                  Open
                </button>
                @if (canEdit()) {
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm text-danger-fg"
                    data-testid="delete-sweep"
                    [disabled]="busy().has(sweep.id)"
                    (click)="deleting.set(sweep)"
                  >
                    Delete
                  </button>
                }
              </div>
            </li>
          }
        </ul>
        <app-load-more [list]="list" [within]="items" [quiet]="true" />
      </section>
    }

    @if (opened(); as sweep) {
      <app-sweep-dialog
        [sweepId]="sweep.id"
        [initial]="sweep"
        [canEdit]="canEdit()"
        (changed)="upsert($event)"
        (closed)="opened.set(null)"
      />
    }

    @if (deleting(); as sweep) {
      <app-confirm-dialog
        title="Delete this sweep?"
        message="Its runs and their recordings are deleted with it (runs still going are canceled first). This can't be undone."
        confirmLabel="Delete sweep"
        (confirmed)="confirmDelete(sweep)"
        (cancelled)="deleting.set(null)"
      />
    }
  `,
})
export class ScratchSweepsComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly workspaces = inject(WorkspaceService);

  readonly slug = computed(() => this.workspaces.current()?.slug ?? null);
  readonly canEdit = this.workspaces.canEdit;

  readonly list = liveList<Sweep>({
    fetch: (cursor) =>
      firstValueFrom(this.api.listWorkspaceSweeps(this.slug()!, { scratch: true, cursor })),
    noun: ['sweep', 'sweeps'],
    changing: isActiveSweep,
    // An open sweep reads itself.
    paused: () => this.opened() !== null,
  });
  readonly sweeps = this.list.items;
  readonly busy = signal(new Set<string>());
  readonly opened = signal<Sweep | null>(null);
  readonly deleting = signal<Sweep | null>(null);

  constructor() {
    // Another workspace (the switcher): start over there.
    effect(() => {
      const slug = this.slug();
      untracked(() => {
        this.opened.set(null);
        this.deleting.set(null);
        if (slug) void this.list.load();
        else this.list.clear();
      });
    });
  }

  /** An open sweep's latest state, into the list. */
  upsert(sweep: Sweep): void {
    this.list.replace(sweep.id, sweep);
  }

  async confirmDelete(sweep: Sweep): Promise<void> {
    this.deleting.set(null);
    const slug = this.slug();
    this.setBusy(sweep.id, true);
    try {
      await firstValueFrom(this.api.deleteSweep(sweep.id));
      this.toast.success('Sweep deleted.');
      if (slug === this.slug()) this.list.replace(sweep.id, null);
    } catch {
      // Explained by the error interceptor.
    } finally {
      this.setBusy(sweep.id, false);
    }
  }

  active(sweep: Sweep): boolean {
    return isActiveSweep(sweep);
  }

  statusLabel(sweep: Sweep): string {
    return sweepStatusLabel(sweep.status);
  }

  badge(sweep: Sweep): string {
    return sweepStatusBadge(sweep.status);
  }

  size(sweep: Sweep): string {
    return sweepSizeText(sweep);
  }

  progress(sweep: Sweep): SweepProgress {
    return sweepProgress(sweep);
  }

  summary(sweep: Sweep): string {
    return specSummary(sweep.spec);
  }

  private setBusy(id: string, busy: boolean): void {
    this.busy.update((set) => {
      const next = new Set(set);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }
}
