import { addChange, valuesAfter } from '@/player/changes';
import { changesCount, changesText } from './run-changes';

describe('changes while a run goes on', () => {
  it('merges changes at the same step and gives the values a run ends with', () => {
    let changes = addChange([], { step: 5, params: { a: 1 } });
    changes = addChange(changes, { step: 5, params: { a: 2, b: true } });
    changes = addChange(changes, { step: 9, params: { a: 3 } });

    expect(changes).toEqual([
      { step: 5, params: { a: 2, b: true } },
      { step: 9, params: { a: 3 } },
    ]);
    expect(valuesAfter({ a: 0, c: 'x' }, changes)).toEqual({ a: 3, b: true, c: 'x' });
  });

  it('puts them in words', () => {
    const changes = [1, 2, 3, 4, 5].map((step) => ({ step, params: { a: step / 10 } }));
    expect(changesText(changes)).toBe(
      'step 1: a = 0.1; step 2: a = 0.2; step 3: a = 0.3; and 2 more'
    );
    expect(changesText([])).toBe('');
    expect(changesCount(changes)).toBe('5 changes');
    expect(changesCount(changes.slice(0, 1))).toBe('1 change');
  });
});
