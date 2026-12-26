import { describe, expect, it } from 'vitest';
import { FormatError, forEachMetricRow, parseLogsJsonl, parseMetricsCsv } from '../../src';

describe('parseMetricsCsv', () => {
  it('requires counts when manifest info is supplied, even for otherwise valid CSV', () => {
    const header = 'step,t,name,value\n';
    const csv = header + '0,0,m,1\n';
    expect(() => forEachMetricRow(csv, () => {}, { stepsCompleted: 0 })).toThrow(/metrics.rows/);
    expect(() => forEachMetricRow(csv, () => {}, { metricRows: 1, stepsCompleted: null })).toThrow(/steps_completed/);
    expect(forEachMetricRow(header, () => {}, { metricRows: 0, stepsCompleted: null })).toBe(0);
    expect(forEachMetricRow(csv, () => {}, { metricRows: 1, stepsCompleted: 0 })).toBe(1);
  });
  it('checks C4 counts and preserves quoted Unicode names, line breaks, missing values and exponents', () => {
    const text = 'step,t,name,value\r\n0,0,"Δ, ""📈""\nvalue",\r\n1,.5,"Δ, ""📈""\nvalue",+1.3e-2\r\n';
    const rows: unknown[][] = [];
    expect(forEachMetricRow(text, (...fields) => rows.push(fields), { metricRows: 2, stepsCompleted: 1 })).toBe(2);
    expect(rows).toEqual([
      [0, 0, 'Δ, "📈"\nvalue', null],
      [1, 0.5, 'Δ, "📈"\nvalue', 0.013],
    ]);
  });
  it.each(['0,0,m,NaN', '0,0,m,Infinity', '0,0,m,1e999', '0,0,m,0x10', '1,1, ,1', '0,0x1,m,4', '0,0,m,4,x'])(
    'rejects invalid C4 numeric data and columns: %s',
    (line) => {
      expect(() =>
        forEachMetricRow(`step,t,name,value\n${line}\n`, () => {}, { metricRows: 1, stepsCompleted: 1 }),
      ).toThrow(FormatError);
    },
  );
  it('checks the C4 header even when the column names would be usable as standalone CSV', () => {
    const csv = 'step,t,value,name\n0,0,1,m\n';
    expect(parseMetricsCsv(csv)).toHaveLength(1);
    expect(() => forEachMetricRow(csv, () => {}, { metricRows: 1, stepsCompleted: 0 })).toThrow(FormatError);
  });
  it('reads rows in long format', () => {
    const rows = parseMetricsCsv('step,t,name,value\n0,0.0,mean speed,1.5\n1,0.1,mean speed,1.75\n1,0.1,infected,3\n');
    expect(rows).toEqual([
      { step: 0, t: 0, name: 'mean speed', value: 1.5 },
      { step: 1, t: 0.1, name: 'mean speed', value: 1.75 },
      { step: 1, t: 0.1, name: 'infected', value: 3 },
    ]);
  });

  it('reads an empty value, and non-finite values, as null', () => {
    const rows = parseMetricsCsv('step,t,name,value\n0,0,a,\n1,1,a,nan\n2,2,a,inf\n3,3,a,-Infinity\n4,4,a,1e-3\n');
    expect(rows.map((r) => r.value)).toEqual([null, null, null, null, 0.001]);
  });

  it('handles quoted names (commas, quotes, line breaks), CRLF, a BOM and a missing final newline', () => {
    const text = '﻿step,t,name,value\r\n0,0,"a, b",1\r\n1,0.5,"say ""hi""",2\r\n2,1,"two\nlines",3';
    expect(parseMetricsCsv(text)).toEqual([
      { step: 0, t: 0, name: 'a, b', value: 1 },
      { step: 1, t: 0.5, name: 'say "hi"', value: 2 },
      { step: 2, t: 1, name: 'two\nlines', value: 3 },
    ]);
  });

  it('finds columns by name and skips blank lines', () => {
    expect(parseMetricsCsv('name,value,step,t\n\nx,4,2,0.2\n\n')).toEqual([{ step: 2, t: 0.2, name: 'x', value: 4 }]);
  });

  it('reads a header-only file as no rows', () => {
    expect(parseMetricsCsv('step,t,name,value\n')).toEqual([]);
  });

  const bad: [string, string, RegExp][] = [
    ['an empty file', '', /empty/],
    ['a wrong header', 'step,time,metric,value\n', /header must be "step,t,name,value"/],
    ['a step that is not a whole number', 'step,t,name,value\n1.5,0,a,1\n', /line 2: step "1.5" is not a whole number/],
    ['a negative step', 'step,t,name,value\n-1,0,a,1\n', /step "-1"/],
    ['a t that is not a number', 'step,t,name,value\n1,abc,a,1\n', /line 2: t "abc" is not a number/],
    [
      'a value that is not a number',
      'step,t,name,value\n0,0,a,1\n1,0,a,lots\n',
      /line 3: value "lots" is not a number/,
    ],
    ['a missing field', 'step,t,name,value\n1,0,a\n', /expected 4 fields, got 3/],
    ['an empty name', 'step,t,name,value\n1,0,,1\n', /name is empty/],
    ['an unclosed quote', 'step,t,name,value\n1,0,"a,1\n', /quoted field is not closed/],
    ['text after a closing quote', 'step,t,name,value\n1,0,"a"b,1\n', /unexpected text after a quoted field/],
  ];

  it.each(bad)('rejects %s', (_name, text, message) => {
    expect(() => parseMetricsCsv(text)).toThrow(FormatError);
    expect(() => parseMetricsCsv(text)).toThrow(message);
  });

  it('streams rows without building objects', () => {
    const seen: string[] = [];
    const count = forEachMetricRow('step,t,name,value\n0,0,a,1\n0,0,b,\n', (step, t, name, value) => {
      seen.push(`${step}/${t}/${name}/${value}`);
    });
    expect(count).toBe(2);
    expect(seen).toEqual(['0/0/a/1', '0/0/b/null']);
  });
});

describe('parseLogsJsonl', () => {
  it('reads one entry per line and skips blank lines', () => {
    const text =
      '{"step":0,"t":0,"level":"info","message":"setup"}\n\n{"step":3,"t":0.3,"level":"warn","message":"hot"}\n';
    expect(parseLogsJsonl(text)).toEqual([
      { step: 0, t: 0, level: 'info', message: 'setup' },
      { step: 3, t: 0.3, level: 'warn', message: 'hot' },
    ]);
  });

  it('defaults a missing level to info', () => {
    expect(parseLogsJsonl('{"step":0,"t":0,"message":"x"}')[0]!.level).toBe('info');
  });

  it('reports the line of malformed entries', () => {
    expect(() => parseLogsJsonl('{"step":0,"t":0,"message":"ok"}\n{"step":1,')).toThrow(
      /logs.jsonl line 2: not valid JSON/,
    );
    expect(() => parseLogsJsonl('[1,2]')).toThrow(/line 1: a log entry must be an object/);
    expect(() => parseLogsJsonl('{"step":"1","t":0,"message":"x"}')).toThrow(/numeric step and t/);
    expect(() => parseLogsJsonl('{"step":1,"t":0,"message":5}')).toThrow(/needs a message/);
  });
});
