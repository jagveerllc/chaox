import {
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { ApiService } from '@/core/services/api.service';
import { LoadMore } from '@jagveerllc/platform/lists';
import { ToastService, ConfirmDialogComponent, LoadErrorComponent } from '@jagveerllc/platform/ui';
import { liveList } from '@/core/live-list';
import { WorkspaceService } from '@/core/workspace.service';
import type { ParamJSON, ParamValues, Run, Sweep, SweepSpec } from '@/api/types';
import type { RunWith } from '@/features/simulations/live-player.component';
import { SweepFormComponent } from './sweep-form.component';
import { SweepDetailComponent, type SweepRefinement } from './sweep-detail.component';
import { estimateBase, refineForm, type SweepFormState } from './sweep-spec';
import {
  isActiveSweep,
  sweepProgress,
  sweepSizeText,
  sweepStatusBadge,
  sweepStatusLabel,
  type SweepProgress,
} from './sweep-results';

/** `new` from "Refine around it" names the sweep and point it zooms in on, and starts from `prefill`. */
type View =
  | { kind: 'list' }
  | { kind: 'new'; refine?: { sweepId: string; point: number; prefill: SweepFormState | null } }
  | { kind: 'sweep'; id: string };

/**
 * The editor's Sweeps tab: a simulation's sweeps (status, size, progress, created) to open or delete, a form for a
 * new one over the code in the editor (saved or not), and a sweep's progress and results. Sweeps run on the
 * server: without the workspace's `cloud` feature the form explains why it can't start.
 */
@Component({
  selector: 'app-sweeps-panel',
  imports: [
    ConfirmDialogComponent,
    LoadErrorComponent,
    LoadMore,
    SweepFormComponent,
    SweepDetailComponent,
    RegionDatePipe,
  ],
  host: { class: 'block' },
  template: `
    @switch (view().kind) {
      @case ('new') {
        @let refining = refineOf();
        <div class="mb-4 flex items-center gap-2">
          <button type="button" class="btn btn-ghost btn-sm -ml-2" (click)="leaveForm()">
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
                d="M15.75 19.5L8.25 12l7.5-7.5"
              />
            </svg>
            {{ refining ? 'Sweep' : 'Sweeps' }}
          </button>
          <h2 class="section-title" data-testid="new-sweep-title">
            {{ refining ? 'Refine around point ' + refining.point : 'New sweep' }}
          </h2>
        </div>
        @if (schema(); as params) {
          @if (params.length > 0) {
            @if (refining) {
              <p class="hint mb-4" data-testid="refine-hint">
                Each number the sweep varied is narrowed around point {{ refining.point }}'s value,
                and each choice is fixed at its value. Seeds, steps and the rest are as the sweep
                had them.
              </p>
            }
            <app-sweep-form
              [schema]="params"
              [values]="values()"
              [metrics]="metrics()"
              [results]="results()"
              [defaultSteps]="defaultSteps()"
              [defaultDt]="defaultDt()"
              [estimateRun]="estimateRun()"
              [starting]="starting()"
              [prefill]="refining?.prefill ?? null"
              [followUp]="!!refining"
              (submitted)="start($event)"
              (cancelled)="leaveForm()"
            />
          } @else {
            <p class="notice" data-testid="no-params">
              This simulation has no parameters to sweep. Declare them with
              <code class="code">cx.params(...)</code>, then run it.
            </p>
          }
        } @else {
          <p class="notice notice-info" data-testid="params-unknown">
            The parameters of the code in the editor aren't known yet. Run it in the player (or
            check it on the server), then come back to sweep them.
          </p>
        }
      }
      @case ('sweep') {
        <div class="mb-4">
          <button type="button" class="btn btn-ghost btn-sm -ml-2" (click)="showList()">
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
                d="M15.75 19.5L8.25 12l7.5-7.5"
              />
            </svg>
            All sweeps
          </button>
        </div>
        <!-- The detail's sections are h3s, as in the sweep dialog under its title. -->
        <h2 class="sr-only">Sweep</h2>
        <app-sweep-detail
          [sweepId]="openId()!"
          [expectedSimulationId]="simulationId()"
          [initial]="openSweep()"
          [paramsSchema]="paramsSchema()"
          [canEdit]="canEdit()"
          [canRefine]="canEdit()"
          (changed)="upsert($event)"
          (refine)="refine($event)"
          (use)="use.emit($event)"
        />
      }
      @default {
        <div class="mb-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-testid="new-sweep"
            [attr.aria-disabled]="workspaces.serverRunsAvailable() ? null : 'true'"
            [class.opacity-45]="!workspaces.serverRunsAvailable()"
            (click)="newSweep()"
          >
            New sweep
          </button>
          <p class="hint basis-full">
            A sweep runs the code in the editor on the server with many parameter values and
            compares the results: a grid, a random sample, or a search for the best settings.
          </p>
        </div>

        @if (list.loading() && sweeps().length === 0) {
          <div class="flex justify-center py-8">
            <div role="status">
              <div class="spinner text-accent-fg" aria-hidden="true"></div>
              <span class="sr-only">Loading…</span>
            </div>
          </div>
        } @else if (list.error(); as detail) {
          <app-load-error
            compact
            message="The sweeps couldn't be loaded."
            [detail]="detail"
            (retry)="list.load()"
          />
        } @else if (sweeps().length === 0) {
          <p class="py-6 text-center text-sm text-fg-3" data-testid="no-sweeps">No sweeps yet.</p>
        }

        <ul #items class="space-y-3" aria-label="Sweeps">
          @for (sweep of sweeps(); track sweep.id) {
            <li
              class="panel px-4 py-3"
              data-testid="sweep-item"
              [attr.data-sweep-id]="sweep.id"
              [attr.data-status]="sweep.status"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="badge" [class]="badge(sweep)">
                  @if (active(sweep)) {
                    <span class="spinner spinner-sm"></span>
                  }
                  {{ statusLabel(sweep) }}
                </span>
                @if (sweep.origin !== 'web') {
                  <span class="badge badge-accent">{{
                    sweep.origin === 'mcp' ? 'via MCP' : 'via AI'
                  }}</span>
                }
                <span class="text-xs text-fg-3">{{ versionLabel(sweep) }}</span>
                <span class="ml-auto text-xs text-fg-3" [title]="sweep.createdAtUtc">{{
                  sweep.createdAtUtc | regionDate: 'monthDayTime'
                }}</span>
              </div>
              @let p = progress(sweep);
              <p class="mono mt-2 text-xs text-fg-2" data-testid="sweep-row-progress">
                {{ size(sweep) }} · {{ p.main }}
                @if (p.failed; as failed) {
                  · <span class="text-danger-fg">{{ failed }}</span>
                }
                @if (p.notRun; as notRun) {
                  · {{ notRun }}
                }
              </p>
              <div class="mt-3 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  data-testid="open-sweep"
                  (click)="open(sweep)"
                >
                  Open
                </button>
                @if (canEdit()) {
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm text-danger-fg"
                    data-testid="delete-sweep"
                    [disabled]="busy().has(sweep.id)"
                    (click)="deleting.set(sweep)"
                  >
                    Delete
                  </button>
                }
              </div>
            </li>
          }
        </ul>

        <app-load-more [list]="list" [within]="items" [quiet]="true" />
      }
    }

    @if (deleting(); as sweep) {
      <app-confirm-dialog
        title="Delete this sweep?"
        [message]="deleteMessage(sweep)"
        confirmLabel="Delete sweep"
        (confirmed)="confirmDelete(sweep)"
        (cancelled)="deleting.set(null)"
      />
    }
  `,
})
export class SweepsPanelComponent {
  readonly simulationId = input.required<string>();
  /** The editor code's parameters; null when not known yet (unsaved code that hasn't run). */
  readonly schema = input<ParamJSON[] | null>(null);
  /** The values to start a sweep from (the player's). */
  readonly values = input<ParamValues | null>(null);
  /** The metric channels the code emits, when known. */
  readonly metrics = input<string[] | null>(null);
  /** Numbers of its results that are known before a run is saved (`SweepFormComponent.results`). */
  readonly results = input<readonly string[]>([]);
  readonly defaultSteps = input<number | null>(null);
  readonly defaultDt = input<number | null>(null);
  /** Unsaved code to sweep instead of the saved version (the editor's). */
  readonly source = input<string | null>(null);
  /** The saved version's schema, for replays. */
  readonly paramsSchema = input<ParamJSON[] | null>(null);
  readonly canEdit = input(false);
  /** Version ids to their numbers. */
  readonly versionNumbers = input<Record<string, number>>({});
  /** "Use these settings": run a sweep's point in the player. */
  readonly use = output<RunWith>();

  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  readonly workspaces = inject(WorkspaceService);

  readonly view = signal<View>({ kind: 'list' });
  readonly list = liveList<Sweep>({
    fetch: (cursor) => firstValueFrom(this.api.listSweeps(this.simulationId(), { cursor })),
    noun: ['sweep', 'sweeps'],
    changing: isActiveSweep,
    // An open sweep reads itself.
    paused: () => this.view().kind !== 'list',
  });
  readonly sweeps = this.list.items;
  readonly starting = signal(false);
  readonly busy = signal(new Set<string>());
  readonly deleting = signal<Sweep | null>(null);
  /** The run the form's CPU estimate scales from. */
  readonly estimateRun = signal<Run | null>(null);

  readonly openId = computed(() => {
    const view = this.view();
    return view.kind === 'sweep' ? view.id : null;
  });
  readonly openSweep = computed(() => this.sweeps().find((s) => s.id === this.openId()) ?? null);
  /** The form's sweep and point, when it refines one. */
  readonly refineOf = computed(() => {
    const view = this.view();
    return view.kind === 'new' ? (view.refine ?? null) : null;
  });

  constructor() {
    // Another simulation: start over.
    effect(() => {
      const id = this.simulationId();
      untracked(() => {
        // A link to one of its sweeps (`?sweep=<id>`) opens it.
        const linked = this.route.snapshot.queryParamMap.get('sweep');
        this.view.set(linked ? { kind: 'sweep', id: linked } : { kind: 'list' });
        this.deleting.set(null);
        this.estimateRun.set(null);
        void this.list.load();
        this.loadEstimateRun(id);
      });
    });
  }

  /** The newest runs, for the estimate (a failure just leaves it without one). */
  private loadEstimateRun(id: string): void {
    this.api.listRuns(id, { limit: 20 }).subscribe({
      next: ({ items }) => {
        if (id === this.simulationId()) this.estimateRun.set(estimateBase(items));
      },
      error: () => undefined,
    });
  }

  newSweep(): void {
    if (!this.workspaces.serverRunsAvailable()) {
      this.toast.info(this.workspaces.serverRunsUnavailableMessage(), 6000);
      return;
    }
    this.view.set({ kind: 'new' });
  }

  /**
   * "Refine around it": the form, filled in to zoom in on the point (`refineForm`, over the editor's parameters;
   * while those aren't known the form explains, as for a new sweep).
   */
  refine({ sweep, point }: SweepRefinement): void {
    if (!this.workspaces.serverRunsAvailable()) {
      this.toast.info(this.workspaces.serverRunsUnavailableMessage(), 6000);
      return;
    }
    const schema = this.schema();
    const prefill = schema ? refineForm(schema, sweep.spec, point.params, this.values()) : null;
    this.view.set({ kind: 'new', refine: { sweepId: sweep.id, point: point.point, prefill } });
    this.linkTo(null);
  }

  /** Back from the form: to the sweep it refines, else the list. */
  leaveForm(): void {
    const refining = this.refineOf();
    if (!refining) {
      this.showList();
      return;
    }
    this.view.set({ kind: 'sweep', id: refining.sweepId });
    this.linkTo(refining.sweepId);
  }

  showList(): void {
    this.view.set({ kind: 'list' });
    this.linkTo(null);
  }

  open(sweep: Sweep): void {
    this.view.set({ kind: 'sweep', id: sweep.id });
    this.linkTo(sweep.id);
  }

  /** The page's URL names the open sweep (`?sweep=<id>`), so it can be shared and reloaded. */
  private linkTo(id: string | null): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { sweep: id, experiment: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /**
   * Starts the sweep of the editor's code (unsaved code goes as `source`) and opens it. Plan, usage and size
   * problems are shown by the error interceptor; the form stays as it was.
   */
  async start(spec: SweepSpec): Promise<void> {
    if (this.starting()) return;
    const id = this.simulationId();
    const source = this.source();
    this.starting.set(true);
    try {
      const sweep = await firstValueFrom(
        this.api.createSweep(id, { ...spec, ...(source ? { source } : {}) })
      );
      if (id !== this.simulationId()) return;
      this.upsert(sweep);
      this.open(sweep);
      this.toast.success('Sweep started. Its runs go to the server as run slots free up.');
    } catch {
      // The interceptor showed the problem.
    } finally {
      this.starting.set(false);
    }
  }

  /** Adds a sweep (one just started) or updates it, newest first. */
  upsert(sweep: Sweep): void {
    if (sweep.simulationId !== null && sweep.simulationId !== this.simulationId()) return;
    this.list.upsert(sweep);
  }

  async confirmDelete(sweep: Sweep): Promise<void> {
    this.deleting.set(null);
    const id = this.simulationId();
    this.setBusy(sweep.id, true);
    try {
      await firstValueFrom(this.api.deleteSweep(sweep.id));
      this.toast.success('Sweep deleted.');
      if (id !== this.simulationId()) return;
      this.list.replace(sweep.id, null);
      if (this.openId() === sweep.id) this.showList();
    } catch {
      // Explained by the error interceptor (storage couldn't delete a recording: retry).
    } finally {
      this.setBusy(sweep.id, false);
    }
  }

  active(sweep: Sweep): boolean {
    return isActiveSweep(sweep);
  }

  deleteMessage(sweep: Sweep): string {
    const runs = `${sweep.total} ${sweep.total === 1 ? 'run' : 'runs'}`;
    const going = isActiveSweep(sweep) ? ', after the ones still going are canceled' : '';
    return `Its ${runs} and their recordings are deleted with it${going}. This can't be undone.`;
  }

  statusLabel(sweep: Sweep): string {
    return sweepStatusLabel(sweep.status);
  }

  badge(sweep: Sweep): string {
    return sweepStatusBadge(sweep.status);
  }

  size(sweep: Sweep): string {
    return sweepSizeText(sweep);
  }

  progress(sweep: Sweep): SweepProgress {
    return sweepProgress(sweep);
  }

  versionLabel(sweep: Sweep): string {
    if (!sweep.simulationVersionId) return 'unsaved code';
    const number = this.versionNumbers()[sweep.simulationVersionId];
    return number ? `v${number}` : 'saved code';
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
