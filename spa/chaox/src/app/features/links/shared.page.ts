import { Component, computed, effect, inject, untracked } from '@angular/core';
import { rxResource, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ReportButton } from '@jagveerllc/platform/accounts';
import { AuthService } from '@jagveerllc/platform/auth';
import { errorMessage, isNotFound } from '@jagveerllc/platform/http';
import { PageTitle } from '@jagveerllc/platform/shell';
import { type Observable, map, of, switchMap, tap } from 'rxjs';
import type { Run, SharedItem, SimulationDetail } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { SimulationPreviewComponent } from '@/features/simulations/simulation-preview.component';
import { SweepDetailComponent } from '@/features/sweeps/sweep-detail.component';
import { OpenedLink } from './secret-link';
import { SharedHeaderComponent } from './shared-header.component';
import { SharedRunComponent } from './shared-run.component';

/** What the link opens, with what its part of the page needs to start. */
interface Shared {
  item: SharedItem;
  draft?: SimulationDetail;
  run?: Run;
}

/**
 * The page behind a secret link (`/shared#<key>`): one draft, run or sweep, for anyone who has the address. It shows
 * nothing else of the workspace and changes nothing.
 */
@Component({
  selector: 'app-shared-page',
  host: { class: 'flex min-h-0 flex-1 flex-col' },
  providers: [DataFilesStore],
  imports: [
    ReportButton,
    RouterLink,
    SharedHeaderComponent,
    SharedRunComponent,
    SimulationPreviewComponent,
    SweepDetailComponent,
  ],
  template: `
    @if (shared.error(); as error) {
      <section class="empty-state my-auto" role="alert" data-testid="shared-missing">
        @if (missing()) {
          <h1 class="empty-title">This link doesn't work</h1>
          <p class="empty-text">
            It may have been switched off, or what it opened was deleted. Ask the person who sent
            it.
          </p>
          @if (!signedIn()) {
            <p class="empty-text">A link to a copy from your class opens only after you sign in.</p>
          } @else {
            <p class="empty-text">
              What you wrote about it is in
              <a class="link" routerLink="/settings/comments">your comments</a>, where you can
              delete it.
            </p>
          }
          <div class="mt-6 flex flex-wrap justify-center gap-2">
            @if (!signedIn()) {
              <button type="button" class="btn btn-primary" (click)="signIn()">Sign in</button>
            }
            <a routerLink="/simulations" class="btn btn-secondary">Explore simulations</a>
          </div>
        } @else {
          <h1 class="empty-title">The page couldn't load</h1>
          <p class="empty-text">{{ message(error) }}</p>
          <button type="button" class="btn btn-primary mt-6" (click)="shared.reload()">
            Try again
          </button>
        }
      </section>
    } @else if (shared.value(); as it) {
      @if (it.draft; as draft) {
        <app-simulation-preview
          [simulation]="draft"
          [commentsOn]="draft.id"
          [copyOf]="it.item.class"
          [detail]="
            (it.item.class
              ? 'A copy from the class ' + it.item.class.name
              : 'Draft from a secret link') + '. Reload the page to see what was saved since.'
          "
        >
          <app-report-button
            heading="Report this simulation"
            label="Report"
            kind="simulation"
            [itemId]="draft.id"
          />
        </app-simulation-preview>
      } @else if (it.run; as run) {
        <app-shared-run [name]="it.item.simulation.name" [run]="run">
          <app-report-button
            heading="Report this simulation"
            label="Report"
            kind="simulation"
            [itemId]="it.item.simulation.id"
          />
        </app-shared-run>
      } @else if (it.item.sweepId; as sweepId) {
        <app-shared-header [name]="it.item.simulation.name" detail="Sweep from a secret link">
          <app-report-button
            heading="Report this simulation"
            label="Report"
            kind="simulation"
            [itemId]="it.item.simulation.id"
          />
        </app-shared-header>
        <div
          class="min-h-0 flex-1 overflow-y-auto p-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-fg"
          tabindex="0"
          role="region"
          aria-label="Sweep"
        >
          <app-sweep-detail
            class="mx-auto block max-w-5xl"
            [sweepId]="sweepId"
            [bySecretLink]="true"
          />
        </div>
      }
    } @else {
      <div class="flex flex-1 items-center justify-center" role="status">
        <div class="spinner text-accent-fg" aria-hidden="true"></div>
        <span class="sr-only">Loading</span>
      </div>
    }
  `,
})
export class SharedPage {
  private readonly api = inject(ApiService);
  private readonly link = inject(OpenedLink);
  private readonly dataFiles = inject(DataFilesStore);
  private readonly router = inject(Router);
  private readonly key = toSignal(inject(ActivatedRoute).fragment, { requireSync: true });

  protected readonly shared = rxResource<Shared, string>({
    params: () => this.key() ?? '',
    stream: ({ params: key }) => {
      this.link.key.set(key);
      return this.api.getSharedItem().pipe(switchMap((item) => this.open(item)));
    },
  });
  protected readonly missing = computed(() => isNotFound(this.shared.error()));
  protected readonly message = errorMessage;
  private readonly auth = inject(AuthService);
  protected readonly signedIn = this.auth.isAuthenticated;

  constructor() {
    const title = inject(PageTitle);
    effect(() => {
      const name = this.shared.hasValue() ? this.shared.value().item.simulation.name : null;
      const failed = this.missing() ? "This link doesn't work" : null;
      untracked(() => title.set(name ?? failed ?? 'Secret link'));
    });
  }

  /** Signs in and comes back to this link. */
  protected signIn(): void {
    void this.auth.login(this.router.url);
  }

  private open(item: SharedItem): Observable<Shared> {
    if (item.runId) return this.api.getRun(item.runId).pipe(map((run) => ({ item, run })));
    if (item.sweepId) return of({ item });
    return this.api.getSimulation(item.simulation.id).pipe(
      tap((draft) => this.dataFiles.bind(draft.id, null)),
      map((draft) => ({ item, draft }))
    );
  }
}
