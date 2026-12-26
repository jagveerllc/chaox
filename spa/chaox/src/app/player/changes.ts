/** What changed while a run went on: new values of live parameters (`live=True`), each from a step on. */
import type { ParamValues, RunChange } from '@/api/types';

/** The list with one more change; one at the same step as the last is part of it. */
export function addChange(changes: readonly RunChange[], change: RunChange): RunChange[] {
  const last = changes.at(-1);
  if (last?.step !== change.step) return [...changes, change];
  return [
    ...changes.slice(0, -1),
    { step: change.step, params: { ...last.params, ...change.params } },
  ];
}

/** The values a run ends with: those it started with, then its changes. */
export function valuesAfter(values: ParamValues, changes: readonly RunChange[]): ParamValues {
  return Object.assign({}, values, ...changes.map((change) => change.params)) as ParamValues;
}
