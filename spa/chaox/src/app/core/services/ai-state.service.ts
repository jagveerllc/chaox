import { DOCUMENT, Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { firstValueFrom, type Subscription } from 'rxjs';

import type { AssistantSource, AssistantStep, AssistantTurn } from '@jagveerllc/platform/assistant';
import { AuthService, DeviceDrafts } from '@jagveerllc/platform/auth';
import { EventStreams, asProblem, errorMessage, problemLinks } from '@jagveerllc/platform/http';
import { AiModelChoice } from '@jagveerllc/platform/shell';
import { WorkspaceService } from '@/core/workspace.service';
import { ApiService } from './api.service';
import { type Conversation, conversationName, fromDevice, toKeep } from './ai-conversations';
import type {
  AgentCode,
  AgentContext,
  AgentSweepPlan,
  AgentDoneReason,
  AgentEvent,
  AgentMessage,
  AgentTurnRequest,
  AgentUsage,
  RunStatus,
} from '@/api/types';

/** The most messages sent with a turn (the server takes 40; the new message is one of them). */
export const MAX_HISTORY_MESSAGES = 38;
/** The most characters of history sent with a turn (the server takes 100,000 with the new message). */
export const MAX_HISTORY_CHARACTERS = 70_000;
/** The longest message (the server's cap). */
export const MAX_MESSAGE_LENGTH = 20_000;
/** After a turn ends, how long between looks at its run while that is still going (the server cancels it). */
export const RUN_REFRESH_DELAY_MS = 1500;
/** While a turn streams, how often its conversation is saved (also when it ends and when the page goes). */
export const SAVE_DELAY_MS = 2000;
const RUN_REFRESH_ATTEMPTS = 5;
const ENDED_STATUSES: RunStatus[] = ['completed', 'time_limit', 'failed', 'canceled', 'error'];
const STEP_STATES = { started: 'running', ok: 'done', error: 'failed' } as const;

export interface AgentStepView extends AssistantStep {
  id: string;
  /** Runs the agent would like to start, for the person to approve. */
  proposedSweep?: AgentSweepPlan;
  /** The frames of recordings that show what the step found. */
  evidence?: AssistantSource[];
}

export interface AgentCodeView extends AgentCode {
  applied: boolean;
}

/** One turn: the person's message and what the agent did. */
export interface AgentTurnView extends AssistantTurn {
  id: number;
  answer: string;
  steps: AgentStepView[];
  /** The latest run it started. */
  runId: string | null;
  code: AgentCodeView | null;
  reason: AgentDoneReason | null;
  usage: AgentUsage | null;
}

/**
 * The AI agent's conversation for the simulation in the editor: the turns (kept here, sent with every turn as the
 * history), the turn running now, the latest run and the latest code. It outlives the panel, so leaving the panel
 * doesn't stop a turn; {@link bind} switches to another simulation's conversation and {@link stop} aborts the turn (the
 * server then stops and cancels its runs). Each simulation's conversation is kept on this device like any draft, so a
 * reload or a visit within a week picks it up again; {@link reset} forgets it.
 */
@Injectable({ providedIn: 'root' })
export class AiStateService {
  private readonly streams = inject(EventStreams);
  private readonly api = inject(ApiService);
  private readonly auth = inject(AuthService);
  private readonly workspaces = inject(WorkspaceService);
  private readonly drafts = inject(DeviceDrafts);
  private readonly model = inject(AiModelChoice).requested;

  /** What is in the message box. */
  readonly draft = signal('');
  readonly turns = signal<AgentTurnView[]>([]);
  readonly streaming = computed(() => this.turns().some((turn) => turn.state === 'running'));
  /** The latest run any turn started, with its last known status. */
  readonly latestRun = signal<{ runId: string; status: RunStatus } | null>(null);
  /** The latest code the agent gave (from the newest turn that gave any). */
  readonly proposal = computed<AgentCodeView | null>(() => {
    const turns = this.turns();
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].code) return turns[i].code;
    }
    return null;
  });

  private subscription: Subscription | null = null;
  /** The first message for a simulation whose editor hasn't opened yet. */
  private opening: { simulationId: string; prompt: string } | null = null;
  private boundTo: string | null = null;
  private nextId = 1;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    // Nobody is left to read the answer once the person signs out or their session ends.
    effect(() => {
      if (this.auth.signingOut() || !this.auth.isAuthenticated()) untracked(() => this.clear());
    });
    inject(DOCUMENT).defaultView?.addEventListener('pagehide', () => this.flush());
  }

  /** The conversation belongs to one simulation: another one brings back its own (or starts empty). */
  bind(simulationId: string): void {
    if (this.boundTo === simulationId) return;
    this.flush();
    this.clear();
    this.boundTo = simulationId;
    const draft = this.drafts.read<Conversation>(conversationName(simulationId));
    if (!draft) return;
    const { turns, latestRun } = fromDevice(draft.value);
    this.turns.set(turns);
    this.nextId = Math.max(0, ...turns.map((turn) => turn.id)) + 1;
    this.latestRun.set(latestRun);
    void this.refreshRun(0);
  }

  /** Keeps a first message for a new simulation until its editor opens and takes it. */
  openWith(simulationId: string, prompt: string): void {
    this.opening = { simulationId, prompt };
  }

  /** The first message kept for this simulation, once. */
  takeOpening(simulationId: string): string | null {
    const opening = this.opening;
    if (opening?.simulationId !== simulationId) return null;
    this.opening = null;
    return opening.prompt;
  }

  /** Starts a turn with `prompt`, sending the conversation so far and what the editor shows now. */
  send(prompt: string, context: AgentContext, approvedSweep?: AgentSweepPlan): void {
    const content = prompt.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (!content || this.streaming()) return;
    const messages: AgentMessage[] = [...this.history(), { role: 'user', content }];
    const id = this.nextId++;
    this.turns.update((turns) => [
      ...turns,
      {
        id,
        question: content,
        state: 'running',
        answer: '',
        steps: [],
        runId: null,
        code: null,
        reason: null,
        usage: null,
      },
    ]);
    this.flush();

    const model = this.model();
    const slug = encodeURIComponent(this.workspaces.current()!.slug);
    this.subscription = this.streams
      .send<AgentEvent>(`/api/workspaces/${slug}/ai/turns`, {
        messages,
        context,
        ...(approvedSweep ? { approvedSweep } : {}),
        ...(model ? { model } : {}),
      } satisfies AgentTurnRequest)
      .subscribe({
        next: (event) => this.apply(id, event),
        error: (error: unknown) => this.fail(id, error),
      });
  }

  /** Stops the turn that is running; the server stops the agent and cancels the runs it started. */
  stop(): void {
    this.subscription?.unsubscribe();
    this.subscription = null;
    if (!this.streaming()) return;
    this.turns.update((turns) =>
      turns.map((turn) => (turn.state === 'running' ? { ...turn, state: 'stopped' } : turn))
    );
    void this.refreshRun(RUN_REFRESH_DELAY_MS);
    this.flush();
  }

  /** Forgets the conversation (stopping a turn that is running), here and on this device. */
  reset(): void {
    this.clear();
    if (this.boundTo) this.drafts.remove(conversationName(this.boundTo));
  }

  /** Empties the panel (stopping a turn that is running) without touching what this device keeps. */
  private clear(): void {
    this.stop();
    this.cancelSave();
    this.turns.set([]);
    this.latestRun.set(null);
    this.draft.set('');
  }

  /** The latest code is in the editor now. */
  markApplied(): void {
    const proposal = this.proposal();
    if (!proposal) return;
    this.turns.update((turns) =>
      turns.map((turn) =>
        turn.code === proposal ? { ...turn, code: { ...proposal, applied: true } } : turn
      )
    );
    this.flush();
  }

  /**
   * The conversation as the server takes it: each finished turn's message and answer (with a note of the code it
   * gave and whether that was applied), newest last, within the server's caps. Failed turns are left out.
   */
  history(): AgentMessage[] {
    const pairs: AgentMessage[][] = [];
    for (const turn of this.turns()) {
      if (turn.state !== 'done' && turn.state !== 'stopped') continue;
      let answer = turn.answer.trim();
      if (turn.code) {
        const state = turn.code.applied ? 'applied to the editor' : 'not applied';
        answer += `\n\n[Proposed code, ${state}: ${turn.code.explanation}]`;
      }
      if (turn.state === 'stopped') answer += '\n\n[The person stopped this turn.]';
      answer = answer.trim();
      if (!answer) continue;
      pairs.push([
        { role: 'user', content: turn.question.slice(0, MAX_MESSAGE_LENGTH) },
        { role: 'assistant', content: answer.slice(0, MAX_MESSAGE_LENGTH) },
      ]);
    }
    let characters = pairs.reduce(
      (sum, pair) => sum + pair[0].content.length + pair[1].content.length,
      0
    );
    while (
      pairs.length > 0 &&
      (pairs.length * 2 > MAX_HISTORY_MESSAGES || characters > MAX_HISTORY_CHARACTERS)
    ) {
      const dropped = pairs.shift()!;
      characters -= dropped[0].content.length + dropped[1].content.length;
    }
    return pairs.flat();
  }

  private apply(id: number, { event, data }: AgentEvent): void {
    switch (event) {
      case 'text':
        this.update(id, (turn) => ({ ...turn, answer: turn.answer + data.delta }));
        break;
      case 'step':
        this.update(id, (turn) => {
          const step: AgentStepView = {
            id: data.id,
            label: data.summary,
            state: STEP_STATES[data.status],
            ...(data.proposedSweep ? { proposedSweep: data.proposedSweep } : {}),
            ...(data.evidence
              ? { evidence: data.evidence.map(({ label, url }) => ({ label, href: url })) }
              : {}),
          };
          const steps = turn.steps.some((s) => s.id === step.id)
            ? turn.steps.map((s) => (s.id === step.id ? step : s))
            : [...turn.steps, step];
          return { ...turn, steps, sources: steps.flatMap((s) => s.evidence ?? []) };
        });
        break;
      case 'run':
        this.latestRun.set(data);
        this.update(id, (turn) => ({ ...turn, runId: data.runId }));
        this.flush();
        break;
      case 'code':
        this.update(id, (turn) => ({ ...turn, code: { ...data, applied: false } }));
        break;
      case 'usage':
        this.update(id, (turn) => ({ ...turn, usage: data }));
        break;
      case 'done':
        this.update(id, (turn) => ({ ...turn, state: 'done', reason: data.reason }));
        this.ended();
        break;
    }
  }

  /** A turn ended. The server cancels a run that was still going a moment later, so its status is read again. */
  private ended(): void {
    this.subscription = null;
    void this.refreshRun(0);
    this.flush();
  }

  /** Reads the latest run's status after `delay`, then for as long as it is going. */
  private async refreshRun(delay: number): Promise<void> {
    for (let attempt = 0; attempt < RUN_REFRESH_ATTEMPTS; attempt++) {
      const latest = this.latestRun();
      if (!latest || ENDED_STATUSES.includes(latest.status)) return;
      const wait = attempt === 0 ? delay : RUN_REFRESH_DELAY_MS;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        const run = await firstValueFrom(this.api.getRun(latest.runId));
        if (this.latestRun()?.runId === latest.runId) {
          this.latestRun.set({ runId: latest.runId, status: run.status });
          this.scheduleSave();
        }
      } catch {
        return;
      }
    }
  }

  private fail(id: number, error: unknown): void {
    const problem = asProblem(error);
    const links = problem
      ? problemLinks(problem, undefined, (url) => this.workspaces.accountLink(url))
      : [];
    this.update(id, (turn) =>
      turn.state === 'running'
        ? { ...turn, state: 'failed', error: errorMessage(error), links }
        : turn
    );
    this.ended();
  }

  private update(id: number, change: (turn: AgentTurnView) => AgentTurnView): void {
    this.turns.update((turns) => turns.map((turn) => (turn.id === id ? change(turn) : turn)));
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null || !this.boundTo) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DELAY_MS);
  }

  private cancelSave(): void {
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }

  /** Saves the bound simulation's conversation now. */
  private flush(): void {
    this.cancelSave();
    const simulationId = this.boundTo;
    if (!simulationId || this.auth.signingOut()) return;
    const kept = toKeep({ turns: this.turns(), latestRun: this.latestRun() });
    if (kept) this.drafts.write(conversationName(simulationId), kept);
    else this.drafts.remove(conversationName(simulationId));
  }
}
