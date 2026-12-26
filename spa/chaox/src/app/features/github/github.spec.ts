import {
  badgeMarkdown,
  dataFileNames,
  fetchSimulation,
  fileName,
  gitHubUrl,
  parseGitHubLink,
} from './github';
import { stubGitHub } from './github.testing';

const LIMITS = { maxFileBytes: 100, maxFiles: 2, maxTotalBytes: 150 };
const FILE = { repository: 'ada/models', path: 'main/sims/flock.py' };

describe('parseGitHubLink', () => {
  it.each([
    ['https://github.com/ada/models/blob/main/sims/flock.py'],
    [' github.com/ada/models/blob/main/sims/flock.py#L3-L9 '],
    ['https://www.github.com/ada/models/raw/refs/heads/main/sims/flock.py?raw=true'],
    ['https://raw.githubusercontent.com/ada/models/main/sims/flock.py'],
    ['https://raw.githubusercontent.com/ada/models/refs/heads/main/sims/flock.py'],
  ])('finds the file of %s', (link) => {
    expect(parseGitHubLink(link)).toEqual(FILE);
  });

  it('keeps names as links have them', () => {
    const file = parseGitHubLink('https://github.com/ada/models/blob/my/branch/a flock (2).py')!;
    expect(gitHubUrl(file)).toBe('https://github.com/ada/models/blob/my/branch/a%20flock%20(2).py');
    expect(fileName(file)).toBe('a flock (2).py');
    expect(badgeMarkdown('https://chaox.example', file)).toBe(
      '[![Open in Chaox](https://chaox.example/open-in-chaox.svg)]' +
        '(https://chaox.example/github/ada/models/blob/my/branch/a%20flock%20%282%29.py)'
    );
  });

  it.each([
    [''],
    ['flock.py'],
    ['https://github.com/ada/models'],
    ['https://github.com/ada/models/tree/main/sims'],
    ['https://github.com/ada/models/blob/main/data.csv'],
    ['https://github.com/ada/models/blob/flock.py'],
    ['https://gist.github.com/ada/models/blob/main/flock.py'],
    ['https://example.com/ada/models/blob/main/flock.py'],
    [`https://github.com/ada/models/blob/main/${'a'.repeat(500)}.py`],
  ])('refuses %s', (link) => {
    expect(parseGitHubLink(link)).toBeNull();
  });
});

describe('fetchSimulation', () => {
  it('gets the code and the data files that it names, and says which are not there', async () => {
    const code = [
      '"""Flock"""',
      'a = cx.data("birds.csv")',
      "b = cx.data( 'birds.csv' )",
      'c = cx.data("wind.csv")',
      'd = cx.data(name)',
    ].join('\n');
    const requests = stubGitHub({
      'ada/models/main/sims/flock.py': code,
      'ada/models/main/sims/data/birds.csv': 'x\n1\n',
    });

    const found = await fetchSimulation(FILE, LIMITS);

    expect(found).toMatchObject({
      name: 'Flock',
      sourceCode: code,
      gitHubUrl: 'https://github.com/ada/models/blob/main/sims/flock.py',
      missing: ['wind.csv'],
    });
    expect(found.files.map(({ name, size }) => [name, size])).toEqual([['birds.csv', 4]]);
    expect(requests.every(({ init }) => init?.signal)).toBe(true);
    // Nothing about the person goes along.
    expect(requests.map(({ init }) => [init?.credentials, init?.referrerPolicy])).toEqual(
      requests.map(() => ['omit', 'no-referrer'])
    );
  });

  it('cancels a declared oversize response before reading it', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(body, { headers: { 'Content-Length': '999999' } }))
    );
    await expect(fetchSimulation(FILE, LIMITS)).rejects.toThrow('flock.py');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('checks the actual body even when a server understates its size', async () => {
    const response = new Response('x'.repeat(262145), { headers: { 'Content-Length': '1' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(fetchSimulation(FILE, LIMITS)).rejects.toThrow('flock.py');
  });

  it('counts a file that Git LFS keeps elsewhere as missing', async () => {
    stubGitHub({
      'ada/models/main/sims/flock.py': 'cx.data("birds.csv")',
      'ada/models/main/sims/data/birds.csv':
        'version https://git-lfs.github.com/spec/v1\noid sha256:ab\nsize 9000\n',
    });

    expect(await fetchSimulation(FILE, LIMITS)).toMatchObject({
      files: [],
      missing: ['birds.csv'],
    });
  });

  it('gets only the code where the server keeps no data files', async () => {
    const requests = stubGitHub({ 'ada/models/main/sims/flock.py': 'x = cx.data("birds.csv")' });

    expect(await fetchSimulation(FILE, null)).toMatchObject({ files: [], missing: [] });
    expect(requests).toHaveLength(1);
  });

  it('never asks for more files than a simulation can have', async () => {
    const names = ['a.csv', 'b.csv', 'c.csv'];
    expect(dataFileNames(names.map((name) => `cx.data("${name}")`).join('\n'))).toEqual(names);
    const requests = stubGitHub({
      'ada/models/main/sims/flock.py': names.map((name) => `cx.data("${name}")`).join('\n'),
    });

    await fetchSimulation(FILE, LIMITS);
    expect(requests).toHaveLength(1 + LIMITS.maxFiles);
  });

  it('says what went wrong', async () => {
    stubGitHub({});
    await expect(fetchSimulation(FILE, LIMITS)).rejects.toThrow('GitHub shows no flock.py');
    stubGitHub({ 'ada/models/main/sims/flock.py': 429 });
    await expect(fetchSimulation(FILE, LIMITS)).rejects.toThrow('too many requests');
    stubGitHub(null);
    await expect(fetchSimulation(FILE, LIMITS)).rejects.toMatchObject({
      message: "GitHub couldn't be reached. Try again.",
      cause: expect.any(TypeError),
    });
    stubGitHub({
      'ada/models/main/sims/flock.py': 'cx.data("big.csv")',
      'ada/models/main/sims/data/big.csv': 'x'.repeat(101),
    });
    await expect(fetchSimulation(FILE, LIMITS)).rejects.toThrow('big.csv: It is 101 B');
  });
});
