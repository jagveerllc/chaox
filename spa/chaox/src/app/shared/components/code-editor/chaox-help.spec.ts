import { CompletionContext } from '@codemirror/autocomplete';
import { python } from '@codemirror/lang-python';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { chaoxApi, chaoxCompletions, chaoxHelp, runs, signature } from './chaox-help';

const SIM = `import chaox as cx

params = cx.params(n=cx.integer(200, min=10), rate=0.3)


def setup(sim):
    sim.pos = sim.rng.random((sim.params.n, 2))
`;

/** What is suggested at the `|` in the code. */
async function suggestions(code: string, explicit = false) {
  const pos = code.indexOf('|');
  const state = EditorState.create({ doc: code.replace('|', ''), extensions: [python()] });
  const result = await chaoxCompletions(new CompletionContext(state, pos, explicit));
  return result?.options ?? [];
}

const labels = async (code: string, explicit = false) =>
  (await suggestions(code, explicit)).map((option) => option.label);

describe('the code editor’s help', () => {
  let view: EditorView | undefined;

  afterEach(() => view?.destroy());

  /** An editor with the cursor at the `|`. */
  function open(code: string): EditorView {
    const pos = code.indexOf('|');
    view = new EditorView({
      doc: code.replace('|', ''),
      selection: { anchor: pos },
      extensions: [python(), chaoxHelp()],
      parent: document.body,
    });
    return view;
  }

  function type(editor: EditorView, text: string): void {
    const at = editor.state.selection.main.head;
    editor.dispatch({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
      userEvent: 'input.type',
    });
  }

  const explained = (editor: EditorView) =>
    editor.dom.querySelector('.cm-chaox-help')?.textContent ?? null;

  it('knows the runtime’s functions, the sim object and the packages', () => {
    expect(chaoxApi.functions.map((fn) => fn.name)).toContain('points');
    expect(chaoxApi.sim.map((attribute) => attribute.name)).toContain('rng');
    expect(chaoxApi.packages).toHaveLength(6);
    const [log, metric] = ['log', 'metric'].map((name) =>
      chaoxApi.functions.find((fn) => fn.name === name)!
    );
    expect(signature(log)).toBe("cx.log(message, level='info')");
    expect(signature(metric)).toBe('cx.metric(name, value, group=, unit=)');
    expect(runs('Use `print()` too.')).toEqual([
      { text: 'Use ', code: false },
      { text: 'print()', code: true },
      { text: ' too.', code: false },
    ]);
  });

  it('suggests the functions after cx., grouped as the list below the code is', async () => {
    const options = await suggestions('import chaox as cx\ncx.po|');
    expect(options.map((option) => option.label)).toEqual(chaoxApi.functions.map((fn) => fn.name));
    expect(options[0].section).toEqual({ name: 'Parameters and settings', rank: 0 });
  });

  it('suggests the attributes of sim, those Chaox keeps and the simulation’s own', async () => {
    expect(await labels(`${SIM}    sim.|`)).toEqual([
      ...chaoxApi.sim.map((attribute) => attribute.name),
      'pos',
    ]);
  });

  it('suggests the parameters the simulation declares, with their values', async () => {
    const options = await suggestions(`${SIM}    x = sim.params.|`);
    expect(options.map(({ label, detail }) => [label, detail])).toEqual([
      ['n', 'cx.integer(200, min=10)'],
      ['rate', '0.3'],
    ]);
  });

  it('suggests a call’s other optional arguments', async () => {
    const options = await labels('cx.points("flock", xy, trail=3, b|)');
    expect(options).toContain('bounds=');
    expect(options).not.toContain('trail=');
    expect(options).not.toContain('xy=');
    // In a list inside the call, and in another call, they aren't arguments.
    expect(await labels('cx.points("flock", [b|])')).toEqual([]);
    expect(await labels('cx.points("flock", np.array(b|))')).toEqual([]);
    expect(await labels('cx.points("flock", xy) + b|')).toEqual([]);
  });

  it('suggests the packages a simulation can import, under their usual names', async () => {
    const options = await suggestions('import n|');
    expect(options.map((option) => option.label)).toContain('networkx');
    expect(options.find((option) => option.label === 'numpy')?.apply).toBe('numpy as np');
    expect((await suggestions('from n|')).find((o) => o.label === 'numpy')?.apply).toBe('numpy');
  });

  it('stays quiet in text and while writing plain Python, unless asked', async () => {
    expect(await labels('# cx.|')).toEqual([]);
    expect(await labels('"cx.|"')).toEqual([]);
    expect(await labels('f"{cx.|}"')).toContain('points');
    expect(await labels('speed = 3\nx = sp|')).toEqual([]);
    expect(await labels('speed = 3\nx = sp|', true)).toContain('speed');
    expect(await labels('np.|')).toEqual([]);
  });

  it('explains the call being written until the cursor leaves it', () => {
    const editor = open('import chaox as cx\ncx.log|\n');
    expect(explained(editor)).toBeNull();
    type(editor, '(');
    expect(explained(editor)).toContain("cx.log(message, level='info')");
    type(editor, '"hello"');
    expect(explained(editor)).toContain("Write a line to the run's log");
    type(editor, ')');
    expect(explained(editor)).toBeNull();
  });

  it('explains the call although a busy computer had no time to parse the change', () => {
    const editor = open('import chaox as cx\ncx.log|\n');
    // The change is made and its parse starts at 0. At the next look at the clock its time is over.
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    now.mockReturnValueOnce(0).mockReturnValueOnce(0);
    type(editor, '(');
    now.mockRestore();
    expect(explained(editor)).toContain("cx.log(message, level='info')");
  });

  it('explains nothing just because the cursor is in a call', () => {
    const editor = open('cx.log("hel|lo")');
    editor.dispatch({ selection: { anchor: 9 } });
    expect(explained(editor)).toBeNull();
  });
});
