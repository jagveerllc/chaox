// Bytecode for the browser runtime, at build time (scripts/build.mjs): runs scripts/compile_python.py (which
// says why and how) in the vendored Pyodide under Node, so the bytecode comes from the very interpreter build
// that runs it in the browser (the vendored files are verified against runtime-lock.json first).
//
// Every output is a function of its inputs, so it is cached in vendor/compiled/ under a key of those inputs
// (the interpreter, the input archive, the compiler's own source), and a build that changes nothing starts
// no interpreter. The stdlib's module list comes from two probes, each in a fresh interpreter so the result
// doesn't depend on what else ran: one imports the vendored packages (cached with them), one runs chaox.

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPILER = join(HERE, 'compile_python.py');

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export class PythonBuild {
  #vendor;
  #cache;
  #interpreter;
  #revision = null;
  #compiler = null;
  #used = new Set();
  #log;

  /**
   * @param {{vendor: string, interpreter: string, log?: (...args: unknown[]) => void}} options `interpreter`
   *   is the sha256 of the vendored pyodide.asm.wasm (from runtime-lock.json).
   */
  constructor({ vendor, interpreter, log = () => {} }) {
    this.#vendor = vendor;
    this.#cache = join(vendor, 'compiled');
    this.#interpreter = interpreter;
    this.#log = log;
  }

  /** A fresh interpreter: the vendored Pyodide with the compiler loaded, and `lockFileURL` for packages. */
  async #interpreterFor(lockFileURL) {
    const { loadPyodide } = await import(pathToFileURL(join(this.#vendor, 'pyodide', 'pyodide.mjs')).href);
    const runtimeDir = dirname(lockFileURL);
    const py = await loadPyodide({
      indexURL: `${join(this.#vendor, 'pyodide')}/`,
      lockFileURL,
      packageBaseUrl: `${runtimeDir}/`,
      env: { PYTHONHASHSEED: '0' },
      stdout: () => {},
      stderr: () => {},
    });
    const compiler = py.globals.get('dict')();
    py.runPython(await readFile(COMPILER, 'utf8'), { globals: compiler });
    return { py, compiler };
  }

  async #key(kind, parts) {
    this.#revision ??= sha256(Buffer.concat([await readFile(COMPILER), await readFile(fileURLToPath(import.meta.url))]));
    return sha256(JSON.stringify([kind, this.#revision, this.#interpreter, ...parts])).slice(0, 32);
  }

  /** The cached output for `kind`/`parts`, else `make()`'s, cached. Entries carry their own sha256. */
  async #cached(kind, parts, ext, make) {
    const key = await this.#key(kind, parts);
    await mkdir(this.#cache, { recursive: true });
    const prefix = `${kind}-${key}-`;
    const hit = (await readdir(this.#cache)).find((name) => name.startsWith(prefix) && name.endsWith(`.${ext}`));
    if (hit) {
      const data = await readFile(join(this.#cache, hit));
      if (hit === `${prefix}${sha256(data).slice(0, 16)}.${ext}`) {
        this.#used.add(hit);
        return new Uint8Array(data);
      }
      await rm(join(this.#cache, hit), { force: true }); // damaged: made again
    }
    const data = await make();
    const name = `${prefix}${sha256(data).slice(0, 16)}.${ext}`;
    const temp = join(this.#cache, `.${name}.tmp`);
    await writeFile(temp, data);
    await rename(temp, join(this.#cache, name));
    this.#used.add(name);
    return data;
  }

  async #compilerInstance() {
    this.#compiler ??= this.#interpreterFor(join(this.#vendor, 'pyodide-lock.json'));
    return this.#compiler;
  }

  /** The wheel with bytecode for its modules (compile_python.compile_wheel). */
  async wheel(data) {
    return this.#cached('wheel', [sha256(data)], 'whl', async () => {
      const { compiler } = await this.#compilerInstance();
      return toBytes(compiler.get('compile_wheel')(plain(data)));
    });
  }

  /**
   * The stdlib zip entries to compile: what Pyodide's start and package installs load, what the vendored
   * packages import (`packages`, their names), and what a chaox run loads. `runtime` is the built runtime
   * directory (its pyodide-lock.json and wheels, already compiled); `packagesKey` and `chaoxKey` identify
   * the compiled wheels the probes install.
   */
  async stdlibModules({ runtime, packages, packagesKey, chaoxKey }) {
    const lockFileURL = join(runtime, 'pyodide-lock.json');
    const probe = (kind, key, run) =>
      this.#cached(kind, [key], 'json', async () => {
        const instance = await this.#interpreterFor(lockFileURL);
        return new TextEncoder().encode(JSON.stringify(await run(instance)));
      });
    const fromPackages = await probe('probe-packages', packagesKey, async ({ py, compiler }) => {
      this.#log('probing the standard library modules the packages import');
      await py.loadPackage(packages, { messageCallback: () => {} });
      return compiler.get('probe_packages')().toJs();
    });
    const fromChaox = await probe('probe-chaox', chaoxKey, async ({ py, compiler }) => {
      this.#log('probing the standard library modules a chaox run imports');
      await py.loadPackage(['chaox'], { messageCallback: () => {} });
      return compiler.get('probe_chaox')('/tmp/chaox-probe').toJs();
    });
    const decode = (bytes) => JSON.parse(new TextDecoder().decode(bytes));
    return [...new Set([...decode(fromPackages), ...decode(fromChaox)])].sort();
  }

  /** The stdlib zip with bytecode for `modules` (compile_python.compile_stdlib). */
  async stdlib(data, modules) {
    return this.#cached('stdlib', [sha256(data), sha256(JSON.stringify(modules))], 'zip', async () => {
      this.#log(`compiling ${modules.length} standard library modules`);
      const { py, compiler } = await this.#compilerInstance();
      const list = py.toPy(modules);
      try {
        return toBytes(compiler.get('compile_stdlib')(plain(data), list));
      } finally {
        list.destroy();
      }
    });
  }

  /** Removes cache entries this build didn't use. */
  async prune() {
    if (!existsSync(this.#cache)) return;
    for (const name of await readdir(this.#cache)) {
      if (!this.#used.has(name)) await rm(join(this.#cache, name), { force: true });
    }
  }
}

/** A Node Buffer as the plain Uint8Array Pyodide takes. */
const plain = (data) => new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

/** Python bytes (a PyProxy) as a Uint8Array. */
function toBytes(proxy) {
  try {
    return proxy.toJs();
  } finally {
    proxy.destroy();
  }
}
