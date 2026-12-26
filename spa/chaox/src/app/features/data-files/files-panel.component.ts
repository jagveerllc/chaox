import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { HttpEventType } from '@angular/common/http';
import type { Subscription } from 'rxjs';
import { ApiService } from '@/core/services/api.service';
import { ToastService, ConfirmDialogComponent } from '@jagveerllc/platform/ui';
import { errorMessage } from '@jagveerllc/platform/http';
import { RegionDatePipe } from '@jagveerllc/platform/i18n';
import { WorkspaceService } from '@/core/workspace.service';
import { CopyFallbackComponent } from '@/features/simulations/copy-fallback.component';
import { reportRequestError } from '@/features/simulations/runs';
import { saveBlob } from '@/features/simulations/run-export';
import type { DataFile } from '@/api/types';
import { DataFileError } from './data-file-cache';
import { DataFilesStore } from './data-files.store';
import {
  type Preview,
  PREVIEW_LINES,
  PREVIEW_ROWS,
  checkUploads,
  dataSnippet,
  formatBytes,
  isDataFileName,
  previewOf,
} from './data-files';

/** A file chosen to upload, from its check to its answer. */
interface Upload {
  id: number;
  name: string;
  size: number;
  file: Blob;
  state: 'waiting' | 'uploading' | 'done' | 'failed' | 'refused' | 'canceled';
  loaded: number;
  message: string | null;
}

type Confirming =
  { kind: 'replace'; uploads: Upload[]; replaced: DataFile[] } | { kind: 'delete'; file: DataFile };

type PreviewState =
  | { name: string; sha256: string; state: 'loading' }
  | { name: string; sha256: string; state: 'ready'; preview: Preview }
  | { name: string; sha256: string; state: 'error'; message: string };

/**
 * The Files tab (C16): a simulation version's data files, which its code reads with `cx.data(name)`. The list (name,
 * size, when uploaded), previews (a CSV/TSV's first rows as a table, the first lines of JSON or text, always as
 * text), Copy `cx.data("name")` and Download. Editors of an editable version also upload (a button or a drop,
 * several files at once, each checked against the name rule and the limits first, with its progress), replace and
 * delete, each replacement and delete confirmed.
 *
 * The files are the page's {@link DataFilesStore}, which the page binds to the version it shows; its browser runs
 * read the same store.
 */
@Component({
  selector: 'app-files-panel',
  imports: [ConfirmDialogComponent, CopyFallbackComponent, RegionDatePipe],
  host: {
    class: 'block',
    '(dragover)': 'onDragOver($event)',
    '(dragleave)': 'onDragLeave($event)',
    '(drop)': 'onDrop($event)',
  },
  template: `
    @if (!store.enabled) {
      <div class="notice notice-info" data-testid="files-disabled">
        <p>
          This server has no storage for data files, so its simulations can't have any. An
          administrator can turn them on by configuring object storage.
        </p>
      </div>
    } @else {
      <div class="mb-4 flex flex-wrap items-center gap-2">
        @if (editable()) {
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            data-testid="upload-files"
            [disabled]="uploading() || store.files() === null"
            (click)="picker.click()"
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
                d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5"
              />
            </svg>
            Upload files
          </button>
          <input
            #picker
            type="file"
            multiple
            class="hidden"
            data-testid="file-input"
            (change)="onPicked($event)"
          />
          <input
            #replacePicker
            type="file"
            class="hidden"
            data-testid="replace-input"
            (change)="onReplacePicked($event)"
          />
        }
        <p class="hint basis-full">
          Files the code reads with <code class="code">cx.data("name")</code>: CSV, JSON, text,
          NumPy arrays or any other bytes. They belong to this version, like its code, so runs of it
          get the same files.
        </p>
      </div>

      @if (isPublic()) {
        <p class="notice notice-info mb-4" data-testid="files-public">
          Anyone can download published files. Draft files stay in this workspace.
        </p>
      }
      @if (notice(); as text) {
        <p class="notice mb-4" data-testid="files-read-only">{{ text }}</p>
      }
      @if (missingFile(); as name) {
        <div class="notice notice-warning mb-4" role="status" data-testid="files-missing">
          <p class="min-w-0 flex-1">
            The code reads <span class="mono">{{ name }}</span>, which this version doesn't have.
            @if (editable()) {
              Upload a file under that name.
            }
          </p>
          @if (editable()) {
            <button
              type="button"
              class="btn btn-secondary btn-sm shrink-0"
              data-testid="upload-missing"
              [disabled]="uploading() || store.files() === null"
              (click)="chooseAs(name)"
            >
              Upload {{ name }}
            </button>
          }
        </div>
      }

      @if (editable()) {
        <div
          class="mb-4 rounded-xl border border-dashed px-4 py-5 text-center text-sm transition-colors"
          [class]="
            dragging() ? 'border-accent-line bg-accent-soft text-fg' : 'border-line text-fg-3'
          "
          data-testid="drop-zone"
        >
          <p>Drop files here to upload them.</p>
          <p class="mt-1 text-xs text-fg-3">{{ limitsText() }}</p>
        </div>
      }

      @if (uploads().length > 0) {
        <section class="mb-4" aria-label="Uploads">
          <ul class="space-y-2">
            @for (upload of uploads(); track upload.id) {
              <li
                class="panel px-4 py-2.5"
                data-testid="upload-item"
                [attr.data-name]="upload.name"
                [attr.data-state]="upload.state"
              >
                <div class="flex flex-wrap items-center gap-2 text-sm">
                  <span class="mono min-w-0 truncate text-fg">{{ upload.name }}</span>
                  <span class="text-xs text-fg-3">{{ bytes(upload.size) }}</span>
                  <span class="ml-auto text-xs" [class]="uploadTone(upload)">{{
                    uploadLabel(upload)
                  }}</span>
                  @if (upload.state === 'failed' || upload.state === 'refused') {
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm -my-1 -mr-2"
                      data-testid="dismiss-upload"
                      (click)="dismiss(upload)"
                    >
                      Dismiss
                    </button>
                  }
                </div>
                @if (upload.state === 'uploading' || upload.state === 'waiting') {
                  <div
                    class="mt-2 h-1 overflow-hidden rounded-full bg-surface-3"
                    role="progressbar"
                    [attr.aria-label]="'Uploading ' + upload.name"
                    aria-valuemin="0"
                    aria-valuemax="100"
                    [attr.aria-valuenow]="percent(upload)"
                  >
                    <div
                      class="h-full bg-accent transition-all duration-200"
                      [style.width.%]="percent(upload)"
                    ></div>
                  </div>
                }
                @if (upload.message) {
                  <p class="mt-1 text-xs text-danger-fg" role="alert">{{ upload.message }}</p>
                }
              </li>
            }
          </ul>
          @if (uploading()) {
            <button
              type="button"
              class="btn btn-ghost btn-sm mt-2"
              data-testid="cancel-uploads"
              (click)="cancelUploads()"
            >
              Cancel uploads
            </button>
          }
        </section>
      }
      <span class="sr-only" role="status" aria-live="polite">{{ announcement() }}</span>

      @if (store.files(); as files) {
        @if (files.length === 0) {
          <p class="py-6 text-center text-sm text-fg-3" data-testid="no-files">
            No data files{{ editable() ? ' yet' : '' }}.
          </p>
        } @else {
          <p class="mb-2 text-xs text-fg-3" data-testid="files-summary">{{ summary() }}</p>
          <ul class="space-y-3" aria-label="Data files">
            @for (file of files; track file.name) {
              <li class="panel px-4 py-3" data-testid="file-item" [attr.data-name]="file.name">
                <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span class="mono min-w-0 break-all text-sm font-medium text-fg">{{
                    file.name
                  }}</span>
                  <span class="text-xs text-fg-3" data-testid="file-size">{{
                    bytes(file.size)
                  }}</span>
                  <span class="ml-auto text-xs text-fg-3" [title]="file.uploadedAtUtc">{{
                    file.uploadedAtUtc | regionDate: 'dateTime'
                  }}</span>
                </div>
                <div class="mt-3 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-testid="preview-file"
                    [attr.aria-expanded]="previewing() === file.name"
                    (click)="togglePreview(file)"
                  >
                    {{ previewing() === file.name ? 'Hide preview' : 'Preview' }}
                  </button>
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    data-testid="copy-code"
                    (click)="clipboard.copy(snippet(file), 'Copied.', 'code')"
                  >
                    Copy {{ snippet(file) }}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    data-testid="download-file"
                    [disabled]="downloading().has(file.name)"
                    (click)="download(file)"
                  >
                    @if (downloading().has(file.name)) {
                      <span class="spinner spinner-sm"></span>
                    }
                    Download
                  </button>
                  @if (editable()) {
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      data-testid="replace-file"
                      [disabled]="uploading()"
                      (click)="chooseReplacement(file)"
                    >
                      Replace…
                    </button>
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm text-danger-fg"
                      data-testid="delete-file"
                      [disabled]="deleting() !== null || uploading()"
                      (click)="confirming.set({ kind: 'delete', file })"
                    >
                      Delete
                    </button>
                  }
                </div>
                <app-copy-fallback #clipboard [scope]="file.name" />
                @if (previewing() === file.name) {
                  <div class="mt-3" data-testid="file-preview">
                    @switch (previewState()?.state) {
                      @case ('ready') {
                        @if (readyPreview(); as preview) {
                          @switch (preview.kind) {
                            @case ('table') {
                              <div class="max-h-96 overflow-auto rounded-lg border border-line">
                                <table class="data-table mono text-xs" data-testid="preview-table">
                                  <thead>
                                    <tr>
                                      @for (cell of preview.header; track $index) {
                                        <th scope="col">{{ cell }}</th>
                                      }
                                    </tr>
                                  </thead>
                                  <tbody>
                                    @for (row of preview.rows; track $index) {
                                      <tr>
                                        @for (cell of row; track $index) {
                                          <td class="whitespace-pre">{{ cell }}</td>
                                        }
                                      </tr>
                                    }
                                  </tbody>
                                </table>
                              </div>
                              <p class="hint">
                                {{
                                  preview.truncated
                                    ? 'The header and the first ' + previewRows + ' rows.'
                                    : 'The whole file.'
                                }}
                              </p>
                            }
                            @case ('text') {
                              <pre
                                class="mono max-h-96 overflow-auto rounded-lg border border-line bg-surface-2 p-3 text-xs whitespace-pre text-fg-2"
                                data-testid="preview-text"
                                >{{ previewText(preview.lines) }}</pre>
                              <p class="hint">
                                {{
                                  preview.truncated
                                    ? 'The first ' +
                                      previewLines +
                                      ' lines (or less of a long file).'
                                    : 'The whole file.'
                                }}
                              </p>
                            }
                            @case ('none') {
                              <p class="text-sm text-fg-3" data-testid="preview-none">
                                {{ preview.reason }}
                              </p>
                            }
                          }
                        }
                      }
                      @case ('error') {
                        <p class="notice notice-danger text-sm" role="alert">
                          {{ previewError() }}
                        </p>
                      }
                      @default {
                        <p class="flex items-center gap-2 text-sm text-fg-3" role="status">
                          <span class="spinner spinner-sm text-accent-fg"></span>
                          Loading the preview…
                        </p>
                      }
                    }
                  </div>
                }
              </li>
            }
          </ul>
        }
      } @else if (store.error(); as message) {
        <div class="notice notice-danger" role="alert">
          <p class="flex-1">{{ message }}</p>
          <button type="button" class="btn btn-secondary btn-sm" (click)="store.refresh()">
            Try again
          </button>
        </div>
      } @else {
        <div class="flex justify-center py-8">
          <div role="status">
            <div class="spinner text-accent-fg" aria-hidden="true"></div>
            <span class="sr-only">Loading…</span>
          </div>
        </div>
      }
    }

    @if (confirming(); as action) {
      @if (action.kind === 'replace') {
        <app-confirm-dialog
          [title]="replaceTitle(action.replaced)"
          [message]="replaceMessage(action.replaced)"
          confirmLabel="Replace"
          (confirmed)="confirmReplace(action.uploads)"
          (cancelled)="cancelReplace(action.uploads)"
        />
      } @else {
        <app-confirm-dialog
          [title]="'Delete ' + action.file.name + '?'"
          [message]="deleteMessage(action.file)"
          [confirmLabel]="deleting() ? 'Deleting…' : 'Delete'"
          [busy]="deleting() !== null"
          (confirmed)="confirmDelete(action.file)"
          (cancelled)="confirming.set(null)"
        />
      }
    }
  `,
})
export class FilesPanelComponent {
  /** The person may change this version's files: an editor, and the version isn't locked. */
  readonly editable = input(false);
  /** Why the files can't be changed here (a locked version), shown above the list. */
  readonly notice = input<string | null>(null);
  /** The simulation is public, so its files are too. */
  readonly isPublic = input(false);
  /** A data file the code reads that a run or a check found missing (C16 `data_file`). */
  readonly missing = input<string | null>(null);

  readonly store = inject(DataFilesStore);
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);
  private readonly workspaces = inject(WorkspaceService);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  private readonly replacePicker = viewChild<ElementRef<HTMLInputElement>>('replacePicker');

  readonly previewRows = PREVIEW_ROWS;
  readonly previewLines = PREVIEW_LINES;

  readonly uploads = signal<Upload[]>([]);
  readonly uploading = computed(() =>
    this.uploads().some((u) => u.state === 'uploading' || u.state === 'waiting')
  );
  readonly confirming = signal<Confirming | null>(null);
  readonly deleting = signal<string | null>(null);
  readonly downloading = signal<ReadonlySet<string>>(new Set());
  readonly dragging = signal(false);
  readonly announcement = signal('');
  readonly previewing = signal<string | null>(null);
  readonly previewState = signal<PreviewState | null>(null);
  readonly readyPreview = computed(() => {
    const state = this.previewState();
    return state?.state === 'ready' ? state.preview : null;
  });
  readonly previewError = computed(() => {
    const state = this.previewState();
    return state?.state === 'error' ? state.message : '';
  });

  /** The missing file, while it still is (and its name could be a file's). */
  readonly missingFile = computed(() => {
    const name = this.missing();
    const files = this.store.files();
    if (!name || !files || !isDataFileName(name)) return null;
    return files.some((file) => file.name === name) ? null : name;
  });

  readonly limitsText = computed(() => {
    const limits = this.store.limits();
    return `Up to ${formatBytes(limits.maxFileBytes)} each, ${limits.maxFiles} files and ${formatBytes(limits.maxTotalBytes)} in all. Names use letters, digits, dots, hyphens and underscores.`;
  });
  readonly summary = computed(() => {
    const files = this.store.files() ?? [];
    const limits = this.store.limits();
    return `${files.length} of ${limits.maxFiles} files · ${formatBytes(this.store.totalBytes())} of ${formatBytes(limits.maxTotalBytes)}`;
  });

  private nextId = 1;
  /** The name the next file chosen with the single-file picker is uploaded under (Replace…, Upload x.csv). */
  private uploadAs: string | null = null;
  private subscription: Subscription | null = null;
  private destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.subscription?.unsubscribe();
    });
  }

  bytes(size: number): string {
    return formatBytes(size);
  }

  snippet(file: DataFile): string {
    return dataSnippet(file.name);
  }

  previewText(lines: string[]): string {
    return lines.join('\n');
  }

  percent(upload: Upload): number {
    return upload.size > 0 ? Math.min(100, Math.round((upload.loaded / upload.size) * 100)) : 0;
  }

  uploadLabel(upload: Upload): string {
    switch (upload.state) {
      case 'waiting':
        return 'Waiting';
      case 'uploading':
        return `${this.percent(upload)}%`;
      case 'done':
        return 'Uploaded';
      case 'canceled':
        return 'Canceled';
      case 'refused':
        return 'Not uploaded';
      default:
        return 'Failed';
    }
  }

  uploadTone(upload: Upload): string {
    if (upload.state === 'done') return 'text-success-fg';
    if (upload.state === 'failed' || upload.state === 'refused') return 'text-danger-fg';
    return 'text-fg-3';
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Uploads
  // ---------------------------------------------------------------------------------------------------------------

  onPicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    this.choose(files.map((file) => ({ name: file.name, file })));
  }

  chooseReplacement(file: DataFile): void {
    this.chooseAs(file.name);
  }

  /** Picks one file to upload under `name`. */
  chooseAs(name: string): void {
    if (this.uploading()) return;
    this.uploadAs = name;
    this.replacePicker()?.nativeElement.click();
  }

  /** A replacement (or a missing file) gets the name it was chosen for, whatever the chosen file is called. */
  onReplacePicked(event: Event): void {
    const input = event.target as HTMLInputElement;
    const chosen = input.files?.[0];
    input.value = '';
    const name = this.uploadAs;
    this.uploadAs = null;
    if (chosen && name) this.choose([{ name, file: chosen }]);
  }

  onDragOver(event: DragEvent): void {
    if (!this.editable() || !this.store.enabled || !carriesFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    this.dragging.set(true);
  }

  onDragLeave(event: DragEvent): void {
    const to = event.relatedTarget as Node | null;
    if (!to || !this.host.nativeElement.contains(to)) this.dragging.set(false);
  }

  onDrop(event: DragEvent): void {
    this.dragging.set(false);
    if (!this.editable() || !this.store.enabled || !carriesFiles(event)) return;
    event.preventDefault();
    const transfer = event.dataTransfer;
    if (!transfer) return;
    // A folder comes as a File too (of no use); its item says it's a directory.
    const items = Array.from(transfer.items ?? []).filter((item) => item.kind === 'file');
    const isFolder = (i: number) => !!items[i]?.webkitGetAsEntry?.()?.isDirectory;
    const files = Array.from(transfer.files ?? []);
    const kept = files.filter((_, i) => !isFolder(i));
    if (kept.length < files.length)
      this.toast.info("Folders can't be uploaded; drop the files in them instead.");
    this.choose(kept.map((file) => ({ name: file.name, file })));
  }

  /** Checks the chosen files, then uploads those that pass (after a confirmation when some replace a file). */
  choose(chosen: { name: string; file: Blob }[]): void {
    const existing = this.store.files();
    if (chosen.length === 0 || !this.editable() || !this.store.target()) return;
    // The checks need the files there are.
    if (!existing) {
      this.toast.info('Wait for the list of files to load, then add files.');
      return;
    }
    if (this.uploading()) {
      this.toast.info('Wait for the uploads to finish, then add more files.');
      return;
    }
    const checks = checkUploads(
      existing,
      chosen.map(({ name, file }) => ({ name, size: file.size })),
      this.store.limits()
    );
    const uploads: Upload[] = checks.map((check, i) => ({
      id: this.nextId++,
      name: check.name,
      size: check.size,
      file: chosen[i].file,
      state: check.ok ? 'waiting' : 'refused',
      loaded: 0,
      message: check.ok ? null : check.problem,
    }));
    // The last batch's finished uploads make room for this one; failures stay until dismissed.
    this.uploads.update((list) => [
      ...list.filter((u) => u.state === 'failed' || u.state === 'refused'),
      ...uploads,
    ]);
    const accepted = uploads.filter((u) => u.state === 'waiting');
    const replaced = checks.flatMap((check) =>
      check.ok && check.replaces ? [check.replaces] : []
    );
    if (accepted.length === 0) return;
    if (replaced.length > 0) {
      this.confirming.set({ kind: 'replace', uploads: accepted, replaced });
    } else {
      this.upload(accepted);
    }
  }

  replaceTitle(replaced: DataFile[]): string {
    return replaced.length === 1
      ? `Replace ${replaced[0].name}?`
      : `Replace ${replaced.length} files?`;
  }

  replaceMessage(replaced: DataFile[]): string {
    const names = replaced.map((file) => file.name).join(', ');
    return `${names} ${replaced.length === 1 ? 'is' : 'are'} replaced by the file${replaced.length === 1 ? '' : 's'} you chose. Runs of this version from now on read the new ${replaced.length === 1 ? 'one' : 'ones'}; runs already made keep their recordings.`;
  }

  confirmReplace(uploads: Upload[]): void {
    this.confirming.set(null);
    this.upload(uploads);
  }

  cancelReplace(uploads: Upload[]): void {
    this.confirming.set(null);
    const ids = new Set(uploads.map((u) => u.id));
    this.uploads.update((list) => list.filter((u) => !ids.has(u.id)));
  }

  /** Stops the upload under way (the server keeps no part of it) and those still waiting. */
  cancelUploads(): void {
    this.subscription?.unsubscribe();
    this.subscription = null;
    this.uploads.update((list) =>
      list.filter((u) => u.state !== 'uploading' && u.state !== 'waiting' && u.state !== 'done')
    );
    this.announcement.set('Uploads canceled.');
  }

  dismiss(upload: Upload): void {
    this.uploads.update((list) => list.filter((u) => u.id !== upload.id));
  }

  /** Uploads one file at a time, in order, so each one's check against the limits stays true. */
  private upload(batch: Upload[]): void {
    const ids = new Set(batch.map((u) => u.id));
    let done = 0;
    const next = (): void => {
      if (this.destroyed) return;
      const upload = this.uploads().find((u) => ids.has(u.id) && u.state === 'waiting');
      if (!upload) {
        this.subscription = null;
        this.finish(done);
        return;
      }
      const simulationId = this.store.target()?.simulationId;
      if (!simulationId) return;
      this.patch(upload.id, { state: 'uploading', loaded: 0 });
      let answered = false;
      this.subscription = this.api.putDataFile(simulationId, upload.name, upload.file).subscribe({
        next: (event) => {
          if (event.type === HttpEventType.UploadProgress) {
            this.patch(upload.id, { loaded: event.loaded });
          } else if (event.type === HttpEventType.Response && event.body) {
            answered = true;
            this.store.upsert(event.body);
            if (this.previewing() === upload.name) this.previewing.set(null);
            this.patch(upload.id, { state: 'done', loaded: upload.size });
            done++;
          }
        },
        error: (error: unknown) => {
          this.patch(upload.id, {
            state: 'failed',
            message: errorMessage(error, { other: `${upload.name} couldn't be uploaded.` }),
          });
          next();
        },
        complete: () => {
          if (!answered) {
            this.patch(upload.id, {
              state: 'failed',
              message: `The server didn't say whether ${upload.name} was saved. Reload the page to see.`,
            });
          }
          next();
        },
      });
    };
    next();
  }

  private finish(done: number): void {
    // Uploads that went through leave the list once they all have; their files are in it.
    this.uploads.update((list) => list.filter((u) => u.state !== 'done' && u.state !== 'canceled'));
    if (done > 0) {
      const text = done === 1 ? 'File uploaded.' : `${done} files uploaded.`;
      this.announcement.set(text);
      this.toast.success(text);
    }
  }

  private patch(id: number, change: Partial<Upload>): void {
    this.uploads.update((list) => list.map((u) => (u.id === id ? { ...u, ...change } : u)));
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Delete, download, preview
  // ---------------------------------------------------------------------------------------------------------------

  deleteMessage(file: DataFile): string {
    return `Code that reads it with ${dataSnippet(file.name)} fails from now on. Runs already made keep their recordings, and published versions keep their own files.`;
  }

  confirmDelete(file: DataFile): void {
    const simulationId = this.store.target()?.simulationId;
    if (this.deleting() || !simulationId) return;
    this.deleting.set(file.name);
    this.api.deleteDataFile(simulationId, file.name).subscribe({
      next: () => {
        this.deleting.set(null);
        this.confirming.set(null);
        this.store.remove(file.name);
        if (this.previewing() === file.name) this.previewing.set(null);
        this.toast.success(`${file.name} deleted.`);
      },
      error: (error: unknown) => {
        this.deleting.set(null);
        this.confirming.set(null);
        reportRequestError(error, this.toast, this.workspaces, `${file.name} couldn't be deleted.`);
      },
    });
  }

  async download(file: DataFile): Promise<void> {
    if (this.downloading().has(file.name)) return;
    this.downloading.update((names) => new Set([...names, file.name]));
    try {
      const data = await this.store.bytes(file);
      saveBlob(this.document, new Blob([data], { type: 'application/octet-stream' }), file.name);
    } catch (error) {
      this.toast.error(loadError(error, file.name));
    } finally {
      this.downloading.update((names) => new Set([...names].filter((name) => name !== file.name)));
    }
  }

  async togglePreview(file: DataFile): Promise<void> {
    if (this.previewing() === file.name) {
      this.previewing.set(null);
      return;
    }
    this.previewing.set(file.name);
    const current = this.previewState();
    if (current?.name === file.name && current.sha256 === file.sha256 && current.state !== 'error')
      return;
    const key = { name: file.name, sha256: file.sha256 };
    this.previewState.set({ ...key, state: 'loading' });
    try {
      const data = await this.store.bytes(file);
      if (this.previewState()?.name !== file.name) return;
      this.previewState.set({ ...key, state: 'ready', preview: previewOf(file.name, data) });
    } catch (error) {
      if (this.previewState()?.name !== file.name) return;
      this.previewState.set({
        ...key,
        state: 'error',
        message: loadError(error, file.name),
      });
    }
  }
}

/** A drag that carries files (not text or a link from the page). */
function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

function loadError(error: unknown, name: string): string {
  return error instanceof DataFileError
    ? error.message
    : errorMessage(error, { other: `${name} couldn't be loaded.` });
}
