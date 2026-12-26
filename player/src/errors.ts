/** Data that doesn't follow the frame, chunk or recording format (CONTRACTS.md C3, C4). */
export class FormatError extends Error {
  override name = 'FormatError';
}

/** Thrown into a pending `loadRecording()` when a later `reset()`, `loadRecording()` or `destroy()` replaces it. */
export class AbortError extends Error {
  override name = 'AbortError';
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Settles like `promise`, or rejects with an AbortError as soon as `signal` aborts (even if `promise` never
 * settles: a source whose host stopped answering must not leave the caller waiting forever).
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new AbortError('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new AbortError('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Calls each listener; one that throws is logged and doesn't stop the player or the other listeners. */
export function notify<T>(listeners: Iterable<(value: T) => void>, value: T, event: string): void {
  for (const listener of [...listeners]) {
    try {
      listener(value);
    } catch (error) {
      console.error(`@chaox/player: a '${event}' listener threw`, error);
    }
  }
}
