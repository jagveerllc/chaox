import type { ItemComment } from '@/api/types';

/** Someone else's comment on a run. */
export function comment(overrides: Partial<ItemComment> = {}): ItemComment {
  return {
    id: 'c1',
    author: { id: 'ws_ada', kind: 'person', handle: 'ada', name: 'Ada Lovelace', picture: null },
    text: 'Why does it slow down?',
    step: null,
    createdAt: '2026-12-23T10:00:00Z',
    mine: false,
    canDelete: false,
    hidden: false,
    ...overrides,
  };
}
