import type { DataFile, DataLimits } from '@/api/types';
import {
  PREVIEW_BYTES,
  PREVIEW_LINES,
  PREVIEW_ROWS,
  checkUploads,
  dataFileNameProblem,
  dataSnippet,
  isDataFileName,
  parseDelimited,
  previewOf,
  sortFiles,
  suggestDataFileName,
} from './data-files';

const MB = 1024 * 1024;
const LIMITS: DataLimits = { maxFileBytes: 25 * MB, maxFiles: 3, maxTotalBytes: 40 * MB };

function file(name: string, size: number): DataFile {
  return { name, size, sha256: 'a'.repeat(64), uploadedAtUtc: '2026-11-05T10:00:00Z' };
}

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe('data file names', () => {
  it('follows the C16 rule', () => {
    for (const name of ['cities.csv', 'a', 'A-1_b.c', 'x'.repeat(100), '2024.json', 'data..csv']) {
      expect(isDataFileName(name)).toBe(true);
      expect(dataFileNameProblem(name)).toBeNull();
    }
    for (const name of [
      '',
      '.hidden',
      '_x',
      '-x',
      'x'.repeat(101),
      'a b.csv',
      'dir/a.csv',
      '..',
      'a.',
      'é.csv',
      'a\\b',
      'a\u0000',
    ]) {
      expect(isDataFileName(name)).toBe(false);
      expect(dataFileNameProblem(name)).toBeTruthy();
    }
  });

  it('says what is wrong', () => {
    expect(dataFileNameProblem('a b.csv')).toContain('no spaces');
    expect(dataFileNameProblem('.env')).toContain('start with a letter');
    expect(dataFileNameProblem('a.')).toContain('end with a dot');
    expect(dataFileNameProblem('x'.repeat(101))).toContain('100 characters');
  });

  it('suggests a name that follows the rule', () => {
    expect(suggestDataFileName('my data (2024).csv')).toBe('my_data_2024_.csv');
    expect(suggestDataFileName('.hidden.csv')).toBe('hidden.csv');
    expect(suggestDataFileName('Café.csv')).toBe('Cafe.csv');
    expect(suggestDataFileName('notes.')).toBe('notes');
    expect(suggestDataFileName('   ')).toBeNull();
    expect(suggestDataFileName('日本')).toBeNull();
  });

  it('copies the line that reads a file', () => {
    expect(dataSnippet('cities.csv')).toBe('cx.data("cities.csv")');
  });

  it('sorts by name, as the runtime lists them', () => {
    expect(sortFiles([file('b', 1), file('B', 1), file('a', 1)]).map((f) => f.name)).toEqual([
      'B',
      'a',
      'b',
    ]);
  });
});

describe('checkUploads', () => {
  it('accepts new files and replacements within the limits', () => {
    const existing = [file('a.csv', 10 * MB)];
    const checks = checkUploads(
      existing,
      [
        { name: 'a.csv', size: 20 * MB },
        { name: 'b.csv', size: 5 * MB },
      ],
      LIMITS
    );
    expect(checks).toEqual([
      { name: 'a.csv', size: 20 * MB, ok: true, replaces: existing[0] },
      { name: 'b.csv', size: 5 * MB, ok: true, replaces: null },
    ]);
  });

  it('refuses bad names, with a suggestion', () => {
    const [check] = checkUploads([], [{ name: 'my data.csv', size: 1 }], LIMITS);
    expect(check.ok).toBe(false);
    expect(check.ok === false && check.problem).toContain('"my_data.csv"');
  });

  it('refuses a file over the size limit', () => {
    const [check] = checkUploads([], [{ name: 'big.csv', size: 25 * MB + 1 }], LIMITS);
    expect(check.ok === false && check.problem).toBe(
      'It is 26,214,401 B; a data file may be at most 26,214,400 B.'
    );
    const [big] = checkUploads([], [{ name: 'big.csv', size: 30 * MB }], LIMITS);
    expect(big.ok === false && big.problem).toBe('It is 30 MB; a data file may be at most 25 MB.');
  });

  it('counts files as if those before were uploaded, and replacements add none', () => {
    const checks = checkUploads(
      [file('a', 1), file('b', 1)],
      [
        { name: 'a', size: 1 },
        { name: 'c', size: 1 },
        { name: 'd', size: 1 },
      ],
      LIMITS
    );
    expect(checks.map((c) => c.ok)).toEqual([true, true, false]);
    expect(checks[2].ok === false && checks[2].problem).toContain('at most 3 data files');
  });

  it('adds up the total without the replaced files', () => {
    const checks = checkUploads(
      [file('a', 20 * MB), file('b', 10 * MB)],
      [
        { name: 'a', size: 25 * MB },
        { name: 'c', size: 6 * MB },
      ],
      LIMITS
    );
    // 25 + 10 = 35 MB; another 6 MB would be 41 MB, over the 40 MB total.
    expect(checks.map((c) => c.ok)).toEqual([true, false]);
    expect(checks[1].ok === false && checks[1].problem).toContain(
      '41 MB in all; a simulation version may hold at most 40 MB'
    );
  });

  it('refuses a second file of the same name in one batch, and refused files take no room', () => {
    const checks = checkUploads(
      [],
      [
        { name: 'a', size: 30 * MB },
        { name: 'b', size: 1 },
        { name: 'b', size: 2 },
        { name: 'c', size: 25 * MB },
      ],
      LIMITS
    );
    expect(checks.map((c) => c.ok)).toEqual([false, true, false, true]);
    expect(checks[2].ok === false && checks[2].problem).toContain('same name');
  });
});

describe('parseDelimited', () => {
  it('reads quoted fields with delimiters, quotes and line breaks', () => {
    const { rows, complete } = parseDelimited(
      'name,note\r\n"Paris, FR","said ""hi""\nthen left"\nOslo,\n',
      ',',
      10
    );
    expect(rows).toEqual([
      ['name', 'note'],
      ['Paris, FR', 'said "hi"\nthen left'],
      ['Oslo', ''],
    ]);
    expect(complete).toBe(true);
  });

  it('keeps the last row without a final line break', () => {
    expect(parseDelimited('a\tb\n1\t2', '\t', 10).rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });

  it('stops after maxRows rows, and says rows were left out', () => {
    const { rows, complete } = parseDelimited('a\n1\n2\n3\n', ',', 2);
    expect(rows).toEqual([['a'], ['1']]);
    expect(complete).toBe(false);
  });

  it('drops the last row of a head, which may be cut', () => {
    expect(parseDelimited('a,b\n1,2\n3,', ',', 10, true)).toEqual({
      rows: [
        ['a', 'b'],
        ['1', '2'],
      ],
      complete: false,
    });
  });
});

describe('previewOf', () => {
  it('shows a CSV as a header and its first rows', () => {
    const csv = ['city,pop', ...Array.from({ length: 80 }, (_, i) => `c${i},${i}`)].join('\n');
    const preview = previewOf('cities.csv', bytes(csv));
    expect(preview.kind).toBe('table');
    if (preview.kind !== 'table') return;
    expect(preview.header).toEqual(['city', 'pop']);
    expect(preview.rows.length).toBe(PREVIEW_ROWS);
    expect(preview.rows[0]).toEqual(['c0', '0']);
    expect(preview.truncated).toBe(true);
  });

  it('reads a TSV with tabs, pads short rows and keeps markup as text', () => {
    const preview = previewOf('t.tsv', bytes('﻿a\tb\n<img src=x onerror=alert(1)>\n'));
    expect(preview).toEqual({
      kind: 'table',
      header: ['a', 'b'],
      rows: [['<img src=x onerror=alert(1)>', '']],
      truncated: false,
    });
  });

  it('shows the first lines of JSON or text', () => {
    const text = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
    const preview = previewOf('notes.txt', bytes(text));
    expect(preview.kind === 'text' && preview.lines.length).toBe(PREVIEW_LINES);
    expect(preview.kind === 'text' && preview.truncated).toBe(true);
    expect(previewOf('a.json', bytes('{"a": 1}\n'))).toEqual({
      kind: 'text',
      lines: ['{"a": 1}'],
      truncated: false,
    });
  });

  it('reads only the head of a large file, without a character cut in two', () => {
    // "é" is two bytes in UTF-8; the head ends between them.
    const big = new Uint8Array(PREVIEW_BYTES + 10).fill(0x61);
    big[PREVIEW_BYTES - 1] = 0xc3;
    big[PREVIEW_BYTES] = 0xa9;
    big[100] = 0x0a;
    const preview = previewOf('big.txt', big.buffer);
    expect(preview.kind).toBe('text');
    expect(preview.kind === 'text' && preview.lines.length).toBe(1);
    expect(preview.kind === 'text' && preview.truncated).toBe(true);
  });

  it('has no preview for binary, NumPy, non-UTF-8 or empty files', () => {
    expect(previewOf('a.npy', bytes('x'))).toEqual({
      kind: 'none',
      reason: 'A NumPy file: read it with np.load(cx.data("a.npy")).',
    });
    expect(previewOf('a.xlsx', bytes('x')).kind).toBe('none');
    expect(previewOf('a.bin', new Uint8Array([0xff, 0xfe, 0x00]).buffer).kind).toBe('none');
    expect(previewOf('a.dat', new Uint8Array([0x61, 0x00, 0x62]).buffer).kind).toBe('none');
    expect(previewOf('a.csv', new ArrayBuffer(0))).toEqual({
      kind: 'none',
      reason: 'This file is empty.',
    });
  });
});
