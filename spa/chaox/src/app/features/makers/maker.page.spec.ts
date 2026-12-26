import { HttpTestingController } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { listPage } from '@/api/types.testing';
import { answered, provideTestChaox } from '@/core/testing';
import { MakerPage } from './maker.page';

const profile = {
  id: 'ws_lab',
  kind: 'team',
  handle: 'lab',
  name: 'The Lab',
  picture: null,
  bio: null,
  links: [],
  team: null,
  followers: 2,
  following: 0,
  youFollow: false,
  hidden: false,
  editUrl: null,
};

describe('MakerPage', () => {
  async function render(status = 200) {
    TestBed.configureTestingModule({ imports: [MakerPage], providers: [provideTestChaox()] });
    const fixture = TestBed.createComponent(MakerPage);
    fixture.componentRef.setInput('handle', 'lab');
    fixture.detectChanges();
    const http = TestBed.inject(HttpTestingController);
    const update = async () => {
      await answered();
      TestBed.tick();
      fixture.detectChanges();
    };
    const request = http.expectOne('/api/profiles/lab');
    if (status === 200) request.flush(profile);
    else request.flush({}, { status, statusText: 'Not Found' });
    await update();
    return { http, update, element: fixture.nativeElement as HTMLElement };
  }

  it('shows who it is, with what they made public', async () => {
    const { http, update, element } = await render();
    http.expectOne('/api/simulations?limit=24&author=ws_lab').flush(
      listPage([
        {
          id: 'sim-1',
          workspaceId: 'ws-1',
          createdByUserId: 'u-1',
          name: 'Orbits',
          createdAtUtc: '2026-11-20T10:00:00Z',
          versionCount: 1,
          publishedVersionCount: 1,
          isPublic: true,
        },
      ])
    );
    await update();

    expect(element.querySelector('h1')!.textContent).toBe('The Lab');
    const link = element.querySelector('[data-testid="maker-card"] h3 a')!;
    expect(link.textContent).toBe('Orbits');
    expect(link.getAttribute('href')).toBe('/simulations/sim-1');
  });

  it('asks for nothing else when there is nobody', async () => {
    const { http, element } = await render(404);

    expect(element.querySelector('h1')!.textContent).toContain('There is no @lab here');
    http.expectNone(() => true);
  });
});
