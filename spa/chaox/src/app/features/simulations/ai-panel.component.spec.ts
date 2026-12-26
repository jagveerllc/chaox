import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { EventStreams } from '@jagveerllc/platform/http';
import type { Workspace } from '@jagveerllc/platform/shell';
import { Subject } from 'rxjs';
import type { AgentEvent, AgentTurnRequest, AgentVerification } from '@/api/types';
import type { Settings } from '@/core/settings';
import { provideTestChaox, testWorkspace } from '@/core/testing';
import { AiPanelComponent } from './ai-panel.component';

const EDITOR = 'import chaox as cx\n\n\ndef setup(sim):\n    sim.x = 0\n';
const PROPOSED =
  'import chaox as cx\n\n\ndef setup(sim):\n    sim.x = 1\n\n\ndef step(sim, dt):\n    sim.x += 1\n';
const HELIUM = { id: 'helium', name: 'Helium', usageMultiplier: 1, default: true };
const NEON = { id: 'neon', name: 'Neon', usageMultiplier: 2 };

function render(settings: Partial<Settings> = {}, workspace: Workspace = testWorkspace()) {
  localStorage.clear();
  const requests: AgentTurnRequest[] = [];
  let events = new Subject<AgentEvent>();
  const streams = {
    send: (_url: string, request: AgentTurnRequest) => {
      requests.push(request);
      events = new Subject();
      return events;
    },
  };
  TestBed.configureTestingModule({
    imports: [AiPanelComponent],
    providers: [
      provideTestChaox({
        settings: { ai: { models: [HELIUM] }, ...settings },
        workspaces: [workspace],
      }),
      { provide: EventStreams, useValue: streams },
    ],
  });
  const fixture = TestBed.createComponent(AiPanelComponent);
  const context = (code: string) =>
    fixture.componentRef.setInput('context', { code, simulationId: 'sim-1' });
  context(EDITOR);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const query = <T extends HTMLElement = HTMLButtonElement>(id: string) =>
    element.querySelector<T>(`[data-testid="${id}"]`);
  const text = (id: string) => query(id)?.textContent?.replace(/\s+/g, ' ').trim();
  return {
    fixture,
    requests,
    query,
    text,
    context: (code: string) => {
      context(code);
      fixture.detectChanges();
    },
    ask: (question: string) => {
      const box = query<HTMLTextAreaElement>('assistant-input')!;
      box.value = question;
      box.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      query('assistant-send')!.click();
      fixture.detectChanges();
    },
    receive: (...sent: AgentEvent[]) => {
      for (const event of sent) events.next(event);
      fixture.detectChanges();
    },
    fail: (problem: object) => {
      events.error(new HttpErrorResponse({ status: 402, error: problem }));
      fixture.detectChanges();
    },
  };
}

describe('AiPanelComponent', () => {
  it('sends the question with what the editor shows', () => {
    const view = render();
    view.ask('A random walk');
    expect(view.requests).toEqual([
      {
        messages: [{ role: 'user', content: 'A random walk' }],
        context: { code: EDITOR, simulationId: 'sim-1' },
      },
    ]);
  });

  it('shows the newest code with its changes to the editor, and hands it over', () => {
    const view = render();
    const applied: string[] = [];
    view.fixture.componentInstance.apply.subscribe((code) => applied.push(code));
    const code = (source: string, verified: AgentVerification): AgentEvent => ({
      event: 'code',
      data: { source, explanation: 'Now it steps.', verified, final: true },
    });
    view.ask('A walk');
    view.receive(code(PROPOSED, 'ran'), { event: 'done', data: { reason: 'code' } });

    expect(view.text('ai-code')).toContain('Checked and ran');
    expect(view.text('ai-code')).toContain('Now it steps.');
    expect(view.text('diff-summary')).toBe('5 lines added, 1 removed');

    view.query('ai-apply')!.click();
    view.context(PROPOSED);
    expect(applied).toEqual([PROPOSED]);
    expect(view.query('ai-apply')!.disabled).toBe(true);
    expect(view.text('ai-apply')).toBe('In the editor');

    // Newer code takes its place, and what was applied is in the history.
    view.ask('Slower');
    view.receive(code(EDITOR, 'none'));
    expect(view.requests[1].messages[1].content).toContain('applied to the editor');
    const element = view.fixture.nativeElement as HTMLElement;
    expect(element.querySelectorAll('[data-testid="ai-code"]')).toHaveLength(2);
    expect(element.querySelectorAll('[data-testid="ai-apply"]')).toHaveLength(1);
  });

  it('sends a sweep that was approved outside the conversation, once', () => {
    const view = render();
    const proposedSweep = { runs: 4, arguments: { code: EDITOR, axes: { n: [1, 2] }, seeds: 2 } };
    view.ask('Sweep the rate');
    view.receive({
      event: 'step',
      data: { id: 's1', tool: 'sweep', status: 'ok', summary: 'Review 4 runs', proposedSweep },
    });
    expect(view.requests[0].approvedSweep).toBeUndefined();
    expect(view.query('approve-sweep')).toBeNull();

    view.receive({ event: 'done', data: { reason: 'answer' } });
    const approve = view.query('approve-sweep')!;
    expect(approve.textContent).toContain('4 server runs');
    approve.click();
    approve.click();
    view.fixture.detectChanges();
    expect(view.requests).toHaveLength(2);
    expect(view.requests[1].approvedSweep).toEqual(proposedSweep);
    expect(view.query('approve-sweep')).toBeNull();
  });

  it('links to the frames that show what it found', () => {
    const view = render();
    view.ask('When does it peak?');
    view.receive({
      event: 'step',
      data: {
        id: 's1',
        tool: 'inspect_metric',
        status: 'ok',
        summary: 'Checked',
        evidence: [{ label: 'Maximum · 2', url: '/simulations/sim-1?run=r1&step=2' }],
      },
    });
    const link = view.query<HTMLElement>('assistant-sources')!.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/simulations/sim-1?run=r1&step=2');
  });

  it('offers its run to watch once the answer is there', () => {
    const view = render();
    const watched: string[] = [];
    view.fixture.componentInstance.watch.subscribe((id) => watched.push(id));
    view.ask('A walk');
    view.receive({ event: 'run', data: { runId: 'run-1', status: 'completed' } });
    expect(view.query('ai-watch')).toBeNull();
    view.receive({ event: 'done', data: { reason: 'answer' } });
    view.query('ai-watch')!.click();
    expect(watched).toEqual(['run-1']);
  });

  it('asks again in the place of a turn that failed', () => {
    const view = render();
    view.ask('A walk');
    view.fail({
      type: 'usage-limit',
      detail: 'No usage left.',
      links: { usage: 'https://account.example/usage' },
    });
    const alert = (view.fixture.nativeElement as HTMLElement).querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('No usage left.');
    expect(alert.querySelector('a')!.href).toContain('https://account.example/usage');

    view.query('assistant-retry')!.click();
    view.fixture.detectChanges();
    expect(view.requests[1].messages).toEqual([{ role: 'user', content: 'A walk' }]);
    expect(
      (view.fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="assistant-turn"]')
    ).toHaveLength(1);
  });

  it('says what an answer used, and when a limit ended it', () => {
    const view = render({ ai: { models: [HELIUM, NEON] } });
    view.ask('A walk');
    view.receive(
      {
        event: 'usage',
        data: { promptTokens: 1200, completionTokens: 300, modelCalls: 2, model: 'neon' },
      },
      { event: 'done', data: { reason: 'time-budget' } }
    );
    expect(view.text('assistant-turn')).toContain('2 model calls · 1.5k tokens · Neon');
    expect(view.text('assistant-turn')).toContain('ran out of time');
  });

  it("says so when it can't check or run what it writes", () => {
    expect(render().query('ai-notice')).toBeNull();
    TestBed.resetTestingModule();

    const entitlements = { tier: 't', features: ['ai'], limits: {}, included: true };
    expect(render({}, testWorkspace({ entitlements })).text('ai-notice')).toContain(
      "checks its code but can't run it"
    );
    TestBed.resetTestingModule();

    const off = render({ runs: { onServer: false } as Settings['runs'] });
    expect(off.text('ai-notice')).toContain("can't check or run");
  });
});
