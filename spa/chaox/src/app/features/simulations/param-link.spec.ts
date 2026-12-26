import type { ParamJSON } from '@/api/types';
import {
  hasPreset,
  parseParam,
  parseSeed,
  presetLink,
  presetQuery,
  readPreset,
} from './param-link';

const SCHEMA: ParamJSON[] = [
  { name: 'rate', kind: 'number', default: 0.5, min: 0, max: 1 },
  { name: 'n', kind: 'integer', default: 10, min: 1, max: 100 },
  { name: 'wrap', kind: 'boolean', default: true },
  { name: 'layout', kind: 'choice', default: 'grid', options: ['grid', 'ring', 3] },
];

const query = (text: string) => {
  const params = new URLSearchParams(text);
  return { keys: [...params.keys()], get: (name: string) => params.get(name) };
};

describe('parameters in a link', () => {
  it('reads values as the runtime reads them on the command line', () => {
    const [rate, n, wrap, layout] = SCHEMA;
    expect(parseParam(rate, ' 0.3 ')).toBe(0.3);
    expect(parseParam(rate, '1e-1')).toBe(0.1);
    expect(parseParam(rate, '1.5')).toBeUndefined();
    expect(parseParam(rate, 'NaN')).toBeUndefined();
    expect(parseParam(rate, '')).toBeUndefined();
    expect(parseParam(n, '20')).toBe(20);
    expect(parseParam(n, '2.5')).toBeUndefined();
    expect(parseParam(n, '0')).toBeUndefined();
    expect(parseParam(wrap, 'off')).toBe(false);
    expect(parseParam(wrap, 'YES')).toBe(true);
    expect(parseParam(wrap, 'maybe')).toBeUndefined();
    expect(parseParam(layout, 'ring')).toBe('ring');
    expect(parseParam(layout, '3')).toBe(3);
    expect(parseParam(layout, 'star')).toBeUndefined();
  });

  it('takes a seed from 0 to 2^32 - 1', () => {
    expect(parseSeed('7')).toBe(7);
    expect(parseSeed('4294967295')).toBe(4294967295);
    expect(parseSeed('4294967296')).toBeNull();
    expect(parseSeed('-1')).toBeNull();
    expect(parseSeed('1.5')).toBeNull();
    expect(parseSeed(null)).toBeNull();
  });

  it('presets the declared values it can use and lists the rest', () => {
    expect(hasPreset(query('run=r1'))).toBe(false);
    expect(readPreset(query('run=r1'), SCHEMA)).toBeNull();
    expect(readPreset(query('p.rate=0.3&p.n=200&p.other=1&seed=7&x=1'), SCHEMA)).toEqual({
      params: { rate: 0.3 },
      seed: 7,
      ignored: ['p.n', 'p.other'],
    });
    // Without the parameters' declarations, only the seed.
    expect(readPreset(query('p.rate=0.3&seed=2'), null)).toEqual({
      params: {},
      seed: 2,
      ignored: ['p.rate'],
    });
    // A seed the runtime can't take is listed too.
    expect(readPreset(query('p.rate=0.3&seed=-1'), SCHEMA)).toEqual({
      params: { rate: 0.3 },
      seed: null,
      ignored: ['seed'],
    });
  });

  it('round trips settings even without parameters, ignoring malformed or unsafe overrides', () => {
    const settings = { steps: 80, dt: 0.04 };
    const text = presetQuery({}, null, 0, settings);
    expect(text).toBe('seed=0&steps=80&dt=0.04');
    expect(readPreset(query(text), null)).toEqual({
      ...settings,
      seed: 0,
      params: {},
      ignored: [],
    });
    expect(readPreset(query('dt=1e-8'), null)?.dt).toBe(1e-8);
    expect(readPreset(query('steps=1'), null)?.steps).toBe(1);
    for (const bad of [
      'steps=1.5',
      'steps=9007199254740992',
      'steps=0',
      'dt=0',
      'dt=-1',
      'dt=Infinity',
      'dt=0x15',
      'dt=1e999',
    ]) {
      expect(readPreset(query(bad), null)).toEqual({
        params: {},
        seed: null,
        ignored: [bad.split('=')[0]],
      });
    }
  });

  it('writes the values that differ from their defaults, and the seed', () => {
    const text = presetQuery({ rate: 0.3, n: 10, wrap: false, layout: 'a b&c' }, SCHEMA, 7);
    expect(text).toBe('p.rate=0.3&p.wrap=false&p.layout=a+b%26c&seed=7');
    expect(presetQuery({ rate: 0.5 }, SCHEMA, null)).toBe('');
    expect(presetLink('https://chaox.example/simulations/s1?run=r1#x', 'seed=7')).toBe(
      'https://chaox.example/simulations/s1?seed=7'
    );
    expect(presetLink('/embed/s1', '')).toBe('/embed/s1');
    // What it writes reads back as the same values.
    const back = readPreset(query(text), SCHEMA)!;
    expect(back.params).toEqual({ rate: 0.3, wrap: false });
    expect(back.seed).toBe(7);
  });
});
