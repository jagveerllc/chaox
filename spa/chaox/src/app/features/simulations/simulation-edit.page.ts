import { GalleryHistory } from '@/features/simulations/gallery-history';
import {
  ConfirmDialogComponent,
  ConfirmService,
  Dialog,
  MenuKeysDirective,
  TabDirective,
  TabListDirective,
  ToastService,
  trackUnsavedChanges,
  UnsavedChanges,
} from '@jagveerllc/platform/ui';
import {
  Component,
  DestroyRef,
  HostListener,
  OnDestroy,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { firstValueFrom, of, switchMap, tap } from 'rxjs';
import { errorMessage, problemCode } from '@jagveerllc/platform/http';

import { APP_CONFIG } from '@/core/settings';
import { PageTitle } from '@jagveerllc/platform/shell';
import { SimulationStore } from '@/core/stores';
import { ApiService } from '@/core/services/api.service';
import { AiStateService } from '@/core/services/ai-state.service';
import { WorkspaceService } from '@/core/workspace.service';
import { HiddenNotice } from '@jagveerllc/platform/accounts';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { BrowserActions } from '@jagveerllc/platform/measurement';
import { CodeEditorComponent } from '@/shared/components';
import { CommentsComponent, draftCommentsAsked } from '@/features/comments/comments.component';
import type { LineMarker } from '@/shared/components/code-editor/code-editor.component';
import type {
  AgentContext,
  CheckResult,
  CreateRunRequest,
  ParamJSON,
  ParamValues,
  Run,
  SimulationError,
  SimulationDetail,
  SimulationVersion,
} from '@/api/types';
import { ReadmeDraft } from '@/features/guide/readme-draft';
import { ReadmeEditorComponent } from '@/features/guide/readme-editor.component';
import { AiPanelComponent } from './ai-panel.component';
import { DraftConflictComponent } from './draft-conflict.component';
import { UnsavedCopy } from './unsaved-copy';
import { LivePlayerComponent, type RunWith } from './live-player.component';
import { SimulationMissingComponent } from './simulation-missing.component';
import { RunsPanelComponent } from './runs-panel.component';
import { ThumbnailService } from './thumbnail';
import { ShareSimulationComponent } from './share-simulation.component';
import { ReplayDialogComponent } from './replay-dialog.component';
import { BatchRunDialogComponent } from './batch-run-dialog.component';
import { CodeReferenceComponent } from './code-reference.component';
import { CheckResultsComponent } from './check-results.component';
import { reportRequestError } from './runs';
import { SweepsPanelComponent } from '@/features/sweeps/sweeps-panel.component';
import { DataFilesStore, fingerprint } from '@/features/data-files/data-files.store';
import { sortFiles } from '@/features/data-files/data-files';
import { FilesPanelComponent } from '@/features/data-files/files-panel.component';
import { GITHUB_LINK_HINT, gitHubUrl, parseGitHubLink } from '@/features/github/github';
import { GitHubSourceComponent } from '@/features/github/github-source.component';
import {
  PublishDialogComponent,
  VersionDialogComponent,
  latestPublished,
  newestFirst,
  openToEveryone,
  published,
  type PublishChoice,
  type VersionRestore,
} from '@/features/versions';

type Tab = 'player' | 'runs' | 'sweeps' | 'files' | 'comments' | 'info';
type CodeTab = 'code' | 'ai';

/**
 * The simulation editor (`/w/:slug/simulations/:id`), for workspace members who can edit; Viewers go to the
 * read-only page (`/simulations/:id`). A workbench: the Python source beside the player, the runs and the
 * details, below one toolbar whose primary action is Run (in the browser). Server checks and server runs
 * (quick and batch) are there when the server has a cloudrunner; one panel at a time on phones. The Files tab (with
 * object storage, as on the read-only page) holds the current version's data files, which every run of it gets.
 */
@Component({
  selector: 'app-simulation-edit-page',
  // A short window scrolls the page: below 32rem the code and the panels would have no room.
  host: { class: 'flex min-h-[32rem] flex-1 flex-col' },
  providers: [DataFilesStore, ReadmeDraft, UnsavedCopy],
  imports: [
    CommentsComponent,
    MenuKeysDirective,
    RouterLink,
    FormsModule,
    CodeEditorComponent,
    AiPanelComponent,
    ReadmeEditorComponent,
    ConfirmDialogComponent,
    Dialog,
    DraftConflictComponent,
    LivePlayerComponent,
    RunsPanelComponent,
    ReplayDialogComponent,
    ShareSimulationComponent,
    BatchRunDialogComponent,
    CheckResultsComponent,
    SweepsPanelComponent,
    FilesPanelComponent,
    GitHubSourceComponent,
    HiddenNotice,
    PublishDialogComponent,
    SimulationMissingComponent,
    VersionDialogComponent,
    CodeReferenceComponent,
    TabListDirective,
    TabDirective,
    RegionDatePipe,
  ],
  template: `
    @if (simulationStore.missing(); as missing) {
      <app-simulation-missing
        [notFound]="missing === 'not-found'"
        [error]="simulationStore.detailError()"
        (retry)="reload()"
      />
    }
    <div class="flex min-h-0 flex-1 flex-col" [class.hidden]="simulationStore.missing()">
      <header
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2.5 max-sm:gap-y-1 max-sm:px-2.5 max-sm:py-1.5"
      >
        <!-- The workspace as a breadcrumb, then the simulation's name: the page's heading. -->
        <div class="flex min-w-full flex-1 items-center gap-1.5 text-sm sm:min-w-56">
          <nav class="flex max-w-[40%] shrink-0 items-center gap-1.5" aria-label="Breadcrumb">
            <a
              [routerLink]="
                gallery.source()?.url ?? ['/w', workspaces.current()?.slug, 'simulations']
              "
              class="min-h-6 truncate leading-6 text-fg-3 transition-colors hover:text-fg"
              >{{ workspaces.current()?.name ?? 'Simulations' }}</a
            >
            <span class="text-fg-4" aria-hidden="true">/</span>
          </nav>
          <h1 class="min-w-0 truncate text-sm font-medium text-fg">
            {{ simulationStore.currentSimulation()?.name ?? 'Loading…' }}
          </h1>
          @if (hasChanges()) {
            <span class="badge shrink-0" title="Unsaved changes">Unsaved</span>
          }
        </div>

        <div class="relative flex flex-wrap items-center gap-1.5 max-sm:w-full max-sm:gap-1">
          <a
            [routerLink]="['/simulations', id()]"
            class="btn btn-ghost btn-sm btn-icon md:w-auto md:px-3"
            title="Open the read-only page"
            aria-label="View page"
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
                d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z"
              />
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
              />
            </svg>
            <span class="hidden md:inline">View</span>
          </a>
          <span class="mx-1 hidden h-5 w-px bg-line sm:block" aria-hidden="true"></span>

          <button
            type="button"
            (click)="saveCode()"
            [disabled]="simulationStore.saving() || !hasChanges() || !currentCode().trim()"
            class="btn btn-secondary btn-sm max-sm:px-2"
            data-testid="save"
            title="Save (⌘S)"
            [attr.aria-describedby]="savePublicHint() ? 'save-public-hint' : null"
          >
            @if (simulationStore.saving() && !publishing()) {
              <span class="spinner spinner-sm"></span>
              Saving…
            } @else {
              Save
            }
          </button>
          <button
            type="button"
            (click)="openPublishModal()"
            [disabled]="!canPublish()"
            class="btn btn-secondary btn-sm hidden sm:inline-flex"
            title="Lock this version and start a new draft from it"
            data-testid="publish"
          >
            @if (publishing()) {
              <span class="spinner spinner-sm"></span>
              Publishing…
            } @else {
              Publish
            }
          </button>
          <button
            type="button"
            (click)="sharing.set(true)"
            [disabled]="!simulationStore.currentSimulation()?.canEdit"
            class="btn btn-secondary btn-sm hidden sm:inline-flex"
            title="Who can open it, its link, embed code and picture"
            data-testid="share"
          >
            Share
          </button>

          <span class="mx-1 hidden h-5 w-px bg-line sm:block" aria-hidden="true"></span>

          @if (serverEnabled) {
            <button
              type="button"
              (click)="runCheck()"
              [disabled]="
                checking() ||
                simulationStore.detailLoading() ||
                (dataFiles.loading() && dataFiles.files() === null)
              "
              class="btn btn-ghost btn-sm btn-icon md:w-auto md:px-3"
              data-testid="check"
              title="Check on the server: import, setup and one step"
              aria-label="Check on the server"
            >
              @if (checking()) {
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
                    d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
              }
              <span class="hidden md:inline">Check</span>
            </button>
            <div class="sm:relative">
              <button
                type="button"
                #serverMenuButton
                (click)="toggleServerMenu()"
                (keydown.arrowdown)="$event.preventDefault(); toggleServerMenu()"
                [attr.aria-controls]="serverMenuOpen() ? 'server-run-options' : null"
                class="btn btn-secondary btn-sm max-sm:w-9 max-sm:px-0"
                aria-label="Run on server"
                data-testid="server-run-menu"
                aria-haspopup="menu"
                [attr.aria-expanded]="serverMenuOpen()"
                [attr.aria-disabled]="serverRunsAvailable ? null : 'true'"
                [class.opacity-45]="!serverRunsAvailable"
                [title]="serverRunsAvailable ? 'Run on the server' : serverRunsMessage"
              >
                @if (startingServerRun()) {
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
                      d="M5.25 14.25h13.5m-13.5 0a3 3 0 01-3-3m3 3a3 3 0 100 6h13.5a3 3 0 100-6m-16.5-3a3 3 0 013-3h13.5a3 3 0 013 3m-19.5 0a4.5 4.5 0 01.9-2.7L5.737 5.1a3.375 3.375 0 012.7-1.35h7.126c1.062 0 2.062.5 2.7 1.35l2.587 3.45a4.5 4.5 0 01.9 2.7m0 0a3 3 0 01-3 3m0 3h.008v.008h-.008v-.008zm0-6h.008v.008h-.008v-.008zm-3 6h.008v.008h-.008v-.008zm0-6h.008v.008h-.008v-.008z"
                    />
                  </svg>
                }
                <span class="hidden sm:inline">Run on server</span>
                <svg
                  class="hidden sm:block"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="1.6"
                  aria-hidden="true"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M19.5 8.25l-7.5 7.5-7.5-7.5"
                  />
                </svg>
              </button>
              @if (serverMenuOpen()) {
                <div
                  id="server-run-options"
                  class="menu right-0 mt-2 w-72 max-sm:w-full"
                  role="menu"
                  aria-label="Server runs"
                  [appMenuKeys]="serverMenuButton"
                  (closeMenu)="serverMenuOpen.set(false)"
                >
                  <button
                    type="button"
                    class="menu-item items-start"
                    role="menuitem"
                    data-testid="quick-run"
                    (click)="startQuickRun()"
                  >
                    <span class="min-w-0">
                      <span class="block text-fg">Quick run</span>
                      <span class="block text-xs text-fg-3"
                        >Wait here for the result. Limit {{ quickLimit }}.</span
                      >
                    </span>
                  </button>
                  <button
                    type="button"
                    class="menu-item items-start"
                    role="menuitem"
                    data-testid="batch-run"
                    (click)="openBatchRun()"
                  >
                    <span class="min-w-0">
                      <span class="block text-fg">Batch run…</span>
                      <span class="block text-xs text-fg-3"
                        >Choose resources for a longer run.</span
                      >
                    </span>
                  </button>
                </div>
              }
            </div>
          }
          <button
            type="button"
            (click)="toggleRun()"
            [disabled]="!runReady()"
            class="btn btn-primary btn-sm max-sm:ml-auto max-sm:px-2.5"
            data-testid="run"
            title="Run in your browser (⌘↵)"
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
        @if (hasChanges() && !currentCode().trim()) {
          <p class="basis-full text-xs text-fg-2" role="status">
            Add code before saving this draft.
          </p>
        }
        @if (saveFailure(); as failure) {
          <p class="basis-full notice notice-danger" role="alert" data-testid="save-error">
            {{ failure }}
          </p>
        }
        @if (kept.offer(); as offer) {
          <div
            class="notice basis-full flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2"
            role="status"
            data-testid="unsaved-copy"
          >
            <p class="min-w-0">
              Changes you made on {{ offer.savedAt | regionDate: 'dateTime' }} weren't saved. This
              browser kept a copy.
            </p>
            <div class="flex gap-2">
              <button type="button" class="btn btn-ghost btn-sm" (click)="kept.forget()">
                Discard
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-testid="restore-unsaved"
                (click)="restoreUnsaved()"
              >
                Restore them
              </button>
            </div>
          </div>
        }
        @if (savePublicHint(); as hint) {
          <p
            id="save-public-hint"
            class="basis-full text-xs text-fg-3 sm:text-right"
            data-testid="save-public-hint"
          >
            {{ hint }}
          </p>
        }
        @if (simulationStore.currentSimulation()?.hidden) {
          <app-hidden-notice class="basis-full">
            Only your workspace can open this simulation, and its links don't work.
          </app-hidden-notice>
        }
      </header>

      <!-- Phones and tablets: one panel at a time. -->
      <div
        class="flex shrink-0 gap-1 overflow-x-auto border-b border-line px-2 max-sm:gap-0 max-sm:px-0 max-sm:[&>.tab]:flex-auto max-sm:[&>.tab]:justify-center max-sm:[&>.tab]:px-1 max-sm:[&>.tab]:text-[13px] lg:hidden"
        appTabList
        aria-label="Panels"
      >
        @for (tab of codeTabs(); track tab.id) {
          <button
            type="button"
            (click)="showCode(tab.id)"
            class="tab"
            [class.tab-active]="mobileCode() && codeTab() === tab.id"
            [appTab]="mobileCode() && codeTab() === tab.id"
          >
            @if (tab.id === 'ai') {
              <span><span class="max-sm:sr-only">Chaox </span>AI</span>
            } @else {
              {{ tab.label }}
            }
            @if (tab.working) {
              <span class="spinner spinner-sm" aria-hidden="true"></span>
              <span class="sr-only">(working)</span>
            }
          </button>
        }
        @for (tab of tabs(); track tab.id) {
          <button
            type="button"
            (click)="selectTab(tab.id)"
            class="tab"
            [class.tab-active]="!mobileCode() && activeTab() === tab.id"
            [appTab]="!mobileCode() && activeTab() === tab.id"
          >
            {{ tab.label }}
          </button>
        }
      </div>

      <div class="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        <div
          class="flex min-h-0 min-w-0 flex-1 flex-col"
          [class.hidden]="!mobileCode()"
          [class.lg:flex]="!playView()"
          [class.lg:hidden]="playView()"
        >
          @if (codeTabs().length > 1) {
            <div
              class="hidden shrink-0 gap-1 border-b border-line px-2 lg:flex"
              appTabList
              aria-label="Editor"
            >
              @for (tab of codeTabs(); track tab.id) {
                <button
                  type="button"
                  (click)="showCode(tab.id)"
                  class="tab"
                  [class.tab-active]="codeTab() === tab.id"
                  [appTab]="codeTab() === tab.id"
                  [attr.data-testid]="tab.id + '-tab'"
                >
                  {{ tab.label }}
                  @if (tab.working) {
                    <span class="spinner spinner-sm" aria-hidden="true"></span>
                    <span class="sr-only">(working)</span>
                  }
                </button>
              }
            </div>
          }
          @if (codeTab() === 'ai') {
            <app-ai-panel
              [context]="aiContext()"
              (apply)="applyAiCode($event)"
              (watch)="watchAiRun($event)"
            />
          }
          <!-- Kept alive behind the assistant: the editor keeps its cursor and what can be undone. -->
          <div class="flex min-h-0 flex-1 flex-col" [class.hidden]="codeTab() !== 'code'">
            @if (simulationStore.detailLoading()) {
              <div class="flex flex-1 items-center justify-center">
                <div role="status">
                  <div class="spinner text-accent-fg" aria-hidden="true"></div>
                  <span class="sr-only">Loading…</span>
                </div>
              </div>
            } @else {
              <app-code-editor
                class="min-h-0 flex-1"
                [code]="currentCode()"
                label="Simulation code"
                [markers]="markers()"
                (codeChange)="onCodeChange($event)"
                (save)="saveCode()"
                (run)="toggleRun()"
              />
              <app-code-reference />
            }
          </div>
        </div>

        <div
          class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface"
          [class]="playView() ? '' : 'lg:max-w-[46rem] lg:border-l lg:border-line'"
          [class.hidden]="mobileCode()"
          [class.lg:flex]="true"
        >
          <div class="hidden shrink-0 items-center border-b border-line px-2 lg:flex">
            <div class="flex flex-1 gap-1" appTabList aria-label="Simulation">
              @for (tab of tabs(); track tab.id) {
                <button
                  type="button"
                  (click)="selectTab(tab.id)"
                  class="tab"
                  [class.tab-active]="activeTab() === tab.id"
                  [appTab]="activeTab() === tab.id"
                >
                  {{ tab.label }}
                </button>
              }
            </div>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              data-testid="play-view"
              [title]="
                playView()
                  ? 'Back to the code'
                  : 'Hide the code: the simulation gets the whole window'
              "
              (click)="togglePlayView()"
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
                  [attr.d]="
                    playView()
                      ? 'M17.25 6.75L22.5 12l-5.25 5.25m-10.5 0L1.5 12l5.25-5.25m7.5-3l-4.5 16.5'
                      : 'M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15'
                  "
                />
              </svg>
              {{ playView() ? 'Show code' : 'Play view' }}
            </button>
          </div>

          <!-- On the Player tab only: the other tabs are about runs, sweeps and files, not this code's check. -->
          @if (checkShown() && activeTab() === 'player') {
            <app-check-results
              class="shrink-0"
              [result]="checkResult()"
              [checking]="checking()"
              [error]="checkError()"
              [filesTab]="dataFiles.enabled"
              (goToLine)="goToLine($event)"
              (openFiles)="selectTab('files')"
              (dismissed)="dismissCheck()"
            />
          }

          <!-- Kept alive across tabs: the player page keeps Python loaded, the runs keep polling. -->
          <app-live-player
            class="min-h-0 flex-1"
            [class.hidden]="activeTab() !== 'player'"
            [source]="currentCode()"
            [saveRunTo]="savedRunsEnabled ? id() : null"
            [data]="dataFiles"
            [filesTab]="dataFiles.enabled"
            (openFiles)="selectTab('files')"
            (goToLine)="goToLine($event)"
            (failureChange)="liveFailure.set($event)"
            (runSaved)="onRunSaved($event)"
            (completed)="onBrowserRunCompleted()"
          />

          @if (runsEnabled) {
            <div class="min-h-0 flex-1 overflow-y-auto p-4" [class.hidden]="activeTab() !== 'runs'">
              @if (serverEnabled) {
                <div class="mb-4 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    (click)="startQuickRun()"
                    [disabled]="startingServerRun()"
                    [attr.aria-disabled]="serverRunsAvailable ? null : 'true'"
                    [class.opacity-45]="!serverRunsAvailable"
                  >
                    Quick run
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    (click)="openBatchRun()"
                    [attr.aria-disabled]="serverRunsAvailable ? null : 'true'"
                    [class.opacity-45]="!serverRunsAvailable"
                  >
                    Batch run…
                  </button>
                  <p class="hint basis-full">
                    Server runs use the code in the editor (saved or not), the run settings, the
                    parameters set in the player and this version's data files.
                  </p>
                </div>
              }
              <app-runs-panel
                [simulation]="simulationStore.currentSimulation()"
                [simulationId]="id()"
                [canEdit]="true"
                [versionNumbers]="versionNumbers()"
                [emptyText]="runsEmptyText"
                (replay)="replaying.set($event)"
                (goToLine)="goToLine($event)"
                (ended)="onServerRunEnded($event)"
              />
            </div>
          }

          <!-- Sweeps: created when first opened, then kept alive (an open sweep keeps polling). -->
          @if (serverEnabled && sweepsOpened()) {
            <div
              class="min-h-0 flex-1 overflow-y-auto p-4"
              [class.hidden]="activeTab() !== 'sweeps'"
            >
              <app-sweeps-panel
                [simulationId]="id()"
                [schema]="sweepSchema()"
                [values]="liveValues()"
                [metrics]="liveMetrics()"
                [results]="liveErrors()"
                [defaultSteps]="defaultSteps()"
                [defaultDt]="defaultDt()"
                [source]="hasChanges() ? currentCode() : null"
                [paramsSchema]="replaySchema()"
                [canEdit]="true"
                [versionNumbers]="versionNumbers()"
                (use)="runWith($event)"
              />
            </div>
          }

          <!-- Kept alive across tabs: uploads keep going while another tab is open. -->
          @if (dataFiles.enabled) {
            <div
              class="min-h-0 flex-1 overflow-y-auto p-4"
              [class.hidden]="activeTab() !== 'files'"
            >
              <app-files-panel
                [editable]="!!simulationStore.currentSimulation() && !currentVersionIsLocked()"
                [notice]="
                  currentVersionIsLocked()
                    ? 'This version is published, so its files are locked. A new draft starts with the same files.'
                    : null
                "
                [isPublic]="simulationStore.currentSimulation()?.isPublic ?? false"
                [missing]="missingDataFile()"
              />
            </div>
          }

          @if (activeTab() === 'comments') {
            <div class="min-h-0 flex-1 overflow-y-auto p-4">
              <app-comments
                class="max-w-3xl"
                kind="draft"
                [itemId]="id()"
                [className]="simulationStore.currentSimulation()?.class ?? null"
              />
            </div>
          }

          @if (activeTab() === 'info') {
            <div class="min-h-0 flex-1 space-y-6 overflow-y-auto p-4">
              @if (simulationStore.currentSimulation(); as sim) {
                <app-readme-editor [simulation]="sim" />

                <section>
                  <div class="mb-2 flex items-center justify-between gap-2">
                    <h2 class="eyebrow">Details</h2>
                    <button
                      type="button"
                      (click)="openEditInfoModal()"
                      class="btn btn-ghost btn-sm -mr-2"
                    >
                      Edit
                    </button>
                  </div>
                  <dl
                    class="card grid grid-cols-[7.5rem_minmax(0,1fr)] gap-y-2 text-sm wrap-anywhere max-sm:grid-cols-[6rem_minmax(0,1fr)] max-sm:p-3"
                  >
                    <dt class="text-fg-3">Name</dt>
                    <dd class="text-fg">{{ sim.name }}</dd>
                    @if (sim.description) {
                      <dt class="text-fg-3">Description</dt>
                      <dd class="text-fg-2">{{ sim.description }}</dd>
                    }
                    @if (sim.gitHubUrl; as url) {
                      <dt class="text-fg-3">From GitHub</dt>
                      <dd>
                        <app-github-source
                          [url]="url"
                          [code]="currentVersionIsLocked() ? null : currentCode()"
                          (latest)="useLatestCode($event)"
                        />
                      </dd>
                    }
                    @if (sim.class; as name) {
                      <dt class="text-fg-3">Class</dt>
                      <dd class="text-fg-2" data-testid="class-of-copy">
                        {{ name }}. Whoever can edit the original sees this draft and the comments
                        on it, until you leave the class under Share.
                      </dd>
                    }
                    <dt class="text-fg-3">Visibility</dt>
                    <dd class="flex flex-wrap items-center gap-2">
                      <span class="badge" [class.badge-accent]="sim.isPublic">{{
                        sim.isPublic ? 'Public' : 'Private'
                      }}</span>
                      @if (sim.canEdit) {
                        <button type="button" class="link" (click)="sharing.set(true)">
                          Share
                        </button>
                      }
                    </dd>
                    <dt class="text-fg-3">Created</dt>
                    <dd class="text-fg-2">{{ sim.createdAtUtc | regionDate: 'dateTime' }}</dd>
                    <dt class="text-fg-3">Version</dt>
                    <dd class="text-fg">
                      <span class="mono">v{{ currentVersionNumber() }}</span>
                      <span class="badge ml-1.5" [class.badge-success]="currentVersionIsLocked()">
                        {{ currentVersionIsLocked() ? 'Published' : 'Draft' }}
                      </span>
                    </dd>
                    <dt class="text-fg-3">Parameters</dt>
                    <dd class="mono text-fg-2" data-testid="saved-params">
                      {{ savedParamsText() }}
                    </dd>
                    @if (sim.currentRuntimeVersion) {
                      <dt class="text-fg-3">Runtime</dt>
                      <dd class="mono text-fg-2">chaox {{ sim.currentRuntimeVersion }}</dd>
                    }
                    <dt class="text-fg-3">Versions</dt>
                    <dd class="mono text-fg-2">{{ sim.versions.length }}</dd>
                  </dl>
                </section>

                @if (sim.versions.length > 0) {
                  <section>
                    <div class="mb-2 flex items-center justify-between gap-2">
                      <h2 class="eyebrow">Versions</h2>
                      <button
                        type="button"
                        class="btn btn-secondary btn-sm sm:hidden"
                        [disabled]="!canPublish()"
                        (click)="openPublishModal()"
                      >
                        Publish
                      </button>
                    </div>
                    <ul class="card-flush" data-testid="versions">
                      @for (version of versionsNewestFirst(); track version.id) {
                        <li class="list-row items-start gap-2 px-4 py-2.5">
                          <div class="min-w-0 flex-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                (click)="openVersion(version.id)"
                                class="mono link text-sm"
                                [attr.aria-label]="'v' + version.versionNumber + ': its code'"
                                [title]="'Open the code of v' + version.versionNumber"
                              >
                                v{{ version.versionNumber }}
                              </button>
                              <span class="badge" [class.badge-success]="version.isPublished">{{
                                version.isPublished
                                  ? 'Published'
                                  : version.isLocked
                                    ? 'Private checkpoint'
                                    : 'Draft'
                              }}</span>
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
                          @if (version.isLocked && !version.isPublished && sim.canEdit) {
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm"
                              data-testid="publish-checkpoint"
                              [disabled]="!canPublish()"
                              (click)="reviewCheckpoint(sim, version)"
                            >
                              Publish
                            </button>
                          }
                          @if (version.isPublished && sim.canEdit) {
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm"
                              data-testid="hide-version"
                              [disabled]="!canPublish()"
                              [attr.aria-label]="'Hide v' + version.versionNumber"
                              (click)="hideVersion(sim, version)"
                            >
                              Hide
                            </button>
                          }
                          @if (sim.versions.length > 1 || hasChanges()) {
                            <button
                              type="button"
                              class="btn btn-ghost btn-sm shrink-0"
                              (click)="openVersion(version.id, 'changes')"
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

                <section class="card border-danger-fg/25">
                  <h2 class="section-title">Delete this simulation</h2>
                  <p class="mt-1 text-sm text-fg-2">
                    Nobody can open it any more, and its runs still going are canceled. You can
                    restore it for 30 days.
                  </p>
                  <button
                    type="button"
                    (click)="deleteSimulation()"
                    [disabled]="deleting()"
                    class="btn btn-danger-subtle btn-sm mt-4"
                  >
                    Delete simulation
                  </button>
                </section>
              }
            </div>
          }
        </div>
      </div>
    </div>

    @if (versionDialog(); as shown) {
      @if (simulationStore.currentSimulation(); as sim) {
        <app-version-dialog
          [simulationId]="sim.id"
          [versions]="sim.versions"
          [versionId]="shown.id"
          [initialView]="shown.view"
          [editorCode]="currentCode()"
          [editorUnsaved]="hasChanges()"
          [restorable]="true"
          (restore)="restoreVersion($event)"
          (closed)="versionDialog.set(null)"
        />
      }
    }

    @if (conflict(); as shown) {
      <app-draft-conflict
        [theirs]="shown.newest.currentSourceCode"
        [mine]="shown.mine"
        [saves]="!shown.restores"
        (takeTheirs)="takeTheirs()"
        (keepMine)="keepMine()"
        (closed)="conflict.set(null)"
      />
    } @else if (readme.theirs() !== null) {
      <app-draft-conflict
        of="readme"
        [theirs]="readme.theirs()!"
        [mine]="readme.text()"
        (takeTheirs)="readme.takeTheirs()"
        (keepMine)="readme.keepMine()"
        (closed)="readme.theirs.set(null)"
      />
    }

    @if (checkpoint(); as selected) {
      <app-confirm-dialog
        [title]="'Publish checkpoint v' + selected.version.versionNumber + '?'"
        [message]="selected.message"
        confirmLabel="Publish version"
        [destructive]="false"
        [busy]="publishing()"
        (confirmed)="publishCheckpoint()"
        (cancelled)="checkpoint.set(null)"
      />
    }

    @if (publishPreview(); as sim) {
      <app-publish-dialog
        [simulation]="sim"
        [failure]="publishFailure()"
        [busy]="publishing()"
        (confirmed)="confirmPublish($event)"
        (cancelled)="closePublishModal()"
      />
    }

    @if (sharing()) {
      @if (simulationStore.currentSimulation(); as sim) {
        <app-share-simulation [simulation]="sim" (closed)="sharing.set(false)" />
      }
    }

    @if (editInfoModalOpen()) {
      <app-dialog
        heading="Edit details"
        [busy]="savingInfo()"
        testId="edit-details"
        (closed)="closeEditInfoModal()"
      >
        <form class="contents" (ngSubmit)="saveSimulationInfo()">
          <fieldset class="dialog-body min-w-0" [disabled]="savingInfo()">
            <div class="field">
              <label for="edit-name" class="label">Name</label>
              <input
                id="edit-name"
                name="name"
                type="text"
                class="input"
                maxlength="200"
                [ngModel]="editInfoName()"
                (ngModelChange)="editInfoName.set($event)"
              />
            </div>
            <div class="field">
              <label for="edit-description" class="label"
                >Description <span class="font-normal text-fg-3">(optional)</span></label
              >
              <textarea
                id="edit-description"
                name="description"
                rows="3"
                class="textarea"
                maxlength="1000"
                [ngModel]="editInfoDescription()"
                (ngModelChange)="editInfoDescription.set($event)"
                placeholder="What the simulation models"
              ></textarea>
            </div>
            <div class="field">
              <label for="edit-github" class="label"
                >Python file on GitHub <span class="font-normal text-fg-3">(optional)</span></label
              >
              <input
                id="edit-github"
                name="github"
                type="url"
                class="input"
                autocomplete="off"
                placeholder="https://github.com/owner/repository/blob/main/sim.py"
                aria-describedby="edit-github-hint"
                [attr.aria-invalid]="!editInfoLinkValid()"
                [ngModel]="editInfoGitHub()"
                (ngModelChange)="editInfoGitHub.set($event)"
              />
              <p id="edit-github-hint" class="hint" [class.text-danger-fg]="!editInfoLinkValid()">
                {{
                  editInfoLinkValid()
                    ? 'Where its code comes from, to get newer versions. Everyone who can open the simulation sees it.'
                    : gitHubHint
                }}
              </p>
            </div>
            @if (openToEveryone()) {
              <p class="hint">Everyone can open this simulation, and sees the change at once.</p>
            }
          </fieldset>
          <div class="dialog-footer">
            <button type="button" (click)="closeEditInfoModal()" class="btn btn-ghost">
              Cancel
            </button>
            <button
              type="submit"
              [disabled]="savingInfo() || !editInfoName().trim() || !editInfoLinkValid()"
              class="btn btn-primary"
            >
              @if (savingInfo()) {
                <span class="spinner spinner-sm"></span>
                Saving…
              } @else {
                Save changes
              }
            </button>
          </div>
        </form>
      </app-dialog>
    }

    @if (batchRunOpen()) {
      <app-batch-run-dialog
        [schema]="runSchema()"
        [values]="startValues()"
        [changes]="liveChanges()"
        [defaultSteps]="defaultSteps()"
        [defaultDt]="defaultDt()"
        [initialSteps]="livePlayer()?.steps() ?? null"
        [initialDt]="livePlayer()?.dt() ?? null"
        [initialSeed]="serverSeed()"
        (confirmed)="startBatchRun($event)"
        (dismissed)="batchRunOpen.set(false)"
      />
    }

    @if (replaying(); as run) {
      <app-replay-dialog
        [run]="run"
        [simulation]="simulationStore.currentSimulation()"
        [paramsSchema]="replaySchema()"
        [comments]="true"
        (closed)="replaying.set(null)"
      />
    }
  `,
})
export class SimulationEditPageComponent implements OnInit, OnDestroy {
  private readonly browserActions = inject(BrowserActions);
  readonly gallery = inject(GalleryHistory);
  readonly id = input.required<string>();

  readonly simulationStore = inject(SimulationStore);
  readonly readme = inject(ReadmeDraft);
  readonly kept = inject(UnsavedCopy);
  private readonly pageTitle = inject(PageTitle);
  readonly workspaces = inject(WorkspaceService);
  private readonly api = inject(ApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly thumbnails = inject(ThumbnailService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly toast = inject(ToastService);
  private readonly unsaved = inject(UnsavedChanges);
  private readonly confirm = inject(ConfirmService);
  private readonly config = inject(APP_CONFIG);
  readonly aiState = inject(AiStateService);

  private readonly codeEditor = viewChild(CodeEditorComponent);
  readonly livePlayer = viewChild(LivePlayerComponent);
  private readonly runsPanel = viewChild(RunsPanelComponent);
  private readonly filesPanel = viewChild(FilesPanelComponent);
  /** The current version's data files: the Files tab's, and what runs in the browser get. */
  readonly dataFiles = inject(DataFilesStore);

  /** The server has a cloudrunner: checks, and server runs (which the plan may still not include). */
  readonly serverEnabled = this.config.settings.runs.onServer;
  readonly savedRunsEnabled = this.config.settings.runs.saved;
  /** Runs can exist: server runs, or saved browser runs. */
  readonly runsEnabled = this.serverEnabled || this.savedRunsEnabled;
  readonly quickLimit = `${this.config.settings.runs.quickTimeLimitSeconds} s`;
  readonly runsEmptyText = this.serverEnabled
    ? 'No runs yet. Start a quick or batch run on the server, or save a run from the player.'
    : 'No runs yet. Save a run from the player and it shows up here, ready to replay.';

  /** Server runs are on for the server and in the workspace's plan. */
  get serverRunsAvailable(): boolean {
    return this.workspaces.serverRunsAvailable();
  }
  get serverRunsMessage(): string {
    return this.workspaces.serverRunsUnavailableMessage();
  }

  readonly tabs = computed<{ id: Tab; label: string }[]>(() => [
    { id: 'player', label: 'Player' },
    ...(this.runsEnabled ? [{ id: 'runs' as const, label: 'Runs' }] : []),
    ...(this.serverEnabled ? [{ id: 'sweeps' as const, label: 'Sweeps' }] : []),
    ...(this.dataFiles.enabled ? [{ id: 'files' as const, label: 'Files' }] : []),
    { id: 'comments', label: 'Comments' },
    { id: 'info', label: 'Info' },
  ]);
  readonly activeTab = signal<Tab>('player');
  /** The Sweeps tab has been opened (its panel loads then, and stays). */
  readonly sweepsOpened = signal(false);
  /** The left-hand panel: the code, or the assistant that writes it. */
  readonly codeTabs = computed<{ id: CodeTab; label: string; working?: boolean }[]>(() => [
    { id: 'code', label: 'Code' },
    ...(this.workspaces.aiAvailable()
      ? [{ id: 'ai' as const, label: 'Chaox AI', working: this.aiState.streaming() }]
      : []),
  ]);
  readonly codeTab = signal<CodeTab>('code');
  /** Phones and tablets: the left-hand panel instead of the right-hand one. */
  readonly mobileCode = signal(false);
  /** Wide screens: the code is hidden, so the picture and the parameters have the whole window. */
  readonly playView = signal(false);

  readonly localCode = signal<string | null>(null);
  readonly saveFailure = signal<string | null>(null);
  /** The code was saved somewhere else meanwhile: theirs and mine, until the person chose one. */
  readonly conflict = signal<{
    newest: SimulationDetail;
    mine: string;
    /** Mine is the kept copy of an earlier visit. */
    restores?: boolean;
  } | null>(null);
  readonly serverMenuOpen = signal(false);
  readonly batchRunOpen = signal(false);
  readonly startingServerRun = signal(false);
  readonly replaying = signal<Run | null>(null);
  readonly publishing = signal(false);

  readonly checking = signal(false);
  private readonly checked = signal<{
    source: string;
    files: string;
    revision?: string | null;
  } | null>(null);
  readonly checkShown = computed(() => {
    const input = this.checked();
    return (
      !!input &&
      input.source === this.currentCode() &&
      input.files === this.dataFiles.fingerprint() &&
      input.revision === this.simulationStore.currentSimulation()?.draftRevision
    );
  });
  readonly checkResult = signal<CheckResult | null>(null);
  readonly checkError = signal<string | null>(null);
  readonly liveFailure = signal<SimulationError | null>(null);
  /** A data file the code reads and the version doesn't have: the last run's or the check's (C16 `data_file`). */
  readonly missingDataFile = computed(
    () =>
      this.liveFailure()?.data_file ??
      (this.checkShown()
        ? (this.checkResult()?.problems.find((problem) => problem.data_file)?.data_file ?? null)
        : null)
  );

  /** The version dialog: which version, on its code or its changes. */
  readonly versionDialog = signal<{ id: string; view: 'code' | 'changes' } | null>(null);
  readonly checkpoint = signal<{
    sim: SimulationDetail;
    version: SimulationVersion;
    message: string;
  } | null>(null);
  readonly publishPreview = signal<SimulationDetail | null>(null);
  readonly publishFailure = signal<string | null>(null);
  readonly sharing = signal(false);
  readonly openToEveryone = computed(() => {
    const sim = this.simulationStore.currentSimulation();
    return !!sim && openToEveryone(sim);
  });
  readonly editInfoModalOpen = signal(false);
  readonly editInfoName = signal('');
  readonly editInfoDescription = signal('');
  readonly editInfoGitHub = signal('');
  readonly editInfoLinkValid = computed(
    () => !this.editInfoGitHub().trim() || parseGitHubLink(this.editInfoGitHub()) !== null
  );
  readonly gitHubHint = GITHUB_LINK_HINT;
  readonly savingInfo = signal(false);
  readonly deleting = signal(false);

  readonly currentCode = computed(
    () => this.localCode() ?? this.simulationStore.currentSourceCode()
  );
  readonly hasChanges = computed(() => {
    const local = this.localCode();
    return local !== null && local !== this.simulationStore.currentSourceCode();
  });
  readonly canPublish = computed(() => {
    const sim = this.simulationStore.currentSimulation();
    return (
      !!sim &&
      sim.id === this.id() &&
      sim.canEdit &&
      sim.versions.some((v) => !v.isLocked) &&
      !this.hasChanges() &&
      !this.simulationStore.saving() &&
      !this.publishing() &&
      !this.filesPanel()?.uploading() &&
      !this.filesPanel()?.deleting() &&
      (!this.dataFiles.enabled ||
        (this.dataFiles.files() !== null && !this.dataFiles.loading() && !this.dataFiles.error()))
    );
  });

  readonly isRunning = computed(() => this.livePlayer()?.isRunning() ?? false);
  readonly runReady = computed(() => {
    const phase = this.livePlayer()?.phase();
    return !!phase && phase !== 'starting' && !!this.currentCode();
  });

  /** The live run of the code in the editor, if it ran (its schema and values are the freshest). */
  private readonly liveInfo = computed(
    () => this.livePlayer()?.infoFor(this.currentCode()) ?? null
  );
  readonly liveValues = computed(() => (this.liveInfo() ? this.livePlayer()!.values() : null));
  /** What that run started with and what changed while it went on: a server run repeats both. */
  readonly startValues = computed(() => this.liveInfo()?.values ?? null);
  readonly liveChanges = computed(() => this.liveInfo()?.changes ?? []);
  /** The seed for a server run: the one set for the next run, else that of the run whose changes it repeats. */
  readonly serverSeed = computed(
    () =>
      this.livePlayer()?.seed() ?? (this.liveChanges().length > 0 ? this.liveInfo()!.seed : null)
  );
  /** Parameter ranges can depend on files read while importing the model. */
  private readonly savedSchema = computed(() => {
    const sim = this.simulationStore.currentSimulation();
    if (!sim?.currentParamsSchema) return null;
    if (this.dataFiles.enabled) {
      const draft = sim.versions.find((v) => !v.isLocked);
      if (
        !this.dataFiles.files() ||
        fingerprint(sortFiles(draft?.dataFiles ?? [])) !== this.dataFiles.fingerprint()
      )
        return null;
    }
    return sim.currentParamsSchema;
  });
  /** The parameters of the code in the editor: the live run's, else the saved schema (when the code is saved). */
  readonly runSchema = computed<ParamJSON[]>(
    () => this.liveInfo()?.params ?? (this.hasChanges() ? null : this.savedSchema()) ?? []
  );
  readonly defaultSteps = computed(() => this.liveInfo()?.settings.steps ?? null);
  readonly defaultDt = computed(() => this.liveInfo()?.settings.dt ?? null);
  readonly replaySchema = computed(() => this.savedSchema() ?? null);
  /** What a sweep of the editor's code can vary: as `runSchema`, but null while it isn't known. */
  readonly sweepSchema = computed<ParamJSON[] | null>(
    () => this.liveInfo()?.params ?? (this.hasChanges() ? null : this.savedSchema()) ?? null
  );
  /** The metric channels the live run of the editor's code emitted. */
  readonly liveMetrics = computed(() => {
    const channels = this.liveInfo()?.channels;
    if (!channels) return null;
    return channels.order.filter((name) => channels.items[name]?.kind === 'metric');
  });
  /** The result numbers that say how far a metric is from what was measured of it (C1). */
  readonly liveErrors = computed(() => {
    const items = this.liveInfo()?.channels.items ?? {};
    return (this.liveMetrics() ?? [])
      .filter((name) => items[name]?.['measured'])
      .map((name) => `${name} error`);
  });

  readonly versionNumbers = computed(() =>
    Object.fromEntries(
      (this.simulationStore.currentSimulation()?.versions ?? []).map((v) => [v.id, v.versionNumber])
    )
  );
  readonly savedParamsText = computed(() => {
    const schema = this.savedSchema();
    if (!schema) return 'not known yet (run or check the saved code)';
    if (schema.length === 0) return 'none';
    return schema.map((param) => param.name).join(', ');
  });

  /** The live run's failure and the check's problems, on their lines. */
  readonly markers = computed<LineMarker[]>(() => {
    const markers: LineMarker[] = [];
    const failure = this.liveFailure();
    if (failure?.line)
      markers.push({ line: failure.line, severity: 'error', message: failure.message });
    if (this.checkShown()) {
      for (const problem of this.checkResult()?.problems ?? []) {
        if (problem.line)
          markers.push({
            line: problem.line,
            severity: problem.severity,
            message: problem.message,
          });
      }
    }
    return markers;
  });

  constructor() {
    trackUnsavedChanges({ dirty: () => this.codeUnsaved(), save: () => this.saveCode() });
    trackUnsavedChanges({
      dirty: () => this.deletedId !== this.id() && !this.kept.stays() && this.readme.unsaved(),
      save: () => this.readme.save(),
    });
    // Without a save: it can change who sees the simulation, which isn't done in passing.
    trackUnsavedChanges(() => this.detailsUnsaved());
    effect(() => {
      const simulation = this.simulationStore.currentSimulation();
      if (simulation?.id !== this.id() || !simulation.canEdit) return;
      const unsaved = {
        code: this.hasChanges() ? this.currentCode() : null,
        readme: this.readme.unsaved() ? this.readme.text() : null,
        base: simulation.currentSourceCode,
      };
      untracked(() => this.kept.keep(simulation, unsaved));
    });
    // The tab, the history and a bookmark name the simulation.
    effect(() => {
      const simulation = this.simulationStore.currentSimulation();
      if (simulation?.id === this.id()) this.pageTitle.set(simulation.name);
    });
    // The current version's data files (uploads go to it), loaded at once: the first browser run waits for them.
    effect(() => this.dataFiles.bind(this.id(), null));

    // Viewers get the read-only page; a link with another workspace's slug moves to the simulation's own.
    effect(() => {
      const sim = this.simulationStore.currentSimulation();
      if (!sim || sim.id !== this.id()) return;
      const slug = this.route.parent?.snapshot.paramMap.get('slug');
      untracked(() => {
        if (!sim.canEdit) {
          void this.router.navigate(['/simulations', sim.id], {
            queryParamsHandling: 'preserve',
            replaceUrl: true,
          });
        } else if (sim.workspaceSlug && slug && sim.workspaceSlug !== slug) {
          void this.router.navigate(['/w', sim.workspaceSlug, 'simulations', sim.id], {
            queryParamsHandling: 'preserve',
            replaceUrl: true,
          });
        }
      });
    });

    // A new simulation that was described instead of written: Chaox AI starts on it as soon as the editor has it.
    effect(() => {
      const id = this.id();
      if (this.simulationStore.currentSimulation()?.id !== id) return;
      untracked(() => {
        const prompt = this.aiState.takeOpening(id);
        if (!prompt || !this.workspaces.aiAvailable()) return;
        this.showCode('ai');
        this.aiState.send(prompt, this.aiContext());
      });
    });
  }

  ngOnInit(): void {
    this.reload();
    // A link to a sweep (`?sweep=<id>`): the Sweeps tab opens it.
    if (this.serverEnabled && this.route.snapshot.queryParamMap.has('sweep'))
      this.selectTab('sweeps');
    else if (draftCommentsAsked(this.route)) this.selectTab('comments');
    this.aiState.bind(this.id());
  }

  reload(): void {
    this.simulationStore.loadSimulation(this.id()).subscribe();
  }

  /** Leaving the editor stops the agent's turn (the server cancels its runs); the conversation stays for a return. */
  ngOnDestroy(): void {
    this.aiState.stop();
  }

  /** ⌘↵ / Ctrl+Enter runs (or pauses) in the browser. */
  @HostListener('document:keydown', ['$event'])
  onKeydown(event: KeyboardEvent): void {
    // The code editor handles its own ⌘↵ (and stops it); this is for the rest of the page.
    if (event.defaultPrevented) return;
    if (
      event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      !event.altKey &&
      !document.querySelector('[aria-modal="true"]')
    ) {
      event.preventDefault();
      this.toggleRun();
    }
  }

  private codeUnsaved(): boolean {
    return this.deletedId !== this.id() && !this.kept.stays() && this.hasChanges();
  }

  private detailsUnsaved(): boolean {
    const sim = this.simulationStore.currentSimulation();
    return (
      this.deletedId !== this.id() &&
      this.editInfoModalOpen() &&
      !!sim &&
      (this.editInfoName() !== sim.name ||
        this.editInfoDescription() !== (sim.description ?? '') ||
        this.editInfoGitHub() !== (sim.gitHubUrl ?? ''))
    );
  }

  selectTab(tab: Tab): void {
    this.activeTab.set(tab);
    this.mobileCode.set(false);
    if (tab === 'sweeps') this.sweepsOpened.set(true);
  }

  showCode(tab: CodeTab = 'code'): void {
    this.codeTab.set(tab);
    this.mobileCode.set(true);
    this.playView.set(false);
  }

  /** The player is what the whole window is for, so it shows whichever tab was open. */
  togglePlayView(): void {
    this.playView.set(!this.playView());
    if (this.playView()) this.selectTab('player');
  }

  onCodeChange(code: string): void {
    this.localCode.set(code);
  }

  /** Other code for the editor, unsaved and undoable there. */
  private replaceCode(code: string): void {
    if (!this.codeEditor()?.replaceCode(code)) this.localCode.set(code);
    this.showCode();
  }

  goToLine(line: number): void {
    this.showCode();
    // On phones the editor was hidden; let it show before moving its cursor.
    setTimeout(() => this.codeEditor()?.goToLine(line));
  }

  // ---------------------------------------------------------------------------
  // Running in the browser
  // ---------------------------------------------------------------------------

  toggleRun(): void {
    const player = this.livePlayer();
    if (!player || !this.runReady()) return;
    if (player.isRunning()) {
      player.pause();
      return;
    }
    this.activeTab.set('player');
    this.mobileCode.set(false);
    player.run();
  }

  /** Runs a sweep's point in the player: its values, seed, steps and dt. */
  runWith(settings: RunWith): void {
    const player = this.livePlayer();
    if (!player || !this.runReady()) {
      this.toast.info('The player is still starting. Try again in a moment.');
      return;
    }
    const known = this.sweepSchema()?.map((param) => param.name);
    const params = Object.entries(settings.params).filter(
      ([name]) => known?.includes(name) ?? true
    );
    this.activeTab.set('player');
    this.mobileCode.set(false);
    player.runWith({ ...settings, params: Object.fromEntries(params) });
  }

  /** The runs that this page started or saved. The list also shows those of colleagues and API keys. */
  private readonly ownRuns = new Set<string>();

  onRunSaved(run: Run): void {
    this.ownRuns.add(run.id);
    this.runsPanel()?.upsert(run);
  }

  /** A browser run completed: a private simulation without a picture gets its last frame as one. */
  onBrowserRunCompleted(): void {
    const player = this.livePlayer();
    if (!player) return;
    void this.thumbnails.auto(this.simulationStore.currentSimulation(), async () =>
      this.thumbnails.fromFiles((await player.recording()).files)
    );
  }

  /** A server run (or a saved one) completed: the same, from its recording through the API. */
  onServerRunEnded(run: Run): void {
    const simulation = this.simulationStore.currentSimulation();
    if (simulation?.id !== run.simulationId) return;
    if (this.ownRuns.delete(run.id)) this.browserActions.count('execution_completed');
    void this.thumbnails.auto(simulation, async () => this.thumbnails.sourceOf(run));
  }

  // ---------------------------------------------------------------------------
  // Saving and publishing
  // ---------------------------------------------------------------------------

  /**
   * Saves the code. When the player's last run was of exactly this code, the parameter schema it reported goes
   * with it (with the runtime's version); otherwise the server keeps or clears the stored schema. Resolves to whether
   * it was saved.
   */
  async saveCode(again = true): Promise<boolean> {
    if (!this.hasChanges() || this.simulationStore.saving()) return false;
    const code = this.currentCode();
    if (!code.trim() || this.simulationStore.currentSimulation()?.id !== this.id()) return false;
    this.saveFailure.set(null);
    const info = this.livePlayer()?.schemaFor(code);
    const files = this.dataFiles.enabled ? this.dataFiles.files() : undefined;
    const schema = info && files !== null ? { ...info, files } : undefined;
    return firstValueFrom(
      this.simulationStore.updateSourceCode(this.id(), code, schema).pipe(
        tap((success) => {
          if (
            success &&
            this.localCode() === code &&
            this.simulationStore.currentSourceCode() === code
          )
            this.localCode.set(null);
        }),
        switchMap((success) => {
          if (success) return of(true);
          if (again && this.simulationStore.outdated()) return this.saveOnNewest();
          this.saveFailure.set(this.simulationStore.saveError());
          return of(false);
        })
      )
    );
  }

  /**
   * The draft was changed somewhere else since it was read here. When that wasn't its code, the save goes on.
   * Otherwise the person chooses.
   */
  private async saveOnNewest(): Promise<boolean> {
    const base = this.simulationStore.currentSourceCode();
    const newest = await this.newestDraft();
    if (!newest) {
      this.saveFailure.set(this.simulationStore.saveError());
      return false;
    }
    if (newest.currentSourceCode !== base && newest.currentSourceCode !== this.currentCode()) {
      this.conflict.set({ newest, mine: this.currentCode() });
      return false;
    }
    await this.goOnFrom(newest);
    return !this.hasChanges() || this.saveCode(false);
  }

  /** The draft as it is saved now, or null when it can't be read. */
  private async newestDraft(): Promise<SimulationDetail | null> {
    const id = this.id();
    try {
      const newest = await firstValueFrom(this.api.getSimulation(id));
      return this.simulationStore.currentSimulation()?.id === id ? newest : null;
    } catch {
      return null;
    }
  }

  private async goOnFrom(newest: SimulationDetail): Promise<void> {
    this.simulationStore.patchCurrent(newest.id, newest);
    await this.dataFiles.refresh();
  }

  /** After a refusal because the draft changed: the newest one replaces it, unless something is unsaved here. */
  private async readAgain(): Promise<boolean> {
    const newest = await this.newestDraft();
    if (!newest || this.hasChanges()) return false;
    await this.goOnFrom(newest);
    return true;
  }

  async keepMine(): Promise<void> {
    const conflict = this.conflict();
    this.conflict.set(null);
    if (!conflict) return;
    if (conflict.restores) {
      this.putBack();
      return;
    }
    await this.goOnFrom(conflict.newest);
    await this.saveCode();
  }

  takeTheirs(): void {
    const conflict = this.conflict();
    this.conflict.set(null);
    if (!conflict) return;
    if (conflict.restores) {
      this.putBack(false);
      return;
    }
    void this.goOnFrom(conflict.newest);
    this.replaceCode(conflict.newest.currentSourceCode);
  }

  /** Brings back what an earlier visit didn't save. */
  restoreUnsaved(): void {
    const offer = this.kept.offer();
    const newest = this.simulationStore.currentSimulation();
    if (!offer || !newest) return;
    if (offer.code !== null && offer.base !== newest.currentSourceCode)
      this.conflict.set({ newest, mine: offer.code, restores: true });
    else this.putBack();
  }

  private putBack(withCode = true): void {
    const offer = this.kept.offer();
    this.kept.forget();
    if (offer?.readme != null) {
      this.readme.restore(offer.readme);
      this.selectTab('info');
    }
    if (withCode && offer?.code != null) this.replaceCode(offer.code);
  }

  openPublishModal(): void {
    if (!this.canPublish()) return;
    this.publishFailure.set(null);
    this.reviewDraft();
  }

  /** Captures the exact code, files and audience that the publish dialog shows, and that publishing asks for. */
  private reviewDraft(): void {
    const sim = this.simulationStore.currentSimulation()!;
    const files = this.dataFiles.enabled ? this.dataFiles.files() : null;
    this.publishPreview.set({
      ...sim,
      versions: sim.versions.map((v) =>
        v.isLocked ? v : { ...v, dataFiles: [...(files ?? v.dataFiles ?? [])] }
      ),
    });
  }

  closePublishModal(): void {
    if (!this.publishing()) this.publishPreview.set(null);
  }

  reviewCheckpoint(sim: SimulationDetail, version: SimulationVersion): void {
    if (!this.canPublish() || sim.id !== this.id()) return;
    const names = version.dataFiles?.map((f) => f.name).join(', ');
    const reach = sim.isPublic
      ? 'Anyone will be able to open this version immediately.'
      : 'Only this workspace can open it until someone makes this simulation public.';
    const content = names
      ? 'Code, notes and attached files will be published. Files include ' + names + '.'
      : 'Code and notes will be published.';
    this.checkpoint.set({
      sim,
      version,
      message: reach + ' ' + content + ' Your current draft stays unchanged.',
    });
  }

  publishCheckpoint(): void {
    const target = this.checkpoint();
    if (!target || !this.canPublish() || target.sim.id !== this.id()) return;
    this.publishing.set(true);
    this.simulationStore
      .publishCheckpoint(target.sim.id, target.version.id, target.sim.isPublic)
      .subscribe((success) => {
        this.publishing.set(false);
        this.checkpoint.set(null);
        // Otherwise the interceptor has said why.
        if (success) this.toast.success('Checkpoint published. The draft is unchanged.');
      });
  }

  /** Makes a published version a private checkpoint again, once the person has read what that ends. */
  async hideVersion(sim: SimulationDetail, version: SimulationVersion): Promise<void> {
    if (!this.canPublish() || sim.id !== this.id()) return;
    const name = `v${version.versionNumber}`;
    const only = published(sim.versions).length === 1;
    const sure = await this.confirm.ask({
      title: `Hide ${name}?`,
      message: sim.isPublic
        ? `Only this workspace can open ${name} then. Links and embeds of ${name} and its public replays stop working.${
            only
              ? ' No other version is published, so nobody else can open the simulation any more.'
              : ''
          } You can publish it again.`
        : `${name} becomes a private checkpoint: it stays in this workspace when you open the simulation to everyone. You can publish it again.`,
      confirmLabel: `Hide ${name}`,
    });
    if (!sure || !this.canPublish() || sim.id !== this.id()) return;
    this.simulationStore.hideVersion(sim.id, version.id).subscribe((success) => {
      if (success) this.toast.success(`${name} is hidden.`);
    });
  }

  confirmPublish(choice: PublishChoice): void {
    const sim = this.publishPreview();
    if (!sim || sim.id !== this.id() || this.publishing()) return;
    const files = sim.versions.find((v) => !v.isLocked)?.dataFiles ?? [];
    this.publishing.set(true);
    this.publishFailure.set(null);
    this.simulationStore
      .publishVersion(sim.id, {
        ...choice,
        expectedRevision: sim.draftRevision ?? undefined,
        expectedPublic: sim.isPublic,
        expectedFiles: Object.fromEntries(files.map((file) => [file.name, file.sha256])),
      })
      .subscribe((success) => {
        this.publishing.set(false);
        if (!success) {
          this.publishFailure.set(this.simulationStore.saveError());
          if (this.simulationStore.outdated()) void this.reviewAgain();
          return;
        }
        this.closePublishModal();
        this.toast.success('Version published. A new draft has been created.');
        // Now there is a page to send people to.
        if (choice.isPublic && !openToEveryone(sim)) this.sharing.set(true);
      });
  }

  private async reviewAgain(): Promise<void> {
    if (!(await this.readAgain()) || !this.publishPreview()) return;
    this.reviewDraft();
    this.publishFailure.set(
      'The draft was changed somewhere else. This is the newest one: look at it, then publish.'
    );
  }

  readonly savePublicHint = computed(() => {
    const sim = this.simulationStore.currentSimulation();
    if (!sim?.isPublic) return null;
    const published = latestPublished(sim.versions);
    return published
      ? `Only this workspace sees the draft. v${published.versionNumber} is public.`
      : 'Only this workspace can see the draft until you publish.';
  });

  // ---------------------------------------------------------------------------
  // The server: checks and runs
  // ---------------------------------------------------------------------------

  /** Checks the code in the editor on the server; a check of the saved code also updates its schema there. */
  runCheck(): void {
    if (this.checking()) return;
    const id = this.id();
    const sim = this.simulationStore.currentSimulation();
    if (sim?.id !== id) return;
    const changed = this.hasChanges();
    const source = this.currentCode();
    const revision = sim.draftRevision;
    const files = this.dataFiles.enabled ? this.dataFiles.files() : undefined;
    this.checked.set({ source, files: this.dataFiles.fingerprint(), revision });
    this.checkResult.set(null);
    this.checkError.set(null);
    // Its results show on the Player tab (the code's markers show anyway).
    this.activeTab.set('player');
    if (files === null) {
      this.checkError.set('Load the current file list in Files before checking the simulation.');
      return;
    }
    this.checking.set(true);
    // A local source override replaces the saved code, but still reads the draft's files.
    this.api
      .checkSimulation(id, {
        ...(changed ? { source } : revision ? { expectedRevision: revision } : {}),
        ...(files
          ? { expectedFiles: Object.fromEntries(files.map((file) => [file.name, file.sha256])) }
          : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.checking.set(false);
          if (!this.checkShown()) return;
          this.checkResult.set(result);
          if (!changed && result.params) {
            this.simulationStore.patchCurrent(
              id,
              {
                currentParamsSchema: result.params,
                ...(result.chaox ? { currentRuntimeVersion: result.chaox } : {}),
              },
              files
            );
          }
        },
        error: (error: unknown) => {
          this.checking.set(false);
          if (this.checkShown()) this.checkError.set(errorMessage(error));
          if (problemCode(error) === 'draft-conflict') void this.checkAgain();
        },
      });
  }

  private async checkAgain(): Promise<void> {
    if (await this.readAgain())
      this.toast.info(
        'The draft was changed somewhere else. The newest one is here now: check it again.'
      );
  }

  dismissCheck(): void {
    this.checked.set(null);
  }

  toggleServerMenu(): void {
    if (!this.explainServerRuns()) return;
    this.serverMenuOpen.update((open) => !open);
  }

  /** A quick run of the code in the editor, with the run settings and the player's parameter values. */
  async startQuickRun(): Promise<void> {
    this.serverMenuOpen.set(false);
    if (!this.explainServerRuns() || this.startingServerRun()) return;
    await this.createServerRun({ kind: 'quick', ...this.liveRunSettings() }, 'quick');
  }

  openBatchRun(): void {
    this.serverMenuOpen.set(false);
    if (!this.explainServerRuns()) return;
    this.batchRunOpen.set(true);
  }

  async startBatchRun(request: CreateRunRequest): Promise<void> {
    this.batchRunOpen.set(false);
    await this.createServerRun(request, 'batch');
  }

  // ---------------------------------------------------------------------------
  // Details, readme, versions, delete
  // ---------------------------------------------------------------------------

  /**
   * What the agent sees with each message: the editor's code (saved or not), the player's values and settings, the
   * simulation (its test runs are drafts of it) and how the last run went: the player's failure, else the agent's
   * latest run.
   */
  readonly aiContext = computed<AgentContext>(() => {
    const player = this.livePlayer();
    const failure = this.liveFailure();
    const latest = this.aiState.latestRun();
    const settings: NonNullable<AgentContext['settings']> = {};
    const steps = player?.steps() ?? this.defaultSteps();
    const dt = player?.dt() ?? this.defaultDt();
    const seed = player?.seed() ?? null;
    if (steps !== null) settings.steps = steps;
    if (dt !== null) settings.dt = dt;
    if (seed !== null) settings.seed = seed;
    return {
      code: this.currentCode(),
      simulationId: this.id(),
      ...(this.liveValues() ? { params: this.liveValues()! } : {}),
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
      ...(failure
        ? { lastRun: { kind: 'browser' as const, status: 'failed' as const, error: failure } }
        : latest
          ? { lastRun: { runId: latest.runId, status: latest.status } }
          : {}),
    };
  });

  /** "Apply to editor": the agent's code replaces the editor's, unsaved (and undoable there). */
  applyAiCode(code: string): void {
    this.replaceCode(code);
    this.toast.success('Applied to the editor. Run it, then save to keep it.');
  }

  watchAiRun(id: string): void {
    this.api.getRun(id).subscribe({
      next: (run) => this.replaying.set(run),
      error: (error) =>
        reportRequestError(error, this.toast, this.workspaces, "The run couldn't be loaded."),
    });
  }

  readonly currentVersionNumber = computed(() => {
    const versions = this.simulationStore.currentSimulation()?.versions ?? [];
    if (versions.length === 0) return 0;
    return (
      versions.find((v) => !v.isLocked)?.versionNumber ??
      Math.max(...versions.map((v) => v.versionNumber))
    );
  });

  readonly currentVersionIsLocked = computed(() => {
    const versions = this.simulationStore.currentSimulation()?.versions ?? [];
    return versions.length > 0 && !versions.some((v) => !v.isLocked);
  });

  readonly versionsNewestFirst = computed(() =>
    newestFirst(this.simulationStore.currentSimulation()?.versions ?? [])
  );

  openVersion(versionId: string, view: 'code' | 'changes' = 'code'): void {
    this.versionDialog.set({ id: versionId, view });
  }

  /**
   * "Open in editor": the version's code replaces the editor's, unsaved and undoable there (like Apply to editor), so
   * restoring it is an ordinary save. Data files aren't restored: the draft keeps its own.
   */
  restoreVersion({ code, versionNumber }: VersionRestore): void {
    this.versionDialog.set(null);
    this.replaceCode(code);
    this.toast.success(
      `v${versionNumber}'s code is in the editor, unsaved. Save to keep it; the data files stay the draft's.`
    );
  }

  /** GitHub's code replaces the editor's, unsaved and undoable there. */
  useLatestCode(code: string): void {
    this.replaceCode(code);
    this.toast.success("GitHub's latest code is in the editor, unsaved. Save to keep it.");
  }

  openEditInfoModal(): void {
    const sim = this.simulationStore.currentSimulation();
    if (!sim) return;
    this.editInfoName.set(sim.name);
    this.editInfoDescription.set(sim.description ?? '');
    this.editInfoGitHub.set(sim.gitHubUrl ?? '');
    this.editInfoModalOpen.set(true);
  }

  /** Cancel, Escape, the backdrop and the close button; ignored while the details are being saved. */
  closeEditInfoModal(): void {
    if (!this.savingInfo()) this.editInfoModalOpen.set(false);
  }

  async saveSimulationInfo(): Promise<void> {
    if (this.savingInfo() || !this.editInfoName().trim() || !this.editInfoLinkValid()) return;
    const simId = this.id();
    const sim = this.simulationStore.currentSimulation();
    if (sim?.id !== simId) return;
    this.savingInfo.set(true);
    try {
      const name = this.editInfoName().trim();
      const description = this.editInfoDescription() || undefined;
      const file = parseGitHubLink(this.editInfoGitHub());
      const url = file ? gitHubUrl(file) : undefined;
      await firstValueFrom(
        this.api.updateSimulationInfo(simId, { name, description, gitHubUrl: url })
      );
      this.simulationStore.patchCurrent(simId, {
        name,
        description: description ?? null,
        gitHubUrl: url ?? null,
      });
      this.savingInfo.set(false);
      this.closeEditInfoModal();
      this.toast.success('Details saved.');
    } catch {
      // The error interceptor explained it.
      this.savingInfo.set(false);
    }
  }

  /** The simulation just deleted here: what is still unsaved in it isn't asked about again. */
  private deletedId: string | null = null;

  /** Moves the simulation to the workspace's Deleted list and leaves the editor. */
  async deleteSimulation(): Promise<void> {
    const id = this.id();
    const sim = this.simulationStore.currentSimulation();
    const slug = this.workspaces.current()?.slug;
    if (this.deleting() || sim?.id !== id || !slug || !(await this.unsaved.confirmLeave())) return;
    this.deleting.set(true);
    try {
      await firstValueFrom(this.api.deleteSimulation(id));
    } catch {
      // The error interceptor explained it.
      return;
    } finally {
      this.deleting.set(false);
    }
    this.deletedId = id;
    const { api, router } = this;
    this.toast.undo(`${sim.name} is deleted.`, async () => {
      try {
        await firstValueFrom(api.restoreSimulation(id));
        await router.navigate(['/w', slug, 'simulations', id]);
      } catch {
        // The error interceptor explained it. It stays in the Deleted list.
      }
    });
    await router.navigate(['/w', slug, 'simulations']);
  }

  // ---------------------------------------------------------------------------

  /** Server runs are possible here; if not, says why (with the plan's upgrade link when there is one). */
  private explainServerRuns(): boolean {
    if (this.serverRunsAvailable) return true;
    const upgrade = this.workspaces.accountUrl('upgrade');
    if (this.config.settings.runs.onServer && upgrade) {
      this.toast.warning(this.serverRunsMessage, 6000, [{ label: 'Upgrade', href: upgrade }]);
    } else {
      this.toast.info(this.serverRunsMessage, 6000);
    }
    return false;
  }

  /** The browser run's settings and values, for a server run of the same code. */
  private liveRunSettings(): CreateRunRequest {
    const player = this.livePlayer();
    const steps = player?.steps() ?? null;
    const dt = player?.dt() ?? null;
    const seed = this.serverSeed();
    const info = this.liveInfo();
    const names = new Set((info?.params ?? []).map((param: ParamJSON) => param.name));
    const values: ParamValues = info?.values ?? {};
    const params: ParamValues = Object.fromEntries(
      Object.entries(values).filter(([name]) => names.has(name))
    );
    return {
      ...(steps !== null ? { steps } : {}),
      ...(dt !== null ? { dt } : {}),
      ...(seed !== null ? { seed } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {}),
      ...(info?.changes.length ? { changes: info.changes } : {}),
    };
  }

  /**
   * Starts a server run of the code in the editor: unsaved code goes as `source`, saved code runs as the current
   * version. A quick run's request waits for it (up to the server's wait), a batch run's answers at once; the
   * runs list then follows it. Plan, usage and availability problems are shown by the error interceptor.
   */
  private async createServerRun(request: CreateRunRequest, kind: 'quick' | 'batch'): Promise<void> {
    const id = this.id();
    const body: CreateRunRequest = {
      ...request,
      kind,
      ...(this.hasChanges() ? { source: this.currentCode() } : {}),
    };
    this.startingServerRun.set(true);
    this.selectTab('runs');
    const panel = () => this.runsPanel();
    panel()?.pending.set(kind);
    try {
      const run = await firstValueFrom(this.api.createRun(id, body));
      if (this.id() !== id) return;
      this.ownRuns.add(run.id);
      panel()?.upsert(run);
      if (run.status === 'completed')
        this.toast.success(kind === 'quick' ? 'Quick run completed.' : 'Batch run completed.');
      else if (kind === 'batch')
        this.toast.success('Batch run started. It shows up here as it goes.');
    } catch {
      // The interceptor showed the problem (plan, usage, server runs off, invalid settings).
    } finally {
      panel()?.pending.set(null);
      this.startingServerRun.set(false);
    }
  }
}
