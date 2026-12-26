import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { Subject } from 'rxjs';
import { ApiService } from '@/core/services/api.service';
import { PlayerHost } from './player-host';
import {
  apiRecordingFetcher,
  checkRecording,
  formatBytes,
  RecordingError,
  recordingForm,
} from './recording';

// Uint8Array.from: a buffer of this realm (the HTTP testing backend checks instanceof ArrayBuffer).
const text = (value: string) =>
  Uint8Array.from(new TextEncoder().encode(value)).buffer as ArrayBuffer;
const manifest = (fields: Record<string, unknown> = {}) =>
  text(JSON.stringify({ format: 'chaox-run/1', status: 'completed', ...fields }));

describe('checkRecording', () => {
  it('accepts a C4 recording and measures it', () => {
    const files = {
      'run.json': manifest(),
      'sim.py': text('import chaox'),
      'metrics.csv': text('step,t,name,value\n'),
      'frames/000000.cxf.gz': new Uint8Array([31, 139, 8]).buffer,
    };
    const checked = checkRecording(files);
    expect(checked.bytes).toBe(
      Object.values(files).reduce((sum, file) => sum + file.byteLength, 0)
    );
    expect(checked.runJson['status']).toBe('completed');
  });

  it.each([
    [{}, 'no recording'],
    [
      { 'run.json': manifest(), 'sim.py': text(''), '../etc/passwd': text('') },
      'not part of a run',
    ],
    [
      { 'run.json': manifest(), 'sim.py': text(''), 'frames/0.cxf.gz': text('') },
      'not part of a run',
    ],
    [{ 'run.json': manifest() }, 'no source'],
    [{ 'sim.py': text('') }, 'no manifest'],
    [{ 'run.json': text('{not json'), 'sim.py': text('') }, 'not JSON'],
    [{ 'run.json': text('[1]'), 'sim.py': text('') }, 'not a chaox-run/1 manifest'],
    [
      { 'run.json': manifest({ format: 'chaox-run/2' }), 'sim.py': text('') },
      'not a chaox-run/1 manifest',
    ],
  ])('refuses %#: %s', (files, message) => {
    expect(() => checkRecording(files as Record<string, ArrayBuffer>)).toThrowError(RecordingError);
    expect(() => checkRecording(files as Record<string, ArrayBuffer>)).toThrow(message);
  });

  it('accepts a 1.x manifest', () => {
    expect(() =>
      checkRecording({ 'run.json': manifest({ format: 'chaox-run/1.2' }), 'sim.py': text('') })
    ).not.toThrow();
  });

  it('refuses more files than the API takes', () => {
    const files: Record<string, ArrayBuffer> = { 'run.json': manifest(), 'sim.py': text('') };
    for (let i = 0; i < 205; i++)
      files[`frames/${String(i).padStart(6, '0')}.cxf.gz`] = new ArrayBuffer(1);
    expect(() => checkRecording(files)).toThrow('at most 204');
  });
});

describe('recordingForm', () => {
  it('has one file part per file, named by its path', () => {
    const form = recordingForm({
      'run.json': manifest(),
      'frames/000001.cxf.gz': new ArrayBuffer(4),
    });

    expect([...form.keys()]).toEqual(['run.json', 'frames/000001.cxf.gz']);
    const chunk = form.get('frames/000001.cxf.gz') as File;
    expect(chunk.name).toBe('000001.cxf.gz');
    expect(chunk.size).toBe(4);
  });
});

describe('formatBytes', () => {
  it('says sizes the way people read them', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2 KB');
    expect(formatBytes(30 * 1024 * 1024)).toBe('30.0 MB');
    expect(formatBytes(1.25 * 1024 ** 3)).toBe('1.3 GB');
  });
});

describe('apiRecordingFetcher', () => {
  it('resolves with the bytes and rejects with a readable error', async () => {
    const ok = apiRecordingFetcher(() => new Subject<ArrayBuffer>().asObservable());
    const files = new Subject<ArrayBuffer>();
    const fetch = apiRecordingFetcher(() => files);
    const result = fetch('run.json', new AbortController().signal);
    files.next(text('{}'));
    expect((await result).byteLength).toBe(2);

    const failing = apiRecordingFetcher(() => {
      const subject = new Subject<ArrayBuffer>();
      setTimeout(() => subject.error(new Error('Storage failed')));
      return subject;
    });
    await expect(failing('metrics.csv', new AbortController().signal)).rejects.toThrow(
      'metrics.csv could not be fetched.'
    );
    expect(ok).toBeTypeOf('function');
  });

  it('cancels the request when the replay is replaced', async () => {
    const files = new Subject<ArrayBuffer>();
    const controller = new AbortController();
    const result = apiRecordingFetcher(() => files)('run.json', controller.signal);

    controller.abort();

    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(files.observed).toBe(false);
  });
});

describe('lazy replay through the API', () => {
  function setup() {
    TestBed.configureTestingModule({
      providers: [provideTestChaox()],
    });
    const api = TestBed.inject(ApiService);
    const http = TestBed.inject(HttpTestingController);
    const posted: Record<string, unknown>[] = [];
    const pageWindow = { postMessage: (message: Record<string, unknown>) => posted.push(message) };
    let listener: (event: MessageEvent) => void = () => undefined;
    const view = {
      addEventListener: (_: string, handler: typeof listener) => (listener = handler),
      removeEventListener: () => undefined,
    };
    const host = new PlayerHost(
      { contentWindow: pageWindow } as unknown as HTMLIFrameElement,
      view as unknown as Window
    );
    listener({
      source: pageWindow,
      data: { chaox: 1, type: 'ready', version: '0.3.0' },
    } as unknown as MessageEvent);
    host.replay(
      { format: 'chaox-run/1', frames: { chunks: [{ file: 'frames/000002.cxf.gz' }] } },
      apiRecordingFetcher((path) => api.getRunFile('run-1', path))
    );
    const request = (path: string) =>
      listener({
        source: pageWindow,
        data: { chaox: 1, type: 'file-request', id: 9, path },
      } as unknown as MessageEvent);
    return { http, posted, request };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve));

  it("fetches the page's file and hands the bytes over", async () => {
    const { http, posted, request } = setup();

    request('frames/000002.cxf.gz');
    await settle();
    const fetch = http.expectOne('/api/runs/run-1/files/frames/000002.cxf.gz');
    expect(fetch.request.responseType).toBe('arraybuffer');
    fetch.flush(new Uint8Array([31, 139]).buffer);
    await settle();

    const answer = posted.at(-1)!;
    expect(answer).toMatchObject({ type: 'file', id: 9, path: 'frames/000002.cxf.gz' });
    expect(new Uint8Array(answer['data'] as ArrayBuffer)).toEqual(new Uint8Array([31, 139]));
    http.verify();
  });

  it('sends the API no request for a path outside the recording', async () => {
    const { http, posted, request } = setup();

    request('../../workspaces');
    await settle();

    http.expectNone(() => true);
    expect(posted.at(-1)).toMatchObject({ type: 'file', error: 'Not a file of this recording.' });
  });

  it('passes an API error on to the page', async () => {
    const { http, posted, request } = setup();

    request('logs.jsonl');
    await settle();
    const fetch = http.expectOne('/api/runs/run-1/files/logs.jsonl');
    fetch.flush(null, { status: 404, statusText: 'Not Found' });
    await settle();

    expect(posted.at(-1)).toMatchObject({
      type: 'file',
      path: 'logs.jsonl',
      error: "This wasn't found. It may have been deleted or moved.",
    });
  });
});
