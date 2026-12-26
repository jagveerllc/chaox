import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { SimulationDetail } from '@/api/types';
import { SimulationStore } from '@/core/stores';
import { answered, provideTestChaox } from '@/core/testing';
import { ClassesComponent } from './classes.component';
import { schoolClass } from './classes.testing';

const simulation: SimulationDetail = {
  id: 'sim-1',
  name: 'Orbits',
  draftRevision: 'before',
  workspaceId: 'ws-1',
  workspaceSlug: 'acme',
  role: 'Owner',
  canEdit: true,
  createdByUserId: 'u1',
  createdAtUtc: '2026-12-22T10:00:00Z',
  isPublic: false,
  thumbnail: null,
  currentVersionId: 'v2',
  currentSourceCode: 'def step(sim, dt): pass',
  readme: null,
  versions: [],
};
const VERSION = {
  isLocked: false,
  createdAtUtc: '2026-12-23T10:00:00Z',
  lastUpdatedAtUtc: '2026-12-23T10:00:00Z',
};
const CLASSES = '/api/simulations/sim-1/classes';

async function render() {
  TestBed.configureTestingModule({ providers: [provideTestChaox()] });
  const http = TestBed.inject(HttpTestingController);
  const store = TestBed.inject(SimulationStore);
  store.loadSimulation('sim-1').subscribe();
  http.expectOne('/api/simulations/sim-1').flush(simulation);
  const fixture = TestBed.createComponent(ClassesComponent);
  fixture.componentRef.setInput('simulation', simulation);
  const element = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    fixture.detectChanges();
    await answered();
    fixture.detectChanges();
  };
  await settle();
  return { http, store, element, settle };
}

describe('ClassesComponent', () => {
  it('lists the classes, with a link to hand out while they are open', async () => {
    const { http, element, settle } = await render();
    http
      .expectOne(CLASSES)
      .flush([schoolClass({ copies: 1 }), schoolClass({ id: 'class-2', copies: 3, closed: true })]);
    await settle();
    const [open, closed] = Array.from(element.querySelectorAll('li'));
    expect(open.textContent).toContain('1 copy of v2');
    expect(open.querySelector('app-share-button')).not.toBeNull();
    expect(open.querySelector('a')!.getAttribute('href')).toBe(
      '/w/acme/simulations/sim-1/classes/class-1'
    );
    expect(closed.textContent).toContain('3 copies of v2, takes no new ones');
    expect(closed.querySelector('app-share-button')).toBeNull();
  });

  it('hands out the saved draft, and the editor goes on with the one after it', async () => {
    const { http, store, element, settle } = await render();
    http.expectOne(CLASSES).flush([]);
    await settle();
    const make = element.querySelector<HTMLButtonElement>('[data-testid="make-class"]')!;
    expect(make.disabled).toBe(true);
    const name = element.querySelector<HTMLInputElement>('#class-name')!;
    name.value = ' Physics 101 ';
    name.dispatchEvent(new Event('input'));
    await settle();
    make.click();
    const request = http.expectOne({ method: 'POST', url: CLASSES });
    expect(request.request.body).toEqual({ name: 'Physics 101', expectedRevision: 'before' });
    request.flush(schoolClass(), { headers: { 'X-Chaox-Revision': 'after' } });
    const versions = [{ ...VERSION, id: 'v3', versionNumber: 3 }];
    http
      .expectOne('/api/simulations/sim-1')
      .flush({ ...simulation, currentVersionId: 'v3', versions, currentSourceCode: 'theirs' });
    await settle();
    expect(store.currentSimulation()).toMatchObject({
      currentVersionId: 'v3',
      draftRevision: 'after',
      versions,
      currentSourceCode: simulation.currentSourceCode,
    });
    expect(element.querySelector('li')?.textContent).toContain('Physics 101');
    expect(element.querySelector<HTMLInputElement>('#class-name')!.value).toBe('');
  });
});
