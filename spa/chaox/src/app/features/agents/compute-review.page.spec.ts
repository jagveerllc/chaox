import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import type { ComputeReview } from '@/api/types';
import { ComputeReviewPage } from './compute-review.page';

const id = '23e45678-c4aa-4689-8abb-012345678901';
const simulationId = 'a3e45678-c4aa-4689-8abb-012345678901';
const api = '/api/mcp/reviews/' + id;
const result = `${location.origin}/simulations/${simulationId}?sweep=983ab42d-1012-4789-8abb-012345678901`;

function pending(overrides: Partial<ComputeReview> = {}): ComputeReview {
  return {
    id,
    simulationId,
    simulation: 'Adaptive traffic lights',
    clientName: 'Claude',
    kind: 'sweep',
    workspace: 'City planning',
    workspaceSlug: 'city-planning',
    version: 4,
    runCount: 18,
    parameters: {
      settings: { seeds: [1, 2, 3], steps: 600, axes: { duration: [1, 2, 3, 4, 5, 6] } },
      limitsPerRun: { cpuMillicores: 1500, memoryMb: 512, timeLimitSeconds: 60 },
      attachedFiles: 2,
    },
    status: 'pending',
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    url: null,
    ...overrides,
  };
}

function render(key = id, enabled = true) {
  const paramMap = new BehaviorSubject(convertToParamMap({ id: key }));
  const auth = new StubAuthProvider().signIn();
  TestBed.configureTestingModule({
    providers: [
      provideTestChaox({
        features: { connectors: enabled },
        auth,
      }),
      { provide: ActivatedRoute, useValue: { paramMap } },
    ],
  });
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(ComputeReviewPage);
  const update = () => fixture.detectChanges();
  update();
  const element = fixture.nativeElement as HTMLElement;
  const button = (testId: string) =>
    element.querySelector<HTMLButtonElement>('[data-testid="' + testId + '"]');
  return { auth, paramMap, http, fixture, element, button, update };
}

describe('assistant compute review', () => {
  afterEach(() => TestBed.inject(HttpTestingController).verify());

  it('shows only the decision when an assistant connection has been revoked', () => {
    const { http, element, update, button } = render();
    http.expectOne(api).flush({ id, status: 'approved', receiptOnly: true });
    update();
    expect(element.textContent).toContain('approved');
    expect(button('approve')).toBeNull();
    expect(element.querySelector('a[href*="/simulations/"]')).toBeNull();
  });

  it('reads first and shows size, workspace, model, limits and parameters before one explicit decision', () => {
    const { http, element, update, button } = render();
    http.expectOne({ method: 'GET', url: api }).flush(pending());
    update();
    expect(element.textContent).toContain('City planning');
    expect(element.textContent).toContain('Adaptive traffic lights');
    expect(element.textContent).toContain('v4');
    expect(element.textContent).toContain('600');
    expect(element.textContent).toContain('60 seconds per run');
    expect(element.textContent).toContain('1.5 vCPU');
    expect(button('approve')?.textContent).toContain('18 runs');
    http.expectNone((req) => req.method === 'POST');
    button('approve')!.click();
    button('approve')!.click();
    update();
    expect(button('reject')?.disabled).toBe(true);
    const decision = http.expectOne({ method: 'POST', url: api + '/approve' });
    expect(decision.request.body).toEqual({});
    decision.flush(pending({ status: 'approved', url: result }));
    update();
    expect(button('approve')).toBeNull();
    expect(element.querySelector<HTMLAnchorElement>('a.btn')?.href).toBe(result);
  });

  it('shows what changes while the run goes on, outside the closed settings', () => {
    const { http, element, update } = render();
    const item = pending({ kind: 'run', runCount: 1 });
    const changes = [{ step: 120, params: { density: 0.6, wind: 'north' } }];
    item.parameters.settings = { params: { density: 0.4 }, changes };
    http.expectOne(api).flush(item);
    update();
    expect(element.querySelector('[data-testid="review-changes"]')?.textContent).toContain(
      'step 120: density = 0.6, wind = north'
    );
  });

  it('rejects single runs without approving them', () => {
    const { http, element, update, button } = render();
    const item = pending({ kind: 'run', runCount: 1 });
    http.expectOne(api).flush(item);
    update();
    expect(button('approve')?.textContent?.trim()).toBe('Approve 1 run');
    button('reject')!.click();
    http.expectOne({ method: 'POST', url: api + '/reject' }).flush({ ...item, status: 'rejected' });
    update();
    expect(element.textContent).toContain('No runs started');
    expect(button('approve')).toBeNull();
  });

  it('hides decisions on expired, already consumed, failed or inconsistent proposals', () => {
    const { http, element, update, button, fixture } = render();
    for (const review of [
      pending({ expiresAt: '2000-01-01T00:00:00Z' }),
      pending({ status: 'approved', url: 'https://untrusted.example/redirect' }),
      pending({ status: 'failed' }),
      pending({ runCount: 0 }),
      pending({ kind: 'run', runCount: 5 }),
      pending({
        parameters: {
          ...pending().parameters,
          limitsPerRun: { ...pending().parameters.limitsPerRun, timeLimitSeconds: 0 },
        },
      }),
      pending({ id: simulationId }),
    ]) {
      http.expectOne(api).flush(review);
      update();
      expect(button('approve')).toBeNull();
      expect(element.querySelector('a.btn')).toBeNull();
      fixture.componentInstance.load();
    }
    http.expectOne(api).flush(pending({ status: 'expired' }));
    update();
    expect(button('reject')).toBeNull();
  });

  it('cancels stale requests on navigation and blocks decisions after switching accounts', () => {
    const { http, paramMap, update, button, auth, fixture } = render();
    const stale = http.expectOne(api);
    paramMap.next(convertToParamMap({ id: simulationId }));
    update();
    expect(stale.cancelled).toBe(true);
    http.expectOne('/api/mcp/reviews/' + simulationId).flush(pending({ id: simulationId }));
    update();
    expect(button('approve')).not.toBeNull();
    auth.signIn({ sub: 'someone-else' });
    fixture.componentInstance.decide('approve');
    update();
    expect(button('approve')).toBeNull();
    http
      .expectOne({ method: 'GET', url: '/api/mcp/reviews/' + simulationId })
      .flush({}, { status: 403, statusText: 'Forbidden' });
  });

  it('recovers from a lost approval response by checking status without repeating the action', () => {
    const { http, element, update, button } = render();
    http.expectOne(api).flush(pending());
    update();
    button('approve')!.click();
    http.expectOne(api + '/approve').error(new ProgressEvent('offline'));
    update();
    expect(button('approve')).toBeNull();
    element.querySelector('button')!.click();
    http.expectOne({ method: 'GET', url: api }).flush(pending({ status: 'approved', url: result }));
    update();
    expect(element.textContent).toContain('Approved');
  });

  it('does not fetch an invalid link', () => {
    expect(render('../').element.textContent).toContain('invalid');
  });

  it('does not fetch when unavailable', () => {
    expect(render(id, false).element.textContent).toContain('aren’t enabled');
  });
});
