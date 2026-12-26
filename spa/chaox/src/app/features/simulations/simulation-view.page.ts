import { GalleryHistory } from '@/features/simulations/gallery-history';
import {
  Component,
  OnDestroy,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { APP_CONFIG } from '@/core/settings';
import { PageTitle } from '@jagveerllc/platform/shell';
import { SimulationStore } from '@/core/stores';
import { CodeEditorComponent } from '@/shared/components';
import type { LineMarker } from '@/shared/components/code-editor/code-editor.component';
import { ApiService } from '@/core/services/api.service';
import { HiddenNotice, ReportButton } from '@jagveerllc/platform/accounts';
import { AuthService } from '@jagveerllc/platform/auth';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { ProfileName } from '@jagveerllc/platform/profiles';
import {
  LoadErrorComponent,
  TabDirective,
  TabListDirective,
  ToastService,
} from '@jagveerllc/platform/ui';
import type { Run, SimulationError } from '@/api/types';
import { ForkService } from './fork';
import { LivePlayerComponent } from './live-player.component';
import { isActiveRun, runStatusLabel } from './runs';
import { RunsPanelComponent } from './runs-panel.component';
import { ReplayDialogComponent } from './replay-dialog.component';
import { RunPromptComponent, prefersLowData } from './run-prompt.component';
import { RunReplayComponent } from './run-replay.component';
import { CommentsComponent, draftCommentsAsked } from '@/features/comments/comments.component';
import { SweepDialogComponent } from '@/features/sweeps/sweep-dialog.component';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { GuideComponent } from '@/features/guide/guide.component';
import { isGuide } from '@/features/guide/guide-parts';
import {
  hasPreset,
  isPresetKey,
  PARAM_PREFIX,
  readPreset,
  requestedVersion,
  pinnedQuery,
  presetQuery,
} from './param-link';
import { embedSnippet } from '@/features/embed/embed-snippet';
import { CopyFallbackComponent } from '@/features/simulations/copy-fallback.component';
import { FilesPanelComponent } from '@/features/data-files/files-panel.component';
import { GitHubSourceComponent } from '@/features/github/github-source.component';
import { SimulationMissingComponent } from './simulation-missing.component';
import { VersionDialogComponent, newestFirst } from '@/features/versions';

type Tab = 'guide' | 'player' | 'runs' | 'files' | 'comments' | 'info';

/**
 * Simulation view page (`/simulations/:id`), read-only: public simulations for anyone, and any simulation for
 * the members of its workspace (Viewers land here). It runs the latest published version in the player page
 * (in the browser, sandboxed), lists the runs the caller may see and replays them; `?run=<id>` opens one
 * (the link Copy link gives). Members who can edit get a link to the editor. Forking a public simulation copies
 * it into the current workspace (or the personal one for a Viewer there); a private one can only be copied
 * within its own workspace, by its Members, Admins and Owners. The Files tab lists the shown version's data files
 * (read-only), which its browser runs get. Under its title: its description, who it is by (linking to their
 * profile), what it was forked from (when the reader may open that) and how many forks it has. Where Python waits
 * to be asked for (phones, Save-Data), the player shows the thumbnail and the description behind Run. A simulation
 * whose readme shows a run or a sweep is a guide: the page opens on it, and the player waits until it is shown.
 */
@Component({
  selector: 'app-simulation-view-page',
  host: { class: 'flex min-h-0 flex-1 flex-col' },
  providers: [DataFilesStore, SimulationStore],
  imports: [
    CommentsComponent,
    CopyFallbackComponent,
    RouterLink,
    CodeEditorComponent,
    GuideComponent,
    HiddenNotice,
    LivePlayerComponent,
    ProfileName,
    ReportButton,
    RunsPanelComponent,
    ReplayDialogComponent,
    RunPromptComponent,
    RunReplayComponent,
    SweepDialogComponent,
    FilesPanelComponent,
    GitHubSourceComponent,
    SimulationMissingComponent,
    VersionDialogComponent,
    TabListDirective,
    TabDirective,
    LoadErrorComponent,
    RegionDatePipe,
  ],
  template: `
    @if (simulationStore.missing(); as missing) {
      <app-simulation-missing
        [notFound]="missing === 'not-found'"
        [error]="simulationStore.detailError()"
        (retry)="loadSimulationView(id())"
      />
    }
    <div class="flex min-h-0 flex-1 flex-col" [class.hidden]="simulationStore.missing()">
      <header
        [class.hidden]="compactPlayer()"
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2.5 max-sm:gap-y-1 max-sm:px-2.5 max-sm:py-1.5"
      >
        <div class="flex min-w-full flex-1 flex-col sm:min-w-56">
          <div class="flex min-w-0 items-center gap-1.5 text-sm">
            <nav class="shrink-0" aria-label="Breadcrumb">
              <a
                [routerLink]="gallery.source()?.url ?? '/simulations'"
                class="inline-flex min-h-6 items-center text-fg-3 transition-colors hover:text-fg"
              >
                {{ gallery.source()?.workspaceId ? 'Simulations' : 'Explore' }}</a
              >
            </nav>
            <span class="text-fg-4" aria-hidden="true">/</span>
            <h1 class="truncate text-sm font-medium text-fg" data-testid="simulation-title">
              {{ simulationStore.currentSimulation()?.name ?? 'Loading…' }}
            </h1>
            @if (simulationStore.currentSimulation(); as sim) {
              <span class="badge shrink-0" [class.badge-accent]="publicRelease()">{{
                sim.hidden
                  ? 'Hidden'
                  : publicRelease()
                    ? 'Public'
                    : sim.isPublic
                      ? 'Unpublished'
                      : 'Private'
              }}</span>
            }
          </div>
          @if (simulationStore.currentSimulation(); as sim) {
            @if (sim.description && rightTab() !== 'info') {
              <p
                class="hidden truncate text-xs text-fg-2 sm:block"
                data-testid="simulation-description"
                [title]="sim.description"
              >
                {{ sim.description }}
              </p>
            }
            @if (sim.author || sim.forkedFrom || (sim.forkCount ?? 0) > 0) {
              <div
                class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-3"
                data-testid="simulation-byline"
              >
                @if (sim.author; as author) {
                  <app-profile-name [profile]="author" />
                }
                @if (sim.forkedFrom; as source) {
                  <span class="min-w-0 truncate"
                    >forked from
                    <a
                      [routerLink]="['/simulations', source.id]"
                      class="text-fg-2 hover:underline"
                      data-testid="forked-from"
                      >{{ source.name }}</a
                    ></span
                  >
                }
                @if ((sim.forkCount ?? 0) > 0) {
                  <span>{{ sim.forkCount }} {{ sim.forkCount === 1 ? 'fork' : 'forks' }}</span>
                }
              </div>
            }
          }
        </div>
        <div class="flex flex-wrap items-center gap-1.5 max-sm:w-full max-sm:gap-1">
          @if (simulationStore.currentSimulation(); as sim) {
            @if (sim.canEdit && sim.workspaceSlug) {
              <a
                [routerLink]="['/w', sim.workspaceSlug, 'simulations', sim.id]"
                class="btn btn-secondary btn-sm"
                data-testid="open-editor"
                >Edit</a
              >
            }
          }
          <button
            type="button"
            [disabled]="!versionReady()"
            (click)="copyLink()"
            class="btn btn-ghost btn-sm btn-icon sm:w-auto sm:px-3"
            [title]="
              publicRelease() ? 'Copy public simulation link' : 'Copy workspace simulation link'
            "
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
            <span class="sr-only sm:not-sr-only"
              >Copy
              <span class="sr-only">{{ publicRelease() ? 'public' : 'workspace' }} </span>simulation
              link</span
            >
          </button>
          @if (publicRelease() && versionReady()) {
            <button
              type="button"
              (click)="copyEmbed()"
              class="btn btn-ghost btn-sm btn-icon sm:w-auto sm:px-3"
              title="Copy the HTML that embeds this simulation on another site"
              aria-label="Embed"
              data-testid="copy-embed"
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
                  d="M17.25 6.75L22.5 12l-5.25 5.25m-10.5 0L1.5 12l5.25-5.25m7.5-3l-4.5 16.5"
                />
              </svg>
              <span class="hidden sm:inline">Embed</span>
            </button>
          }
          <button
            type="button"
            (click)="fork()"
            [disabled]="forking() || !canFork()"
            data-testid="fork"
            class="btn btn-secondary btn-sm max-sm:px-2"
            [title]="forkTitle()"
          >
            @if (forking()) {
              <span class="spinner spinner-sm"></span>
              Copying…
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
                  d="M15.75 17.25v3.375c0 .621-.504 1.125-1.125 1.125h-9.75a1.125 1.125 0 01-1.125-1.125V7.875c0-.621.504-1.125 1.125-1.125H6.75a9.06 9.06 0 011.5.124m7.5 10.376h3.375c.621 0 1.125-.504 1.125-1.125V11.25c0-4.46-3.243-8.161-7.5-8.876a9.06 9.06 0 00-1.5-.124H9.375c-.621 0-1.125.504-1.125 1.125v3.5m7.5 10.375H9.375a1.125 1.125 0 01-1.125-1.125v-9.25m12 6.625v-1.875a3.375 3.375 0 00-3.375-3.375h-1.5a1.125 1.125 0 01-1.125-1.125v-1.5a3.375 3.375 0 00-3.375-3.375H9.75"
                />
              </svg>
              Fork
            }
          </button>
          <button
            type="button"
            (click)="toggleRun()"
            [disabled]="!runReady()"
            class="btn btn-primary btn-sm max-sm:ml-auto max-sm:px-2.5"
            data-testid="run"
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
        </div>
        <app-copy-fallback [scope]="id()" />
        @if (simulationStore.currentSimulation()?.hidden) {
          <app-hidden-notice class="basis-full">
            Only your workspace can open this simulation, and its links don't work.
          </app-hidden-notice>
        }
      </header>

      <div
        class="flex shrink-0 gap-1 overflow-x-auto border-b border-line px-2 max-sm:gap-0 max-sm:px-1 max-sm:[&>.tab]:flex-auto max-sm:[&>.tab]:justify-center max-sm:[&>.tab]:px-1 max-sm:[&>.tab]:text-[13px] lg:hidden"
        appTabList
        aria-label="Panels"
        [class.hidden]="compactPlayer()"
      >
        <button
          type="button"
          class="tab"
          [class.tab-active]="mobileCode()"
          [appTab]="mobileCode()"
          (click)="mobileCode.set(true)"
        >
          Code
        </button>
        @for (tab of tabs(); track tab.id) {
          <button
            type="button"
            class="tab"
            [class.tab-active]="!mobileCode() && rightTab() === tab.id"
            [appTab]="!mobileCode() && rightTab() === tab.id"
            (click)="selectTab(tab.id)"
          >
            {{ tab.label }}
          </button>
        }
      </div>

      <div class="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        <div
          class="flex min-h-0 min-w-0 flex-1 flex-col"
          [class.hidden]="!mobileCode()"
          [class.lg:flex]="showCode()"
        >
          @if (simulationStore.detailLoading() && !simulationStore.currentSimulation()) {
            <div class="flex flex-1 items-center justify-center">
              <div role="status">
                <div class="spinner text-accent-fg" aria-hidden="true"></div>
                <span class="sr-only">Loading…</span>
              </div>
            </div>
          } @else {
            <app-code-editor
              class="min-h-0 flex-1"
              [code]="viewSource()"
              label="Simulation code"
              [readonly]="true"
              [markers]="markers()"
            />
          }
        </div>

        <div
          class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface lg:border-l lg:border-line"
          [style.maxWidth]="showCode() ? '46rem' : null"
          [class.hidden]="mobileCode()"
          [class.lg:flex]="true"
        >
          <div class="hidden shrink-0 gap-1 border-b border-line px-2 lg:flex">
            <div
              class="flex min-w-0 flex-1 gap-1 overflow-x-auto"
              appTabList
              aria-label="Simulation"
            >
              @for (tab of tabs(); track tab.id) {
                <button
                  type="button"
                  class="tab"
                  [class.tab-active]="rightTab() === tab.id"
                  [appTab]="rightTab() === tab.id"
                  (click)="selectTab(tab.id)"
                >
                  {{ tab.label }}
                </button>
              }
            </div>
            @if (publishedVersion(); as n) {
              <span class="badge ml-auto self-center">v{{ n }}</span>
            }
            <button
              type="button"
              class="btn btn-sm btn-ghost my-1"
              data-testid="toggle-python"
              [attr.aria-pressed]="showCode()"
              (click)="showCode.set(!showCode())"
            >
              {{ showCode() ? 'Hide Python' : 'View Python' }}
            </button>
          </div>

          @if (rightTab() === 'guide') {
            <!-- It scrolls and may have nothing to focus: a tab stop, so keyboards can scroll it too. -->
            <div
              class="min-h-0 flex-1 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-fg"
              tabindex="0"
              role="region"
              aria-label="Guide"
              data-testid="guide"
            >
              @if (simulationStore.currentSimulation(); as sim) {
                <app-guide
                  class="mx-auto max-w-3xl px-4 py-6 text-fg-2 sm:py-10"
                  [text]="sim.readme ?? ''"
                  [headingLevel]="2"
                />
              }
            </div>
          }

          <div class="flex min-h-0 flex-1 flex-col" [class.hidden]="rightTab() !== 'player'">
            @if (versionUnavailable()) {
              <div class="empty-state flex-1" role="alert">
                <h2 class="empty-title">This version isn't available</h2>
                <a
                  [routerLink]="gallery.source()?.url ?? '/simulations'"
                  class="btn btn-secondary mt-4"
                  >Back to {{ gallery.source()?.workspaceId ? 'simulations' : 'Explore' }}</a
                >
              </div>
            } @else if (simulationStore.detailError(); as detail) {
              <app-load-error
                class="m-4 block"
                message="This version couldn't be loaded."
                [detail]="detail"
                (retry)="loadSimulationView(id())"
              />
            } @else {
              @switch (playerMode()) {
                @case ('deciding') {
                  <div class="flex flex-1 items-center justify-center" role="status">
                    <div class="spinner text-accent-fg" aria-hidden="true"></div>
                    <span class="sr-only">Loading</span>
                  </div>
                }
                @case ('replay') {
                  @if (savedRun(); as run) {
                    <div
                      class="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2.5 text-sm max-sm:px-2.5 max-sm:py-1.5 max-sm:text-xs"
                      data-testid="saved-run-banner"
                    >
                      <p class="min-w-0 flex-1 text-balance text-fg-2">
                        Recorded {{ run.createdAtUtc | regionDate: 'dateTime' }}
                      </p>
                      <button type="button" class="btn btn-secondary btn-sm" (click)="runLive()">
                        Run it yourself
                      </button>
                    </div>
                    <!-- Scrolls when the replay is taller than the panel: a tab stop, so keyboards can scroll it too. -->
                    <div
                      class="min-h-0 flex-1 overflow-y-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-fg"
                      tabindex="0"
                      role="region"
                      aria-label="Player panel"
                    >
                      <app-run-replay [run]="run" [paramsSchema]="replaySchema()" />
                    </div>
                  }
                }
                @case ('ask') {
                  @if (simulationStore.currentSimulation(); as sim) {
                    <app-run-prompt [simulation]="sim" (run)="runLive()" />
                  }
                }
                @case ('live') {
                  <app-live-player
                    class="min-h-0 flex-1"
                    [source]="viewSource()"
                    [autoPlay]="true"
                    [followSource]="true"
                    [preset]="preset()"
                    [publishedVersion]="pinnedVersion()"
                    [linkTo]="'/simulations/' + id()"
                    [data]="dataFiles"
                    (goToLine)="goToLine($event)"
                    (failureChange)="liveFailure.set($event)"
                  >
                    @if (shortLandscape()) {
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm"
                        [attr.aria-expanded]="!compactPlayer()"
                        (click)="showPanels.set(!showPanels())"
                        data-testid="toggle-panels"
                      >
                        {{ compactPlayer() ? 'Panels' : 'Hide panels' }}
                      </button>
                      @if (compactPlayer()) {
                        <button
                          type="button"
                          class="btn btn-primary btn-sm"
                          (click)="toggleRun()"
                          [disabled]="!runReady()"
                        >
                          {{ isRunning() ? 'Pause' : 'Run' }}
                        </button>
                      }
                    }
                  </app-live-player>
                  @if (savedRun(); as run) {
                    <p class="shrink-0 border-t border-line px-4 py-2 text-xs text-fg-3">
                      <button type="button" class="link" (click)="playerMode.set('replay')">
                        Back to the saved run
                      </button>
                    </p>
                  }
                }
              }
            }
          </div>

          @if (runsEnabled) {
            <div class="min-h-0 flex-1 overflow-y-auto p-4" [class.hidden]="rightTab() !== 'runs'">
              @if (linkedNotice()) {
                <p role="status" class="notice mb-3" data-testid="linked-status">
                  {{ linkedNotice() }}
                </p>
              }
              <app-runs-panel
                [simulation]="simulationStore.currentSimulation()"
                [following]="following()"
                (followed)="showLinkedRun($event)"
                (followMissing)="missingRun()"
                [simulationId]="id()"
                [versionNumbers]="versionNumbers()"
                emptyText="No saved runs yet."
                (replay)="replaying.set($event)"
                (goToLine)="goToLine($event)"
                (loaded)="latestRuns.set($event)"
              />
            </div>
          }

          @if (dataFiles.enabled && rightTab() === 'files') {
            <div class="min-h-0 flex-1 overflow-y-auto p-4">
              <app-files-panel [isPublic]="publicRelease()" />
            </div>
          }

          @if (rightTab() === 'comments') {
            <div class="min-h-0 flex-1 overflow-y-auto p-4">
              <app-comments
                class="max-w-3xl"
                kind="draft"
                [itemId]="id()"
                [className]="simulationStore.currentSimulation()?.class ?? null"
              />
            </div>
          }

          @if (rightTab() === 'info') {
            <div class="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
              @if (simulationStore.currentSimulation(); as sim) {
                @if (sim.readme && !guide()) {
                  <section>
                    <h2 class="eyebrow mb-2">Readme</h2>
                    <app-guide
                      class="card text-sm text-fg-2"
                      [text]="sim.readme"
                      [headingLevel]="3"
                    />
                  </section>
                }
                <section>
                  <h2 class="eyebrow mb-2">Details</h2>
                  <dl
                    class="card grid grid-cols-[7.5rem_minmax(0,1fr)] gap-y-2 text-sm wrap-anywhere max-sm:grid-cols-[6rem_minmax(0,1fr)] max-sm:p-3"
                  >
                    @if (sim.description) {
                      <dt class="text-fg-3">Description</dt>
                      <dd class="text-fg-2">{{ sim.description }}</dd>
                    }
                    @if (sim.gitHubUrl; as url) {
                      <dt class="text-fg-3">From GitHub</dt>
                      <dd><app-github-source [url]="url" /></dd>
                    }
                    <dt class="text-fg-3">Created</dt>
                    <dd class="text-fg-2">{{ sim.createdAtUtc | regionDate: 'dateTime' }}</dd>
                    @if (simulationStore.currentVersion(); as version) {
                      <dt class="text-fg-3">Version</dt>
                      <dd class="text-fg">
                        <span class="mono">v{{ version.versionNumber }}</span>
                        <span class="badge ml-1.5" [class.badge-success]="version.isPublished">{{
                          version.isPublished
                            ? 'Published'
                            : version.isLocked
                              ? 'Private checkpoint'
                              : 'Draft'
                        }}</span>
                        <span class="ml-1.5 text-xs text-fg-3">{{
                          version.createdAtUtc | regionDate: 'dateTime'
                        }}</span>
                      </dd>
                      @if (version.runtimeVersion) {
                        <dt class="text-fg-3">Runtime</dt>
                        <dd class="mono text-fg-2">chaox {{ version.runtimeVersion }}</dd>
                      }
                    }
                  </dl>
                </section>
                @if (!sim.workspaceSlug) {
                  <app-report-button
                    heading="Report this simulation"
                    label="Report"
                    kind="simulation"
                    [itemId]="sim.id"
                  />
                }
                @if (publishedVersions().length > 0) {
                  <section>
                    <h2 class="eyebrow mb-2">Published versions</h2>
                    <ul class="card-flush" data-testid="published-versions">
                      @for (version of publishedVersions(); track version.id) {
                        <li class="list-row items-start gap-2 px-4 py-2.5">
                          <div class="min-w-0 flex-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                (click)="loadVersion(version.versionNumber)"
                                class="mono link text-sm"
                                [attr.aria-current]="
                                  simulationStore.currentVersion()?.id === version.id
                                    ? 'true'
                                    : null
                                "
                                [attr.aria-label]="'v' + version.versionNumber + ': run it'"
                                [title]="'Run v' + version.versionNumber + ' in the player'"
                              >
                                v{{ version.versionNumber }}
                              </button>
                              @if (simulationStore.currentVersion()?.id === version.id) {
                                <span class="badge badge-accent">Viewing</span>
                              }
                              <span class="text-xs text-fg-3">{{
                                version.createdAtUtc | regionDate: 'dateTime'
                              }}</span>
                            </div>
                            @if (version.notes) {
                              <p
                                class="mt-1 line-clamp-3 text-sm whitespace-pre-line text-fg-2"
                                data-testid="version-notes"
                              >
                                {{ version.notes }}
                              </p>
                            }
                          </div>
                          @if (publishedVersions().length > 1) {
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm shrink-0"
                              (click)="versionShown.set(version.id)"
                              [attr.aria-label]="'Changes in v' + version.versionNumber"
                              data-testid="version-changes"
                            >
                              Changes
                            </button>
                          }
                        </li>
                      }
                    </ul>
                  </section>
                }
              }
            </div>
          }
        </div>
      </div>
    </div>

    @if (replaying(); as run) {
      <app-replay-dialog
        [initialStep]="linkedStep()"
        [initialMetric]="linkedMetric()"
        [run]="run"
        [paramsSchema]="replaySchema()"
        [comments]="member()"
        (closed)="closeReplay()"
      />
    }

    @if (versionShown(); as versionId) {
      <app-version-dialog
        [simulationId]="id()"
        [versions]="publishedVersions()"
        [versionId]="versionId"
        initialView="changes"
        (closed)="versionShown.set(null)"
      />
    }

    @if (sweepShown(); as sweepId) {
      <app-sweep-dialog
        [sweepId]="sweepId"
        [paramsSchema]="replaySchema()"
        (closed)="closeSweep()"
      />
    }
  `,
})
export class SimulationViewPageComponent implements OnDestroy {
  readonly gallery = inject(GalleryHistory);
  readonly id = input.required<string>();

  readonly simulationStore = inject(SimulationStore);
  private readonly pageTitle = inject(PageTitle);
  private readonly api = inject(ApiService);
  private readonly forks = inject(ForkService);
  private readonly auth = inject(AuthService);
  private readonly toast = inject(ToastService);
  private readonly fallback = viewChild.required(CopyFallbackComponent);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly config = inject(APP_CONFIG);
  private readonly document = inject(DOCUMENT);

  private readonly codeEditor = viewChild(CodeEditorComponent);
  private readonly livePlayer = viewChild(LivePlayerComponent);
  /** The shown version's data files: the Files tab's, and what its browser runs get. */
  readonly dataFiles = inject(DataFilesStore);

  /** Runs can exist and be replayed: server runs, or saved browser runs. */
  readonly runsEnabled = this.config.settings.runs.onServer || this.config.settings.runs.saved;
  /** The readme shows a run or a sweep. */
  readonly guide = computed(() =>
    isGuide(this.simulationStore.currentSimulation()?.readme ?? '', this.document.location.origin)
  );
  /** The person is in its workspace, so they see its comments. */
  readonly member = computed(() => !!this.simulationStore.currentSimulation()?.workspaceSlug);
  readonly tabs = computed<{ id: Tab; label: string }[]>(() => [
    ...(this.guide() ? [{ id: 'guide' as const, label: 'Guide' }] : []),
    { id: 'player', label: 'Player' },
    ...(this.runsEnabled ? [{ id: 'runs' as const, label: 'Runs' }] : []),
    ...(this.dataFiles.enabled ? [{ id: 'files' as const, label: 'Files' }] : []),
    ...(this.member() ? [{ id: 'comments' as const, label: 'Comments' }] : []),
    { id: 'info', label: 'Info' },
  ]);

  private destroyed = false;
  private forkStarted = false;
  private openedRun: string | null = null;
  private openedSweep: string | null = null;
  private viewGeneration = 0;

  private readonly landscape = this.document.defaultView?.matchMedia?.(
    '(orientation: landscape) and (max-height: 32rem) and (max-width: 63.99rem)'
  );
  readonly shortLandscape = signal(this.landscape?.matches ?? false);
  readonly showPanels = signal(false);
  private readonly onRotate = (change: MediaQueryListEvent) => {
    this.shortLandscape.set(change.matches);
    this.showPanels.set(false);
  };
  readonly compactPlayer = computed(
    () =>
      this.shortLandscape() &&
      !this.showPanels() &&
      this.rightTab() === 'player' &&
      !this.mobileCode() &&
      this.playerMode() === 'live'
  );
  private readonly openPlayer = !!this.router.currentNavigation()?.extras.state?.['player'];
  private readonly chosenTab = linkedSignal<string, Tab | null>({
    source: this.id,
    computation: () => (this.openPlayer ? 'player' : null),
  });
  private readonly commentsFirst = draftCommentsAsked(this.route);
  /** Until one is chosen: what the link asks for, else the guide of a simulation that has one. */
  readonly rightTab = computed(() => {
    const chosen = this.chosenTab();
    if (chosen) return chosen;
    if (this.commentsFirst && this.member()) return 'comments';
    return this.guide() && !this.linkHasPreset ? 'guide' : 'player';
  });
  readonly mobileCode = signal(false);
  readonly showCode = signal(false);
  readonly following = signal<string | null>(null);
  readonly linkedNotice = signal('');
  readonly linkedStep = signal<number | null>(null);
  readonly linkedMetric = signal<string | null>(null);
  readonly forking = signal(false);
  readonly replaying = signal<Run | null>(null);
  /** A sweep a link opened (`?sweep=<id>`, for those who can't open it in the editor). */
  readonly sweepShown = signal<string | null>(null);
  readonly liveFailure = signal<SimulationError | null>(null);
  /**
   * What the Player tab shows: the newest saved run of the version (`replay`), the code running in the browser
   * (`live`), or, on a small screen or with Save-Data, a button that starts it (`ask`).
   */
  readonly playerMode = signal<'deciding' | 'replay' | 'live' | 'ask'>('deciding');
  /** The runs list's newest page (null until it loaded; empty without runs). */
  readonly latestRuns = signal<readonly Run[] | null>(null);
  readonly savedRun = signal<Run | null>(null);
  /** Small screens and Save-Data don't load Python until asked. */
  private readonly lowData = prefersLowData(this.document.defaultView);
  private decidedFor: string | null = null;

  /** The code shown and run: the version being viewed (the latest published one at first). */
  readonly versionUnavailable = signal(false);
  readonly publishedVersion = computed(() => {
    const version = this.simulationStore.currentVersion();
    return version && version.isPublished ? version.versionNumber : null;
  });
  // Private, locked checkpoints have their own stable numbers, but never grant public access.
  readonly pinnedVersion = computed(() => {
    const version = this.simulationStore.currentVersion();
    return version?.isLocked ? version.versionNumber : null;
  });
  readonly publicRelease = computed(
    () => !!this.simulationStore.currentSimulation()?.isPublic && this.publishedVersion() !== null
  );
  readonly versionReady = computed(
    () =>
      this.simulationStore.currentSimulation()?.id === this.id() &&
      !!this.simulationStore.currentVersion() &&
      !this.simulationStore.detailLoading() &&
      !this.simulationStore.detailError() &&
      !this.versionUnavailable()
  );
  readonly viewSource = computed(() => this.simulationStore.currentVersion()?.sourceCode ?? '');
  readonly isRunning = computed(() => this.livePlayer()?.isRunning() ?? false);
  readonly runReady = computed(() => {
    const mode = this.playerMode();
    if (mode === 'replay' || mode === 'ask') return true;
    if (mode === 'deciding') return this.rightTab() !== 'player' && !!this.viewSource();
    const phase = this.livePlayer()?.phase();
    return mode === 'live' && !!phase && phase !== 'starting' && !!this.viewSource();
  });

  /** Its published versions, newest first: a changelog with their notes. */
  readonly publishedVersions = computed(() =>
    newestFirst(
      this.simulationStore.currentSimulation()?.versions.filter((v) => v.isPublished) ?? []
    )
  );
  /** The published version whose changes are shown (`app-version-dialog`, read-only). */
  readonly versionShown = signal<string | null>(null);
  readonly versionNumbers = computed(() =>
    Object.fromEntries(
      (this.simulationStore.currentSimulation()?.versions ?? []).map((v) => [v.id, v.versionNumber])
    )
  );
  readonly replaySchema = computed(
    () => this.simulationStore.currentVersion()?.paramsSchema ?? null
  );
  /** The link opened with parameter values or a seed (`?p.<name>=...&seed=`): run those instead of a saved run. */
  private readonly linkHasPreset = hasPreset(this.route.snapshot.queryParamMap);
  /** What the link presets, checked against the shown version's parameters (null: nothing). */
  readonly preset = computed(() =>
    this.linkHasPreset && this.simulationStore.currentVersion()
      ? readPreset(this.route.snapshot.queryParamMap, this.replaySchema())
      : null
  );

  readonly markers = computed<LineMarker[]>(() => {
    const failure = this.liveFailure();
    return failure?.line
      ? [{ line: failure.line, severity: 'error', message: failure.message }]
      : [];
  });

  constructor() {
    // The tab, the history and a bookmark name the simulation.
    effect(() => {
      const simulation = this.simulationStore.currentSimulation();
      if (simulation?.id === this.id()) this.pageTitle.set(simulation.name);
    });
    this.landscape?.addEventListener?.('change', this.onRotate);
    // The files of the version shown (the latest published one at first, or the one picked under Info).
    effect(() => {
      const version = this.simulationStore.currentVersion();
      const simId = this.id();
      if (version && this.simulationStore.currentSimulation()?.id === simId)
        this.dataFiles.bind(simId, version.versionNumber);
    });

    // Once the player shows and the version and the runs are known: replay the version's newest saved run, else run
    // its code (or, with little bandwidth or screen, offer to). Decided once per version shown.
    effect(() => {
      if (this.rightTab() !== 'player') return;
      const version = this.simulationStore.currentVersion();
      const runs = this.runsEnabled ? this.latestRuns() : [];
      if (!version || runs === null || this.decidedFor === version.id) return;
      // An explicit link takes precedence over any earlier match, including the default live run.
      if (this.runsEnabled && this.route.snapshot.queryParamMap.get('run')) {
        this.decidedFor = version.id;
        this.playerMode.set('ask');
        return;
      }
      this.decidedFor = version.id;
      const saved =
        runs.find(
          (run) =>
            run.simulationVersionId === version.id &&
            run.hasRecording &&
            (run.status === 'completed' || run.status === 'time_limit')
        ) ?? null;
      untracked(() => {
        this.savedRun.set(saved);
        // A link with values asks for them to run, not for a saved run.
        const live = this.linkHasPreset || !saved;
        this.playerMode.set(live ? (this.lowData ? 'ask' : 'live') : 'replay');
        const ignored = this.preset()?.ignored ?? [];
        if (ignored.length > 0)
          this.toast.warning(
            `This link's ${ignored.map((key) => (key.startsWith(PARAM_PREFIX) ? key.slice(PARAM_PREFIX.length) : key)).join(', ')} ${ignored.length === 1 ? "isn't a value this simulation takes" : "aren't values this simulation takes"}; the player uses its defaults instead.`,
            8000
          );
      });
    });

    effect(() => {
      const simId = this.id();
      untracked(() => this.loadSimulationView(simId));
    });

    effect(() => {
      const simId = this.id();
      if (!simId || this.auth.loading() || !this.auth.isAuthenticated()) return;
      if (this.route.snapshot.queryParamMap.get('fork') !== '1' || this.forkStarted) return;
      if (
        this.simulationStore.currentSimulation()?.id !== simId ||
        this.versionUnavailable() ||
        !this.simulationStore.currentVersion()
      )
        return;
      this.forkStarted = true;
      untracked(() => {
        void this.router.navigate([], {
          relativeTo: this.route,
          queryParams: { fork: null },
          queryParamsHandling: 'merge',
          replaceUrl: true,
        });
        void this.fork();
      });
    });

    // A link to a sweep (`?sweep=<id>`, the MCP tool's url): editors open it in the editor's Sweeps tab, others here.
    effect(() => {
      const sim = this.simulationStore.currentSimulation();
      const sweepId = this.route.snapshot.queryParamMap.get('sweep');
      if (!sim || sim.id !== this.id() || !sweepId || this.openedSweep === sweepId) return;
      this.openedSweep = sweepId;
      untracked(() => {
        if (sim.canEdit && sim.workspaceSlug) {
          void this.router.navigate(['/w', sim.workspaceSlug, 'simulations', sim.id], {
            queryParamsHandling: 'preserve',
            replaceUrl: true,
          });
        } else {
          this.sweepShown.set(sweepId);
        }
      });
    });

    // A link to a run (`?run=<id>`) opens its replay.
    effect(() => {
      const simId = this.id();
      const runId = this.route.snapshot.queryParamMap.get('run');
      if (!runId || this.openedRun === runId || !this.runsEnabled) return;
      this.openedRun = runId;
      this.selectTab('runs');
      this.following.set(null);
      this.linkedNotice.set('Opening the requested run…');
      untracked(() => void this.openRun(simId, runId));
    });
  }

  ngOnDestroy(): void {
    this.landscape?.removeEventListener?.('change', this.onRotate);
    this.destroyed = true;
    this.viewGeneration++;
  }

  loadSimulationView(simId: string): void {
    const generation = ++this.viewGeneration;
    this.versionUnavailable.set(false);
    this.simulationStore.loadSimulation(simId).subscribe((simulation) => {
      if (this.destroyed || generation !== this.viewGeneration || this.id() !== simId) return;
      if (simulation && simulation.versions.length > 0) {
        const published = simulation.versions
          .filter((v) => v.isPublished)
          .sort((a, b) => b.versionNumber - a.versionNumber);
        const requested = requestedVersion(this.route.snapshot.queryParamMap.get('version'));
        const version =
          requested === null
            ? (published[0] ?? simulation.versions.find((v) => !v.isLocked))
            : // Members can open a private checkpoint by number. Nonmembers only receive releases.
              simulation.versions.find((v) => v.isLocked && v.versionNumber === requested);
        if (!version) {
          this.versionUnavailable.set(true);
          return;
        }
        this.simulationStore.loadSimulationVersion(simId, version.id).subscribe();
      }
    });
  }

  private async openRun(simId: string, runId: string): Promise<void> {
    try {
      const run = await firstValueFrom(this.api.getRun(runId));
      if (this.destroyed || this.id() !== simId || this.openedRun !== runId) return;
      if (run.simulationId !== simId || run.id !== runId) return this.missingRun();
      this.showLinkedRun(run);
    } catch {
      if (!this.destroyed && this.id() === simId && this.openedRun === runId) this.missingRun();
    }
  }

  missingRun(): void {
    this.following.set(null);
    this.linkedNotice.set(
      'The requested run is unavailable. Check your workspace or refresh to retry.'
    );
  }

  showLinkedRun(run: Run): void {
    if (run.id !== this.openedRun || run.simulationId !== this.id() || this.destroyed) return;
    const pending = isActiveRun(run);
    this.following.set(pending ? run.id : null);
    if (pending || !run.hasRecording) {
      this.linkedNotice.set(
        'Requested run · ' +
          runStatusLabel(run.status) +
          (pending
            ? '. This page will update automatically.'
            : '. There is no recording to replay.')
      );
      return;
    }
    this.linkedNotice.set('');
    const params = this.route.snapshot.queryParamMap;
    const raw = params.get('step');
    this.linkedStep.set(
      raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
    );
    this.linkedMetric.set(params.get('metric')?.slice(0, 256) ?? null);
    this.replaying.set(run);
  }

  closeReplay(): void {
    this.linkedStep.set(null);
    this.linkedMetric.set(null);
    this.replaying.set(null);
    if (this.route.snapshot.queryParamMap.has('run')) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { run: null, step: null, metric: null, comments: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  closeSweep(): void {
    this.sweepShown.set(null);
    if (this.route.snapshot.queryParamMap.has('sweep')) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: {
          sweep: null,
          comments: null,
          ...(this.route.snapshot.queryParamMap.has('experiment') ? { experiment: null } : {}),
        },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  selectTab(tab: Tab): void {
    this.showPanels.set(false);
    this.chosenTab.set(tab);
    this.mobileCode.set(false);
  }

  /** Runs the shown version in the browser instead of replaying, or of waiting to be asked. */
  runLive(): void {
    this.decidedFor = this.simulationStore.currentVersion()?.id ?? null;
    this.selectTab('player');
    this.playerMode.set('live');
  }

  toggleRun(): void {
    const mode = this.playerMode();
    if (mode !== 'live') {
      this.runLive();
      return;
    }
    const player = this.livePlayer();
    if (!player || !this.runReady()) return;
    if (player.isRunning()) {
      player.pause();
      return;
    }
    this.selectTab('player');
    player.run();
  }

  goToLine(line: number): void {
    this.showCode.set(true);
    this.mobileCode.set(true);
    setTimeout(() => this.codeEditor()?.goToLine(line));
  }

  /** Shows another published version: its code, run in the player. */
  loadVersion(version: number): void {
    this.selectTab('player');
    // The page starts anew with this revision from the URL, as it does on a pasted link.
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { version },
      queryParamsHandling: 'merge',
      replaceUrl: true,
      state: { player: true },
    });
  }

  /**
   * Copies an `<iframe>` that embeds this public simulation (`/embed/{id}`), with the values the player runs when it
   * runs in the browser.
   */
  async copyEmbed(): Promise<void> {
    const sim = this.simulationStore.currentSimulation();
    if (!sim?.isPublic || !this.versionReady()) return;
    // A phone, Save-Data or a player still starting has no live form yet.
    const preset = this.preset();
    const query =
      this.livePlayer()?.valuesQuery() ??
      presetQuery(preset?.params ?? null, this.replaySchema(), preset?.seed ?? null, preset);
    if (this.publishedVersion() === null) return;
    const snippet = embedSnippet(
      window.location.origin,
      sim.id,
      sim.name,
      pinnedQuery(query, this.publishedVersion())
    );
    await this.fallback().copy(
      snippet,
      "Embed code copied. Paste it into your page's HTML.",
      'embed code'
    );
  }

  async copyLink(): Promise<void> {
    if (!this.versionReady()) return;
    // This action shares the model. A run or experiment may have a narrower audience.
    const link = new URL('/simulations/' + this.id(), this.document.location.origin);
    const params = this.route.snapshot.queryParamMap;
    for (const key of params.keys) {
      if (isPresetKey(key)) link.searchParams.set(key, params.get(key)!);
    }
    const version = this.pinnedVersion();
    if (version !== null) link.searchParams.set('version', String(version));
    await this.fallback().copy(
      link.href,
      this.publicRelease() ? 'Public simulation link copied.' : 'Workspace simulation link copied.'
    );
  }

  /** Fork this simulation (signing in first when signed out). */
  async fork(): Promise<void> {
    if (this.forking() || !this.canFork()) return;
    const sim = this.simulationStore.currentSimulation();
    this.forking.set(true);
    try {
      await this.forks.fork({
        id: this.id(),
        isPublic: this.publicRelease(),
        workspaceSlug: sim?.workspaceSlug ?? null,
        version: this.publishedVersion() ?? undefined,
      });
    } finally {
      this.forking.set(false);
    }
  }

  /**
   * A public simulation can be forked by anyone. A private one only by its workspace's Members, Admins and Owners,
   * and only into that workspace, so private content can't leave it.
   */
  canFork(): boolean {
    const sim = this.simulationStore.currentSimulation();
    return this.versionReady() && (this.publicRelease() || !!sim?.canEdit);
  }

  forkTitle(): string {
    const sim = this.simulationStore.currentSimulation();
    if (sim && !this.publicRelease()) {
      return sim.canEdit
        ? 'Copy this private simulation within its workspace'
        : 'Private simulations can only be copied within their workspace, by its Members, Admins and Owners';
    }
    return 'Fork simulation';
  }
}
