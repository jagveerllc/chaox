import type { Run } from '@/api/types';
import { isEmptyRunFilter, matchesRunFilter, runFacts, runListFilter, runTitle } from './runs';

const run = (overrides: Partial<Run> = {}) =>
  ({
    status: 'completed',
    kind: 'quick',
    origin: 'web',
    name: null,
    note: null,
    createdAtUtc: '2026-11-02T10:00:00Z',
    ...overrides,
  }) as Run;

describe('run list filters', () => {
  it("maps the list's choices to the API's filter", () => {
    expect(runListFilter('', '', '  ')).toEqual({});
    expect(runListFilter('running', '', '')).toEqual({ status: ['queued', 'running'] });
    expect(runListFilter('finished', 'browser', '')).toEqual({
      status: ['completed', 'time_limit'],
      kind: ['browser'],
    });
    expect(runListFilter('failed', 'server', ' base ')).toEqual({
      status: ['failed', 'error'],
      kind: ['quick', 'batch'],
      origin: ['web'],
      q: 'base',
    });
    expect(runListFilter('canceled', 'ai', '')).toEqual({ status: ['canceled'], origin: ['ai'] });
    expect(runListFilter('', 'mcp', '')).toEqual({ origin: ['mcp'] });
  });

  it('knows a filter that keeps everything', () => {
    expect(isEmptyRunFilter({})).toBe(true);
    expect(isEmptyRunFilter({ status: [], q: ' ' })).toBe(true);
    expect(isEmptyRunFilter({ q: 'x' })).toBe(false);
    expect(isEmptyRunFilter({ origin: ['ai'] })).toBe(false);
  });

  it('matches runs as the server does', () => {
    const named = run({ name: 'Baseline', note: 'Cohesion 0.4' });
    expect(matchesRunFilter(named, {})).toBe(true);
    expect(matchesRunFilter(named, runListFilter('finished', 'server', 'BASE'))).toBe(true);
    expect(matchesRunFilter(named, runListFilter('', '', 'cohesion'))).toBe(true);
    expect(matchesRunFilter(named, runListFilter('', '', 'speed'))).toBe(false);
    expect(matchesRunFilter(named, runListFilter('running', '', ''))).toBe(false);
    expect(matchesRunFilter(named, runListFilter('', 'mcp', ''))).toBe(false);
    expect(matchesRunFilter(run({ kind: 'browser' }), runListFilter('', 'server', ''))).toBe(false);
    expect(matchesRunFilter(run(), runListFilter('', '', 'x'))).toBe(false);
  });

  it('calls a run by its name, else by when it ran', () => {
    expect(runTitle(run({ name: 'Baseline' }))).toBe('Baseline');
    expect(runTitle(run({ name: '  ' }))).toMatch(/^Run of Nov 2, /);
    expect(runTitle(run())).toMatch(/^Run of Nov 2, /);
  });

  it('says how often something changed while it ran', () => {
    const ran = { steps: 90, stepsCompleted: 90, seed: 5, resources: null };
    expect(runFacts(run({ ...ran, changes: null }))).not.toContain('change');
    expect(runFacts(run({ ...ran, changes: [{ step: 3, params: { n: 1 } }] }))).toContain(
      'seed 5 · 1 change'
    );
  });
});
