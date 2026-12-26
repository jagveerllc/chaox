import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ConfirmService, LinkSharing } from '@jagveerllc/platform/ui';
import type { SecretLink } from '@/api/types';
import { answered, provideTestChaox } from '@/core/testing';
import { SecretLinkButtonComponent } from './secret-link-button.component';
import { SecretLinksComponent } from './secret-links.component';

const link = (overrides: Partial<SecretLink>): SecretLink => ({
  id: 'l1',
  kind: 'draft',
  url: 'https://chaox.example/shared#l1.sig',
  createdAtUtc: '2026-12-22T10:00:00Z',
  runId: null,
  sweepId: null,
  name: null,
  itemCreatedAtUtc: null,
  runs: null,
  ...overrides,
});

async function render() {
  TestBed.configureTestingModule({ providers: [provideTestChaox()] });
  const fixture = TestBed.createComponent(SecretLinksComponent);
  fixture.componentRef.setInput('simulationId', 'sim-1');
  const http = TestBed.inject(HttpTestingController);
  const element = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    fixture.detectChanges();
    await answered();
    fixture.detectChanges();
  };
  await settle();
  const list = async (links: SecretLink[]) => {
    http.expectOne({ method: 'GET', url: '/api/simulations/sim-1/links' }).flush(links);
    await settle();
  };
  const rows = () =>
    Array.from(element.querySelectorAll('li p:first-child'), (p) => p.textContent?.trim());
  return { http, element, settle, list, rows };
}

describe('SecretLinksComponent', () => {
  it('makes one link to the draft', async () => {
    const { http, element, settle, list, rows } = await render();
    await list([]);
    element.querySelector<HTMLButtonElement>('[data-testid="link-draft"]')!.click();
    const request = http.expectOne({ method: 'POST', url: '/api/simulations/sim-1/links' });
    expect(request.request.body).toEqual({});
    request.flush(link({}));
    await settle();
    await list([link({})]);
    expect(rows()).toEqual(['The draft']);
    expect(element.querySelector('[data-testid="link-draft"]')).toBeNull();
  });

  it('names every link and switches one off once that is confirmed', async () => {
    const { http, element, settle, list, rows } = await render();
    const itemCreatedAtUtc = '2026-12-22T10:00:00Z';
    await list([
      link({ id: 'l2', kind: 'run', runId: 'r1', name: 'Two moons', itemCreatedAtUtc }),
      link({ id: 'l3', kind: 'sweep', sweepId: 's1', runs: 12, itemCreatedAtUtc }),
    ]);
    expect(rows()[0]).toBe('Two moons');
    expect(rows()[1]).toMatch(/^Sweep of 12 runs, Dec 22/);

    const ask = vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValueOnce(false);
    const off = element.querySelector<HTMLButtonElement>('[aria-label="Switch off: Two moons"]')!;
    off.click();
    await settle();
    http.expectNone({ method: 'DELETE' });
    ask.mockResolvedValueOnce(true);
    off.click();
    await settle();
    http.expectOne({ method: 'DELETE', url: '/api/simulations/sim-1/links/l2' }).flush(null);
    await settle();
    await list([]);
    expect(rows()).toEqual([]);
  });
});

describe('A copy from a class', () => {
  it('has the class among its links, to leave it', async () => {
    const { http, element, settle, list, rows } = await render();
    await list([link({ kind: 'class', name: 'Physics 101', url: null })]);
    expect(rows()).toEqual(['The class Physics 101']);
    expect(element.querySelector('app-share-button')).toBeNull();
    expect(element.querySelector('[data-testid="link-draft"]')).not.toBeNull();
    const ask = vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValue(true);
    element
      .querySelector<HTMLButtonElement>('[aria-label="Leave: The class Physics 101"]')!
      .click();
    await settle();
    expect(ask.mock.calls[0][0].title).toBe('Leave Physics 101?');
    http.expectOne({ method: 'DELETE', url: '/api/simulations/sim-1/links/l1' }).flush(null);
    await settle();
    await list([]);
  });
});

describe('SecretLinkButtonComponent', () => {
  it('makes the link to a run and shares it', async () => {
    TestBed.configureTestingModule({ providers: [provideTestChaox()] });
    const share = vi.spyOn(TestBed.inject(LinkSharing), 'share').mockResolvedValue('copied');
    const fixture = TestBed.createComponent(SecretLinkButtonComponent);
    fixture.componentRef.setInput('simulationId', 'sim-1');
    fixture.componentRef.setInput('kind', 'run');
    fixture.componentRef.setInput('itemId', 'r1');
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement).querySelector('button')!.click();
    const request = TestBed.inject(HttpTestingController).expectOne('/api/simulations/sim-1/links');
    expect(request.request.body).toEqual({ runId: 'r1' });
    request.flush(link({ kind: 'run', runId: 'r1' }));
    expect(share).toHaveBeenCalledWith({
      title: 'Simulation run',
      url: 'https://chaox.example/shared#l1.sig',
    });
  });
});
