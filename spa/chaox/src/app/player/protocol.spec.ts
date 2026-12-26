import { isRecordingPath, parsePageMessage, simulationError } from './protocol';

describe('isRecordingPath', () => {
  it.each([
    'run.json',
    'sim.py',
    'metrics.csv',
    'logs.jsonl',
    'frames/000000.cxf.gz',
    'frames/000123456.cxf.gz',
  ])('allows the C4 file %s', (path) => expect(isRecordingPath(path)).toBe(true));

  it.each([
    '',
    '../run.json',
    './run.json',
    '/run.json',
    'run.json/',
    'RUN.JSON',
    'llm.jsonl',
    'metrics.parquet',
    'run.json?x=1',
    'frames/0.cxf.gz',
    'frames/0000000000.cxf.gz',
    'frames/000000.cxf',
    'frames/../../api/workspaces',
    'frames%2F000000.cxf.gz',
    '%2e%2e/run.json',
    'api/workspaces',
    'https://example.com/run.json',
  ])('refuses %j', (path) => expect(isRecordingPath(path)).toBe(false));

  it('refuses what is not text', () => {
    expect(isRecordingPath(undefined)).toBe(false);
    expect(isRecordingPath(['run.json'])).toBe(false);
  });
});

describe('parsePageMessage', () => {
  it('ignores anything that is not a C9 message', () => {
    expect(parsePageMessage(null)).toBeNull();
    expect(parsePageMessage('ready')).toBeNull();
    expect(parsePageMessage({ type: 'ready' })).toBeNull();
    expect(parsePageMessage({ chaox: 2, type: 'ready' })).toBeNull();
    expect(parsePageMessage({ chaox: 1, type: 'navigate', url: '/' })).toBeNull();
    expect(parsePageMessage({ chaox: 1, type: 'status', status: 'exploded' })).toBeNull();
    expect(parsePageMessage({ chaox: 1, type: 'resize', height: 'tall' })).toBeNull();
    expect(
      parsePageMessage({ chaox: 1, type: 'file-request', id: 1.5, path: 'run.json' })
    ).toBeNull();
    expect(
      parsePageMessage({ chaox: 1, type: 'file-request', id: 1, path: 'x'.repeat(65) })
    ).toBeNull();
  });

  it('reads ready with the runtime versions', () => {
    expect(
      parsePageMessage({
        chaox: 1,
        type: 'ready',
        version: '0.3.0',
        runtime: { chaox: '0.3.0', pyodide: '314.0.8', python: '3.14.2' },
      })
    ).toEqual({
      type: 'ready',
      version: '0.3.0',
      runtime: { chaox: '0.3.0', pyodide: '314.0.8', python: '3.14.2' },
    });
    expect(parsePageMessage({ chaox: 1, type: 'ready' })).toEqual({
      type: 'ready',
      version: '',
      runtime: null,
    });
  });

  it('keeps only well-formed parameters, settings, channels and values from info', () => {
    const message = parsePageMessage({
      chaox: 1,
      type: 'info',
      params: [
        {
          name: 'n',
          kind: 'integer',
          default: 30,
          min: 1,
          max: 500,
          help: 'Balls',
          live: true,
          extra: '<script>',
        },
        {
          name: 'mode',
          kind: 'choice',
          default: 'a',
          options: ['a', 'b', { nested: true }],
          live: 'yes',
        },
        { name: 'bad', kind: 'function', default: 1 },
        { kind: 'number', default: 1 },
        'n',
      ],
      settings: { steps: 600, dt: 0.02, record_every: -1 },
      seed: 7,
      channels: { order: ['balls', 3], items: { balls: { kind: 'points' }, broken: 'x' } },
      values: { n: 40, mode: 'b', fn: () => 1 },
      changes: [
        { step: 12, params: { n: 50, fn: () => 1 }, extra: 1 },
        { step: 0, params: { n: 1 } },
        { step: 30, params: {} },
        { step: 1.5, params: { n: 1 } },
        'later',
      ],
    });

    expect(message).toEqual({
      type: 'info',
      loadId: null,
      params: [
        { name: 'n', kind: 'integer', default: 30, min: 1, max: 500, help: 'Balls', live: true },
        { name: 'mode', kind: 'choice', default: 'a', options: ['a', 'b'] },
      ],
      settings: { steps: 600, dt: 0.02 },
      seed: 7,
      channels: { order: ['balls'], items: { balls: { kind: 'points' } } },
      values: { n: 40, mode: 'b' },
      changes: [{ step: 12, params: { n: 50 } }],
    });
  });

  it('reads new values of live parameters, and drops a message without any', () => {
    const changed = { chaox: 1, type: 'changed', loadId: 2, step: 40, params: { n: 9 } };
    expect(parsePageMessage(changed)).toEqual({
      type: 'changed',
      loadId: 2,
      step: 40,
      params: { n: 9 },
    });
    expect(parsePageMessage({ ...changed, params: { n: {} } })).toBeNull();
    expect(parsePageMessage({ ...changed, step: 'soon' })).toBeNull();
  });

  it('keeps an open-ended run (steps null)', () => {
    const message = parsePageMessage({ chaox: 1, type: 'info', settings: { steps: null } });
    expect(message?.type === 'info' && message.settings).toEqual({ steps: null });
  });

  it('reads a failed status with its C1 error, bounded', () => {
    const message = parsePageMessage({
      chaox: 1,
      type: 'status',
      status: 'failed',
      step: 5,
      t: 0.5,
      error: {
        phase: 'step',
        message: 'x'.repeat(10_000),
        line: 12,
        step: 5,
        source_line: 'x = 1 / n',
        traceback: 'tb',
        html: '<b>',
      },
    });

    expect(message?.type).toBe('status');
    if (message?.type !== 'status') return;
    expect(message.status).toBe('failed');
    expect(message.error?.line).toBe(12);
    expect(message.error?.message.length).toBe(4000);
    expect(Object.keys(message.error!).sort()).toEqual([
      'line',
      'message',
      'phase',
      'source_line',
      'step',
      'traceback',
    ]);
  });

  it('reads a running status without an error, and repairs bad numbers', () => {
    expect(
      parsePageMessage({ chaox: 1, type: 'status', status: 'running', step: -3, t: 'soon' })
    ).toEqual({
      type: 'status',
      loadId: null,
      status: 'running',
      step: 0,
      t: 0,
      error: null,
      stuck: false,
    });
  });

  it('reads logs with a known level and bounded text', () => {
    expect(
      parsePageMessage({
        chaox: 1,
        type: 'log',
        step: 1,
        t: 0.1,
        level: 'shout',
        message: 'y'.repeat(3000),
      })
    ).toEqual({
      type: 'log',
      loadId: null,
      step: 1,
      t: 0.1,
      level: 'info',
      message: 'y'.repeat(2000),
    });
  });

  it('keeps only ArrayBuffers in an exported recording', () => {
    const buffer = new ArrayBuffer(4);
    const message = parsePageMessage({
      chaox: 1,
      type: 'recording',
      loadId: 3,
      files: { 'run.json': buffer, 'sim.py': 'text' },
    });
    expect(message).toEqual({
      type: 'recording',
      loadId: 3,
      files: { 'run.json': buffer },
      error: null,
    });
  });

  it("keeps a page-chosen '__proto__' file as a key, not a prototype", () => {
    const files = JSON.parse('{"__proto__": 1}') as Record<string, unknown>;
    files['__proto__'] = new ArrayBuffer(1);
    const message = parsePageMessage({ chaox: 1, type: 'recording', files });

    expect(message?.type).toBe('recording');
    if (message?.type !== 'recording') return;
    expect(Object.getPrototypeOf(message.files)).toBeNull();
    expect(Object.keys(message.files)).toEqual(['__proto__']);
  });

  it('reads the load a status or info is about', () => {
    expect(
      parsePageMessage({ chaox: 1, type: 'status', status: 'ready', loadId: 7 })
    ).toMatchObject({ loadId: 7 });
    expect(parsePageMessage({ chaox: 1, type: 'info', loadId: 7 })).toMatchObject({ loadId: 7 });
    for (const loadId of [0, -1, 1.5, '7', null]) {
      expect(parsePageMessage({ chaox: 1, type: 'status', status: 'ready', loadId })).toMatchObject(
        { loadId: null }
      );
    }
  });

  it("keeps only a channel's kind, group and unit", () => {
    const message = parsePageMessage({
      chaox: 1,
      type: 'info',
      channels: {
        order: ['speed'],
        items: {
          speed: { kind: 'metric', group: null, unit: 'm/s', html: '<img>', big: 'x'.repeat(1e6) },
          flock: { kind: 'points', group: 7 },
        },
      },
    });

    expect(message?.type === 'info' && message.channels.items).toEqual({
      speed: { kind: 'metric', group: null, unit: 'm/s' },
      flock: { kind: 'points' },
    });
  });

  it('caps the reported height', () => {
    expect(parsePageMessage({ chaox: 1, type: 'resize', height: 480.2 })).toEqual({
      type: 'resize',
      height: 481,
    });
    expect(parsePageMessage({ chaox: 1, type: 'resize', height: 1e9 })).toEqual({
      type: 'resize',
      height: 100_000,
    });
  });
});

describe('simulationError', () => {
  it('fills in what is missing', () => {
    expect(simulationError({})).toEqual({
      phase: 'step',
      message: 'Unknown error',
      line: null,
      step: null,
      source_line: null,
      traceback: null,
    });
  });

  it('keeps the name of a missing data file (C16), as text of at most 200 characters', () => {
    expect(
      simulationError({ phase: 'load', message: 'x', data_file: 'cities.csv' }).data_file
    ).toBe('cities.csv');
    expect(simulationError({ data_file: 'x'.repeat(300) }).data_file).toHaveLength(200);
    expect('data_file' in simulationError({ data_file: 42 })).toBe(false);
  });

  it('drops a line or step that is not a count', () => {
    expect(simulationError({ phase: 'setup', message: 'boom', line: 0, step: -1 })).toMatchObject({
      line: null,
      step: null,
    });
  });
});
