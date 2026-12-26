import { DestroyRef, inject } from '@angular/core';
import { PagedList, type PagedListOptions } from '@jagveerllc/platform/lists';
import { Announcer } from '@jagveerllc/platform/ui';

/** How often what hasn't ended is read again. */
export const POLL_MS = 3000;

/** What a list is newest first by. */
interface Listed {
  id: string;
  createdAtUtc: string;
}

export interface LiveListOptions<T> extends PagedListOptions<T> {
  /** Whether an item still changes by itself. While one does, the newest page is read again every few seconds. */
  changing: (item: T) => boolean;
  /** Nobody needs that now, such as while the item that is open reads itself. */
  paused?: () => boolean;
  /** What the newest page says now, before it is shown, and the items shown until now that are gone from it. */
  polled?: (page: readonly T[], gone: readonly T[]) => void;
}

/** A {@link PagedList}, newest first, of things that change by themselves until they end: runs and sweeps. */
export class LiveList<T extends Listed> extends PagedList<T> {
  constructor(
    private readonly live: LiveListOptions<T>,
    announcer: Announcer
  ) {
    super(live, announcer);
  }

  /** Reads the newest page again if something shown still changes. */
  tick(): void {
    if (this.loading() || this.loadingMore() || this.live.paused?.()) return;
    if (this.items().some(this.live.changing)) void this.poll();
  }

  /** Adds an item, or replaces what is shown of it. */
  upsert(item: T): void {
    this.items.update((items) =>
      [item, ...items.filter((i) => i.id !== item.id)].sort((a, b) => created(b) - created(a))
    );
  }

  /**
   * The newest page replaces what was shown of its items. Items from later pages stay, and items that should be on it
   * but aren't (deleted elsewhere, or no longer what the list is filtered by) go. An answer the list has moved on
   * from meanwhile is dropped, and a failure is left to the next time.
   */
  private async poll(): Promise<void> {
    const shown = this.items();
    const page = await this.live.fetch(undefined).catch(() => null);
    if (!page || this.loading() || this.items() !== shown) return;
    const ids = new Set(page.items.map((item) => item.id));
    const last = page.nextCursor ? page.items.at(-1) : undefined;
    const missing = shown.filter((item) => !ids.has(item.id));
    const older = missing.filter((item) => last && created(item) < created(last));
    this.live.polled?.(
      page.items,
      missing.filter((item) => !older.includes(item))
    );
    this.items.set([...page.items, ...older]);
  }
}

function created(item: Listed): number {
  return Date.parse(item.createdAtUtc);
}

/** A {@link LiveList} for the page or component being created, which stops with it. Read it with `inlineErrors()`. */
export function liveList<T extends Listed>(options: LiveListOptions<T>): LiveList<T> {
  const list = new LiveList(options, inject(Announcer));
  const timer = setInterval(() => list.tick(), POLL_MS);
  inject(DestroyRef).onDestroy(() => {
    clearInterval(timer);
    list.clear();
  });
  return list;
}
