import {
  DOCUMENT,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { LoadMore } from '@jagveerllc/platform/lists';
import { APP_CONFIG } from '@/core/settings';
import { ApiService } from '@/core/services/api.service';
import { ToastService, ConfirmDialogComponent, LoadErrorComponent } from '@jagveerllc/platform/ui';
import { liveList } from '@/core/live-list';
import { WorkspaceService } from '@/core/workspace.service';
import { CopyFallbackComponent } from '@/features/simulations/copy-fallback.component';
import type { Run, SimulationError } from '@/api/types';
import { EndNoticeComponent } from '@/features/simulations/end-notice.component';
import { ReplayDialogComponent } from '@/features/simulations/replay-dialog.component';
import { RunExportMenuComponent } from '@/features/simulations/run-export-menu.component';
import { RunNameDialogComponent } from '@/features/simulations/run-name-dialog.component';
import { RunNoteComponent } from '@/features/simulations/run-note.component';
import { RunFilterState, RunFiltersComponent } from '@/features/simulations/run-filters.component';
import {
  errorWhere,
  isActiveRun,
  isEmptyRunFilter,
  type RunSourceFilter,
  runError,
  runFacts,
  runKindLabel,
  runOriginLabel,
  runOriginTitle,
  runStatusBadge,
  runStatusLabel,
  summaryEntries,
} from '@/features/simulations/runs';
import {
  LLM_CAPPED_TITLE,
  llmCallsText,
  llmCallsTitle,
  llmCapped,
} from '@/features/simulations/run-llm';
import { SaveRunDialogComponent } from './save-run-dialog.component';
import { ScratchSweepsComponent } from '@/features/sweeps/scratch-sweeps.component';

/**
 * A workspace's scratch runs (C13): code an agent ran without saving it as a simulation, over MCP or through the
 * AI assistant. Members see them (they're never public), filter them, replay and export them; Members, Admins
 * and Owners name them, delete them, or save one's code as a new private simulation. Runs that haven't ended are
 * polled.
 */
@Component({
  selector: 'app-agent-runs-page',
  imports: [
    CopyFallbackComponent,
    RouterLink,
    ConfirmDialogComponent,
    EndNoticeComponent,
    LoadErrorComponent,
    LoadMore,
    ReplayDialogComponent,
    RunExportMenuComponent,
    RunFiltersComponent,
    RunNameDialogComponent,
    RunNoteComponent,
    SaveRunDialogComponent,
    ScratchSweepsComponent,
    RegionDatePipe,
  ],
  template: `
    <div class="page">
      <div class="page-header">
        <div>
          <h1 class="page-title">Agent runs</h1>
          <p class="page-subtitle">
            {{ workspaces.current()?.name }} · Code that agents ran without saving it as a
            simulation. Replay it, or save it as one.
          </p>
        </div>
        <div class="page-actions">
          @if (canConnect) {
            <a routerLink="/connect" class="btn btn-secondary">Connect an assistant</a>
          }
        </div>
      </div>

      @if (hadRuns() || filters.touched() || runs().length > 0) {
        <app-run-filters
          class="mb-4"
          [state]="filters"
          [sources]="sources"
          [loading]="list.loading() && runs().length > 0"
        />
      }

      @if (list.loading() && runs().length === 0) {
        <div class="flex justify-center py-12">
          <div role="status">
            <div class="spinner text-accent-fg" aria-hidden="true"></div>
            <span class="sr-only">Loading…</span>
          </div>
        </div>
      } @else if (list.error(); as detail) {
        <app-load-error
          class="mb-3 block"
          compact
          message="The agent runs couldn't be loaded."
          [detail]="detail"
          (retry)="list.load()"
        />
      } @else if (runs().length === 0 && filters.active()) {
        <p class="py-6 text-center text-sm text-fg-3" data-testid="no-agent-runs" role="status">
          No agent runs match these filters.
        </p>
      } @else if (runs().length === 0) {
        <div class="panel empty-state" data-testid="no-agent-runs">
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
                d="M9.75 3.104v5.714a2.25 2.25 0 01-.659 1.591L5 14.5M9.75 3.104c-.251.023-.501.05-.75.082m.75-.082a24.301 24.301 0 014.5 0m0 0v5.714c0 .597.237 1.17.659 1.591L19.8 15.3M14.25 3.104c.251.023.501.05.75.082M19.8 15.3l-1.57.393A9.065 9.065 0 0112 15a9.065 9.065 0 00-6.23-.693L5 14.5m14.8.8l1.402 1.402c1.232 1.232.65 3.318-1.067 3.611A48.309 48.309 0 0112 21c-2.773 0-5.491-.235-8.135-.687-1.718-.293-2.3-2.379-1.067-3.61L5 14.5"
              />
            </svg>
          </div>
          <h2 class="empty-title">No agent runs yet</h2>
          <p class="empty-text">
            When an agent runs code in {{ workspaces.current()?.name }} without saving it first, the
            run shows up here.
          </p>
          @if (canConnect) {
            <a routerLink="/connect" class="btn btn-primary mt-6">Connect an assistant</a>
          }
        </div>
      }

      <ul #items class="space-y-3" aria-label="Agent runs">
        @for (run of runs(); track run.id) {
          <li
            class="panel px-4 py-3"
            data-testid="agent-run"
            [attr.data-status]="run.status"
            [attr.data-run-id]="run.id"
          >
            @if (run.name) {
              <p
                class="mb-2 truncate text-sm font-medium text-fg"
                [title]="run.name"
                data-testid="run-name"
              >
                {{ run.name }}
              </p>
            }
            <div class="flex flex-wrap items-center gap-2">
              <span class="badge" [class]="badge(run)">
                @if (active(run)) {
                  <span class="spinner spinner-sm"></span>
                }
                {{ statusLabel(run) }}
              </span>
              <span class="badge">{{ kindLabel(run) }}</span>
              @if (originLabel(run); as origin) {
                <span
                  class="badge badge-accent"
                  [title]="originTitle(run)"
                  data-testid="run-origin"
                  >{{ origin }}</span
                >
              }
              @if (llmCalls(run); as calls) {
                <span class="badge" [title]="llmTitle(run)" data-testid="run-llm-count">{{
                  calls
                }}</span>
              }
              @if (llmCapped(run)) {
                <span class="badge badge-warning" [title]="cappedTitle" data-testid="run-llm-capped"
                  >capped</span
                >
              }
              <span class="ml-auto text-xs text-fg-3" [title]="run.createdAtUtc">{{
                run.createdAtUtc | regionDate: 'monthDayTime'
              }}</span>
            </div>

            <p class="mono mt-2 text-xs text-fg-2">{{ facts(run) }}</p>

            @if (run.note) {
              <app-run-note class="mt-2" [note]="run.note" />
            }

            @if (summary(run); as entries) {
              @if (entries.length > 0) {
                <dl class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs" data-testid="run-summary">
                  @for (entry of entries; track entry[0]) {
                    <div class="flex min-w-0 gap-1.5">
                      <dt class="mono truncate text-fg-3">{{ entry[0] }}</dt>
                      <dd class="mono truncate text-fg">{{ entry[1] }}</dd>
                    </div>
                  }
                </dl>
              }
            }

            @if (error(run); as failure) {
              <p class="mt-2 text-xs text-danger-fg">{{ failureText(failure) }}</p>
            }

            <div class="mt-3 flex flex-wrap gap-1.5">
              @if (run.hasRecording) {
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid="replay-run"
                  (click)="replaying.set(run)"
                >
                  <svg fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                    <path
                      d="M6.3 2.84A1.5 1.5 0 004 4.11v11.78a1.5 1.5 0 002.3 1.27l9.344-5.891a1.5 1.5 0 000-2.538L6.3 2.841z"
                    />
                  </svg>
                  Replay
                </button>
                @if (canEdit()) {
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-testid="save-run"
                    (click)="saving.set(run)"
                  >
                    Save as simulation
                  </button>
                }
                <app-run-export-menu [run]="run" />
                <span class="badge self-center">Workspace only</span>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="copy-link"
                  title="Only workspace members can open this recording"
                  (click)="copyLink(run, fallback)"
                >
                  Copy run link
                </button>
                <app-copy-fallback #fallback [scope]="run.id" />
              }
              @if (canEdit()) {
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="name-run"
                  (click)="naming.set(run)"
                >
                  {{ run.name ? 'Rename' : 'Name' }}
                </button>
              }
              @if (canEdit() && active(run)) {
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  data-testid="cancel-run"
                  [disabled]="busy().has(run.id)"
                  (click)="cancel(run)"
                >
                  Cancel
                </button>
              }
              <app-end-notice kind="run" [item]="run" />
              @if (canEdit() && !active(run)) {
                <button
                  type="button"
                  class="btn btn-ghost btn-sm text-danger-fg"
                  data-testid="delete-run"
                  [disabled]="busy().has(run.id)"
                  (click)="deleting.set(run)"
                >
                  Delete
                </button>
              }
            </div>
          </li>
        }
      </ul>

      <app-load-more [list]="list" [within]="items" [quiet]="true" />

      <!-- Agents' scratch sweeps (C15), when there are some. -->
      <app-scratch-sweeps />
    </div>

    @if (replaying(); as run) {
      <app-replay-dialog
        [run]="run"
        [initialStep]="linkedStep()"
        [initialMetric]="linkedMetric()"
        (closed)="closeReplay()"
      />
    }

    @if (saving(); as run) {
      <app-save-run-dialog
        [run]="run"
        [slug]="slug()!"
        (closed)="saving.set(null)"
        (saved)="openSimulation($event)"
      />
    }

    @if (naming(); as run) {
      <app-run-name-dialog [run]="run" (closed)="naming.set(null)" (saved)="onNamed($event)" />
    }

    @if (deleting(); as run) {
      <app-confirm-dialog
        title="Delete this run?"
        message="Its recording is deleted with it. This can't be undone."
        confirmLabel="Delete run"
        (confirmed)="confirmDelete(run)"
        (cancelled)="deleting.set(null)"
      />
    }
  `,
})
export class AgentRunsPageComponent {
  readonly workspaces = inject(WorkspaceService);
  private readonly document = inject(DOCUMENT);
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly config = inject(APP_CONFIG);
  readonly appName = this.config.app.name;
  readonly canConnect =
    this.config.customization.features['connectors'] !== false &&
    this.config.customization.features['mcp'] !== false;

  readonly slug = computed(() => this.workspaces.current()?.slug ?? null);
  /** Delete runs and save them as simulations (not Viewers). */
  readonly canEdit = this.workspaces.canEdit;

  readonly list = liveList<Run>({
    fetch: (cursor) =>
      firstValueFrom(
        this.api.listWorkspaceRuns(this.slug()!, {
          ...this.filters.filter(),
          scratch: true,
          cursor,
        })
      ),
    noun: ['run', 'runs'],
    changing: isActiveRun,
  });
  readonly runs = this.list.items;
  readonly busy = signal(new Set<string>());

  readonly replaying = signal<Run | null>(null);
  private readonly route = inject(ActivatedRoute);
  private readonly link = toSignal(this.route.queryParamMap);
  readonly linkedStep = signal<number | null>(null);
  readonly linkedMetric = signal<string | null>(null);

  async copyLink(run: Run, fallback: CopyFallbackComponent): Promise<void> {
    const workspace = this.workspaces.current();
    if (!workspace || workspace.id !== run.workspaceId) return;
    const tree = this.router.createUrlTree(['/w', workspace.slug, 'agent-runs'], {
      queryParams: { run: run.id },
    });
    const url = new URL(this.router.serializeUrl(tree), this.document.location.origin);
    await fallback.copy(url.href, 'Workspace link copied.');
  }

  closeReplay(): void {
    this.replaying.set(null);
    this.linkedStep.set(null);
    this.linkedMetric.set(null);
    if (this.link()?.has('run')) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParamsHandling: 'merge',
        queryParams: { run: null, step: null, metric: null },
        replaceUrl: true,
      });
    }
  }
  readonly saving = signal<Run | null>(null);
  readonly deleting = signal<Run | null>(null);
  readonly naming = signal<Run | null>(null);

  /** Scratch runs come from agents: the AI assistant's or over MCP. */
  readonly sources: readonly RunSourceFilter[] = ['ai', 'mcp'];
  /** What the list is filtered by (status, the assistant or MCP, a search of names and notes). */
  readonly filters = new RunFilterState();
  /** The workspace the list is of. */
  private listed: string | null = null;
  /** The list has shown runs of this workspace: its filters stay, even while a filtered list is empty. */
  readonly hadRuns = signal(false);

  constructor() {
    // The page is reused when the switcher moves to another workspace: start over there, without filters. Other
    // filters: the list again from its first page.
    effect(() => {
      const slug = this.slug();
      const filter = this.filters.filter();
      untracked(() => {
        const keep = slug === this.listed;
        if (!keep) {
          this.listed = slug;
          this.list.clear();
          this.replaying.set(null);
          this.saving.set(null);
          this.deleting.set(null);
          this.naming.set(null);
          this.hadRuns.set(false);
          if (this.filters.touched()) {
            // This runs again with no filter.
            this.filters.clear();
            if (!isEmptyRunFilter(filter)) return;
          }
        }
        if (slug) void this.list.load({ keep });
      });
    });

    effect(() => {
      if (this.runs().length > 0) untracked(() => this.hadRuns.set(true));
    });

    // A link is an identifier, never a credential. Resolve even runs outside the current list page
    // through the normal API, then check the selected workspace and recording before opening it.
    effect((onCleanup) => {
      const query = this.link();
      const workspace = this.workspaces.current();
      const id = query?.get('run');
      this.linkedStep.set(null);
      this.linkedMetric.set(null);
      this.replaying.set(null);
      if (!workspace || !id || !query || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
        return;
      const unavailable = () =>
        this.toast.error('The linked recording is unavailable in this workspace.');
      const request = this.api.getRun(id).subscribe({
        next: (run) => {
          if (
            run.id.toLowerCase() !== id.toLowerCase() ||
            run.workspaceId !== workspace.id ||
            run.simulationId ||
            !run.hasRecording
          ) {
            unavailable();
            return;
          }
          const raw = query.get('step');
          const metric = query.get('metric');
          if (raw !== null && (!/^\d+$/.test(raw) || Number(raw) > run.stepsCompleted)) {
            this.toast.error('The linked step is outside this recording.');
            return;
          }
          this.linkedStep.set(raw === null ? null : Number(raw));
          this.linkedMetric.set(metric && metric.length <= 400 ? metric : null);
          this.replaying.set(run);
        },
        error: unavailable,
      });
      onCleanup(() => request.unsubscribe());
    });

    inject(DestroyRef).onDestroy(() => this.filters.dispose());
  }

  async cancel(run: Run): Promise<void> {
    const slug = this.slug();
    this.setBusy(run.id, true);
    try {
      const ended = await firstValueFrom(this.api.cancelRun(run.id));
      // Another workspace by now: its list isn't this run's.
      if (slug === this.slug()) this.list.replace(run.id, ended);
    } catch {
      // The error interceptor explained it (RunNotStopped: still running, try again).
    } finally {
      this.setBusy(run.id, false);
    }
  }

  async confirmDelete(run: Run): Promise<void> {
    this.deleting.set(null);
    const slug = this.slug();
    this.setBusy(run.id, true);
    try {
      await firstValueFrom(this.api.deleteRun(run.id));
      this.toast.success('Run deleted.');
      if (slug === this.slug()) this.list.replace(run.id, null);
    } catch {
      // Explained by the error interceptor (not ended yet, usage not settled, storage failed: retry).
    } finally {
      this.setBusy(run.id, false);
    }
  }

  /** Named here: the list shows the run as saved (where it is, even if a search no longer finds it). */
  onNamed(run: Run): void {
    this.naming.set(null);
    this.toast.success(run.name ? `Run named ${run.name}.` : 'Run saved.');
    this.list.replace(run.id, run);
  }

  /** The run's code is a simulation now: open it in the editor. */
  openSimulation(id: string): void {
    const slug = this.slug();
    this.saving.set(null);
    if (slug) void this.router.navigate(['/w', slug, 'simulations', id]);
  }

  /** The model calls the run made (the API's count), or null. */
  llmCalls(run: Run): string | null {
    return llmCallsText(run);
  }

  readonly cappedTitle = LLM_CAPPED_TITLE;

  llmCapped(run: Run): boolean {
    return llmCapped(run);
  }

  llmTitle(run: Run): string {
    return llmCallsTitle(run);
  }

  active(run: Run): boolean {
    return isActiveRun(run);
  }

  statusLabel(run: Run): string {
    return runStatusLabel(run.status);
  }

  badge(run: Run): string {
    return runStatusBadge(run.status);
  }

  kindLabel(run: Run): string {
    return runKindLabel(run);
  }

  originLabel(run: Run): string | null {
    return runOriginLabel(run);
  }

  originTitle(run: Run): string {
    return runOriginTitle(run);
  }

  facts(run: Run): string {
    return runFacts(run);
  }

  summary(run: Run): [string, string][] {
    return summaryEntries(run.summary);
  }

  error(run: Run): SimulationError | null {
    return runError(run);
  }

  failureText(error: SimulationError): string {
    const where = errorWhere(error);
    return `${where ? `Failed ${where}: ` : ''}${error.message}`;
  }

  private setBusy(id: string, busy: boolean): void {
    this.busy.update((set) => {
      const next = new Set(set);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }
}
