import type { ListPage } from './types';

/** A list route's answer for the tests: the last page unless there is a `nextCursor`. */
export function listPage<T>(items: T[], nextCursor: string | null = null): ListPage<T> {
  return { items, nextCursor };
}
