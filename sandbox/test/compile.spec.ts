// The bytecode the build adds (scripts/compile-python.mjs, scripts/compile_python.py), checked in the vendored
// Pyodide under Node (no browser): where each .pyc goes, its kind, that every interpreter makes the same bytes,
// and that the built runtime is what its lock says.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { unzipSync } from 'fflate';

const VENDOR = new URL('../vendor/', import.meta.url);
const RUNTIME = new URL('../dist/runtime/', import.meta.url);
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

type Proxy = { toJs(): unknown; destroy(): void };
interface Interpreter {
  run(code: string): unknown;
  call(name: string, ...args: unknown[]): Uint8Array;
  write(path: string, data: Uint8Array): void;
}

/** A fresh vendored interpreter with the compiler loaded. */
async function interpreter(): Promise<Interpreter> {
  const { loadPyodide } = await import(new URL('pyodide/pyodide.mjs', VENDOR).href);
  const py = await loadPyodide({
    indexURL: new URL('pyodide/', VENDOR).pathname,
    lockFileURL: new URL('pyodide-lock.json', VENDOR).pathname,
    env: { PYTHONHASHSEED: '0' },
    stdout: () => {},
    stderr: () => {},
  });
  const compiler = py.globals.get('dict')();
  py.runPython(readFileSync(new URL('../scripts/compile_python.py', import.meta.url), 'utf8'), { globals: compiler });
  return {
    run: (code) => py.runPython(code, { globals: compiler }),
    write: (path, data) => py.FS.writeFile(path, data),
    call: (name, ...args) => {
      const result = compiler.get(name)(...args.map((a) => (a instanceof Array ? py.toPy(a) : a))) as Proxy;
      try {
        return result.toJs() as Uint8Array;
      } finally {
        result.destroy();
      }
    },
  };
}

const plain = (data: Buffer) => new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
const vendored = (prefix: string) => {
  const name = readdirSync(new URL('packages/', VENDOR)).find((file) => file.startsWith(prefix))!;
  return plain(readFileSync(new URL(`packages/${name}`, VENDOR)));
};

test.describe.configure({ timeout: 180_000 });

test('a wheel gets unchecked hash-based bytecode next to each module, the same bytes in every interpreter', async () => {
  const source = vendored('simpy-');
  const [a, b] = [await interpreter(), await interpreter()];
  const compiled = a.call('compile_wheel', source);
  expect(sha256(b.call('compile_wheel', source))).toBe(sha256(compiled));

  const before = unzipSync(source);
  const after = unzipSync(compiled);
  const magic = a.run('import importlib.util; bytes(importlib.util.MAGIC_NUMBER)') as Proxy;
  const magicBytes = magic.toJs() as Uint8Array;
  const modules = Object.keys(before).filter((name) => name.endsWith('.py') && !name.includes('.dist-info/'));
  expect(modules.length).toBeGreaterThan(5);
  for (const module of modules) {
    // Every file is kept as it was, sources included.
    expect(sha256(after[module]), module).toBe(sha256(before[module]));
    const cached = module.replace(/([^/]+)\.py$/, '__pycache__/$1.cpython-314.pyc');
    const pyc = after[cached];
    expect(pyc, cached).toBeDefined();
    expect(Array.from(pyc.subarray(0, 4))).toEqual(Array.from(magicBytes));
    // PEP 552 flags: hash-based (1), not checked against the source (2 unset).
    expect(new DataView(pyc.buffer, pyc.byteOffset).getUint32(4, true)).toBe(1);
  }
  const record = new TextDecoder().decode(after[Object.keys(after).find((name) => name.endsWith('.dist-info/RECORD'))!]);
  for (const module of modules) {
    expect(record).toContain(`${module.replace(/([^/]+)\.py$/, '__pycache__/$1.cpython-314.pyc')},,\n`);
  }
  // The hash in each .pyc is the source's, as the import system computes it.
  a.write('/tmp/compiled.whl', compiled);
  a.run(`
import importlib.util, zipfile
wheel = zipfile.ZipFile("/tmp/compiled.whl")
for name in wheel.namelist():
    if name.endswith(".py") and "/" in name and ".dist-info/" not in name:
        pyc = wheel.read(importlib.util.cache_from_source(name))
        assert pyc[8:16] == importlib.util.source_hash(wheel.read(name)), name
`);
});

test('the standard library gets bytecode for the given modules only, named as the source it was compiled from', async () => {
  const py = await interpreter();
  const stdlib = plain(readFileSync(new URL('pyodide/python_stdlib.zip', VENDOR)));
  const compiled = py.call('compile_stdlib', stdlib, ['json/__init__.py', 'json/decoder.py']);
  const names = Object.keys(unzipSync(compiled));
  expect(names.filter((name) => name.endsWith('.pyc'))).toEqual(['json/__init__.pyc', 'json/decoder.pyc']);
  // Each .pyc comes right after its source, which stays.
  expect(names.indexOf('json/__init__.pyc')).toBe(names.indexOf('json/__init__.py') + 1);
  expect(names.filter((name) => !name.endsWith('.pyc'))).toEqual(Object.keys(unzipSync(stdlib)));
  py.write('/tmp/stdlib.zip', compiled);
  py.run(`
import marshal, zipfile
pyc = zipfile.ZipFile("/tmp/stdlib.zip").read("json/decoder.pyc")
assert marshal.loads(pyc[16:]).co_filename == STDLIB_ZIP + "/json/decoder.py"
`);
  expect(() => py.call('compile_stdlib', stdlib, ['no/such/module.py'])).toThrow(/not in the standard library zip/);
});

test('the built runtime is what its lock says, each file named by its content', () => {
  const lock = JSON.parse(readFileSync(new URL('pyodide-lock.json', RUNTIME), 'utf8'));
  for (const [name, entry] of Object.entries(lock.packages) as [string, { file_name: string; sha256: string }][]) {
    const data = readFileSync(new URL(entry.file_name, RUNTIME));
    expect(sha256(data), name).toBe(entry.sha256);
    expect(entry.file_name, name).toMatch(new RegExp(`^(packages|chaox)/${entry.sha256.slice(0, 16)}/[^/]+\\.whl$`));
  }
  const core = readdirSync(RUNTIME).find((name) => name.startsWith('pyodide-'))!;
  const [stdlib] = readdirSync(new URL(`${core}/`, RUNTIME)).filter((name) => /^python_stdlib-[0-9a-f]{16}\.zip$/.test(name));
  expect(stdlib).toBeDefined();
  expect(sha256(readFileSync(new URL(`${core}/${stdlib}`, RUNTIME))).slice(0, 16)).toBe(stdlib.slice(14, 30));
  // Pyodide's license (MPL-2.0) is served next to it (NOTICE).
  expect(readFileSync(new URL(`${core}/LICENSE`, RUNTIME), 'utf8')).toMatch(/^Mozilla Public License Version 2\.0\n/);
  // And CPython's (PSF), for the interpreter and its standard library.
  expect(readFileSync(new URL(`${core}/PYTHON-LICENSE`, RUNTIME), 'utf8')).toContain('PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2');
  // The worker loads that standard library.
  const dist = new URL('../dist/', import.meta.url);
  const worker = readdirSync(dist).find((name) => /^worker-[A-Z0-9]{8}\.js$/.test(name))!;
  expect(readFileSync(new URL(worker, dist), 'utf8')).toContain(stdlib);
});
