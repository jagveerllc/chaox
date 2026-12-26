/** Metric charts, bar charts, value cards and the log panel. */

import type { ChangeMark } from '../changes';
import { formatNumber, formatTime } from '../format';
import type { BarsSpec, ChartSpec } from '../layout';
import { BarsView, barName, barsMeta } from '../render/bars';
import { ChartView, lastAtOrBeforeT } from '../render/chart';
import type { CanvasTheme } from '../render/theme';
import type { LogStore, MetricStore } from '../store';
import type { BarsPayload, ChannelPayload } from '../types';
import { h, setHidden, setText } from './dom';

export interface Cursor {
  step: number;
  t: number;
}

/** One chart: a group of metrics (or one ungrouped metric) over time, with a legend of current values. */
export class ChartPanel {
  readonly el: HTMLElement;
  private readonly view: ChartView;
  private readonly values: HTMLElement[] = [];
  private readonly now: HTMLElement | null = null;
  private hover: number | null = null;
  private metrics?: MetricStore;
  private cursor: Cursor | null = null;
  private drawnKey = '';

  constructor(
    readonly spec: ChartSpec,
    private readonly requestRender: () => void,
    seek?: (step: number) => void,
    maxPixelRatio?: number,
  ) {
    const plot = h('div', { class: 'cxp-plot cxp-plot-chart' });
    const head = h('header', { class: 'cxp-panel-head' }, [
      h('span', { class: 'cxp-panel-title', text: spec.title, attrs: { title: spec.title } }),
    ]);
    const single = spec.series.length === 1;
    if (single) {
      this.now = h('span', { class: 'cxp-chart-now' });
      head.append(this.now);
    }
    const legend = h('div', { class: 'cxp-chart-legend' });
    spec.series.forEach((name, i) => {
      const value = h('span', { class: 'cxp-key-value' });
      this.values.push(value);
      const unit = spec.units[i];
      legend.append(
        h('span', { class: 'cxp-key' }, [
          h('span', { class: 'cxp-swatch', attrs: { 'data-series': String(i) } }),
          h('span', { class: 'cxp-key-name', text: single ? 'value' : name, attrs: { title: name } }),
          value,
          unit ? h('span', { class: 'cxp-unit', text: unit }) : null,
        ]),
      );
    });
    const measured = spec.series.filter((_, i) => spec.measured[i]);
    if (measured.length > 0) {
      legend.append(
        h('span', { class: 'cxp-key' }, [
          h('span', { class: 'cxp-swatch cxp-swatch-measured' }),
          h('span', { class: 'cxp-key-name', text: 'measured' }),
        ]),
      );
    }
    this.el = h('section', { class: 'cxp-panel', attrs: { 'data-chart': spec.id } }, [head, plot, legend]);
    this.view = new ChartView(
      plot,
      () => {
        this.drawnKey = '';
        requestRender();
      },
      maxPixelRatio,
    );
    const canvas = this.view.surface.canvas;
    canvas.setAttribute('role', 'img');
    const label =
      `Chart of ${spec.series.join(', ')} over time` +
      (measured.length > 0 ? `, with what was measured of ${measured.join(', ')}` : '');
    canvas.setAttribute('aria-label', label);
    if (seek) {
      canvas.tabIndex = 0;
      canvas.classList.add('cxp-chart-seek');
      canvas.setAttribute('role', 'slider');
      canvas.setAttribute('aria-label', `${label}. Seek to a sample with arrow keys or tap.`);
      canvas.title = 'Select a time to pause and inspect its recorded frame';
      const choose = (step: number | null): void => {
        if (step === null) return;
        this.hover = null;
        this.drawnKey = '';
        seek(step);
      };
      canvas.addEventListener('click', (e) => {
        const t = this.view.timeAt(e.clientX - canvas.getBoundingClientRect().left);
        if (t !== null) choose(this.selection(t, 0));
      });
      canvas.addEventListener('keydown', (e) => {
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        if (e.key === 'Home') choose(this.selection(-Infinity, 1));
        else if (e.key === 'End') choose(this.selection(Infinity, -1));
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') choose(this.selection(this.cursor?.t ?? Infinity, -1));
        else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') choose(this.selection(this.cursor?.t ?? Infinity, 1));
        else return;
        e.preventDefault();
      });
    }
    canvas.addEventListener('pointermove', (e) => {
      const rect = canvas.getBoundingClientRect();
      this.hover = this.view.timeAt(e.clientX - rect.left);
      this.drawnKey = '';
      requestRender();
    });
    canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.drawnKey = '';
      requestRender();
    });
  }

  /** Nearest, previous or next sample across all series, even with sparse or grouped metrics. */
  private selection(t: number, direction: -1 | 0 | 1): number | null {
    let result: number | null = null;
    let best = Infinity;
    for (const name of this.spec.series) {
      const s = this.metrics?.get(name);
      if (!s?.length) continue;
      const j = lastAtOrBeforeT(s, t);
      for (const i of [j - 1, j, j + 1]) {
        if (i < 0 || i >= s.length) continue;
        const time = s.ts[i]!;
        if ((direction < 0 && time >= t) || (direction > 0 && time <= t)) continue;
        const distance = t === Infinity ? -time : t === -Infinity ? time : Math.abs(t - time);
        if (distance < best) {
          best = distance;
          result = s.steps[i]!;
        }
      }
    }
    return result;
  }

  update(
    metrics: MetricStore,
    cursor: Cursor | null,
    theme: CanvasTheme,
    themeVersion: number,
    marks: readonly ChangeMark[] = [],
  ): void {
    this.metrics = metrics;
    this.cursor = cursor;
    const at = this.hover ?? cursor?.t ?? null;
    const lines = this.spec.series.map((name, i) => ({
      series: metrics.get(name),
      color: theme.series[i % theme.series.length]!,
      measured: this.spec.measured[i]!,
    }));
    // The data's version: this chart's own series (another metric changing doesn't redraw it).
    const data = lines.map((l) => (l.series ? `${l.series.length}.${l.series.version}` : '-')).join(',');
    const key = `${data}|${themeVersion}|${at}|${cursor?.step}|${marks.length}`;
    if (key === this.drawnKey) return;
    this.drawnKey = key;
    const canvas = this.view.surface.canvas;
    if (canvas.tabIndex === 0) {
      const latest = this.selection(Infinity, -1) ?? 0;
      canvas.setAttribute('aria-valuemax', String(Math.max(latest, cursor?.step ?? 0)));
      canvas.setAttribute('aria-valuenow', String(cursor?.step ?? latest));
      canvas.setAttribute('aria-valuetext', `Step ${cursor?.step ?? latest}`);
    }
    this.view.draw(lines, data, theme, String(themeVersion), at, marks);
    lines.forEach((line, i) => {
      const swatch = this.el.querySelector<HTMLElement>(`.cxp-swatch[data-series="${i}"]`);
      if (swatch && swatch.style.background !== line.color) swatch.style.background = line.color;
      const series = line.series;
      let text = '–';
      if (series && series.length > 0) {
        const k = at === null ? series.length - 1 : lastAtOrBeforeT(series, at);
        if (k >= 0) text = formatNumber(series.values[k]!);
      }
      setText(this.values[i]!, text);
      if (this.now && i === 0) setText(this.now, text);
    });
  }

  destroy(): void {
    this.view.destroy();
    this.el.remove();
  }
}

/** A cx.bars or cx.histogram channel. The header counts, or says what the chosen bar is. */
export class BarsPanel {
  readonly el: HTMLElement;
  private readonly view: BarsView;
  private readonly meta = h('span', { class: 'cxp-panel-meta' });
  private hover: number | null = null;
  private selected: number | null = null;
  private payload: BarsPayload | undefined;
  private drawn: unknown[] = [];

  constructor(
    readonly spec: BarsSpec,
    private readonly requestRender: () => void,
    private readonly interactive: boolean,
    maxPixelRatio?: number,
  ) {
    const plot = h('div', { class: 'cxp-plot cxp-plot-bars' });
    this.el = h('section', { class: 'cxp-panel', attrs: { 'data-channel': spec.channel, 'data-kind': 'bars' } }, [
      h('header', { class: 'cxp-panel-head' }, [
        h('span', { class: 'cxp-panel-title', text: spec.title, attrs: { title: spec.title } }),
        this.meta,
      ]),
      plot,
    ]);
    this.view = new BarsView(plot, () => this.redraw(), maxPixelRatio);
    const canvas = this.view.surface.canvas;
    canvas.setAttribute('role', 'img');
    if (!interactive) return;
    canvas.tabIndex = 0;
    canvas.classList.add('cxp-chart-seek');
    canvas.setAttribute('role', 'slider');
    canvas.setAttribute('aria-valuemin', '0');
    canvas.title = 'Select a bar to read it · arrow keys to move · Esc to clear';
    const at = (e: PointerEvent | MouseEvent): number | null =>
      this.view.at(e.clientX - canvas.getBoundingClientRect().left);
    canvas.addEventListener('pointermove', (e) => {
      this.hover = at(e);
      this.redraw();
    });
    canvas.addEventListener('pointerleave', () => {
      this.hover = null;
      this.redraw();
    });
    canvas.addEventListener('click', (e) => {
      const bar = at(e);
      this.selected = bar === this.selected ? null : bar;
      this.redraw();
    });
    canvas.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const last = (this.payload?.values.data.length ?? 0) - 1;
      if (last < 0) return;
      if (e.key === 'Escape') this.selected = null;
      else if (e.key === 'Home') this.selected = 0;
      else if (e.key === 'End') this.selected = last;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') this.selected = Math.max(0, (this.selected ?? 1) - 1);
      else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') this.selected = Math.min(last, (this.selected ?? -1) + 1);
      else return;
      e.preventDefault();
      this.redraw();
    });
  }

  private redraw(): void {
    this.drawn = [];
    this.requestRender();
  }

  update(payload: ChannelPayload | undefined, theme: CanvasTheme, themeVersion: number): void {
    const bars = payload?.kind === 'bars' ? payload : undefined;
    if (this.drawn.length && this.drawn[0] === bars && this.drawn[1] === themeVersion) return;
    this.drawn = [bars, themeVersion];
    this.payload = bars;
    const chosen = this.hover ?? this.selected;
    const bar = bars && chosen !== null && chosen < bars.values.data.length ? chosen : null;
    this.view.draw(bars, theme, bar);
    const count = bars ? barsMeta(bars) : 'Waiting for data';
    const text = bar === null ? count : `${barName(bars!, bar)}: ${formatNumber(bars!.values.data[bar]!)}`;
    setText(this.meta, text);
    this.meta.classList.toggle('cxp-chosen', bar !== null);
    const canvas = this.view.surface.canvas;
    const axes = [bars?.y_label, bars?.x_label && `by ${bars.x_label}`].filter(Boolean).join(' ');
    const label = `Bar chart ${this.spec.title}${axes ? ` (${axes})` : ''}: ${count}`;
    canvas.setAttribute('aria-label', this.interactive ? `${label}. Read a bar with arrow keys or tap.` : label);
    if (!this.interactive) return;
    canvas.setAttribute('aria-valuemax', String(Math.max(0, (bars?.values.data.length ?? 0) - 1)));
    canvas.setAttribute('aria-valuenow', String(bar ?? 0));
    canvas.setAttribute('aria-valuetext', text);
  }

  destroy(): void {
    this.view.destroy();
    this.el.remove();
  }
}

const MAX_DEPTH = 20;

/**
 * JSON text of a value, at most `maxDepth` levels deep (deeper parts become "…") and about `maxChars` long; it
 * never recurses further than that, so any value (even one nested thousands deep) is safe to show.
 */
export function safeJson(value: unknown, indent = 0, maxDepth = MAX_DEPTH, maxChars = 20_000): string {
  let out = '';
  const pad = (depth: number): string => (indent ? `\n${' '.repeat(indent * depth)}` : '');
  const write = (v: unknown, depth: number): void => {
    if (out.length > maxChars) return;
    if (v === null || typeof v === 'boolean' || typeof v === 'number') {
      out += typeof v === 'number' && !Number.isFinite(v) ? 'null' : String(v);
    } else if (typeof v === 'string') {
      out += JSON.stringify(v.length > 2000 ? `${v.slice(0, 2000)}…` : v);
    } else if (typeof v !== 'object') {
      out += JSON.stringify(String(v));
    } else if (depth >= maxDepth) {
      out += '"…"';
    } else if (Array.isArray(v)) {
      out += '[';
      v.forEach((item, i) => {
        if (out.length > maxChars) return;
        out += (i ? ',' : '') + pad(depth + 1);
        write(item, depth + 1);
      });
      out += (v.length ? pad(depth) : '') + ']';
    } else {
      const entries = Object.entries(v as Record<string, unknown>);
      out += '{';
      entries.forEach(([key, item], i) => {
        if (out.length > maxChars) return;
        out += (i ? ',' : '') + pad(depth + 1) + JSON.stringify(key) + (indent ? ': ' : ':');
        write(item, depth + 1);
      });
      out += (entries.length ? pad(depth) : '') + '}';
    }
  };
  write(value, 0);
  return out.length > maxChars ? `${out.slice(0, maxChars)}…` : out;
}

function isScalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function scalarText(value: unknown): string {
  if (typeof value === 'number') return formatNumber(value, 6);
  if (typeof value === 'string') return value;
  return safeJson(value);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Renders any JSON value: a big number or text, a key/value list, a table of records, or JSON. */
export function renderValue(value: unknown): HTMLElement {
  if (isScalar(value)) {
    return h('div', {
      class: typeof value === 'number' ? 'cxp-big cxp-mono' : 'cxp-big',
      text: truncate(scalarText(value), 2000),
    });
  }
  if (Array.isArray(value)) {
    const records =
      value.length > 0 &&
      value.length <= 500 &&
      value.every((v) => typeof v === 'object' && v !== null && !Array.isArray(v));
    if (records) {
      const columns = [...new Set(value.flatMap((v) => Object.keys(v as object)))].slice(0, 24);
      if (columns.every((c) => value.every((v) => isScalar((v as Record<string, unknown>)[c] ?? null)))) {
        const table = h('table', { class: 'cxp-table' }, [
          h('thead', {}, [
            h(
              'tr',
              {},
              columns.map((c) => h('th', { text: c })),
            ),
          ]),
          h(
            'tbody',
            {},
            value.map((v) =>
              h(
                'tr',
                {},
                columns.map((c) => {
                  const cell = (v as Record<string, unknown>)[c];
                  return h('td', { text: cell === undefined ? '' : truncate(scalarText(cell), 200) });
                }),
              ),
            ),
          ),
        ]);
        return h('div', { class: 'cxp-table-wrap' }, [table]);
      }
    }
    if (value.length <= 200 && value.every(isScalar)) {
      return h('div', { class: 'cxp-mono', text: truncate(value.map(scalarText).join(', '), 4000) });
    }
  } else if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length <= 200) {
      const list = h('dl', { class: 'cxp-kv' });
      for (const [key, item] of entries) {
        list.append(
          h('dt', { text: key, attrs: { title: key } }),
          h('dd', { text: truncate(isScalar(item) ? scalarText(item) : safeJson(item, 0, MAX_DEPTH, 600), 500) }),
        );
      }
      return list;
    }
  }
  return h('pre', { class: 'cxp-pre', text: safeJson(value, 2) });
}

/** A cx.value channel. */
export class ValueCard {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private shown: unknown = Symbol('none');

  constructor(readonly name: string) {
    this.body = h('div', { class: 'cxp-card-body' });
    this.el = h('section', { class: 'cxp-panel', attrs: { 'data-channel': name, 'data-kind': 'value' } }, [
      h('header', { class: 'cxp-panel-head' }, [
        h('span', { class: 'cxp-panel-title', text: name, attrs: { title: name } }),
        h('span', { class: 'cxp-badge', text: 'value' }),
      ]),
      this.body,
    ]);
    this.show(undefined);
  }

  /** Shows a payload's value (redraws only when the payload changed). */
  show(payload: { value: unknown } | undefined): void {
    if (payload === this.shown) return;
    this.shown = payload;
    this.body.replaceChildren(
      payload === undefined ? h('div', { class: 'cxp-hint', text: 'Waiting for data' }) : renderValue(payload.value),
    );
  }

  /** Shows that the value couldn't be rendered. */
  fail(): void {
    this.body.replaceChildren(h('div', { class: 'cxp-hint', text: "Can't show this value" }));
  }

  destroy(): void {
    this.el.remove();
  }
}

const SHOWN_LOGS = 500;

/** The log panel: entries up to the shown step (the newest few hundred). */
export class LogPanel {
  readonly el: HTMLElement;
  private readonly list: HTMLElement;
  private readonly note: HTMLElement;
  private readonly meta: HTMLElement;
  private shownKey = '';
  private entries: unknown = null;
  private dropped = -1;
  private from = 0;
  private to = 0;
  /** Follow new entries unless the reader scrolled up. */
  private stick = true;

  constructor(private readonly seek?: (step: number) => void) {
    this.list = h('div', {
      class: 'cxp-logs',
      attrs: { role: 'log', 'aria-live': 'off', tabindex: '0', 'aria-label': 'Log' },
    });
    this.list.addEventListener('scroll', () => {
      this.stick = this.list.scrollHeight - this.list.scrollTop - this.list.clientHeight < 24;
    });
    this.note = h('div', { class: 'cxp-logs-note' });
    this.meta = h('span', { class: 'cxp-panel-meta' });
    this.el = h('section', { class: 'cxp-panel', attrs: { 'data-kind': 'log' } }, [
      h('header', { class: 'cxp-panel-head' }, [h('span', { class: 'cxp-panel-title', text: 'Log' }), this.meta]),
      this.note,
      this.list,
    ]);
    this.el.hidden = true;
  }

  update(logs: LogStore, upToStep: number | null, truncated: boolean): void {
    const count = upToStep === null ? logs.entries.length : logs.countAt(upToStep);
    const key = `${logs.version}|${count}|${truncated}`;
    if (key === this.shownKey) return;
    this.shownKey = key;
    setHidden(this.el, logs.entries.length === 0);
    setText(this.meta, `${count.toLocaleString('en-US')} entr${count === 1 ? 'y' : 'ies'}`);
    const from = Math.max(0, count - SHOWN_LOGS);
    const notes: string[] = [];
    if (from + logs.dropped > 0)
      notes.push(`${(from + logs.dropped).toLocaleString('en-US')} earlier entries not shown`);
    if (truncated) notes.push('the run wrote more entries than the log keeps');
    setText(this.note, notes.join('; '));
    setHidden(this.note, notes.length === 0);
    const row = (i: number): HTMLElement => {
      const entry = logs.entries[i]!;
      return h('div', { class: 'cxp-log', attrs: { 'data-level': entry.level } }, [
        this.seek
          ? h('button', {
              class: 'cxp-log-at',
              text: `${entry.step} · ${formatTime(entry.t)}`,
              attrs: { type: 'button', title: `Seek to step ${entry.step}` },
              on: { click: () => this.seek?.(entry.step) },
            })
          : h('span', { class: 'cxp-log-at', text: `${entry.step} · ${formatTime(entry.t)}` }),
        h('span', { class: 'cxp-log-level', text: entry.level }),
        h('span', { class: 'cxp-log-msg', text: truncate(entry.message, 4000) }),
      ]);
    };
    if (
      this.entries === logs.entries &&
      this.dropped === logs.dropped &&
      from >= this.from &&
      from <= this.to &&
      count >= this.to
    ) {
      // Moving forward: drop rows off the top, append the new ones.
      for (let i = this.from; i < from; i++) this.list.firstElementChild?.remove();
      for (let i = this.to; i < count; i++) this.list.append(row(i));
    } else {
      const rows: HTMLElement[] = [];
      for (let i = from; i < count; i++) rows.push(row(i));
      this.list.replaceChildren(...rows);
    }
    this.entries = logs.entries;
    this.dropped = logs.dropped;
    this.from = from;
    this.to = count;
    if (this.stick) this.list.scrollTop = 1e9;
  }
}
