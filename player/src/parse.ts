/** Parsers for a recording's text files: metrics.csv and logs.jsonl (CONTRACTS.md C4). */

import { checkLogEntry } from './decode';
import { FormatError, describe } from './errors';
import type { RunInfo } from './replay';
import type { LogEntry, MetricRow } from './types';

const COLUMNS = ['step', 't', 'name', 'value'] as const;
const NON_FINITE = new Set(['nan', '-nan', 'inf', '+inf', '-inf', 'infinity', '+infinity', '-infinity']);
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** A declared metrics file needs a row count and every observation needs a known step horizon. */
export function checkMetricCounts(rows: number | undefined, steps: number | null): void {
  if (rows === undefined || !Number.isSafeInteger(rows) || rows < 0)
    throw new FormatError('run.json metrics.rows must be a non-negative integer');
  if (rows > 0 && (steps === null || !Number.isSafeInteger(steps) || steps < 0))
    throw new FormatError('run.json steps_completed must be a non-negative integer for recorded metrics');
}

/**
 * Calls `row(step, t, name, value)` for every data row of a metrics.csv (`step,t,name,value`, RFC 4180 quoting,
 * LF or CRLF line ends). Standalone CSV maps empty and non-finite values to null. C4 uses empty fields for gaps.
 * Pass a recording's manifest info to verify its row count, line termination and step order. A consumer
 * should publish the parsed results only after this returns successfully.
 */
export function forEachMetricRow(text: string, row: OnMetricRow, info?: MetricCounts): number {
  return metricReader(text, row, info)(Infinity)!;
}

type OnMetricRow = (step: number, t: number, name: string, value: number | null) => void;
type MetricCounts = Pick<RunInfo, 'metricRows' | 'stepsCompleted'>;

/**
 * The same in pieces: each call reads at most that many more lines, and the one that reaches the end says how many
 * rows there were.
 */
export function metricReader(
  text: string,
  row: OnMetricRow,
  info?: MetricCounts,
): (lines: number) => number | undefined {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  let line = 1;
  let fields: string[] = [];
  let columns: number[] | null = null;
  let count = 0;
  const expected = info?.metricRows;
  if (info) checkMetricCounts(expected, info.stepsCompleted);
  const previous = info ? new Map<string, number>() : null;
  // C4 writers terminate every row. Losing the last digits can leave a plausible but incorrect value.
  if (previous && !text.endsWith('\n')) throw new FormatError('metrics.csv has an unterminated final row');

  const fail = (message: string): never => {
    throw new FormatError(`metrics.csv line ${line}: ${message}`);
  };

  const endRecord = (): void => {
    if (columns === null) {
      if (previous && (fields.length !== COLUMNS.length || fields.some((f, i) => f !== COLUMNS[i])))
        fail('the recorded header must be "step,t,name,value"');
      const names = fields.map((f) => f.trim());
      columns = COLUMNS.map((c) => names.indexOf(c));
      if (columns.some((c) => c < 0))
        fail(`the header must be "step,t,name,value", got ${JSON.stringify(names.join(','))}`);
      return;
    }
    if (previous && fields.length !== COLUMNS.length) fail('expected four fields in a recorded metric');
    if (fields.length === 1 && fields[0] === '') return; // a blank line
    const get = (c: number): string =>
      fields[columns![c]!] ?? fail(`expected ${columns!.length} fields, got ${fields.length}`);
    const stepText = get(0);
    const step = Number(stepText);
    if (stepText === '' || !Number.isInteger(step) || step < 0)
      fail(`step ${JSON.stringify(stepText)} is not a whole number`);
    const tText = get(1);
    const t = Number(tText);
    if (tText.trim() === '' || !Number.isFinite(t)) fail(`t ${JSON.stringify(tText)} is not a number`);
    const name = get(2);
    if (name === '') fail('the metric name is empty');
    if (previous) {
      if (!name.trim() || name.length > 400 || (name.length > 200 && [...name].length > 200))
        fail('invalid metric name');
      if (!DECIMAL.test(tText)) fail('invalid recorded time');
      if (!/^\d+$/.test(stepText) || !Number.isSafeInteger(step) || step > (info?.stepsCompleted ?? -1))
        fail('step is outside the recording');
      if (step <= (previous.get(name) ?? -1)) fail('metric steps must increase');
      previous.set(name, step);
    }
    const valueText = previous ? get(3) : get(3).trim();
    let value: number | null = null;
    if (valueText !== '' && !NON_FINITE.has(valueText.toLowerCase())) {
      value = Number(valueText);
      if (Number.isNaN(value)) fail(`value ${JSON.stringify(valueText)} is not a number`);
      if (!Number.isFinite(value)) value = null;
    }
    if (previous && valueText !== '' && (!DECIMAL.test(valueText) || value === null)) fail('invalid recorded value');
    row(step, t, name, value);
    count++;
  };

  return (lines) => {
    const until = line + lines - 1;
    while (i < n) {
      if (line > until) return undefined;
      // One field.
      let field: string;
      if (text.charCodeAt(i) === 34 /* " */) {
        let out = '';
        let j = i + 1;
        for (;;) {
          const q = text.indexOf('"', j);
          if (q < 0) fail('a quoted field is not closed');
          out += text.slice(j, q);
          for (let k = j; k < q; k++) if (text.charCodeAt(k) === 10) line++;
          if (text.charCodeAt(q + 1) === 34) {
            out += '"';
            j = q + 2;
          } else {
            j = q + 1;
            break;
          }
        }
        field = out;
        i = j;
        const c = text.charCodeAt(i);
        if (i < n && c !== 44 && c !== 10 && c !== 13) fail('unexpected text after a quoted field');
      } else {
        let j = i;
        while (j < n) {
          const c = text.charCodeAt(j);
          if (c === 44 || c === 10 || c === 13) break;
          j++;
        }
        field = text.slice(i, j);
        i = j;
      }
      fields.push(field);
      // What ends it.
      const c = text.charCodeAt(i);
      if (c === 44) {
        i++;
        if (i === n) fields.push('');
        else continue;
      }
      if (c === 13) {
        if (previous && text.charCodeAt(i + 1) !== 10) fail('incomplete line ending');
        i++;
      }
      if (text.charCodeAt(i) === 10) i++;
      endRecord();
      fields = [];
      line++;
    }
    if (columns === null) throw new FormatError('metrics.csv is empty (no header)');
    if (expected !== undefined && count !== expected)
      throw new FormatError(`metrics.csv has ${count} rows; run.json says ${expected}`);
    return count;
  };
}

/** Parses metrics.csv into rows. */
export function parseMetricsCsv(text: string): MetricRow[] {
  const rows: MetricRow[] = [];
  forEachMetricRow(text, (step, t, name, value) => rows.push({ step, t, name, value }));
  return rows;
}

/** Parses logs.jsonl: one `{"step", "t", "level", "message"}` object per line; blank lines are skipped. */
export function parseLogsJsonl(text: string): LogEntry[] {
  const entries: LogEntry[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (raw === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new FormatError(`logs.jsonl line ${i + 1}: not valid JSON (${describe(error)})`);
    }
    entries.push(checkLogEntry(parsed, `logs.jsonl line ${i + 1}`));
  }
  return entries;
}
