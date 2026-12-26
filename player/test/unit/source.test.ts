import { describe, expect, it, vi } from 'vitest';
import { AbortError, checkRecordingPath, FormatError, recordingFromFiles, recordingFromUrl } from '../../src';
import { anySignal } from '../../src/source';

describe('checkRecordingPath', () => {
  it.each(['run.json', 'metrics.csv', 'frames/000000.cxf.gz', 'a/b-c_d.e'])('accepts %s', (path) => {
    expect(checkRecordingPath(path)).toBe(path);
  });

  it.each([
    '',
    '/etc/passwd',
    '../secret',
    'frames/../../x',
    'frames/./x',
    'https://example.com/x',
    '//host/x',
    'frames\\x',
    'a b',
    'frames//x',
    'x?y',
    'x'.repeat(300),
    42,
    null,
  ])('rejects %j', (path) => {
    expect(() => checkRecordingPath(path)).toThrow(FormatError);
  });
});

describe('recordingFromFiles', () => {
  it('serves files from a map of buffers, views or text', async () => {
    const source = recordingFromFiles({
      'run.json': new TextEncoder().encode('{"format":"chaox-run/1"}').buffer,
      'metrics.csv': 'step,t,name,value\n',
      'frames/000000.cxf.gz': new Uint8Array([1, 2, 3]).subarray(1),
    });
    expect(await source.runJson()).toEqual({ format: 'chaox-run/1' });
    expect(new TextDecoder().decode(await source.file('metrics.csv'))).toBe('step,t,name,value\n');
    expect(Array.from(new Uint8Array(await source.file('frames/000000.cxf.gz')))).toEqual([2, 3]);
  });

  it('takes run.json as an object, as the player page receives it', async () => {
    const source = recordingFromFiles({ 'metrics.csv': 'x' }, { runJson: { format: 'chaox-run/1' } });
    expect(await source.runJson()).toEqual({ format: 'chaox-run/1' });
    await expect(recordingFromFiles({}, { runJson: [] as unknown as object }).runJson()).rejects.toThrow(
      /must be a JSON object/,
    );
  });

  it('accepts a Map', async () => {
    const source = recordingFromFiles(new Map([['run.json', '{"a":1}']]));
    expect(await source.runJson()).toEqual({ a: 1 });
  });

  it('reports missing files, bad run.json and unsafe paths', async () => {
    await expect(recordingFromFiles({}).runJson()).rejects.toThrow(/has no run.json/);
    await expect(recordingFromFiles({ 'run.json': '{' }).runJson()).rejects.toThrow(/run.json is not valid JSON/);
    await expect(recordingFromFiles({ 'run.json': '[1]' }).runJson()).rejects.toThrow(/must be a JSON object/);
    await expect(recordingFromFiles({ 'run.json': '{}' }).file('../run.json')).rejects.toThrow(
      /invalid recording path/,
    );
  });
});

describe('recordingFromUrl', () => {
  it('fetches files relative to the base URL', async () => {
    const fetch = vi.fn(
      async (url: string, _init?: RequestInit) => new Response(url.endsWith('run.json') ? '{"ok":true}' : 'data'),
    );
    const source = recordingFromUrl('https://runs.test/api/runs/abc', {
      fetch: fetch as unknown as typeof globalThis.fetch,
      init: { credentials: 'include' },
    });
    expect(await source.runJson()).toEqual({ ok: true });
    await source.file('frames/000001.cxf.gz');
    expect(fetch.mock.calls.map((c) => c[0])).toEqual([
      'https://runs.test/api/runs/abc/run.json',
      'https://runs.test/api/runs/abc/frames/000001.cxf.gz',
    ]);
    expect(fetch.mock.calls[0]![1]).toEqual({ credentials: 'include' });
  });

  it('reports HTTP errors, network errors and unsafe paths', async () => {
    const notFound = recordingFromUrl('https://runs.test/r/', {
      fetch: (async () => new Response('', { status: 404 })) as unknown as typeof fetch,
    });
    await expect(notFound.runJson()).rejects.toThrow(/could not fetch run.json: HTTP 404/);
    const offline = recordingFromUrl('https://runs.test/r/', {
      fetch: (async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch,
    });
    await expect(offline.file('metrics.csv')).rejects.toThrow(/could not fetch metrics.csv: Failed to fetch/);
    await expect(notFound.file('https://evil.test/x')).rejects.toThrow(/invalid recording path/);
  });
});

describe('aborting reads', () => {
  it('recordingFromUrl passes the signal to fetch and reports an abort as AbortError', async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    const fetch = (async (_url: string, init?: RequestInit) => {
      seen.push(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }) as unknown as typeof globalThis.fetch;
    const source = recordingFromUrl('https://runs.test/r/', { fetch });
    const controller = new AbortController();
    const pending = source.file('frames/000000.cxf.gz', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(AbortError);
    expect(seen[0]).toBeDefined();
    expect(seen[0]!.aborted).toBe(true);
  });

  it('combines the player signal with the one in init', async () => {
    let signal: AbortSignal | null | undefined;
    const fetch = (async (_url: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Response('{}');
    }) as unknown as typeof globalThis.fetch;
    const mine = new AbortController();
    const source = recordingFromUrl('https://runs.test/r/', { fetch, init: { signal: mine.signal } });
    await source.runJson({ signal: new AbortController().signal });
    mine.abort();
    expect(signal!.aborted).toBe(true);
  });

  it('refuses reads whose signal has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const files = recordingFromFiles({ 'run.json': '{}', a: 'x' });
    await expect(files.file('a', { signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
    await expect(files.runJson({ signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
  });
});

describe('anySignal', () => {
  it('combines signals by hand where AbortSignal.any is missing, and unhooks them', () => {
    const any = AbortSignal.any;
    try {
      (AbortSignal as unknown as { any: undefined }).any = undefined;
      const a = new AbortController();
      const b = new AbortController();
      const { signal, dispose } = anySignal([a.signal, b.signal]);
      expect(signal!.aborted).toBe(false);
      b.abort();
      expect(signal!.aborted).toBe(true);
      const c = new AbortController();
      const d = new AbortController();
      const second = anySignal([c.signal, d.signal]);
      second.dispose();
      c.abort();
      expect(second.signal!.aborted).toBe(false); // unhooked: a finished request doesn't follow it any more
      dispose();
    } finally {
      (AbortSignal as unknown as { any: typeof any }).any = any;
    }
  });

  it("keeps the caller's own init.signal without AbortSignal.any", async () => {
    const any = AbortSignal.any;
    try {
      (AbortSignal as unknown as { any: undefined }).any = undefined;
      const mine = new AbortController();
      let seen: AbortSignal | null | undefined;
      const fetch = (async (_url: string, init?: RequestInit) => {
        seen = init?.signal;
        mine.abort(); // the caller aborts while the request is out
        return new Response('{}');
      }) as unknown as typeof globalThis.fetch;
      await recordingFromUrl('https://runs.test/r/', { fetch, init: { signal: mine.signal } }).runJson({
        signal: new AbortController().signal,
      });
      expect(seen).toBeInstanceOf(AbortSignal);
      expect(seen).not.toBe(mine.signal); // a combined signal, not just one of the two
      expect(seen!.aborted).toBe(true); // which followed the caller's abort
    } finally {
      (AbortSignal as unknown as { any: typeof any }).any = any;
    }
  });
});
