import type { RunStatus } from '@/api/types';
import type { AgentTurnView } from './ai-state.service';

/** The newest turns of a conversation that stay on the device. */
export const MAX_SAVED_TURNS = 30;
/** Characters of JSON for one conversation. Browsers give an app about five million for everything it keeps. */
export const MAX_SAVED_CHARACTERS = 200_000;

export interface Conversation {
  turns: AgentTurnView[];
  latestRun: { runId: string; status: RunStatus } | null;
}

/** The draft's name for a simulation. The number goes up when what is kept changes shape. */
export function conversationName(simulationId: string): string {
  return `ai.3.${simulationId}`;
}

/** What stays on the device, or null when that is nothing. The oldest turns go first. */
export function toKeep({ turns, latestRun }: Conversation): Conversation | null {
  // A plan to run something can be approved only while its conversation is open, so it never comes back.
  let kept = turns.slice(-MAX_SAVED_TURNS).map((turn) => ({
    ...turn,
    steps: turn.steps.map(({ id, label, state }) => ({ id, label, state })),
  }));
  while (kept.length > 0 && JSON.stringify(kept).length > MAX_SAVED_CHARACTERS)
    kept = kept.slice(1);
  return kept.length > 0 ? { turns: kept, latestRun } : null;
}

/** A turn that ran when the page went has stopped: the server stops it, and its runs, when the stream closes. */
export function fromDevice({ turns, latestRun }: Conversation): Conversation {
  return {
    latestRun,
    turns: turns.map((turn) => (turn.state === 'running' ? { ...turn, state: 'stopped' } : turn)),
  };
}
