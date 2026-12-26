/**
 * C4 recordings on the host side: checking what the player page exported before it is uploaded, the upload's
 * form, and fetching a saved run's files for a lazy replay.
 */
import type { Observable } from 'rxjs';
import { errorMessage } from '@jagveerllc/platform/http';
import { isArrayBuffer, isRecordingPath } from './protocol';
import type { RecordingFetcher } from './player-host';

/** run.json, sim.py, metrics.csv, logs.jsonl and at most 200 frame chunks (C11 upload). */
const MAX_FILES = 204;

/** An exported recording that passed {@link checkRecording}. */
export interface CheckedRecording {
  files: Record<string, ArrayBuffer>;
  /** The recording's size: what the upload cap (`runs.maxUploadBytes`) is compared with. */
  bytes: number;
  runJson: Record<string, unknown>;
}

/** Why an exported recording can't be saved; the message is for people. */
export class RecordingError extends Error {
  override readonly name = 'RecordingError';
}

/**
 * Checks a recording the player page exported. The page runs user code, so its files are untrusted: only C4
 * paths, at most as many as the API takes, with a run.json manifest of format `chaox-run/1` and the source.
 */
export function checkRecording(files: Record<string, ArrayBuffer>): CheckedRecording {
  const paths = Object.keys(files);
  if (paths.length === 0) throw new RecordingError('The player sent no recording.');
  if (paths.length > MAX_FILES)
    throw new RecordingError(
      `The recording has ${paths.length} files; at most ${MAX_FILES} can be saved.`
    );
  let bytes = 0;
  for (const path of paths) {
    if (!isRecordingPath(path) || !isArrayBuffer(files[path])) {
      throw new RecordingError('The recording has a file that is not part of a run.');
    }
    bytes += files[path].byteLength;
  }
  if (!files['sim.py']) throw new RecordingError('The recording has no source (sim.py).');
  if (!files['run.json']) throw new RecordingError('The recording has no manifest (run.json).');
  let runJson: unknown;
  try {
    runJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(files['run.json']));
  } catch {
    throw new RecordingError("The recording's manifest (run.json) is not JSON.");
  }
  if (
    typeof runJson !== 'object' ||
    runJson === null ||
    Array.isArray(runJson) ||
    !/^chaox-run\/1(?:\.|$)/.test(String((runJson as Record<string, unknown>)['format']))
  ) {
    throw new RecordingError("The recording's manifest (run.json) is not a chaox-run/1 manifest.");
  }
  return { files, bytes, runJson: runJson as Record<string, unknown> };
}

/** The upload body: one file part per recording file, named by its C4 path (C11 "Saving a browser run"). */
export function recordingForm(files: Record<string, ArrayBuffer>): FormData {
  const form = new FormData();
  for (const [path, data] of Object.entries(files)) {
    form.append(path, new Blob([data]), path.slice(path.lastIndexOf('/') + 1));
  }
  return form;
}

/** A recording size for people: `12.3 MB`, `840 KB`. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/**
 * A {@link RecordingFetcher} over the API (`getFile(path)` is `ApiService.getRunFile` for one run): the request
 * carries the user's credentials, and an abort cancels it.
 */
export function apiRecordingFetcher(
  getFile: (path: string) => Observable<ArrayBuffer>
): RecordingFetcher {
  return (path, signal) =>
    new Promise<ArrayBuffer>((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('The replay was replaced.', 'AbortError'));
        return;
      }
      const subscription = getFile(path).subscribe({
        next: (data) => resolve(data),
        error: (error: unknown) =>
          reject(new Error(errorMessage(error, { other: `${path} could not be fetched.` }))),
      });
      signal.addEventListener(
        'abort',
        () => {
          subscription.unsubscribe();
          reject(new DOMException('The replay was replaced.', 'AbortError'));
        },
        { once: true }
      );
    });
}
