import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import type { SimulationDetail } from '@/api/types';
import { listPage } from '@/api/types.testing';
import { SimulationStore } from '@/core/stores';
import { provideTestChaox } from '@/core/testing';
import {
  METRICS_CSV,
  RECORDING_READER,
  RUN_JSON,
  SWEEP_RESULTS,
  guideRun,
  guideSweep,
} from './guide.testing';
import { ReadmeDraft } from './readme-draft';
import { ReadmeEditorComponent } from './readme-editor.component';

const settle = () => new Promise((resolve) => setTimeout(resolve));
const simulation = (readme: string) =>
  ({
    id: 'sim-1',
    name: 'Flocks',
    readme,
    isPublic: true,
    versions: [],
  }) as unknown as SimulationDetail;

async function render(readme: string) {
  TestBed.configureTestingModule({
    imports: [ReadmeEditorComponent],
    providers: [provideTestChaox(), SimulationStore, ReadmeDraft, RECORDING_READER],
  });
  const http = TestBed.inject(HttpTestingController);
  const store = TestBed.inject(SimulationStore);
  store.loadSimulation('sim-1').subscribe();
  http.expectOne('/api/simulations/sim-1').flush(simulation(readme));
  const fixture = TestBed.createComponent(ReadmeEditorComponent);
  fixture.componentRef.setInput('simulation', simulation(readme));
  const update = async () => {
    fixture.detectChanges();
    await settle();
    fixture.detectChanges();
  };
  await update();
  const element = fixture.nativeElement as HTMLElement;
  const part = <T extends HTMLElement = HTMLElement>(id: string) =>
    element.querySelector<T>(`[data-testid="${id}"]`)!;
  const click = async (id: string) => {
    part(id).click();
    await update();
  };
  const textarea = () => element.querySelector<HTMLTextAreaElement>('textarea')!;
  return { draft: TestBed.inject(ReadmeDraft), element, http, part, click, update, textarea };
}

type View = Awaited<ReturnType<typeof render>>;

async function pick({ element, update }: View, ...indexes: number[]) {
  const boxes = element.querySelectorAll<HTMLInputElement>(
    'app-insert-live-dialog [type=checkbox]'
  );
  for (const i of indexes) boxes[i].click();
  await update();
}

async function openPicker(view: View) {
  await view.click('open-insert-live');
  view.http
    .expectOne('/api/simulations/sim-1/runs')
    .flush(
      listPage([
        guideRun({ id: 'run-1', params: { wind: 1 } }),
        guideRun({ id: 'run-2', params: { wind: 4 } }),
        guideRun({ id: 'unrecorded', hasRecording: false }),
      ])
    );
  view.http
    .expectOne('/api/simulations/sim-1/sweeps')
    .flush(listPage([guideSweep(), guideSweep({ id: 'going', status: 'running' })]));
  await view.update();
}

describe('ReadmeEditorComponent', () => {
  it('puts runs into a paragraph of their own at the cursor, named by what differs', async () => {
    const view = await render('Before. After.');
    const { http, part, click, update, textarea, draft } = view;
    await click('edit-readme');
    textarea().setSelectionRange(7, 7);
    await openPicker(view);
    expect(view.element.querySelectorAll('app-insert-live-dialog li')).toHaveLength(2);
    expect(part<HTMLButtonElement>('insert-live').disabled).toBe(true);

    await pick(view, 1, 0);
    http.expectOne('/api/runs/run-2/files/run.json').flush(RUN_JSON);
    await update();
    http.expectOne('/api/runs/run-2/files/metrics.csv').flush(METRICS_CSV);
    await update();
    const metric = part<HTMLSelectElement>('insert-metric');
    metric.value = 'speed';
    metric.dispatchEvent(new Event('change'));

    await click('insert-live');
    const requests = http.match({ method: 'POST', url: '/api/simulations/sim-1/links' });
    expect(requests.map((r) => r.request.body)).toEqual([{ runId: 'run-2' }, { runId: 'run-1' }]);
    requests.forEach((r, i) => r.flush({ url: `https://chaox.example/shared#k${i}.s` }));
    await update();

    expect(draft.text()).toBe(`Before.

[wind 4](https://chaox.example/shared?metric=speed#k0.s)
[wind 1](https://chaox.example/shared?metric=speed#k1.s)

After.`);
    expect(view.element.querySelector('app-insert-live-dialog')).toBeNull();
    expect(draft.unsaved()).toBe(true);
  });

  it('gives a sweep its own paragraph, and keeps the runs that were picked before out of it', async () => {
    const view = await render('');
    const { http, click, update, draft } = view;
    draft.editing.set(true);
    await update();
    await openPicker(view);
    await pick(view, 0);
    http.expectOne('/api/runs/run-1/files/run.json');
    await click('insert-sweeps');
    expect(view.element.querySelectorAll('app-insert-live-dialog li')).toHaveLength(1);
    await pick(view, 0);
    http.expectOne((r) => r.url === '/api/sweeps/sweep-1/results').flush(SWEEP_RESULTS);
    await update();
    await click('insert-live');
    const request = http.expectOne({ method: 'POST', url: '/api/simulations/sim-1/links' });
    expect(request.request.body).toEqual({ sweepId: 'sweep-1' });
    request.flush({ url: 'https://chaox.example/shared#k.s' });
    await update();
    expect(draft.text()).toBe('[peak by beta](https://chaox.example/shared?metric=peak#k.s)\n');
  });

  it('keeps what was picked when a link could not be made', async () => {
    const view = await render('');
    view.draft.editing.set(true);
    await view.update();
    await openPicker(view);
    await view.click('insert-sweeps');
    await pick(view, 0);
    view.http.expectOne((r) => r.url === '/api/sweeps/sweep-1/results').flush(SWEEP_RESULTS);
    await view.update();
    await view.click('insert-live');
    view.http
      .expectOne({ method: 'POST', url: '/api/simulations/sim-1/links' })
      .flush({ detail: 'no' }, { status: 409, statusText: 'Conflict' });
    await view.update();
    expect(view.draft.text()).toBe('');
    expect(view.part<HTMLButtonElement>('insert-live').disabled).toBe(false);
  });

  it('previews what is being written, and keeps it while the simulation is read again', async () => {
    const { draft, element, http, update, click } = await render('Old');
    await click('edit-readme');
    draft.write('# New *words*');
    const segment = (label: string) =>
      Array.from(element.querySelectorAll<HTMLButtonElement>('.segment')).find(
        (button) => button.textContent!.trim() === label
      )!;
    segment('Preview').click();
    await update();
    expect(element.querySelector('app-guide [role="heading"][aria-level="3"]')!.textContent).toBe(
      'New words'
    );
    expect(element.querySelector('textarea')).toBeNull();

    TestBed.inject(SimulationStore).loadSimulation('sim-1').subscribe();
    http.expectOne('/api/simulations/sim-1').flush(simulation('Changed elsewhere'));
    await update();
    expect(draft.text()).toBe('# New *words*');
    draft.cancel();
    expect(draft.text()).toBe('Changed elsewhere');
  });

  it('shows both readmes when somebody else saved one meanwhile, and saves mine only over what was shown', async () => {
    const view = await render('First');
    view.draft.editing.set(true);
    view.draft.write('Mine');
    const refused = view.draft.save();
    const put = () => view.http.expectOne({ method: 'PUT', url: '/api/simulations/sim-1/readme' });
    const first = put();
    expect(first.request.body).toEqual({ readme: 'Mine', expectedReadme: 'First' });
    first.flush({ code: 'draft-conflict' }, { status: 409, statusText: 'Conflict' });
    await settle();
    view.http.expectOne('/api/simulations/sim-1').flush(simulation('Theirs'));
    expect(await refused).toBe(false);
    expect(view.draft.theirs()).toBe('Theirs');

    const kept = view.draft.keepMine();
    const second = put();
    expect(second.request.body).toEqual({ readme: 'Mine', expectedReadme: 'Theirs' });
    second.flush(null);
    expect(await kept).toBe(true);
    expect(view.draft.editing()).toBe(false);

    view.draft.editing.set(true);
    view.draft.write('Mine, longer');
    void view.draft.save();
    expect(put().request.body.expectedReadme).toBe('Mine');
  });

  it('takes the readme that somebody else saved', async () => {
    const view = await render('First');
    view.draft.editing.set(true);
    view.draft.write('Mine');
    view.draft.theirs.set('Theirs');
    view.draft.takeTheirs();
    expect([view.draft.text(), view.draft.editing(), view.draft.theirs()]).toEqual([
      'Theirs',
      false,
      null,
    ]);
  });
});
