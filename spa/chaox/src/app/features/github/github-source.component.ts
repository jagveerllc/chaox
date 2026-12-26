import { Component, computed, inject, input, output, signal } from '@angular/core';
import { ConfirmDialogComponent, ToastService } from '@jagveerllc/platform/ui';
import { DataFileUploads } from '@/features/data-files/data-file-uploads';
import { sha256 } from '@/features/data-files/data-file-cache';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { fetchSimulation, fileName, parseGitHubLink } from './github';

/** What GitHub has that the draft doesn't. */
interface Update {
  /** Null when the editor has this code already. */
  code: string | null;
  files: File[];
  /** Names of the draft's files that they replace. */
  replaced: string[];
}

/**
 * Where a simulation's code comes from on GitHub, and for its editors "Get the latest version": the page gets the new
 * code to put in its editor, and the draft gets the data files that changed.
 */
@Component({
  selector: 'app-github-source',
  host: { class: 'flex flex-wrap gap-x-3 gap-y-1.5' },
  imports: [ConfirmDialogComponent],
  template: `
    <a
      [href]="url()"
      target="_blank"
      rel="noopener noreferrer"
      class="link"
      data-testid="from-github"
      >{{ label() }}<span class="sr-only"> (opens GitHub in a new tab)</span></a
    >
    @if (code() !== null) {
      <button
        type="button"
        class="link"
        [disabled]="busy()"
        (click)="check()"
        data-testid="github-latest"
      >
        {{ busy() ? 'Checking…' : 'Get the latest version' }}
      </button>
    }
    @if (confirming(); as update) {
      <app-confirm-dialog
        [title]="
          update.replaced.length === 1
            ? 'Replace ' + update.replaced[0] + '?'
            : 'Replace ' + update.replaced.length + ' data files?'
        "
        [message]="
          (update.replaced.length === 1
            ? 'GitHub has another version of this data file.'
            : 'GitHub has other versions of ' + update.replaced.join(', ') + '.') +
          ' Runs of the draft read the new data from now on. Published versions and saved runs stay as they are.'
        "
        confirmLabel="Replace"
        (confirmed)="apply(update)"
        (cancelled)="confirming.set(null)"
      />
    }
  `,
})
export class GitHubSourceComponent {
  readonly url = input.required<string>();
  /** The code in the editor; null where it can't be changed. */
  readonly code = input<string | null>(null);
  /** Other code than the editor's. */
  readonly latest = output<string>();

  private readonly dataFiles = inject(DataFilesStore);
  private readonly uploads = inject(DataFileUploads);
  private readonly toast = inject(ToastService);

  private readonly file = computed(() => parseGitHubLink(this.url()));
  protected readonly label = computed(() => {
    const file = this.file();
    return file ? `${fileName(file)} in ${file.repository}` : this.url();
  });
  protected readonly busy = signal(false);
  protected readonly confirming = signal<Update | null>(null);

  protected async check(): Promise<void> {
    const file = this.file();
    if (!file || this.busy()) return;
    this.busy.set(true);
    try {
      const store = this.dataFiles;
      const found = await fetchSimulation(file, store.enabled ? store.limits() : null);
      const current = await store.refresh();
      if (!current) throw new Error(store.error() ?? "The data files couldn't be loaded.");
      const hashes = new Map(current.map(({ name, sha256 }) => [name, sha256]));
      const files: File[] = [];
      for (const it of found.files)
        if ((await sha256(await it.arrayBuffer())) !== hashes.get(it.name)) files.push(it);
      const update: Update = {
        code: found.sourceCode === this.code() ? null : found.sourceCode,
        files,
        replaced: files.map(({ name }) => name).filter((name) => hashes.has(name)),
      };
      if (update.replaced.length > 0) this.confirming.set(update);
      else await this.apply(update);
    } catch (error) {
      this.toast.error((error as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  protected async apply({ code, files }: Update): Promise<void> {
    this.confirming.set(null);
    const id = this.dataFiles.target()?.simulationId;
    const saved = id ? await this.uploads.save(id, files) : [];
    for (const file of saved) this.dataFiles.upsert(file);
    if (code !== null) this.latest.emit(code);
    else if (files.length === 0) this.toast.success('This is the latest version.');
    else if (saved.length > 0)
      this.toast.success(`Now with ${saved.map(({ name }) => name).join(', ')} from GitHub.`);
  }
}
