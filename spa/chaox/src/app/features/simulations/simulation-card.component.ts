import { Component, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { ProfileName } from '@jagveerllc/platform/profiles';
import type { SimulationSummary, SupportedPackage } from '@/api/types';
import { APP_CONFIG } from '@/core/settings';
import { SimulationThumbnailComponent } from './simulation-thumbnail.component';

/** How cards and the gallery's filters name the supported packages. */
const PACKAGE_LABELS: Record<SupportedPackage, string> = {
  numpy: 'NumPy',
  scipy: 'SciPy',
  pandas: 'pandas',
  networkx: 'NetworkX',
  simpy: 'SimPy',
  mesa: 'Mesa',
};

export function packageLabel(pkg: SupportedPackage): string {
  return PACKAGE_LABELS[pkg] ?? pkg;
}

/** What a card shows: a gallery or workspace summary. */
export type SimulationCardData = Pick<
  SimulationSummary,
  | 'id'
  | 'name'
  | 'createdAtUtc'
  | 'versionCount'
  | 'publishedVersionCount'
  | 'isPublic'
  | 'packages'
  | 'hasDataFiles'
  | 'thumbnail'
  | 'description'
  | 'forkCount'
  | 'author'
  | 'hidden'
>;

/**
 * A simulation's card, the same in the gallery and a workspace's list: its thumbnail (one frame of a
 * run, or a placeholder), its name and description, the packages it imports and whether it has data files, its
 * published versions, forks and date. Optionally who it is by (the gallery), its visibility (a workspace's list), and
 * Fork and Connect an assistant (public simulations). Its title is an `h2` or an `h3`, to sit under the page's headings.
 */
@Component({
  selector: 'article[app-simulation-card]',
  imports: [ProfileName, RouterLink, SimulationThumbnailComponent, RegionDatePipe],
  host: { class: 'card-flush card-interactive group flex flex-col' },
  template: `
    <a
      [routerLink]="link()"
      class="block aspect-[16/10] border-b border-line"
      tabindex="-1"
      aria-hidden="true"
    >
      <app-simulation-thumbnail class="size-full" [simulation]="simulation()" />
    </a>
    <div class="flex flex-1 flex-col p-4">
      <div class="mb-1.5 flex items-start justify-between gap-3">
        @if (headingLevel() === 2) {
          <h2 class="card-title truncate">
            <a [routerLink]="link()" class="hover:underline">{{ simulation().name }}</a>
          </h2>
        } @else {
          <h3 class="card-title truncate">
            <a [routerLink]="link()" class="hover:underline">{{ simulation().name }}</a>
          </h3>
        }
        @if (showVisibility()) {
          @if (simulation().hidden) {
            <span class="badge badge-warning">Hidden by a moderator</span>
          } @else {
            <span class="badge" [class.badge-accent]="published() > 0 && simulation().isPublic">{{
              published() === 0 ? 'Draft' : simulation().isPublic ? 'Public' : 'Private'
            }}</span>
          }
        }
      </div>
      @if (showAuthor() && simulation().author; as author) {
        <app-profile-name class="mb-2" [profile]="author" data-testid="card-author" />
      }
      @if (simulation().description; as description) {
        <p class="mb-2 line-clamp-2 text-sm text-fg-2" data-testid="card-description">
          {{ description }}
        </p>
      }
      @if ((simulation().packages?.length ?? 0) > 0 || simulation().hasDataFiles) {
        <div class="mb-2 flex flex-wrap gap-1.5" data-testid="card-tags">
          @for (pkg of simulation().packages ?? []; track pkg) {
            <span class="badge">{{ label(pkg) }}</span>
          }
          @if (simulation().hasDataFiles) {
            <span class="badge badge-info" data-testid="card-data">Data files</span>
          }
        </div>
      }
      <p class="text-xs text-fg-3" data-testid="card-meta">
        {{ published() }} published {{ published() === 1 ? 'version' : 'versions' }}
        @if (forks() > 0) {
          · {{ forks() }} {{ forks() === 1 ? 'fork' : 'forks' }}
        }
        · {{ simulation().createdAtUtc | regionDate }}
      </p>
      @if (showActions()) {
        <div class="mt-auto flex flex-wrap gap-1.5 pt-3">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-testid="card-fork"
            [disabled]="forkDisabled()"
            [title]="'Copy ' + simulation().name + ' into your workspace'"
            (click)="fork.emit()"
          >
            @if (forking()) {
              <span class="spinner spinner-sm"></span>
            } @else {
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
                  d="M7.5 3.75v4.5m0 0a2.25 2.25 0 100 4.5 2.25 2.25 0 000-4.5zm0 4.5v7.5m9-12v1.5a3 3 0 01-3 3h-3m6-4.5a2.25 2.25 0 100-4.5 2.25 2.25 0 000 4.5zM7.5 15.75a2.25 2.25 0 100 4.5 2.25 2.25 0 000-4.5z"
                />
              </svg>
            }
            Fork
          </button>
          @if (canConnect) {
            <a
              class="btn btn-ghost btn-sm"
              data-testid="card-connect"
              [routerLink]="['/connect']"
              [queryParams]="{ simulation: simulation().id }"
              [title]="'Let an AI agent run ' + simulation().name + ' through MCP'"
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
                  d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244"
                />
              </svg>
              Connect an assistant
            </a>
          }
        </div>
      }
    </div>
  `,
})
export class SimulationCardComponent {
  private readonly features = inject(APP_CONFIG).customization.features;
  readonly canConnect = this.features['connectors'] !== false && this.features['mcp'] !== false;
  readonly simulation = input.required<SimulationCardData>();
  /** Where the card leads. */
  readonly link = input.required<string[]>();
  /** Draft, Public, Private or hidden by a moderator, for a workspace's own list. */
  readonly showVisibility = input(false);
  /** Who it is by, with a link to their profile (the gallery, where cards are by many people). */
  readonly showAuthor = input(false);
  /** 2 right under the page's title, 3 under a section's. */
  readonly headingLevel = input<2 | 3>(3);
  /** Fork and Connect an assistant. */
  readonly showActions = input(false);
  /** This card's simulation is being forked. */
  readonly forking = input(false);
  /** Another fork is going on. */
  readonly forkDisabled = input(false);
  readonly fork = output<void>();

  label(pkg: SupportedPackage): string {
    return packageLabel(pkg);
  }

  forks(): number {
    return this.simulation().forkCount ?? 0;
  }

  published(): number {
    return this.simulation().publishedVersionCount;
  }
}
