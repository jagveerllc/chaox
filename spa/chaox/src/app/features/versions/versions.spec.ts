import type { DataFile } from '@/api/types';
import {
  EDITOR_SIDE,
  dataFileChanges,
  dataFileChangesText,
  defaultComparison,
  latestPublished,
  newestFirst,
  previousVersion,
  versionLabel,
} from './versions';
import { version } from './versions.testing';

const file = (name: string, sha256: string): DataFile => ({
  name,
  size: 10,
  sha256,
  uploadedAtUtc: '2026-12-01T00:00:00Z',
});

describe('versions', () => {
  const versions = [version(1), version(3, { isLocked: false }), version(2)];

  it('orders newest first, and finds the latest published and the previous version', () => {
    expect(newestFirst(versions).map((v) => v.versionNumber)).toEqual([3, 2, 1]);
    expect(latestPublished(versions)?.versionNumber).toBe(2);
    expect(latestPublished([version(1, { isLocked: false })])).toBeNull();
    expect(previousVersion(versions, versions[1])?.versionNumber).toBe(2);
    expect(previousVersion(versions, versions[0])).toBeNull();
    expect(versionLabel(versions[1])).toBe('v3 (draft)');
    expect(versionLabel(versions[0])).toBe('v1');
  });

  it('compares a version with the one before it, else with the editor or the next version', () => {
    expect(defaultComparison(versions, versions[2], false)).toEqual({ from: 'v1', to: 'v2' });
    expect(defaultComparison(versions, versions[0], true)).toEqual({ from: 'v1', to: EDITOR_SIDE });
    expect(defaultComparison(versions, versions[0], false)).toEqual({ from: 'v1', to: 'v2' });
    expect(defaultComparison([version(1)], version(1), false)).toBeNull();
  });

  it('says which data files were added, removed or changed', () => {
    const before = [file('a.csv', '1'), file('b.csv', '2'), file('c.csv', '3')];
    const after = [file('d.csv', '4'), file('b.csv', '2'), file('c.csv', '9')];

    const changes = dataFileChanges(before, after)!;

    expect(changes).toEqual([
      { name: 'a.csv', change: 'removed' },
      { name: 'c.csv', change: 'changed' },
      { name: 'd.csv', change: 'added' },
    ]);
    expect(dataFileChangesText(changes)).toBe(
      'Data files: a.csv removed, c.csv changed, d.csv added.'
    );
    expect(dataFileChangesText([])).toBe('Data files: the same.');
    expect(dataFileChanges(undefined, after)).toBeNull();
  });
});
