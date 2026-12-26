// The vendoring script's dependency rules and the committed lock (no network, no browser).

import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { markerApplies, pyodideLockFor, requiredNames } from '../scripts/vendor-runtime.mjs';

const lock = JSON.parse(readFileSync(new URL('../runtime-lock.json', import.meta.url), 'utf8'));
const packagesJson = JSON.parse(readFileSync(new URL('../../runtime/packages.json', import.meta.url), 'utf8'));

test('requirement markers are evaluated for Pyodide', () => {
  expect(markerApplies('sys_platform == "emscripten"', '3.14.2')).toBe(true);
  expect(markerApplies('sys_platform == "darwin"', '3.14.2')).toBe(false);
  expect(markerApplies('platform_system == "Windows"', '3.14.2')).toBe(false);
  expect(markerApplies('python_version < "3.10"', '3.14.2')).toBe(false);
  expect(markerApplies('python_version >= "3.9" and sys_platform != "win32"', '3.14.2')).toBe(true);
  expect(markerApplies('extra == "all"', '3.14.2')).toBe(false);
  expect(markerApplies('sys_platform == "win32" or sys_platform == "emscripten"', '3.14.2')).toBe(true);
  expect(() => markerApplies('(sys_platform == "linux")', '3.14.2')).toThrow(/Unsupported/);
  expect(() => markerApplies('implementation_version > "3"', '3.14.2')).toThrow(/Unknown marker/);
});

test('only the requirements Pyodide installs count, as pip would resolve them', () => {
  expect(
    requiredNames(
      ['numpy', 'pandas>=2', 'pythran>=0.17.0; sys_platform == "darwin"', 'Scipy', 'tqdm', 'matplotlib; extra == "viz"'],
      '3.14.2',
    ),
  ).toEqual(['numpy', 'pandas', 'scipy', 'tqdm']);
  expect(requiredNames(['python_dateutil>=2.8'], '3.14.2')).toEqual(['python-dateutil']);
});

test('the lock pins what runtime/packages.json asks for, with every file hashed', () => {
  expect(lock.pyodide).toBe(packagesJson.pyodide);
  expect(lock.requested).toEqual(packagesJson.packages);
  for (const [name, version] of Object.entries(packagesJson.packages)) {
    expect(lock.packages[name]?.version, name).toBe(version);
  }
  for (const entry of [...Object.values(lock.core), ...Object.values(lock.packages)] as { sha256: string }[]) {
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
  }
  for (const entry of Object.values(lock.packages) as { source: string; url?: string; file_name: string }[]) {
    expect(entry.file_name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._+-]*\.whl$/);
    if (entry.source === 'pypi') expect(entry.url).toMatch(/^https:\/\/files\.pythonhosted\.org\//);
  }
  // networkx needs nothing at import time; Pyodide's lock would add matplotlib, setuptools and decorator.
  expect(lock.packages.networkx.depends).toEqual([]);
  expect(lock.packages.mesa.depends).toEqual(['numpy', 'pandas', 'scipy', 'tqdm']);
  expect(Object.keys(lock.packages)).not.toContain('matplotlib');
  expect(Object.keys(lock.packages)).not.toContain('micropip');
});

test('the lock the page reads lists exactly the vendored packages', () => {
  const pyodideLock = pyodideLockFor(lock);
  expect(Object.keys(pyodideLock.packages).sort()).toEqual(Object.keys(lock.packages).sort());
  expect(pyodideLock.info.python).toMatch(/^3\.14\./);
  for (const entry of Object.values(pyodideLock.packages) as { depends: string[] }[]) {
    for (const dependency of entry.depends) expect(Object.keys(lock.packages)).toContain(dependency);
  }
});
