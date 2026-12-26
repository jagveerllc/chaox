import { MAX_FETCHES, PlayerHost, type RecordingFetcher } from './player-host';

/** A fake iframe whose window records what the host posts, and a fake host window that delivers messages. */
function setup() {
  const posted: { message: Record<string, unknown>; target: string; transfer: Transferable[] }[] =
    [];
  const pageWindow = {
    postMessage: (
      message: Record<string, unknown>,
      target: string,
      transfer: Transferable[] = []
    ) => posted.push({ message, target, transfer }),
  };
  const frame = { contentWindow: pageWindow } as unknown as HTMLIFrameElement;
  let listener: ((event: MessageEvent) => void) | null = null;
  const view = {
    addEventListener: (_type: string, handler: (event: MessageEvent) => void) =>
      (listener = handler),
    removeEventListener: () => (listener = null),
  } as unknown as Window;
  const host = new PlayerHost(frame, view);
  /** A message as if `source` posted it (the page by default). */
  const receive = (data: unknown, source: unknown = pageWindow) =>
    listener?.({ data, source, origin: 'null' } as unknown as MessageEvent);
  const ready = () => receive({ chaox: 1, type: 'ready', version: '0.3.0' });
  const sent = () => posted.map((p) => p.message);
  const flush = () => new Promise((resolve) => setTimeout(resolve));
  return {
    host,
    frame,
    pageWindow,
    posted,
    sent,
    receive,
    ready,
    flush,
    listening: () => listener !== null,
  };
}

describe('PlayerHost', () => {
  describe('messages from the page', () => {
    it('reads only messages whose source is the player iframe', () => {
      const { host, receive } = setup();
      const statuses: string[] = [];
      host.on('status', (status) => statuses.push(status.status));

      receive({ chaox: 1, type: 'status', status: 'running', step: 1, t: 0 }, window);
      receive(
        { chaox: 1, type: 'status', status: 'running', step: 1, t: 0 },
        { postMessage: () => undefined }
      );
      receive({ chaox: 1, type: 'status', status: 'running', step: 1, t: 0 }, null);
      receive({ chaox: 1, type: 'status', status: 'paused', step: 1, t: 0 });

      expect(statuses).toEqual(['paused']);
    });

    it('ignores malformed messages from the iframe', () => {
      const { host, receive } = setup();
      const events: unknown[] = [];
      host.on('status', (status) => events.push(status));
      host.on('info', (info) => events.push(info));

      receive({ type: 'status', status: 'running' });
      receive({ chaox: 1, type: 'status', status: 'hacked' });
      receive({ chaox: 1, type: 'eval', code: 'alert(1)' });

      expect(events).toEqual([]);
    });

    it('reports a failed runtime load without restarting the page', () => {
      const { host, receive, ready } = setup();
      const events: unknown[] = [];
      host.on('status', (status) => events.push([status.status, status.error?.message]));
      ready();
      receive({
        chaox: 1,
        type: 'runtime',
        ready: false,
        error: { phase: 'load', message: 'Could not load Python' },
      });
      expect(events).toEqual([['failed', 'Could not load Python']]);
    });

    it('passes on info, status, logs and the page height', () => {
      const { host, receive } = setup();
      const events: [string, unknown][] = [];
      host.on('info', (info) => events.push(['info', info.seed]));
      host.on('status', (status) => events.push(['status', status.status]));
      host.on('log', (entry) => events.push(['log', entry.message]));
      host.on('resize', (height) => events.push(['resize', height]));

      receive({
        chaox: 1,
        type: 'info',
        params: [],
        settings: {},
        seed: 42,
        channels: { order: [], items: {} },
      });
      receive({ chaox: 1, type: 'status', status: 'ready', step: 0, t: 0 });
      receive({ chaox: 1, type: 'log', step: 0, t: 0, level: 'info', message: 'hello' });
      receive({ chaox: 1, type: 'resize', height: 640 });

      expect(events).toEqual([
        ['info', 42],
        ['status', 'ready'],
        ['log', 'hello'],
        ['resize', 640],
      ]);
    });

    it('stops listening when destroyed', () => {
      const { host, listening } = setup();
      host.destroy();
      expect(listening()).toBe(false);
    });
  });

  describe('messages to the page', () => {
    it('holds messages until the page is ready, then sends them in order to its window', () => {
      const { host, posted, sent, ready } = setup();
      const ready$: unknown[] = [];
      host.on('ready', (value) => ready$.push(value));

      host.init('live');
      host.load({ source: 'import chaox', autoplay: true });
      expect(posted).toEqual([]);
      expect(host.isReady).toBe(false);

      ready();

      expect(host.isReady).toBe(true);
      expect(ready$).toEqual([{ version: '0.3.0', runtime: null }]);
      expect(sent()).toEqual([
        { chaox: 1, type: 'init', mode: 'live', theme: 'dark' },
        { chaox: 1, type: 'load', id: 1, source: 'import chaox', autoplay: true },
      ]);
      // The page's origin is opaque: it can't be named, so the message goes to its window with '*'.
      expect(posted.every((p) => p.target === '*')).toBe(true);
    });

    it('sends controls, parameter resets and speed', () => {
      const { host, sent, ready } = setup();
      ready();

      host.control('play');
      host.control('reset', { n: 10 });
      host.speed(2);

      expect(sent()).toEqual([
        { chaox: 1, type: 'control', action: 'play' },
        { chaox: 1, type: 'control', action: 'reset', params: { n: 10 } },
        { chaox: 1, type: 'control', action: 'speed', value: 2 },
      ]);
    });

    it("transfers a load's data files to the page, also when the load waited for it", () => {
      const { host, posted, ready } = setup();
      const cities = new ArrayBuffer(8);
      const grid = new ArrayBuffer(16);

      host.load({ source: 'x = 1', files: { 'cities.csv': cities, 'grid.npy': grid } });
      ready();
      host.load({ source: 'x = 2' });

      expect(posted.map((p) => [p.message['type'], p.transfer])).toEqual([
        ['load', [cities, grid]],
        ['load', []],
      ]);
      expect(posted[0].message['files']).toEqual({ 'cities.csv': cities, 'grid.npy': grid });
      expect('files' in posted[1].message).toBe(false);
    });

    it('sends nothing after it is destroyed', () => {
      const { host, posted, ready } = setup();
      ready();
      host.destroy();
      host.control('play');
      expect(posted).toEqual([]);
    });
  });

  describe('lazy replay', () => {
    const runJson = {
      format: 'chaox-run/1',
      status: 'completed',
      frames: {
        chunks: [
          { file: 'frames/000000.cxf.gz' },
          { file: 'frames/000001.cxf.gz' },
          { file: '../x' },
        ],
      },
    };

    it('answers each file request with the fetched bytes, transferred', async () => {
      const { host, posted, sent, receive, ready, flush } = setup();
      ready();
      const fetch = vi.fn<RecordingFetcher>(
        async (path) => new TextEncoder().encode(`data of ${path}`).buffer
      );
      const params = [{ name: 'n', kind: 'integer' as const, default: 3 }];

      host.replay(runJson, fetch, params);
      receive({ chaox: 1, type: 'file-request', id: 7, path: 'frames/000000.cxf.gz' });
      await flush();

      expect(sent()[0]).toEqual({ chaox: 1, type: 'recording', runJson, lazy: true, params });
      expect(fetch).toHaveBeenCalledWith('frames/000000.cxf.gz', expect.any(AbortSignal));
      const answer = posted[1];
      expect(answer.message).toMatchObject({
        chaox: 1,
        type: 'file',
        id: 7,
        path: 'frames/000000.cxf.gz',
      });
      expect(new TextDecoder().decode(answer.message['data'] as ArrayBuffer)).toBe(
        'data of frames/000000.cxf.gz'
      );
      expect(answer.transfer).toEqual([answer.message['data']]);
    });

    it('never fetches a path that is not a C4 file', async () => {
      const { host, sent, receive, ready, flush } = setup();
      ready();
      const fetch = vi.fn<RecordingFetcher>(async () => new ArrayBuffer(1));
      host.replay(runJson, fetch);

      for (const path of ['../workspaces', 'api/auth/me', 'frames/../../run.json', 'run.json/']) {
        receive({ chaox: 1, type: 'file-request', id: 1, path });
      }
      await flush();

      expect(fetch).not.toHaveBeenCalled();
      expect(sent().slice(1)).toEqual([
        {
          chaox: 1,
          type: 'file',
          id: 1,
          path: '../workspaces',
          error: 'Not a file of this recording.',
        },
        {
          chaox: 1,
          type: 'file',
          id: 1,
          path: 'api/auth/me',
          error: 'Not a file of this recording.',
        },
        {
          chaox: 1,
          type: 'file',
          id: 1,
          path: 'frames/../../run.json',
          error: 'Not a file of this recording.',
        },
        {
          chaox: 1,
          type: 'file',
          id: 1,
          path: 'run.json/',
          error: 'Not a file of this recording.',
        },
      ]);
    });

    it('refuses file requests when nothing is being replayed', async () => {
      const { sent, receive, ready, flush } = setup();
      ready();

      receive({ chaox: 1, type: 'file-request', id: 3, path: 'run.json' });
      await flush();

      expect(sent()).toEqual([
        {
          chaox: 1,
          type: 'file',
          id: 3,
          path: 'run.json',
          error: 'No recording is being replayed.',
        },
      ]);
    });

    it('ignores file requests from anything but the iframe', async () => {
      const { host, posted, receive, ready, flush } = setup();
      ready();
      const fetch = vi.fn<RecordingFetcher>(async () => new ArrayBuffer(1));
      host.replay(runJson, fetch);

      receive({ chaox: 1, type: 'file-request', id: 1, path: 'run.json' }, window);
      await flush();

      expect(fetch).not.toHaveBeenCalled();
      expect(posted).toHaveLength(1);
    });

    it('reports a failed fetch as an error answer', async () => {
      const { host, sent, receive, ready, flush } = setup();
      ready();
      host.replay(runJson, async () => {
        throw new Error('HTTP 404');
      });

      receive({ chaox: 1, type: 'file-request', id: 2, path: 'metrics.csv' });
      await flush();

      expect(sent()[1]).toEqual({
        chaox: 1,
        type: 'file',
        id: 2,
        path: 'metrics.csv',
        error: 'HTTP 404',
      });
    });

    it('aborts the files of a replaced replay and never answers for it', async () => {
      const { host, sent, receive, ready, flush } = setup();
      ready();
      let release: (data: ArrayBuffer) => void = () => undefined;
      let signal: AbortSignal | null = null;
      host.replay(runJson, (_path, abort) => {
        signal = abort;
        return new Promise((resolve) => (release = resolve));
      });
      receive({ chaox: 1, type: 'file-request', id: 1, path: 'run.json' });

      host.init('replay');
      release(new ArrayBuffer(1));
      await flush();

      expect(signal!.aborted).toBe(true);
      expect(sent().map((m) => m['type'])).toEqual(['recording', 'init']);
    });

    it('stops replaying when the page loads again', async () => {
      const { host, sent, receive, ready, flush } = setup();
      ready();
      const fetch = vi.fn<RecordingFetcher>(async () => new ArrayBuffer(1));
      host.replay(runJson, fetch);

      ready();
      receive({ chaox: 1, type: 'file-request', id: 1, path: 'run.json' });
      await flush();

      expect(fetch).not.toHaveBeenCalled();
      expect(sent().at(-1)).toMatchObject({
        type: 'file',
        error: 'No recording is being replayed.',
      });
    });
    it("refuses chunks the run's manifest doesn't list", async () => {
      const { host, sent, receive, ready, flush } = setup();
      ready();
      const fetch = vi.fn<RecordingFetcher>(async () => new ArrayBuffer(1));
      host.replay(runJson, fetch);

      receive({ chaox: 1, type: 'file-request', id: 1, path: 'frames/000002.cxf.gz' });
      receive({ chaox: 1, type: 'file-request', id: 2, path: 'frames/000001.cxf.gz' });
      await flush();

      expect(fetch.mock.calls.map(([path]) => path)).toEqual(['frames/000001.cxf.gz']);
      expect(sent()[1]).toEqual({
        chaox: 1,
        type: 'file',
        id: 1,
        path: 'frames/000002.cxf.gz',
        error: 'Not a file of this recording.',
      });
    });

    it(`fetches at most ${MAX_FETCHES} files at once`, async () => {
      const { host, receive, ready, flush } = setup();
      ready();
      const pending: (() => void)[] = [];
      const fetch = vi.fn<RecordingFetcher>(
        () => new Promise((resolve) => pending.push(() => resolve(new ArrayBuffer(1))))
      );
      host.replay(runJson, fetch);

      for (let id = 1; id <= 10; id++)
        receive({ chaox: 1, type: 'file-request', id, path: 'metrics.csv' });
      await flush();
      expect(fetch).toHaveBeenCalledTimes(MAX_FETCHES);

      pending.shift()!();
      await flush();
      expect(fetch).toHaveBeenCalledTimes(MAX_FETCHES + 1);
    });
  });

  describe('export', () => {
    it('asks the page for the run and resolves with its files', async () => {
      const { host, sent, receive, ready } = setup();
      ready();
      const files = { 'run.json': new ArrayBuffer(2), 'sim.py': new ArrayBuffer(3) };

      const exported = host.exportRecording();
      receive({ chaox: 1, type: 'recording', files });

      expect(sent()).toEqual([{ chaox: 1, type: 'export' }]);
      await expect(exported).resolves.toEqual({ files, error: null });
    });

    it('ignores a recording nobody asked for', () => {
      const { host, receive, ready } = setup();
      ready();
      expect(() => receive({ chaox: 1, type: 'recording', files: {} })).not.toThrow();
      expect(host.isReady).toBe(true);
    });

    it('answers a second request with the export already under way', async () => {
      const { host, sent, receive, ready } = setup();
      ready();
      const files = { 'run.json': new ArrayBuffer(2) };
      const thumbnail = host.exportRecording();
      const save = host.exportRecording();
      receive({ chaox: 1, type: 'recording', files });

      expect(sent()).toEqual([{ chaox: 1, type: 'export' }]);
      await expect(thumbnail).resolves.toEqual({ files, error: null });
      await expect(save).resolves.toEqual({ files, error: null });
    });

    it('gives up when the page does not answer in time', async () => {
      vi.useFakeTimers();
      try {
        const { host, ready } = setup();
        ready();
        const exported = host.exportRecording(1000);
        vi.advanceTimersByTime(1001);
        await expect(exported).rejects.toThrow('in time');
      } finally {
        vi.useRealTimers();
      }
    });

    it('fails a pending export when the host is destroyed or the page reloads', async () => {
      const first = setup();
      first.ready();
      const destroyed = first.host.exportRecording();
      first.host.destroy();
      await expect(destroyed).rejects.toThrow('closed');

      const second = setup();
      second.ready();
      const reloaded = second.host.exportRecording();
      second.ready();
      await expect(reloaded).rejects.toThrow('restarted');
    });
  });
  describe('load ids', () => {
    const status = (fields: Record<string, unknown>) => ({
      chaox: 1,
      type: 'status',
      status: 'running',
      step: 1,
      t: 0,
      ...fields,
    });

    it('numbers each load and drops what the page says about an older one', () => {
      const { host, sent, receive, ready } = setup();
      ready();
      const events: unknown[] = [];
      host.on('status', (update) => events.push(['status', update.loadId]));
      host.on('info', (info) => events.push(['info', info.loadId]));

      host.on('log', (entry) => events.push(['log', entry.loadId]));
      expect(host.load({ source: 'a' })).toBe(1);
      expect(host.load({ source: 'b' })).toBe(2);
      receive({ chaox: 1, type: 'log', loadId: 1 });
      receive({ chaox: 1, type: 'log', loadId: 2 });
      receive(status({ loadId: 1 }));
      receive({ chaox: 1, type: 'info', loadId: 1 });
      receive(status({ loadId: 2 }));
      receive({ chaox: 1, type: 'info', loadId: 2 });

      expect(sent().map((m) => m['id'])).toEqual([1, 2]);
      expect(events).toEqual([
        ['log', 2],
        ['status', 2],
        ['info', 2],
      ]);
    });

    it('believes messages without a loadId, even after the page has sent ids', () => {
      const { host, receive, ready } = setup();
      ready();
      const statuses: (string | number | null)[][] = [];
      host.on('status', (update) => statuses.push([update.status, update.loadId]));

      host.load({ source: 'a' });
      receive(status({}));
      receive(status({ loadId: 1 }));
      // A crash the page reports without an id still gets through.
      receive(
        status({
          status: 'failed',
          error: { phase: 'step', message: 'The Python runtime stopped' },
        })
      );

      expect(statuses).toEqual([
        ['running', null],
        ['running', 1],
        ['failed', null],
      ]);
    });

    it('drops ids from before an init or a reload, and takes statuses without one', () => {
      const { host, receive, ready } = setup();
      ready();
      const statuses: (number | null)[] = [];
      host.on('status', (update) => statuses.push(update.loadId));
      host.load({ source: 'a' });
      receive(status({ loadId: 1 }));

      host.init('live');
      receive(status({ loadId: 1 }));
      receive(status({ status: 'loading-runtime' }));
      ready();
      receive(status({ loadId: 1 }));
      receive(status({ status: 'loading-runtime' }));
      expect(host.load({ source: 'b' })).toBe(2);
      receive(status({ loadId: 2 }));

      expect(statuses).toEqual([1, null, null, 2]);
    });

    it("passes on an export's error reply that has no loadId", async () => {
      const { host, receive, ready } = setup();
      ready();
      host.load({ source: 'a' });
      receive(status({ loadId: 1 }));

      const exported = host.exportRecording();
      receive({
        chaox: 1,
        type: 'recording',
        files: {},
        error: { phase: 'load', message: 'There is no run to export' },
      });

      await expect(exported).resolves.toMatchObject({
        files: {},
        error: { message: 'There is no run to export' },
      });
    });

    it('fails an export whose answer is about an older load', async () => {
      const { host, receive, ready } = setup();
      ready();
      host.load({ source: 'a' });
      const exported = host.exportRecording();
      host.load({ source: 'b' });
      receive({
        chaox: 1,
        type: 'recording',
        loadId: 1,
        files: { 'run.json': new ArrayBuffer(1) },
      });

      await expect(exported).rejects.toThrow('changed while it was being exported');
    });
  });
});

it('accepts only valid positions for the latest seek in the current replay', () => {
  const { host, ready, receive, sent } = setup();
  const positions: number[] = [];
  host.on('seeked', (p) => positions.push(p.step ?? -1));
  ready();
  host.init('replay', 'dark', true);
  host.seekStep(15);
  host.replay({}, async () => new ArrayBuffer(0));
  host.seekStep(-4);
  host.seekStep(8);
  host.seekStep(10);
  expect(sent().filter((m) => m['action'] === 'seek')).toHaveLength(2);
  const last = sent().at(-1)!;
  expect(last).toMatchObject({ action: 'seek', step: 10 });
  const ack = { chaox: 1, type: 'seeked', id: last['id'], step: 9, t: 0.9 };
  receive({ ...ack, id: 1 });
  receive({ ...ack, step: NaN });
  receive({ ...ack, t: Infinity });
  expect(positions).toEqual([]);
  receive(ack);
  host.replay({}, async () => new ArrayBuffer(0));
  receive(ack);
  expect(positions).toEqual([9]);
  host.destroy();
});
