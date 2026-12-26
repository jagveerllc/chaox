import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationStart, Router, UrlTree } from '@angular/router';
import { AuthService } from '@jagveerllc/platform/auth';
import { WorkspaceService } from '@/core/workspace.service';

export interface GalleryPosition {
  pages: number;
  filtersOpen: boolean;
  scroll: number;
  item?: string;
  offset?: number;
}

interface Visit {
  url: UrlTree;
  workspaceId: string | null;
  destination: string;
  position: GalleryPosition;
}

function path(url: string): string {
  return url.split(/[?#]/, 1)[0];
}

/** History entries hold positions only. Results are always fetched again with current permissions. */
@Injectable({ providedIn: 'root' })
export class GalleryHistory {
  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly workspaces = inject(WorkspaceService);
  private readonly visits = new Map<number, Visit>();
  private readonly origin = signal<Visit | null>(null);
  private returning?: Visit;

  /** Only direct visits from a list get a breadcrumb back to that filtered list. */
  readonly source = computed(() => {
    const visit = this.origin();
    const current = this.router.lastSuccessfulNavigation()?.finalUrl?.toString();
    return visit && current && visit.destination === path(current) && this.allowed(visit)
      ? visit
      : null;
  });

  constructor() {
    effect(() => {
      this.auth.userId();
      this.origin.set(null);
      this.visits.clear();
      this.returning = undefined;
    });
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (
        event instanceof NavigationEnd &&
        path(event.urlAfterRedirects) !== this.origin()?.destination
      )
        this.origin.set(null);
      if (!(event instanceof NavigationStart)) return;
      this.returning = event.restoredState
        ? this.visits.get(event.restoredState.navigationId)
        : (this.source() ?? undefined);
      if (this.returning?.url.toString() !== event.url) this.returning = undefined;
    });
  }

  private allowed(visit: Visit): boolean {
    return visit.workspaceId === null || visit.workspaceId === this.workspaces.current()?.id;
  }

  remember(destination: string, workspaceId: string | null, position: GalleryPosition): void {
    const previous = this.router.lastSuccessfulNavigation();
    if (!previous?.finalUrl) return;
    const visit = { url: previous.finalUrl, destination: path(destination), workspaceId, position };
    this.visits.set(previous.id, visit);
    if (this.visits.size > 30) this.visits.delete(this.visits.keys().next().value!);
    if (/^\/(?:w\/[^/]+\/simulations|simulations)\/[^/]+$/.test(visit.destination))
      this.origin.set(visit);
  }

  take(): GalleryPosition | undefined {
    const visit = this.returning;
    this.returning = undefined;
    return visit &&
      this.allowed(visit) &&
      visit.url.toString() === this.router.currentNavigation()?.finalUrl?.toString()
      ? visit.position
      : undefined;
  }
}
