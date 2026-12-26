#!/usr/bin/env node
// Vendors the browser runtime: the pinned Pyodide release (core files) and the wheels of the supported
// packages (CONTRACTS.md C7) with their dependencies, into sandbox/vendor/ (gitignored). The build copies
// it into dist/runtime/, so the player page never loads anything from a CDN at run time.
//
//   node scripts/vendor-runtime.mjs            download what runtime-lock.json pins and verify every sha256
//   node scripts/vendor-runtime.mjs --update   re-resolve runtime-lock.json from runtime/packages.json
//
// Sources (build time only): Pyodide's files from its release CDN, simpy and mesa from PyPI.
// - Pyodide wheels are checked against the sha256 in Pyodide's own pyodide-lock.json.
// - PyPI wheels are checked against the sha256 digests of PyPI's JSON API.
// - Pyodide's core files (pyodide.mjs, pyodide.asm.mjs, pyodide.asm.wasm, python_stdlib.zip and
//   pyodide-lock.json) carry no published digest. --update compares them with the npm package of the same
//   version (node_modules/pyodide, whose integrity package-lock.json pins) and records their sha256.
// Normal runs verify every file against runtime-lock.json, which is committed.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

const SANDBOX = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOCK_PATH = join(SANDBOX, 'runtime-lock.json');
const OUT = join(SANDBOX, 'vendor');
const PACKAGES_JSON = join(SANDBOX, '..', 'runtime', 'packages.json');

const CORE_FILES = ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json'];
const cdnBase = (version) => `https://cdn.jsdelivr.net/pyodide/v${version}/full/`;

// What `sys_platform` and friends are in Pyodide, for evaluating requirement markers.
const MARKER_ENV = {
  sys_platform: 'emscripten',
  platform_system: 'Emscripten',
  os_name: 'posix',
  platform_machine: 'wasm32',
  implementation_name: 'cpython',
  platform_python_implementation: 'CPython',
};

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
/** Vendored files are plain names in one directory. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const normalize = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');
const log = (...args) => console.log('[vendor]', ...args);

class VendorError extends Error {}

async function download(url, { attempts = 3 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw new VendorError(`Download failed: ${url}: ${lastError.message}`);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function requestedVersions() {
  const { pyodide, python, packages } = await readJson(PACKAGES_JSON);
  return { pyodide, python, packages };
}

// Runs `tasks` (functions returning promises) with at most `limit` in flight.
async function pool(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await tasks[index]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

// --- Requirement metadata (pure-Python wheels) ---

function wheelFiles(data, filter) {
  return unzipSync(data, { filter: (file) => filter(file.name) });
}

function wheelMetadata(data) {
  const files = wheelFiles(data, (name) => /^[^/]+\.dist-info\/(METADATA|top_level\.txt)$/.test(name));
  const text = (suffix) => {
    const key = Object.keys(files).find((name) => name.endsWith(suffix));
    return key ? new TextDecoder().decode(files[key]) : null;
  };
  const metadata = text('/METADATA');
  if (!metadata) throw new VendorError('Wheel has no METADATA');
  const requires = [];
  for (const line of metadata.split(/\r?\n/)) {
    if (line === '') break; // headers end at the first blank line
    const match = /^Requires-Dist:\s*(.+)$/i.exec(line);
    if (match) requires.push(match[1].trim());
  }
  return { requires, topLevel: text('/top_level.txt') };
}

function compareVersions(a, b) {
  const pa = a.split('.').map((part) => parseInt(part, 10) || 0);
  const pb = b.split('.').map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

// Evaluates a PEP 508 marker for Pyodide. Handles `name op "value"` clauses joined by `and` / `or`, which
// covers the dependencies here; anything else (parentheses, `in`) is an error, so it gets looked at.
function markerApplies(marker, python) {
  const env = { ...MARKER_ENV, python_version: python.split('.').slice(0, 2).join('.'), python_full_version: python };
  if (/[()]/.test(marker)) throw new VendorError(`Unsupported requirement marker: ${marker}`);
  return marker.split(/\s+or\s+/).some((alternative) =>
    alternative.split(/\s+and\s+/).every((clause) => {
      const match = /^\s*(\w+)\s*(==|!=|<=|>=|<|>)\s*["']([^"']*)["']\s*$/.exec(clause);
      if (!match) throw new VendorError(`Unsupported requirement marker: ${marker}`);
      const [, name, op, value] = match;
      if (name === 'extra') return false;
      if (!(name in env)) throw new VendorError(`Unknown marker variable ${name} in: ${marker}`);
      const actual = env[name];
      const cmp = name.startsWith('python') ? compareVersions(actual, value) : actual === value ? 0 : actual < value ? -1 : 1;
      return { '==': cmp === 0, '!=': cmp !== 0, '<': cmp < 0, '<=': cmp <= 0, '>': cmp > 0, '>=': cmp >= 0 }[op];
    }),
  );
}

// The distribution names a wheel requires in Pyodide (no extras, markers evaluated).
function requiredNames(requires, python) {
  const names = [];
  for (const requirement of requires) {
    const [spec, marker] = requirement.split(';', 2);
    if (marker !== undefined && !markerApplies(marker.trim(), python)) continue;
    const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec)?.[1];
    if (!name) throw new VendorError(`Unparsable requirement: ${requirement}`);
    names.push(normalize(name));
  }
  return [...new Set(names)];
}

function importsOf(fileName, data, topLevel) {
  if (topLevel) return topLevel.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const names = new Set();
  for (const name of Object.keys(wheelFiles(data, (n) => !n.includes('.dist-info/') && !n.includes('.data/')))) {
    const [first, second] = name.split('/');
    if (second === '__init__.py') names.add(first);
    else if (second === undefined && first.endsWith('.py')) names.add(first.slice(0, -3));
  }
  if (names.size === 0) throw new VendorError(`No importable modules in ${fileName}`);
  return [...names].sort();
}

// --- Resolving (--update) ---

async function resolve() {
  const requested = await requestedVersions();
  log(`Versions from runtime/packages.json: Pyodide ${requested.pyodide},`, JSON.stringify(requested.packages));
  const base = cdnBase(requested.pyodide);

  const core = {};
  const coreData = {};
  const npmDir = join(SANDBOX, 'node_modules', 'pyodide');
  const npmVersion = existsSync(npmDir) ? (await readJson(join(npmDir, 'package.json'))).version : null;
  if (npmVersion !== requested.pyodide) {
    throw new VendorError(
      `node_modules/pyodide is ${npmVersion ?? 'missing'}, not ${requested.pyodide}: set the pyodide devDependency ` +
        'to the same version and run npm install, so the core files can be checked against the npm package.',
    );
  }
  for (const file of CORE_FILES) {
    const data = await download(base + file);
    const npmData = await readFile(join(npmDir, file));
    if (sha256(data) !== sha256(npmData)) throw new VendorError(`${file} from the CDN differs from the npm package`);
    core[file] = { sha256: sha256(data), size: data.length };
    coreData[file] = data;
  }

  const pyodideLock = JSON.parse(new TextDecoder().decode(coreData['pyodide-lock.json']));
  const python = pyodideLock.info.python;
  if (!python.startsWith(`${requested.python}.`) && python !== requested.python) {
    throw new VendorError(`Pyodide ${requested.pyodide} has Python ${python}, not ${requested.python}`);
  }
  const available = new Map(Object.values(pyodideLock.packages).map((entry) => [normalize(entry.name), entry]));

  const packages = {};
  const pending = Object.entries(requested.packages).map(([name, version]) => ({ name: normalize(name), version }));
  const seen = new Set();
  while (pending.length > 0) {
    const { name, version } = pending.shift();
    if (seen.has(name)) continue;
    seen.add(name);
    const fromPyodide = available.get(name);
    let entry;
    if (fromPyodide) {
      if (version && fromPyodide.version !== version) {
        throw new VendorError(`${name}: Pyodide ${requested.pyodide} has ${fromPyodide.version}, not ${version}`);
      }
      const data = await download(base + fromPyodide.file_name);
      if (sha256(data) !== fromPyodide.sha256) throw new VendorError(`${fromPyodide.file_name}: sha256 mismatch`);
      let depends = fromPyodide.depends.map(normalize);
      // Pure-Python wheels get their dependencies from their own metadata, as pip would install them on the
      // server. Pyodide's lock lists optional ones too (networkx -> matplotlib, setuptools, decorator).
      if (fromPyodide.file_name.endsWith('-none-any.whl')) depends = requiredNames(wheelMetadata(data).requires, python);
      entry = {
        source: 'pyodide',
        name: fromPyodide.name,
        version: fromPyodide.version,
        file_name: fromPyodide.file_name,
        sha256: fromPyodide.sha256,
        size: data.length,
        install_dir: fromPyodide.install_dir,
        package_type: fromPyodide.package_type,
        imports: fromPyodide.imports,
        depends,
      };
    } else {
      if (!version) throw new VendorError(`${name} is required but not in Pyodide's lock and has no pinned version`);
      const meta = JSON.parse(new TextDecoder().decode(await download(`https://pypi.org/pypi/${name}/${version}/json`)));
      const wheel = meta.urls.find((file) => file.packagetype === 'bdist_wheel' && file.filename.endsWith('-none-any.whl'));
      if (!wheel) throw new VendorError(`${name} ${version} has no pure-Python wheel on PyPI`);
      const data = await download(wheel.url);
      if (sha256(data) !== wheel.digests.sha256) throw new VendorError(`${wheel.filename}: sha256 mismatch`);
      const { requires, topLevel } = wheelMetadata(data);
      entry = {
        source: 'pypi',
        url: wheel.url,
        name: meta.info.name,
        version,
        file_name: wheel.filename,
        sha256: wheel.digests.sha256,
        size: data.length,
        install_dir: 'site',
        package_type: 'package',
        imports: importsOf(wheel.filename, data, topLevel),
        depends: requiredNames(requires, python),
      };
    }
    if (!SAFE_NAME.test(entry.file_name)) throw new VendorError(`Unexpected wheel file name: ${entry.file_name}`);
    packages[name] = entry;
    for (const dependency of entry.depends) {
      if (!seen.has(dependency)) pending.push({ name: dependency, version: requested.packages[dependency] });
    }
  }

  return {
    format: 1,
    comment: 'Generated by scripts/vendor-runtime.mjs --update. Every vendored file and its sha256.',
    pyodide: requested.pyodide,
    python,
    requested: requested.packages,
    info: pyodideLock.info,
    core,
    packages: Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a.localeCompare(b))),
  };
}

// --- Downloading and verifying ---

async function fetchVerified(url, path, expected) {
  if (existsSync(path)) {
    const data = await readFile(path);
    if (sha256(data) === expected) return { data, cached: true };
  }
  const data = await download(url);
  const actual = sha256(data);
  if (actual !== expected) throw new VendorError(`sha256 mismatch for ${url}: expected ${expected}, got ${actual}`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, data);
  await rename(`${path}.part`, path);
  return { data, cached: false };
}

// The lock Pyodide reads: only the vendored packages, with the dependencies resolved above.
export function pyodideLockFor(lock) {
  const packages = {};
  for (const [key, entry] of Object.entries(lock.packages)) {
    packages[key] = {
      name: entry.name,
      version: entry.version,
      file_name: entry.file_name,
      install_dir: entry.install_dir,
      sha256: entry.sha256,
      package_type: entry.package_type,
      imports: entry.imports,
      depends: entry.depends,
      unvendored_tests: false,
    };
  }
  return { info: lock.info, packages };
}

async function vendor(lock) {
  const requested = await requestedVersions();
  const stale =
    requested.pyodide !== lock.pyodide ||
    JSON.stringify(Object.entries(requested.packages).sort()) !== JSON.stringify(Object.entries(lock.requested).sort());
  if (stale) {
    throw new VendorError(
      `runtime-lock.json pins Pyodide ${lock.pyodide} ${JSON.stringify(lock.requested)}, but runtime/packages.json asks ` +
        `for Pyodide ${requested.pyodide} ${JSON.stringify(requested.packages)}. Run: npm run vendor -- --update`,
    );
  }
  const base = cdnBase(lock.pyodide);
  for (const name of [...Object.keys(lock.core), ...Object.values(lock.packages).map((entry) => entry.file_name)]) {
    if (!SAFE_NAME.test(name)) throw new VendorError(`Unexpected file name in runtime-lock.json: ${name}`);
  }
  const tasks = [
    ...Object.entries(lock.core).map(([file, { sha256: expected }]) => ({
      url: base + file,
      // Pyodide's own lock is only verified; the page reads the curated one written below.
      path: file === 'pyodide-lock.json' ? join(OUT, 'pyodide-lock.orig.json') : join(OUT, 'pyodide', file),
      expected,
    })),
    ...Object.values(lock.packages).map((entry) => ({
      url: entry.source === 'pypi' ? entry.url : base + entry.file_name,
      path: join(OUT, 'packages', entry.file_name),
      expected: entry.sha256,
    })),
  ];
  const results = await pool(
    tasks.map((task) => () => fetchVerified(task.url, task.path, task.expected)),
    6,
  );

  // Files of an earlier lock would otherwise end up in dist/.
  const wanted = new Set(tasks.map((task) => task.path));
  for (const dir of ['pyodide', 'packages']) {
    for (const name of await readdir(join(OUT, dir))) {
      if (!wanted.has(join(OUT, dir, name))) await rm(join(OUT, dir, name), { force: true });
    }
  }
  await writeFile(join(OUT, 'pyodide-lock.json'), `${JSON.stringify(pyodideLockFor(lock), null, 1)}\n`);
  await writeFile(join(OUT, 'runtime-lock.sha256'), `${sha256(await readFile(LOCK_PATH))}\n`);

  const downloaded = results.filter((r) => !r.cached).length;
  const total = results.reduce((sum, r) => sum + r.data.length, 0) - lock.core['pyodide-lock.json'].size;
  log(`${tasks.length} files verified (${downloaded} downloaded) in ${OUT}`);
  log(`Vendored runtime: ${(total / 1e6).toFixed(1)} MB (${Object.keys(lock.packages).length} packages)`);
  for (const [file, { size }] of Object.entries(lock.core)) log(`  ${file.padEnd(48)} ${(size / 1e6).toFixed(2)} MB`);
  for (const entry of Object.values(lock.packages)) {
    log(`  ${entry.file_name.padEnd(48)} ${(entry.size / 1e6).toFixed(2)} MB  (${entry.source})`);
  }
}

async function main() {
  const update = process.argv.includes('--update');
  if (update) {
    const lock = await resolve();
    await writeFile(LOCK_PATH, `${JSON.stringify(lock, null, 2)}\n`);
    log(`Wrote ${LOCK_PATH}`);
  }
  if (!existsSync(LOCK_PATH)) throw new VendorError('runtime-lock.json is missing. Run: npm run vendor -- --update');
  await vendor(await readJson(LOCK_PATH));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`[vendor] ${error instanceof VendorError ? error.message : error.stack}`);
    process.exit(1);
  });
}

export { markerApplies, requiredNames };
