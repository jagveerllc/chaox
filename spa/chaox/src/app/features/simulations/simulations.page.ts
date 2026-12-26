import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  signal,
  effect,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { GalleryHistory, type GalleryPosition } from './gallery-history';
import { ActivatedRoute, NavigationStart, Router, RouterLink } from '@angular/router';
import { AiStateService } from '@/core/services/ai-state.service';
import { ApiService } from '@/core/services/api.service';
import {
  SUPPORTED_PACKAGES,
  type GalleryQuery,
  type GallerySort,
  type SimulationSummary,
  type SupportedPackage,
} from '@/api/types';
import { AuthService } from '@jagveerllc/platform/auth';
import { errorMessage } from '@jagveerllc/platform/http';
import { LoadMore, pagedList } from '@jagveerllc/platform/lists';
import { LoadErrorComponent } from '@jagveerllc/platform/ui';
import { APP_CONFIG } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';
import { ForkService } from './fork';
import type { NewSimulation } from './new-simulation';
import { SimulationCreator } from './simulation-creator';
import { NewSimulationDialogComponent } from './new-simulation-dialog.component';
import { SimulationCardComponent, packageLabel } from './simulation-card.component';

/** Simulations per page of either list. */
const PAGE_SIZE = 24;

/**
 * Simulations: the current workspace's (`/w/:slug/simulations`, where members
 * who can edit create them) and the public gallery (`/simulations`). Signed-in
 * users switch between the two. Cards show a thumbnail (one frame of a run, or a
 * placeholder), the description, the packages the simulation imports and whether
 * it has data files, and in the gallery who it is by. Both lists are searched by
 * name and description (`?q=` in the page's address), sorted (`?sort=`: newest,
 * recently updated or most forked), filtered by packages and data files (the
 * gallery also by whom the person follows), and shown a page at a time; the
 * gallery's cards offer Fork and Connect an assistant.
 */
@Component({
  selector: 'app-simulations-page',
  imports: [
    NewSimulationDialogComponent,
    SimulationCardComponent,
    LoadErrorComponent,
    LoadMore,
    RouterLink,
  ],
  template: `
    <div class="page max-sm:pt-4">
      <div class="page-header max-sm:mb-4 max-sm:items-center max-sm:gap-2">
        <div>
          <h1 class="page-title">Simulations</h1>
          <p
            class="page-subtitle wrap-anywhere"
            [class.max-sm:sr-only]="
              !inWorkspace || (simulationLimit() === null && workspaces.canEdit())
            "
          >
            @if (!inWorkspace) {
              Browse simulations shared by the {{ appName }} community.
            } @else {
              {{ workspaces.current()?.name }}
              @if (used(); as count) {
                · {{ count }} of {{ simulationLimit() }} simulations
              }
              @if (full() && workspaces.canEdit()) {
                <span data-testid="plan-full">
                  · Delete one to make room for another{{ upgradeLink() ? ', or ' : '.' }}
                  @if (upgradeLink(); as href) {
                    <a class="link" [href]="href">see plans</a>.
                  }
                </span>
              }
              @if (!workspaces.canEdit()) {
                <span data-testid="viewer-note"
                  >· As a viewer, you can open and run simulations.</span
                >
              }
            }
          </p>
        </div>
        <div class="page-actions">
          @if (auth.isAuthenticated() && inWorkspace && workspaces.canEdit()) {
            <button
              type="button"
              (click)="openCreateModal()"
              data-testid="create-simulation"
              class="btn btn-primary"
              [disabled]="full()"
            >
              <svg
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                stroke-width="2"
                aria-hidden="true"
              >
                <path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              <span>New<span class="max-sm:sr-only"> simulation</span></span>
            </button>
          }
          @if (!auth.isAuthenticated()) {
            <button type="button" (click)="auth.login()" class="btn btn-primary">
              <span>Sign in<span class="max-sm:sr-only"> to create</span></span>
            </button>
          }
        </div>
      </div>

      @if (auth.isAuthenticated()) {
        <div
          class="segmented mb-6 max-w-full max-sm:mb-3 max-sm:[&>.segment]:h-8"
          role="group"
          aria-label="Show"
        >
          <button
            type="button"
            (click)="switchTab('public')"
            class="segment"
            [class.segment-active]="!inWorkspace"
            [attr.aria-pressed]="!inWorkspace"
          >
            <svg
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.6"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0112 16.5c-3.162 0-6.133-.815-8.716-2.247m0 0A9.015 9.015 0 013 12c0-1.605.42-3.113 1.157-4.418"
              />
            </svg>
            Public
          </button>
          <button
            type="button"
            (click)="switchTab('mine')"
            class="segment min-w-0 max-w-48"
            [class.segment-active]="inWorkspace"
            [attr.aria-pressed]="inWorkspace"
          >
            <svg
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.6"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z"
              />
            </svg>
            <span class="truncate">{{ workspaceTabLabel() }}</span>
          </button>
        </div>
      }

      <!-- A workspace's list has them once it has something to filter. -->
      @if (!inWorkspace || filtered() || list.items().length > 0) {
        <div class="mb-3 flex items-center gap-2 max-sm:flex-wrap" data-testid="gallery-toolbar">
          <div class="relative min-w-0 flex-1">
            <label for="gallery-search" class="sr-only">Search simulations</label>
            <svg
              class="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-fg-3"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.8"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
              />
            </svg>
            <input
              id="gallery-search"
              type="search"
              class="input pl-9"
              placeholder="Find a model"
              maxlength="200"
              autocomplete="off"
              data-testid="gallery-search"
              [value]="query()"
              (input)="search($any($event.target).value)"
              (keydown.enter)="searchNow()"
            />
          </div>
          <button
            type="button"
            class="btn btn-secondary px-3 sm:hidden"
            [attr.aria-expanded]="filtersOpen()"
            aria-controls="sort-control gallery-filters"
            (click)="filtersOpen.set(!filtersOpen())"
          >
            Sort &amp; filter{{ activeFilters() ? ' (' + activeFilters() + ')' : '' }}
          </button>
          <div
            id="sort-control"
            class="flex items-center gap-2 max-sm:basis-full"
            [class.max-sm:hidden]="!filtersOpen()"
          >
            <label for="gallery-sort" class="text-xs text-fg-3">Sort</label>
            <select
              id="gallery-sort"
              class="select w-auto max-sm:flex-1"
              data-testid="gallery-sort"
              (change)="setSort($any($event.target).value)"
            >
              @for (option of sorts; track option.value) {
                <option [value]="option.value" [selected]="sort() === option.value">
                  {{ option.label }}
                </option>
              }
            </select>
          </div>
        </div>
        <div
          id="gallery-filters"
          class="mb-5 flex min-h-8 flex-wrap items-center gap-2 max-sm:[&>.segment]:h-9"
          [class.max-sm:hidden]="!filtersOpen()"
          role="group"
          [attr.aria-label]="inWorkspace ? 'Filter the simulations' : 'Filter the gallery'"
          data-testid="gallery-filters"
        >
          @if (!inWorkspace && auth.isAuthenticated()) {
            <button
              type="button"
              class="segment border border-line"
              [class.segment-active]="followingOnly()"
              [attr.aria-pressed]="followingOnly()"
              data-testid="filter-following"
              (click)="toggleFollowing()"
            >
              Following
            </button>
            <span class="mx-1 hidden h-5 w-px bg-line md:block" aria-hidden="true"></span>
          }
          <span class="mr-1 text-xs text-fg-3">Uses</span>
          @for (pkg of packages; track pkg) {
            <button
              type="button"
              class="segment border border-line"
              [class.segment-active]="isSelected(pkg)"
              [attr.aria-pressed]="isSelected(pkg)"
              [attr.data-testid]="'filter-' + pkg"
              (click)="togglePackage(pkg)"
            >
              {{ label(pkg) }}
            </button>
          }
          <span class="mx-1 hidden h-5 w-px bg-line md:block" aria-hidden="true"></span>
          <button
            type="button"
            class="segment border border-line"
            [class.segment-active]="dataOnly()"
            [attr.aria-pressed]="dataOnly()"
            data-testid="filter-data"
            (click)="toggleData()"
          >
            <svg
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.6"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
              />
            </svg>
            Has data files
          </button>
          @if (filtered()) {
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              data-testid="clear-filters"
              (click)="clearFilters()"
            >
              Clear
            </button>
          }
        </div>
      }

      @if (list.error(); as message) {
        <app-load-error
          message="These simulations couldn't be loaded."
          [detail]="message"
          (retry)="reload()"
        />
      } @else if (list.loading()) {
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          @for (i of [1, 2, 3]; track i) {
            <div class="card-flush">
              <div class="skeleton aspect-[16/10] rounded-none"></div>
              <div class="p-4">
                <div class="skeleton mb-3 h-5 w-32"></div>
                <div class="skeleton h-3 w-24"></div>
              </div>
            </div>
          }
        </div>
      } @else if (list.items().length > 0) {
        <div #cards class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          @for (sim of list.items(); track sim.id) {
            <article
              app-simulation-card
              [attr.data-testid]="inWorkspace ? 'simulation-card' : 'gallery-card'"
              [attr.data-simulation-id]="sim.id"
              [attr.data-gallery-item]="sim.id"
              [simulation]="sim"
              [link]="linkTo(sim.id)"
              [headingLevel]="2"
              [showAuthor]="!inWorkspace"
              [showVisibility]="inWorkspace"
              [showActions]="!inWorkspace"
              [forking]="forkingId() === sim.id"
              [forkDisabled]="forkingId() !== null"
              (fork)="fork(sim)"
            ></article>
          }
        </div>
        <app-load-more [list]="list" [within]="cards" />
      } @else {
        <div class="panel empty-state">
          <div class="empty-icon">
            <svg
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              stroke-width="1.5"
              aria-hidden="true"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z"
              />
            </svg>
          </div>
          @if (filtered()) {
            <h2 class="empty-title">Nothing matches</h2>
            <p class="empty-text" data-testid="no-matches">
              @if (searched()) {
                @if (!inWorkspace) {
                  No public simulation matches “{{ searched() }}”{{
                    packageFiltered() || followingOnly() ? ' with these filters' : ''
                  }}.
                } @else {
                  No simulation in {{ workspaces.current()?.name }} matches “{{ searched() }}”{{
                    packageFiltered() ? ' with these filters' : ''
                  }}.
                }
              } @else if (followingOnly() && !packageFiltered()) {
                The people and Teams you follow have nothing public here yet. Follow someone on
                their page, which their name on a simulation leads to.
              } @else if (followingOnly()) {
                Nothing by the people and Teams you follow uses all of them yet.
              } @else if (!inWorkspace) {
                No public simulation uses all of them yet.
              } @else {
                No simulation in {{ workspaces.current()?.name }} uses all of them.
              }
            </p>
            <button type="button" class="btn btn-secondary mt-6" (click)="clearFilters()">
              {{ searched() ? 'Clear the search and filters' : 'Clear filters' }}
            </button>
          } @else if (!inWorkspace) {
            <h2 class="empty-title">No public simulations yet</h2>
            <p class="empty-text">
              Published versions of public simulations appear here for everyone to open and run.
            </p>
          } @else {
            <h2 class="empty-title">No simulations yet</h2>
            @if (workspaces.canEdit()) {
              <p class="empty-text">
                @if (workspaces.aiAvailable()) {
                  Describe what you want to see, start from an example, or open a Python file.
                } @else {
                  Start from an example, or open a Python file.
                }
              </p>
              <button type="button" (click)="openCreateModal()" class="btn btn-primary mt-6">
                <svg
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                >
                  <path stroke-linecap="round" stroke-linejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
                </svg>
                Create your first simulation
              </button>
            } @else {
              <p class="empty-text">
                Ask a Member, Admin or Owner to create the first one. Until then, you can run the
                public simulations.
              </p>
              <button type="button" class="btn btn-secondary mt-6" (click)="switchTab('public')">
                Show public simulations
              </button>
            }
          }
        </div>
      }

      @if (inWorkspace && workspaces.canEdit()) {
        <p class="mt-6 text-center text-sm">
          <a class="link" routerLink="deleted" data-testid="deleted-simulations">
            Deleted simulations
          </a>
        </p>
      }
    </div>

    @if (showCreateModal()) {
      <app-new-simulation-dialog
        [loading]="creating()"
        [error]="createError()"
        (closed)="closeCreateModal()"
        (created)="onCreate($event)"
      />
    }
  `,
})
export class SimulationsPageComponent {
  private readonly api = inject(ApiService);
  private readonly aiState = inject(AiStateService);
  private readonly creator = inject(SimulationCreator);
  readonly auth = inject(AuthService);
  readonly workspaces = inject(WorkspaceService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly forks = inject(ForkService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  /** Under `/w/:slug`: the workspace's simulations. Otherwise the public gallery. */
  readonly inWorkspace = this.route.snapshot.data['scope'] === 'workspace';

  readonly appName = inject(APP_CONFIG).app.name;
  /** The list shown, with the search, the filters and the order as they were when it was last loaded. */
  readonly list = pagedList<SimulationSummary>({
    fetch: (cursor) => {
      const query: GalleryQuery = { ...this.filter(), cursor, limit: PAGE_SIZE };
      return firstValueFrom(
        this.workspace
          ? this.api.listWorkspaceSimulations(this.workspace, query)
          : this.api.listSimulations(query)
      );
    },
    noun: ['simulation', 'simulations'],
  });
  readonly simulationLimit = computed(() => this.workspaces.limit('simulations'));
  readonly showCreateModal = signal(false);
  readonly creating = signal(false);
  readonly createError = signal<string | null>(null);
  private createSlug: string | null = null;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly history = inject(GalleryHistory);
  private position = this.history.take();
  private frame?: number;
  /** The slug of the workspace whose simulations are listed. */
  private workspace?: string;
  private subject?: string | null;

  /** The gallery's filters: packages a simulation must all import, and data files. */
  readonly packages = SUPPORTED_PACKAGES;
  private readonly params = this.route.snapshot.queryParamMap;
  readonly selectedPackages = signal<readonly SupportedPackage[]>(
    SUPPORTED_PACKAGES.filter((pkg) => this.params.get('packages')?.split(',').includes(pkg))
  );
  readonly dataOnly = signal(this.params.get('hasDataFiles') === 'true');
  private readonly following = signal(this.params.get('following') === 'true');
  /** Only what the people and Teams that the person follows made: the gallery, for someone signed in. */
  readonly followingOnly = computed(
    () => this.following() && !this.inWorkspace && this.auth.isAuthenticated()
  );
  readonly filtersOpen = signal(this.position?.filtersOpen ?? false);
  /** Packages or data files narrow the list. */
  readonly packageFiltered = computed(() => this.selectedPackages().length > 0 || this.dataOnly());
  /** What the search box says, and what the list shown was searched for. */
  readonly query = signal(this.params.get('q')?.slice(0, 200) ?? '');
  readonly searched = signal(this.query().trim());
  readonly filtered = computed(
    () => this.packageFiltered() || this.followingOnly() || this.searched() !== ''
  );
  /** How many of the plan's simulations are taken, once the whole list is here. */
  readonly used = computed(() =>
    this.simulationLimit() === null || this.filtered() || this.list.cursor() !== null
      ? null
      : this.list.items().length || null
  );
  /** The plan's simulations are all used, so another one would be refused. */
  readonly full = computed(() => (this.used() ?? 0) >= (this.simulationLimit() ?? Infinity));
  readonly upgradeLink = computed(() => this.workspaces.accountUrl('upgrade'));
  readonly sorts: readonly { value: GallerySort; label: string }[] = [
    { value: 'newest', label: 'Newest' },
    { value: 'updated', label: 'Recently updated' },
    { value: 'forks', label: 'Most forked' },
  ];
  readonly sort = signal<GallerySort>(sortFrom(this.params.get('sort')));
  readonly activeFilters = computed(
    () =>
      this.selectedPackages().length +
      Number(this.dataOnly()) +
      Number(this.followingOnly()) +
      Number(this.sort() !== 'newest')
  );
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** The card being forked. */
  readonly forkingId = signal<string | null>(null);

  constructor() {
    this.destroyRef.onDestroy(() => this.cancel());
    this.router.events.pipe(takeUntilDestroyed()).subscribe((event) => {
      if (!(event instanceof NavigationStart)) return;
      const path = event.url.split(/[?#]/, 1)[0];
      if (path === this.router.url.split(/[?#]/, 1)[0]) return;
      this.remember(event.url, path.split('/').at(-1));
      clearTimeout(this.searchTimer);
    });
    // The workspace's name or plan changing isn't another list.
    const current = computed(() =>
      this.inWorkspace ? this.workspaces.current()?.slug : undefined
    );
    effect(() => {
      if (this.auth.loading()) return;
      const authed = this.auth.isAuthenticated();
      const subject = this.auth.userId();
      const slug = current();
      untracked(() => {
        if (this.createSlug && this.createSlug !== slug) this.closeCreateModal();
        if (this.subject !== undefined && (this.subject !== subject || this.workspace !== slug)) {
          this.cancel();
          this.position = undefined;
          this.filtersOpen.set(false);
          this.query.set('');
          this.searched.set('');
          this.sort.set('newest');
          this.selectedPackages.set([]);
          this.dataOnly.set(false);
          this.following.set(false);
        }
        this.subject = subject;
        this.workspace = slug;
        if (this.inWorkspace && !(authed && slug)) this.list.clear();
        else void this.reload(this.position);
        this.position = undefined;
      });
    });
  }

  private cancel(): void {
    clearTimeout(this.searchTimer);
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
  }

  private cards(): HTMLElement[] {
    return Array.from(this.host.querySelectorAll<HTMLElement>('[data-gallery-item]'));
  }

  private remember(destination: string, target?: string): void {
    const workspaceId = this.inWorkspace ? this.workspaces.current()?.id : null;
    if (workspaceId === undefined) return;
    const cards = this.cards();
    const card =
      cards.find((node) => node.dataset['galleryItem'] === target) ??
      cards.find((node) => node.contains(document.activeElement));
    this.history.remember(destination, workspaceId, {
      pages: this.list.pages,
      filtersOpen: this.filtersOpen(),
      scroll: window.scrollY,
      item: card?.dataset['galleryItem'],
      offset: card?.getBoundingClientRect().top,
    });
  }

  private restore(position: GalleryPosition): void {
    // Wait for the cards to render and the router's scroll-to-top to finish.
    this.frame = requestAnimationFrame(() => {
      this.frame = requestAnimationFrame(() => {
        const node = this.cards().find((card) => card.dataset['galleryItem'] === position.item);
        const focus = node?.matches('a') ? node : node?.querySelector('h2 a');
        if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
        window.scrollTo(
          0,
          node && position.offset !== undefined
            ? window.scrollY + node.getBoundingClientRect().top - position.offset
            : position.scroll
        );
      });
    });
  }

  /** The filters and order as the lists take them. */
  private filter(): GalleryQuery {
    return {
      packages: this.selectedPackages(),
      hasDataFiles: this.dataOnly() ? true : null,
      following: this.followingOnly(),
      q: this.searched(),
      sort: this.sort(),
    };
  }

  /** Searches once typing pauses (300 ms). */
  search(text: string): void {
    this.query.set(text);
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.searchNow(), 300);
  }

  /** Searches for what the box says now (Enter, or the pause after typing). */
  searchNow(): void {
    clearTimeout(this.searchTimer);
    const text = this.query().trim();
    if (text === this.searched()) return;
    this.searched.set(text);
    this.keepInAddress();
    void this.reload();
  }

  setSort(value: string): void {
    const sort = sortFrom(value);
    if (sort === this.sort()) return;
    this.sort.set(sort);
    this.keepInAddress();
    void this.reload();
  }

  /** The search and the order in the page's address, so it can be shared, reloaded and gone back to. */
  private keepInAddress(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        q: this.searched() || null,
        packages: this.selectedPackages().join(',') || null,
        hasDataFiles: this.dataOnly() || null,
        following: this.followingOnly() || null,
        sort: this.sort() === 'newest' ? null : this.sort(),
      },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** The list from the top with the filters as they are now, or as far as it was open before. */
  async reload(position?: GalleryPosition): Promise<void> {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    const loaded = await this.list.load({ pages: position?.pages ?? 1 });
    if (loaded && position) this.restore(position);
  }

  isSelected(pkg: SupportedPackage): boolean {
    return this.selectedPackages().includes(pkg);
  }

  togglePackage(pkg: SupportedPackage): void {
    this.selectedPackages.update((selected) =>
      selected.includes(pkg)
        ? selected.filter((p) => p !== pkg)
        : SUPPORTED_PACKAGES.filter((p) => p === pkg || selected.includes(p))
    );
    this.keepInAddress();
    void this.reload();
  }

  toggleData(): void {
    this.dataOnly.update((on) => !on);
    this.keepInAddress();
    void this.reload();
  }

  toggleFollowing(): void {
    this.following.update((on) => !on);
    this.keepInAddress();
    void this.reload();
  }

  clearFilters(): void {
    this.selectedPackages.set([]);
    this.dataOnly.set(false);
    this.following.set(false);
    clearTimeout(this.searchTimer);
    this.query.set('');
    this.searched.set('');
    this.keepInAddress();
    void this.reload();
  }

  label(pkg: SupportedPackage): string {
    return packageLabel(pkg);
  }

  async fork(sim: SimulationSummary): Promise<void> {
    if (this.forkingId() !== null) return;
    this.forkingId.set(sim.id);
    try {
      await this.forks.fork({ id: sim.id, isPublic: sim.isPublic });
    } finally {
      this.forkingId.set(null);
    }
  }

  workspaceTabLabel(): string {
    const current = this.workspaces.current();
    return current ? current.name : 'My workspace';
  }

  async switchTab(tab: 'public' | 'mine'): Promise<void> {
    if (tab === 'public') {
      await this.router.navigate(['/simulations']);
      return;
    }
    await this.workspaces.ensureLoaded();
    const slug = this.workspaces.current()?.slug ?? this.workspaces.homeSlug();
    if (slug) {
      await this.router.navigate(['/w', slug, 'simulations']);
    }
  }

  openCreateModal(): void {
    if (!this.auth.isAuthenticated()) {
      void this.auth.login();
      return;
    }
    this.createSlug = this.workspaces.current()?.slug ?? null;
    if (!this.createSlug) return;
    this.createError.set(null);
    this.showCreateModal.set(true);
  }

  closeCreateModal(): void {
    this.createSlug = null;
    this.showCreateModal.set(false);
  }

  async onCreate({ prompt, ...simulation }: NewSimulation): Promise<void> {
    const slug = this.workspaces.current()?.slug;
    if (this.creating() || !slug || this.createSlug !== slug) return;
    this.creating.set(true);
    this.createError.set(null);
    try {
      const id = await this.creator.create(slug, simulation);
      if (this.destroyRef.destroyed || this.workspaces.current()?.slug !== slug) return;
      // Without its dialog, it only joins the list.
      if (this.createSlug !== slug) return void this.reload();
      this.closeCreateModal();
      if (prompt) this.aiState.openWith(id, prompt);
      void this.router.navigate(['/w', slug, 'simulations', id]);
    } catch (error) {
      this.createError.set(errorMessage(error));
    } finally {
      this.creating.set(false);
    }
  }

  /** Members who can edit open the editor; everyone else the read-only page. */
  linkTo(id: string): string[] {
    const slug = this.workspaces.current()?.slug;
    return this.inWorkspace && this.workspaces.canEdit() && slug
      ? ['/w', slug, 'simulations', id]
      : ['/simulations', id];
  }
}

/** A `sort` value as the lists take it; anything else is newest first. */
function sortFrom(value: string | null | undefined): GallerySort {
  return value === 'updated' || value === 'forks' ? value : 'newest';
}
