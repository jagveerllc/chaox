import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ConfirmService } from '@jagveerllc/platform/ui';
import type { OwnComment } from '@/api/types';
import { answered, provideTestChaox } from '@/core/testing';
import { OwnCommentsPage } from './own-comments.page';

const own = (overrides: Partial<OwnComment> = {}): OwnComment => ({
  id: 'c1',
  on: 'run',
  simulation: 'Orbits',
  url: '/simulations/sim-1?run=run-1&comments=1',
  text: 'Look here',
  step: 12,
  createdAt: '2026-12-23T10:00:00Z',
  hidden: false,
  ...overrides,
});

describe('OwnCommentsPage', () => {
  it('links to where a comment is, and deletes one that is out of reach', async () => {
    TestBed.configureTestingModule({ providers: [provideTestChaox()] });
    vi.spyOn(TestBed.inject(ConfirmService), 'ask').mockResolvedValue(true);
    const fixture = TestBed.createComponent(OwnCommentsPage);
    document.body.append(fixture.nativeElement);
    const element = fixture.nativeElement as HTMLElement;
    const http = TestBed.inject(HttpTestingController);
    const settle = async () => {
      fixture.detectChanges();
      await answered();
      fixture.detectChanges();
    };
    http.expectOne('/api/comments').flush({
      items: [
        own(),
        own({ id: 'c2', on: 'draft', simulation: null, url: null }),
        own({ id: 'c3', on: 'sweep', url: '/shared?comments=1#key.sig' }),
      ],
      nextCursor: null,
    });
    await settle();
    const rows = [...element.querySelectorAll('li')];
    expect(
      rows.map((row) => row.querySelector('p')!.textContent.trim().replace(/\s+/g, ' '))
    ).toEqual(['A run of Orbits', "A draft that you can't open any more", 'A sweep of Orbits']);
    expect(rows.map((row) => row.querySelector('a')?.getAttribute('href'))).toEqual([
      '/simulations/sim-1?run=run-1&comments=1',
      undefined,
      '/shared?comments=1#key.sig',
    ]);

    [...rows[1].querySelectorAll('button')].find((b) => b.textContent.trim() === 'Delete')!.click();
    await settle();
    http.expectOne({ method: 'DELETE', url: '/api/comments/c2' }).flush(null);
    await settle();
    expect(element.querySelectorAll('li')).toHaveLength(2);
    expect(document.activeElement).toBe(element.querySelector('h1'));
  });
});
