import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ToastService } from '@jagveerllc/platform/ui';
import { FakePlayerPage, fakePlayerPages } from '@/player/player.testing';
import type { Run } from '@/api/types';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { DataFileCache } from '@/features/data-files/data-file-cache';
import { dataFile } from '@/features/data-files/data-files.testing';
import { LivePlayerComponent } from './live-player.component';

const SOURCE = 'import chaox as cx\n';
const settle = () => new Promise((resolve) => setTimeout(resolve));
const bytes = (text: string) => new TextEncoder().encode(text).buffer;

function render(
  inputs: { saveRunTo?: string | null; autoPlay?: boolean; withData?: boolean } = {},
  maxUploadBytes = 1024 * 1024,
  player = '/player/'
) {
  TestBed.configureTestingModule({
    imports: [LivePlayerComponent],
    providers: [
      provideTestChaox({ settings: { runs: { maxUploadBytes }, player: { url: player } } }),
      DataFilesStore,
    ],
  });
  const fixture = TestBed.createComponent(LivePlayerComponent);
  fixture.componentRef.setInput('source', SOURCE);
  if (inputs.saveRunTo !== undefined) fixture.componentRef.setInput('saveRunTo', inputs.saveRunTo);
  if (inputs.autoPlay !== undefined) fixture.componentRef.setInput('autoPlay', inputs.autoPlay);
  if (inputs.withData) {
    const store = TestBed.inject(DataFilesStore);
    store.bind('sim-1', null);
    fixture.componentRef.setInput('data', store);
  }
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const [page] = fakePlayerPages(element);
  const update = () => {
    TestBed.tick();
    fixture.detectChanges();
  };
  return {
    fixture,
    component: fixture.componentInstance,
    element,
    page,
    update,
    http: TestBed.inject(HttpTestingController),
  };
}

/** The page starts, loads Python, and runs the auto-loaded source's setup. */
function startRun(page: FakePlayerPage, update: () => void) {
  page.ready();
  update();
  page.status('loading-runtime');
  page.info({ params: [{ name: 'n', kind: 'integer', default: 3 }], values: { n: 3 } });
  page.status('ready');
  update();
}

/** The run plays a few steps and pauses: now there is something to save. */
function playSome(page: FakePlayerPage, update: () => void) {
  page.status('paused', { step: 3, t: 0.3 });
  update();
}

describe('LivePlayerComponent', () => {
  it('embeds the player page sandboxed, without allow-same-origin', () => {
    const { page } = render();

    expect(page.frame.getAttribute('src')).toBe('/player/');
    expect(page.frame.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('embeds the player page from its own origin when the server gives it one', () => {
    const { page } = render({}, undefined, 'https://player.example.net/player/');

    expect(page.frame.getAttribute('src')).toBe('https://player.example.net/player/');
    expect(page.frame.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('starts Python as soon as the page is ready, then loads the source without playing it', () => {
    const { page, element, update } = render();
    expect(element.querySelector('[data-testid="run-status"]')?.textContent).toContain(
      'Starting the player'
    );

    page.ready();
    update();

    expect(page.posted.slice(0, 2)).toEqual([
      { chaox: 1, type: 'init', mode: 'live', theme: 'dark' },
      { chaox: 1, type: 'load', id: 1, source: SOURCE, autoplay: false, filename: 'sim.py' },
    ]);
    page.status('loading-runtime');
    update();
    expect(element.querySelector('[data-testid="run-status"]')?.textContent).toContain(
      'Loading Python'
    );
  });

  it("starts from a link's values and seed once, then keeps the form's", () => {
    const { fixture, page, update } = render();
    fixture.componentRef.setInput('preset', {
      params: { n: 7 },
      seed: 42,
      steps: 80,
      dt: 0.04,
      ignored: [],
    });
    update();
    page.ready();
    update();
    expect(page.last('load')).toMatchObject({
      params: { n: 7 },
      seed: 42,
      settings: { steps: 80, dt: 0.04 },
    });

    page.info({ params: [{ name: 'n', kind: 'integer', default: 3 }], values: { n: 9 }, seed: 42 });
    update();
    fixture.componentRef.setInput('source', SOURCE + '# changed\n');
    update();
    fixture.componentInstance.run();
    expect(page.last('load')!['params']).toBeUndefined();
    expect(page.last('load')).toMatchObject({ keep: { n: 9 }, seed: 42 });
  });

  it('keeps what changes while a run goes on, for the link and for the next load', () => {
    const { fixture, component, page, update } = render();
    page.ready();
    update();
    page.info({
      params: [
        { name: 'n', kind: 'integer', default: 3 },
        { name: 'rate', kind: 'number', default: 0.5, live: true },
      ],
      values: { n: 3, rate: 0.5 },
      seed: 5,
    });
    page.status('running', { step: 20, t: 2 });
    page.say({ type: 'changed', loadId: 1, step: 21, params: { rate: 0.6 } });
    page.say({ type: 'changed', loadId: 1, step: 21, params: { rate: 0.7 } });
    page.say({ type: 'changed', loadId: 1, step: 40, params: { rate: 0.8 } });
    update();

    expect(component.info()?.values).toEqual({ n: 3, rate: 0.5 });
    expect(component.info()?.changes).toEqual([
      { step: 21, params: { rate: 0.7 } },
      { step: 40, params: { rate: 0.8 } },
    ]);
    expect(component.values()).toEqual({ n: 3, rate: 0.8 });
    expect(component.valuesQuery()).toBe('p.rate=0.8&seed=5&steps=100&dt=0.1');

    fixture.componentRef.setInput('source', SOURCE + '# changed\n');
    update();
    component.run();
    expect(page.last('load')).toMatchObject({ keep: { rate: 0.8 } });

    page.info({ params: [], values: { n: 3, rate: 0.8 } });
    page.say({ type: 'changed', loadId: 1, step: 50, params: { rate: 0.1 } });
    update();
    expect(component.values()).toEqual({ n: 3, rate: 0.8 });
  });

  it('copies a link with the values that differ from the defaults and the seed', async () => {
    const { fixture, page, element, update } = render();
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    expect(element.querySelector('[data-testid="copy-values-link"]')).toBeNull();
    fixture.componentRef.setInput('linkTo', '/simulations/s1');
    startRun(page, update);
    page.info({
      params: [
        { name: 'n', kind: 'integer', default: 3 },
        { name: 'rate', kind: 'number', default: 0.5 },
      ],
      values: { n: 3, rate: 0.25 },
      seed: 99,
      settings: { steps: 80, dt: 0.04 },
    });
    update();
    fixture.componentInstance.steps.set(11); // Next-run changes must not affect the shared result.

    element.querySelector<HTMLButtonElement>('[data-testid="copy-values-link"]')!.click();
    await settle();
    expect(copied).toEqual([
      `${window.location.origin}/simulations/s1?p.rate=0.25&seed=99&steps=80&dt=0.04`,
    ]);
  });

  it('keeps the run settings behind a button, which says how many are set', () => {
    const { page, component, update, element } = render();
    startRun(page, update);
    const button = element.querySelector<HTMLButtonElement>(
      'button[aria-controls="run-settings"]'
    )!;
    expect(button.textContent?.trim()).toBe('Run settings');
    expect(element.querySelector('#run-settings')).toBeNull();

    button.click();
    update();
    expect(element.querySelector('#run-settings')).not.toBeNull();
    component.steps.set(80);
    component.seed.set(7);
    button.click();
    update();
    expect(element.querySelector('#run-settings')).toBeNull();
    expect(button.textContent?.trim()).toBe('Run settings (2)');
  });

  it('lets the player fill its height once there is room beside the picture', async () => {
    let resize = (_width: number): void => undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
          resize = (width) => callback([{ contentRect: { width } }]);
        }
        observe(): void {}
        disconnect(): void {}
      }
    );
    try {
      const { page, update } = render();
      startRun(page, update);
      page.say({ type: 'resize', height: 1200 });
      update();
      expect(page.frame.style.height).toBe('1200px');

      resize(1000);
      update();
      expect(page.last('layout')).toMatchObject({ fill: true });
      expect(page.frame.style.height).toBe('100%');

      // A page that starts again is told again.
      page.ready();
      update();
      expect(page.sent('layout')).toHaveLength(2);

      resize(700);
      update();
      expect(page.last('layout')).toMatchObject({ fill: false });
      expect(page.frame.style.height).toBe('1200px');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('autoplays on the read-only page', () => {
    const { page, update } = render({ autoPlay: true });
    page.ready();
    update();
    expect(page.last('load')).toMatchObject({ autoplay: true });
  });

  it('shows the run as it goes, with its progress', () => {
    const { page, element, update, component } = render();
    startRun(page, update);
    expect(element.querySelector('[data-testid="run-status"]')?.textContent).toContain('Ready');

    page.status('running', { step: 50, t: 5 });
    update();

    expect(component.isRunning()).toBe(true);
    expect(element.querySelector('[data-testid="run-status"]')?.textContent).toContain('Running');
    expect(element.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('50');
  });

  it('plays a ready run, pauses it, and loads again when the run settings change', () => {
    const { page, component, update } = render();
    startRun(page, update);

    component.run();
    expect(page.last('control')).toEqual({ chaox: 1, type: 'control', action: 'play' });
    component.pause();
    expect(page.last('control')).toEqual({ chaox: 1, type: 'control', action: 'pause' });

    component.steps.set(500);
    component.seed.set(9);
    component.run();
    expect(page.last('load')).toEqual({
      chaox: 1,
      type: 'load',
      id: 2,
      source: SOURCE,
      autoplay: true,
      seed: 9,
      settings: { steps: 500 },
      filename: 'sim.py',
    });
  });

  it('runs changed code while the earlier code still plays, with the values set in the form', () => {
    const { page, component, element, fixture, update } = render();
    startRun(page, update);
    page.info({
      params: [
        { name: 'n', kind: 'integer', default: 3 },
        { name: 'wrap', kind: 'boolean', default: false },
      ],
      values: { n: 9, wrap: false },
    });
    page.status('running', { step: 2 });
    update();
    expect(component.isRunning()).toBe(true);
    expect(element.querySelector('[data-testid="earlier-code"]')).toBeNull();

    fixture.componentRef.setInput('source', 'x = 2\n');
    update();
    expect(component.isRunning()).toBe(false);
    expect(element.querySelector('[data-testid="earlier-code"]')).not.toBeNull();

    component.run();
    update();
    expect(element.querySelector('[data-testid="earlier-code"]')).toBeNull();

    expect(page.last('load')).toEqual({
      chaox: 1,
      type: 'load',
      id: 2,
      source: 'x = 2\n',
      autoplay: true,
      keep: { n: 9 },
      filename: 'sim.py',
    });
  });

  it('offers Stop when the code does not return, and then has no recording to save', () => {
    const { page, component, element, update } = render({ saveRunTo: 'sim-1' });
    startRun(page, update);
    page.status('running', { step: 3 });
    update();
    expect(component.canExport()).toBe(true);
    expect(element.querySelector('[data-testid="stop-run"]')).toBeNull();

    page.status('running', { step: 3, stuck: true });
    update();
    expect(element.querySelector('[data-testid="run-status"]')!.textContent).toContain(
      'This step is taking a long time'
    );
    element.querySelector<HTMLButtonElement>('[data-testid="stop-run"]')!.click();
    expect(page.last('control')).toEqual({ chaox: 1, type: 'control', action: 'stop' });

    page.status('failed', { step: 3, error: { phase: 'step', message: 'Stopped at step 3.' } });
    update();
    expect(element.querySelector('[data-testid="stop-run"]')).toBeNull();
    expect(element.querySelector('[data-testid="run-error"]')!.textContent).toContain('Stopped');
    expect(component.canExport()).toBe(false);

    component.run();
    page.status('running', { step: 1 });
    update();
    expect(component.canExport()).toBe(true);
  });

  it('gives the schema the page reported only for the code that ran', () => {
    const { page, component, update } = render();
    startRun(page, update);

    expect(component.schemaFor(SOURCE)).toEqual({
      paramsSchema: [{ name: 'n', kind: 'integer', default: 3 }],
      runtimeVersion: '0.3.0',
    });
    expect(component.schemaFor('other code')).toBeNull();
  });

  it('shows a failure with its line, and goes to it', () => {
    const { page, element, update, fixture } = render();
    const lines: number[] = [];
    const failures: unknown[] = [];
    fixture.componentInstance.goToLine.subscribe((line) => lines.push(line));
    fixture.componentInstance.failureChange.subscribe((failure) => failures.push(failure));
    startRun(page, update);

    page.status('failed', {
      step: 4,
      error: {
        phase: 'step',
        message: 'ZeroDivisionError: division by zero',
        line: 12,
        step: 4,
        source_line: 'x = 1 / n',
        traceback: 'Traceback…',
      },
    });
    update();

    const banner = element.querySelector('[data-testid="run-error"]')!;
    expect(banner.textContent).toContain('Failed in step() after 4 steps, line 12');
    expect(banner.textContent).toContain('ZeroDivisionError: division by zero');
    element.querySelector<HTMLButtonElement>('[data-testid="go-to-line"]')!.click();
    expect(lines).toEqual([12]);
    expect(failures.at(-1)).toMatchObject({ line: 12 });
  });

  describe('Save run', () => {
    const run = {
      id: 'run-9',
      kind: 'browser',
      status: 'completed',
      createdAtUtc: '2026-11-02T10:00:00Z',
    } as Run;

    it('is enabled only once a step has run', async () => {
      const { page, element, update, http, component } = render({ saveRunTo: 'sim-1' });
      const button = () => element.querySelector<HTMLButtonElement>('[data-testid="save-run"]')!;
      startRun(page, update);

      expect(button().disabled).toBe(true);
      await component.saveRun();
      expect(page.sent('export')).toEqual([]);
      http.expectNone('/api/simulations/sim-1/runs/upload');

      playSome(page, update);
      expect(button().disabled).toBe(false);
    });

    it('is hidden when runs can not be saved here', () => {
      const { element } = render({ saveRunTo: null });
      expect(element.querySelector('[data-testid="save-run"]')).toBeNull();
    });

    it('exports the run from the page and uploads it, one part per file', async () => {
      const { page, element, update, http, fixture } = render({ saveRunTo: 'sim-1' });
      const saved: Run[] = [];
      fixture.componentInstance.runSaved.subscribe((value) => saved.push(value));
      startRun(page, update);
      playSome(page, update);

      element.querySelector<HTMLButtonElement>('[data-testid="save-run"]')!.click();
      expect(page.last('export')).toEqual({ chaox: 1, type: 'export' });
      page.say({
        type: 'recording',
        files: {
          'run.json': bytes('{"format": "chaox-run/1", "status": "completed"}'),
          'sim.py': bytes(SOURCE),
          'frames/000000.cxf.gz': new Uint8Array([31, 139]).buffer,
        },
      });
      await settle();

      const upload = http.expectOne('/api/simulations/sim-1/runs/upload');
      expect([...(upload.request.body as FormData).keys()]).toEqual([
        'run.json',
        'sim.py',
        'frames/000000.cxf.gz',
      ]);
      upload.flush(run, { status: 201, statusText: 'Created' });
      await settle();
      expect(saved).toEqual([run]);
    });

    it('offers to save a run that took long, until it is saved or another one starts', async () => {
      const { page, element, update, http, component } = render({ saveRunTo: 'sim-1' });
      const offer = () => element.querySelector('[data-testid="long-run"]');
      const clock = vi.spyOn(Date, 'now');
      const at = (seconds: number, status: 'running' | 'paused' | 'completed', step: number) => {
        clock.mockReturnValue(seconds * 1000);
        page.status(status, { step });
        update();
      };
      try {
        startRun(page, update);
        at(1000, 'running', 1);
        at(1020, 'paused', 2);
        at(1500, 'running', 3);
        at(1505, 'completed', 4);
        expect(offer(), '25 seconds, and a long pause').toBeNull();

        component.runWith({ params: {}, seed: 1, steps: null, dt: null });
        page.status('ready');
        update();
        at(2000, 'running', 1);
        expect(offer(), 'it goes on').toBeNull();
        at(2072, 'completed', 9);
        expect(offer()!.textContent).toContain('This run took 1 min 12 s');

        element.querySelector<HTMLButtonElement>('[data-testid="save-long-run"]')!.click();
        page.say({
          type: 'recording',
          files: {
            'run.json': bytes('{"format": "chaox-run/1", "status": "completed"}'),
            'sim.py': bytes(SOURCE),
            'frames/000000.cxf.gz': new Uint8Array([31, 139]).buffer,
          },
        });
        await settle();
        http.expectOne('/api/simulations/sim-1/runs/upload').flush(run);
        await settle();
        update();
        expect(offer(), 'saved').toBeNull();
      } finally {
        clock.mockRestore();
      }
    });

    it('offers nothing after a long run that can not be saved here', () => {
      const { page, element, update } = render({ saveRunTo: null });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
      try {
        startRun(page, update);
        page.status('running', { step: 1 });
        update();
        clock.mockReturnValue(90_000);
        page.status('completed', { step: 9 });
        update();
        expect(element.querySelector('[data-testid="long-run"]')).toBeNull();
      } finally {
        clock.mockRestore();
      }
    });

    it('refuses a recording past the upload cap, before uploading', async () => {
      const { page, component, update, http } = render({ saveRunTo: 'sim-1' }, 10);
      const warning = vi.spyOn(TestBed.inject(ToastService), 'warning');
      startRun(page, update);
      playSome(page, update);

      const saving = component.saveRun();
      page.say({
        type: 'recording',
        files: { 'run.json': bytes('{"format":"chaox-run/1"}'), 'sim.py': bytes(SOURCE) },
      });
      await saving;

      http.expectNone('/api/simulations/sim-1/runs/upload');
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('the server saves at most 10 B'),
        8000
      );
    });

    it('refuses a recording with files that are not part of a run', async () => {
      const { page, component, update, http } = render({ saveRunTo: 'sim-1' });
      const error = vi.spyOn(TestBed.inject(ToastService), 'error');
      startRun(page, update);
      playSome(page, update);

      const saving = component.saveRun();
      page.say({
        type: 'recording',
        files: {
          'run.json': bytes('{"format":"chaox-run/1"}'),
          'sim.py': bytes(''),
          '../x': bytes(''),
        },
      });
      await saving;

      http.expectNone('/api/simulations/sim-1/runs/upload');
      expect(error).toHaveBeenCalledWith('The recording has a file that is not part of a run.');
    });

    it("says why when the page couldn't export", async () => {
      const { page, component, update } = render({ saveRunTo: 'sim-1' });
      const error = vi.spyOn(TestBed.inject(ToastService), 'error');
      startRun(page, update);
      playSome(page, update);

      const saving = component.saveRun();
      page.say({
        type: 'recording',
        files: {},
        error: { phase: 'load', message: 'There is no run to export' },
      });
      await saving;

      expect(error).toHaveBeenCalledWith('There is no run to export');
    });

    it("explains the server's refusal", async () => {
      const { page, component, update, http } = render({ saveRunTo: 'sim-1' });
      const warning = vi.spyOn(TestBed.inject(ToastService), 'warning');
      startRun(page, update);
      playSome(page, update);

      const saving = component.saveRun();
      page.say({
        type: 'recording',
        files: { 'run.json': bytes('{"format":"chaox-run/1"}'), 'sim.py': bytes(SOURCE) },
      });
      await settle();
      http.expectOne('/api/simulations/sim-1/runs/upload').flush(
        {
          type: 'invalid-recording',
          title: 'Invalid recording',
          status: 400,
          detail: 'code_sha256 does not match sim.py',
        },
        { status: 400, statusText: 'Bad Request' }
      );
      await saving;

      expect(warning).toHaveBeenCalledWith('code_sha256 does not match sim.py', 6000);
    });
  });
  describe('accessibility', () => {
    it('announces the phase only, not the counters', () => {
      const { page, element, update } = render();
      startRun(page, update);
      page.status('running', { step: 42, t: 4.2 });
      update();

      const live = element.querySelector('[aria-live]')!;
      expect(element.querySelectorAll('[aria-live]')).toHaveLength(1);
      expect(live.textContent?.trim()).toBe('Running');
      expect(live.getAttribute('role')).toBe('status');
    });

    it('exposes the run progress as a progress bar', () => {
      const { page, element, update } = render();
      startRun(page, update);
      page.status('running', { step: 25, t: 2.5 });
      update();

      const bar = element.querySelector('[role="progressbar"]')!;
      expect(bar.getAttribute('aria-valuenow')).toBe('25');
      expect(bar.getAttribute('aria-valuemax')).toBe('100');
    });
  });

  it('says once per load when its run completed, after a step ran', () => {
    const { page, component, update } = render();
    let completed = 0;
    component.completed.subscribe(() => completed++);
    startRun(page, update);
    page.status('completed', { step: 0, t: 0 });
    update();
    expect(completed).toBe(0);

    page.status('completed', { step: 100, t: 10 });
    update();
    page.status('completed', { step: 100, t: 10 });
    update();
    expect(completed).toBe(1);

    // Another run (new settings): its completion counts again.
    component.steps.set(50);
    component.run();
    page.status('running', { step: 10, t: 1 });
    update();
    page.status('completed', { step: 50, t: 5 });
    update();
    expect(completed).toBe(2);
  });

  it('drops what the page still says about the previous load', () => {
    const { page, component, fixture, update } = render();
    startRun(page, update);
    fixture.componentRef.setInput('source', 'x = 3\n');
    update();
    component.run();
    const loadId = page.last('load')!['id'];

    // About the previous load (loadId 1): dropped.
    page.info({ loadId: 1, params: [{ name: 'old', kind: 'number', default: 1 }] });
    page.status('completed', { loadId: 1, step: 100 });
    update();
    expect(component.info()).toBeNull();
    expect(component.schemaFor('x = 3\n')).toBeNull();

    page.info({ loadId, params: [{ name: 'speed', kind: 'number', default: 2 }] });
    page.status('ready', { loadId });
    update();
    expect(component.schemaFor('x = 3\n')?.paramsSchema).toEqual([
      { name: 'speed', kind: 'number', default: 2 },
    ]);
    expect(component.phase()).toBe('paused');
  });

  describe('data files', () => {
    const LIMITS = { maxFileBytes: 1000, maxFiles: 5, maxTotalBytes: 2000 };
    const lists = (http: HttpTestingController) =>
      http.match((r) => r.url === '/api/simulations/sim-1/data');
    /** Lets the list, the fetches and their hashing settle, then renders. */
    const flush = async (update: () => void) => {
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 2));
      update();
    };

    it('says which data file a failed run missed, and offers to upload it where the page can', () => {
      const { page, element, update, fixture } = render();
      const opened: string[] = [];
      fixture.componentInstance.openFiles.subscribe((name) => opened.push(name));
      startRun(page, update);
      const missing = {
        phase: 'load',
        message:
          "FileNotFoundError: no data file named 'cities.csv'; this simulation has no data files",
        line: 4,
        data_file: 'cities.csv',
      };
      page.status('failed', { error: missing });
      update();

      const banner = element.querySelector('[data-testid="run-error"]')!;
      expect(banner.querySelector('[data-testid="missing-data-file"]')!.textContent).toContain(
        "The code reads cities.csv, which this version doesn't have."
      );
      expect(banner.textContent).not.toContain('FileNotFoundError');
      // Only a page with a Files tab (the editor) offers the upload.
      expect(banner.querySelector('[data-testid="upload-missing-file"]')).toBeNull();
      fixture.componentRef.setInput('filesTab', true);
      update();
      expect(banner.textContent).toContain("which this simulation doesn't have yet.");
      element.querySelector<HTMLButtonElement>('[data-testid="upload-missing-file"]')!.click();
      expect(opened).toEqual(['cities.csv']);
    });

    it('waits for the list, then sends the files with the load, transferred, and keeps its own copy', async () => {
      const { page, http, update, element } = render({ withData: true });
      const a = await dataFile('cities.csv', 'city,pop\nOslo,1\n');
      page.ready();
      update();
      expect(page.sent('load')).toEqual([]);

      lists(http)[0].flush({ files: [a.file], limits: LIMITS });
      await flush(update);
      // The load lists the files again, then fetches their bytes.
      expect(element.querySelector('[data-testid="loading-files"]')).not.toBeNull();
      lists(http)[0].flush({ files: [a.file], limits: LIMITS });
      await flush(update);
      http.expectOne('/api/simulations/sim-1/data/cities.csv').flush(a.bytes);
      // Wait for asynchronous content verification and the subsequent load, not a fixed delay.
      await vi.waitFor(() => expect(page.sent('load')).toHaveLength(1));
      update();

      const load = page.last('load')!;
      const files = load['files'] as Record<string, ArrayBuffer>;
      expect(Object.keys(files)).toEqual(['cities.csv']);
      expect(new TextDecoder().decode(files['cities.csv'])).toBe('city,pop\nOslo,1\n');
      expect(page.transferred[page.posted.indexOf(load)]).toEqual([files['cities.csv']]);
      const cached = await TestBed.inject(DataFileCache).get('sim-1', a.file, null);
      expect(cached).not.toBe(files['cities.csv']);
      expect(element.querySelector('[data-testid="loading-files"]')).toBeNull();
    });

    it('sends no files when the version has none', async () => {
      const { page, http, update, element, component } = render({ withData: true });
      page.ready();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      // Getting the (empty) list again is part of loading the simulation, not "Loading the data files".
      expect(element.querySelector('[data-testid="loading-files"]')).toBeNull();
      expect(component.phase()).toBe('loading');
      expect(component.phaseLabel()).toBe('Loading Python and the simulation');
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);

      expect(page.last('load')).toEqual({
        chaox: 1,
        type: 'load',
        id: 1,
        source: SOURCE,
        autoplay: false,
        filename: 'sim.py',
      });
    });

    it("fails the run, saying why, when a file can't be had, and tries again on Run", async () => {
      const { page, http, update, element, component } = render({ withData: true });
      const a = await dataFile('cities.csv', 'x');
      page.ready();
      lists(http)[0].flush({ files: [a.file], limits: LIMITS });
      await flush(update);
      lists(http)[0].flush({ files: [a.file], limits: LIMITS });
      await flush(update);
      http
        .expectOne('/api/simulations/sim-1/data/cities.csv')
        .flush(null, { status: 404, statusText: 'Not Found' });
      await flush(update);

      expect(page.sent('load')).toEqual([]);
      expect(component.phase()).toBe('failed');
      const banner = element.querySelector('[data-testid="run-error"]')!;
      expect(banner.textContent).toContain('Failed while loading');
      expect(banner.textContent).toContain("cities.csv couldn't be loaded: This wasn't found.");
      expect(component.canExport()).toBe(false);

      component.run();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      expect(page.last('load')).toMatchObject({ source: SOURCE, autoplay: true });
      expect(component.failure()).toBeNull();
    });

    it('keys a load by the source it sent, even when the code changes while its files load', async () => {
      const { page, http, update, component, fixture } = render({ withData: true });
      page.ready();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      // The load is getting its files when the code changes.
      fixture.componentRef.setInput('source', 'x = 2\n');
      update();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      expect(page.last('load')).toMatchObject({ source: SOURCE });
      page.status('ready');
      update();

      component.run();
      expect(page.sent('control')).toEqual([]);
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      expect(page.last('load')).toMatchObject({ source: 'x = 2\n', autoplay: true });
    });

    it('plays once the files are there when Run was pressed before, with the code of then', async () => {
      const { page, http, update, component, fixture } = render({ withData: true });
      page.ready();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      component.run();
      expect(page.sent('load')).toEqual([]);
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      expect(page.sent('load')).toHaveLength(1);
      expect(page.last('load')).toMatchObject({ source: SOURCE, autoplay: true });

      // Code that changes while the files load.
      fixture.componentRef.setInput('source', 'x = 2');
      update();
      component.run();
      fixture.componentRef.setInput('source', 'x = 3');
      update();
      component.run();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      expect(page.sent('load')).toHaveLength(1);
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      expect(page.last('load')).toMatchObject({ source: 'x = 3', autoplay: true });
    });

    it('never associates the previous schema with new code while fetching files or after a failure', async () => {
      const { page, http, update, component, fixture } = render({ withData: true });
      page.ready();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      page.info({ params: [{ name: 'n', kind: 'integer', default: 3 }], values: { n: 3 } });
      page.status('ready');
      update();
      expect(component.schemaFor(SOURCE)?.paramsSchema[0].name).toBe('n');

      const next = 'x = 2';
      fixture.componentRef.setInput('source', next);
      update();
      component.run();
      expect(component.infoFor(next)).toBeNull();
      expect(component.schemaFor(next)).toBeNull();
      const a = await dataFile('a.csv', 'one');
      lists(http)[0].flush({ files: [a.file], limits: LIMITS });
      await flush(update);
      http
        .expectOne('/api/simulations/sim-1/data/a.csv')
        .flush(null, { status: 404, statusText: 'Gone' });
      await flush(update);
      expect(component.phase()).toBe('failed');
      expect(component.infoFor(next)).toBeNull();
      expect(component.schemaFor(next)).toBeNull();
    });

    it('loads again on Run once the files changed, instead of playing the old run', async () => {
      const { page, http, update, component } = render({ withData: true });
      page.ready();
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      lists(http)[0].flush({ files: [], limits: LIMITS });
      await flush(update);
      page.status('ready');
      update();

      const b = await dataFile('b.json', '{}');
      TestBed.inject(DataFilesStore).upsert(b.file);
      component.run();
      expect(page.sent('control')).toEqual([]);
      lists(http)[0].flush({ files: [b.file], limits: LIMITS });
      await flush(update);
      http.expectOne('/api/simulations/sim-1/data/b.json').flush(b.bytes);
      // Wait for asynchronous content verification and the subsequent load, not a fixed delay.
      await vi.waitFor(() => expect(page.sent('load')).toHaveLength(2));
      update();

      expect(page.sent('load')).toHaveLength(2);
      expect(Object.keys(page.last('load')!['files'] as object)).toEqual(['b.json']);
    });
  });
});
