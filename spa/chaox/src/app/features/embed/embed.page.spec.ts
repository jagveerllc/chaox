import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import type { SimulationDetail } from '@/api/types';
import { fakePlayerPages } from '@/player/player.testing';
import { EmbedPageComponent } from './embed.page';

const version = (id: string, versionNumber: number, isLocked: boolean) => ({
  id,
  versionNumber,
  isLocked,
  isPublished: isLocked,
  createdAtUtc: '2026-10-31T00:00:00Z',
  lastUpdatedAtUtc: '2026-10-31T00:00:00Z',
  dataFiles: [],
});

function simulation(overrides: Partial<SimulationDetail> = {}): SimulationDetail {
  return {
    id: 'sim-1',
    workspaceId: 'ws-1',
    workspaceSlug: null,
    role: null,
    canEdit: false,
    createdByUserId: 'u1',
    name: 'Orbits',
    description: 'Planets around a star.',
    createdAtUtc: '2026-10-31T00:00:00Z',
    isPublic: true,
    currentSourceCode: 'draft code',
    thumbnail: null,
    readme: '',
    versions: [version('v1', 1, true), version('v2', 2, true), version('v3', 3, false)],
    ...overrides,
  };
}

function render(query: Record<string, string> = {}) {
  TestBed.configureTestingModule({
    imports: [EmbedPageComponent],
    providers: [
      provideTestChaox({
        settings: { data: { enabled: false } },
        auth: new StubAuthProvider(),
        current: 'acme',
      }),
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: convertToParamMap(query) } },
      },
    ],
  });
  const fixture = TestBed.createComponent(EmbedPageComponent);
  fixture.componentRef.setInput('id', 'sim-1');
  fixture.detectChanges();
  const http = TestBed.inject(HttpTestingController);
  const element = fixture.nativeElement as HTMLElement;
  const settle = async () => {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve));
    TestBed.tick();
    fixture.detectChanges();
  };
  return { fixture, http, element, settle };
}

describe('EmbedPageComponent', () => {
  it('resolves pinned versions and preserves them when opening the simulation', async () => {
    const { http, settle, element, fixture } = render({ version: '1', 'p.draft': '8' });
    http.expectOne('/api/simulations/sim-1').flush(
      simulation({
        currentVersionId: 'v3',
        currentParamsSchema: [{ name: 'draft', kind: 'integer', default: 1 }],
      })
    );
    await settle();
    http
      .expectOne('/api/simulations/sim-1/versions/v1')
      .flush({ ...version('v1', 1, true), sourceCode: 'first' });
    await settle();
    expect(fixture.componentInstance.preset()?.ignored).toEqual(['p.draft']);
    expect(element.querySelector<HTMLAnchorElement>('[data-testid="embed-open"]')?.href).toContain(
      'version=1'
    );
    http.verify();
  });

  for (const invalid of ['3', 'zero', '0', '-1']) {
    it('refuses an invalid or draft-only pinned version ' + invalid, async () => {
      const { http, settle, element } = render({ version: invalid });
      http.expectOne('/api/simulations/sim-1').flush(simulation());
      await settle();
      expect(element.querySelector('[data-testid="embed-refused"]')?.textContent).toContain(
        "This version isn't available"
      );
      http.verify();
    });
  }

  it('tries again when it could not load', async () => {
    const { http, settle, element } = render();
    http
      .expectOne('/api/simulations/sim-1')
      .flush({}, { status: 429, statusText: 'Too Many Requests' });
    await settle();
    element.querySelector<HTMLButtonElement>('[data-testid="embed-failed"] button')!.click();
    http.expectOne('/api/simulations/sim-1').flush(simulation());
    await settle();
    http.expectOne('/api/simulations/sim-1/versions/v2');
    expect(element.querySelector('[data-testid="embed-failed"]')).toBeNull();
  });

  it("shows the latest published version behind a poster, then runs it with the link's values", async () => {
    const { http, element, settle } = render({
      'p.n': '7',
      seed: '3',
      steps: '80',
      dt: '0.04',
      other: 'x',
    });
    http.expectOne('/api/simulations/sim-1').flush(simulation());
    await settle();
    http.expectOne('/api/simulations/sim-1/versions/v2').flush({
      ...version('v2', 2, true),
      sourceCode: 'published code',
      paramsSchema: [{ name: 'n', kind: 'integer', default: 3 }],
    });
    await settle();

    expect(element.querySelector('[data-testid="embed-title"]')?.textContent?.trim()).toBe(
      'Orbits'
    );
    const open = element.querySelector<HTMLAnchorElement>('[data-testid="embed-open"]')!;
    expect(open.href).toBe(
      `${window.location.origin}/simulations/sim-1?p.n=7&seed=3&steps=80&dt=0.04`
    );
    expect(open.target).toBe('_blank');
    expect(open.rel).toBe('noopener');
    // No Python until Run.
    expect(fakePlayerPages(element)).toHaveLength(0);
    expect(element.querySelector('[data-testid="embed-poster"]')?.textContent).toContain(
      'Planets around a star.'
    );

    element.querySelector<HTMLButtonElement>('[data-testid="embed-run"]')!.click();
    await settle();
    const [page] = fakePlayerPages(element);
    expect(page.frame.getAttribute('sandbox')).toBe('allow-scripts');
    page.ready();
    TestBed.tick();
    expect(page.last('load')).toMatchObject({
      source: 'published code',
      params: { n: 7 },
      seed: 3,
      settings: { steps: 80, dt: 0.04 },
      autoplay: true,
    });
    // Nothing that writes: no Save run, fork or edit.
    expect(element.querySelector('[data-testid="save-run"]')).toBeNull();
    expect(element.textContent).not.toMatch(/Fork|Edit|Sign in/);
    http.verify();
  });

  it("refuses a simulation that isn't public, even to a member, and one it can't find", async () => {
    const first = render();
    first.http
      .expectOne('/api/simulations/sim-1')
      .flush(simulation({ isPublic: false, canEdit: true, role: 'Owner', workspaceSlug: 'acme' }));
    await first.settle();
    expect(first.element.querySelector('[data-testid="embed-refused"]')?.textContent).toContain(
      "This simulation isn't public"
    );
    expect(first.element.querySelector('[data-testid="embed-run"]')).toBeNull();
    first.http.verify();

    TestBed.resetTestingModule();
    const second = render();
    second.http
      .expectOne('/api/simulations/sim-1')
      .flush({ type: 'not-found' }, { status: 404, statusText: 'Not Found' });
    await second.settle();
    expect(second.element.querySelector('[data-testid="embed-refused"]')?.textContent).toContain(
      'Simulation not found'
    );
  });
});
