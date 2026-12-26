import { diffLines, withContext, type DiffLine } from './line-diff';

const short = (lines: DiffLine[]) =>
  lines.map((l) => `${l.kind === 'add' ? '+' : l.kind === 'remove' ? '-' : ' '}${l.text}`);

describe('diffLines', () => {
  it('marks a changed line as removed then added, with both line numbers', () => {
    const diff = diffLines('a\nb\nc\n', 'a\nB\nc\n');

    expect(short(diff.lines)).toEqual([' a', '-b', '+B', ' c']);
    expect(diff.lines.map((l) => [l.oldLine, l.newLine])).toEqual([
      [1, 1],
      [2, null],
      [null, 2],
      [3, 3],
    ]);
    expect(diff).toMatchObject({ added: 1, removed: 1, tooLarge: false });
  });

  it('finds insertions and deletions in the middle', () => {
    const diff = diffLines(
      'import x\ndef setup(sim):\n    pass\ndef step(sim, dt):\n    pass\n',
      'import x\nimport y\ndef setup(sim):\n    sim.n = 1\ndef step(sim, dt):\n    pass\n'
    );

    expect(short(diff.lines)).toEqual([
      ' import x',
      '+import y',
      ' def setup(sim):',
      '-    pass',
      '+    sim.n = 1',
      ' def step(sim, dt):',
      '     pass',
    ]);
  });

  it('handles empty texts, line ends and identical texts', () => {
    expect(short(diffLines('', 'a\nb').lines)).toEqual(['+a', '+b']);
    expect(short(diffLines('a\r\nb\r\n', '').lines)).toEqual(['-a', '-b']);
    expect(diffLines('a\r\nb', 'a\nb\n')).toMatchObject({ added: 0, removed: 0 });
  });

  it('gives up line by line on huge middles, but still says what changed', () => {
    const before = Array.from({ length: 2500 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 2500 }, (_, i) => `new ${i}`).join('\n');

    const diff = diffLines(before, after);

    expect(diff).toMatchObject({ tooLarge: true, added: 2500, removed: 2500 });
  });
});

describe('withContext', () => {
  it('keeps three lines around each change and folds the rest', () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const after = before.replace('line 10', 'line ten');

    const view = withContext(diffLines(before, after));

    expect(view[0]).toEqual({ kind: 'gap', lines: 6 });
    expect(view.slice(1, 9).map((row) => (row.kind === 'gap' ? 'gap' : row.text))).toEqual([
      'line 7',
      'line 8',
      'line 9',
      'line 10',
      'line ten',
      'line 11',
      'line 12',
      'line 13',
    ]);
    expect(view[9]).toEqual({ kind: 'gap', lines: 7 });
  });

  it('shows nothing when nothing changed', () => {
    expect(withContext(diffLines('a\nb', 'a\nb'))).toEqual([]);
  });
});
