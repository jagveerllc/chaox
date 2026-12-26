import { Component, effect, inject, input, untracked } from '@angular/core';
import { LoadMore, pagedList } from '@jagveerllc/platform/lists';
import { LoadErrorComponent } from '@jagveerllc/platform/ui';
import { firstValueFrom } from 'rxjs';
import type { SimulationSummary } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { SimulationCardComponent } from '@/features/simulations/simulation-card.component';

/** The public simulations of one person or Team, newest first. */
@Component({
  selector: 'app-maker-simulations',
  imports: [LoadErrorComponent, LoadMore, SimulationCardComponent],
  template: `
    <h2 class="section-title">Simulations</h2>
    @if (list.error(); as error) {
      <app-load-error class="mt-4 block" [message]="error" (retry)="list.load()" />
    }
    <div #cards class="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
      @for (simulation of list.items(); track simulation.id) {
        <article
          app-simulation-card
          data-testid="maker-card"
          [simulation]="simulation"
          [link]="['/simulations', simulation.id]"
        ></article>
      }
    </div>
    @if (list.loading()) {
      <p class="mt-4 text-fg-2" role="status">Loading…</p>
    } @else if (!list.error() && list.items().length === 0) {
      <p class="mt-4 text-fg-2">No public simulations yet.</p>
    }
    <app-load-more [list]="list" [within]="cards" label="More simulations" />
  `,
})
export class MakerSimulations {
  private readonly api = inject(ApiService);
  /** The ID of their profile. */
  readonly maker = input.required<string>();

  protected readonly list = pagedList<SimulationSummary>({
    fetch: (cursor) =>
      firstValueFrom(this.api.listSimulations({ author: this.maker(), cursor, limit: 24 })),
    noun: ['simulation', 'simulations'],
  });

  constructor() {
    effect(() => {
      this.maker();
      untracked(() => void this.list.load());
    });
  }
}
