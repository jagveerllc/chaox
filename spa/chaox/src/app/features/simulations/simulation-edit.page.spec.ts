import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { HttpTestingController, TestRequest } from '@angular/common/http/testing';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import { ActivatedRoute, convertToParamMap, Router, provideRouter } from '@angular/router';
import type { Settings } from '@/core/settings';
import { ConfirmService, ToastService, UnsavedChanges } from '@jagveerllc/platform/ui';
import { BrowserActions } from '@jagveerllc/platform/measurement';
import { fakePlayerPages } from '@/player/player.testing';
import { AiStateService } from '@/core/services';
import { CodeEditorComponent } from '@/shared/components';
import type { Run, SimulationDetail } from '@/api/types';
import type { Workspace } from '@jagveerllc/platform/shell';
import { dataFile } from '@/features/data-files/data-files.testing';
import { listPage } from '@/api/types.testing';
import { GitHubSourceComponent } from '@/features/github/github-source.component';
import { SimulationEditPageComponent } from './simulation-edit.page';
import { UnsavedCopy } from './unsaved-copy';

const SOURCE = 'import chaox as cx\nparams = cx.params(n=3)\n';
const settle = () => new Promise((resolve) => setTimeout(resolve));

function detail(overrides: Partial<SimulationDetail> = {}): SimulationDetail {
  return {
    id: 'sim-1',
    workspaceId: 'ws-1',
    workspaceSlug: 'acme',
    role: 'Owner',
    canEdit: true,
    createdByUserId: 'u1',
    name: 'Balls',
    createdAtUtc: '2026-10-31T00:00:00Z',
    isPublic: false,
    currentSourceCode: SOURCE,
    currentParamsSchema: null,
    readme: '',
    thumbnail: null,
    versions: [
      {
        id: 'v1',
        versionNumber: 1,
        isLocked: false,
        isPublished: false,
        createdAtUtc: '2026-10-31T00:00:00Z',
        lastUpdatedAtUtc: '2026-10-31T00:00:00Z',
        dataFiles: [],
      },
    ],
    ...overrides,
  };
}

function run(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    simulationId: 'sim-1',
    sweepId: null,
    simulationVersionId: 'v1',
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    kind: 'quick',
    origin: 'web',
    status: 'completed',
    codeSha256: 'abc',
    params: {},
    seed: 5,
    steps: 100,
    dt: 0.1,
    recordEvery: 1,
    resources: { cpuMillicores: 1000, memoryMb: 1024, timeLimitSeconds: 60 },
    stepsCompleted: 100,
    summary: { mean_height: 31.5123 },
    error: null,
    runtimeVersion: '0.3.0',
    hasRecording: true,
    createdAtUtc: '2026-11-02T10:00:00Z',
    startedAtUtc: '2026-11-02T10:00:01Z',
    completedAtUtc: '2026-11-02T10:00:05Z',
    durationSeconds: 4,
    expiresAtUtc: null,
    ...overrides,
  };
}

function render(
  {
    auth,
    ...settings
  }: { ai?: Settings['ai']; runs?: Partial<Settings['runs']>; auth?: StubAuthProvider } = {},
  workspace: Workspace = testWorkspace(),
  simulation: SimulationDetail | null = detail(),
  queryParams: Record<string, string> | null = null,
  // Off unless a test is about data files: with them, a browser run first waits for the files' list.
  data: Partial<Settings['data']> = { enabled: false }
) {
  TestBed.configureTestingModule({
    imports: [SimulationEditPageComponent],
    providers: [
      provideTestChaox({ auth, settings: { ...settings, data }, workspaces: [workspace] }),
      provideRouter([{ path: '**', children: [] }]),
      ...(queryParams
        ? [
            {
              provide: ActivatedRoute,
              useValue: {
                snapshot: { queryParamMap: convertToParamMap(queryParams) },
                parent: null,
              },
            },
          ]
        : []),
    ],
  });
  const fixture = TestBed.createComponent(SimulationEditPageComponent);
  fixture.componentRef.setInput('id', 'sim-1');
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const update = () => {
    TestBed.tick();
    fixture.detectChanges();
  };
  if (simulation) {
    http.expectOne('/api/simulations/sim-1').flush(simulation);
    update();
  }
  const [page] = fakePlayerPages(element);
  const query = <T extends Element = HTMLElement>(testId: string) =>
    element.querySelector<T>(`[data-testid="${testId}"]`);
  return {
    fixture,
    component: fixture.componentInstance,
    element,
    http,
    page,
    update,
    query,
    runRequests: () =>
      http.match((req) => req.method === 'POST' && req.url === '/api/simulations/sim-1/runs'),
    listRequests: () =>
      http.match((req) => req.method === 'GET' && req.url === '/api/simulations/sim-1/runs'),
    tabs: () =>
      Array.from(element.querySelectorAll('[role="tab"]')).map((tab) => tab.textContent?.trim()),
  };
}

/** The draft changed since the page read it. */
const refused = (request: TestRequest) =>
  request.flush(
    { code: 'draft-conflict', detail: 'The draft changed.' },
    { status: 409, statusText: 'Conflict' }
  );

describe('SimulationEditPageComponent', () => {
  describe('AI', () => {
    it('shows Chaox AI in the place of the code, which stays as it is', () => {
      const view = render();
      view.component.togglePlayView();
      view.query('ai-tab')!.click();
      view.update();

      expect(view.component.playView()).toBe(false);
      expect(view.query('ai-panel')).not.toBeNull();
      expect(view.element.querySelector('app-code-editor')).not.toBeNull();
      expect(view.component.aiContext()).toMatchObject({ code: SOURCE, simulationId: 'sim-1' });
    });

    it('starts Chaox AI on a simulation that was described, once', () => {
      const send = vi.spyOn(AiStateService.prototype, 'send').mockReturnValue();
      const view = render({}, testWorkspace(), null);
      const state = TestBed.inject(AiStateService);
      state.openWith('sim-1', 'Rabbits and foxes');

      view.http.expectOne('/api/simulations/sim-1').flush(detail());
      view.update();
      view.update();

      expect(view.query('ai-panel')).not.toBeNull();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        'Rabbits and foxes',
        expect.objectContaining({ code: SOURCE, simulationId: 'sim-1' })
      );
      expect(state.takeOpening('sim-1')).toBeNull();
      send.mockRestore();
    });

    it('has no Chaox AI when it is off or not in the plan', () => {
      expect(render({ ai: { models: [] } }).query('ai-tab')).toBeNull();
      TestBed.resetTestingModule();
      const entitlements = { tier: 'free', features: ['cloud'], limits: {}, included: true };
      expect(render({}, testWorkspace({ entitlements })).query('ai-tab')).toBeNull();
    });

    it('applying its code replaces what is in the editor without saving, and shows it', () => {
      const view = render();
      view.query('ai-tab')!.click();
      view.update();

      view.component.applyAiCode('import chaox as cx\n# from the agent\n');
      view.update();

      expect(view.component.currentCode()).toBe('import chaox as cx\n# from the agent\n');
      expect(view.component.hasChanges()).toBe(true);
      expect(view.query('ai-panel')).toBeNull();
      expect(view.element.textContent).toContain('Unsaved');
      view.http.expectNone((req) => req.method === 'PUT');
    });

    it('tells the agent about a failed browser run', () => {
      const view = render();
      view.component.liveFailure.set({
        phase: 'step',
        message: 'ValueError: negative',
        line: 4,
        step: 2,
      });

      expect(view.component.aiContext().lastRun).toEqual({
        kind: 'browser',
        status: 'failed',
        error: { phase: 'step', message: 'ValueError: negative', line: 4, step: 2 },
      });
    });
  });

  describe('running in the browser', () => {
    it('preloads the player as soon as the editor opens, then loads the saved code', () => {
      const view = render();

      view.page.ready();
      view.update();

      expect(view.page.posted[0]).toEqual({ chaox: 1, type: 'init', mode: 'live', theme: 'dark' });
      expect(view.page.last('load')).toMatchObject({ source: SOURCE, autoplay: false });
    });

    it('runs the code in the editor, saved or not', () => {
      const view = render();
      view.page.ready();
      view.update();

      view.component.onCodeChange('x = 1\n');
      view.update();
      view.query<HTMLButtonElement>('run')!.click();

      expect(view.page.last('load')).toMatchObject({ source: 'x = 1\n', autoplay: true });
    });

    it('runs on Ctrl+Enter in the editor, once, without changing the code', () => {
      const view = render();
      view.page.ready();
      view.update();
      const loads = view.page.sent('load').length;
      const content = view.element.querySelector<HTMLElement>('.cm-content')!;

      content.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      );
      view.update();

      expect(view.page.sent('load')).toHaveLength(loads + 1);
      expect(view.page.last('load')).toMatchObject({ source: SOURCE, autoplay: true });
      expect(view.component.hasChanges()).toBe(false);
    });

    it("goes to a failure's line in the editor", async () => {
      const view = render();
      // Not through to CodeMirror: its scroll measures text in a frame later, which jsdom can't.
      const goToLine = vi
        .spyOn(CodeEditorComponent.prototype, 'goToLine')
        .mockImplementation(() => undefined);
      view.page.ready();
      view.update();
      view.page.status('failed', { error: { phase: 'setup', message: 'NameError', line: 2 } });
      view.update();

      view.query<HTMLButtonElement>('go-to-line')!.click();
      await settle();

      expect(goToLine).toHaveBeenCalledWith(2);
      expect(view.component.markers()).toEqual([
        { line: 2, severity: 'error', message: 'NameError' },
      ]);
      goToLine.mockRestore();
    });
  });

  describe('data files', () => {
    const LIMITS = { maxFileBytes: 1000, maxFiles: 5, maxTotalBytes: 2000 };
    const lists = (view: ReturnType<typeof render>) =>
      view.http.match((r) => r.url === '/api/simulations/sim-1/data');
    const flush = async (view: ReturnType<typeof render>) => {
      for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 2));
      view.update();
    };
    const files = (view: ReturnType<typeof render>) =>
      Array.from(view.element.querySelectorAll<HTMLElement>('[data-testid="file-item"]')).map(
        (li) => li.dataset['name']
      );
    const openFiles = (view: ReturnType<typeof render>) => {
      Array.from(view.element.querySelectorAll<HTMLElement>('[role="tab"]'))
        .find((tab) => tab.textContent?.trim() === 'Files')!
        .click();
      view.update();
    };

    it("has a Files tab with the current version's files, which runs in the browser get", async () => {
      const view = render({}, testWorkspace(), detail(), null, {});
      const a = await dataFile('cities.csv', 'city\n');
      expect(view.tabs()).toContain('Files');
      const [list] = lists(view);
      // The current version: the one uploads go to.
      expect(list.request.params.has('version')).toBe(false);
      list.flush({ files: [a.file], limits: LIMITS });
      await flush(view);

      openFiles(view);
      expect(files(view)).toEqual(['cities.csv']);
      expect(view.query('upload-files')).not.toBeNull();
      expect(view.query('files-public')).toBeNull();

      view.page.ready();
      await flush(view);
      lists(view)[0].flush({ files: [a.file], limits: LIMITS });
      await flush(view);
      view.http.expectOne('/api/simulations/sim-1/data/cities.csv').flush(a.bytes);
      // Wait for asynchronous content verification and the subsequent load, not a fixed delay.
      await vi.waitFor(() => expect(view.page.sent('load')).toHaveLength(1));
      view.update();
      expect(Object.keys(view.page.last('load')!['files'] as object)).toEqual(['cities.csv']);
    });

    it('guards saved schemas with the files used by the player and drops them after replacement', async () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'one' }), null, {});
      const a = await dataFile('bounds.csv', '10');
      const b = await dataFile('bounds.csv', '20');
      const page = view.component;
      const params = [{ name: 'n', kind: 'integer', default: 1, max: 10 }];
      lists(view)[0].flush({ files: [a.file], limits: LIMITS });
      page.onCodeChange('x = 2');
      view.page.ready();
      await flush(view);
      lists(view)[0].flush({ files: [a.file], limits: LIMITS });
      await flush(view);
      view.http.expectOne('/api/simulations/sim-1/data/bounds.csv').flush(a.bytes);
      // Wait for asynchronous content verification and the subsequent load, not a fixed delay.
      await vi.waitFor(() => expect(view.page.sent('load')).toHaveLength(1));
      view.update();
      view.page.info({ params });
      view.update();
      page.saveCode();
      const save = view.http.expectOne('/api/simulations/sim-1/current');
      expect(save.request.body).toMatchObject({
        sourceCode: 'x = 2',
        paramsSchema: params,
        expectedRevision: 'one',
        expectedFiles: { 'bounds.csv': a.file.sha256 },
      });
      save.flush(null, { headers: { 'X-Chaox-Revision': 'two' } });
      view.update();
      expect(page.sweepSchema()).toEqual(params);
      expect(page.replaySchema()).toEqual(params);

      page.dataFiles.upsert(b.file);
      view.update();
      expect(page.sweepSchema()).toBeNull();
      expect(page.replaySchema()).toBeNull();
      expect(page.livePlayer()?.schemaFor(page.currentCode())).toBeNull();
      page.runCheck();
      const updated = [{ ...params[0], max: 20 }];
      view.http
        .expectOne('/api/simulations/sim-1/check')
        .flush({ ok: true, problems: [], params: updated });
      view.update();
      expect(page.sweepSchema()).toEqual(updated);
    });

    it("locks the files of a published version, and says a public simulation's files are public", async () => {
      const locked = detail({
        isPublic: true,
        versions: [{ ...detail().versions[0], isLocked: true, isPublished: true }],
      });
      const view = render({}, testWorkspace(), locked, null, {});
      lists(view)[0].flush({ files: [], limits: LIMITS });
      await flush(view);
      openFiles(view);

      expect(view.query('upload-files')).toBeNull();
      expect(view.query('files-read-only')!.textContent).toContain('This version is published');
      expect(view.query('files-public')).not.toBeNull();
    });

    it('sends a run that missed a data file to the Files tab, which offers to upload it', async () => {
      const view = render({}, testWorkspace(), detail(), null, {});
      lists(view)[0].flush({ files: [], limits: LIMITS });
      await flush(view);
      view.page.ready();
      await flush(view);
      lists(view)[0].flush({ files: [], limits: LIMITS });
      await flush(view);
      view.page.status('failed', {
        error: { phase: 'load', message: 'FileNotFoundError: …', line: 3, data_file: 'cities.csv' },
      });
      view.update();

      view.query('upload-missing-file')!.click();
      view.update();
      expect(view.component.activeTab()).toBe('files');
      expect(view.query('files-missing')!.textContent).toContain('cities.csv');
      expect(view.query('upload-missing')).not.toBeNull();
    });

    it('has no Files tab when the server has no storage for data files, and runs without them', () => {
      const view = render();
      expect(view.tabs()).not.toContain('Files');
      view.page.ready();
      view.update();
      expect('files' in view.page.last('load')!).toBe(false);
      expect(lists(view)).toEqual([]);
    });
  });

  describe('saving', () => {
    it('sends the parameter schema the player read from exactly the code it saves', () => {
      const view = render();
      view.page.ready();
      view.update();
      view.component.onCodeChange('x = 2\n');
      view.update();
      view.component.toggleRun();
      view.page.info({ params: [{ name: 'speed', kind: 'number', default: 2 }] });
      view.update();

      view.query<HTMLButtonElement>('save')!.click();

      const save = view.http.expectOne('/api/simulations/sim-1/current');
      expect(save.request.body).toEqual({
        sourceCode: 'x = 2\n',
        paramsSchema: [{ name: 'speed', kind: 'number', default: 2 }],
        runtimeVersion: '0.3.0',
      });
    });

    it('sends no schema when the code changed since the player ran it', () => {
      const view = render();
      view.page.ready();
      view.update();
      view.page.info({ params: [{ name: 'n', kind: 'integer', default: 3 }] });
      view.component.onCodeChange('x = 3\n');
      view.update();

      view.component.saveCode();

      expect(view.http.expectOne('/api/simulations/sim-1/current').request.body).toEqual({
        sourceCode: 'x = 3\n',
      });
    });
  });

  describe('versions', () => {
    const published = (overrides: Partial<SimulationDetail> = {}) =>
      detail({
        versions: [
          {
            id: 'v1',
            versionNumber: 1,
            isLocked: true,
            isPublished: true,
            createdAtUtc: '2026-12-01T00:00:00Z',
            lastUpdatedAtUtc: '2026-12-01T00:00:00Z',
            notes: 'First cut.\nBalls bounce.',
            dataFiles: [],
          },
          {
            id: 'v2',
            versionNumber: 2,
            isLocked: false,
            isPublished: false,
            createdAtUtc: '2026-12-02T00:00:00Z',
            lastUpdatedAtUtc: '2026-12-02T00:00:00Z',
            notes: null,
            dataFiles: [],
          },
        ],
        ...overrides,
      });

    it('publishes the selected private checkpoint after reviewing its audience and file names', () => {
      const sim = published();
      sim.versions[0] = { ...sim.versions[0], isPublished: false };
      const view = render({}, testWorkspace(), sim);
      view.component.selectTab('info');
      view.update();
      view.query<HTMLButtonElement>('publish-checkpoint')!.click();
      view.update();
      expect(view.component.checkpoint()?.version.id).toBe('v1');
      view.query<HTMLButtonElement>('confirm')!.click();
      const request = view.http.expectOne('/api/simulations/sim-1/versions/v1/publish');
      expect(request.request.body).toEqual({ expectedPublic: sim.isPublic });
    });

    it('lists the versions newest first, with their notes', () => {
      const view = render({}, testWorkspace(), published());
      view.component.selectTab('info');
      view.update();

      const rows = Array.from(view.query('versions')!.querySelectorAll('li'));
      expect(rows.map((row) => row.querySelector('button')!.textContent!.trim())).toEqual([
        'v2',
        'v1',
      ]);
      expect(rows[1].querySelector('[data-testid="version-notes"]')!.textContent!.trim()).toBe(
        'First cut.\nBalls bounce.'
      );
    });

    it('publishes with notes, after showing the changes since the last published version', async () => {
      const view = render({}, testWorkspace(), published());

      view.query<HTMLButtonElement>('publish')!.click();
      view.update();
      view.http
        .expectOne('/api/simulations/sim-1/versions/v1')
        .flush({ ...published().versions[0], sourceCode: 'import chaox as cx\n' });
      view.update();
      expect(view.query('publish-dialog')!.textContent).toContain('Changes since v1');
      expect(view.query('diff-summary')!.textContent).toContain('1 line added');
      await view.fixture.whenStable();
      const notes = view.query<HTMLTextAreaElement>('publish-notes')!;
      notes.value = 'n is a parameter now.';
      notes.dispatchEvent(new Event('input'));
      view.update();
      view.query<HTMLButtonElement>('confirm-publish')!.click();

      const publish = view.http.expectOne('/api/simulations/sim-1/versions');
      expect(publish.request.method).toBe('POST');
      expect(publish.request.body).toEqual({
        notes: 'n is a parameter now.',
        isPublic: false,
        hideEarlier: false,
        expectedPublic: false,
        expectedFiles: {},
      });
    });

    it("opens an old version's code in the editor, unsaved, to be saved like any edit", () => {
      const view = render({}, testWorkspace(), published());
      const toast = vi.spyOn(TestBed.inject(ToastService), 'success');
      view.component.openVersion('v1');
      view.update();
      view.http
        .expectOne('/api/simulations/sim-1/versions/v1')
        .flush({ ...published().versions[0], sourceCode: 'old = 1\n' });
      view.update();

      view.query<HTMLButtonElement>('open-in-editor')!.click();
      view.update();

      expect(view.query('version-dialog')).toBeNull();
      expect(view.component.currentCode()).toBe('old = 1\n');
      expect(view.component.hasChanges()).toBe(true);
      expect(toast.mock.calls[0][0]).toContain("v1's code is in the editor, unsaved");
      expect(toast.mock.calls[0][0]).toContain("data files stay the draft's");
      view.query<HTMLButtonElement>('save')!.click();
      expect(view.http.expectOne('/api/simulations/sim-1/current').request.body).toEqual({
        sourceCode: 'old = 1\n',
      });
    });

    it('preserves empty buffers and unsaved readme edits when deciding whether to leave', () => {
      const view = render();
      const page = view.component;
      const unsaved = TestBed.inject(UnsavedChanges);
      page.onCodeChange('');
      view.update();
      expect(page.currentCode()).toBe('');
      expect(unsaved.any()).toBe(true);
      expect(view.query<HTMLButtonElement>('save')!.disabled).toBe(true);
      expect(view.query<HTMLButtonElement>('publish')!.disabled).toBe(true);
      page.saveCode();
      view.http.expectNone('/api/simulations/sim-1/current');
      page.onCodeChange(SOURCE);
      expect(unsaved.any()).toBe(false);
      page.readme.editing.set(true);
      page.readme.write('Unsaved notes');
      expect(unsaved.any()).toBe(true);
      page.readme.cancel();
      expect(unsaved.any()).toBe(false);
    });

    it('saves the code and the readme on the way out, and stays when one of them fails', async () => {
      const view = render();
      const page = view.component;
      const unsaved = TestBed.inject(UnsavedChanges);
      const choose = vi.spyOn(TestBed.inject(ConfirmService), 'choose');
      choose.mockResolvedValue('alternative');
      page.onCodeChange('x = 1');
      page.readme.editing.set(true);
      page.readme.write('Notes');

      const leaves = unsaved.confirmLeave();
      await settle();
      expect(choose.mock.calls[0][0].alternativeLabel).toBe('Save and leave');
      view.http
        .expectOne('/api/simulations/sim-1/current')
        .flush(detail({ currentSourceCode: 'x = 1' }));
      await settle();
      view.http
        .expectOne('/api/simulations/sim-1/readme')
        .flush({ detail: 'busy' }, { status: 502, statusText: 'Bad Gateway' });
      expect(await leaves).toBe(false);
      expect(page.localCode()).toBeNull();
      expect(page.readme.text()).toBe('Notes');
    });

    const saves = '/api/simulations/sim-1/current';
    it('goes on with a save when only the files of the draft changed', async () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'one' }));
      view.component.onCodeChange('x = 1');
      const saved = view.component.saveCode();
      refused(view.http.expectOne(saves));
      view.http.expectOne('/api/simulations/sim-1').flush(detail({ draftRevision: 'two' }));
      await answered();

      const again = view.http.expectOne(saves);
      expect(again.request.body).toEqual({ sourceCode: 'x = 1', expectedRevision: 'two' });
      again.flush(null, { headers: { 'X-Chaox-Revision': 'three' } });
      expect(await saved).toBe(true);
      view.update();
      expect(view.component.hasChanges()).toBe(false);
      expect(view.query('save-error')).toBeNull();
      expect(view.query('draft-conflict')).toBeNull();
    });

    it('shows both when other code was saved meanwhile, and saves the one that is kept', async () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'one' }));
      const conflict = async () => {
        const saved = view.component.saveCode();
        refused(view.http.expectOne(saves));
        view.http
          .expectOne('/api/simulations/sim-1')
          .flush(detail({ draftRevision: 'two', currentSourceCode: 'theirs = 1' }));
        expect(await saved).toBe(false);
        view.update();
        expect(view.query('draft-conflict')!.textContent).toContain('theirs = 1');
        expect(view.query('draft-conflict')!.textContent).toContain('mine = 1');
      };
      view.component.onCodeChange('mine = 1');
      await conflict();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      view.update();
      expect(view.query('draft-conflict')).toBeNull();
      expect(view.component.currentCode()).toBe('mine = 1');

      await conflict();
      view.query('keep-mine')!.click();
      await answered();
      const again = view.http.expectOne(saves);
      expect(again.request.body).toEqual({ sourceCode: 'mine = 1', expectedRevision: 'two' });
      again.flush(null, { headers: { 'X-Chaox-Revision': 'three' } });
      view.update();
      expect(view.query('draft-conflict')).toBeNull();
      expect(view.component.hasChanges()).toBe(false);
    });

    it('takes the code that was saved meanwhile', async () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'one' }));
      view.component.onCodeChange('mine = 1');
      void view.component.saveCode();
      refused(view.http.expectOne(saves));
      view.http
        .expectOne('/api/simulations/sim-1')
        .flush(detail({ draftRevision: 'two', currentSourceCode: 'theirs = 1' }));
      await answered();
      view.update();
      view.query('take-theirs')!.click();
      view.update();
      expect(view.component.currentCode()).toBe('theirs = 1');
      expect(view.component.hasChanges()).toBe(false);
      view.http.expectNone(saves);
    });

    it('keeps the error of a save when the newest draft cannot be read', async () => {
      const view = render();
      view.component.onCodeChange('mine = 1');
      const saved = view.component.saveCode();
      refused(view.http.expectOne(saves));
      view.http
        .expectOne('/api/simulations/sim-1')
        .flush(null, { status: 404, statusText: 'Not Found' });
      expect(await saved).toBe(false);
      view.update();
      expect(view.query('save-error')!.textContent).toContain('The draft changed.');
    });

    describe('kept in this browser', () => {
      const kept = () => Object.keys(localStorage).filter((key) => key.includes('simulation.'));
      /** The tab is closed or crashes: nothing is asked and nothing is cleaned up. */
      const crash = () => {
        const copy = { ...localStorage };
        TestBed.resetTestingModule();
        for (const [key, value] of Object.entries(copy)) localStorage.setItem(key, value);
      };
      beforeEach(() => localStorage.clear());
      afterEach(() => localStorage.clear());

      it('offers unsaved code and readme when the editor opens again, until they are saved', async () => {
        let view = render();
        expect(kept()).toEqual([]);
        view.component.onCodeChange('mine = 1');
        view.component.readme.restore('Notes');
        view.update();
        crash();

        view = render();
        expect(view.query('unsaved-copy')!.textContent).toContain("weren't saved");
        expect(view.component.currentCode()).toBe(SOURCE);
        view.query('restore-unsaved')!.click();
        view.update();
        expect(view.query('unsaved-copy')).toBeNull();
        expect(view.component.currentCode()).toBe('mine = 1');
        expect(view.component.readme.text()).toBe('Notes');
        expect(view.component.readme.unsaved()).toBe(true);
        expect(kept()).toHaveLength(1);

        view.component.readme.cancel();
        const saved = view.component.saveCode();
        view.http.expectOne(saves).flush(null);
        await saved;
        view.update();
        expect(kept()).toEqual([]);
      });

      it('forgets them when they are discarded, or left on purpose', () => {
        let view = render();
        view.component.onCodeChange('mine = 1');
        view.update();
        crash();

        view = render();
        view.component.kept.forget();
        view.update();
        expect(view.query('unsaved-copy')).toBeNull();
        expect(kept()).toEqual([]);

        view.component.onCodeChange('mine = 2');
        view.update();
        expect(kept()).toHaveLength(1);
        view.fixture.destroy();
        expect(kept()).toEqual([]);
      });

      it("leaves another tab's copy alone", () => {
        const view = render();
        view.component.onCodeChange('mine = 1');
        view.update();
        crash();
        const other = render();
        other.component.simulationStore.patchCurrent('sim-1', { name: 'New name' });
        other.update();
        other.fixture.destroy();
        expect(kept()).toHaveLength(1);
      });

      it("keeps another tab's newer changes when this editor closes", () => {
        const view = render();
        view.component.onCodeChange('mine = 1');
        view.update();
        const other = TestBed.runInInjectionContext(() => new UnsavedCopy());
        other.keep(detail(), { code: 'other = 2', readme: null, base: SOURCE });
        view.component.simulationStore.patchCurrent('sim-1', { name: 'New name' });
        view.update();
        view.fixture.destroy();
        crash();

        expect(render().component.kept.offer()?.code).toBe('other = 2');
      });

      it('discarding a recovery offer keeps edits made since it was offered', () => {
        let view = render();
        view.component.onCodeChange('old = 1');
        view.update();
        crash();

        view = render();
        view.component.onCodeChange('newer = 2');
        view.update();
        view.component.kept.forget();
        crash();

        expect(render().component.kept.offer()?.code).toBe('newer = 2');
      });

      it('shows both when other code was saved since, before it puts them back', () => {
        let view = render();
        view.component.onCodeChange('mine = 1');
        view.update();
        crash();

        view = render({}, testWorkspace(), detail({ currentSourceCode: 'theirs = 1' }));
        view.query('restore-unsaved')!.click();
        view.update();
        expect(view.query('draft-conflict')!.textContent).toContain('theirs = 1');
        expect(view.component.currentCode()).toBe('theirs = 1');
        view.query('keep-mine')!.click();
        view.update();
        expect(view.component.currentCode()).toBe('mine = 1');
        expect(view.component.hasChanges()).toBe(true);
        view.http.expectNone(saves);
      });

      it('asks nothing when the session ends, and offers them after signing in again', () => {
        const auth = new StubAuthProvider().signIn();
        let view = render({ auth });
        view.component.onCodeChange('mine = 1');
        view.update();
        expect(TestBed.inject(UnsavedChanges).any()).toBe(true);
        void auth.logout();
        expect(TestBed.inject(UnsavedChanges).any()).toBe(false);
        view.fixture.destroy();
        TestBed.resetTestingModule();

        view = render();
        expect(view.query('unsaved-copy')).not.toBeNull();
      });
    });

    it('asks about unsaved work before it deletes, and Undo brings the simulation back', async () => {
      const view = render();
      const page = view.component;
      const unsaved = TestBed.inject(UnsavedChanges);
      const go = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      const choose = vi.spyOn(TestBed.inject(ConfirmService), 'choose');
      const request = { method: 'DELETE', url: '/api/simulations/sim-1' };
      page.onCodeChange('x = 1');
      choose.mockResolvedValueOnce('cancel');
      await page.deleteSimulation();
      view.http.expectNone(request);

      choose.mockResolvedValue('confirm');
      void page.deleteSimulation();
      await settle();
      view.http
        .expectOne(request)
        .flush({ detail: 'busy' }, { status: 500, statusText: 'Internal Server Error' });
      await settle();
      expect(unsaved.any()).toBe(true);
      expect(go).not.toHaveBeenCalled();

      void page.deleteSimulation();
      await settle();
      view.http.expectOne(request).flush(null);
      await settle();
      expect(unsaved.any()).toBe(false);
      expect(go).toHaveBeenLastCalledWith(['/w', 'acme', 'simulations']);

      const toast = TestBed.inject(ToastService).toasts().at(-1)!;
      expect(toast.message).toBe('Balls is deleted.');
      toast.undo!();
      view.http.expectOne({ method: 'POST', url: '/api/simulations/sim-1/restore' }).flush(null);
      await settle();
      expect(go).toHaveBeenLastCalledWith(['/w', 'acme', 'simulations', 'sim-1']);
    });

    it("formats the readme from the keyboard too, and a mouse press doesn't take the focus", async () => {
      const view = render();
      const page = view.component;
      page.selectTab('info');
      page.readme.editing.set(true);
      page.readme.write('a word');
      view.update();
      await view.fixture.whenStable();
      const textarea = view.element.querySelector<HTMLTextAreaElement>('#readme-editor')!;
      textarea.setSelectionRange(2, 6);
      const bold = view.element.querySelector<HTMLButtonElement>('button[aria-label="Bold"]')!;

      const press = new MouseEvent('mousedown', { cancelable: true });
      bold.dispatchEvent(press);
      expect(press.defaultPrevented).toBe(true);
      expect(page.readme.text()).toBe('a word');
      // Enter and Space on a focused button arrive as a click.
      bold.click();
      expect(page.readme.text()).toBe('a **word**');
    });

    it('advances the draft revision on save and keeps the buffer on conflict', () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'before' }));
      const page = view.component;
      page.onCodeChange('x = 1');
      page.saveCode();
      const first = view.http.expectOne('/api/simulations/sim-1/current');
      expect(first.request.body.expectedRevision).toBe('before');
      page.onCodeChange('x = 2');
      first.flush(null, { headers: { 'X-Chaox-Revision': 'after' } });
      page.saveCode();
      const second = view.http.expectOne('/api/simulations/sim-1/current');
      expect(second.request.body).toEqual({ sourceCode: 'x = 2', expectedRevision: 'after' });
      second.flush({ detail: 'Draft changed' }, { status: 409, statusText: 'Conflict' });
      view.update();
      expect(page.currentCode()).toBe('x = 2');
      expect(page.hasChanges()).toBe(true);
      expect(view.query('save-error')!.textContent).toContain('Draft changed');
    });

    it('pins publishing to the reviewed audience, saved code and files, preserving notes on conflict', async () => {
      const file = { name: 'x.csv', size: 1, sha256: 'ab', uploadedAtUtc: '2026-12-11T00:00:00Z' };
      const sim = detail({ isPublic: true, draftRevision: 'draft-1' });
      sim.versions[0].dataFiles = [file];
      const view = render({}, testWorkspace(), sim);
      view.query<HTMLButtonElement>('publish')!.click();
      view.update();
      await view.fixture.whenStable();
      const notes = view.query<HTMLTextAreaElement>('publish-notes')!;
      notes.value = 'My release';
      notes.dispatchEvent(new Event('input'));
      view.update();
      view.query<HTMLButtonElement>('confirm-publish')!.click();
      const publish = view.http.expectOne('/api/simulations/sim-1/versions');
      expect(publish.request.body).toEqual({
        notes: 'My release',
        isPublic: true,
        hideEarlier: false,
        expectedRevision: 'draft-1',
        expectedPublic: true,
        expectedFiles: { 'x.csv': 'ab' },
      });
      publish.flush({ detail: 'Review the latest draft' }, { status: 409, statusText: 'Conflict' });
      view.update();
      expect(view.query('publish-error')!.textContent).toContain('Review the latest draft');
      expect(view.query<HTMLTextAreaElement>('publish-notes')!.value).toBe('My release');

      // The draft changed: the dialog goes on with the newest one.
      view.query<HTMLButtonElement>('confirm-publish')!.click();
      refused(view.http.expectOne('/api/simulations/sim-1/versions'));
      view.http
        .expectOne('/api/simulations/sim-1')
        .flush({ ...sim, draftRevision: 'draft-2', currentSourceCode: 'theirs = 1' });
      await answered();
      view.update();
      expect(view.query('publish-error')!.textContent).toContain('This is the newest one');
      expect(view.query<HTMLTextAreaElement>('publish-notes')!.value).toBe('My release');
      view.query<HTMLButtonElement>('confirm-publish')!.click();
      expect(view.http.expectOne('/api/simulations/sim-1/versions').request.body).toMatchObject({
        notes: 'My release',
        expectedRevision: 'draft-2',
      });
    });

    it('shows where to send people once publishing opened it to everyone', () => {
      const view = render({}, testWorkspace(), published());
      view.query<HTMLButtonElement>('publish')!.click();
      view.update();
      view.http.expectOne('/api/simulations/sim-1/versions/v1').flush({ sourceCode: '' });
      view.query<HTMLButtonElement>('publish-everyone')!.click();
      view.update();
      view.query<HTMLButtonElement>('confirm-publish')!.click();
      const publish = view.http.expectOne('/api/simulations/sim-1/versions');
      expect(publish.request.body).toMatchObject({ isPublic: true, hideEarlier: true });
      publish.flush(null);
      const opened = published({ isPublic: true });
      view.http.expectOne('/api/simulations/sim-1').flush(opened);
      view.update();

      expect(view.query('publish-dialog')).toBeNull();
      view.http.expectOne('/api/simulations/sim-1').flush(opened);
      view.update();
      expect(view.query('share-dialog')!.textContent).toContain('Share “Balls”');
      const copied = (id: string) => view.query<HTMLInputElement>(id)!.value;
      expect(copied('share-address-value')).toMatch(/\/simulations\/sim-1$/);
      expect(copied('share-embed-value')).toContain('/embed/sim-1?version=1');
      expect(view.query('no-picture')).not.toBeNull();
    });

    it('opens it to everyone from the Share dialog with the picture shown there, and removes the picture', async () => {
      const thumbnail = { url: '/api/simulations/sim-1/thumbnail?v=ab', sha256: 'ab' };
      const sim = published({ thumbnail });
      const view = render({}, testWorkspace(), sim);
      view.query<HTMLButtonElement>('share')!.click();
      view.update();
      view.http.expectOne('/api/simulations/sim-1').flush(sim);
      view.update();
      expect(view.query('share-dialog')!.textContent).toContain('Only members of this workspace');
      expect(view.query('share-embed-value')).toBeNull();

      const audience = view.query('share-audience')!.querySelector('select')!;
      audience.value = 'everyone';
      audience.dispatchEvent(new Event('change'));
      const visibility = view.http.expectOne('/api/simulations/sim-1/visibility');
      expect(visibility.request.body).toEqual({ isPublic: true, thumbnail: 'ab' });
      visibility.flush(null);
      view.http.expectOne('/api/simulations/sim-1').flush({ ...sim, isPublic: true });
      view.update();
      expect(view.query('share-embed-value')).not.toBeNull();
      expect(view.component.simulationStore.currentSimulation()?.isPublic).toBe(true);

      vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValue(true);
      view.query<HTMLButtonElement>('remove-picture')!.click();
      await Promise.resolve();
      const remove = view.http.expectOne('/api/simulations/sim-1/thumbnail');
      expect(remove.request.method).toBe('DELETE');
      remove.flush(null);
      view.http
        .expectOne('/api/simulations/sim-1')
        .flush({ ...sim, isPublic: true, thumbnail: null });
      view.update();
      expect(view.query('no-picture')).not.toBeNull();
    });

    it('hides a published version once the person has read what stops working', async () => {
      const view = render({}, testWorkspace(), published({ isPublic: true }));
      const ask = vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValue(true);
      view.component.selectTab('info');
      view.update();
      view.query<HTMLButtonElement>('hide-version')!.click();
      await Promise.resolve();

      expect(ask.mock.calls[0]![0].message).toContain('nobody else can open the simulation');
      const hide = view.http.expectOne('/api/simulations/sim-1/versions/v1/hide');
      expect(hide.request.method).toBe('POST');
      hide.flush(null);
      view.http.expectOne('/api/simulations/sim-1');
    });

    it('distinguishes a saved draft from the published simulation', () => {
      const view = render({}, testWorkspace(), published({ isPublic: true }));

      expect(view.query('save-public-hint')!.textContent!.trim()).toBe(
        'Only this workspace sees the draft. v1 is public.'
      );
      expect(view.query('save')!.getAttribute('aria-describedby')).toBe('save-public-hint');
    });

    it('explains the first release on a simulation with no published version yet', () => {
      const view = render({}, testWorkspace(), detail({ isPublic: true }));

      expect(view.query('save-public-hint')!.textContent!.trim()).toBe(
        'Only this workspace can see the draft until you publish.'
      );
    });

    it('gives no such hint for a private simulation', () => {
      const view = render({}, testWorkspace(), published());
      view.component.onCodeChange('x = 1\n');
      view.update();

      expect(view.query('save-public-hint')).toBeNull();
    });
  });

  describe('server runs', () => {
    it('offers checks and quick and batch runs when the server and the plan have them', () => {
      const view = render();

      expect(view.query('check')).not.toBeNull();
      expect(view.query('server-run-menu')!.getAttribute('aria-disabled')).toBeNull();
      expect(view.tabs()).toContain('Runs');
      expect(view.listRequests()).toHaveLength(1);
    });

    it('starts a quick run of the saved code and lists it when it ends', async () => {
      const view = render();
      view.listRequests()[0].flush([]);

      const starting = view.component.startQuickRun();
      view.update();
      expect(view.query('pending-run')).not.toBeNull();
      const [request] = view.runRequests();
      expect(request.request.body).toEqual({ kind: 'quick' });
      request.flush(run(), { status: 201, statusText: 'Created' });
      await starting;
      view.update();

      expect(view.query('pending-run')).toBeNull();
      const row = view.query('run-item')!;
      expect(row.getAttribute('data-status')).toBe('completed');
      expect(row.textContent).toContain('mean_height');
      expect(row.textContent).toContain('31.51');
    });

    it('counts a run that ends when it was started here, and not one of somebody else', async () => {
      const view = render();
      const count = vi.spyOn(TestBed.inject(BrowserActions), 'count');
      view.listRequests()[0].flush([]);

      const starting = view.component.startQuickRun();
      view
        .runRequests()[0]
        .flush(run({ hasRecording: true }), { status: 201, statusText: 'Created' });
      await starting;
      view.component.onServerRunEnded(run({ id: 'run-of-a-colleague', hasRecording: true }));

      expect(count.mock.calls).toEqual([['execution_completed']]);
    });

    it("sends unsaved code with the run settings and the player's values", async () => {
      const view = render();
      view.page.ready();
      view.update();
      view.component.onCodeChange('x = 4\n');
      view.update();
      view.component.toggleRun();
      view.page.info({
        params: [{ name: 'n', kind: 'integer', default: 3 }],
        values: { n: 8, stale: 1 },
      });
      view.update();
      view.component.livePlayer()!.steps.set(250);
      view.component.livePlayer()!.seed.set(11);

      void view.component.startQuickRun();

      expect(view.runRequests()[0].request.body).toEqual({
        kind: 'quick',
        steps: 250,
        seed: 11,
        params: { n: 8 },
        source: 'x = 4\n',
      });
    });

    it('repeats what changed while the live run went on, from the values it started with', () => {
      const view = render();
      view.page.ready();
      view.update();
      view.page.info({
        params: [{ name: 'rate', kind: 'number', default: 0.5, live: true }],
        values: { rate: 0.5 },
        seed: 77,
      });
      view.page.say({ type: 'changed', loadId: 1, step: 12, params: { rate: 0.7 } });
      view.update();

      void view.component.startQuickRun();

      expect(view.component.liveValues()).toEqual({ rate: 0.7 });
      expect(view.runRequests()[0].request.body).toEqual({
        kind: 'quick',
        seed: 77,
        params: { rate: 0.5 },
        changes: [{ step: 12, params: { rate: 0.7 } }],
      });
    });

    it('starts a batch run with the resources from its form', async () => {
      const view = render();
      view.component.openBatchRun();
      view.update();

      expect(view.element.querySelector('[data-testid="batch-run-dialog"]')).not.toBeNull();

      const starting = view.component.startBatchRun({
        kind: 'batch',
        timeLimitSeconds: 1200,
        cpuMillicores: 2000,
        memoryMb: 4096,
      });
      const [request] = view.runRequests();
      expect(request.request.body).toEqual({
        kind: 'batch',
        timeLimitSeconds: 1200,
        cpuMillicores: 2000,
        memoryMb: 4096,
      });
      request.flush(run({ kind: 'batch', status: 'queued', hasRecording: false }), {
        status: 202,
        statusText: 'Accepted',
      });
      await starting;
      view.update();

      expect(view.component.batchRunOpen()).toBe(false);
      expect(view.query('run-item')!.getAttribute('data-status')).toBe('queued');
      expect(view.query('cancel-run')).not.toBeNull();
    });

    it('hides checks and server runs when the server has none, and never calls them', async () => {
      const view = render({ runs: { onServer: false } });

      expect(view.query('check')).toBeNull();
      expect(view.query('server-run-menu')).toBeNull();
      await view.component.startQuickRun();
      view.component.openBatchRun();
      expect(view.runRequests()).toHaveLength(0);
      expect(view.component.batchRunOpen()).toBe(false);
      // Saved browser runs still have a list.
      expect(view.tabs()).toContain('Runs');
    });

    it("explains when the workspace's plan doesn't include server runs, with its upgrade link", async () => {
      const view = render(
        {},
        testWorkspace({
          entitlements: { tier: 'free', features: ['ai'], limits: {}, included: true },
        })
      );
      const toast = TestBed.inject(ToastService);
      const warning = vi.spyOn(toast, 'warning');

      expect(view.query('server-run-menu')!.getAttribute('aria-disabled')).toBe('true');
      view.query('server-run-menu')!.click();
      await view.component.startQuickRun();

      expect(view.component.serverMenuOpen()).toBe(false);
      expect(view.runRequests()).toHaveLength(0);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('plan'), 6000, [
        { label: 'Upgrade', href: expect.stringContaining('/plans') },
      ]);
      // Checks need no plan feature.
      expect(view.query('check')).not.toBeNull();
    });

    it('says server runs are off on this server when the plan has them but the server does not', () => {
      const view = render({ runs: { onServer: false } });
      expect(view.component.serverRunsMessage).toContain('not available on this server');
    });
  });

  describe('sweeps', () => {
    const sweepLists = (view: ReturnType<typeof render>) =>
      view.http.match((req) => req.url === '/api/simulations/sim-1/sweeps');

    it('has a Sweeps tab when the server runs code, which loads when first opened', () => {
      const view = render();
      expect(view.tabs()).toContain('Sweeps');
      expect(sweepLists(view)).toHaveLength(0);

      view.component.selectTab('sweeps');
      view.update();
      expect(view.element.querySelector('app-sweeps-panel')).not.toBeNull();
      expect(sweepLists(view)).toHaveLength(1);

      // Kept while another tab shows.
      view.component.selectTab('info');
      view.update();
      expect(view.element.querySelector('app-sweeps-panel')).not.toBeNull();
    });

    it('has no Sweeps tab without server runs', () => {
      const view = render({ runs: { onServer: false } });
      expect(view.tabs()).not.toContain('Sweeps');
      view.component.selectTab('sweeps');
      view.update();
      expect(view.element.querySelector('app-sweeps-panel')).toBeNull();
    });

    it("keeps the tab, but won't start a sweep, when the plan has no server runs", () => {
      const view = render(
        {},
        testWorkspace({
          entitlements: { tier: 'free', features: ['ai'], limits: {}, included: true },
        })
      );
      expect(view.tabs()).toContain('Sweeps');
      view.component.selectTab('sweeps');
      view.update();
      expect(view.query('new-sweep')!.getAttribute('aria-disabled')).toBe('true');
    });

    it("sweeps the player's parameters and metrics, with unsaved code as its source", () => {
      const view = render();
      view.page.ready();
      view.update();
      view.component.onCodeChange('x = 4\n');
      view.update();
      view.component.toggleRun();
      view.page.info({
        params: [{ name: 'n', kind: 'integer', default: 3 }],
        values: { n: 8 },
        channels: {
          order: ['flock', 'infected'],
          items: { flock: { kind: 'points' }, infected: { kind: 'metric' } },
        },
      });
      view.update();

      expect(view.component.sweepSchema()).toEqual([{ name: 'n', kind: 'integer', default: 3 }]);
      expect(view.component.liveMetrics()).toEqual(['infected']);
      view.component.selectTab('sweeps');
      view.update();
      sweepLists(view)[0].flush(listPage([]));
      view.query('new-sweep')!.click();
      view.update();
      expect(view.element.querySelector<HTMLInputElement>('#sweep-n-value')).not.toBeNull();
      expect(view.element.querySelector<HTMLInputElement>('#sweep-metric-0')).not.toBeNull();
    });

    it("doesn't run on Ctrl+Enter while a sweep's dialog is open", async () => {
      const view = render();
      view.component.selectTab('sweeps');
      view.update();
      sweepLists(view)[0].flush(
        listPage([
          {
            id: 'sw-1',
            simulationId: 'sim-1',
            simulationVersionId: 'v1',
            workspaceId: 'ws-1',
            createdByUserId: 'u1',
            origin: 'web',
            status: 'completed',
            codeSha256: 'abc',
            spec: { axes: { n: [1, 2] }, mode: 'grid', seeds: 1 },
            total: 2,
            done: 2,
            failed: 0,
            createdAtUtc: '2026-11-05T10:00:00Z',
            startedAtUtc: null,
            completedAtUtc: null,
          },
        ])
      );
      await answered();
      view.update();
      view.query('delete-sweep')!.click();
      view.update();
      const toggle = vi.spyOn(view.component, 'toggleRun');

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }));
      expect(toggle).not.toHaveBeenCalled();
    });

    it("opens the draft's comments when a notification asks for them, but not those of a sweep", () => {
      const draft = render({}, testWorkspace(), detail(), { comments: '1' });
      expect(draft.component.activeTab()).toBe('comments');
      draft.http.expectOne('/api/simulations/sim-1/comments');
      TestBed.resetTestingModule();
      const sweep = render({}, testWorkspace(), detail(), { sweep: 'sw-9', comments: '1' });
      expect(sweep.component.activeTab()).toBe('sweeps');
      sweep.http.expectNone('/api/simulations/sim-1/comments');
    });

    it('opens the Sweeps tab and the sweep a link names (?sweep=)', () => {
      const view = render({}, testWorkspace(), detail(), { sweep: 'sw-9' });
      expect(view.component.activeTab()).toBe('sweeps');
      view.http.expectOne('/api/sweeps/sw-9');
      expect(view.element.querySelector('app-sweep-detail')).not.toBeNull();
    });

    it("doesn't know the parameters of unsaved code that hasn't run", () => {
      const view = render({}, testWorkspace(), detail({ currentParamsSchema: [] }));
      expect(view.component.sweepSchema()).toEqual([]);
      view.component.onCodeChange('x = 4\n');
      view.update();
      expect(view.component.sweepSchema()).toBeNull();
    });
  });

  describe('saved runs', () => {
    it('offers Save run when the server stores recordings', () => {
      const view = render();
      expect(view.query('save-run')).not.toBeNull();
    });

    it('hides Save run without storage', () => {
      const view = render({ runs: { saved: false } });
      expect(view.query('save-run')).toBeNull();
    });

    it('has no runs at all without server runs or storage', () => {
      const view = render({ runs: { onServer: false, saved: false } });

      expect(view.tabs()).not.toContain('Runs');
      expect(view.listRequests()).toHaveLength(0);
    });
  });

  describe('checks', () => {
    it('checks the saved code on the server, shows its problems and keeps the schema it found', () => {
      const view = render();

      view.query<HTMLButtonElement>('check')!.click();
      const check = view.http.expectOne('/api/simulations/sim-1/check');
      expect(check.request.body).toEqual({});
      check.flush({
        ok: false,
        problems: [
          {
            severity: 'error',
            message: "NameError: name 'np' is not defined",
            line: 2,
            phase: 'setup',
          },
        ],
        params: [{ name: 'n', kind: 'integer', default: 3 }],
        chaox: '0.3.0',
      });
      view.update();

      expect(view.query('check-results')!.textContent).toContain('Check failed');
      expect(view.query('check-problem')!.textContent).toContain('Line 2');
      expect(view.component.markers()).toEqual([
        { line: 2, severity: 'error', message: "NameError: name 'np' is not defined" },
      ]);
      view.component.activeTab.set('info');
      view.update();
      expect(view.query('saved-params')!.textContent?.trim()).toBe('n');
    });

    it('guards saved code and files against edits in another tab and reports conflicts', async () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'seen' }), null, {});
      const { file } = await dataFile('bounds.csv', '10');
      view.http.expectOne('/api/simulations/sim-1/data').flush({ files: [file] });
      await settle();
      view.update();
      view.component.runCheck();
      const check = view.http.expectOne('/api/simulations/sim-1/check');
      expect(check.request.body).toEqual({
        expectedRevision: 'seen',
        expectedFiles: { 'bounds.csv': file.sha256 },
      });
      check.flush(
        { code: 'draft-conflict', detail: 'The draft changed while you were editing.' },
        { status: 409, statusText: 'Conflict' }
      );
      view.update();
      expect(view.query('check-results')!.textContent).toContain('The draft changed');
      expect(view.query('check-results')!.textContent).not.toContain('Check passed');
      expect(view.component.checkResult()).toBeNull();
      expect(view.component.sweepSchema()).toBeNull();
      expect(view.component.checking()).toBe(false);
      expect(view.component.currentCode()).toBe(SOURCE);

      // Nothing is unsaved here, so the newest draft takes its place and can be checked.
      view.http
        .expectOne('/api/simulations/sim-1')
        .flush(detail({ draftRevision: 'newer', currentSourceCode: 'theirs = 1' }));
      await settle();
      view.http.expectOne('/api/simulations/sim-1/data').flush({ files: [] });
      await settle();
      view.update();
      expect(view.component.currentCode()).toBe('theirs = 1');
      expect(view.query('check-results')).toBeNull();
      view.component.runCheck();
      expect(view.http.expectOne('/api/simulations/sim-1/check').request.body).toEqual({
        expectedRevision: 'newer',
        expectedFiles: {},
      });
    });

    it('guards even an empty file list when checking unsaved code independently of the saved source', async () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'seen' }), null, {});
      view.component.runCheck();
      view.http.expectNone('/api/simulations/sim-1/check');
      view.http.expectOne('/api/simulations/sim-1/data').flush({ files: [] });
      await settle();
      view.component.onCodeChange('x = 2');
      view.component.runCheck();
      const check = view.http.expectOne('/api/simulations/sim-1/check');
      expect(check.request.body).toEqual({ source: 'x = 2', expectedFiles: {} });
      check.flush({ ok: true, problems: [], params: [] });
      view.update();
      expect(view.query('check-results')!.textContent).toContain('Check passed');
      expect(view.component.simulationStore.currentSimulation()?.currentParamsSchema).toBeNull();
    });

    it('drops a late check after saving different code and leaves the new schema alone', () => {
      const view = render({}, testWorkspace(), detail({ draftRevision: 'one' }));
      const page = view.component;
      page.runCheck();
      const check = view.http.expectOne('/api/simulations/sim-1/check');
      page.onCodeChange('x = 2');
      page.saveCode();
      view.http.expectOne('/api/simulations/sim-1/current').flush(null, {
        headers: { 'X-Chaox-Revision': 'two' },
      });
      check.flush({
        ok: true,
        problems: [],
        params: [{ name: 'n', kind: 'integer', default: 3 }],
        chaox: '0.3.0',
      });
      view.update();
      expect(page.checking()).toBe(false);
      expect(page.simulationStore.currentSimulation()?.currentParamsSchema).toBeNull();
      expect(view.query('check-results')).toBeNull();
    });

    it('removes obsolete diagnostics once the checked code changes', () => {
      const view = render();
      const page = view.component;
      page.runCheck();
      view.http.expectOne('/api/simulations/sim-1/check').flush({
        ok: false,
        problems: [{ severity: 'error', line: 1, message: 'Old issue' }],
      });
      view.update();
      expect(page.markers()).toHaveLength(1);
      page.onCodeChange('x = 2');
      view.update();
      expect(page.markers()).toEqual([]);
      expect(view.query('check-results')).toBeNull();
    });

    it('offers to upload a data file the check found missing, in the Files tab', async () => {
      const view = render({}, testWorkspace(), detail(), null, {});
      view.http
        .match((r) => r.url === '/api/simulations/sim-1/data')[0]
        .flush({
          files: [],
          limits: { maxFileBytes: 10, maxFiles: 2, maxTotalBytes: 20 },
        });
      await new Promise((resolve) => setTimeout(resolve, 5));
      view.update();

      view.component.runCheck();
      view.http.expectOne('/api/simulations/sim-1/check').flush({
        ok: true,
        problems: [
          {
            severity: 'warning',
            message: "sim.py reads data file 'cities.csv', which this simulation doesn't have",
            line: 4,
            phase: 'load',
            data_file: 'cities.csv',
          },
        ],
      });
      view.update();

      view.query('check-missing-file')!.click();
      view.update();
      expect(view.component.activeTab()).toBe('files');
      expect(view.query('files-missing')!.textContent).toContain('cities.csv');
    });

    it('checks unsaved code as source, and shows why a check could not run', () => {
      const view = render();
      view.component.onCodeChange('x = 5\n');

      view.component.runCheck();
      const check = view.http.expectOne('/api/simulations/sim-1/check');
      expect(check.request.body).toEqual({ source: 'x = 5\n' });
      check.flush(
        {
          title: 'Service Unavailable',
          status: 503,
          detail: 'The cloudrunner is running as many checks as it allows.',
          code: 'ChecksBusy',
        },
        { status: 503, statusText: 'Service Unavailable' }
      );
      view.update();

      expect(view.query('check-results')!.textContent).toContain('as many checks as it allows');
    });

    it('shows the check on the Player tab only, and goes there for a new check', () => {
      const view = render();
      view.component.selectTab('sweeps');
      view.update();

      view.component.runCheck();
      expect(view.component.activeTab()).toBe('player');
      view.http.expectOne('/api/simulations/sim-1/check').flush({ ok: true, problems: [] });
      view.update();
      expect(view.query('check-results')!.textContent).toContain('Check passed');

      // Not pinned over the other tabs; still there on the way back, until dismissed.
      for (const tab of ['runs', 'sweeps', 'files', 'info'] as const) {
        view.component.selectTab(tab);
        view.update();
        expect(view.query('check-results'), tab).toBeNull();
      }
      view.component.selectTab('player');
      view.update();
      expect(view.query('check-results')).not.toBeNull();
    });
  });

  describe('a file on GitHub', () => {
    const LINK = 'https://github.com/ada/models/blob/main/balls.py';

    it('is part of the details, and only a link to a Python file is saved', async () => {
      const view = render();
      view.component.openEditInfoModal();
      view.component.editInfoGitHub.set('https://github.com/ada/models');
      view.update();
      await view.component.saveSimulationInfo();
      view.http.expectNone('/api/simulations/sim-1/info');

      view.component.editInfoGitHub.set(' https://github.com/ada/models/blob/main/balls.py#L3 ');
      const saved = view.component.saveSimulationInfo();
      const request = view.http.expectOne('/api/simulations/sim-1/info');
      expect(request.request.body).toEqual({ name: 'Balls', gitHubUrl: LINK });
      request.flush({});
      await saved;
      view.component.selectTab('info');
      view.update();

      expect(view.query('from-github')!.textContent).toContain('balls.py in ada/models');
    });

    it('gives the editor its latest code, unsaved', () => {
      const view = render({}, testWorkspace(), detail({ gitHubUrl: LINK }));
      view.component.selectTab('info');
      view.update();

      view.fixture.debugElement
        .query(By.directive(GitHubSourceComponent))
        .triggerEventHandler('latest', 'x = 5\n');
      view.update();

      expect(view.component.currentCode()).toBe('x = 5\n');
      expect(TestBed.inject(UnsavedChanges).any()).toBe(true);
    });
  });

  describe('roles', () => {
    it('sends a Viewer to the read-only page', () => {
      const view = render({}, testWorkspace({ role: 'Viewer' }), null);
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

      view.http
        .expectOne('/api/simulations/sim-1')
        .flush(detail({ role: 'Viewer', canEdit: false }));
      view.update();

      expect(navigate).toHaveBeenCalledWith(['/simulations', 'sim-1'], {
        queryParamsHandling: 'preserve',
        replaceUrl: true,
      });
    });
  });
});
