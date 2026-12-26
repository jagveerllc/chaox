import { answered, provideTestChaox, testWorkspace } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpTestingController } from '@angular/common/http/testing';
import type { Sweep } from '@/api/types';
import type { WorkspaceRole } from '@jagveerllc/platform/shell';
import { listPage } from '@/api/types.testing';
import { ScratchSweepsComponent } from './scratch-sweeps.component';

function sweep(overrides: Partial<Sweep> = {}): Sweep {
  return {
    id: 'sw-1',
    simulationId: null,
    simulationVersionId: null,
    workspaceId: 'ws-1',
    createdByUserId: 'u1',
    origin: 'mcp',
    status: 'running',
    codeSha256: 'abc',
    spec: {
      axes: { beta: { from: 0.1, to: 0.9, count: 5 } },
      mode: 'random',
      samples: 10,
      seeds: 2,
    },
    total: 20,
    done: 5,
    failed: 0,
    createdAtUtc: '2026-11-05T10:00:00Z',
    startedAtUtc: null,
    completedAtUtc: null,
    ...overrides,
  };
}

function render(role: WorkspaceRole = 'Member') {
  TestBed.configureTestingModule({
    imports: [ScratchSweepsComponent],
    providers: [provideTestChaox({ workspaces: [testWorkspace({ role })] })],
  });
  const fixture = TestBed.createComponent(ScratchSweepsComponent);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const http = TestBed.inject(HttpTestingController);
  const update = async () => {
    await answered();
    TestBed.tick();
    fixture.detectChanges();
  };
  const list = () =>
    http.expectOne(
      (req) => req.url === '/api/workspaces/acme/sweeps' && req.params.get('scratch') === 'true'
    );
  const query = <T extends HTMLElement = HTMLElement>(testId: string) =>
    element.querySelector<T>(`[data-testid="${testId}"]`);
  return { fixture, component: fixture.componentInstance, element, http, update, list, query };
}

describe('ScratchSweepsComponent', () => {
  it("lists the workspace's scratch sweeps", async () => {
    const view = render();
    view.list().flush(
      listPage([
        sweep({
          id: 'sw-2',
          status: 'completed',
          origin: 'ai',
          createdAtUtc: '2026-11-05T12:00:00Z',
        }),
        sweep(),
      ])
    );
    await view.update();

    const items = Array.from(
      view.element.querySelectorAll<HTMLElement>('[data-testid="agent-sweep"]')
    );
    expect(items.map((i) => i.getAttribute('data-sweep-id'))).toEqual(['sw-2', 'sw-1']);
    expect(items[1].textContent).toContain('via MCP');
    expect(items[1].textContent).toContain('20 runs: 10 samples × 2 seeds · 5/20 done');
    expect(items[1].textContent).toContain('beta: 0.1 to 0.9 · 10 random samples · 2 seeds');
    expect(items[0].textContent).toContain('via AI');
  });

  it("says how many of a canceled sweep's runs have a result, not that they are done", async () => {
    const view = render();
    view.list().flush(listPage([sweep({ status: 'canceled', total: 8, done: 3, failed: 3 })]));
    await view.update();

    const progress = view.query('sweep-row-progress')!.textContent!.replace(/\s+/g, ' ');
    expect(progress).toContain('0/8 with a result · 3 without a result · 5 not run');
    expect(progress).not.toContain('done');
  });

  it('shows nothing when there are none', async () => {
    const view = render();
    view.list().flush(listPage([]));
    await view.update();
    expect(view.query('agent-sweeps')).toBeNull();
    expect(view.element.textContent!.trim()).toBe('');
  });

  it('says when they could not be loaded', async () => {
    const view = render();
    view.list().flush({ message: 'down' }, { status: 429, statusText: 'Too Many Requests' });
    await view.update();
    expect(view.element.querySelector('[role="alert"]')!.textContent).toContain(
      "The agent sweeps couldn't be loaded"
    );
  });

  it('opens a sweep in a dialog, which Escape closes', async () => {
    const view = render();
    view.list().flush(listPage([sweep()]));
    await view.update();

    view.query<HTMLButtonElement>('open-sweep')!.click();
    await view.update();
    expect(view.query('sweep-dialog')).not.toBeNull();
    view.http.expectOne('/api/sweeps/sw-1').flush(sweep({ done: 7 }));
    view.http.expectOne((req) => req.url === '/api/sweeps/sw-1/results').flush({ rows: [] });
    await view.update();
    // The open sweep's progress reaches the list.
    expect(view.component.sweeps()[0].done).toBe(7);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await view.update();
    expect(view.query('sweep-dialog')).toBeNull();
  });

  it('lets Members delete a sweep after asking', async () => {
    const member = render('Member');
    member.list().flush(listPage([sweep({ status: 'completed' })]));
    await member.update();
    member.query<HTMLButtonElement>('delete-sweep')!.click();
    await member.update();
    member.query<HTMLButtonElement>('confirm')!.click();
    member.http
      .expectOne({ method: 'DELETE', url: '/api/sweeps/sw-1' })
      .flush(null, { status: 204, statusText: 'No Content' });
    await member.fixture.whenStable();
    await member.update();
    expect(member.query('agent-sweep')).toBeNull();
  });

  it("doesn't offer delete to Viewers", async () => {
    const viewer = render('Viewer');
    viewer.list().flush(listPage([sweep({ status: 'completed' })]));
    await viewer.update();
    expect(viewer.query('delete-sweep')).toBeNull();
    expect(viewer.query('open-sweep')).not.toBeNull();
  });
});
