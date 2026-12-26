import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { SimulationVersion } from '@/api/types';
import { VersionDialogComponent, type VersionRestore } from './version-dialog.component';
import { version } from './versions.testing';

const settle = () => new Promise((resolve) => setTimeout(resolve));

const VERSIONS: SimulationVersion[] = [
  version(1, { notes: 'First cut.\nBoids flock.', dataFiles: [] }),
  version(2, {
    notes: null,
    dataFiles: [
      { name: 'cities.csv', size: 3, sha256: 'a', uploadedAtUtc: '2026-12-02T00:00:00Z' },
    ],
  }),
  version(3, { isLocked: false, dataFiles: [] }),
];
const CODE: Record<string, string> = {
  v1: 'a = 1\nb = 2\n',
  v2: 'a = 1\nb = 3\n',
  v3: 'a = 1\nb = 3\nc = 4\n',
};

function render(
  inputs: Partial<{
    versionId: string;
    initialView: 'code' | 'changes';
    editorCode: string | null;
    editorUnsaved: boolean;
    restorable: boolean;
    versions: SimulationVersion[];
  }> = {}
) {
  TestBed.configureTestingModule({
    imports: [VersionDialogComponent],
    providers: [provideTestChaox()],
  });
  const fixture = TestBed.createComponent(VersionDialogComponent);
  const set = { versions: VERSIONS, versionId: 'v2', ...inputs };
  fixture.componentRef.setInput('simulationId', 'sim-1');
  for (const [name, value] of Object.entries(set)) fixture.componentRef.setInput(name, value);
  const restored: VersionRestore[] = [];
  fixture.componentInstance.restore.subscribe((r) => restored.push(r));
  const http = TestBed.inject(HttpTestingController);
  const element = fixture.nativeElement as HTMLElement;
  const update = () => {
    TestBed.tick();
    fixture.detectChanges();
  };
  update();
  /** Answers every pending fetch of a version's code. */
  const flush = () => {
    for (const request of http.match((r) => r.url.startsWith('/api/simulations/sim-1/versions/'))) {
      const id = request.request.url.split('/').pop()!;
      request.flush({ ...VERSIONS.find((v) => v.id === id)!, sourceCode: CODE[id] });
    }
    update();
  };
  const query = (testId: string) => element.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  return {
    fixture,
    component: fixture.componentInstance,
    element,
    http,
    update,
    flush,
    query,
    restored,
  };
}

describe('VersionDialogComponent', () => {
  it("shows a version's notes and code, fetched once", async () => {
    const view = render({ versionId: 'v1' });

    view.flush();
    await settle();
    view.update();

    expect(view.query('version-notes')!.textContent!.trim()).toBe('First cut.\nBoids flock.');
    expect(view.element.textContent).toContain('Version 1');
    expect(view.element.querySelector('app-code-editor')).not.toBeNull();
    view.query('version-changes-tab')!.click();
    view.update();
    view.query('version-code-tab')!.click();
    view.update();
    // v1 was fetched once; Changes compared it with v2 (the next version), fetched once too.
    view.http.expectNone('/api/simulations/sim-1/versions/v1');
  });

  it('compares a version with the one before it, with the data files that changed', () => {
    const view = render({ versionId: 'v2', initialView: 'changes' });

    view.flush();

    expect(view.query('diff-summary')!.textContent).toContain('1 line added');
    expect(view.query('diff-summary')!.textContent).toContain('1 removed');
    expect(view.query('data-file-changes')!.textContent).toBe('Data files: cities.csv added.');
    const [from, to] = ['compare-from', 'compare-to'].map(
      (id) => view.query(id) as HTMLSelectElement
    );
    expect(from.value).toBe('v1');
    expect(to.value).toBe('v2');
  });

  it("compares any two sides, the editor's unsaved code among them", () => {
    const view = render({
      versionId: 'v1',
      initialView: 'changes',
      editorCode: 'a = 1\nb = 2\n',
      editorUnsaved: true,
    });
    view.flush();
    // v1 has no version before it: it is compared with the editor's code, which is the same.
    expect(view.query('diff-summary')!.textContent!.trim()).toBe('No changes to sim.py.');
    expect(view.query('data-file-changes')).not.toBeNull();

    const to = view.query('compare-to') as HTMLSelectElement;
    expect(Array.from(to.options).map((o) => o.textContent!.trim())).toEqual([
      'Editor (unsaved)',
      'v3 (draft)',
      'v2',
      'v1',
    ]);
    to.value = 'v3';
    to.dispatchEvent(new Event('change'));
    view.update();
    view.flush();
    expect(view.query('diff-summary')!.textContent).toContain('2 lines added');

    view.component.swap();
    view.update();
    expect(view.query('diff-summary')!.textContent).toContain('2 removed');
  });

  it('says when there is nothing to compare with', () => {
    const view = render({ versions: [version(1)], versionId: 'v1', initialView: 'changes' });
    view.flush();

    expect(view.query('nothing-to-compare')).not.toBeNull();
  });

  it("opens a version's code in the editor, and says what that doesn't restore", () => {
    const view = render({ versionId: 'v1', restorable: true, editorCode: CODE['v3'] });
    view.flush();

    expect(view.element.querySelector('#restore-hint')!.textContent).toContain(
      "data files aren't restored"
    );
    view.query('open-in-editor')!.click();

    expect(view.restored).toEqual([{ code: CODE['v1'], versionNumber: 1 }]);
  });

  it('offers nothing to open when the version is the code in the editor, or on the read-only page', () => {
    const same = render({ versionId: 'v3', restorable: true, editorCode: CODE['v3'] });
    same.flush();
    expect(same.query('open-in-editor')).toBeNull();
    expect(same.query('in-editor')).not.toBeNull();
    TestBed.resetTestingModule();

    const readOnly = render({ versionId: 'v1' });
    readOnly.flush();
    expect(readOnly.query('open-in-editor')).toBeNull();
  });
});
