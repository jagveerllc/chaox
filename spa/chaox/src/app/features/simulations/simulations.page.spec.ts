import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import type { SimulationSummary } from '@/api/types';
import { AiStateService } from '@/core/services';
import { listPage } from '@/api/types.testing';
import { ForkService, type Forkable } from './fork';
import { SimulationsPageComponent } from './simulations.page';

const summary = (id: string, overrides: Partial<SimulationSummary> = {}): SimulationSummary => ({
  id,
  workspaceId: 'ws-1',
  createdByUserId: 'u-1',
  name: `Sim ${id}`,
  createdAtUtc: '2026-11-20T10:00:00Z',
  versionCount: 2,
  publishedVersionCount: 1,
  isPublic: true,
  packages: [],
  hasDataFiles: false,
  thumbnail: null,
  ...overrides,
});

function render(
  scope: 'gallery' | 'workspace' = 'gallery',
  options: Parameters<typeof provideTestChaox>[0] = {}
) {
  const forked: Forkable[] = [];
  TestBed.configureTestingModule({
    imports: [SimulationsPageComponent],
    providers: [
      provideTestChaox(options),
      ...(scope === 'workspace'
        ? [
            {
              provide: ActivatedRoute,
              useValue: {
                snapshot: { data: { scope: 'workspace' }, queryParamMap: convertToParamMap({}) },
              },
            },
          ]
        : []),
      { provide: ForkService, useValue: { fork: async (sim: Forkable) => void forked.push(sim) } },
    ],
  });
  const fixture = TestBed.createComponent(SimulationsPageComponent);
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const render = () => {
    TestBed.tick();
    fixture.detectChanges();
  };
  /** Shows what was answered. */
  const update = async () => {
    await answered();
    render();
  };
  render();
  const q = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = element) =>
    root.querySelector<T>(selector);
  const cards = () =>
    Array.from(
      element.querySelectorAll<HTMLElement>(
        scope === 'workspace' ? '[data-testid="simulation-card"]' : '[data-testid="gallery-card"]'
      )
    );
  const click = (testId: string) => {
    q<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click();
    render();
  };
  const more = () => q<HTMLButtonElement>('app-load-more button');
  return { fixture, element, http, render, update, q, cards, click, more, forked };
}

describe('SimulationsPageComponent (the gallery)', () => {
  it('shows the picture of a simulation that has one', async () => {
    const { http, update, cards, q } = render();
    http.expectOne('/api/simulations?limit=24').flush(
      listPage([
        summary('a', {
          packages: ['numpy', 'networkx'],
          hasDataFiles: true,
          thumbnail: {
            url: '/api/simulations/a/thumbnail?v=0123456789abcdef',
            sha256: 'f'.repeat(64),
          },
        }),
        summary('b'),
      ])
    );
    await update();

    const [a, b] = cards();
    http
      .expectOne('/api/simulations/a/thumbnail?v=0123456789abcdef')
      .flush(new Blob(['png'], { type: 'image/png' }));
    await update();
    expect(q('[data-testid="thumbnail"]', a!)!.getAttribute('src')).toMatch(/^blob:/);
    expect(
      Array.from(q('[data-testid="card-tags"]', a!)!.children).map((tag) => tag.textContent!.trim())
    ).toEqual(['NumPy', 'NetworkX', 'Data files']);
    expect(q('[data-testid="thumbnail-placeholder"]', b!)).not.toBeNull();
    expect(q('[data-testid="card-tags"]', b!)).toBeNull();
  });

  it('filters by packages (all of them) and data files, from the first page again', async () => {
    const { http, update, click } = render();
    http.expectOne('/api/simulations?limit=24').flush(listPage([summary('a')]));
    await update();

    click('filter-networkx');
    http.expectOne('/api/simulations?limit=24&packages=networkx').flush(listPage([]));
    click('filter-numpy');
    // In the supported packages' order, whatever order they were picked in.
    http.expectOne('/api/simulations?limit=24&packages=numpy,networkx').flush(listPage([]));
    click('filter-data');
    http
      .expectOne('/api/simulations?limit=24&packages=numpy,networkx&hasDataFiles=true')
      .flush(listPage([]));
    await update();
    expect(
      document.querySelector('[data-testid="filter-numpy"]')!.getAttribute('aria-pressed')
    ).toBe('true');

    click('clear-filters');
    http.expectOne('/api/simulations?limit=24').flush(listPage([]));
    http.verify();
  });

  it('loads more a page at a time, with the same filters, while there are more', async () => {
    const { http, update, click, cards, more } = render();
    http.expectOne('/api/simulations?limit=24').flush(listPage([]));
    click('filter-scipy');
    const first = Array.from({ length: 24 }, (_, i) => summary(`p1-${i}`));
    http.expectOne('/api/simulations?limit=24&packages=scipy').flush(listPage(first, 'c2'));
    await update();
    expect(cards()).toHaveLength(24);

    more()!.click();
    // A simulation that moved in the order meanwhile comes again: it shows once.
    http
      .expectOne('/api/simulations?cursor=c2&limit=24&packages=scipy')
      .flush(listPage([first[23]!, summary('p2-0'), summary('p2-1')]));
    await update();
    expect(cards()).toHaveLength(26);
    expect(more()).toBeNull();
  });

  it('forks from a card, and links to Connect an assistant for that simulation', async () => {
    const { http, update, cards, q, forked } = render();
    http.expectOne('/api/simulations?limit=24').flush(listPage([summary('a')]));
    await update();

    q<HTMLButtonElement>('[data-testid="card-fork"]', cards()[0]!)!.click();
    await Promise.resolve();
    expect(forked).toEqual([{ id: 'a', isPublic: true }]);
    expect(
      q<HTMLAnchorElement>('[data-testid="card-connect"]', cards()[0]!)!.getAttribute('href')
    ).toBe('/connect?simulation=a');
  });

  it('says when nothing matches the filters, and clears them', async () => {
    const { http, update, click, element } = render();
    http.expectOne('/api/simulations?limit=24').flush(listPage([]));
    click('filter-mesa');
    http.expectOne('/api/simulations?limit=24&packages=mesa').flush(listPage([]));
    await update();
    expect(element.textContent).toContain('Nothing matches');
    expect(element.textContent).toContain('No public simulation uses all of them yet.');
  });

  it('names each card’s author and counts its forks', async () => {
    const { http, update, cards, q } = render();
    http.expectOne('/api/simulations?limit=24').flush(
      listPage([
        summary('a', {
          description: 'Boids that flock.',
          forkCount: 3,
          author: {
            id: 'ws_ada',
            kind: 'person',
            handle: 'ada',
            name: 'Ada Lovelace',
            picture: null,
          },
        }),
        summary('b', {
          forkCount: 0,
          author: { id: 'ws_lab', kind: 'team', handle: 'lab', name: null, picture: null },
        }),
        summary('c'),
      ])
    );
    await update();

    const [a, b, c] = cards();
    expect(q('[data-testid="card-author"]', a!)!.textContent).toContain('Ada Lovelace');
    expect(q('[data-testid="card-author"] a', a!)!.getAttribute('href')).toBe('/u/ada');
    expect(q('[data-testid="card-author"]', b!)!.textContent).toContain('@lab');
    expect(q('[data-testid="card-author"]', c!)).toBeNull();
    expect(q('[data-testid="card-description"]', a!)!.textContent!.trim()).toBe(
      'Boids that flock.'
    );
    expect(q('[data-testid="card-meta"]', a!)!.textContent).toContain('3 forks');
    expect(q('[data-testid="card-meta"]', b!)!.textContent).not.toContain('fork');
    // Cards' titles sit right under the page's h1.
    expect(q('h2.card-title', a!)).not.toBeNull();
  });

  it('shows only what the people someone follows made, and says when that is nothing', async () => {
    const { http, update, click, q, element } = render();
    const router = TestBed.inject(Router);
    http.expectOne('/api/simulations?limit=24').flush(listPage([summary('a')]));
    await update();

    click('filter-following');
    http.expectOne('/api/simulations?limit=24&following=true').flush(listPage([]));
    await update();
    expect(router.url).toBe('/?following=true');
    expect(q('[data-testid="filter-following"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(element.textContent).toContain('The people and Teams you follow have nothing public');

    click('clear-filters');
    http.expectOne('/api/simulations?limit=24').flush(listPage([summary('a')]));
    await update();
    expect(router.url).toBe('/');
  });

  it('searches once typing pauses, sorts, and keeps both in the address', async () => {
    vi.useFakeTimers();
    try {
      const { http, update, q, element } = render();
      const router = TestBed.inject(Router);
      http.expectOne('/api/simulations?limit=24').flush(listPage([summary('a')]));
      await update();

      const box = q<HTMLInputElement>('[data-testid="gallery-search"]')!;
      for (const text of ['fl', 'flock ']) {
        box.value = text;
        box.dispatchEvent(new Event('input'));
        vi.advanceTimersByTime(100);
      }
      http.expectNone(() => true);
      vi.advanceTimersByTime(300);
      http.expectOne('/api/simulations?limit=24&q=flock').flush(listPage([]));
      await update();
      await vi.runAllTimersAsync();
      expect(router.url).toBe('/?q=flock');
      expect(element.textContent).toContain('No public simulation matches “flock”.');

      const sort = q<HTMLSelectElement>('[data-testid="gallery-sort"]')!;
      sort.value = 'forks';
      sort.dispatchEvent(new Event('change'));
      http.expectOne('/api/simulations?limit=24&q=flock&sort=forks').flush(listPage([]));
      await vi.runAllTimersAsync();
      expect(router.url).toBe('/?q=flock&sort=forks');

      // Enter searches at once; Clear empties the box and the address's search.
      box.value = 'sheep';
      box.dispatchEvent(new Event('input'));
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      http.expectOne('/api/simulations?limit=24&q=sheep&sort=forks').flush(listPage([]));
      await update();
      q<HTMLButtonElement>('[data-testid="clear-filters"]')!.click();
      http.expectOne('/api/simulations?limit=24&sort=forks').flush(listPage([]));
      await vi.runAllTimersAsync();
      expect(box.value).toBe('');
      expect(router.url).toBe('/?sort=forks');
      http.verify();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SimulationsPageComponent (a workspace)', () => {
  it('distinguishes a private checkpoint from a public release in the workspace', async () => {
    const { http, update, cards, q } = render('workspace');
    http
      .expectOne('/api/workspaces/acme/simulations?limit=24')
      .flush(
        listPage([
          summary('a', { isPublic: true, versionCount: 2, publishedVersionCount: 0 }),
          summary('b', { isPublic: true, versionCount: 3, publishedVersionCount: 1 }),
        ])
      );
    await update();
    expect(q('.badge', cards()[0]!)!.textContent!.trim()).toBe('Draft');
    expect(q('.badge', cards()[1]!)!.textContent!.trim()).toBe('Public');
    expect(cards()[1]?.textContent).toContain('1 published version');
  });

  it('shows every simulation a page at a time, and how many of the plan’s are taken', async () => {
    const { http, fixture, update, click, cards, element, more } = render('workspace');
    fixture.componentInstance.workspaces.setWorkspaces([
      testWorkspace({
        entitlements: { tier: 'pro', features: [], limits: { simulations: 100 }, included: true },
      }),
    ]);
    const first = Array.from({ length: 24 }, (_, i) => summary(`p1-${i}`));
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage(first, 'c2'));
    await update();
    expect(cards()).toHaveLength(24);
    // Not known before the whole list is here.
    expect(element.textContent).not.toContain('of 100 simulations');

    more()!.click();
    http
      .expectOne('/api/workspaces/acme/simulations?cursor=c2&limit=24')
      .flush(listPage([summary('p2-0'), summary('p2-1')]));
    await update();
    expect(cards()).toHaveLength(26);
    expect(more()).toBeNull();
    expect(element.textContent).toContain('26 of 100 simulations');

    // Nor from a filtered list.
    click('filter-numpy');
    http
      .expectOne('/api/workspaces/acme/simulations?limit=24&packages=numpy')
      .flush(listPage([summary('p1-0')]));
    await update();
    expect(element.textContent).not.toContain('of 100 simulations');
  });

  it('leads to the Deleted list for those who can restore from it', async () => {
    const { http, fixture, update, q } = render('workspace');
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([]));
    await update();
    const link = '[data-testid="deleted-simulations"]';
    expect(q(link)).not.toBeNull();
    fixture.componentInstance.workspaces.setWorkspaces([testWorkspace({ role: 'Viewer' })]);
    await update();
    expect(q(link)).toBeNull();
  });

  it('offers no new simulation once the plan’s are taken, and says what to do', async () => {
    const { http, fixture, update, q } = render('workspace');
    fixture.componentInstance.workspaces.setWorkspaces([
      testWorkspace({
        entitlements: { tier: 'free', features: [], limits: { simulations: 2 }, included: true },
      }),
    ]);
    http
      .expectOne('/api/workspaces/acme/simulations?limit=24')
      .flush(listPage([summary('a'), summary('b')]));
    await update();
    expect(q<HTMLButtonElement>('[data-testid="create-simulation"]')!.disabled).toBe(true);
    expect(q('[data-testid="plan-full"]')!.textContent).toContain('Delete one to make room');
  });

  it('tells a Viewer who can create the first simulation, and shows the public ones', async () => {
    const viewer = { workspaces: [testWorkspace({ role: 'Viewer' })] };
    const { http, update, q, element } = render('workspace', viewer);
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([]));
    await update();
    expect(element.textContent).toContain('Ask a Member, Admin or Owner to create the first one.');
    expect(element.textContent).not.toContain('Create your first simulation');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    q<HTMLButtonElement>('.empty-state button')!.click();
    expect(navigate).toHaveBeenCalledWith(['/simulations']);
  });

  it('filters the workspace by packages and data files, like the gallery', async () => {
    const { http, update, click, cards, q, element } = render('workspace');
    http
      .expectOne('/api/workspaces/acme/simulations?limit=24')
      .flush(
        listPage([
          summary('a', { isPublic: false, packages: ['numpy'], hasDataFiles: true }),
          summary('b'),
        ])
      );
    await update();
    expect(cards()).toHaveLength(2);
    // The workspace's cards say whether each is public, and don't offer Fork.
    expect(q('.badge', cards()[0]!)!.textContent!.trim()).toBe('Private');
    expect(q('[data-testid="card-fork"]', cards()[0]!)).toBeNull();
    expect(q('[data-testid="gallery-filters"]')!.getAttribute('aria-label')).toBe(
      'Filter the simulations'
    );

    click('filter-numpy');
    const first = http.expectOne('/api/workspaces/acme/simulations?limit=24&packages=numpy');
    click('filter-data');
    http
      .expectOne('/api/workspaces/acme/simulations?limit=24&packages=numpy&hasDataFiles=true')
      .flush(listPage([]));
    // The older answer comes last, and is dropped.
    first.flush(listPage([summary('a')]));
    await update();
    expect(element.textContent).toContain('Nothing matches');
    expect(element.textContent).toContain('No simulation in Acme uses all of them.');

    click('clear-filters');
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([summary('b')]));
    await update();
    expect(cards().map((card) => card.dataset['simulationId'])).toEqual(['b']);
    http.verify();
  });

  it('drops stale searches and clears all filters on a workspace switch', async () => {
    vi.useFakeTimers();
    try {
      const { http, fixture, update, click, cards } = render('workspace');
      const page = fixture.componentInstance;
      http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([summary('a')]));
      await update();
      click('filter-data');
      const old = http.expectOne('/api/workspaces/acme/simulations?limit=24&hasDataFiles=true');
      page.search('secret');
      page.workspaces.setWorkspaces([testWorkspace({ slug: 'lab', id: 'other-team' })]);
      page.workspaces.select('lab');
      await update();
      http.expectOne('/api/workspaces/lab/simulations?limit=24').flush(listPage([]));
      old.flush(listPage([summary('a')]));
      await update();
      expect(cards()).toHaveLength(0);
      vi.advanceTimersByTime(500);
      expect(page.query()).toBe('');
      expect(page.activeFilters()).toBe(0);
      http.verify();
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates what the dialog hands over, private, and keeps the description for Chaox AI', async () => {
    const { http, fixture, update, click, q } = render('workspace');
    const page = fixture.componentInstance;
    const router = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([]));
    await update();
    click('create-simulation');
    expect(q('[data-testid="new-simulation"]')).not.toBeNull();

    page.onCreate({ name: 'Rabbits', prompt: 'Rabbits and foxes' });
    const create = http.expectOne('/api/workspaces/acme/simulations');
    expect(create.request.body).toEqual({ name: 'Rabbits', isPublic: false });
    create.flush({ id: 'new-id' });
    await update();

    expect(router).toHaveBeenCalledWith(['/w', 'acme', 'simulations', 'new-id']);
    expect(TestBed.inject(AiStateService).takeOpening('new-id')).toBe('Rabbits and foxes');
  });

  it('keeps a delayed creation in its original team when switching workspaces', async () => {
    const { http, fixture, update, cards } = render('workspace');
    const page = fixture.componentInstance;
    const router = vi.spyOn(TestBed.inject(Router), 'navigate');
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([]));
    page.openCreateModal();
    page.onCreate({ name: 'Test' });
    const create = http.expectOne('/api/workspaces/acme/simulations');
    expect(create.request.method).toBe('POST');
    page.workspaces.setWorkspaces([testWorkspace({ slug: 'lab', id: 'other-team' })]);
    page.workspaces.select('lab');
    await update();
    expect(page.showCreateModal()).toBe(false);
    http.expectOne('/api/workspaces/lab/simulations?limit=24').flush(listPage([summary('b')]));
    create.flush({ id: 'new-id' });
    await update();
    expect(router).not.toHaveBeenCalled();
    expect(cards().map((card) => card.dataset['simulationId'])).toEqual(['b']);
    http.verify();
  });

  it('reports a failed workspace load and lets the user retry it', async () => {
    const { http, update, click, element, cards, q, render: show } = render('workspace');
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(
      { detail: 'Try later' },
      {
        status: 429,
        statusText: 'Too Many Requests',
      }
    );
    await update();
    expect(element.textContent).toContain('Try later');
    expect(element.textContent).not.toContain('No simulations yet');
    q<HTMLButtonElement>('app-load-error button')!.click();
    show();
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([summary('a')]));
    await update();
    expect(cards()).toHaveLength(1);
    expect(element.textContent).not.toContain('Try later');
    http.verify();
  });

  it('has no filters while the workspace has no simulations', async () => {
    const { http, update, q, element } = render('workspace');
    http.expectOne('/api/workspaces/acme/simulations?limit=24').flush(listPage([]));
    await update();
    expect(q('[data-testid="gallery-filters"]')).toBeNull();
    expect(element.textContent).toContain('No simulations yet');
  });
});
