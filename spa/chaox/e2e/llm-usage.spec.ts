import type { APIRequestContext, Page } from '@playwright/test';
import { collectCspViolations } from './support/env';
import { test, expect } from './support/test';

/**
 * A server run's model calls (cx.llm, C18) through the whole stack (the run worker's bridge, the cloudrunner, the
 * API) to the stub model, which allows at most 40 calls per run here. What the run records, what the API counts and
 * what Accounts is charged agree. The replay shows how many calls the run made, their tokens and the model, and how
 * many got no answer; the runs list, how many the server sent to the model.
 */

/** One text call in setup, then each step one batch for every agent; more than 40 agents pass the run's cap. */
const SIMULATION = `import chaox as cx

params = cx.params(agents=cx.integer(4, min=1, max=100, help="Agents"))
cx.settings(steps=3, dt=1.0)
MOVE = {"type": "object", "properties": {"move": {"enum": ["left", "right"]}}, "required": ["move"]}


def setup(sim):
    sim.greeting = cx.llm("Say hello to the town", max_tokens=20)
    sim.moves = []
    sim.codes = []


def step(sim, dt):
    try:
        answers = cx.llm_batch([f"agent {i} at step {sim.step}" for i in range(sim.params.agents)], schema=MOVE, max_tokens=20)
        sim.moves.append([a["move"] for a in answers])
        cx.metric("left", sum(a["move"] == "left" for a in answers))
    except cx.LLMError as error:
        sim.codes.append(error.code)
        cx.metric("left", 0)


def summary(sim):
    return {"greeting": sim.greeting, "moves": sim.moves, "codes": sim.codes}
`;

interface RunBody {
  id: string;
  status: string;
  hasRecording: boolean;
  summary: { greeting: string; moves: string[][]; codes: string[] };
  llm: { calls: number; inputTokens: number; outputTokens: number } | null;
}

/** A line of a recording's llm.jsonl. */
interface Call {
  step: number;
  prompt_sha256: string;
  response: unknown;
  error?: { code: string };
}

test.describe('Model calls on the run page', () => {
  let simulationId = '';

  test.beforeEach(async ({ person }) => {
    simulationId = await person.createSimulation({ sourceCode: SIMULATION });
  });

  /** A quick server run of the simulation, once it has ended. */
  async function runToEnd(request: APIRequestContext, agents: number): Promise<RunBody> {
    const created = await request.post(`/api/simulations/${simulationId}/runs`, {
      data: { kind: 'quick', seed: 1, params: { agents } },
      timeout: 120_000,
    });
    expect(created.status(), await created.text()).toBeLessThan(300);
    let run = (await created.json()) as RunBody;
    await expect
      .poll(
        async () => {
          run = (await (await request.get(`/api/runs/${run.id}`)).json()) as RunBody;
          return run.status;
        },
        { timeout: 120_000, intervals: [1000] }
      )
      .toMatch(/^(completed|time_limit|failed|canceled|error)$/);
    return run;
  }

  /**
   * Opens the run's link (Copy link). The calls that got no answer come from run.json's `llm.errors`, so the replay
   * never downloads llm.jsonl to count them.
   */
  async function openRun(page: Page, run: RunBody) {
    await page.goto(`/simulations/${simulationId}?run=${run.id}`);
    const dialog = page.getByTestId('replay-dialog');
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    const usage = dialog.getByTestId('run-llm-usage');
    await expect(usage).toBeVisible({ timeout: 30_000 });
    return usage;
  }

  /** The llm.jsonl downloads the page makes (none: run.json counts the calls that got no answer). */
  function llmFileRequests(page: Page): string[] {
    const urls: string[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/files/llm.jsonl')) urls.push(r.url());
    });
    return urls;
  }

  /** The run as the API has it, its recording's run.json `llm` section and its llm.jsonl. */
  async function recorded(request: APIRequestContext, run: RunBody) {
    const get = (path: string) => request.get(`/api/runs/${run.id}${path}`);
    const { llm } = (await (await get('/files/run.json')).json()) as {
      llm: {
        calls: number;
        input_tokens: number;
        output_tokens: number;
        models: string[];
        errors: Record<string, number>;
      };
    };
    const lines = (await (await get('/files/llm.jsonl')).text()).split('\n').filter(Boolean);
    return {
      run: (await (await get('')).json()) as RunBody,
      llm,
      calls: lines.map((line) => JSON.parse(line) as Call),
      tokens: `${llm.input_tokens.toLocaleString('en-US')} in, ${llm.output_tokens.toLocaleString('en-US')} out`,
    };
  }

  test("shows a run's calls, tokens and model, and the calls past its cap", async ({
    page,
    person,
    accounts,
    request,
  }) => {
    const violations = collectCspViolations(page);
    const llmFiles = llmFileRequests(page);

    // Four agents: 1 + 3 x 4 calls, all answered.
    const answered = await runToEnd(request, 4);
    expect(answered.status).toBe('completed');
    expect(answered.hasRecording).toBe(true);
    expect(answered.summary.greeting).toMatch(/^stub answer: Say hello/);
    expect(answered.summary.moves.map((moves) => moves.length)).toEqual([4, 4, 4]);
    expect(answered.summary.codes).toEqual([]);
    const all = await recorded(request, answered);
    expect(all.llm).toMatchObject({ calls: 13, models: ['stub-small'], errors: {} });
    expect(all.calls.map((call) => call.step)).toEqual([0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
    for (const call of all.calls) expect(call.prompt_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(all.run.llm).toMatchObject({
      calls: 13,
      inputTokens: all.llm.input_tokens,
      outputTokens: all.llm.output_tokens,
    });
    // Accounts is charged the tokens the recording has, once the run is settled.
    await expect
      .poll(
        async () => {
          const usage = await accounts.usage(person.workspaceId);
          return usage
            .filter((u) => u.meter === 'ai_tokens')
            .reduce((sum, u) => sum + (u.used ?? 0), 0);
        },
        { timeout: 90_000 }
      )
      .toBe(all.llm.input_tokens + all.llm.output_tokens);
    let usage = await openRun(page, answered);
    await expect(usage.getByTestId('run-llm-calls')).toHaveText('13');
    await expect(usage.getByTestId('run-llm-tokens')).toHaveText(all.tokens);
    await expect(usage.getByTestId('run-llm-models')).toHaveText('stub-small');
    await expect(usage.getByTestId('run-llm-failures')).toHaveCount(0);

    // 41 agents: each step's batch passes the cap of 40 calls, so 3 x 41 calls get no answer.
    const capped = await runToEnd(request, 41);
    expect(capped.status).toBe('completed');
    expect(capped.summary.codes).toEqual(['cap', 'cap', 'cap']);
    const some = await recorded(request, capped);
    expect(some.llm).toMatchObject({ calls: 124, errors: { cap: 123 } });
    expect(some.calls).toHaveLength(124);
    const refused = some.calls.filter((c) => c.error?.code === 'cap' && c.response === null);
    expect(refused).toHaveLength(123);
    // The API counts only the call it let through.
    expect(some.run.llm?.calls).toBe(1);
    usage = await openRun(page, capped);
    await expect(usage.getByTestId('run-llm-calls')).toHaveText('124');
    // Every call the simulation made, sent or not: "Calls made", against the list's "model calls sent".
    await expect(usage).toContainText('Calls made');
    await expect(usage.getByTestId('run-llm-failures')).toHaveText("123 past the run's cap");
    await expect(usage.getByTestId('run-llm-tokens')).toHaveText(some.tokens);

    // The runs list counts the calls the server sent to the model: the capped run's batches were refused unsent.
    await page.goto(`/w/${person.slug}/simulations/${simulationId}`);
    await page.getByRole('tab', { name: 'Runs', exact: true }).first().click();
    const count = (id: string) =>
      page.locator(`[data-testid="run-item"][data-run-id="${id}"]`).getByTestId('run-llm-count');
    await expect(count(answered.id)).toHaveText('13 model calls sent');
    await expect(count(answered.id)).toHaveAttribute(
      'title',
      /tokens in, .* out\. .*every call made\.$/
    );
    await expect(count(capped.id)).toHaveText('1 model call sent');

    expect(llmFiles, "run.json's llm.errors counts the calls that got no answer").toEqual([]);
    expect(violations).toEqual([]);
  });
});
