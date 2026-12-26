/** The live parameters somebody changed while a run went on: marks on the charts, and a list under the parameters. */

import { formatNumber } from './format';

/** New values from one step on (C4 `changes`). */
export interface RunChange {
  step: number;
  params: Record<string, unknown>;
}

/** How many steps of one run can have a change (C1). */
export const MAX_CHANGES = 1000;
/** Changes at most this many steps apart are one mark: a slider on its way to a value. */
const TOGETHER = 15;

export interface ChangeMark {
  /** The first step with new values, and the last one whose change belongs to the mark. */
  from: number;
  to: number;
  /** When step `from` started. */
  t: number;
  /** `rate 0.4 → 0.6`, with a comma between parameters. */
  text: string;
}

export function valueText(value: unknown): string {
  return typeof value === 'number' ? formatNumber(value, 4) : String(value ?? '–');
}

export class ChangeLog {
  readonly marks: ChangeMark[] = [];
  /** At how many steps something changed. */
  count = 0;
  /** What the parameters are now. */
  private readonly values: Map<string, unknown>;
  /** The newest mark's parameters: what they were before it. */
  private before = new Map<string, unknown>();

  constructor(start: Record<string, unknown> = {}) {
    this.values = new Map(Object.entries(start));
  }

  get current(): Record<string, unknown> {
    return Object.fromEntries(this.values);
  }

  /** `dt` is how long a step takes. */
  add({ step, params }: RunChange, dt: number): void {
    if (this.count >= MAX_CHANGES) return;
    this.count++;
    let mark = this.marks.at(-1);
    if (!mark || step - mark.to > TOGETHER) {
      mark = { from: step, to: step, t: (step - 1) * dt, text: '' };
      this.marks.push(mark);
      this.before = new Map();
    }
    mark.to = step;
    for (const [name, value] of Object.entries(params)) {
      if (!this.before.has(name)) this.before.set(name, this.values.get(name));
      this.values.set(name, value);
    }
    mark.text = [...this.before]
      .map(([name, old]) => `${name} ${valueText(old)} → ${valueText(this.values.get(name))}`)
      .join(', ');
  }
}
