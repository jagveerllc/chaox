import { fromPythonFile, nameFrom } from './new-simulation';

const file = (text: string, name = 'my_model.py') => new File([text], name);

describe('nameFrom', () => {
  it('is the first line, cut between words when it is long', () => {
    expect(nameFrom('  A flock of birds\nthat turns')).toBe('A flock of birds');
    expect(
      nameFrom('Rabbits and foxes on a grid, with grass that grows back, counted together')
    ).toBe('Rabbits and foxes on a grid, with grass that grows back…');
    expect(nameFrom('x'.repeat(100))).toBe(`${'x'.repeat(60)}…`);
  });
});

describe('fromPythonFile', () => {
  it('clips a long description to the server limit', async () => {
    const source = '"""Simulation\n' + 'x'.repeat(1200) + '"""';
    const simulation = await fromPythonFile(new File([source], 'model.py'));
    expect(simulation.description).toHaveLength(1000);
  });

  it('takes the name and the description from the docstring', async () => {
    const source =
      '# A comment\n"""Epidemic\n\nPeople infect\ntheir neighbours.\n"""\nimport chaox\n';

    expect(await fromPythonFile(file(source.replaceAll('\n', '\r\n')))).toEqual({
      name: 'Epidemic',
      description: 'People infect their neighbours.',
      sourceCode: source,
    });
  });

  it("is named after the file when it has no docstring, and a later string isn't one", async () => {
    const source = 'import chaox as cx\nTEXT = """Not this"""\n';

    expect(await fromPythonFile(file(source))).toEqual({
      name: 'my_model',
      description: '',
      sourceCode: source,
    });
  });

  it('refuses what cannot be a simulation', async () => {
    await expect(fromPythonFile(file(' \n'))).rejects.toThrow('has no Python code in it');
    await expect(fromPythonFile(file('PK\0\0'))).rejects.toThrow('has no Python code in it');
    await expect(fromPythonFile(file('#'.repeat(256 * 1024 + 1)))).rejects.toThrow('at most');
  });
});
