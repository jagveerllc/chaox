import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ToastService } from '@jagveerllc/platform/ui';
import type { DataFile } from '@/api/types';
import { answered, provideTestChaox } from '@/core/testing';
import { dataFile } from '@/features/data-files/data-files.testing';
import { DataFilesStore } from '@/features/data-files/data-files.store';
import { GitHubSourceComponent } from './github-source.component';
import { stubGitHub } from './github.testing';

const CODE = 'BIRDS = cx.data("birds.csv")\n';
const birds = (content: string) => ({
  'ada/models/main/flock.py': CODE,
  'ada/models/main/data/birds.csv': content,
});

/** The component of a draft that has `code` in its editor and `files` on the server. */
async function render(code: string | null, files: DataFile[] = []) {
  TestBed.configureTestingModule({
    imports: [GitHubSourceComponent],
    providers: [provideTestChaox(), DataFilesStore],
  });
  const store = TestBed.inject(DataFilesStore);
  const http = TestBed.inject(HttpTestingController);
  store.bind('sim-1', null);
  http.expectOne('/api/simulations/sim-1/data').flush({ files });
  const fixture = TestBed.createComponent(GitHubSourceComponent);
  fixture.componentRef.setInput('url', 'https://github.com/ada/models/blob/main/flock.py');
  fixture.componentRef.setInput('code', code);
  const latest: string[] = [];
  fixture.componentInstance.latest.subscribe((value) => latest.push(value));
  const element = fixture.nativeElement as HTMLElement;
  const q = (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  /** Lets it go on until `result` is there: reading and hashing files takes the browser more than a tick. */
  const settled = <T>(result: () => T) =>
    vi.waitFor(async () => {
      await answered();
      fixture.detectChanges();
      const found = result();
      expect(found).toBeTruthy();
      return found as NonNullable<T>;
    });
  /** Answers the next request for `url`. */
  const answer = (url: string, body: object) =>
    settled(() => {
      const [request] = http.match(url);
      request?.flush(body);
      return request;
    });
  await settled(() => q('from-github'));
  const check = async () => {
    q('github-latest')!.click();
    await answer('/api/simulations/sim-1/data', { files });
  };
  const saved = (file: DataFile) => answer('/api/simulations/sim-1/data/birds.csv', file);
  const success = vi.spyOn(TestBed.inject(ToastService), 'success');
  return { q, check, saved, settled, latest, store, http, success };
}

describe('GitHubSourceComponent', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('links to the file, and only editors can update from it', async () => {
    const { q } = await render(null);

    expect(q('from-github')?.getAttribute('href')).toBe(
      'https://github.com/ada/models/blob/main/flock.py'
    );
    expect(q('from-github')?.textContent).toContain('flock.py in ada/models');
    expect(q('github-latest')).toBeNull();
  });

  it('says when the draft has the latest version', async () => {
    const { file } = await dataFile('birds.csv', 'x\n1\n');
    stubGitHub(birds('x\n1\n'));
    const { check, settled, latest, success, http } = await render(CODE, [file]);

    await check();
    await settled(() => success.mock.calls.length);

    expect(success).toHaveBeenCalledWith('This is the latest version.');
    expect(latest).toEqual([]);
    http.verify();
  });

  it('hands over new code, and adds a data file the draft lacks', async () => {
    const { file } = await dataFile('birds.csv', 'x\n1\n');
    stubGitHub(birds('x\n1\n'));
    const { check, saved, settled, latest, store } = await render('OLD = 1\n');

    await check();
    await saved(file);
    await settled(() => latest.length);

    expect(latest).toEqual([CODE]);
    expect(store.files()).toEqual([file]);
  });

  it('asks before it replaces a data file', async () => {
    const { file: old } = await dataFile('birds.csv', 'x\n1\n');
    const { file: next } = await dataFile('birds.csv', 'x\n2\n');
    stubGitHub(birds('x\n2\n'));
    const { check, saved, settled, latest, store, http } = await render('OLD = 1\n', [old]);

    await check();
    const dialog = await settled(() => document.querySelector('[role="alertdialog"]'));
    expect(dialog.textContent).toContain('Replace birds.csv?');
    http.expectNone('/api/simulations/sim-1/data/birds.csv');
    dialog.querySelector<HTMLElement>('[data-testid="confirm"]')!.click();
    await saved(next);
    await settled(() => latest.length);

    expect(store.files()).toEqual([next]);
    expect(latest).toEqual([CODE]);
  });
});
