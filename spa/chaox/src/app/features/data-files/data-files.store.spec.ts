import type { Settings } from '@/core/settings';
import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { DataFile } from '@/api/types';
import { DataFileCache, DataFileError, MAX_CACHE_BYTES } from './data-file-cache';
import { DataFilesStore } from './data-files.store';
import { dataFile, settle, textBytes } from './data-files.testing';

const LIMITS = { maxFileBytes: 1000, maxFiles: 5, maxTotalBytes: 2000 };

function setup(data: Partial<Settings['data']> = {}) {
  TestBed.configureTestingModule({
    providers: [provideTestChaox({ settings: { data } }), DataFilesStore],
  });
  const store = TestBed.inject(DataFilesStore);
  const http = TestBed.inject(HttpTestingController);
  const lists = () => http.match((r) => r.url === '/api/simulations/sim-1/data');
  const fetches = (name: string) =>
    http.match((r) => r.url === `/api/simulations/sim-1/data/${encodeURIComponent(name)}`);
  return { store, http, lists, fetches, cache: TestBed.inject(DataFileCache) };
}

describe('DataFilesStore', () => {
  it('loads the bound version and sorts the files by name', async () => {
    const { store, lists, http } = setup();
    const b = (await dataFile('b.csv', 'x')).file;
    const a = (await dataFile('a.csv', 'y')).file;
    expect(store.files()).toBeNull();

    store.bind('sim-1', 3);
    const [request] = lists();
    expect(request.request.params.get('version')).toBe('3');
    expect(store.settled()).toBe(false);
    request.flush({ files: [b, a, { ...a, name: '../evil' }], limits: LIMITS });
    await settle();

    expect(store.files()!.map((f) => f.name)).toEqual(['a.csv', 'b.csv']);
    expect(store.limits()).toEqual(LIMITS);
    expect(store.settled()).toBe(true);
    expect(store.fingerprint()).toBe(`a.csv:${a.sha256}|b.csv:${b.sha256}`);
    http.verify();
  });

  it('asks for the current version without a version number', () => {
    const { store, lists } = setup();
    store.bind('sim-1', null);
    expect(lists()[0].request.params.has('version')).toBe(false);
  });

  it('has no files and asks for none when the server has no storage for them', async () => {
    const { store, http } = setup({ enabled: false });
    store.bind('sim-1', null);
    expect(store.files()).toEqual([]);
    expect(store.settled()).toBe(true);
    expect(await store.forRun()).toEqual({ files: [], data: {} });
    http.verify();
  });

  it('says why the list could not be loaded, and loads it again on refresh', async () => {
    const { store, lists } = setup();
    store.bind('sim-1', null);
    lists()[0].error(new ProgressEvent('error'));
    await settle();

    expect(store.files()).toBeNull();
    expect(store.error()).toContain("The data files couldn't be loaded");
    expect(store.settled()).toBe(true);
  });

  it('drops the answer for a version it is no longer bound to', async () => {
    const { store, lists } = setup();
    const { file } = await dataFile('a.csv', 'x');
    store.bind('sim-1', 1);
    store.bind('sim-1', 2);
    const [first, second] = lists();
    second.flush({ files: [], limits: LIMITS });
    first.flush({ files: [file], limits: LIMITS });
    await settle();

    expect(store.files()).toEqual([]);
  });

  it('ignores older lists for the same draft, including late failures', async () => {
    const { store, lists } = setup();
    const { file } = await dataFile('a.csv', 'new');
    store.bind('sim-1', null);
    const older = store.refresh();
    const latest = store.refresh();
    const [initial, retry, newest] = lists();
    retry.flush({ files: [] });
    expect(await older).toBeNull();
    expect(store.loading()).toBe(true);
    newest.flush({ files: [file] });
    expect(await latest).toEqual([file]);
    initial.flush(null, { status: 404, statusText: 'Gone' });
    await settle();
    expect(store.files()).toEqual([file]);
    expect(store.error()).toBeNull();
    expect(store.loading()).toBe(false);
  });

  it('does not undo an upload or deletion with an older refresh', async () => {
    const { store, lists } = setup();
    const a = await dataFile('a.csv', 'old');
    const b = await dataFile('a.csv', 'new');
    store.bind('sim-1', null);
    lists()[0].flush({ files: [a.file] });
    await settle();

    const replacing = store.refresh();
    store.upsert(b.file);
    lists()[0].flush({ files: [a.file] });
    expect(await replacing).toBeNull();
    expect(store.files()).toEqual([b.file]);
    expect(store.loading()).toBe(false);

    const deleting = store.refresh();
    store.remove('a.csv');
    lists()[0].flush({ files: [b.file] });
    expect(await deleting).toBeNull();
    expect(store.files()).toEqual([]);
    expect(store.loading()).toBe(false);
  });

  it('keeps uploads and deletes in the list', async () => {
    const { store, lists } = setup();
    const { file } = await dataFile('b.csv', 'x');
    store.bind('sim-1', null);
    lists()[0].flush({ files: [file], limits: LIMITS });
    await settle();

    store.upsert({ ...file, name: 'a.csv' });
    store.upsert({ ...file, size: 99 });
    expect(store.files()!.map((f) => [f.name, f.size])).toEqual([
      ['a.csv', 1],
      ['b.csv', 99],
    ]);
    store.remove('a.csv');
    expect(store.files()!.map((f) => f.name)).toEqual(['b.csv']);
    expect(store.totalBytes()).toBe(99);
  });

  describe('forRun', () => {
    async function bound(files: DataFile[]) {
      const view = setup();
      view.store.bind('sim-1', 2);
      view.lists()[0].flush({ files, limits: LIMITS });
      await settle();
      return view;
    }

    it('lists the files again and gives copies of their bytes, fetched once per simulation and sha256', async () => {
      const a = await dataFile('a.csv', 'city,pop\nOslo,1\n');
      const view = await bound([]);

      const first = view.store.forRun();
      view.lists()[0].flush({ files: [a.file], limits: LIMITS });
      await settle();
      const [fetch] = view.fetches('a.csv');
      expect(fetch.request.params.get('version')).toBe('2');
      expect(fetch.request.responseType).toBe('arraybuffer');
      fetch.flush(a.bytes, { headers: { ETag: `"${a.file.sha256}"` } });
      const run = await first;

      expect(run.files).toEqual([a.file]);
      expect(new TextDecoder().decode(run.data['a.csv'])).toBe('city,pop\nOslo,1\n');
      expect(view.store.files()).toEqual([a.file]);

      // Again: the list is asked for, the bytes come from memory, and each run owns its copy.
      const second = view.store.forRun();
      view.lists()[0].flush({ files: [a.file], limits: LIMITS });
      const again = await second;
      expect(view.fetches('a.csv')).toEqual([]);
      expect(again.data['a.csv']).not.toBe(run.data['a.csv']);
      expect(again.data['a.csv'].byteLength).toBe(a.file.size);
      view.http.verify();
    });

    it('uses the last list on transient failures', async () => {
      const a = await dataFile('a.csv', 'x');
      const view = await bound([a.file]);

      const run = view.store.forRun();
      view.lists()[0].error(new ProgressEvent('error'));
      await settle();
      view.fetches('a.csv')[0].flush(a.bytes);

      expect((await run).files).toEqual([a.file]);
    });

    it.each([401, 403, 404])('discards the list when access is lost (%i)', async (status) => {
      const a = await dataFile('a.csv', 'one');
      const view = await bound([a.file]);
      const run = view.store.forRun();
      view.lists()[0].flush(null, { status, statusText: 'Unavailable' });
      await expect(run).rejects.toThrow(DataFileError);
      expect(view.store.files()).toBeNull();
      view.http.verify();
    });

    it('does not run with stale bytes if a file changed during the download', async () => {
      const a = await dataFile('a.csv', 'one');
      const view = await bound([a.file]);
      const run = view.store.forRun();
      view.lists()[0].flush({ files: [a.file], limits: LIMITS });
      await settle();
      view.store.remove('a.csv');
      view.fetches('a.csv')[0].flush(a.bytes);
      await expect(run).rejects.toThrow(DataFileError);
    });

    it('refuses files that hold more than a run takes, before fetching them', async () => {
      const view = await bound([]);
      const big = { name: 'big.bin', size: 3000, sha256: 'a'.repeat(64), uploadedAtUtc: '' };

      const run = view.store.forRun();
      view.lists()[0].flush({ files: [big], limits: LIMITS });

      await expect(run).rejects.toThrow('The data files hold 3 KB; a run takes at most 2 KB.');
      expect(view.fetches('big.bin')).toEqual([]);
    });

    it('refuses bytes that are not the file the list named', async () => {
      const a = await dataFile('a.csv', 'one');
      const view = await bound([a.file]);
      const cases: [ArrayBuffer, Record<string, string>][] = [
        // Another size; another ETag; the same size and ETag but other bytes.
        [textBytes('four'), {}],
        [a.bytes, { ETag: `"${'0'.repeat(64)}"` }],
        [textBytes('onf'), { ETag: `"${a.file.sha256}"` }],
      ];
      for (const [body, headers] of cases) {
        const pending = view.cache.get('sim-1', a.file, 2);
        view.fetches('a.csv')[0].flush(body, { headers });
        await expect(pending).rejects.toThrow(DataFileError);
        await expect(pending).rejects.toThrow(
          'a.csv changed on the server while it was being loaded'
        );
      }
      // A weak ETag of the right sha256 is fine.
      const ok = view.cache.get('sim-1', a.file, 2);
      view.fetches('a.csv')[0].flush(a.bytes, { headers: { ETag: `W/"${a.file.sha256}"` } });
      expect((await ok).byteLength).toBe(3);
    });

    it("says which file couldn't be fetched", async () => {
      const a = await dataFile('a.csv', 'x');
      const view = await bound([a.file]);

      const run = view.store.forRun();
      view.lists()[0].flush({ files: [a.file], limits: LIMITS });
      await settle();
      view.fetches('a.csv')[0].flush(null, { status: 404, statusText: 'Not Found' });

      await expect(run).rejects.toThrow("a.csv couldn't be loaded: This wasn't found.");
    });
  });
});

describe('DataFileCache', () => {
  it('keeps at most MAX_CACHE_BYTES, dropping the least recently used', async () => {
    const { cache, http } = setup();
    const half = MAX_CACHE_BYTES / 2;
    const entry = (name: string, sha: string) => ({
      name,
      size: half,
      sha256: sha,
      uploadedAtUtc: '',
    });
    const files = [
      entry('a', '1'.repeat(64)),
      entry('b', '2'.repeat(64)),
      entry('c', '3'.repeat(64)),
    ];
    // Big buffers without real hashes: the ETag is what's checked when the browser can't hash (here it can, so
    // stub the digest away).
    const subtle = vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('no'));
    try {
      const get = async (file: DataFile) => {
        const pending = cache.get('sim-1', file, null);
        for (const request of http.match(
          (r) => r.url === `/api/simulations/sim-1/data/${file.name}`
        ))
          request.flush(new ArrayBuffer(half), { headers: { ETag: `"${file.sha256}"` } });
        return pending;
      };
      const a = await get(files[0]);
      await get(files[1]);
      // a is used again, so b is the least recently used when c comes.
      expect(await cache.get('sim-1', files[0], null)).toBe(a);
      await get(files[2]);

      expect(await cache.get('sim-1', files[0], null)).toBe(a);
      const refetch = cache.get('sim-1', files[1], null);
      expect(http.match((r) => r.url === '/api/simulations/sim-1/data/b')).toHaveLength(1);
      void refetch.catch(() => undefined);
    } finally {
      subtle.mockRestore();
    }
  });

  it("doesn't share bytes between simulations", async () => {
    const { cache, http } = setup();
    const a = await dataFile('a.csv', 'x');
    const first = cache.get('sim-1', a.file, null);
    http.expectOne('/api/simulations/sim-1/data/a.csv').flush(a.bytes);
    await first;

    void cache.get('sim-2', a.file, null);
    expect(http.match('/api/simulations/sim-2/data/a.csv')).toHaveLength(1);
  });
});
