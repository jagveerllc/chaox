import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import {
  ActivatedRoute,
  Router,
  RouteReuseStrategy,
  withComponentInputBinding,
  convertToParamMap,
  provideRouter,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { EditorReuse } from './editor-reuse';
import type { Run, SimulationDetail } from '@/api/types';
import { listPage } from '@/api/types.testing';
import type { WorkspaceRole } from '@jagveerllc/platform/shell';
import { ToastService } from '@jagveerllc/platform/ui';
import { fakePlayerPages } from '@/player/player.testing';
import { dataFile } from '@/features/data-files/data-files.testing';
import { prefersLowData } from './run-prompt.component';
import { SimulationViewPageComponent } from './simulation-view.page';

// Uint8Array.from: a buffer of this realm (the HTTP testing backend checks instanceof ArrayBuffer).
const bytes = (text: string) => Uint8Array.from(new TextEncoder().encode(text)).buffer;

const personal = testWorkspace({ id: 'p', slug: 'ada', name: 'Ada', kind: 'Personal' });

function simulation(isPublic: boolean, role: WorkspaceRole): SimulationDetail {
  return {
    id: 'sim-1',
    workspaceId: 'ws-1',
    workspaceSlug: 'acme',
    role,
    canEdit: role !== 'Viewer',
    createdByUserId: 'u1',
    name: 'Orbits',
    createdAtUtc: '2026-10-31T00:00:00Z',
    isPublic,
    currentSourceCode: '',
    readme: '',
    thumbnail: null,
    versions: [],
  };
}

/** With no `detail`, the request for the simulation is left to the test. */
function render(
  detail: SimulationDetail | null,
  query: Record<string, string> = {},
  // Off unless a test is about data files: with them, a browser run first waits for the files' list.
  data: { enabled: boolean } = { enabled: false }
) {
  TestBed.configureTestingModule({
    imports: [SimulationViewPageComponent],
    providers: [
      provideTestChaox({
        settings: { data },
        workspaces: [personal, testWorkspace({ role: detail?.role ?? 'Viewer' })],
        current: 'acme',
      }),
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: convertToParamMap(query) } },
      },
    ],
  });
  const fixture = TestBed.createComponent(SimulationViewPageComponent);
  fixture.componentRef.setInput('id', 'sim-1');
  fixture.detectChanges();
  const http = TestBed.inject(HttpTestingController);
  if (detail) {
    for (const req of http.match((r) => r.url === '/api/simulations/sim-1')) req.flush(detail);
  }
  fixture.detectChanges();
  const button = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
    '[data-testid="fork"]'
  )!;
  return { fixture, button, http };
}

describe('SimulationViewPageComponent without a simulation', () => {
  it('says so in place of the page for a wrong or private link', () => {
    const { fixture, http } = render(null);
    http
      .expectOne('/api/simulations/sim-1')
      .flush({ title: 'Not Found' }, { status: 404, statusText: 'Not Found' });
    fixture.detectChanges();
    const missing = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="simulation-missing"]'
    )!;
    expect(missing.textContent).toContain('Simulation not found');
    expect(missing.querySelector('button')).toBeNull();
    expect(document.title).toContain('Simulation not found');
  });

  it('offers another try when it could not load', () => {
    const { fixture, http } = render(null);
    http.expectOne('/api/simulations/sim-1').error(new ProgressEvent('error'));
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    element.querySelector<HTMLButtonElement>('[data-testid="simulation-missing"] button')!.click();
    http.expectOne('/api/simulations/sim-1').flush(simulation(true, 'Member'));
    fixture.detectChanges();
    expect(element.querySelector('[data-testid="simulation-missing"]')).toBeNull();
    expect(document.title).toContain('Orbits');
  });
});

describe('SimulationViewPageComponent player and runs', () => {
  const published = {
    ...simulation(true, 'Viewer'),
    currentSourceCode: 'draft code',
    versions: [
      {
        id: 'v1',
        versionNumber: 1,
        isLocked: true,
        isPublished: true,
        createdAtUtc: '2026-10-31T00:00:00Z',
        lastUpdatedAtUtc: '2026-10-31T00:00:00Z',
        dataFiles: [],
      },
      {
        id: 'v2',
        versionNumber: 2,
        isLocked: false,
        isPublished: false,
        createdAtUtc: '2026-11-01T00:00:00Z',
        lastUpdatedAtUtc: '2026-11-01T00:00:00Z',
        dataFiles: [],
      },
    ],
  };
  it('shows a member’s draft instead of defaulting to a private checkpoint', () => {
    const { http } = render({
      ...published,
      versions: [{ ...published.versions[0], isPublished: false }, published.versions[1]],
    });
    http.expectOne('/api/simulations/sim-1/versions/v2');
    http.expectNone('/api/simulations/sim-1/versions/v1');
  });

  it('shares only the displayed model, pinning a private checkpoint without unrelated query data', async () => {
    const checkpoint = { ...published.versions[0], isPublished: false };
    const { http, fixture } = render(
      { ...published, versions: [checkpoint] },
      {
        version: '1',
        experiment: 'workspace-metric',
        seed: '3',
        step: '9',
      }
    );
    http
      .expectOne('/api/simulations/sim-1/versions/v1')
      .flush({ ...checkpoint, sourceCode: 'code' });
    fixture.detectChanges();
    expect(fixture.componentInstance.publicRelease()).toBe(false);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    await fixture.componentInstance.copyLink();
    fixture.detectChanges();
    const field = fixture.nativeElement.querySelector(
      '[data-testid="manual-copy"]'
    ) as HTMLInputElement;
    expect(field.value).toBe(location.origin + '/simulations/sim-1?seed=3&version=1');
  });

  it('opens a pinned revision instead of the latest published version', () => {
    const { http, fixture } = render(
      {
        ...published,
        versions: published.versions.map((v) => ({ ...v, isLocked: true, isPublished: true })),
        currentVersionId: 'v2',
        currentParamsSchema: [{ name: 'latest', kind: 'integer', default: 2 }],
      },
      { version: '1', 'p.latest': '5' }
    );
    http
      .expectOne('/api/simulations/sim-1/versions/v1')
      .flush({ ...published.versions[0], sourceCode: 'code from v1' });
    fixture.detectChanges();
    expect(fixture.componentInstance.viewSource()).toBe('code from v1');
    expect(fixture.componentInstance.publishedVersion()).toBe(1);
    expect(fixture.componentInstance.preset()?.ignored).toEqual(['p.latest']);
  });

  it('refuses a pin to an unpublished version without substituting another version', () => {
    const { http, fixture } = render(published, { version: '2' });
    http.expectNone((r) => r.url.includes('/versions/'));
    expect(fixture.componentInstance.versionUnavailable()).toBe(true);
    expect(fixture.componentInstance.canFork()).toBe(false);
  });

  it('tries again when a version could not load', () => {
    const { http, fixture } = render(published);
    http
      .expectOne('/api/simulations/sim-1/versions/v1')
      .flush({}, { status: 429, statusText: 'Too Many Requests' });
    fixture.detectChanges();
    const error = fixture.nativeElement.querySelector('app-load-error') as HTMLElement;
    expect(error.textContent).toContain("This version couldn't be loaded");
    error.querySelector('button')!.click();
    http.expectOne('/api/simulations/sim-1').flush(published);
    http
      .expectOne('/api/simulations/sim-1/versions/v1')
      .flush({ ...published.versions[0], sourceCode: 'code from v1' });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('app-load-error')).toBeNull();
    expect(fixture.componentInstance.viewSource()).toBe('code from v1');
  });

  const savedRun = (overrides: Partial<Run> = {}) =>
    ({
      id: 'run-3',
      simulationId: 'sim-1',
      simulationVersionId: 'v1',
      kind: 'browser',
      status: 'completed',
      hasRecording: true,
      seed: 1,
      steps: 10,
      stepsCompleted: 10,
      error: null,
      summary: null,
      resources: null,
      createdAtUtc: '2026-11-01T10:00:00Z',
      ...overrides,
    }) as Run;

  /** The page with v1's source loaded and the runs list answered with `runs`. */
  async function open(
    runs: Run[],
    query: Record<string, string> = {},
    data = { enabled: false },
    more: Partial<SimulationDetail> = {}
  ) {
    const view = render({ ...published, ...more }, query, data);
    view.http.expectOne('/api/simulations/sim-1/versions/v1').flush({
      ...published.versions[0],
      sourceCode: 'published code',
      paramsSchema: [],
    });
    view.http.expectOne((r) => r.url === '/api/simulations/sim-1/runs').flush(listPage(runs));
    await answered();
    TestBed.tick();
    view.fixture.detectChanges();
    const element = view.fixture.nativeElement as HTMLElement;
    return { ...view, element, pages: () => fakePlayerPages(element) };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('keeps the Python toggle and revision outside the simulation tabs', async () => {
    const { element, fixture } = await open([]);
    const tabs = element.querySelector<HTMLElement>('[role="tablist"][aria-label="Simulation"]')!;
    expect(tabs.children.length).toBeGreaterThan(1);
    expect(Array.from(tabs.children).every((tab) => tab.getAttribute('role') === 'tab')).toBe(true);
    const toggle = element.querySelector<HTMLButtonElement>('[data-testid="toggle-python"]')!;
    expect(toggle.closest('[role="tablist"]')).toBeNull();
    expect(toggle.tabIndex).toBe(0);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();
    fixture.detectChanges();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(tabs.querySelector('[aria-selected="true"]')?.textContent?.trim()).toBe('Player');
  });

  it('runs the latest published version in the sandboxed player, and plays it, when it has no saved run', async () => {
    const { pages, fixture } = await open([
      savedRun({ simulationVersionId: 'v2' }),
      savedRun({ id: 'run-4', status: 'failed' }),
    ]);
    const [page] = pages();

    page.ready();
    TestBed.tick();

    expect(fixture.componentInstance.playerMode()).toBe('live');
    expect(page.frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(page.posted[0]).toMatchObject({ type: 'init', mode: 'live' });
    expect(page.last('load')).toMatchObject({ source: 'published code', autoplay: true });
  });

  it("runs a link's values and seed instead of the saved run, and says which it can't use", async () => {
    const warnings: string[] = [];
    const view = render(published, { 'p.n': '7', 'p.speed': '2', seed: '3' });
    vi.spyOn(TestBed.inject(ToastService), 'warning').mockImplementation((text: string) => {
      warnings.push(text);
    });
    view.http.expectOne('/api/simulations/sim-1/versions/v1').flush({
      ...published.versions[0],
      sourceCode: 'published code',
      paramsSchema: [{ name: 'n', kind: 'integer', default: 3, min: 1, max: 10 }],
    });
    view.http
      .expectOne((r) => r.url === '/api/simulations/sim-1/runs')
      .flush(listPage([savedRun()]));
    await answered();
    TestBed.tick();
    view.fixture.detectChanges();
    const [page] = fakePlayerPages(view.fixture.nativeElement as HTMLElement);

    page.ready();
    TestBed.tick();

    expect(view.fixture.componentInstance.playerMode()).toBe('live');
    expect(page.last('load')).toMatchObject({
      source: 'published code',
      params: { n: 7 },
      seed: 3,
    });
    expect(warnings).toEqual([
      "This link's speed isn't a value this simulation takes; the player uses its defaults instead.",
    ]);
  });

  it('copies an iframe of the embed page with the values the player runs, for public simulations only', async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    const { pages, fixture, element } = await open([]);
    const [page] = pages();
    page.ready();
    TestBed.tick();
    page.info({
      params: [{ name: 'n', kind: 'integer', default: 3 }],
      values: { n: 5 },
      seed: 4,
    });
    TestBed.tick();
    fixture.detectChanges();

    element.querySelector<HTMLButtonElement>('[data-testid="copy-embed"]')!.click();
    await new Promise((resolve) => setTimeout(resolve));
    expect(copied).toEqual([
      `<iframe src="${window.location.origin}/embed/sim-1?p.n=5&amp;seed=4&amp;steps=100&amp;dt=0.1&amp;version=1" title="Orbits" width="100%" ` +
        'height="560" style="border:0" loading="lazy" allow="fullscreen; clipboard-write"></iframe>',
    ]);

    TestBed.resetTestingModule();
    const hidden = render({ ...simulation(false, 'Member'), currentSourceCode: 'x' });
    expect(
      (hidden.fixture.nativeElement as HTMLElement).querySelector('[data-testid="copy-embed"]')
    ).toBeNull();
  });

  it("lists the shown version's data files read-only, and runs it with them", async () => {
    const { pages, fixture, http, element } = await open([], {}, { enabled: true });
    const flush = async () => {
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 2));
      TestBed.tick();
      fixture.detectChanges();
    };
    const a = await dataFile('cities.csv', 'city\n');
    const lists = () => http.match((r) => r.url === '/api/simulations/sim-1/data');
    const [list] = lists();
    // The version shown (the latest published), not the draft.
    expect(list.request.params.get('version')).toBe('1');
    list.flush({ files: [a.file], limits: { maxFileBytes: 10, maxFiles: 2, maxTotalBytes: 20 } });
    await flush();

    const tab = Array.from(element.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      (t) => t.textContent?.trim() === 'Files'
    )!;
    tab.click();
    fixture.detectChanges();
    expect(element.querySelector('[data-testid="file-item"]')?.getAttribute('data-name')).toBe(
      'cities.csv'
    );
    expect(element.querySelector('[data-testid="upload-files"]')).toBeNull();
    expect(element.querySelector('[data-testid="delete-file"]')).toBeNull();
    expect(element.querySelector('[data-testid="files-public"]')).not.toBeNull();

    const [page] = pages();
    page.ready();
    await flush();
    lists()[0].flush({
      files: [a.file],
      limits: { maxFileBytes: 10, maxFiles: 2, maxTotalBytes: 20 },
    });
    await flush();
    const fetch = http.expectOne((r) => r.url === '/api/simulations/sim-1/data/cities.csv');
    expect(fetch.request.params.get('version')).toBe('1');
    fetch.flush(a.bytes);
    // The file's bytes are read and checked asynchronously: wait for the load (a fixed pause is too short on a
    // loaded machine).
    await vi.waitFor(
      async () => {
        await flush();
        expect(page.last('load')).toBeDefined();
      },
      { timeout: 5000, interval: 20 }
    );
    expect(page.last('load')).toMatchObject({ source: 'published code', autoplay: true });
    expect(Object.keys(page.last('load')!['files'] as object)).toEqual(['cities.csv']);
  });

  it('has no Files tab when the server has no storage for data files', async () => {
    const { element } = await open([]);
    const tabs = Array.from(element.querySelectorAll('[role="tab"]')).map((t) =>
      t.textContent?.trim()
    );
    expect(tabs).not.toContain('Files');
  });

  it("replays the version's newest saved run instead of running it", async () => {
    const { pages, element, http, fixture } = await open([
      savedRun(),
      savedRun({ id: 'run-2', createdAtUtc: '2026-10-31T10:00:00Z' }),
    ]);
    expect(element.querySelector('[data-testid="saved-run-banner"]')).not.toBeNull();
    const [page] = pages();

    page.ready();
    await new Promise((resolve) => setTimeout(resolve));
    expect(page.posted[0]).toMatchObject({ type: 'init', mode: 'replay' });
    http.expectOne('/api/runs/run-3/files/run.json');
    expect(page.sent('load')).toEqual([]);

    element.querySelector<HTMLButtonElement>('[data-testid="saved-run-banner"] button')!.click();
    fixture.detectChanges();
    expect(fixture.componentInstance.playerMode()).toBe('live');
  });

  it('replays the saved run of the version shown, when the version changes', async () => {
    const bothPublished = {
      ...published,
      versions: published.versions.map((version) => ({
        ...version,
        isLocked: true,
        isPublished: true,
      })),
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve));
    TestBed.configureTestingModule({
      providers: [
        provideTestChaox({ settings: { data: { enabled: false } }, workspaces: [personal] }),
        provideRouter(
          [
            {
              path: 'simulations/:id',
              component: SimulationViewPageComponent,
              data: { playerLink: true },
            },
          ],
          withComponentInputBinding()
        ),
        { provide: RouteReuseStrategy, useClass: EditorReuse },
      ],
    });
    const harness = await RouterTestingHarness.create();
    const http = TestBed.inject(HttpTestingController);
    const first = await harness.navigateByUrl('/simulations/sim-1', SimulationViewPageComponent);
    async function checkVersion(n: number) {
      harness.detectChanges();
      http.expectOne('/api/simulations/sim-1').flush(bothPublished);
      const version = bothPublished.versions[n - 1];
      http.expectOne('/api/simulations/sim-1/versions/' + version.id).flush({
        ...version,
        sourceCode: 'code of ' + version.id,
        paramsSchema: [],
      });
      http
        .expectOne((r) => r.url === '/api/simulations/sim-1/runs')
        .flush(
          listPage([
            savedRun({
              id: 'run-of-v2',
              simulationVersionId: 'v2',
              createdAtUtc: '2026-11-02T10:00:00Z',
            }),
            savedRun({
              id: 'run-of-v1',
              simulationVersionId: 'v1',
              createdAtUtc: '2026-11-01T10:00:00Z',
            }),
          ])
        );
      await answered();
      TestBed.tick();
      harness.detectChanges();
      const element = harness.routeNativeElement!;
      const [page] = fakePlayerPages(element);
      page.ready();
      await settle();
      http
        .expectOne('/api/runs/run-of-v' + n + '/files/run.json')
        .flush(bytes(JSON.stringify({ format: 'chaox-run/1', seed: n })));
      await settle();
      expect(page.last('recording')).toMatchObject({ runJson: { seed: n } });
      expect(element.querySelector('[data-testid="saved-run-banner"]')?.textContent).toContain(
        'Nov ' + n + ', 2026'
      );
    }
    await checkVersion(2);
    first.loadVersion(1);
    await settle();
    expect(TestBed.inject(Router).url).toBe('/simulations/sim-1?version=1');
    await checkVersion(1);
    http.verify();
  });

  it('keeps the selected revision, preset and seed when embedding before Python starts', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const { http, fixture } = render(published, {
      version: '1',
      seed: '7',
      'p.n': '9',
      steps: '80',
      dt: '0.04',
    });
    http.expectOne('/api/simulations/sim-1/versions/v1').flush({
      ...published.versions[0],
      sourceCode: 'first',
      paramsSchema: [{ name: 'n', kind: 'integer', default: 1 }],
    });
    fixture.detectChanges();
    await fixture.componentInstance.copyEmbed();
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('p.n=9&amp;seed=7&amp;steps=80&amp;dt=0.04&amp;version=1')
    );
  });

  it('cannot fork the latest release while the requested revision is loading or unavailable', async () => {
    const { http, fixture, button } = render(
      {
        ...published,
        versions: published.versions.map((v) => ({ ...v, isLocked: true, isPublished: true })),
      },
      { version: '1' }
    );
    expect(button.disabled).toBe(true);
    await fixture.componentInstance.fork();
    http
      .expectOne('/api/simulations/sim-1/versions/v1')
      .flush(null, { status: 404, statusText: 'Missing' });
    fixture.detectChanges();
    expect(button.disabled).toBe(true);
    await fixture.componentInstance.fork();
    http.expectNone('/api/simulations/sim-1/fork');
  });

  it('asks before loading Python on a small screen', async () => {
    // A phone; CodeMirror listens to media queries too.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width: 640px'),
      media: query,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const { element, pages, fixture, http } = await open(
      [],
      {},
      { enabled: false },
      {
        description: 'Planets around a star.',
        thumbnail: {
          url: '/api/simulations/sim-1/thumbnail?v=0123456789abcdef',
          sha256: 'f'.repeat(64),
        },
      }
    );

    const prompt = element.querySelector<HTMLElement>('[data-testid="run-prompt"]')!;
    expect(prompt).not.toBeNull();
    expect(
      prompt.querySelector('[data-testid="run-prompt-description"]')!.textContent!.trim()
    ).toBe('Planets around a star.');
    http
      .expectOne('/api/simulations/sim-1/thumbnail?v=0123456789abcdef')
      .flush(new Blob(['png'], { type: 'image/png' }));
    fixture.detectChanges();
    expect(prompt.querySelector('[data-testid="thumbnail"]')).not.toBeNull();
    expect(pages()).toEqual([]);

    element.querySelector<HTMLButtonElement>('[data-testid="run-simulation"]')!.click();
    fixture.detectChanges();
    expect(pages()).toHaveLength(1);
  });

  it('asks before loading Python when the browser asks to save data', () => {
    expect(
      prefersLowData({ navigator: { connection: { saveData: true } } } as unknown as Window &
        typeof globalThis)
    ).toBe(true);
    expect(
      prefersLowData({
        navigator: {},
        matchMedia: () => ({ matches: false }),
      } as unknown as Window & typeof globalThis)
    ).toBe(false);
  });

  it('follows a queued run without playing an earlier recording or starting local compute', async () => {
    const queued = savedRun({ id: 'run-7', status: 'queued', hasRecording: false });
    const view = await open([queued, savedRun()], { run: 'run-7' });
    view.http.expectOne('/api/runs/run-7').flush(queued);
    await Promise.resolve();
    view.fixture.detectChanges();
    const page = view.fixture.componentInstance;
    expect(page.rightTab()).toBe('runs');
    expect(page.following()).toBe('run-7');
    expect(page.linkedNotice()).toContain('Waiting for a machine');
    expect(page.replaying()).toBeNull();
    expect(view.pages()).toHaveLength(0);
    page.showLinkedRun(savedRun({ id: 'run-7' }));
    expect(page.replaying()?.id).toBe('run-7');
    expect(page.following()).toBeNull();
    page.selectTab('player');
    view.fixture.detectChanges();
    expect(page.playerMode()).toBe('ask');
  });

  it('shows the comments to its workspace only', async () => {
    const mine = await open([], { comments: '1' }, undefined, {
      workspaceSlug: 'acme',
      role: 'Viewer',
    });
    expect(mine.fixture.componentInstance.rightTab()).toBe('comments');
    mine.http.expectOne('/api/simulations/sim-1/comments');
    // Nothing runs before its tab is open.
    expect(mine.pages()).toHaveLength(0);
    mine.fixture.componentInstance.replaying.set(savedRun());
    mine.fixture.detectChanges();
    mine.http.expectOne(`/api/runs/${savedRun().id}/comments`);

    TestBed.resetTestingModule();
    const visitor = await open([], { comments: '1' }, undefined, { workspaceSlug: null });
    const page = visitor.fixture.componentInstance;
    expect(page.rightTab()).toBe('player');
    expect(page.tabs().map((tab) => tab.id)).not.toContain('comments');
    page.replaying.set(savedRun());
    visitor.fixture.detectChanges();
    expect(visitor.element.querySelector('[data-testid="replay-dialog"]')).not.toBeNull();
    expect(visitor.element.querySelector('app-comments')).toBeNull();
  });

  describe('with a readme that shows a run', () => {
    const readme = `# Flocks\n\n[Weak](${location.origin}/shared#a.1)\n`;
    const selected = (element: HTMLElement) =>
      element
        .querySelector('[aria-label="Simulation"] [aria-selected="true"]')!
        .textContent!.trim();

    // Nothing scrolls here, so the run itself never loads.
    beforeEach(() =>
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          observe = () => undefined;
          unobserve = () => undefined;
          disconnect = () => undefined;
        }
      )
    );

    it('opens on it, and starts Python only once the player is asked for', async () => {
      const { element, fixture, pages } = await open([], { version: '1' }, undefined, { readme });
      const page = fixture.componentInstance;
      expect(selected(element)).toBe('Guide');
      expect(element.querySelector('[data-testid="guide"] [aria-level="2"]')!.textContent).toBe(
        'Flocks'
      );
      expect(pages()).toHaveLength(0);
      page.selectTab('info');
      fixture.detectChanges();
      expect(element.querySelector('app-guide')).toBeNull();

      const run = element.querySelector<HTMLButtonElement>('[data-testid="run"]')!;
      expect(run.disabled).toBe(false);
      run.click();
      fixture.detectChanges();
      expect(selected(element)).toBe('Player');
      expect(page.playerMode()).toBe('live');
      expect(pages()).toHaveLength(1);
    });

    it("runs a link's own values instead", async () => {
      const { element, fixture } = await open([], { seed: '3' }, undefined, { readme });
      expect(selected(element)).toBe('Player');
      expect(fixture.componentInstance.playerMode()).toBe('live');
    });
  });

  it('opens the replay of a linked run (?run=)', async () => {
    const { fixture, http } = render(published, { run: 'run-7', step: '15', metric: 'pressure' });
    http.expectOne('/api/runs/run-7').flush({
      id: 'run-7',
      simulationId: 'sim-1',
      hasRecording: true,
      status: 'completed',
      kind: 'quick',
      seed: 1,
      stepsCompleted: 1,
      error: null,
    });
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();

    expect(fixture.componentInstance.replaying()?.id).toBe('run-7');
    expect(fixture.componentInstance.linkedStep()).toBe(15);
    expect(fixture.componentInstance.linkedMetric()).toBe('pressure');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="replay-dialog"]')
    ).not.toBeNull();
  });

  it("doesn't open a linked run of another simulation", async () => {
    const { fixture, http } = render(published, { run: 'run-8' });
    http
      .expectOne('/api/runs/run-8')
      .flush({ id: 'run-8', simulationId: 'sim-2', hasRecording: true });
    await new Promise((resolve) => setTimeout(resolve));

    expect(fixture.componentInstance.replaying()).toBeNull();
  });
});

describe('SimulationViewPageComponent sweep links (?sweep=)', () => {
  function renderLinked(detail: SimulationDetail) {
    TestBed.configureTestingModule({
      imports: [SimulationViewPageComponent],
      providers: [
        provideTestChaox({
          workspaces: [personal, testWorkspace({ role: detail.role ?? 'Viewer' })],
          current: 'acme',
        }),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({ sweep: 'sw-1' }) } },
        },
      ],
    });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const fixture = TestBed.createComponent(SimulationViewPageComponent);
    fixture.componentRef.setInput('id', 'sim-1');
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    http.expectOne('/api/simulations/sim-1').flush(detail);
    TestBed.tick();
    fixture.detectChanges();
    return { fixture, http, navigate, element: fixture.nativeElement as HTMLElement };
  }

  it("sends an editor to the editor's Sweeps tab with the sweep", () => {
    const view = renderLinked(simulation(false, 'Member'));
    expect(view.navigate).toHaveBeenCalledWith(['/w', 'acme', 'simulations', 'sim-1'], {
      queryParamsHandling: 'preserve',
      replaceUrl: true,
    });
    expect(view.element.querySelector('[data-testid="sweep-dialog"]')).toBeNull();
  });

  it("shows the sweep here to someone who can't edit, until it's closed", () => {
    const view = renderLinked(simulation(true, 'Viewer'));
    expect(view.navigate).not.toHaveBeenCalledWith(
      ['/w', 'acme', 'simulations', 'sim-1'],
      expect.anything()
    );
    expect(view.element.querySelector('[data-testid="sweep-dialog"]')).not.toBeNull();
    view.http.expectOne('/api/sweeps/sw-1');

    view.element.querySelector<HTMLButtonElement>('[data-testid="close-dialog"]')!.click();
    view.fixture.detectChanges();
    expect(view.element.querySelector('[data-testid="sweep-dialog"]')).toBeNull();
    expect(view.navigate).toHaveBeenLastCalledWith(
      [],
      expect.objectContaining({ queryParams: { sweep: null, comments: null } })
    );
  });
});

function renderFork(detail: SimulationDetail, isLocked = true) {
  const version = {
    id: 'v1',
    versionNumber: 1,
    isLocked,
    isPublished: isLocked,
    createdAtUtc: detail.createdAtUtc,
    lastUpdatedAtUtc: detail.createdAtUtc,
    dataFiles: [],
  };
  const view = render({ ...detail, versions: [version] });
  view.http
    .expectOne('/api/simulations/sim-1/versions/v1')
    .flush({ ...version, sourceCode: 'sim' });
  view.fixture.detectChanges();
  return view;
}

describe('SimulationViewPageComponent fork', () => {
  it('treats a public model with no publication as workspace-only', () => {
    const { button, fixture } = renderFork(simulation(true, 'Viewer'), false);
    expect(button.disabled).toBe(true);
    expect(fixture.componentInstance.publicRelease()).toBe(false);
    expect(fixture.nativeElement.textContent).toContain('Unpublished');
  });

  it('lets anyone fork a public simulation', () => {
    const { button } = renderFork(simulation(true, 'Viewer'));

    expect(button.disabled).toBe(false);
    expect(button.title).toBe('Fork simulation');
  });

  it("doesn't let a Viewer copy a private simulation out of its workspace", () => {
    const { button } = renderFork(simulation(false, 'Viewer'));

    expect(button.disabled).toBe(true);
    expect(button.title).toContain('only be copied within their workspace');
  });

  it('lets a Member copy a private simulation within its workspace', () => {
    const { button } = renderFork(simulation(false, 'Member'));

    expect(button.disabled).toBe(false);
    expect(button.title).toContain('within its workspace');
  });
});

describe('SimulationViewPageComponent title and byline', () => {
  it('has the name as its h1, with the description, the author, the source and the forks under it', () => {
    const { fixture } = render({
      ...simulation(true, 'Viewer'),
      description: 'Planets around a star.',
      author: { id: 'ws_lab', kind: 'team', handle: 'lab', name: 'The Lab', picture: null },
      forkedFrom: { id: 'sim-0', name: 'Kepler' },
      forkCount: 2,
    });
    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('h1')!.textContent!.trim()).toBe('Orbits');
    expect(
      element.querySelector('[data-testid="simulation-description"]')!.textContent!.trim()
    ).toBe('Planets around a star.');
    const byline = element.querySelector<HTMLElement>('[data-testid="simulation-byline"]')!;
    expect(byline.querySelector('app-profile-name')!.textContent).toContain('The Lab');
    expect(byline.textContent).toMatch(/forked from\s+Kepler\s*2 forks/);
    expect(byline.querySelector('a')!.getAttribute('href')).toBe('/u/lab');
    expect(byline.querySelector('[data-testid="forked-from"]')!.getAttribute('href')).toBe(
      '/simulations/sim-0'
    );
  });

  it('tells its workspace that a moderator hid it', () => {
    const { fixture } = render({ ...simulation(true, 'Member'), hidden: true });
    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('[data-testid="hidden-notice"]')!.textContent).toContain(
      'Hidden by a moderator'
    );
    expect(element.querySelector('header .badge')!.textContent!.trim()).toBe('Hidden');
  });

  it('can be reported by everyone who is not in its workspace', () => {
    const { fixture } = render({ ...simulation(true, 'Viewer'), workspaceSlug: null, role: null });
    const element = fixture.nativeElement as HTMLElement;
    fixture.componentInstance.selectTab('info');
    fixture.detectChanges();
    element.querySelector<HTMLButtonElement>('[data-testid="report"]')!.click();
    fixture.detectChanges();

    expect(element.querySelector('app-report-dialog h2')!.textContent).toBe(
      'Report this simulation'
    );
  });

  it('has no byline when there is nothing to say', () => {
    const { fixture } = render(simulation(false, 'Member'));
    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('[data-testid="simulation-byline"]')).toBeNull();
    expect(element.querySelector('[data-testid="simulation-description"]')).toBeNull();
  });
});

describe('SimulationViewPageComponent fork refused by the plan', () => {
  async function refuse(links: Record<string, string>) {
    const { fixture } = renderFork(simulation(true, 'Member'));
    const toast = TestBed.inject(ToastService);
    const warning = vi.spyOn(toast, 'warning');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const forking = fixture.componentInstance.fork();
    await new Promise((resolve) => setTimeout(resolve));
    TestBed.inject(HttpTestingController).expectOne('/api/simulations/sim-1/fork').flush(
      {
        type: 'limit-reached',
        detail: 'This workspace has reached its limit of 2 simulations.',
        links,
      },
      { status: 402, statusText: 'Payment Required' }
    );
    await forking;
    return { toast, warning };
  }

  it('says it once, with the links of the problem', async () => {
    const { toast, warning } = await refuse({ upgrade: 'https://account.example.com/upgrade' });

    expect(warning).toHaveBeenCalledOnce();
    expect(toast.toasts()[0].links?.map((link) => link.label)).toEqual(['Upgrade']);
  });

  it("shows the server's words itself when the problem has no link", async () => {
    const { warning } = await refuse({});

    expect(warning).toHaveBeenCalledWith(
      'This workspace has reached its limit of 2 simulations.',
      6000
    );
  });
});

describe('SimulationViewPageComponent versions', () => {
  const version = (n: number, notes: string | null) => ({
    id: `v${n}`,
    versionNumber: n,
    isLocked: n < 3,
    isPublished: n < 3,
    createdAtUtc: `2026-12-0${n}T00:00:00Z`,
    lastUpdatedAtUtc: `2026-12-0${n}T00:00:00Z`,
    notes,
    dataFiles: [],
  });
  const detail = {
    ...simulation(true, 'Viewer'),
    versions: [
      version(1, 'First cut.'),
      version(2, 'Faster.\nn defaults to 10.'),
      version(3, null),
    ],
  };

  it('lists the published versions newest first with their notes, and shows what changed in each', () => {
    const { fixture, http } = render(detail);
    http
      .expectOne('/api/simulations/sim-1/versions/v2')
      .flush({ ...detail.versions[1], sourceCode: 'n = 10\n' });
    fixture.componentInstance.selectTab('info');
    TestBed.tick();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;

    const rows = Array.from(element.querySelectorAll('[data-testid="published-versions"] li'));
    expect(rows.map((row) => row.querySelector('button')!.textContent!.trim())).toEqual([
      'v2',
      'v1',
    ]);
    expect(rows[0].querySelector('[data-testid="version-notes"]')!.textContent!.trim()).toBe(
      'Faster.\nn defaults to 10.'
    );

    rows[0].querySelector<HTMLButtonElement>('[data-testid="version-changes"]')!.click();
    TestBed.tick();
    fixture.detectChanges();
    // The dialog fetches each side's code itself.
    http
      .expectOne('/api/simulations/sim-1/versions/v1')
      .flush({ ...detail.versions[0], sourceCode: 'n = 5\n' });
    http
      .expectOne('/api/simulations/sim-1/versions/v2')
      .flush({ ...detail.versions[1], sourceCode: 'n = 5\nn = 10\n' });
    TestBed.tick();
    fixture.detectChanges();

    const dialog = element.querySelector('[data-testid="version-dialog"]')!;
    expect(dialog.querySelector('[data-testid="diff-summary"]')!.textContent).toContain(
      '1 line added'
    );
    // Published versions only (not the draft), and nothing to open in an editor here.
    const to = dialog.querySelector<HTMLSelectElement>('[data-testid="compare-to"]')!;
    expect(Array.from(to.options).map((o) => o.textContent!.trim())).toEqual(['v2', 'v1']);
    expect(dialog.querySelector('[data-testid="open-in-editor"]')).toBeNull();
  });
});
