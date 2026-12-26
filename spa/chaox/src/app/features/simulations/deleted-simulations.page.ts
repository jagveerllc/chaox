import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { LoadMore, pagedList } from '@jagveerllc/platform/lists';
import { ConfirmService, LoadErrorComponent, ToastService } from '@jagveerllc/platform/ui';
import type { DeletedSimulation } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { WorkspaceService } from '@/core/workspace.service';

/**
 * A workspace's Deleted list (`/w/:slug/simulations/deleted`), the last deleted first. Members who can edit restore a
 * simulation as it was, or delete it for good before its 30 days are over.
 */
@Component({
  selector: 'app-deleted-simulations-page',
  imports: [LoadErrorComponent, LoadMore, RouterLink, RegionDatePipe],
  template: `
    <div class="page">
      <div class="page-header">
        <div>
          <h1 class="page-title">Deleted simulations</h1>
          <p class="page-subtitle">
            Nobody can open these. Restore one within 30 days, and it comes back as it was, with its
            versions, files, runs and links.
          </p>
        </div>
        <div class="page-actions">
          <a class="btn btn-secondary" routerLink="..">All simulations</a>
        </div>
      </div>

      @if (!workspaces.canEdit()) {
        <p class="notice">As a viewer, you can't see or restore deleted simulations.</p>
      } @else if (list.error(); as message) {
        <app-load-error
          message="The deleted simulations couldn't be loaded."
          [detail]="message"
          (retry)="list.load()"
        />
      } @else if (list.loading()) {
        <div class="card-flush" aria-busy="true">
          @for (i of [1, 2]; track i) {
            <div class="list-row py-3"><div class="skeleton h-4 w-48"></div></div>
          }
        </div>
      } @else if (list.items().length > 0) {
        <ul #items class="card-flush" aria-label="Deleted simulations">
          @for (sim of list.items(); track sim.id) {
            <li
              class="list-row flex-wrap gap-2 py-3"
              data-testid="deleted-simulation"
              [attr.data-simulation-id]="sim.id"
            >
              <div class="min-w-0 flex-1 basis-56">
                <p class="truncate text-sm font-medium text-fg">{{ sim.name }}</p>
                <p class="text-xs text-fg-3">
                  Deleted for good on {{ sim.eraseAtUtc | regionDate }}
                </p>
              </div>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                [disabled]="busy() === sim.id"
                (click)="restore(sim)"
                data-testid="restore"
              >
                Restore<span class="sr-only"> {{ sim.name }}</span>
              </button>
              <button
                type="button"
                class="btn btn-danger-subtle btn-sm"
                [disabled]="busy() === sim.id"
                (click)="deleteForGood(sim)"
                data-testid="delete-for-good"
              >
                Delete for good<span class="sr-only"> {{ sim.name }}</span>
              </button>
            </li>
          }
        </ul>
        <app-load-more [list]="list" [within]="items" />
      } @else {
        <div class="panel empty-state" data-testid="nothing-deleted">
          <h2 class="empty-title">Nothing here</h2>
          <p class="empty-text">A simulation that somebody deletes stays here for 30 days.</p>
        </div>
      }
    </div>
  `,
})
export class DeletedSimulationsPageComponent {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);
  readonly workspaces = inject(WorkspaceService);

  private readonly slug = computed(() => this.workspaces.current()?.slug);
  readonly list = pagedList<DeletedSimulation>({
    fetch: (cursor) => firstValueFrom(this.api.listDeletedSimulations(this.slug()!, cursor)),
    noun: ['simulation', 'simulations'],
  });
  /** The simulation being restored or deleted for good. */
  readonly busy = signal<string | null>(null);

  constructor() {
    // The page is reused when the switcher moves to another workspace.
    effect(() => {
      const listed = this.slug() && this.workspaces.canEdit();
      untracked(() => {
        if (listed) void this.list.load();
        else this.list.clear();
      });
    });
  }

  restore(sim: DeletedSimulation): Promise<void> {
    return this.change(sim, () => this.api.restoreSimulation(sim.id), `${sim.name} is back.`);
  }

  async deleteForGood(sim: DeletedSimulation): Promise<void> {
    const sure = await this.confirm.ask({
      title: `Delete ${sim.name} for good?`,
      message:
        "Its versions, files and runs, with their recordings, are deleted with it. This can't be undone.",
      confirmLabel: 'Delete for good',
    });
    if (!sure) return;
    await this.change(
      sim,
      () => this.api.deleteSimulationForGood(sim.id),
      `${sim.name} is deleted for good.`
    );
  }

  private async change(
    sim: DeletedSimulation,
    send: () => ReturnType<ApiService['restoreSimulation']>,
    done: string
  ): Promise<void> {
    this.busy.set(sim.id);
    try {
      await firstValueFrom(send());
      this.list.replace(sim.id, null);
      this.toast.success(done);
    } catch {
      // The error interceptor explained it, a full plan with its upgrade link.
    } finally {
      this.busy.set(null);
    }
  }
}
