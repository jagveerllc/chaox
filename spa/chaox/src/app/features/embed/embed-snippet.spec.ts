import { embedPath, embedSnippet } from './embed-snippet';

describe('embedSnippet', () => {
  it('frames the embed page with the values, escaped for an attribute', () => {
    expect(embedPath('a b')).toBe('/embed/a%20b');
    expect(
      embedSnippet('https://chaox.example', 's1', 'Boids & "friends" <3', 'p.n=5&seed=2')
    ).toBe(
      '<iframe src="https://chaox.example/embed/s1?p.n=5&amp;seed=2" title="Boids &amp; &quot;friends&quot; &lt;3" ' +
        'width="100%" height="560" style="border:0" loading="lazy" allow="fullscreen; clipboard-write"></iframe>'
    );
    expect(embedSnippet('https://chaox.example', 's1', 'Boids')).toContain(
      'src="https://chaox.example/embed/s1" '
    );
  });
});
