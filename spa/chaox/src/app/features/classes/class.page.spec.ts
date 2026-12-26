import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { ConfirmService } from '@jagveerllc/platform/ui';
import type { ClassCopy, SimulationClass } from '@/api/types';
import { listPage } from '@/api/types.testing';
import { answered, provideTestChaox } from '@/core/testing';
import { ClassPage } from './class.page';
import { classCopy, schoolClass } from './classes.testing';

const CLASSES = '/api/simulations/sim-1/classes';

async function open(item: SimulationClass | null, copies: ClassCopy[] = []) {
  TestBed.configureTestingModule({
    providers: [
      provideTestChaox(),
      provideRouter([
        {
          path: 'w/:slug',
          children: [
            { path: 'simulations/:id/classes/:classId', component: ClassPage },
            { path: '**', children: [] },
          ],
        },
      ]),
    ],
  });
  const harness = await RouterTestingHarness.create('/w/acme/simulations/sim-1/classes/class-1');
  const http = TestBed.inject(HttpTestingController);
  const element = harness.routeNativeElement!;
  const settle = async () => {
    await answered();
    harness.detectChanges();
  };
  const click = async (testId: string) => {
    element.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click();
    await settle();
  };
  await settle();
  http.expectOne(CLASSES).flush(item ? [schoolClass({ id: 'another' }), item] : []);
  http.expectOne('/api/simulations/sim-1').flush({ id: 'sim-1', name: 'Orbits' });
  await settle();
  if (item) {
    http.expectOne(`${CLASSES}/class-1/copies`).flush(listPage(copies));
    await settle();
  }
  return { http, element, settle, click };
}

describe('ClassPage', () => {
  it('lists who took a copy, and opens it', async () => {
    const { element } = await open(schoolClass(), [
      classCopy(),
      classCopy({ id: 'link-2', savedAtUtc: '2026-12-23T11:00:00Z' }),
    ]);
    expect(element.querySelector('h1')?.textContent).toBe('Physics 101');
    expect(document.title).toContain('Physics 101');
    const [first, second] = Array.from(element.querySelectorAll('[data-testid="copies"] > li'));
    expect(first.textContent).toContain('Sue');
    expect(first.textContent).toContain('nothing saved yet');
    expect(second.textContent).toContain('last saved');
    expect(first.querySelector('[data-testid="open-copy"]')!.getAttribute('href')).toBe(
      '/shared#link-1.sig'
    );
  });

  it('stops new copies, and lets people take them again', async () => {
    const { http, element, settle, click } = await open(schoolClass());
    expect(element.querySelector('[data-testid="no-copies"]')).not.toBeNull();
    await click('close-class');
    const close = http.expectOne({ method: 'PATCH', url: `${CLASSES}/class-1` });
    expect(close.request.body).toEqual({ closed: true });
    close.flush(null);
    await settle();
    expect(element.querySelector('[data-testid="class-closed"]')).not.toBeNull();
    expect(element.querySelector('app-share-button')).toBeNull();
    await click('close-class');
    const again = http.expectOne({ method: 'PATCH', url: `${CLASSES}/class-1` });
    expect(again.request.body).toEqual({ closed: false });
  });

  it('takes a copy out, and deletes the class, once that is confirmed', async () => {
    const { http, element, settle, click } = await open(schoolClass(), [classCopy()]);
    const ask = vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValueOnce(false);
    const removed = { method: 'DELETE', url: `${CLASSES}/class-1/copies/link-1` };
    await click('remove-copy');
    expect(ask.mock.calls[0][0].title).toBe('Remove the copy of Sue from the class?');
    http.expectNone(removed);
    ask.mockResolvedValue(true);
    await click('remove-copy');
    http.expectOne(removed).flush(null);
    await settle();
    expect(element.querySelector('[data-testid="copies"]')).toBeNull();

    await click('delete-class');
    http.expectOne({ method: 'DELETE', url: `${CLASSES}/class-1` }).flush(null);
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toBe('/w/acme/simulations/sim-1'));
  });

  it('says that a class is gone', async () => {
    const { element } = await open(null);
    expect(element.querySelector('h1')?.textContent).toBe('This class was deleted');
  });
});
