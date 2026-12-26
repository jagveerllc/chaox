import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { Run } from '@/api/types';
import { cleanRunName, cleanRunNote, RunNameDialogComponent } from './run-name-dialog.component';

const settle = () => new Promise((resolve) => setTimeout(resolve));

function render(run: Partial<Run>) {
  TestBed.configureTestingModule({
    imports: [RunNameDialogComponent],
    providers: [provideTestChaox()],
  });
  const fixture = TestBed.createComponent(RunNameDialogComponent);
  fixture.componentRef.setInput('run', {
    id: 'run-1',
    createdAtUtc: '2026-11-02T10:00:00Z',
    ...run,
  } as Run);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const field = <T extends HTMLElement>(testId: string) =>
    element.querySelector<T>(`[data-testid="${testId}"]`)!;
  return { fixture, element, field, http: TestBed.inject(HttpTestingController) };
}

describe('RunNameDialogComponent', () => {
  it('keeps names to one line and notes to their lines', () => {
    expect(cleanRunName('  a\tb\nc\u0007 ')).toBe('a b c');
    expect(cleanRunNote(' line one\n\tline two\u0007\r\n ')).toBe('line one\n\tline two');
  });

  it('starts from what the run has, and saves blanks as removed', async () => {
    const view = render({ name: 'Baseline', note: 'Slow start.' });
    const name = view.field<HTMLInputElement>('run-name-input');
    const note = view.field<HTMLTextAreaElement>('run-note-input');
    expect(name.value).toBe('Baseline');
    expect(note.value).toBe('Slow start.');

    const saved: Run[] = [];
    view.fixture.componentInstance.saved.subscribe((run) => saved.push(run));
    name.value = ' ';
    name.dispatchEvent(new Event('input'));
    note.value = ' Settles by step 400. ';
    note.dispatchEvent(new Event('input'));
    view.field<HTMLButtonElement>('run-name-save').click();

    const patch = view.http.expectOne({ method: 'PATCH', url: '/api/runs/run-1' });
    expect(patch.request.body).toEqual({ name: null, note: 'Settles by step 400.' });
    patch.flush({ id: 'run-1', name: null, note: 'Settles by step 400.' });
    await settle();
    expect(saved.map((run) => run.note)).toEqual(['Settles by step 400.']);
  });

  it('stays open when the server refuses', async () => {
    const view = render({});
    const closed: unknown[] = [];
    const saved: unknown[] = [];
    view.fixture.componentInstance.closed.subscribe(() => closed.push(1));
    view.fixture.componentInstance.saved.subscribe((run) => saved.push(run));
    view.field<HTMLButtonElement>('run-name-save').click();
    view.http
      .expectOne({ method: 'PATCH', url: '/api/runs/run-1' })
      .flush({ title: 'Not found' }, { status: 404, statusText: 'Not Found' });
    await settle();
    view.fixture.detectChanges();
    expect(saved).toEqual([]);
    expect(closed).toEqual([]);
    expect(view.fixture.componentInstance.saving()).toBe(false);
  });
});
