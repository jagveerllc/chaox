import { answered, provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { Example } from '@/api/types';
import type { NewSimulation } from './new-simulation';
import { stubGitHub } from '@/features/github/github.testing';
import { NewSimulationDialogComponent } from './new-simulation-dialog.component';

const EXAMPLES: Example[] = [
  { id: 'counter', title: 'Counter', description: 'Counts.', packages: [], code: 'COUNT = 1\n' },
  { id: 'boids', title: 'Boids', description: 'Birds.', packages: ['numpy'], code: 'BIRDS = 2\n' },
];

function render(ai = true) {
  TestBed.configureTestingModule({
    imports: [NewSimulationDialogComponent],
    providers: [provideTestChaox(ai ? {} : { settings: { ai: { models: [] } } })],
  });
  const fixture = TestBed.createComponent(NewSimulationDialogComponent);
  const element = fixture.nativeElement as HTMLElement;
  const created: NewSimulation[] = [];
  fixture.componentInstance.created.subscribe((value) => created.push(value));
  const update = async () => {
    await answered();
    TestBed.tick();
    fixture.detectChanges();
  };
  const q = <T extends HTMLElement = HTMLInputElement>(testId: string) =>
    element.querySelector<T>(`[data-testid="${testId}"]`);
  const type = (testId: string, value: string) => {
    q(testId)!.value = value;
    q(testId)!.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  const click = (testId: string) => {
    q<HTMLElement>(testId)!.click();
    fixture.detectChanges();
  };
  fixture.detectChanges();
  return {
    fixture,
    element,
    http: TestBed.inject(HttpTestingController),
    created,
    update,
    q,
    type,
    click,
  };
}

describe('NewSimulationDialogComponent', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('hands a description over as the first message, named after it', () => {
    const { q, type, click, created } = render();
    expect(q('new-name')).toBeNull();
    expect(q<HTMLButtonElement>('create')!.disabled).toBe(true);

    type('new-prompt', ' Rabbits and foxes \n');
    expect(q('new-name')!.value).toBe('Rabbits and foxes');
    click('create');

    expect(created).toEqual([{ name: 'Rabbits and foxes', prompt: 'Rabbits and foxes' }]);
  });

  it('starts from an example, under a name of your own', async () => {
    const { http, update, q, type, click, created } = render(false);
    expect(q('start-describe')).toBeNull();
    TestBed.tick();
    http.expectOne('/api/simulations/examples').flush(EXAMPLES);
    await update();

    q<HTMLElement>('example-boids')!.querySelector('input')!.click();
    await update();
    expect(q('new-name')!.value).toBe('Boids');
    type('new-name', 'My birds');
    click('create');

    expect(created).toEqual([
      { name: 'My birds', description: 'Birds.', sourceCode: 'BIRDS = 2\n' },
    ]);
    type('new-name', ' ');
    expect(q<HTMLButtonElement>('create')!.disabled).toBe(true);
  });

  it('says when the examples cannot be loaded, and loads them again', async () => {
    const { http, element, update, q } = render(false);
    TestBed.tick();
    http
      .expectOne('/api/simulations/examples')
      .flush({ detail: 'Too many requests' }, { status: 429, statusText: 'Too Many Requests' });
    await update();
    expect(element.textContent).toContain('Too many requests');

    element.querySelector<HTMLButtonElement>('app-load-error button')!.click();
    TestBed.tick();
    http.expectOne('/api/simulations/examples').flush(EXAMPLES);
    await update();

    expect(q('example-counter')).not.toBeNull();
  });

  it('opens a Python file, and says why it cannot open another', async () => {
    const { fixture, element, update, click, created } = render();
    click('start-file');

    await fixture.componentInstance.open(new File(['"""Queue"""\nX = 1\n'], 'queue.py'));
    await update();
    click('create');
    expect(created).toEqual([
      { name: 'Queue', description: '', sourceCode: '"""Queue"""\nX = 1\n' },
    ]);

    await fixture.componentInstance.open(new File([''], 'empty.py'));
    await update();
    expect(element.querySelector('[role="alert"]')!.textContent).toContain('empty.py has no');
  });

  it('gets a Python file from a link to GitHub, with the data files it reads', async () => {
    const source = '"""Flock"""\nimport chaox as cx\nbirds = cx.data("birds.csv")\n';
    const requests = stubGitHub({
      'ada/models/main/flock.py': source,
      'ada/models/main/data/birds.csv': 'x\n1\n',
    });
    const { element, update, q, type, click, created } = render();
    click('start-github');

    type('new-link', 'https://github.com/ada/models');
    await update();
    expect(q<HTMLElement>('link-error')!.textContent).toContain('https://github.com/');
    expect(requests).toEqual([]);

    type('new-link', 'https://github.com/ada/models/blob/main/flock.py');
    await vi.waitFor(async () => {
      await update();
      expect(q<HTMLElement>('github-found')?.textContent).toContain('birds.csv');
    });
    expect(element.querySelector('[data-testid="link-error"]')).toBeNull();
    click('create');

    expect(created).toEqual([
      expect.objectContaining({
        name: 'Flock',
        description: '',
        sourceCode: source,
        gitHubUrl: 'https://github.com/ada/models/blob/main/flock.py',
        files: [expect.objectContaining({ name: 'birds.csv' })],
      }),
    ]);
  });
});
