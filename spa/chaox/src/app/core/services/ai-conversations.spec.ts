import { MAX_SAVED_CHARACTERS, MAX_SAVED_TURNS, fromDevice, toKeep } from './ai-conversations';
import type { AgentTurnView } from './ai-state.service';

function turn(id: number, change: Partial<AgentTurnView> = {}): AgentTurnView {
  return {
    id,
    question: `Prompt ${id}`,
    state: 'done',
    answer: `Answer ${id}`,
    steps: [{ id: 's1', label: 'Checked', state: 'done' }],
    runId: null,
    code: null,
    reason: 'answer',
    usage: { promptTokens: 10, completionTokens: 2, modelCalls: 1 },
    ...change,
  };
}

describe('what stays of an AI conversation', () => {
  it('is its newest turns within the caps', () => {
    const many = Array.from({ length: MAX_SAVED_TURNS + 5 }, (_, i) => turn(i + 1));
    const kept = toKeep({ turns: many, latestRun: null })!.turns;
    expect(kept).toHaveLength(MAX_SAVED_TURNS);
    expect(kept[0].id).toBe(6);

    const large = [1, 2, 3, 4].map((id) =>
      turn(id, { answer: 'x'.repeat(MAX_SAVED_CHARACTERS / 3) })
    );
    expect(toKeep({ turns: large, latestRun: null })!.turns.map((t) => t.id)).toEqual([3, 4]);

    const huge = turn(1, { answer: 'x'.repeat(MAX_SAVED_CHARACTERS) });
    expect(toKeep({ turns: [huge], latestRun: null })).toBeNull();
    expect(toKeep({ turns: [], latestRun: null })).toBeNull();
  });

  it('has no plan that could still be approved', () => {
    const [step] = turn(1).steps;
    const planned = turn(1, {
      steps: [{ ...step, proposedSweep: {} as never, evidence: [{} as never] }],
    });
    expect(toKeep({ turns: [planned], latestRun: null })!.turns[0].steps).toEqual([step]);
  });

  it('comes back with a running turn stopped', () => {
    const { turns } = fromDevice({
      turns: [turn(1), turn(2, { state: 'running' })],
      latestRun: null,
    });
    expect(turns.map((t) => t.state)).toEqual(['done', 'stopped']);
  });
});
