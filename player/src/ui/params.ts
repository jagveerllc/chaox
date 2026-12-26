/**
 * The parameters form, generated from C1 Param JSON: numbers and integers get a slider (when they have min and
 * max) and a number box, booleans a checkbox, choices a select. A committed change emits every current value, or
 * hands a live parameter's new value to the run that goes on. Read-only, it lists the values as text instead (a
 * replay whose host doesn't run it again with other values).
 */

import { MAX_CHANGES, type ChangeLog } from '../changes';
import { formatNumber } from '../format';
import type { ParamJSON } from '../types';
import { h, setHidden, setText } from './dom';

let nextId = 0;
/** While a slider moves, a run gets its value at most this often. */
const STEER_MS = 100;
/** How many marks the list of changes shows. */
const SHOWN_CHANGES = 100;

export interface ParamsFormEvents {
  /** A committed change: every current value. */
  change(values: Record<string, unknown>): void;
  /** New values of live parameters, with a live run. False when it can't take them (now it restarts instead). */
  live?(values: Record<string, unknown>): boolean;
}

/**
 * Keeps a number within min and max, and an integer whole. `step` doesn't matter here: it is how far a slider moves,
 * and a run takes every number between min and max.
 */
export function clampNumber(param: ParamJSON, value: number): number {
  const v = param.kind === 'integer' ? Math.round(value) : value;
  return Math.min(param.max ?? Infinity, Math.max(param.min ?? -Infinity, v));
}

/** The value a param shows: the given one when it fits the schema, else the default. */
export function coerceParam(param: ParamJSON, value: unknown): unknown {
  if (param.kind === 'boolean') return typeof value === 'boolean' ? value : Boolean(param.default);
  if (param.kind === 'choice') {
    const options = param.options ?? [];
    return options.some((o) => o === value) ? value : param.default;
  }
  const n = typeof value === 'number' && Number.isFinite(value) ? value : Number(param.default);
  return Number.isFinite(n) ? clampNumber(param, n) : 0;
}

export class ParamsForm {
  readonly el: HTMLElement;
  /** Current values by name (a Map, so any name, "__proto__" included, is plain data). */
  private readonly values = new Map<string, unknown>();
  private readonly sync: (() => void)[] = [];
  private readonly prefix = `cxp-p${++nextId}`;
  private readonly liveControls: (HTMLInputElement | HTMLSelectElement)[] = [];
  private readonly note = h('p', { class: 'cxp-hint', attrs: { role: 'status' } });
  private readonly changes = h('details', { class: 'cxp-changes' });
  private shownChanges = '';
  private locked = false;
  private pending: Record<string, unknown> | null = null;
  private steering: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly params: ParamJSON[],
    initial: Record<string, unknown>,
    private readonly events: ParamsFormEvents,
    readOnly = false,
  ) {
    for (const param of params) {
      this.values.set(
        param.name,
        coerceParam(param, Object.hasOwn(initial, param.name) ? initial[param.name] : param.default),
      );
    }
    if (readOnly) {
      this.el = h('aside', { class: 'cxp-panel cxp-params', attrs: { 'aria-label': 'Parameters' } }, [
        h('div', { class: 'cxp-params-head' }, [
          h('span', { class: 'cxp-eyebrow', text: 'Parameters' }),
          h('span', { class: 'cxp-params-note', text: "This run's values" }),
        ]),
        h(
          'dl',
          { class: 'cxp-param-list' },
          params.map((param) => this.readOnlyField(param)),
        ),
        this.changes,
      ]);
      this.changes.hidden = true;
      this.changes.open = true;
      return;
    }
    const form = h('form', { attrs: { 'aria-label': 'Parameters' } });
    form.addEventListener('submit', (e) => e.preventDefault());
    params.forEach((param, i) => form.append(this.field(param, i)));
    const reset = h('button', {
      class: 'cxp-btn cxp-btn-ghost cxp-btn-sm',
      text: 'Defaults',
      attrs: { type: 'button', title: 'Reset every parameter to its default' },
      on: { click: () => this.resetDefaults() },
    });
    this.el = h('aside', { class: 'cxp-panel cxp-params', attrs: { 'aria-label': 'Parameters' } }, [
      h('div', { class: 'cxp-params-head' }, [h('span', { class: 'cxp-eyebrow', text: 'Parameters' }), reset]),
      this.note,
      form,
      this.changes,
    ]);
    this.changes.hidden = true;
    this.showNote();
  }

  get current(): Record<string, unknown> {
    return Object.fromEntries(this.values);
  }

  /**
   * What changed while the run went on. `full` when it can't change any more: the live parameters then show what the
   * run has, and take nothing until it ends or starts again.
   */
  showChanges(log: ChangeLog, full: boolean): void {
    if (full !== this.locked) {
      this.locked = full;
      this.pending = null;
      for (const control of this.liveControls) control.disabled = full;
      if (full) {
        for (const [name, value] of Object.entries(log.current))
          if (this.values.has(name)) this.values.set(name, value);
        for (const fn of this.sync) fn();
      }
      this.showNote();
    }
    const last = log.marks.at(-1);
    const key = last ? `${log.count} ${last.text}` : '';
    if (key === this.shownChanges) return;
    this.shownChanges = key;
    setHidden(this.changes, !last);
    const earlier = log.marks.length - SHOWN_CHANGES;
    this.changes.replaceChildren(
      h('summary', { text: `Changed while it ran (${log.marks.length})` }),
      h(
        'ol',
        { attrs: { reversed: '' } },
        log.marks
          .slice(-SHOWN_CHANGES)
          .reverse()
          .map(({ from, to, text }) =>
            h('li', {}, [
              h('span', { class: 'cxp-hint', text: from === to ? `Step ${from}` : `Steps ${from} to ${to}` }),
              h('span', { class: 'cxp-param-value', text }),
            ]),
          ),
      ),
      ...(earlier > 0 ? [h('p', { class: 'cxp-hint', text: `${earlier} earlier ones aren't shown.` })] : []),
    );
  }

  destroy(): void {
    clearTimeout(this.steering);
    this.pending = null;
    this.el.remove();
  }

  private showNote(): void {
    const some = this.events.live !== undefined && this.params.some((param) => param.live);
    const all = this.params.every((param) => param.live);
    setHidden(this.note, !some);
    setText(
      this.note,
      this.locked
        ? `A run can change at ${MAX_CHANGES.toLocaleString('en-US')} steps, and this one has. Reset it to change more.`
        : all
          ? 'These change while it runs.'
          : 'Those marked live change while it runs. The others start it again.',
    );
  }

  private commit(name: string, value: unknown): void {
    this.pending = null;
    if (this.values.get(name) === value) return;
    this.values.set(name, value);
    if (!this.steered({ [name]: value })) this.events.change(this.current);
  }

  /** Hands the values to the run that goes on, if all of them are live and there is one. */
  private steered(values: Record<string, unknown>): boolean {
    if (!this.events.live) return false;
    return this.params.every((param) => param.live || !(param.name in values)) && this.events.live(values);
  }

  /** A live slider that moves: the run follows it, a few times a second. */
  private steer(values: Record<string, unknown>): void {
    this.pending = values;
    if (this.steering !== undefined) return;
    const send = (): void => {
      this.steering = undefined;
      const next = this.pending;
      this.pending = null;
      if (!next || !this.steered(next)) return;
      for (const [name, value] of Object.entries(next)) this.values.set(name, value);
      this.steering = setTimeout(send, STEER_MS);
    };
    send();
  }

  private resetDefaults(): void {
    this.pending = null;
    const changed: Record<string, unknown> = {};
    for (const param of this.params) {
      const value = this.locked && param.live ? this.values.get(param.name) : coerceParam(param, param.default);
      if (this.values.get(param.name) !== value) changed[param.name] = value;
      this.values.set(param.name, value);
    }
    for (const fn of this.sync) fn();
    if (Object.keys(changed).length > 0 && !this.steered(changed)) this.events.change(this.current);
  }

  /** A value as text: its name, the value with its unit, and its help (one group of the list). */
  private readOnlyField(param: ParamJSON): HTMLElement {
    const value = this.values.get(param.name);
    const text = typeof value === 'number' ? formatNumber(value, 6) : String(value ?? '');
    return h('div', { class: 'cxp-param-row', attrs: { 'data-param': param.name } }, [
      h('dt', { text: param.name }),
      h('dd', { class: 'cxp-param-value' }, [
        text,
        param.unit ? h('span', { class: 'cxp-unit', text: ` ${param.unit}` }) : null,
      ]),
      param.help ? h('dd', { class: 'cxp-hint', text: param.help }) : null,
    ]);
  }

  private field(param: ParamJSON, index: number): HTMLElement {
    const id = `${this.prefix}-${index}`;
    const hintId = `${id}-hint`;
    const hint = param.help ? h('div', { class: 'cxp-hint', text: param.help, attrs: { id: hintId } }) : null;
    const described = (el: HTMLElement): void => {
      if (hint) el.setAttribute('aria-describedby', hintId);
    };
    const field = h('div', { class: 'cxp-field', attrs: { 'data-param': param.name } });

    const live = param.live && this.events.live ? h('span', { class: 'cxp-badge', text: 'live' }) : null;

    if (param.kind === 'boolean') {
      const box = h('input', { attrs: { type: 'checkbox', id } });
      if (param.live) this.liveControls.push(box);
      box.checked = this.values.get(param.name) === true;
      described(box);
      box.addEventListener('change', () => this.commit(param.name, box.checked));
      this.sync.push(() => (box.checked = this.values.get(param.name) === true));
      field.append(
        h('div', { class: 'cxp-field-label' }, [
          h('label', { class: 'cxp-check', attrs: { for: id } }, [box, h('span', { text: param.name })]),
          live,
        ]),
      );
      if (hint) field.append(hint);
      return field;
    }

    const label = h('div', { class: 'cxp-field-label' }, [
      h('label', { text: param.name, attrs: { for: id } }),
      live,
      param.unit ? h('span', { class: 'cxp-unit', text: param.unit }) : null,
    ]);
    const row = h('div', { class: 'cxp-field-row' });

    if (param.kind === 'choice') {
      const options = param.options ?? [];
      const select = h('select', { class: 'cxp-select', attrs: { id } });
      if (param.live) this.liveControls.push(select);
      options.forEach((option, i) => select.append(h('option', { text: String(option), attrs: { value: String(i) } })));
      const sync = (): void => {
        select.value = String(Math.max(0, options.indexOf(this.values.get(param.name))));
      };
      sync();
      described(select);
      select.addEventListener('change', () => this.commit(param.name, options[Number(select.value)]));
      this.sync.push(sync);
      row.append(select);
      field.append(label, row);
      if (hint) field.append(hint);
      return field;
    }

    // number / integer
    const step = param.step ?? (param.kind === 'integer' ? 1 : undefined);
    const box = h('input', {
      class: 'cxp-input',
      attrs: {
        type: 'number',
        inputmode: param.kind === 'integer' ? 'numeric' : 'decimal',
        step: step ? String(step) : 'any',
      },
    });
    if (param.min !== undefined) box.min = String(param.min);
    if (param.max !== undefined) box.max = String(param.max);
    if (param.live) this.liveControls.push(box);
    let slider: HTMLInputElement | null = null;
    if (param.min !== undefined && param.max !== undefined && param.max > param.min) {
      slider = h('input', {
        class: 'cxp-range',
        attrs: {
          type: 'range',
          id,
          min: String(param.min),
          max: String(param.max),
          step: step ? String(step) : String((param.max - param.min) / 200),
        },
      });
      described(slider);
      box.setAttribute('aria-label', `${param.name} value`);
      const s = slider;
      if (param.live) this.liveControls.push(s);
      s.addEventListener('input', () => {
        const value = clampNumber(param, Number(s.value));
        box.value = String(value);
        if (param.live) this.steer({ [param.name]: value });
      });
      s.addEventListener('change', () => this.commit(param.name, clampNumber(param, Number(s.value))));
      row.append(s);
    } else {
      box.id = id;
      described(box);
    }
    const sync = (): void => {
      const v = this.values.get(param.name) as number;
      box.value = String(v);
      if (slider) slider.value = String(v);
      slider?.setAttribute('aria-valuetext', `${formatNumber(v, 6)}${param.unit ? ` ${param.unit}` : ''}`);
    };
    sync();
    box.addEventListener('change', () => {
      const raw = Number(box.value);
      const v =
        box.value.trim() !== '' && Number.isFinite(raw)
          ? clampNumber(param, raw)
          : (this.values.get(param.name) as number);
      this.commit(param.name, v);
      sync();
    });
    slider?.addEventListener('change', sync);
    this.sync.push(sync);
    row.append(box);
    field.append(label, row);
    if (hint) field.append(hint);
    return field;
  }
}
