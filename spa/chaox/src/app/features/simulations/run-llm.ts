/**
 * A run's language-model calls (`cx.llm`, C18), as its recording tells them: run.json's `llm` counts the calls and
 * their tokens, and those that got no answer. The run's own process writes it, so everything is checked before it is
 * shown.
 */

import { formatNumber } from '@jagveerllc/platform/i18n';
import type { Run } from '@/api/types';

/**
 * run.json's `llm`: the calls the run made (answered or not), the tokens they used, the models that answered and the
 * calls that got no answer (`errors`, by code; null when it isn't well formed).
 */
export interface RunLlmUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  models: string[];
  failures: LlmCallFailures | null;
}

/** The calls that got no answer: past the run's cap, refused, or failed otherwise (a timeout, ...). */
export interface LlmCallFailures {
  cap: number;
  refused: number;
  failed: number;
}

const count = (value: unknown): number | null =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;

/** run.json's `llm`, or null when the run made no model calls (or the section isn't well formed). */
export function runLlmUsage(runJson: Record<string, unknown>): RunLlmUsage | null {
  const llm = runJson['llm'];
  if (typeof llm !== 'object' || llm === null || Array.isArray(llm)) return null;
  const section = llm as Record<string, unknown>;
  const calls = count(section['calls']);
  if (!calls) return null;
  const models = Array.isArray(section['models'])
    ? section['models']
        .filter((model): model is string => typeof model === 'string' && model.length > 0)
        .slice(0, 5)
        .map((model) => (model.length > 80 ? `${model.slice(0, 79)}…` : model))
    : [];
  return {
    calls,
    inputTokens: count(section['input_tokens']) ?? 0,
    outputTokens: count(section['output_tokens']) ?? 0,
    models,
    failures: llmErrorCounts(section['errors'], calls),
  };
}

/**
 * run.json's `llm.errors` (`{"cap": 86, "timeout": 1}`, `{}` when every call was answered) as failures; null when it
 * isn't well formed.
 */
function llmErrorCounts(errors: unknown, calls: number): LlmCallFailures | null {
  if (typeof errors !== 'object' || errors === null || Array.isArray(errors)) return null;
  const failures: LlmCallFailures = { cap: 0, refused: 0, failed: 0 };
  let total = 0;
  for (const [code, value] of Object.entries(errors as Record<string, unknown>)) {
    const n = count(value);
    if (n === null) return null;
    total += n;
    if (code === 'cap') failures.cap += n;
    else if (code === 'refused') failures.refused += n;
    else failures.failed += n;
  }
  return total <= calls ? failures : null;
}

/** `5,210 in, 960 out`. */
export function llmTokensText(usage: RunLlmUsage): string {
  return `${formatNumber(usage.inputTokens)} in, ${formatNumber(usage.outputTokens)} out`;
}

/** `123 past the run's cap, 2 refused, 1 failed`; empty when every call was answered. */
export function llmFailuresText(failures: LlmCallFailures | null): string {
  if (!failures) return '';
  return [
    failures.cap ? `${formatNumber(failures.cap)} past the run's cap` : '',
    failures.refused ? `${formatNumber(failures.refused)} refused` : '',
    failures.failed ? `${formatNumber(failures.failed)} failed` : '',
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * A listed run's model calls (the API's count, C18), compact: `24 model calls sent`; null when it made none. These are
 * the calls the server sent to the model (and billed): calls past the run's cap are refused unsent, so the replay's
 * "Calls made", every call the simulation made (from run.json), can be more. The words say which count this is.
 */
export function llmCallsText(run: Pick<Run, 'llm'>): string | null {
  const calls = run.llm?.calls;
  if (!calls || !Number.isSafeInteger(calls) || calls < 0) return null;
  return `${formatNumber(calls)} model ${calls === 1 ? 'call' : 'calls'} sent`;
}

/**
 * What a listed run's model calls used: `Model calls sent from cx.llm and cx.llm_batch: 5,210 tokens in, 960 out.
 * Calls past the run's cap aren't sent; the replay counts every call made.`
 */
export function llmCallsTitle(run: Pick<Run, 'llm'>): string {
  const llm = run.llm;
  if (!llm) return '';
  const tokens = (n: number) => formatNumber(Number.isSafeInteger(n) && n >= 0 ? n : 0);
  return (
    `Model calls sent from cx.llm and cx.llm_batch: ${tokens(llm.inputTokens)} tokens in, ${tokens(llm.outputTokens)} out. ` +
    "Calls past the run's cap aren't sent; the replay counts every call made."
  );
}

/** The run reached its model-call caps (the API's `llm.capped`): a batch was refused, so later calls got no answer. */
export function llmCapped(run: Pick<Run, 'llm'>): boolean {
  return run.llm?.capped === true;
}

/** The title of a run's "capped" badge. */
export const LLM_CAPPED_TITLE =
  "The run reached its cap on model calls or tokens: calls past it weren't sent and got no answer (cx.LLMError 'cap')";
