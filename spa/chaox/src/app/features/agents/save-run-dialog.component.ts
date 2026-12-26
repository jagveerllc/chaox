import { Component, inject, input, OnInit, output, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '@/core/services/api.service';
import { ToastService, Dialog } from '@jagveerllc/platform/ui';
import { errorMessage } from '@jagveerllc/platform/http';
import { formatDate } from '@jagveerllc/platform/i18n';
import { WorkspaceService } from '@/core/workspace.service';
import type { Run } from '@/api/types';
import { reportRequestError } from '@/features/simulations/runs';

const MAX_NAME = 200;
const MAX_DESCRIPTION = 1000;

/** How much of the source the name is looked for in: the first lines are enough. */
const NAME_SCAN = 2000;

/**
 * A name for code an agent wrote: the first line of its module docstring or of a leading comment (after a `#!`
 * line), else when it ran ("Agent run, Nov 2, 10:00 AM"). Plain string work on the first lines, no regular
 * expression that could backtrack: an agent's code is untrusted, and this runs on the page.
 */
export function suggestedName(source: string, run: Pick<Run, 'createdAtUtc'>): string {
  const lines = source.slice(0, NAME_SCAN).split('\n');
  let i = 0;
  const nextLine = () => {
    while (i < lines.length && lines[i].trim() === '') i++;
    return i < lines.length ? lines[i++].trim() : null;
  };

  let first = nextLine();
  if (first?.startsWith('#!')) first = nextLine();
  let name = '';
  if (first !== null) {
    const opening = first.replace(/^[rRuU]/, '');
    const quote = opening.startsWith('"""') ? '"""' : opening.startsWith("'''") ? "'''" : null;
    if (quote) {
      // The docstring's first line: on the quotes' line, else the next one.
      let text = opening.slice(3);
      if (text.trim() === '') text = nextLine() ?? '';
      const end = text.indexOf(quote);
      name = end >= 0 ? text.slice(0, end) : text;
    } else if (first.startsWith('#')) {
      name = first.slice(1);
    }
  }
  name = name.trim();
  if (name.endsWith('.') || name.endsWith(':')) name = name.slice(0, -1).trim();
  return (name || `Agent run, ${formatDate(run.createdAtUtc, 'monthDayTime')}`).slice(0, MAX_NAME);
}

/**
 * Saves a scratch run's code as a new private simulation of the workspace: fetches the run's `sim.py` (a file of
 * its recording), shows it, and creates the simulation with it. Emits the new simulation's id.
 */
@Component({
  selector: 'app-save-run-dialog',
  imports: [Dialog],
  template: `
    <app-dialog
      heading="Save as simulation"
      [detail]="
        'A private simulation in ' +
        workspaceName() +
        ' with the code of this run. You can edit, run and publish it from there.'
      "
      panelClass="max-w-2xl"
      [busy]="saving()"
      testId="save-run-dialog"
      (closed)="closed.emit()"
    >
      <form class="contents" (submit)="$event.preventDefault(); save()" novalidate>
        <div class="dialog-body space-y-5">
          @if (loading()) {
            <p class="flex items-center gap-2 text-sm text-fg-3" role="status">
              <span class="spinner spinner-sm text-accent-fg"></span>
              Loading the code…
            </p>
          } @else if (loadError(); as message) {
            <div class="notice notice-danger" role="alert">
              <p class="flex-1">{{ message }}</p>
              <button type="button" class="btn btn-secondary btn-sm" (click)="load()">
                Try again
              </button>
            </div>
          } @else {
            <div>
              <label class="label" for="save-run-name">Name</label>
              <input
                id="save-run-name"
                type="text"
                class="input"
                [attr.maxlength]="maxName"
                [value]="name()"
                (input)="name.set($any($event.target).value)"
                [attr.aria-invalid]="attempted() && !name().trim() ? 'true' : null"
                data-testid="save-run-name"
              />
              @if (attempted() && !name().trim()) {
                <p class="field-error">Give it a name.</p>
              }
            </div>
            <div>
              <label class="label" for="save-run-description"
                >Description <span class="text-fg-4">(optional)</span></label
              >
              <textarea
                id="save-run-description"
                class="textarea min-h-16"
                rows="2"
                [attr.maxlength]="maxDescription"
                [value]="description()"
                (input)="description.set($any($event.target).value)"
              ></textarea>
            </div>
            <div>
              <p class="label" id="save-run-code-label">Code</p>
              <pre
                class="max-h-64 overflow-auto rounded-lg border border-line bg-[var(--code-bg)] p-3 font-mono text-xs leading-relaxed text-[var(--code-fg)]"
                tabindex="0"
                aria-labelledby="save-run-code-label"
                data-testid="save-run-code"
                >{{ source() }}</pre>
            </div>
          }
        </div>
        <div class="dialog-footer">
          <button type="button" class="btn btn-ghost" [disabled]="saving()" (click)="closed.emit()">
            Cancel
          </button>
          <button
            type="submit"
            class="btn btn-primary"
            [disabled]="saving() || loading() || source() === null"
            data-testid="save-run-submit"
          >
            @if (saving()) {
              <span class="spinner spinner-sm"></span>
              Saving…
            } @else {
              Save simulation
            }
          </button>
        </div>
      </form>
    </app-dialog>
  `,
})
export class SaveRunDialogComponent implements OnInit {
  readonly run = input.required<Run>();
  readonly slug = input.required<string>();

  readonly closed = output<void>();
  /** The new simulation's id. */
  readonly saved = output<string>();

  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly workspaces = inject(WorkspaceService);

  readonly maxName = MAX_NAME;
  readonly maxDescription = MAX_DESCRIPTION;

  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly source = signal<string | null>(null);
  readonly name = signal('');
  readonly description = signal('');
  readonly attempted = signal(false);
  readonly saving = signal(false);

  readonly workspaceName = () =>
    this.workspaces.workspaces().find((w) => w.slug === this.slug())?.name ?? this.slug();

  ngOnInit(): void {
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    try {
      const bytes = await firstValueFrom(this.api.getRunFile(this.run().id, 'sim.py'));
      const source = new TextDecoder().decode(bytes);
      this.source.set(source);
      if (!this.name()) this.name.set(suggestedName(source, this.run()));
    } catch (error) {
      this.loadError.set(`The run's code couldn't be loaded: ${errorMessage(error)}`);
    } finally {
      this.loading.set(false);
    }
  }

  async save(): Promise<void> {
    const source = this.source();
    if (this.saving() || source === null) return;
    this.attempted.set(true);
    const name = this.name().trim().slice(0, MAX_NAME);
    if (!name) return;

    this.saving.set(true);
    try {
      const { id } = await firstValueFrom(
        this.api.createSimulation(this.slug(), {
          name,
          description: this.description().trim().slice(0, MAX_DESCRIPTION) || undefined,
          sourceCode: source,
          isPublic: false,
        })
      );
      this.toast.success(`Saved as ${name}.`);
      this.saved.emit(id);
    } catch (error) {
      // A plan limit (simulations) comes with its Upgrade link from the error interceptor.
      reportRequestError(error, this.toast, this.workspaces, "The simulation couldn't be saved.");
    } finally {
      this.saving.set(false);
    }
  }
}
