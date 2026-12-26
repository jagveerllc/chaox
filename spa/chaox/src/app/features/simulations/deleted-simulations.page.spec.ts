import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { DeletedSimulation } from '@/api/types';
import { listPage } from '@/api/types.testing';
import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { ConfirmService, ToastService } from '@jagveerllc/platform/ui';
import { DeletedSimulationsPageComponent } from './deleted-simulations.page';

const LIST = '/api/workspaces/acme/simulations/deleted';
const tides: DeletedSimulation = {
  id: 's1',
  name: 'Tides',
  eraseAtUtc: '2027-01-21T12:00:00Z',
};
const moons: DeletedSimulation = { ...tides, id: 's2', name: 'Moons' };

function render(workspace = testWorkspace()) {
  TestBed.configureTestingModule({ providers: [provideTestChaox({ workspaces: [workspace] })] });
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(DeletedSimulationsPageComponent);
  const element = fixture.nativeElement as HTMLElement;
  const update = async () => {
    await answered();
    fixture.detectChanges();
  };
  fixture.detectChanges();
  const rows = () =>
    Array.from(element.querySelectorAll('[data-testid="deleted-simulation"] p')).map((p) =>
      p.textContent!.trim()
    );
  const click = async (testId: string) => {
    element.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click();
    await update();
  };
  return { http, element, update, rows, click };
}

describe('DeletedSimulationsPageComponent', () => {
  it('lists what was deleted until when, and brings one back', async () => {
    const { http, element, update, rows, click } = render();
    http.expectOne(LIST).flush(listPage([tides, moons]));
    await update();
    expect(rows()).toEqual([
      'Tides',
      'Deleted for good on Jan 21, 2027',
      'Moons',
      'Deleted for good on Jan 21, 2027',
    ]);

    await click('restore');
    const button = element.querySelector<HTMLButtonElement>('[data-testid="restore"]')!;
    expect(button.disabled).toBe(true);
    http.expectOne({ method: 'POST', url: '/api/simulations/s1/restore' }).flush(null);
    await update();
    expect(rows()[0]).toBe('Moons');
    expect(TestBed.inject(ToastService).toasts()[0].message).toBe('Tides is back.');
  });

  it('asks before it deletes one for good, and keeps it when that fails', async () => {
    const { http, element, update, rows, click } = render();
    http.expectOne(LIST).flush(listPage([tides]));
    await update();
    const ask = vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValueOnce(false);
    await click('delete-for-good');
    expect(ask.mock.calls[0][0].title).toBe('Delete Tides for good?');
    const remove = { method: 'DELETE', url: '/api/simulations/s1?permanent=true' };
    http.expectNone(remove);

    ask.mockResolvedValue(true);
    await click('delete-for-good');
    http.expectOne(remove).flush({ detail: 'busy' }, { status: 500, statusText: 'Error' });
    await update();
    expect(rows()[0]).toBe('Tides');

    await click('delete-for-good');
    http.expectOne(remove).flush(null);
    await update();
    expect(element.querySelector('[data-testid="nothing-deleted"]')).not.toBeNull();
  });

  it('shows Viewers why there is nothing for them, without asking the server', async () => {
    const { http, element } = render(testWorkspace({ role: 'Viewer' }));
    http.expectNone(LIST);
    expect(element.textContent).toContain("you can't see or restore deleted simulations");
  });
});
