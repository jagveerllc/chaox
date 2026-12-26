import { guideParts, isGuide, liveMarkdown } from './guide-parts';

const origin = 'https://chaox.example';
const link = (key: string, query = '') => `${origin}/shared${query}#${key}`;
const parts = (readme: string) => guideParts(readme, origin);

describe('guideParts', () => {
  it('shows the links that have a line of their own, together when they are in one paragraph', () => {
    const readme = `# Flocks

Which flock turns first?

[Weak](${link('a.1', '?metric=order')})
[Strong](${link('b.2')})

And over many of them:

[Order by alignment](${link('c.3')})

The end.
`;
    expect(parts(readme)).toEqual([
      { text: '# Flocks\n\nWhich flock turns first?\n\n' },
      {
        live: [
          { label: 'Weak', key: 'a.1', metric: 'order' },
          { label: 'Strong', key: 'b.2', metric: null },
        ],
      },
      { text: '\n\nAnd over many of them:\n\n' },
      { live: [{ label: 'Order by alignment', key: 'c.3', metric: null }] },
      { text: '\n\nThe end.\n' },
    ]);
  });

  it('shows an address without a label', () => {
    expect(parts(link('a.1'))).toEqual([{ live: [{ label: '', key: 'a.1', metric: null }] }]);
  });

  it.each([
    ['in a sentence', `See [this run](${link('a.1')}).`],
    ['two on a line', `[A](${link('a.1')}) [B](${link('b.2')})`],
    ['in a list', `- [A](${link('a.1')})`],
    ['in code', `\`\`\`\n[A](${link('a.1')})\n\`\`\``],
    ['of another site', '[A](https://elsewhere.example/shared#a.1)'],
    ['to another page', `[A](${origin}/simulations/1#a.1)`],
    ['without a key', `[A](${origin}/shared)`],
    ['written as HTML', `<a href="${link('a.1')}">A</a>`],
  ])('leaves a link alone %s', (_, readme) => {
    expect(isGuide(readme, origin)).toBe(false);
    expect(parts(readme)).toEqual([{ text: readme }]);
  });

  it('keeps the targets that are listed at the end for every piece of text', () => {
    const readme = `[Before][paper]\n\n[A](${link('a.1')})\n\n[After][paper]\n\n[paper]: https://example.org/paper\n`;
    const texts = parts(readme).flatMap((part) => ('text' in part ? [part.text] : []));
    expect(texts).toHaveLength(2);
    for (const text of texts) expect(text).toContain('[paper]: https://example.org/paper');
  });

  it('is empty for an empty readme', () => {
    expect(parts('')).toEqual([]);
    expect(isGuide('', origin)).toBe(false);
  });
});

describe('liveMarkdown', () => {
  it('writes a line that shows the same label again', () => {
    const line = liveMarkdown(link('a.1'), 'beta = [1, *2*]\nlow', 'infected share');
    expect(parts(line)).toEqual([
      { live: [{ label: 'beta = [1, *2*] low', key: 'a.1', metric: 'infected share' }] },
    ]);
    expect(line).toContain('](https://chaox.example/shared?metric=infected+share#a.1)');
  });
});
