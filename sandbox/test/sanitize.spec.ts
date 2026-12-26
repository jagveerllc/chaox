// What the page accepts from the worker, checked without a browser.

import { expect, test } from '@playwright/test';
import { C4_PATH, sanitizeChange, sanitizeInfo } from '../src/sanitize';

test('a channel may have the name of an object method', () => {
  const items = { constructor: { kind: 'points' }, toString: { kind: 'metric' }, n: { kind: 'metric' } };
  const info = sanitizeInfo({ channels: { order: ['constructor', 'toString', 'n', 'n', 'valueOf'], items } });
  expect(info.channels.order).toEqual(['constructor', 'toString', 'n']);
});

test('every kind of channel is kept, and nothing else', () => {
  const kinds = ['points', 'network', 'grid', 'shapes', 'bars', 'metric', 'value'];
  const items = Object.fromEntries([...kinds, 'script'].map((kind) => [kind, { kind }]));
  const info = sanitizeInfo({ channels: { order: [...kinds, 'script'], items } });
  expect(info.channels.order).toEqual(kinds);
});

test('points and shapes lie over an earlier picture, never over a layer or a chart', () => {
  const items = {
    late: { kind: 'points', layer_on: 'map' },
    map: { kind: 'shapes' },
    roads: { kind: 'shapes', layer_on: 'map' },
    people: { kind: 'points', layer_on: 'map' },
    names: { kind: 'points', layer_on: 'people' },
    votes: { kind: 'bars' },
    arrows: { kind: 'shapes', layer_on: 'votes' },
    heat: { kind: 'grid', layer_on: 'map' },
  };
  const { channels } = sanitizeInfo({ channels: { order: Object.keys(items), items } });
  const given = Object.entries(channels.items as Record<string, { layer_on?: string }>);
  expect(given.filter(([, item]) => item.layer_on).map(([name, item]) => [name, item.layer_on])).toEqual([
    ['roads', 'map'],
    ['people', 'map'],
  ]);
});

test('measured values are as many numbers as times, or left out', () => {
  const measured = { t: [1, 2], values: [3, 4], extra: 'x' };
  const many = Array.from({ length: 4_999 }, () => 0);
  const items = {
    good: { kind: 'metric', measured },
    short: { kind: 'metric', measured: { t: [1, 2], values: [3] } },
    text: { kind: 'metric', measured: { t: [1], values: ['3'] } },
    grid: { kind: 'grid', measured },
    'over the limit': { kind: 'metric', measured: { t: many, values: many } },
  };
  const channels = sanitizeInfo({ channels: { order: Object.keys(items), items } }).channels as {
    items: Record<string, { measured?: unknown }>;
  };
  expect(channels.items['good']!.measured).toEqual({ t: [1, 2], values: [3, 4] });
  for (const name of ['short', 'text', 'grid', 'over the limit']) {
    expect(channels.items[name], name).not.toHaveProperty('measured');
  }
});

test('the files of a recording, and nothing else', () => {
  for (const path of ['run.json', 'sim.py', 'metrics.csv', 'logs.jsonl', 'llm.jsonl', 'frames/000000.cxf.gz']) {
    expect(C4_PATH.test(path), path).toBe(true);
  }
  for (const path of ['', 'notes.txt', '../run.json', 'frames/0.cxf.gz', 'frames/a/000000.cxf.gz', 'run.json/']) {
    expect(C4_PATH.test(path), path).toBe(false);
  }
});

test('a change names live parameters of the run only, with plain values', () => {
  const info = sanitizeInfo({
    params: [
      { name: 'rate', kind: 'number', default: 0.1, live: true },
      { name: 'wind', kind: 'choice', default: 'north', options: ['north', 'south'], live: true },
      { name: 'n', kind: 'integer', default: 5 },
    ],
  });
  const changed = { rate: 0.4, wind: { toString: 'x' }, n: 9, other: 1 };

  expect(sanitizeChange({ step: 12, changed }, info)).toEqual({ step: 12, params: { rate: 0.4 } });
  expect(sanitizeChange({ step: 12, changed: { n: 9 } }, info)).toBeNull();
  expect(sanitizeChange({ step: 12 }, info)).toBeNull();
  expect(sanitizeChange({ step: 12, changed }, null)).toBeNull();
});
