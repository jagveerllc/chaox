import { Component, computed, inject, input, output } from '@angular/core';
import { Assistant, type AssistantTurn, TurnDetails } from '@jagveerllc/platform/assistant';
import { AiModelChoice } from '@jagveerllc/platform/shell';
import type { AgentContext, AgentSweepPlan, AgentVerification } from '@/api/types';
import { AiStateService } from '@/core/services';
import {
  MAX_MESSAGE_LENGTH,
  type AgentCodeView,
  type AgentTurnView,
} from '@/core/services/ai-state.service';
import { APP_CONFIG } from '@/core/settings';
import { WorkspaceService } from '@/core/workspace.service';
import { CodeDiffComponent } from '@/shared/components/code-diff';

const VERIFIED: Record<AgentVerification, { label: string; badge: string }> = {
  ran: { label: 'Checked and ran', badge: 'badge-success' },
  checked: { label: 'Checked', badge: 'badge-info' },
  none: { label: 'Not verified', badge: 'badge-warning' },
};

/**
 * Chaox AI beside the player: an agent that writes the simulation, checks it, runs it on the server, reads what it did
 * and fixes it, then hands the code over. The shared assistant with, under each answer, what the agent proposes: code
 * to apply (with its changes to the editor's), a sweep to approve, and its test run to watch. The turn lives in
 * {@link AiStateService}, so leaving the panel doesn't stop it.
 */
@Component({
  selector: 'app-ai-panel',
  imports: [Assistant, CodeDiffComponent, TurnDetails],
  host: { class: 'flex min-h-0 flex-1 flex-col' },
  template: `
    <app-assistant
      class="min-h-0 flex-1"
      [turns]="state.turns()"
      [(draft)]="state.draft"
      [maxLength]="maxLength"
      [suggestions]="suggestions"
      placeholder="Ask for a simulation or a change"
      (ask)="send($event)"
      (stop)="state.stop()"
      (retry)="retry($event)"
      (restart)="state.reset()"
      data-testid="ai-panel"
    >
      <p assistantIntro class="mb-4 text-fg-2">
        Describe a simulation, or what to change in the one in the editor. Chaox AI writes the code
        and gives it to you to apply.
        @if (canRun()) {
          It checks and runs it on the server first, and fixes what’s wrong.
        }
      </p>
      @if (notice(); as text) {
        <p assistantContext class="text-xs text-fg-3" data-testid="ai-notice">{{ text }}</p>
      }
      <ng-template [appTurnDetails]="state.turns()" let-turn let-last="last">
        @for (step of turn.steps; track step.id) {
          @if (step.proposedSweep; as plan) {
            <section class="card space-y-3 p-3" aria-label="Proposed sweep">
              <details>
                <summary class="cursor-pointer">Review parameters and Python</summary>
                <pre class="mt-2 max-h-56 overflow-auto text-xs break-all whitespace-pre-wrap">{{
                  preview(plan)
                }}</pre>
              </details>
              @if (last && turn.state === 'done') {
                <p class="text-xs text-fg-3">
                  Server runs count toward this workspace’s usage. The sweep uses the data files as
                  they are when you approve it.
                </p>
                <button
                  type="button"
                  class="btn btn-primary btn-sm"
                  data-testid="approve-sweep"
                  (click)="approve(plan)"
                >
                  Approve {{ plan.runs }} server {{ plan.runs === 1 ? 'run' : 'runs' }}
                </button>
              }
            </section>
          }
        }
        @if (turn.code; as code) {
          <section class="card space-y-3 p-3" aria-label="Proposed code" data-testid="ai-code">
            <p class="flex flex-wrap items-center gap-2 font-medium">
              {{ code.final ? 'Code ready' : 'Last code tried' }}
              <span class="badge" [class]="verified[code.verified].badge">{{
                verified[code.verified].label
              }}</span>
            </p>
            @if (code.explanation) {
              <p
                class="wrap-anywhere whitespace-pre-wrap text-fg-2"
                [textContent]="code.explanation"
              ></p>
            }
            @if (code === state.proposal()) {
              <app-code-diff [before]="editorCode()" [after]="code.source" />
              <button
                type="button"
                class="btn btn-primary btn-sm"
                [disabled]="inEditor()"
                (click)="applyCode(code)"
                data-testid="ai-apply"
              >
                {{ inEditor() ? 'In the editor' : 'Apply to editor' }}
              </button>
            }
          </section>
        }
        @if (turn.state === 'stopped') {
          <p class="text-xs text-fg-3">Runs and sweeps it had started were canceled.</p>
        }
        @if (turn.state === 'done') {
          @if (turn.runId; as run) {
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              (click)="watch.emit(run)"
              data-testid="ai-watch"
            >
              Watch its run
            </button>
          }
          @if (limit(turn); as text) {
            <p class="text-xs text-warning-fg">{{ text }}</p>
          }
          @if (turn.usage; as usage) {
            <p class="text-xs text-fg-3">
              {{ usage.modelCalls }} model {{ usage.modelCalls === 1 ? 'call' : 'calls' }} ·
              {{ tokens(usage.promptTokens + usage.completionTokens) }} tokens
              @if (models.length > 1 && usage.model) {
                · {{ modelName(usage.model) }}
              }
            </p>
          }
        }
      </ng-template>
    </app-assistant>
  `,
})
export class AiPanelComponent {
  /** What the editor shows, sent with each message. */
  readonly context = input.required<AgentContext>();
  /** The code to put in the editor. */
  readonly apply = output<string>();
  /** The id of a run to replay. */
  readonly watch = output<string>();

  protected readonly state = inject(AiStateService);
  protected readonly models = inject(AiModelChoice).models;
  private readonly config = inject(APP_CONFIG);
  private readonly workspaces = inject(WorkspaceService);

  protected readonly maxLength = MAX_MESSAGE_LENGTH;
  protected readonly verified = VERIFIED;
  protected readonly suggestions = [
    'A predator–prey model: rabbits and foxes on a grid, with grass that regrows',
    'An SIR epidemic on a small-world network, coloured by state',
    'A flock of 300 boids on a square that wraps around',
  ];

  protected readonly editorCode = computed(() => this.context().code ?? '');
  protected readonly inEditor = computed(
    () => normalize(this.state.proposal()?.source ?? '') === normalize(this.editorCode())
  );
  protected readonly canRun = computed(() => this.workspaces.serverRunsAvailable());
  /** Checks need server runs on the server; runs also need them in the workspace's plan. */
  protected readonly notice = computed(() =>
    this.canRun()
      ? null
      : this.config.settings.runs.onServer
        ? "This workspace's plan has no server runs, so Chaox AI checks its code but can't run it."
        : "This server doesn't run code, so Chaox AI can't check or run what it writes. Apply the code and run it here."
  );

  protected send(prompt: string): void {
    this.state.send(prompt, this.context());
  }

  /** Asks again, in the place of the turn that failed. */
  protected retry({ id, question }: AssistantTurn): void {
    this.state.turns.update((turns) => turns.filter((turn) => turn.id !== id));
    this.send(question);
  }

  protected approve(plan: AgentSweepPlan): void {
    this.state.send(
      `Call sweep once to run the approved plan of ${plan.runs} server runs. Report its coverage and results.`,
      this.context(),
      plan
    );
  }

  protected applyCode(code: AgentCodeView): void {
    this.state.markApplied();
    this.apply.emit(code.source);
  }

  protected preview({ arguments: { code, ...settings } }: AgentSweepPlan): string {
    return `${JSON.stringify(settings, null, 2)}\n\n${code}`;
  }

  /** The name of the model a turn used, or its id when the server no longer offers it. */
  protected modelName(id: string): string {
    return this.models.find((model) => model.id === id)?.name ?? id;
  }

  protected limit(turn: AgentTurnView): string | null {
    switch (turn.reason) {
      case 'max-model-calls':
        return 'Chaox AI reached its limit of model calls for one message. Ask it to continue.';
      case 'time-budget':
        return 'Chaox AI ran out of time for one message. Ask it to continue.';
      case 'output-limit':
        return 'The answer reached its longest length and stops here. Ask for less at once.';
      default:
        return null;
    }
  }

  protected tokens(count: number): string {
    return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
  }
}

function normalize(code: string): string {
  return code.replace(/\r\n?/g, '\n').trimEnd();
}
