import { TestBed } from '@angular/core/testing';
import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import type { Run, SharedItem, SimulationDetail } from '@/api/types';
import { ApiService } from '@/core/services/api.service';
import { answered, provideTestChaox } from '@/core/testing';
import { fakePlayerPages } from '@/player/player.testing';
import { comment } from '@/features/comments/comments.testing';
import { sharedRoutes } from './shared.routes';

// jsdom can't scroll.
Element.prototype.scrollIntoView ??= () => undefined;

const HEADER = 'X-Chaox-Link';
const simulation = { id: 'sim-1', name: 'Orbits' };
const bytes = (text: string) => Uint8Array.from(new TextEncoder().encode(text)).buffer;

const draft: SimulationDetail = {
  ...simulation,
  workspaceId: 'ws-1',
  workspaceSlug: null,
  role: null,
  canEdit: false,
  createdByUserId: 'u1',
  createdAtUtc: '2026-12-22T10:00:00Z',
  isPublic: false,
  thumbnail: null,
  currentSourceCode: 'def step(sim, dt): pass',
  readme: '# How to read it',
  versions: [],
};

const run: Run = {
  id: 'run-1',
  simulationId: 'sim-1',
  simulationVersionId: null,
  sweepId: null,
  workspaceId: 'ws-1',
  createdByUserId: 'u1',
  kind: 'quick',
  origin: 'web',
  status: 'completed',
  name: 'Two moons',
  codeSha256: 'c0de',
  params: {},
  seed: 5,
  steps: 100,
  dt: 0.1,
  recordEvery: 1,
  resources: null,
  stepsCompleted: 100,
  summary: null,
  error: null,
  runtimeVersion: '0.20.0',
  hasRecording: true,
  createdAtUtc: '2026-12-22T10:00:00Z',
  startedAtUtc: null,
  completedAtUtc: null,
  durationSeconds: 4,
  expiresAtUtc: null,
};

/** The page at `/shared#<key>`, for a visitor without an account unless the test signs someone in. */
async function open(key: string, auth = new StubAuthProvider(), query = '') {
  TestBed.configureTestingModule({
    providers: [
      provideTestChaox({ auth, workspaces: null }),
      provideRouter([{ path: 'shared', children: sharedRoutes }]),
    ],
  });
  const harness = await RouterTestingHarness.create(`/shared${query}${key && `#${key}`}`);
  const http = TestBed.inject(HttpTestingController);
  const element = harness.routeNativeElement!;
  const settle = async () => {
    await answered();
    harness.detectChanges();
  };
  /** Answers the one request for `url`, which has to carry the link. */
  const answer = async (url: string, body: Parameters<TestRequest['flush']>[0]) => {
    const request = http.expectOne((r) => r.url === url);
    expect(request.request.headers.get(HEADER)).toBe(key);
    request.flush(body);
    await settle();
  };
  const item = (what: Partial<SharedItem>): SharedItem => ({
    kind: 'draft',
    simulation,
    runId: null,
    sweepId: null,
    class: null,
    ...what,
  });
  const tab = async (label: string) => {
    Array.from(element.querySelectorAll<HTMLElement>('[role="tab"]'))
      .find((t) => t.textContent?.trim() === label)!
      .click();
    await settle();
  };
  return { harness, http, element, settle, answer, item, tab };
}

describe('SharedPage', () => {
  it('runs a draft, with its code, files and readme', async () => {
    const { element, answer, item, tab, settle } = await open('abc.sig');
    await answer('/api/shared', item({}));
    await answer('/api/simulations/sim-1', draft);
    await answer('/api/simulations/sim-1/data', {
      files: [{ name: 'stars.csv', size: 3, sha256: 'aa', uploadedAtUtc: draft.createdAtUtc }],
    });

    expect(element.querySelector('h1')?.textContent).toBe('Orbits');
    expect(document.title).toContain('Orbits');
    expect(fakePlayerPages(element)).toHaveLength(1);
    expect(
      Array.from(element.querySelectorAll('[role="tab"]'), (t) => t.textContent?.trim())
    ).toEqual(['Player', 'Code', 'Files', 'About', 'Comments']);
    await tab('About');
    await settle();
    expect(element.querySelector('app-markdown')?.textContent).toContain('How to read it');
    // Nothing that needs the workspace.
    expect(element.querySelector('[data-testid="fork"], [data-testid="save-run"]')).toBeNull();
    await tab('Comments');
    await answer('/api/simulations/sim-1/comments', { items: [], nextCursor: null });
    expect(element.querySelector('app-comments')?.textContent).toContain('Sign in to comment');
  });

  it('shows what was changed in a copy from a class', async () => {
    const { element, http, answer, item, tab } = await open(
      'abc.sig',
      new StubAuthProvider().signIn()
    );
    const from = { name: 'Physics 101', simulationId: 'original', versionId: 'v2' };
    await answer('/api/shared', item({ class: from }));
    await answer('/api/simulations/sim-1', draft);
    expect(element.querySelector('[data-testid="shared-kind"]')?.textContent).toContain(
      'A copy from the class Physics 101'
    );
    await tab('Changes');
    await answer('/api/simulations/original/versions/v2', {
      sourceCode: 'def step(sim, dt): ...',
      dataFiles: [],
    });
    expect(element.querySelector('[data-testid="diff-summary"]')?.textContent).toContain(
      '1 line added'
    );
    await tab('Comments');
    http.match((r) => r.url.endsWith('/comments'));
    expect(element.querySelector('app-comments')?.textContent).toContain(
      'the people behind the class Physics 101'
    );
  });

  it("opens a draft on its comments from a notification, and doesn't run it", async () => {
    const { harness, element, answer, item } = await open('abc.sig', undefined, '?comments=1');
    await answer('/api/shared', item({}));
    await answer('/api/simulations/sim-1', draft);
    await answer('/api/simulations/sim-1/comments', { items: [], nextCursor: null });
    expect(document.activeElement?.textContent?.trim()).toBe('Comments');
    await harness.fixture.whenStable();
    expect(TestBed.inject(Router).url).toBe('/shared#abc.sig');
    expect(fakePlayerPages(element)).toHaveLength(0);
  });

  it('replays a run and shows the code it ran', async () => {
    const { element, answer, item, tab, settle } = await open('abc.sig');
    await answer('/api/shared', item({ kind: 'run', runId: 'run-1' }));
    await answer('/api/runs/run-1', run);
    expect(element.querySelector('[data-testid="shared-kind"]')?.textContent).toContain(
      'Two moons'
    );
    const [page] = fakePlayerPages(element);
    page.ready();
    await settle();
    await answer('/api/runs/run-1/files/run.json', bytes('{"format":"chaox-run/1"}'));
    expect(page.last('recording')).toBeDefined();
    page.say({ type: 'status', status: 'paused', step: 40, t: 4 });
    await answer('/api/runs/run-1/comments', {
      items: [comment({ text: 'Too fast here', step: 12 })],
      nextCursor: null,
    });
    expect(element.querySelector('app-comment-row')?.textContent).toContain('Too fast here');
    element.querySelector<HTMLButtonElement>('[data-testid="comment-step"]')!.click();
    expect(page.last('control')).toMatchObject({ action: 'seek', step: 12 });

    await tab('Code');
    await answer('/api/runs/run-1/files/sim.py', 'print("moons")');
    expect(element.querySelector('app-code-editor')).not.toBeNull();
  });

  it('can be reported, with the link that shows it', async () => {
    const { element, http, answer, item, settle } = await open(
      'abc.sig',
      new StubAuthProvider().signIn()
    );
    await answer('/api/shared', item({ kind: 'run', runId: 'run-1' }));
    await answer('/api/runs/run-1', { ...run, status: 'running', hasRecording: false });

    element.querySelector<HTMLButtonElement>('[data-testid="report"]')!.click();
    await settle();
    element.querySelector<HTMLInputElement>('app-report-dialog input[value="spam"]')!.click();
    element.querySelector<HTMLButtonElement>('app-report-dialog button[type="submit"]')!.click();
    const { request } = http.expectOne('/api/reports');
    expect(request.headers.get(HEADER)).toBe('abc.sig');
    expect(request.body).toMatchObject({ kind: 'simulation', id: 'sim-1', category: 'spam' });
  });

  it('says what became of a run without a recording', async () => {
    const { element, answer, item } = await open('abc.sig');
    await answer('/api/shared', item({ kind: 'run', runId: 'run-1' }));
    await answer('/api/runs/run-1', { ...run, status: 'running', hasRecording: false });
    expect(element.querySelector('[data-testid="shared-empty"]')?.textContent).toContain(
      'Reload the page when the run is done'
    );
    expect(element.querySelector('[role="tab"]')).toBeNull();
  });

  it('shows a sweep without the links that only members can open', async () => {
    const { element, http, answer, item } = await open('abc.sig');
    await answer('/api/shared', item({ kind: 'sweep', sweepId: 'sweep-1' }));
    const request = http.expectOne('/api/sweeps/sweep-1');
    expect(request.request.headers.get(HEADER)).toBe('abc.sig');
    expect(element.querySelector('[data-testid="copy-sweep-link"]')).toBeNull();
  });

  it('says that a link was switched off, and tries again after another failure', async () => {
    const auth = new StubAuthProvider();
    const { element, http, settle } = await open('abc.sig', auth);
    http
      .expectOne('/api/shared')
      .flush({ title: 'Too many requests' }, { status: 429, statusText: 'Too Many Requests' });
    await settle();
    element.querySelector<HTMLButtonElement>('[data-testid="shared-missing"] button')!.click();
    await settle();
    http.expectOne('/api/shared').flush({}, { status: 404, statusText: 'Not Found' });
    await settle();
    expect(element.querySelector('h1')?.textContent).toBe("This link doesn't work");
    expect(element.querySelector('a[href="/settings/comments"]')).toBeNull();

    // A link to a copy from a class says the same to someone who isn't signed in.
    const login = vi.spyOn(auth, 'login');
    element.querySelector<HTMLButtonElement>('[data-testid="shared-missing"] button')!.click();
    expect(login).toHaveBeenCalledWith('/shared#abc.sig');
  });

  it('leads someone whose link was switched off to their own comments', async () => {
    const { element, http, settle } = await open('abc.sig', new StubAuthProvider().signIn());
    http.expectOne('/api/shared').flush({}, { status: 404, statusText: 'Not Found' });
    await settle();
    expect(element.querySelector('a[href="/settings/comments"]')).not.toBeNull();
  });

  it('opens the next link in the same tab, and sends none from the rest of the app', async () => {
    const { harness, http, settle } = await open('one.sig');
    http.expectOne('/api/shared').flush({}, { status: 404, statusText: 'Not Found' });
    await settle();
    await harness.navigateByUrl('/shared#two.sig');
    await settle();
    expect(http.expectOne('/api/shared').request.headers.get(HEADER)).toBe('two.sig');

    TestBed.inject(ApiService).getRun('run-1').subscribe();
    expect(http.expectOne('/api/runs/run-1').request.headers.has(HEADER)).toBe(false);
  });
});
