import { HttpTestingController, type TestRequest } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import { provideTestChaox } from '@/core/testing';
import { fakePlayerPages } from '@/player/player.testing';
import { GuideLiveComponent } from './guide-live.component';
import type { LiveLink } from './guide-parts';
import {
  METRICS_CSV,
  RECORDING_READER,
  RUN_JSON,
  SWEEP_RESULTS,
  guideRun,
  guideSweep,
} from './guide.testing';

const settle = () => new Promise((resolve) => setTimeout(resolve));
const link = (key: string, more: Partial<LiveLink> = {}): LiveLink => ({
  label: '',
  key,
  metric: null,
  ...more,
});

/** The links' part of a guide for a visitor without an account. `answers` says what each link may ask for. */
async function open(links: LiveLink[], answers: Record<string, Record<string, unknown>>) {
  TestBed.configureTestingModule({
    imports: [GuideLiveComponent],
    providers: [
      provideTestChaox({ auth: new StubAuthProvider(), workspaces: null }),
      provideRouter([]),
      RECORDING_READER,
    ],
  });
  const fixture = TestBed.createComponent(GuideLiveComponent);
  fixture.componentRef.setInput('links', links);
  const http = TestBed.inject(HttpTestingController);
  const answer = (request: TestRequest) => {
    const key = request.request.headers.get('X-Chaox-Link')!;
    const body = answers[key]?.[request.request.url];
    if (body === undefined) request.flush({}, { status: 404, statusText: 'Not Found' });
    else request.flush(body as object);
  };
  // Each answer leads to the next request.
  for (let i = 0; i < 10; i++) {
    fixture.detectChanges();
    http.match((request) => request.headers.has('X-Chaox-Link')).forEach(answer);
    await settle();
  }
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const part = <T extends HTMLElement = HTMLElement>(id: string) =>
    element.querySelector<T>(`[data-testid="${id}"]`);
  return { fixture, element, http, part };
}

const recorded = (id: string, name?: string) => ({
  '/api/shared': { kind: 'run', runId: id, sweepId: null },
  [`/api/runs/${id}`]: guideRun({ id, name }),
  [`/api/runs/${id}/files/run.json`]: RUN_JSON,
  [`/api/runs/${id}/files/metrics.csv`]: METRICS_CSV,
});
const swept = {
  '/api/shared': { kind: 'sweep', runId: null, sweepId: 'sweep-1' },
  '/api/sweeps/sweep-1': guideSweep(),
  '/api/sweeps/sweep-1/results': SWEEP_RESULTS,
};

describe('GuideLiveComponent', () => {
  it('keeps the displayed step during a seek and clears it when the player restarts', async () => {
    const { fixture, element } = await open([link('a.1')], { 'a.1': recorded('run-a') });
    const [page] = fakePlayerPages(element);
    const scene = element.querySelector('app-linked-scene')!;
    page.ready();
    fixture.detectChanges();
    const seek = () =>
      page
        .sent('control')
        .filter((m) => m['action'] === 'seek')
        .at(-1)!;
    const first = seek()['id'];
    page.say({ type: 'seeked', id: first, step: 0, t: 0 });
    fixture.detectChanges();
    expect(scene.textContent).toContain('Step 0');

    element.querySelector<HTMLButtonElement>('button[aria-label="Next interval"]')!.click();
    fixture.detectChanges();
    const next = seek()['id'];
    expect(next).not.toBe(first);
    expect(scene.textContent).toContain('Step 0');
    expect(scene.textContent).not.toContain('Loading');
    page.say({ type: 'seeked', id: next, step: 1, t: 0.5 });
    fixture.detectChanges();
    expect(scene.textContent).toContain('Step 1');
    page.ready();
    fixture.detectChanges();
    expect(scene.textContent).toContain('Loading frame');
  });

  it('plays the runs of a paragraph side by side, each opened with its own link', async () => {
    const { part, fixture } = await open(
      [link('a.1', { label: 'Weak', metric: 'speed' }), link('b.2')],
      { 'a.1': recorded('run-a'), 'b.2': recorded('run-b', 'Strong wind') }
    );
    const runs = part('guide-runs')!;
    expect(runs.querySelectorAll('app-linked-scene')).toHaveLength(2);
    const links = Array.from(runs.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links.map((a) => [a.textContent!.trim(), a.getAttribute('href')])).toEqual([
      ['Weak', '/shared#a.1'],
      ['Strong wind', '/shared#b.2'],
    ]);

    const metric = part<HTMLSelectElement>('guide-metric')!;
    expect(metric.value).toBe('speed');
    const chart = () => runs.querySelector('app-compare-chart')!.textContent;
    expect(chart()).toContain('speed');
    metric.value = 'order';
    metric.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(chart()).toContain('order');
  });

  it('draws a sweep with the metric that the author chose', async () => {
    const { part } = await open([link('c.3', { label: 'Peak by beta', metric: 'last' })], {
      'c.3': swept,
    });
    const sweep = part('guide-sweep')!;
    expect(sweep.textContent).toContain('Peak by beta');
    expect(sweep.querySelector('svg')).not.toBeNull();
    expect(sweep.textContent).not.toContain('Click a point');
    expect(
      Array.from(sweep.querySelectorAll('select')).some((select) => select.value === 'last')
    ).toBe(true);
    expect(sweep.querySelector('a')!.getAttribute('href')).toBe('/shared#c.3');
  });

  it('says what is gone, and leaves what it cannot draw as a link', async () => {
    const { element, part } = await open(
      [link('off.1', { label: 'Weak' }), link('draft.2', { label: 'The draft' }), link('b.2')],
      {
        'draft.2': { '/api/shared': { kind: 'draft', runId: null, sweepId: null } },
        'b.2': recorded('run-b'),
      }
    );
    expect(part('guide-gone')!.textContent).toContain("“Weak” isn't available any more.");
    expect(element.querySelector('a[href="/shared#draft.2"]')!.textContent).toBe('The draft');
    expect(element.querySelectorAll('app-linked-scene')).toHaveLength(1);
  });

  it('offers another try when something else goes wrong', async () => {
    const { element, http, fixture } = await open([], {});
    fixture.componentRef.setInput('links', [link('a.1')]);
    fixture.detectChanges();
    http
      .expectOne('/api/shared')
      .flush({ detail: 'Slow down.' }, { status: 429, statusText: 'Too Many Requests' });
    await settle();
    fixture.detectChanges();
    expect(element.textContent).toContain('Slow down.');
    element.querySelector<HTMLButtonElement>('app-load-error button')!.click();
    fixture.detectChanges();
    http.expectOne('/api/shared');
  });
});
