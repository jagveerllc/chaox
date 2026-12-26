import {
  Component,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { LoadErrorComponent } from '@jagveerllc/platform/ui';

import { ApiService } from '@/core/services/api.service';
import type { SimulationDetail, SimulationVersionDetail } from '@/api/types';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { LivePlayerComponent } from '@/features/simulations/live-player.component';
import { SimulationThumbnailComponent } from '@/features/simulations/simulation-thumbnail.component';
import {
  isPresetKey,
  presetLink,
  readPreset,
  requestedVersion,
  pinnedQuery,
} from '@/features/simulations/param-link';

/** Why a simulation can't be shown here. */
type Refusal = 'missing' | 'private' | 'empty' | 'no-version';

/**
 * The embed page (`/embed/:id`): a public simulation's latest published version in the browser player, for an
 * `<iframe>` on another site (nginx lets any site frame `/embed/` and nothing else). It shows the simulation's name,
 * a poster until Run (so a page that embeds it loads no Python until asked), then the live player with its
 * parameters, and a link to the simulation's page. A link's `?p.<name>=...&seed=` presets the player as on that
 * page.
 *
 * Nothing here writes: it reads the simulation, its version and its data files, never saves a run, and offers no
 * fork, edit or sign-in. A private simulation isn't shown, even to a member signed in on this origin.
 */
@Component({
  selector: 'app-embed-page',
  host: { class: 'flex h-dvh flex-col bg-surface' },
  providers: [DataFilesStore],
  imports: [LivePlayerComponent, SimulationThumbnailComponent, LoadErrorComponent],
  template: `
    <header class="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
      <!-- The page's heading: the simulation's name, which opens its page. -->
      <h1 class="min-w-0 flex-1 truncate text-sm">
        @if (simulation(); as sim) {
          <a
            class="font-medium text-fg hover:underline"
            [href]="pageLink()"
            target="_blank"
            rel="noopener"
            data-testid="embed-title"
            >{{ sim.name }}</a
          >
        } @else {
          <span class="text-fg-3">{{ refusal() || failure() ? 'Simulation' : 'Loading…' }}</span>
        }
      </h1>
      @if (version()) {
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-testid="embed-run"
          [disabled]="!runReady()"
          (click)="toggleRun()"
        >
          @if (isRunning()) {
            <svg fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
              <rect x="5" y="4" width="3.5" height="12" rx="1" />
              <rect x="11.5" y="4" width="3.5" height="12" rx="1" />
            </svg>
            Pause
          } @else {
            <svg fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
              <path
                d="M6.3 2.84A1.5 1.5 0 004 4.11v11.78a1.5 1.5 0 002.3 1.27l9.344-5.891a1.5 1.5 0 000-2.538L6.3 2.841z"
              />
            </svg>
            Run
          }
        </button>
      }
      <a
        class="btn btn-ghost btn-sm"
        [href]="pageLink()"
        target="_blank"
        rel="noopener"
        data-testid="embed-open"
        title="Open this simulation in a new tab"
      >
        Open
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
            d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"
          />
        </svg>
      </a>
    </header>

    <main class="flex min-h-0 flex-1 flex-col">
      @if (failure(); as detail) {
        <app-load-error
          class="m-4 block"
          data-testid="embed-failed"
          message="The simulation couldn't be loaded."
          [detail]="detail"
          (retry)="load(id())"
        />
      } @else if (refusal(); as why) {
        <div class="empty-state flex-1" data-testid="embed-refused">
          <p class="empty-title">
            @switch (why) {
              @case ('private') {
                This simulation isn't public
              }
              @case ('no-version') {
                This version isn't available
              }
              @case ('empty') {
                This simulation has no code yet
              }
              @default {
                Simulation not found
              }
            }
          </p>
          <p class="empty-text">
            @if (why === 'no-version') {
              Open the simulation to see its other versions.
            } @else {
              Only public simulations can be embedded.
            }
          </p>
        </div>
      } @else if (!version()) {
        <div class="flex flex-1 items-center justify-center" role="status">
          <div class="spinner text-accent-fg" aria-hidden="true"></div>
          <span class="sr-only">Loading</span>
        </div>
      } @else if (live()) {
        <app-live-player
          class="min-h-0 flex-1"
          [source]="version()!.sourceCode"
          [autoPlay]="true"
          [preset]="preset()"
          [publishedVersion]="version()!.versionNumber"
          [linkTo]="'/simulations/' + id()"
          [data]="dataFiles"
        />
      } @else {
        <button
          type="button"
          class="poster group relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden"
          data-testid="embed-poster"
          (click)="runLive()"
        >
          @if (simulation(); as sim) {
            <span class="absolute inset-0 opacity-60" aria-hidden="true">
              <app-simulation-thumbnail class="size-full" [simulation]="sim" />
            </span>
          }
          <span
            class="relative flex size-16 items-center justify-center rounded-full bg-accent text-on-accent shadow-lg transition-transform group-hover:scale-105"
            aria-hidden="true"
          >
            <svg class="ml-1 size-7" fill="currentColor" viewBox="0 0 20 20">
              <path
                d="M6.3 2.84A1.5 1.5 0 004 4.11v11.78a1.5 1.5 0 002.3 1.27l9.344-5.891a1.5 1.5 0 000-2.538L6.3 2.841z"
              />
            </svg>
          </span>
          <span class="relative mt-4 rounded bg-surface/90 px-3 py-1.5 text-sm text-fg">
            Run simulation
          </span>
          <span
            class="relative mt-2 max-w-md rounded bg-surface/90 px-3 py-1 text-center text-xs text-fg-3"
          >
            @if (simulation()?.description; as text) {
              {{ text }} ·
            }
            Runs in your browser; Python loads first, about 10 MB the first time.
          </span>
        </button>
      }
    </main>
  `,
  styles: `
    .poster:focus-visible {
      outline: 2px solid var(--color-accent-fg);
      outline-offset: -2px;
    }
  `,
})
export class EmbedPageComponent implements OnDestroy {
  readonly id = input.required<string>();

  private readonly api = inject(ApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly title = inject(Title);
  /** The version's data files, which its browser runs get (read only). */
  readonly dataFiles = inject(DataFilesStore);

  private readonly livePlayer = viewChild(LivePlayerComponent);

  readonly simulation = signal<SimulationDetail | null>(null);
  readonly version = signal<SimulationVersionDetail | null>(null);
  readonly refusal = signal<Refusal | null>(null);
  /** Why it couldn't be loaded, when trying again may help. */
  readonly failure = signal<string | null>(null);
  /** Run was chosen: the live player replaces the poster. */
  readonly live = signal(false);
  private generation = 0;

  /** The link's values, checked against the version's parameters. */
  readonly preset = computed(() => {
    const version = this.version();
    if (!version) return null;
    return readPreset(this.route.snapshot.queryParamMap, version.paramsSchema ?? null);
  });

  readonly isRunning = computed(() => this.livePlayer()?.isRunning() ?? false);
  readonly runReady = computed(() => {
    if (!this.live()) return true;
    const phase = this.livePlayer()?.phase();
    return !!phase && phase !== 'starting';
  });

  /**
   * The simulation's page, in a new tab: with the values the player runs (once it has run), else the link's own.
   * Absolute, because the page that frames this one decides nothing about where it goes.
   */
  readonly pageLink = computed(() => {
    const base = `${window.location.origin}/simulations/${encodeURIComponent(this.id())}`;
    const query = this.livePlayer()?.valuesQuery() ?? this.linkQuery();
    const pinned = this.route.snapshot.queryParamMap.has('version')
      ? (this.version()?.versionNumber ?? null)
      : null;
    return presetLink(base, pinnedQuery(query, pinned));
  });

  constructor() {
    effect(() => {
      const id = this.id();
      untracked(() => void this.load(id));
    });
    effect(() => {
      const sim = this.simulation();
      const version = this.version();
      if (sim && version) this.dataFiles.bind(sim.id, version.versionNumber);
    });
  }

  ngOnDestroy(): void {
    this.generation++;
  }

  runLive(): void {
    this.live.set(true);
  }

  toggleRun(): void {
    if (!this.live()) {
      this.runLive();
      return;
    }
    const player = this.livePlayer();
    if (!player || !this.runReady()) return;
    if (player.isRunning()) player.pause();
    else player.run();
  }

  /** The run settings in this page’s link, as a query. */
  private linkQuery(): string {
    const query = new URLSearchParams();
    const params = this.route.snapshot.queryParamMap;
    for (const key of params.keys) {
      if (!isPresetKey(key)) continue;
      for (const value of params.getAll(key)) query.append(key, value);
    }
    return query.toString();
  }

  async load(id: string): Promise<void> {
    const generation = ++this.generation;
    this.simulation.set(null);
    this.version.set(null);
    this.refusal.set(null);
    this.failure.set(null);
    this.live.set(false);
    try {
      const sim = await firstValueFrom(this.api.getSimulation(id));
      if (generation !== this.generation) return;
      if (!sim.isPublic) {
        this.refusal.set('private');
        return;
      }
      this.simulation.set(sim);
      this.title.setTitle(sim.name);
      const published = sim.versions
        .filter((v) => v.isPublished)
        .sort((a, b) => b.versionNumber - a.versionNumber);
      const requested = requestedVersion(this.route.snapshot.queryParamMap.get('version'));
      const chosen =
        requested === null ? published[0] : published.find((v) => v.versionNumber === requested);
      if (!chosen) {
        this.refusal.set(requested === null ? 'empty' : 'no-version');
        return;
      }
      const version = await firstValueFrom(this.api.getSimulationVersion(id, chosen.id));
      if (generation !== this.generation) return;
      if (!version.sourceCode.trim()) {
        this.refusal.set('empty');
        return;
      }
      this.version.set(version);
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof HttpErrorResponse && (error.status === 404 || error.status === 403)) {
        this.refusal.set('missing');
      } else {
        this.failure.set(errorMessage(error));
      }
    }
  }
}
