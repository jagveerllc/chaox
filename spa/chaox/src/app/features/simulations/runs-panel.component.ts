import { CopyFallbackComponent } from '@/features/simulations/copy-fallback.component';
import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { firstValueFrom } from 'rxjs';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { LoadMore } from '@jagveerllc/platform/lists';
import { POLL_MS, liveList } from '@/core/live-list';
import { ApiService } from '@/core/services/api.service';
import { ToastService, ConfirmDialogComponent, LoadErrorComponent } from '@jagveerllc/platform/ui';
import type { Run, SimulationDetail, SimulationError } from '@/api/types';
import { EndNoticeComponent } from './end-notice.component';
import { RunExportMenuComponent } from './run-export-menu.component';
import { RunNameDialogComponent } from './run-name-dialog.component';
import { RunNoteComponent } from './run-note.component';
import { RunFilterState, RunFiltersComponent } from './run-filters.component';
import { CompareRunsDialogComponent } from '@/features/compare/compare-runs-dialog.component';
import { MAX_COMPARE, MIN_COMPARE, isComparable } from '@/features/compare/compare-runs';
import { SecretLinkButtonComponent } from '@/features/links/secret-link-button.component';
import { LLM_CAPPED_TITLE, llmCallsText, llmCallsTitle, llmCapped } from './run-llm';
import {
  errorWhere,
  isActiveRun,
  isEmptyRunFilter,
  matchesRunFilter,
  runError,
  runFacts,
  runTitle,
  runKindLabel,
  runOriginLabel,
  runOriginTitle,
  runStatusBadge,
  runStatusLabel,
  summaryEntries,
} from './runs';

/**
 * A simulation's runs, newest first: server runs (quick and batch) and saved browser runs, with their name and
 * note, status, summary and duration. Runs that haven't ended are polled. The list filters by status, where runs come
 * from and a search of names and notes, on the server. Editors can name runs, cancel and delete them, and use one as
 * the simulation's thumbnail; anyone who can read a run can replay it, copy a link to it or export it (video, GIF,
 * metrics, the recording), and pick two to six ended runs with recordings to compare them side by side.
 */
@Component({
  selector: 'app-runs-panel',
  imports: [
    CopyFallbackComponent,
    ConfirmDialogComponent,
    EndNoticeComponent,
    LoadErrorComponent,
    LoadMore,
    RunExportMenuComponent,
    RunNameDialogComponent,
    RunFiltersComponent,
    RunNoteComponent,
    CompareRunsDialogComponent,
    SecretLinkButtonComponent,
    RegionDatePipe,
  ],
  host: { class: 'block' },
  template: `
    @if (pending(); as kind) {
      <div
        class="panel mb-3 flex items-center gap-3 px-4 py-3"
        role="status"
        data-testid="pending-run"
      >
        <span class="spinner spinner-sm text-accent-fg"></span>
        <div class="min-w-0 text-sm">
          <p class="text-fg">
            {{ kind === 'quick' ? 'Quick run on the server' : 'Starting a batch run' }}
          </p>
          <p class="text-xs text-fg-3">
            {{ kind === 'quick' ? 'Waiting for it to finish…' : 'Sending it to the server…' }}
          </p>
        </div>
      </div>
    }

    @if (showFilters()) {
      <app-run-filters
        class="mb-3"
        [state]="filters"
        [loading]="list.loading() && runs().length > 0"
      />
    }

    @if (list.loading() && runs().length === 0) {
      <div class="flex justify-center py-8">
        <div role="status">
          <div class="spinner text-accent-fg" aria-hidden="true"></div>
          <span class="sr-only">Loading…</span>
        </div>
      </div>
    } @else if (list.error(); as detail) {
      <app-load-error
        class="mb-3 block"
        compact
        message="The runs couldn't be loaded."
        [detail]="detail"
        (retry)="load()"
      />
    } @else if (runs().length === 0 && !pending()) {
      @if (filtering()) {
        <p class="py-6 text-center text-sm text-fg-3" data-testid="no-runs" role="status">
          No runs match these filters.
        </p>
      } @else {
        <p class="py-6 text-center text-sm text-fg-3" data-testid="no-runs">{{ emptyText() }}</p>
      }
    }

    @if (selectable()) {
      <div
        class="panel sticky top-0 z-10 mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 text-sm"
        data-testid="compare-bar"
      >
        <p class="min-w-0 flex-1 text-fg-2" aria-live="polite">
          @if (selected().length === 0) {
            Select {{ minCompare }} to {{ maxCompare }} runs to compare them.
          } @else {
            {{ selected().length }} of at most {{ maxCompare }} selected
          }
        </p>
        @if (selected().length > 0) {
          <button type="button" class="btn btn-ghost btn-sm" (click)="clearSelection()">
            Clear
          </button>
        }
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          data-testid="compare-runs"
          [disabled]="selected().length < minCompare"
          (click)="compare()"
        >
          Compare
        </button>
      </div>
    }

    <ul #items class="space-y-3" aria-label="Runs">
      @for (run of runs(); track run.id) {
        <li
          class="panel px-4 py-3"
          data-testid="run-item"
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
            @if (selectable() && comparable(run)) {
              <input
                type="checkbox"
                class="checkbox"
                data-testid="select-run"
                [checked]="isSelected(run)"
                [disabled]="!isSelected(run) && selected().length >= maxCompare"
                [attr.aria-label]="'Compare ' + title(run)"
                (change)="toggleSelected(run)"
              />
            }
            <span class="badge" [class]="badge(run)">
              @if (active(run)) {
                <span class="spinner spinner-sm"></span>
              }
              {{ statusLabel(run) }}
            </span>
            <span class="badge">{{ kindLabel(run) }}</span>
            <span class="badge" [class.badge-accent]="isPublicRun(run)" data-testid="run-audience">
              {{ isPublicRun(run) ? 'Public' : 'Workspace only' }}
            </span>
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
            <span class="text-xs text-fg-3">{{ versionLabel(run) }}</span>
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
            <div class="mt-2 text-xs">
              <p class="text-danger-fg">{{ failureText(failure) }}</p>
              @if (failure.line) {
                <button type="button" class="link mt-1" (click)="goToLine.emit(failure.line)">
                  Go to line {{ failure.line }}
                </button>
              }
            </div>
          }

          <div class="mt-3 flex flex-wrap gap-1.5">
            @if (run.hasRecording) {
              <button
                type="button"
                class="btn btn-secondary btn-sm"
                data-testid="replay-run"
                (click)="replay.emit(run)"
              >
                <svg fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
                  <path
                    d="M6.3 2.84A1.5 1.5 0 004 4.11v11.78a1.5 1.5 0 002.3 1.27l9.344-5.891a1.5 1.5 0 000-2.538L6.3 2.841z"
                  />
                </svg>
                Replay
              </button>
              <app-run-export-menu [run]="run" />
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-testid="copy-run-link"
                (click)="copyLink(run, fallback)"
              >
                Copy run link
              </button>
              <app-copy-fallback #fallback [scope]="run.id" />
              @if (canEdit() && !isPublicRun(run)) {
                <app-secret-link-button
                  [simulationId]="simulationId()"
                  kind="run"
                  [itemId]="run.id"
                />
              }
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

    @if (comparing(); as compared) {
      <app-compare-runs-dialog
        [runs]="compared"
        [versionNumbers]="versionNumbers()"
        (closed)="comparing.set(null)"
      />
    }

    @if (naming(); as run) {
      <app-run-name-dialog [run]="run" (closed)="naming.set(null)" (saved)="onNamed($event)" />
    }

    @if (deleting(); as run) {
      <app-confirm-dialog
        title="Delete this run?"
        message="Its recording is deleted with it, and links to it stop working. This can't be undone."
        confirmLabel="Delete run"
        (confirmed)="confirmDelete(run)"
        (cancelled)="deleting.set(null)"
      />
    }
  `,
})
export class RunsPanelComponent {
  readonly simulationId = input.required<string>();
  readonly simulation = input<SimulationDetail | null>(null);
  /** Cancel and delete (Members, Admins and Owners of the simulation's workspace). */
  readonly canEdit = input(false);
  /** Version ids to their numbers, to say which saved version a run ran. */
  readonly versionNumbers = input<Record<string, number>>({});
  readonly emptyText = input('No runs yet.');

  /** A linked run follows the same polling cadence even outside the first filtered page. */
  readonly following = input<string | null>(null);
  readonly followed = output<Run>();
  readonly followMissing = output<void>();
  private followingRequest = false;
  readonly replay = output<Run>();
  /** A run seen running here completed with a recording (from a poll, or added when it had already ended). */
  readonly ended = output<Run>();
  /**
   * The newest page, each time the list is (re)loaded without filters (not on polls, not filtered); empty when it
   * couldn't be.
   */
  readonly loaded = output<readonly Run[]>();
  readonly goToLine = output<number>();

  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly document = inject(DOCUMENT);

  readonly list = liveList<Run>({
    fetch: (cursor) =>
      firstValueFrom(this.api.listRuns(this.simulationId(), { ...this.filter(), cursor })),
    noun: ['run', 'runs'],
    changing: isActiveRun,
    polled: (page, gone) => this.onPolled(page, gone),
  });
  readonly runs = this.list.items;
  /** A server run being created (a quick run's request waits for it to end). */
  readonly pending = signal<'quick' | 'batch' | null>(null);
  readonly busy = signal(new Set<string>());
  readonly deleting = signal<Run | null>(null);
  readonly naming = signal<Run | null>(null);

  /** What the list is filtered by (status, where runs come from, a search of names and notes). */
  readonly filters = new RunFilterState();
  readonly filter = this.filters.filter;
  readonly filtering = this.filters.active;
  /** The list has shown runs of this simulation: its filters stay, even while a filtered list is empty. */
  private readonly hadRuns = signal(false);
  /** The filters are offered once there are runs to filter. */
  readonly showFilters = computed(
    () => this.hadRuns() || this.filters.touched() || this.runs().length > 0
  );
  /** The simulation the list is of. */
  private listed: string | null = null;

  readonly minCompare = MIN_COMPARE;
  readonly maxCompare = MAX_COMPARE;
  /** The ids of the runs picked to compare, as picked. */
  private readonly picked = signal<string[]>([]);
  /** The picked runs that are still listed and comparable. */
  readonly selected = computed(() => {
    const byId = new Map(this.runs().map((run) => [run.id, run]));
    return this.picked()
      .map((id) => byId.get(id))
      .filter((run): run is Run => !!run && isComparable(run));
  });
  /** Comparing makes sense: at least two runs could be. */
  readonly selectable = computed(
    () => this.runs().filter((run) => isComparable(run)).length >= MIN_COMPARE
  );
  /** The runs being compared, oldest first (A is the oldest). */
  readonly comparing = signal<Run[] | null>(null);

  constructor() {
    // Another simulation: start over, without filters. Other filters: the list again from its first page.
    effect(() => {
      const id = this.simulationId();
      const filter = this.filter();
      untracked(() => {
        const same = id === this.listed;
        if (!same) {
          this.listed = id;
          this.list.clear();
          this.picked.set([]);
          this.comparing.set(null);
          this.deleting.set(null);
          this.naming.set(null);
          this.hadRuns.set(false);
          if (this.filters.touched()) {
            // This runs again with no filter.
            this.filters.clear();
            if (!isEmptyRunFilter(filter)) return;
          }
        }
        void this.load(same);
      });
    });

    effect(() => {
      if (this.runs().length > 0) untracked(() => this.hadRuns.set(true));
    });

    // A linked run that the list doesn't read again is checked on its own.
    const timer = setInterval(() => {
      const linked = this.following();
      if (linked && !this.runs().some((run) => run.id === linked && isActiveRun(run)))
        this.followRun(linked);
    }, POLL_MS);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      this.filters.dispose();
    });
  }

  /** The list from its newest run. With `keep`, what is shown stays until the answer is there (other filters). */
  async load(keep = false): Promise<void> {
    const filtering = this.filtering();
    const loaded = await this.list.load({ keep });
    if (!filtering && (loaded || this.list.error())) this.loaded.emit(loaded ? this.runs() : []);
  }

  private onPolled(page: readonly Run[], gone: readonly Run[]): void {
    this.announceEnded(page);
    const linked = page.find((run) => run.id === this.following());
    if (linked) this.followed.emit(linked);
    // Filtered, a run that ended can leave the list (running): learn how it ended all the same.
    if (this.filtering()) for (const run of gone) if (isActiveRun(run)) this.followLeft(run.id);
  }

  private followRun(runId: string): void {
    if (this.followingRequest) return;
    this.followingRequest = true;
    this.api.getRun(runId).subscribe({
      next: (run) => {
        this.followingRequest = false;
        if (this.following() === runId && run.simulationId === this.simulationId())
          this.followed.emit(run);
      },
      error: (error) => {
        this.followingRequest = false;
        if (this.following() === runId && [403, 404, 410].includes(error.status))
          this.followMissing.emit();
      },
    });
  }

  /** A running run left the filtered list: it ended (or was deleted). Says so if it completed with a recording. */
  private followLeft(runId: string): void {
    this.api.getRun(runId).subscribe({
      next: (run) => {
        if (run.status === 'completed' && run.hasRecording) this.ended.emit(run);
      },
      error: () => undefined,
    });
  }

  /**
   * Adds a run (one just created or saved) or updates it, newest first. A new run the filters would hide clears
   * them, so that the run started here is seen.
   */
  upsert(run: Run): void {
    this.announceEnded([run], true);
    if (!this.runs().some((r) => r.id === run.id) && !matchesRunFilter(run, this.filter())) {
      this.filters.clear();
      return;
    }
    this.list.upsert(run);
  }

  /** Named here: the list shows the run as saved (where it is, even if a search no longer finds it). */
  onNamed(run: Run): void {
    this.naming.set(null);
    this.toast.success(run.name ? `Run named ${run.name}.` : 'Run saved.');
    if (run.simulationId !== this.simulationId()) return;
    this.list.replace(run.id, run);
  }

  title(run: Run): string {
    return runTitle(run);
  }

  async cancel(run: Run): Promise<void> {
    const id = this.simulationId();
    this.setBusy(run.id, true);
    try {
      const ended = await firstValueFrom(this.api.cancelRun(run.id));
      // Another simulation's runs by now: this one isn't among them.
      if (id === this.simulationId()) this.upsert(ended);
    } catch {
      // The error interceptor explained it (RunNotStopped: still running, try again).
    } finally {
      this.setBusy(run.id, false);
    }
  }

  async confirmDelete(run: Run): Promise<void> {
    this.deleting.set(null);
    const id = this.simulationId();
    this.setBusy(run.id, true);
    try {
      await firstValueFrom(this.api.deleteRun(run.id));
      this.toast.success('Run deleted.');
      if (id === this.simulationId()) this.list.replace(run.id, null);
    } catch {
      // Explained by the error interceptor (not ended yet, usage not settled, storage failed: retry).
    } finally {
      this.setBusy(run.id, false);
    }
  }

  /**
   * Emits `ended` for each of `runs` that completed with a recording while the list showed it running, or (`added`)
   * that arrives here already completed (a quick run's answer, a saved browser run).
   */
  private announceEnded(runs: readonly Run[], added = false): void {
    const shown = new Map(this.runs().map((run) => [run.id, run]));
    for (const run of runs) {
      if (run.status !== 'completed' || !run.hasRecording) continue;
      const before = shown.get(run.id);
      if (before ? isActiveRun(before) : added) this.ended.emit(run);
    }
  }

  private readonly releases = computed(
    () =>
      new Set(
        this.simulation()
          ?.versions.filter((v) => v.isPublished)
          .map((v) => v.id)
      )
  );

  /** Mirrors RunAccess.IsOpenToAll. The model's Public badge alone says nothing about a recording. */
  isPublicRun(run: Run): boolean {
    const sim = this.simulation();
    return (
      !!sim?.isPublic &&
      run.simulationId === sim.id &&
      !!run.publicationVerified &&
      (run.kind === 'quick' || run.kind === 'batch') &&
      !run.sweepId &&
      run.simulationVersionId !== null &&
      this.releases().has(run.simulationVersionId)
    );
  }

  copyLink(run: Run, fallback: CopyFallbackComponent): void {
    const url = `${this.document.location.origin}/simulations/${run.simulationId}?run=${run.id}`;
    void fallback.copy(
      url,
      this.isPublicRun(run)
        ? 'Public run link copied.'
        : 'Link copied. Only workspace members can open this run.'
    );
  }

  comparable(run: Run): boolean {
    return isComparable(run);
  }

  isSelected(run: Run): boolean {
    return this.selected().some((r) => r.id === run.id);
  }

  toggleSelected(run: Run): void {
    if (this.isSelected(run)) {
      this.picked.set(
        this.selected()
          .map((r) => r.id)
          .filter((id) => id !== run.id)
      );
    } else if (this.selected().length < MAX_COMPARE) {
      this.picked.set([...this.selected().map((r) => r.id), run.id]);
    }
  }

  clearSelection(): void {
    this.picked.set([]);
  }

  compare(): void {
    const runs = this.selected();
    if (runs.length < MIN_COMPARE) return;
    this.comparing.set(
      [...runs].sort((a, b) => Date.parse(a.createdAtUtc) - Date.parse(b.createdAtUtc))
    );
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

  versionLabel(run: Run): string {
    if (!run.simulationVersionId) return 'unsaved code';
    const number = this.versionNumbers()[run.simulationVersionId];
    return number ? `v${number}` : 'saved code';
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
