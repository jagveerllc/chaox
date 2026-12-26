/** What changed while a run went on (`player/changes.ts`), in words. */
import type { RunChange } from '@/api/types';
import { valueText } from '@/features/sweeps/sweep-spec';

/** The changes in one line: `step 120: density = 0.6; step 300: density = 0.2; and 4 more`. */
export function changesText(changes: readonly RunChange[], most = 3): string {
  const parts = changes.slice(0, most).map(
    (change) =>
      `step ${change.step}: ` +
      Object.entries(change.params)
        .map(([name, value]) => `${name} = ${valueText(value)}`)
        .join(', ')
  );
  const more = changes.length - parts.length;
  return [...parts, ...(more > 0 ? [`and ${more} more`] : [])].join('; ');
}

/** `1 change`, `3 changes`. */
export function changesCount(changes: readonly RunChange[]): string {
  return changes.length === 1 ? '1 change' : `${changes.length} changes`;
}
