import { describe, expect, it } from 'vitest';
import {
  llmCallsText,
  llmCallsTitle,
  llmFailuresText,
  llmTokensText,
  runLlmUsage,
} from './run-llm';

describe('runLlmUsage', () => {
  it("reads run.json's llm: the calls, the tokens and the models", () => {
    expect(
      runLlmUsage({
        format: 'chaox-run/1',
        llm: {
          file: 'llm.jsonl',
          calls: 13,
          input_tokens: 5210,
          output_tokens: 960,
          models: ['stub-small'],
        },
      })
    ).toEqual({
      calls: 13,
      inputTokens: 5210,
      outputTokens: 960,
      models: ['stub-small'],
      failures: null,
    });
  });

  it('reads the calls that got no answer from llm.errors, by why', () => {
    const usage = (errors: unknown) =>
      runLlmUsage({
        llm: { file: 'llm.jsonl', calls: 90, input_tokens: 1, output_tokens: 1, errors },
      });
    expect(usage({})?.failures).toEqual({ cap: 0, refused: 0, failed: 0 });
    expect(usage({ cap: 86, refused: 1, timeout: 2, provider: 1 })?.failures).toEqual({
      cap: 86,
      refused: 1,
      failed: 3,
    });
    // Not well formed, or more than the calls: unknown.
    expect(usage({ cap: -1 })?.failures).toBeNull();
    expect(usage({ cap: '3' })?.failures).toBeNull();
    expect(usage([1])?.failures).toBeNull();
    expect(usage({ cap: 91 })?.failures).toBeNull();
  });

  it('is null for a run that made no model calls', () => {
    expect(runLlmUsage({ format: 'chaox-run/1' })).toBeNull();
    expect(runLlmUsage({ llm: null })).toBeNull();
    expect(
      runLlmUsage({ llm: { file: 'llm.jsonl', calls: 0, input_tokens: 0, output_tokens: 0 } })
    ).toBeNull();
  });

  it("is null when the section isn't well formed, and keeps only the well-formed rest", () => {
    expect(runLlmUsage({ llm: [] })).toBeNull();
    expect(runLlmUsage({ llm: 'calls' })).toBeNull();
    expect(runLlmUsage({ llm: { calls: '13' } })).toBeNull();
    expect(runLlmUsage({ llm: { calls: -1 } })).toBeNull();
    expect(runLlmUsage({ llm: { calls: 2.5 } })).toBeNull();

    const long = 'm'.repeat(200);
    expect(
      runLlmUsage({
        llm: {
          calls: 3,
          input_tokens: -4,
          output_tokens: 'many',
          models: ['a', 7, '', long, 'b', 'c', 'd', 'e'],
        },
      })
    ).toEqual({
      calls: 3,
      inputTokens: 0,
      outputTokens: 0,
      models: ['a', `${'m'.repeat(79)}…`, 'b', 'c', 'd'],
      failures: null,
    });
    expect(runLlmUsage({ llm: { calls: 1, models: 'stub' } })?.models).toEqual([]);
  });
});

describe('the texts', () => {
  it('says the tokens in and out', () => {
    expect(
      llmTokensText({ calls: 13, inputTokens: 5210, outputTokens: 960, models: [], failures: null })
    ).toBe('5,210 in, 960 out');
  });

  it('says why calls got no answer, and nothing when all were answered or none were counted', () => {
    expect(llmFailuresText({ cap: 1230, refused: 2, failed: 1 })).toBe(
      "1,230 past the run's cap, 2 refused, 1 failed"
    );
    expect(llmFailuresText({ cap: 0, refused: 3, failed: 0 })).toBe('3 refused');
    expect(llmFailuresText({ cap: 0, refused: 0, failed: 0 })).toBe('');
    expect(llmFailuresText(null)).toBe('');
  });
});

describe('llmCallsText', () => {
  it("says a listed run's model calls compactly, and nothing for a run that made none", () => {
    const llm = (calls: number) => ({ llm: { calls, inputTokens: 5210, outputTokens: 960 } });
    expect(llmCallsText(llm(1))).toBe('1 model call sent');
    expect(llmCallsText(llm(1234))).toBe('1,234 model calls sent');
    expect(llmCallsTitle(llm(24))).toBe(
      "Model calls sent from cx.llm and cx.llm_batch: 5,210 tokens in, 960 out. Calls past the run's cap aren't sent; the replay counts every call made."
    );
    expect(llmCallsText(llm(0))).toBeNull();
    expect(llmCallsText({ llm: null })).toBeNull();
    expect(llmCallsText({})).toBeNull();
    expect(llmCallsTitle({ llm: null })).toBe('');
  });
});
