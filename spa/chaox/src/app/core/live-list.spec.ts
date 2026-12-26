import { TestBed } from '@angular/core/testing';
import { provideTestChaox, answered } from './testing';
import { listPage } from '@/api/types.testing';
import type { ListPage } from '@/api/types';
import { type LiveList, type LiveListOptions, POLL_MS, liveList } from './live-list';

interface Item {
  id: string;
  createdAtUtc: string;
  going?: boolean;
}

/** Items named by their minute, newest first: `items(3, 2)` were created at 10:03 and 10:02. */
const item = (minute: number, going = false): Item => ({
  id: `${minute}`,
  createdAtUtc: new Date(Date.UTC(2026, 10, 2, 10, minute)).toISOString(),
  going,
});
const items = (...minutes: number[]) => minutes.map((minute) => item(minute));

describe('LiveList', () => {
  /** The requests that wait for an answer: the cursor each asked for, and its answer. */
  let requests: { cursor: string | undefined; answer: (page: ListPage<Item> | Error) => void }[];
  let list: LiveList<Item>;

  function create(options: Partial<LiveListOptions<Item>> = {}): void {
    TestBed.configureTestingModule({ providers: [provideTestChaox()] });
    list = TestBed.runInInjectionContext(() =>
      liveList<Item>({
        fetch: (cursor) =>
          new Promise((resolve, reject) =>
            requests.push({
              cursor,
              answer: (page) => (page instanceof Error ? reject(page) : resolve(page)),
            })
          ),
        noun: ['item', 'items'],
        changing: (i) => !!i.going,
        ...options,
      })
    );
  }

  async function answer(page: ListPage<Item> | Error): Promise<void> {
    requests.shift()!.answer(page);
    await answered();
  }

  const shown = () => list.items().map((i) => i.id);

  beforeEach(() => {
    vi.useFakeTimers();
    requests = [];
  });
  afterEach(() => vi.useRealTimers());

  it('reads the newest page again while something in it changes, and not after', async () => {
    create();
    void list.load();
    await answer(listPage([item(2, true), item(1)]));

    vi.advanceTimersByTime(POLL_MS);
    expect(requests.map((r) => r.cursor)).toEqual([undefined]);
    expect(list.loading()).toBe(false);
    await answer(listPage(items(3, 2, 1)));
    expect(shown()).toEqual(['3', '2', '1']);

    vi.advanceTimersByTime(3 * POLL_MS);
    expect(requests).toEqual([]);
  });

  it('keeps later pages, and drops what is gone from the newest one', async () => {
    const polled = vi.fn();
    create({ polled });
    void list.load();
    await answer(listPage([item(5, true), item(4), item(3)], 'c2'));
    void list.more();
    await answer(listPage(items(2, 1)));

    vi.advanceTimersByTime(POLL_MS);
    // 4 was deleted elsewhere, so 2 moved onto the newest page.
    const page = items(5, 3, 2);
    await answer(listPage(page, 'c3'));
    expect(shown()).toEqual(['5', '3', '2', '1']);
    expect(polled).toHaveBeenCalledExactlyOnceWith(page, [item(4)]);
    // The list goes on where its last page ended.
    expect(list.cursor()).toBeNull();
  });

  it('drops an answer that the list has moved on from', async () => {
    create();
    void list.load();
    await answer(listPage([item(2, true), item(1)]));

    vi.advanceTimersByTime(POLL_MS);
    list.replace('1', null);
    await answer(listPage([item(2, true), item(1)]));
    expect(shown()).toEqual(['2']);

    vi.advanceTimersByTime(POLL_MS);
    void list.load({ keep: true });
    await answer(listPage(items(1)));
    expect(shown()).toEqual(['2']);
    await answer(listPage(items(3)));
    expect(shown()).toEqual(['3']);
  });

  it('tries again after a failure, without showing it', async () => {
    create();
    void list.load();
    await answer(listPage([item(1, true)]));
    vi.advanceTimersByTime(POLL_MS);
    await answer(new Error('offline'));
    expect(list.error()).toBe('');
    expect(shown()).toEqual(['1']);
    vi.advanceTimersByTime(POLL_MS);
    expect(requests).toHaveLength(1);
  });

  it('waits while it is paused, loading or gone', async () => {
    let paused = true;
    create({ paused: () => paused });
    void list.load();
    vi.advanceTimersByTime(POLL_MS);
    expect(requests).toHaveLength(1);
    await answer(listPage([item(1, true)], 'c2'));
    vi.advanceTimersByTime(POLL_MS);
    expect(requests).toEqual([]);

    paused = false;
    void list.more();
    vi.advanceTimersByTime(POLL_MS);
    expect(requests.map((r) => r.cursor)).toEqual(['c2']);
    await answer(listPage([item(0, true)]));

    TestBed.resetTestingModule();
    vi.advanceTimersByTime(POLL_MS);
    expect(requests).toEqual([]);
  });

  it('puts a new item where its time says, and an item it has once', async () => {
    create();
    void list.load();
    await answer(listPage(items(3, 1)));
    list.upsert(item(2));
    list.upsert(item(4));
    list.upsert(item(3, true));
    expect(shown()).toEqual(['4', '3', '2', '1']);
    expect(list.items()[1].going).toBe(true);
  });
});
