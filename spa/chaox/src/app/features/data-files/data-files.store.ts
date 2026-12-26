import { Injectable, computed, inject, signal, untracked } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { APP_CONFIG } from '@/core/settings';
import { ApiService } from '@/core/services/api.service';
import type { DataFile, DataLimits } from '@/api/types';
import { DataFileCache, DataFileError } from './data-file-cache';
import { compareBytes, isDataFileName, sortFiles, totalBytes } from './data-files';

/** What a browser run of the bound version gets: the files as the server lists them now, and their bytes. */
export interface RunFiles {
  files: DataFile[];
  /** Copies of the bytes by name, for the player page to own (C16 `load.files`). */
  data: Record<string, ArrayBuffer>;
}

/** The version whose files are shown: a version number, or null for the current (editable) version. */
interface Target {
  simulationId: string;
  version: number | null;
}

/**
 * One page's data files (C16): the list of the version it shows, for its Files tab and its browser runs. Provided
 * by the page (`providers: [DataFilesStore]`), bound with {@link bind}. Without storage on the server
 * (`data.enabled` false) every version has no files and nothing is fetched.
 */
@Injectable()
export class DataFilesStore {
  private readonly api = inject(ApiService);
  private readonly cache = inject(DataFileCache);
  private readonly config = inject(APP_CONFIG).settings.data;

  /** The server stores data files. */
  readonly enabled = this.config.enabled;
  /** The server's caps: from `/api/config`, then from each list. */
  readonly limits = signal<DataLimits>({
    maxFileBytes: this.config.maxFileBytes,
    maxFiles: this.config.maxFiles,
    maxTotalBytes: this.config.maxTotalBytes,
  });
  readonly target = signal<Target | null>(null);
  private readonly loaded = signal<{ target: Target; files: DataFile[] } | null>(null);
  readonly loading = signal(false);
  /** Why the list couldn't be loaded. */
  readonly error = signal<string | null>(null);
  private generation = 0;

  /** The bound version's files, sorted by name; null until they are known. */
  readonly files = computed<DataFile[] | null>(() => {
    const target = this.target();
    if (!target) return null;
    if (!this.enabled) return [];
    const loaded = this.loaded();
    return loaded && sameTarget(loaded.target, target) ? loaded.files : null;
  });
  /** A run can be loaded: the files are known, or couldn't be (the run then says why). */
  readonly settled = computed(() => this.files() !== null || this.error() !== null);
  /** Names and hashes of the files: what makes a run with them the same run again. */
  readonly fingerprint = computed(() => fingerprint(this.files() ?? []));
  readonly totalBytes = computed(() => totalBytes(this.files() ?? []));

  /** Shows (and loads) the files of `simulationId`'s version `version` (null: its current version). */
  bind(simulationId: string, version: number | null): void {
    // Pages bind from effects, which shouldn't depend on what binding reads.
    untracked(() => {
      const target = { simulationId, version };
      const current = this.target();
      if (current && sameTarget(current, target)) return;
      this.generation++;
      this.target.set(target);
      this.error.set(null);
      this.loading.set(false);
      if (this.enabled) void this.refresh();
    });
  }

  /** Loads the list again; resolves to it, or to null when it couldn't be loaded (then {@link error} says why). */
  async refresh(): Promise<DataFile[] | null> {
    const target = this.target();
    if (!target) return null;
    if (!this.enabled) return [];
    // A run and the Files tab can refresh the same version concurrently.
    const generation = ++this.generation;
    this.loading.set(true);
    try {
      const list = await firstValueFrom(
        this.api.listDataFiles(target.simulationId, target.version)
      );
      if (generation !== this.generation) return null;
      const files = sortFiles((list.files ?? []).filter((file) => isDataFileName(file.name)));
      this.loaded.set({ target, files });
      if (list.limits) this.limits.set({ ...this.limits(), ...validLimits(list.limits) });
      this.error.set(null);
      return files;
    } catch (error) {
      if (generation === this.generation) {
        // Never reuse private bytes after access was refused or the version disappeared.
        if (error instanceof HttpErrorResponse && [401, 403, 404].includes(error.status)) {
          this.loaded.set(null);
        }
        this.error.set(`The data files couldn't be loaded: ${errorMessage(error)}`);
      }
      return null;
    } finally {
      if (generation === this.generation) this.loading.set(false);
    }
  }

  /** An upload's answer: the file is new, or replaces the one of its name. */
  upsert(file: DataFile): void {
    this.update((files) => [...files.filter((f) => f.name !== file.name), file]);
  }

  /** A file was deleted. */
  remove(name: string): void {
    this.update((files) => files.filter((f) => f.name !== name));
  }

  /** A file's bytes, through the cache (for a preview or a download): don't transfer or change them. */
  bytes(file: DataFile): Promise<ArrayBuffer> {
    const target = this.target();
    if (!target) return Promise.reject(new DataFileError('No simulation is open.'));
    return this.cache.get(target.simulationId, file, target.version);
  }

  /**
   * The files for a browser run of the bound version: the list is loaded again first, so the run gets what the
   * server has now (an agent may have changed a file); on transient failures the last known list is used. Rejects with a
   * {@link DataFileError} when the files can't be had, or hold more than a run takes.
   */
  async forRun(): Promise<RunFiles> {
    const target = this.target();
    if (!target || !this.enabled) return { files: [], data: {} };
    const listed = await this.refresh();
    // Bound to another version meanwhile: this run is stale (its page loads the new version).
    if (this.target() !== target) throw new DataFileError('The version shown changed.');
    if (this.loading()) throw new DataFileError('The data files are being refreshed. Try again.');
    const files = listed ?? this.files();
    if (!files) throw new DataFileError(this.error() ?? "The data files couldn't be loaded.");
    const total = totalBytes(files);
    const max = this.limits().maxTotalBytes;
    if (total > max) {
      const [all, most] = compareBytes(total, max);
      throw new DataFileError(`The data files hold ${all}; a run takes at most ${most}.`);
    }
    const data = await this.cache.copies(target.simulationId, files, target.version);
    if (
      target !== this.target() ||
      fingerprint(files) !== this.fingerprint() ||
      this.files() === null
    ) {
      throw new DataFileError(
        'The data files changed while loading. Run again to use the latest files.'
      );
    }
    return { files, data };
  }

  private update(change: (files: DataFile[]) => DataFile[]): void {
    const loaded = this.loaded();
    const target = this.target();
    if (!loaded || !target || !sameTarget(loaded.target, target)) return;
    // A list requested before this successful write could undo the change locally.
    this.generation++;
    this.loading.set(false);
    this.loaded.set({ target, files: sortFiles(change(loaded.files)) });
  }
}

function sameTarget(a: Target, b: Target): boolean {
  return a.simulationId === b.simulationId && a.version === b.version;
}

export function fingerprint(files: readonly DataFile[]): string {
  return files.map((file) => `${file.name}:${file.sha256}`).join('|');
}

/** The caps a list carried, each a positive whole number. */
function validLimits(limits: Partial<DataLimits>): Partial<DataLimits> {
  const valid: Partial<DataLimits> = {};
  for (const key of ['maxFileBytes', 'maxFiles', 'maxTotalBytes'] as const) {
    const value = limits[key];
    if (Number.isSafeInteger(value) && (value as number) > 0) valid[key] = value;
  }
  return valid;
}
