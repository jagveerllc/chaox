import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { ApiService } from '@/core/services/api.service';
import type { DataFile } from '@/api/types';

/** How many bytes of data files the cache keeps; the least recently used go first. */
export const MAX_CACHE_BYTES = 256 * 1024 * 1024;

/** A data file couldn't be fetched, or what came isn't the file the list named. The message is for people. */
export class DataFileError extends Error {
  override readonly name = 'DataFileError';
}

/**
 * Data files' bytes in memory, by simulation and sha256 (C16), so a run, a preview and a download fetch each file
 * once, and versions that share a file share its bytes. The bytes come through the API with the user's credentials
 * (`GET /api/simulations/{id}/data/{name}`) and are checked against the list's entry before they are kept: the size,
 * the `ETag` (the sha256) and, where the browser offers it (a secure context), the sha256 of the bytes.
 *
 * Entries are per simulation, not only per sha256: a simulation's code never gets bytes it couldn't have fetched.
 */
@Injectable({ providedIn: 'root' })
export class DataFileCache {
  private readonly api = inject(ApiService);
  /** Insertion order is use order: the first entry is the least recently used. */
  private readonly entries = new Map<string, ArrayBuffer>();
  private readonly pending = new Map<string, Promise<ArrayBuffer>>();
  private bytes = 0;

  /**
   * The file's bytes: the cached buffer itself, which must not be transferred (use {@link copies} for that).
   * `version` is the version number the file belongs to (null: the current version).
   */
  get(simulationId: string, file: DataFile, version: number | null): Promise<ArrayBuffer> {
    const key = `${simulationId}/${file.sha256}`;
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return Promise.resolve(cached);
    }
    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.fetch(simulationId, file, version)
        .then((data) => {
          this.keep(key, data);
          return data;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    return pending;
  }

  /** Copies of the files' bytes by name, for the player page to own (they are transferred to it). */
  async copies(
    simulationId: string,
    files: readonly DataFile[],
    version: number | null
  ): Promise<Record<string, ArrayBuffer>> {
    const buffers = await Promise.all(files.map((file) => this.get(simulationId, file, version)));
    const copies = Object.create(null) as Record<string, ArrayBuffer>;
    files.forEach((file, i) => (copies[file.name] = buffers[i].slice(0)));
    return copies;
  }

  /** Drops everything (tests). */
  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  private async fetch(
    simulationId: string,
    file: DataFile,
    version: number | null
  ): Promise<ArrayBuffer> {
    let data: ArrayBuffer | null;
    let etag: string | null;
    try {
      const response = await firstValueFrom(this.api.getDataFile(simulationId, file.name, version));
      data = response.body;
      etag = response.headers.get('ETag');
    } catch (error) {
      throw new DataFileError(`${file.name} couldn't be loaded: ${errorMessage(error)}`);
    }
    const changed = new DataFileError(
      `${file.name} changed on the server while it was being loaded. Try again.`
    );
    if (!data || data.byteLength !== file.size) throw changed;
    const tag = etag?.replace(/^W\//, '').replace(/"/g, '').toLowerCase();
    if (tag && tag !== file.sha256.toLowerCase()) throw changed;
    const digest = await sha256(data);
    if (digest !== null && digest !== file.sha256.toLowerCase()) throw changed;
    return data;
  }

  private keep(key: string, data: ArrayBuffer): void {
    this.entries.set(key, data);
    this.bytes += data.byteLength;
    for (const [oldest, buffer] of this.entries) {
      if (this.bytes <= MAX_CACHE_BYTES || oldest === key) break;
      this.entries.delete(oldest);
      this.bytes -= buffer.byteLength;
    }
  }
}

/** The bytes' sha256 in lowercase hex; null where the browser has no Web Crypto (plain http on another host). */
export async function sha256(data: ArrayBuffer): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const digest = new Uint8Array(await subtle.digest('SHA-256', data));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}
