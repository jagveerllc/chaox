import { provideTestChaox } from '@/core/testing';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { HttpTestingController } from '@angular/common/http/testing';
import { Subject } from 'rxjs';
import { StubAuthProvider } from '@jagveerllc/platform/testing';
import { AuthService } from '@jagveerllc/platform/auth';
import { EventStreams } from '@jagveerllc/platform/http';
import { AiModelChoice } from '@jagveerllc/platform/shell';
import type { AgentEvent, AgentTurnRequest } from '@/api/types';
import {
  AiStateService,
  MAX_HISTORY_MESSAGES,
  RUN_REFRESH_DELAY_MS,
  SAVE_DELAY_MS,
} from './ai-state.service';

const MODELS = [
  { id: 'helium', name: 'Helium', usageMultiplier: 1, default: true },
  { id: 'neon', name: 'Neon', usageMultiplier: 2, default: false },
];

function setup(auth = new StubAuthProvider().signIn()) {
  const streams: Subject<AgentEvent>[] = [];
  const requests: AgentTurnRequest[] = [];
  const send = vi.fn((_url: string, request: AgentTurnRequest) => {
    requests.push(request);
    const stream = new Subject<AgentEvent>();
    streams.push(stream);
    return stream.asObservable();
  });
  TestBed.configureTestingModule({
    providers: [
      provideTestChaox({ settings: { ai: { models: MODELS } }, auth }),
      { provide: EventStreams, useValue: { send } },
    ],
  });
  return { state: TestBed.inject(AiStateService), streams, requests, send };
}

const problem = (status: number, type: string, detail: string, links = {}) =>
  new HttpErrorResponse({ status, error: { type, status, detail, links } });

const CODE = 'import chaox as cx\n';

function finish(stream: Subject<AgentEvent>, text: string, code?: string): void {
  stream.next({ event: 'text', data: { delta: text } });
  if (code)
    stream.next({
      event: 'code',
      data: { source: code, explanation: 'A walk.', verified: 'ran', final: true },
    });
  stream.next({ event: 'done', data: { reason: code ? 'code' : 'answer' } });
  stream.complete();
}

describe('AiStateService', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('builds a turn from its events: text, steps (updated in place), the run and the code', () => {
    const { state, streams, requests, send } = setup();

    state.send('  A walk  ', { code: '', simulationId: 'sim-1' });
    const stream = streams[0];
    stream.next({ event: 'text', data: { delta: 'Checking ' } });
    stream.next({ event: 'text', data: { delta: 'it.' } });
    stream.next({
      event: 'step',
      data: {
        id: 'step-1',
        tool: 'check_simulation',
        status: 'started',
        summary: 'checking the code',
      },
    });
    stream.next({
      event: 'step',
      data: { id: 'step-1', tool: 'check_simulation', status: 'ok', summary: 'checked ✓' },
    });
    stream.next({ event: 'run', data: { runId: 'run-1', status: 'queued' } });
    expect(state.streaming()).toBe(true);
    stream.next({ event: 'run', data: { runId: 'run-1', status: 'completed' } });
    stream.next({
      event: 'code',
      data: { source: CODE, explanation: 'A walk.', verified: 'ran', final: true },
    });
    stream.next({
      event: 'usage',
      data: { promptTokens: 900, completionTokens: 100, modelCalls: 2 },
    });
    stream.next({ event: 'done', data: { reason: 'code' } });

    expect(send.mock.calls[0][0]).toMatch(/^\/api\/workspaces\/[^/]+\/ai\/turns$/);
    expect(requests[0]).toEqual({
      messages: [{ role: 'user', content: 'A walk' }],
      context: { code: '', simulationId: 'sim-1' },
    });
    const [turn] = state.turns();
    expect(turn).toMatchObject({
      question: 'A walk',
      answer: 'Checking it.',
      runId: 'run-1',
      state: 'done',
      reason: 'code',
    });
    expect(turn.steps).toEqual([{ id: 'step-1', label: 'checked ✓', state: 'done' }]);
    expect(turn.usage).toEqual({ promptTokens: 900, completionTokens: 100, modelCalls: 2 });
    expect(state.latestRun()).toEqual({ runId: 'run-1', status: 'completed' });
    expect(state.proposal()).toMatchObject({ source: CODE, verified: 'ran', applied: false });
    expect(state.streaming()).toBe(false);
  });

  it('sends the finished turns as the history, with a note of the code and whether it was applied', () => {
    const { state, streams, requests } = setup();
    state.send('A walk', {});
    finish(streams[0], 'Here it is.', CODE);
    state.markApplied();
    state.send('Make it faster', {});
    streams[1].error(problem(404, 'feature-disabled', 'AI is disabled.'));
    state.send('Why?', {});

    expect(requests[2].messages).toEqual([
      { role: 'user', content: 'A walk' },
      {
        role: 'assistant',
        content: 'Here it is.\n\n[Proposed code, applied to the editor: A walk.]',
      },
      { role: 'user', content: 'Why?' },
    ]);
    expect(state.turns()[1]).toMatchObject({ state: 'failed', error: 'AI is disabled.' });
  });

  it('keeps the history within the caps, dropping the oldest turns', () => {
    const { state, streams, requests } = setup();
    for (let i = 0; i < 25; i++) {
      state.send(`Message ${i}`, {});
      finish(streams[i], `Answer ${i}`);
    }
    state.send('Last', {});

    const messages = requests[25].messages;
    expect(messages.length).toBeLessThanOrEqual(MAX_HISTORY_MESSAGES + 1);
    expect(messages[0]).toEqual({
      role: 'user',
      content: `Message ${25 - MAX_HISTORY_MESSAGES / 2}`,
    });
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'Last' });

    const big = 'x'.repeat(19_000);
    const { state: other, streams: more, requests: sent } = (TestBed.resetTestingModule(), setup());
    for (let i = 0; i < 5; i++) {
      other.send(big, {});
      finish(more[i], big);
    }
    other.send('Last', {});
    const characters = sent[5].messages.reduce((sum, m) => sum + m.content.length, 0);
    expect(characters).toBeLessThanOrEqual(100_000);
    expect(sent[5].messages.length).toBe(1 + 2 * 1);
  });

  it('stop aborts the turn and marks it stopped', () => {
    const { state, streams } = setup();
    state.send('A walk', {});
    expect(streams[0].observed).toBe(true);

    state.stop();

    expect(streams[0].observed).toBe(false);
    expect(state.turns()[0].state).toBe('stopped');
    expect(state.streaming()).toBe(false);
  });

  it('ignores a send while a turn runs, and shows why it failed with the links that help', () => {
    const { state, streams } = setup();
    state.send('A walk', {});
    state.send('Again', {});
    expect(streams).toHaveLength(1);

    streams[0].next({ event: 'text', data: { delta: 'Hm' } });
    streams[0].error(
      problem(402, 'usage-limit', 'No usage left.', {
        usage: 'https://account.example.com/usage',
        upgrade: 'https://account.example.com/upgrade',
      })
    );

    expect(state.turns()[0]).toMatchObject({
      state: 'failed',
      answer: 'Hm',
      error: 'No usage left.',
      links: [
        { label: 'View usage', href: expect.stringContaining('example.com/usage?') },
        { label: 'Upgrade', href: expect.stringContaining('example.com/upgrade?') },
      ],
    });
  });

  it('keeps an answer that was complete before the connection dropped', () => {
    const { state, streams } = setup();
    state.send('A walk', {});
    streams[0].next({ event: 'done', data: { reason: 'answer' } });
    streams[0].error(new HttpErrorResponse({ status: 0 }));

    expect(state.turns()[0]).toMatchObject({ state: 'done', reason: 'answer' });
  });

  it('starts over for another simulation, and keeps the conversation for the same one', () => {
    const { state, streams } = setup();
    state.bind('sim-1');
    state.send('A walk', {});
    finish(streams[0], 'Done.');

    state.bind('sim-1');
    expect(state.turns()).toHaveLength(1);
    state.bind('sim-2');
    expect(state.turns()).toHaveLength(0);
    expect(state.latestRun()).toBeNull();
  });

  it('on Stop, the run is read again until it has ended', async () => {
    vi.useFakeTimers();
    try {
      const { state, streams } = setup();
      const http = TestBed.inject(HttpTestingController);
      state.send('A walk', {});
      streams[0].next({ event: 'run', data: { runId: 'run-1', status: 'queued' } });

      state.stop();

      http.expectNone('/api/runs/run-1');
      await vi.advanceTimersByTimeAsync(RUN_REFRESH_DELAY_MS);
      http.expectOne('/api/runs/run-1').flush({ id: 'run-1', status: 'running' });
      await vi.advanceTimersByTimeAsync(RUN_REFRESH_DELAY_MS);
      http.expectOne('/api/runs/run-1').flush({ id: 'run-1', status: 'canceled' });
      await vi.advanceTimersByTimeAsync(RUN_REFRESH_DELAY_MS * 3);

      expect(state.latestRun()).toEqual({ runId: 'run-1', status: 'canceled' });
      http.verify();
    } finally {
      vi.useRealTimers();
    }
  });

  it('after an error the run is read again at once', async () => {
    const { state, streams } = setup();
    const http = TestBed.inject(HttpTestingController);
    state.send('A walk', {});
    streams[0].next({ event: 'run', data: { runId: 'run-1', status: 'running' } });
    streams[0].error(problem(502, 'ai-provider-error', 'The AI provider is unavailable.'));
    await Promise.resolve();

    http.expectOne('/api/runs/run-1').flush({ id: 'run-1', status: 'canceled' });
    await new Promise((resolve) => setTimeout(resolve));
    expect(state.latestRun()?.status).toBe('canceled');
  });

  it("keeps each simulation's conversation in this browser, and brings it back", () => {
    const { state, streams } = setup();
    state.bind('sim-1');
    state.send('A walk', {});
    streams[0].next({ event: 'run', data: { runId: 'run-1', status: 'completed' } });
    finish(streams[0], 'Done.', CODE);
    state.markApplied();
    state.bind('sim-2');
    expect(state.turns()).toHaveLength(0);

    // A reload: a new service, the same browser.
    TestBed.resetTestingModule();
    const again = setup().state;
    again.bind('sim-1');
    expect(again.turns().map((t) => [t.question, t.answer, t.state, t.code?.applied])).toEqual([
      ['A walk', 'Done.', 'done', true],
    ]);
    expect(again.latestRun()).toEqual({ runId: 'run-1', status: 'completed' });
    expect(again.history()).toHaveLength(2);

    // A new conversation forgets it here and in the browser.
    again.reset();
    expect(again.turns()).toHaveLength(0);
    TestBed.resetTestingModule();
    const third = setup().state;
    third.bind('sim-1');
    expect(third.turns()).toHaveLength(0);
  });

  it('saves a turn while it streams, so a reload brings it back stopped', () => {
    vi.useFakeTimers();
    const { state, streams } = setup();
    state.bind('sim-1');
    state.send('A walk', {});
    streams[0].next({ event: 'text', data: { delta: 'Working on it' } });
    vi.advanceTimersByTime(SAVE_DELAY_MS);

    TestBed.resetTestingModule();
    const again = setup().state;
    again.bind('sim-1');
    const [turn] = again.turns();
    expect(turn.state).toBe('stopped');
    expect(turn.answer).toBe('Working on it');
    // A new turn gets an id of its own.
    again.send('Again', {});
    expect(new Set(again.turns().map((t) => t.id)).size).toBe(2);
  });

  it('keeps conversations per person, and signing out removes them', async () => {
    const talk = (sub: string) => {
      TestBed.resetTestingModule();
      const view = setup(new StubAuthProvider().signIn({ sub }));
      view.state.bind('sim-1');
      return view;
    };
    const alice = talk('alice');
    alice.state.send('A walk', {});
    finish(alice.streams[0], 'Done.');

    const bob = talk('bob');
    expect(bob.state.turns()).toHaveLength(0);
    bob.state.send('B', {});
    finish(bob.streams[0], 'Done.');
    await TestBed.inject(AuthService).logout();
    TestBed.tick();
    window.dispatchEvent(new Event('pagehide'));

    expect(talk('bob').state.turns()).toHaveLength(0);
    expect(talk('alice').state.turns()).toHaveLength(1);
  });

  it('stops the running turn when the person signs out, and keeps nothing of it', async () => {
    const { state, streams } = setup();
    state.bind('sim-1');
    state.send('A walk', {});
    streams[0].next({ event: 'text', data: { delta: 'Checking' } });

    await TestBed.inject(AuthService).logout();
    TestBed.tick();

    expect(streams[0].observed).toBe(false);
    expect(state.turns()).toHaveLength(0);
    expect(Object.keys(localStorage).filter((key) => key.includes('sim-1'))).toEqual([]);
  });

  it('sends the model chosen on this device, and leaves the default to the server', () => {
    const { state, streams, requests } = setup();
    state.send('A walk', {});
    expect(requests[0].model).toBeUndefined();
    streams[0].next({
      event: 'usage',
      data: { promptTokens: 10, completionTokens: 5, modelCalls: 1, model: 'helium', aiTokens: 15 },
    });
    finish(streams[0], 'Done.');
    expect(state.turns()[0].usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      modelCalls: 1,
      model: 'helium',
      aiTokens: 15,
    });

    TestBed.inject(AiModelChoice).choose('neon');
    state.send('A faster walk', {});
    expect(requests[1].model).toBe('neon');
  });
});
