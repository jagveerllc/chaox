import { Injectable, computed, signal } from '@angular/core';
import type { DataFile } from '@/api/types';
import { sha256 } from './data-file-cache';
import { DataFilesStore, type RunFiles } from './data-files.store';
import { sortFiles } from './data-files';

interface LocalFile {
  file: DataFile;
  bytes: ArrayBuffer;
}

/** The data files of code that no simulation here has yet: they are only in this page. */
@Injectable()
export class LocalDataFiles extends DataFilesStore {
  private readonly local = signal<LocalFile[]>([]);
  override readonly files = computed(() => sortFiles(this.local().map(({ file }) => file)));

  async show(files: readonly File[]): Promise<void> {
    const uploadedAtUtc = new Date().toISOString();
    this.local.set(
      await Promise.all(
        files.map(async (file) => {
          const bytes = await file.arrayBuffer();
          const { name, size } = file;
          return {
            file: { name, size, sha256: (await sha256(bytes)) ?? '', uploadedAtUtc },
            bytes,
          };
        })
      )
    );
  }

  override refresh(): Promise<DataFile[]> {
    return Promise.resolve(this.files());
  }

  override bytes(file: DataFile): Promise<ArrayBuffer> {
    const found = this.local().find((it) => it.file.name === file.name);
    return found ? Promise.resolve(found.bytes) : Promise.reject(new Error('No such file.'));
  }

  override forRun(): Promise<RunFiles> {
    // Copies: a run's bytes are transferred to the player page.
    const data = this.local().map(({ file, bytes }) => [file.name, bytes.slice(0)]);
    return Promise.resolve({ files: this.files(), data: Object.fromEntries(data) });
  }
}
