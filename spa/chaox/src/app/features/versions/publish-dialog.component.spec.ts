import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { SimulationDetail, SimulationVersion } from '@/api/types';
import { PublishDialogComponent, type PublishChoice } from './publish-dialog.component';
import { version } from './versions.testing';

const PICTURE = { url: '/api/simulations/sim-1/thumbnail?v=ab', sha256: 'ab'.repeat(32) };

function render(versions: SimulationVersion[], overrides: Partial<SimulationDetail> = {}) {
  TestBed.configureTestingModule({
    imports: [PublishDialogComponent],
    providers: [provideTestChaox()],
  });
  const fixture = TestBed.createComponent(PublishDialogComponent);
  fixture.componentRef.setInput('simulation', {
    id: 'sim-1',
    isPublic: false,
    thumbnail: null,
    currentSourceCode: 'a = 1\nb = 3\n',
    versions,
    ...overrides,
  });
  const confirmed: PublishChoice[] = [];
  let cancelled = 0;
  fixture.componentInstance.confirmed.subscribe((choice) => confirmed.push(choice));
  fixture.componentInstance.cancelled.subscribe(() => cancelled++);
  const update = () => {
    TestBed.tick();
    fixture.detectChanges();
  };
  update();
  const element = fixture.nativeElement as HTMLElement;
  const query = (testId: string) => element.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  return {
    fixture,
    element,
    update,
    query,
    confirmed,
    cancelled: () => cancelled,
    http: TestBed.inject(HttpTestingController),
  };
}

describe('PublishDialogComponent', () => {
  it('shows the changes since the latest published version, and publishes with the notes', async () => {
    const view = render([
      version(1),
      version(2, { dataFiles: [] }),
      version(3, {
        isLocked: false,
        dataFiles: [{ name: 'x.csv', size: 1, sha256: 'b', uploadedAtUtc: '2026-12-03T00:00:00Z' }],
      }),
    ]);

    expect(view.element.textContent).toContain('Publish v3?');
    expect(view.query('publish-workspace')!.getAttribute('aria-checked')).toBe('true');
    expect(view.query('publish-audience-hint')!.textContent).toContain('Only members');
    expect(view.query('publish-file')!.textContent).toContain('x.csv');
    expect(view.element.textContent).toContain('Changes since v2');
    view.http
      .expectOne('/api/simulations/sim-1/versions/v2')
      .flush({ ...version(2), dataFiles: [], sourceCode: 'a = 1\nb = 2\n' });
    view.update();
    expect(view.query('diff-summary')!.textContent).toContain('1 line added');
    expect(view.query('publish-file-changes')!.textContent!.trim()).toBe(
      'Data files: x.csv added.'
    );

    await view.fixture.whenStable();
    const notes = view.query('publish-notes') as HTMLTextAreaElement;
    expect(notes.getAttribute('maxlength')).toBe('2000');
    notes.value = '  b is 3 now.  ';
    notes.dispatchEvent(new Event('input'));
    view.update();
    view.query('confirm-publish')!.click();

    expect(view.confirmed).toEqual([
      { notes: 'b is 3 now.', isPublic: false, hideEarlier: false, thumbnail: undefined },
    ]);
  });

  it('says when it is the first published version', () => {
    const view = render([version(1, { isLocked: false })], { currentSourceCode: 'a = 1\n' });

    expect(view.query('first-publish')).not.toBeNull();
    expect(view.query('publish-code')!.textContent).toBe('a = 1\n');
    view.http.expectNone(() => true);
  });

  it('opens it to everyone with this version and the picture, and with earlier versions only when asked', () => {
    const view = render([version(1), version(2), version(3, { isLocked: false })], {
      thumbnail: PICTURE,
    });
    expect(view.query('share-earlier')).toBeNull();
    view.query('publish-everyone')!.click();
    view.update();

    expect(view.query('publish-audience-hint')!.textContent).toContain('Anyone can run and copy');
    expect(view.element.textContent).toContain('2 versions');
    const confirm = () => view.query('confirm-publish')!.click();
    confirm();
    view.query('share-earlier')!.click();
    view.query('share-picture')!.click();
    view.update();
    confirm();

    expect(view.confirmed).toEqual([
      { notes: undefined, isPublic: true, hideEarlier: true, thumbnail: PICTURE.sha256 },
      { notes: undefined, isPublic: true, hideEarlier: false, thumbnail: undefined },
    ]);
  });

  it('asks nothing more when everyone can already open it, and says what closing it ends', () => {
    const view = render([version(1), version(2, { isLocked: false })], {
      isPublic: true,
      thumbnail: PICTURE,
    });

    expect(view.query('publish-everyone')!.getAttribute('aria-checked')).toBe('true');
    expect(view.query('share-earlier')).toBeNull();
    expect(view.query('share-picture')).toBeNull();
    view.query('publish-workspace')!.click();
    view.update();
    expect(view.query('publish-audience-hint')!.textContent).toContain(
      'Everyone else loses access'
    );
    view.query('confirm-publish')!.click();
    expect(view.confirmed[0]).toMatchObject({ isPublic: false, hideEarlier: false });
  });

  it("can't be closed or confirmed again while publishing", () => {
    const view = render([version(1, { isLocked: false })]);
    view.fixture.componentRef.setInput('busy', true);
    view.update();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    (view.query('confirm-publish') as HTMLButtonElement).click();

    expect(view.cancelled()).toBe(0);
    expect(view.confirmed).toEqual([]);
    expect(view.element.textContent).toContain('Publishing…');
  });
});
