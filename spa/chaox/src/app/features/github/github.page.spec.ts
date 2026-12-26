import { TestBed } from '@angular/core/testing';
import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { fakePlayerPages } from '@/player/player.testing';
import { stubGitHub } from './github.testing';

const PATH = '/github/ada/models/blob/main/sims/flock.py';
const LINK = 'https://github.com/ada/models/blob/main/sims/flock.py';
const CODE = '"""Flock\n\nBirds turn together.\n"""\nBIRDS = cx.data("birds.csv")\n';
const FILES = {
  'ada/models/main/sims/flock.py': CODE,
  'ada/models/main/sims/data/birds.csv': 'x\n1\n',
};

/** The requests for `url`, once there are some. */
function requested(http: HttpTestingController, url: string): TestRequest[] | null {
  const requests = http.match(url);
  return requests.length > 0 ? requests : null;
}

async function open(path = PATH, auth = new StubAuthProvider().signIn()) {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        {
          path: 'github',
          children: [
            { path: '**', loadComponent: () => import('./github.page').then((m) => m.GitHubPage) },
          ],
        },
        { path: '**', children: [] },
      ]),
      provideTestChaox({ auth, workspaces: [testWorkspace()] }),
    ],
  });
  const harness = await RouterTestingHarness.create(path);
  const element = harness.routeNativeElement as HTMLElement;
  /** Lets the page go on until `result` is there: reading files takes the browser more than a tick. */
  const settled = <T>(result: () => T) =>
    vi.waitFor(async () => {
      await answered();
      harness.detectChanges();
      const found = result();
      expect(found).toBeTruthy();
      return found as NonNullable<T>;
    });
  const q = <T extends HTMLElement>(id: string) =>
    element.querySelector<T>(`[data-testid="${id}"]`);
  return { harness, element, settled, q, http: TestBed.inject(HttpTestingController) };
}

describe('GitHubPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks a visitor to sign in before it gets anything from GitHub', async () => {
    const requests = stubGitHub(FILES);
    const auth = new StubAuthProvider();
    const login = vi.spyOn(auth, 'login');
    const { element, q, settled } = await open(PATH, auth);

    const page = await settled(() => q('github-signed-out'));
    expect(page.textContent).toContain('ada/models');
    expect(page.textContent).toContain("hasn't checked its code");
    page.querySelector('button')!.click();

    expect(login.mock.calls[0][0]).toBe(PATH);
    expect(requests).toEqual([]);
    expect(fakePlayerPages(element)).toEqual([]);
  });

  it('shows the code and runs it, with its data files, once Run is pressed', async () => {
    stubGitHub(FILES);
    const { element, q, settled } = await open();
    const run = await settled(() => q('run'));
    expect(document.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe('noindex');

    expect(element.querySelector('h1')?.textContent).toBe('Flock');
    expect(q('shared-kind')?.textContent).toContain('From ada/models on GitHub');
    expect(fakePlayerPages(element)).toEqual([]);
    run.click();
    const page = await settled(() => fakePlayerPages(element)[0]);
    page.ready();

    const load = await settled(
      () => page.last('load') as unknown as { source: string; files: object } | undefined
    );
    expect(load.source).toBe(CODE);
    expect(Object.keys(load.files)).toEqual(['birds.csv']);
  });

  it('saves a private copy that keeps the link', async () => {
    stubGitHub(FILES);
    const { q, http, settled } = await open();

    (await settled(() => q('save-copy'))).click();
    const [create] = await settled(() => requested(http, '/api/workspaces/acme/simulations'));
    expect(create.request.body).toEqual({
      name: 'Flock',
      description: 'Birds turn together.',
      sourceCode: CODE,
      gitHubUrl: LINK,
      isPublic: false,
    });
    create.flush({ id: 'sim-9' });
    const [file] = await settled(() => requested(http, '/api/simulations/sim-9/data/birds.csv'));
    expect((file.request.body as File).size).toBe(4);
    file.flush({ name: 'birds.csv', size: 4, sha256: 'aa', uploadedAtUtc: '2026-12-22T10:00:00Z' });

    const router = TestBed.inject(Router);
    await settled(() => router.url === '/w/acme/simulations/sim-9');
  });

  it('says when GitHub has no such file, and when the address is not a Python file', async () => {
    stubGitHub({});
    const { q, harness, settled } = await open();
    expect((await settled(() => q('github-error'))).textContent).toContain(
      'GitHub shows no flock.py'
    );

    await harness.navigateByUrl('/github/ada/models');
    await settled(() =>
      harness.routeNativeElement?.textContent?.includes("isn't a Python file's on GitHub")
    );
  });
});
