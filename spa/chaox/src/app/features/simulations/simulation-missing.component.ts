import { Component, OnInit, inject, input, output } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '@jagveerllc/platform/auth';
import { PageTitle } from '@jagveerllc/platform/shell';

/** In place of a simulation's page when it can't be shown: it isn't there (or isn't shared), or it couldn't load. */
@Component({
  selector: 'app-simulation-missing',
  imports: [RouterLink],
  host: {
    class: 'flex min-h-0 flex-1 flex-col overflow-y-auto',
    'data-testid': 'simulation-missing',
  },
  template: `
    <section class="empty-state my-auto" role="alert">
      @if (notFound()) {
        <h1 class="empty-title">Simulation not found</h1>
        <p class="empty-text">
          It may be private or deleted.
          @if (auth.isAuthenticated()) {
            If someone sent you this link, ask them to share it.
          } @else {
            Sign in if it belongs to your workspace, or ask the person who sent you the link.
          }
        </p>
      } @else {
        <h1 class="empty-title">The simulation couldn't load</h1>
        <p class="empty-text">{{ error() }}</p>
      }
      <div class="mt-6 flex flex-wrap justify-center gap-2">
        @if (!notFound()) {
          <button type="button" class="btn btn-primary" (click)="retry.emit()">Try again</button>
        } @else if (!auth.isAuthenticated()) {
          <a routerLink="/signin" [queryParams]="{ returnUrl }" class="btn btn-primary">Sign in</a>
        }
        <a routerLink="/simulations" class="btn btn-secondary">Explore simulations</a>
      </div>
    </section>
  `,
})
export class SimulationMissingComponent implements OnInit {
  readonly notFound = input.required<boolean>();
  readonly error = input<string | null>(null);
  readonly retry = output<void>();

  readonly auth = inject(AuthService);
  readonly returnUrl = inject(Router).url;
  private readonly pageTitle = inject(PageTitle);

  ngOnInit(): void {
    this.pageTitle.set(this.notFound() ? 'Simulation not found' : "The simulation couldn't load");
  }
}
