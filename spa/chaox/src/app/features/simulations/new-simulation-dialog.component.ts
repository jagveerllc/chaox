import { Component, computed, inject, input, output, resource, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { errorMessage } from '@jagveerllc/platform/http';
import { Dialog, LoadErrorComponent } from '@jagveerllc/platform/ui';
import { ApiService } from '@/core/services/api.service';
import { MAX_MESSAGE_LENGTH } from '@/core/services/ai-state.service';
import { APP_CONFIG } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';
import {
  GITHUB_LINK_HINT,
  fetchSimulation,
  fileName,
  parseGitHubLink,
} from '@/features/github/github';
import { MAX_NAME_LENGTH, type NewSimulation, fromPythonFile, nameFrom } from './new-simulation';

type Start = 'describe' | 'example' | 'file' | 'github';

/**
 * The ways to start a simulation in the current workspace: describe it to Chaox AI (when the workspace has it), start
 * from an example, open a Python file, or get one from GitHub. The name comes from what was chosen and can be changed.
 * Render it with `@if`; it emits `created` with the choice and `closed` on Cancel, Escape or a click outside.
 */
@Component({
  selector: 'app-new-simulation-dialog',
  imports: [Dialog, LoadErrorComponent],
  template: `
    <app-dialog
      heading="New simulation"
      [detail]="'In ' + workspaces.current()?.name + '. Only this workspace can see it.'"
      panelClass="max-w-3xl"
      [busy]="loading()"
      testId="new-simulation"
      (closed)="closed.emit()"
    >
      <form class="contents" (submit)="$event.preventDefault(); submit()">
        <div class="dialog-body">
          <div
            class="segmented mb-4 max-sm:grid max-sm:grid-cols-2"
            role="group"
            aria-label="Start from"
          >
            @for (option of starts; track option.id) {
              <button
                type="button"
                class="segment max-sm:last:odd:col-span-2"
                [class.segment-active]="start() === option.id"
                [attr.aria-pressed]="start() === option.id"
                [attr.data-testid]="'start-' + option.id"
                (click)="start.set(option.id)"
              >
                {{ option.label }}
              </button>
            }
          </div>

          @switch (start()) {
            @case ('describe') {
              <div class="field">
                <label class="label" for="new-prompt">What should it show?</label>
                <textarea
                  id="new-prompt"
                  class="textarea"
                  rows="4"
                  [attr.maxlength]="maxPrompt"
                  placeholder="Rabbits and foxes on a grid, with grass that grows back. Chart how many there are."
                  data-testid="new-prompt"
                  [value]="prompt()"
                  (input)="prompt.set($any($event.target).value)"
                ></textarea>
                <p class="hint">
                  Chaox AI writes the code{{
                    workspaces.serverRunsAvailable() ? ' and tries it out' : ''
                  }}. You see what it wrote before anything changes.
                </p>
              </div>
            }
            @case ('example') {
              @if (examples.error(); as failure) {
                <app-load-error
                  message="The examples couldn't be loaded."
                  [detail]="errorText(failure)"
                  (retry)="examples.reload()"
                />
              } @else if (examples.isLoading()) {
                <div class="flex h-72 items-center justify-center" role="status">
                  <span class="spinner text-accent-fg" aria-hidden="true"></span>
                  <span class="sr-only">Loading the examples…</span>
                </div>
              } @else {
                <fieldset>
                  <legend class="sr-only">Example</legend>
                  <div class="grid grid-cols-2 gap-3 sm:grid-cols-3">
                    @for (item of examples.value(); track item.id) {
                      <label
                        class="card-flush card-interactive relative cursor-pointer has-checked:border-accent-fg has-checked:bg-accent-soft has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent-fg forced-colors:has-checked:outline-2 forced-colors:has-checked:outline-[Highlight]"
                        [attr.data-testid]="'example-' + item.id"
                        [title]="item.description"
                      >
                        <input
                          type="radio"
                          name="example"
                          class="sr-only"
                          [checked]="example() === item.id"
                          (change)="example.set(item.id)"
                        />
                        <img
                          [src]="'/examples/' + item.id + '.png'"
                          alt=""
                          width="800"
                          height="500"
                          loading="lazy"
                          class="aspect-[16/10] w-full object-cover"
                        />
                        <span class="block px-3 py-2 text-sm font-medium text-fg">{{
                          item.title
                        }}</span>
                      </label>
                    }
                  </div>
                </fieldset>
              }
            }
            @case ('file') {
              <div class="field">
                <label class="label" for="new-file">Python file</label>
                <input
                  id="new-file"
                  type="file"
                  accept=".py,text/x-python"
                  class="block w-full text-sm text-fg-2 file:btn file:btn-secondary file:btn-sm file:mr-3"
                  aria-describedby="new-file-hint"
                  data-testid="new-file"
                  (change)="open($any($event.target).files?.[0])"
                />
                <p id="new-file-hint" class="hint">
                  One file with <code class="code">setup</code> and <code class="code">step</code>.
                  Data files it reads go into the Files tab afterwards.
                </p>
                @if (fileError(); as message) {
                  <p class="notice notice-danger mt-2" role="alert">{{ message }}</p>
                }
              </div>
            }
            @case ('github') {
              <div class="field">
                <label class="label" for="new-link">Link to a Python file on GitHub</label>
                <input
                  id="new-link"
                  type="url"
                  class="input"
                  autocomplete="off"
                  placeholder="https://github.com/owner/repository/blob/main/sim.py"
                  aria-describedby="new-link-hint"
                  data-testid="new-link"
                  [value]="link()"
                  (input)="link.set($any($event.target).value)"
                />
                <p id="new-link-hint" class="hint">
                  From a public repository, with the data files it reads from the
                  <code class="code">data</code> folder next to it. Your browser gets them from
                  GitHub.
                </p>
                <div role="status">
                  @if (fromGitHub.isLoading()) {
                    <p class="mt-2 flex items-center gap-2 text-sm text-fg-2">
                      <span class="spinner spinner-sm text-accent-fg" aria-hidden="true"></span>
                      Getting it from GitHub…
                    </p>
                  } @else if (gitHubFound(); as found) {
                    <p class="mt-2 text-sm wrap-anywhere text-fg-2" data-testid="github-found">
                      {{ found }}
                    </p>
                  }
                </div>
                @if (linkError(); as message) {
                  <p class="notice notice-danger mt-2" role="alert" data-testid="link-error">
                    {{ message }}
                  </p>
                }
              </div>
            }
          }

          @if (suggested() || typedName() !== null) {
            <div class="field mt-4">
              <label class="label" for="new-name">Name</label>
              <input
                id="new-name"
                type="text"
                class="input"
                [attr.maxlength]="maxName"
                data-testid="new-name"
                [value]="name()"
                (input)="typedName.set($any($event.target).value)"
              />
            </div>
          }

          @if (error(); as message) {
            <p class="notice notice-danger mt-4" role="alert" data-testid="create-error">
              {{ message }}
            </p>
          }
        </div>

        <div class="dialog-footer">
          <button
            type="button"
            [disabled]="loading()"
            (click)="closed.emit()"
            class="btn btn-ghost"
          >
            Cancel
          </button>
          <button
            type="submit"
            class="btn btn-primary"
            data-testid="create"
            [disabled]="loading() || !chosen() || !name().trim()"
          >
            @if (loading()) {
              <span class="spinner spinner-sm" aria-hidden="true"></span>
              Creating…
            } @else {
              {{ start() === 'describe' ? 'Write it' : 'Create simulation' }}
            }
          </button>
        </div>
      </form>
    </app-dialog>
  `,
})
export class NewSimulationDialogComponent {
  readonly workspaces = inject(WorkspaceService);
  private readonly api = inject(ApiService);
  private readonly data = inject(APP_CONFIG).settings.data;

  readonly loading = input(false);
  readonly error = input<string | null>(null);
  readonly closed = output<void>();
  readonly created = output<NewSimulation>();

  readonly maxPrompt = MAX_MESSAGE_LENGTH;
  readonly maxName = MAX_NAME_LENGTH;
  readonly starts: readonly { id: Start; label: string }[] = [
    ...(this.workspaces.aiAvailable() ? [{ id: 'describe' as const, label: 'Describe it' }] : []),
    { id: 'example', label: 'Example' },
    { id: 'file', label: 'Python file' },
    { id: 'github', label: 'GitHub link' },
  ];
  readonly start = signal<Start>(this.starts[0].id);

  readonly prompt = signal('');
  readonly example = signal<string | null>(null);
  readonly examples = resource({
    params: () => (this.start() === 'example' ? true : undefined),
    loader: () => firstValueFrom(this.api.listExamples()),
  });
  private readonly file = signal<NewSimulation | null>(null);
  readonly fileError = signal<string | null>(null);

  readonly link = signal('');
  private readonly gitHubFile = computed(() => parseGitHubLink(this.link()), {
    equal: (a, b) => a?.repository === b?.repository && a?.path === b?.path,
  });
  readonly fromGitHub = resource({
    params: () => this.gitHubFile() ?? undefined,
    loader: ({ params: file }) => fetchSimulation(file, this.data.enabled ? this.data : null),
  });
  readonly linkError = computed(() => {
    if (!this.link().trim()) return null;
    if (!this.gitHubFile()) return GITHUB_LINK_HINT;
    return this.fromGitHub.error()?.message ?? null;
  });
  /** What the link has, in words. */
  readonly gitHubFound = computed(() => {
    const file = this.gitHubFile();
    if (!file || !this.fromGitHub.hasValue()) return null;
    const { files, missing } = this.fromGitHub.value();
    const names = [fileName(file), ...files.map(({ name }) => name)].join(', ');
    return missing.length > 0
      ? `Found ${names}. The code also reads ${missing.join(', ')}, which GitHub doesn't have next to it.`
      : `Found ${names}.`;
  });

  /** What was picked in the way that shows, before a name typed for it. */
  readonly chosen = computed<NewSimulation | null>(() => {
    switch (this.start()) {
      case 'describe': {
        const prompt = this.prompt().trim();
        return prompt ? { name: nameFrom(prompt), prompt } : null;
      }
      case 'example': {
        const item = this.examples.hasValue()
          ? this.examples.value().find(({ id }) => id === this.example())
          : undefined;
        return item
          ? { name: item.title, description: item.description, sourceCode: item.code }
          : null;
      }
      case 'file':
        return this.file();
      case 'github':
        return this.fromGitHub.hasValue() ? this.fromGitHub.value() : null;
    }
  });
  readonly suggested = computed(() => this.chosen()?.name ?? '');
  readonly typedName = signal<string | null>(null);
  readonly name = computed(() => this.typedName() ?? this.suggested());

  async open(file: File | undefined): Promise<void> {
    if (!file) return;
    this.file.set(null);
    this.fileError.set(null);
    try {
      this.file.set(await fromPythonFile(file));
    } catch (error) {
      this.fileError.set((error as Error).message);
    }
  }

  errorText(error: unknown): string {
    return errorMessage(error);
  }

  submit(): void {
    const chosen = this.chosen();
    const name = this.name().trim();
    // A second Enter while the first create is in flight would create two.
    if (this.loading() || !chosen || !name) return;
    this.created.emit({ ...chosen, name });
  }
}
