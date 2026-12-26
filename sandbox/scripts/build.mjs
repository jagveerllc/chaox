#!/usr/bin/env node
// Builds the player page into sandbox/dist/:
//
//   index.html                     the page (no inline scripts)
//   page-<hash>.js, page-<hash>.css the page bundle, with the player
//   worker-<hash>.js               the Pyodide worker
//   runtime/pyodide-lock.json      the packages the page may load (vendored ones plus chaox)
//   runtime/pyodide-<version>/     Pyodide's core files, its LICENSE (MPL-2.0, from licenses/), CPython's
//                                  PYTHON-LICENSE (PSF, from licenses/), and
//                                  python_stdlib-<hash>.zip (the standard library)
//   runtime/packages/<hash>/       the wheels from scripts/vendor-runtime.mjs
//   runtime/chaox/<hash>/          a chaox wheel built from runtime/src/chaox (without chaox/mcp, the local MCP server)
//
// The standard library and the wheels get their bytecode here (scripts/compile-python.mjs), so workers don't
// compile them each time they start.
//   mcp-app.js                     the inline player for agent hosts (scripts/build-mcp-app.mjs)
//
// Every file name except index.html and runtime/pyodide-lock.json carries a version or a content hash, so
// those two are revalidated and everything else is cached as immutable. Compressible files get a .gz
// sibling for nginx's gzip_static, and immutable scripts and WebAssembly also a .br sibling (Brotli, about a
// quarter smaller than gzip for Pyodide's core), which nginx serves by name to browsers that accept it.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
import * as esbuild from 'esbuild';
import { zipSync } from 'fflate';
import { buildMcpAppScript } from './build-mcp-app.mjs';
import { PythonBuild } from './compile-python.mjs';

const SANDBOX = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(SANDBOX, '..');
const DIST = join(SANDBOX, 'dist');
const VENDOR = join(SANDBOX, 'vendor');

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const log = (...args) => console.log('[build]', ...args);

class BuildError extends Error {}

const CHAOX_DIR = join(REPO, 'runtime', 'src', 'chaox');

async function chaoxVersion() {
  const text = await readFile(join(CHAOX_DIR, '_version.py'), 'utf8');
  const version = /^__version__\s*=\s*["']([^"']+)["']/m.exec(text);
  if (!version) throw new BuildError('Cannot read the chaox version from runtime/src/chaox/_version.py');
  return version[1];
}

async function listFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__pycache__') out.push(...(await listFiles(path)));
    } else if (!entry.name.endsWith('.pyc')) {
      out.push(path);
    }
  }
  return out.sort();
}

// A pure-Python wheel of the chaox package, with the files runtime/pyproject.toml puts in its wheel
// (the package and packages.json). Deterministic (sorted entries, fixed timestamps), so an unchanged
// package keeps its URL and stays cached.
async function buildChaoxWheel(version) {
  // Local-time fields, as zip stores them, so the bytes don't depend on the time zone.
  const mtime = new Date(1980, 0, 2);
  const files = {};
  const record = [];
  const add = (path, data) => {
    files[path] = [data, { mtime }];
    const digest = createHash('sha256').update(data).digest('base64url');
    record.push(`${path},sha256=${digest},${data.length}`);
  };
  for (const file of await listFiles(CHAOX_DIR)) {
    const path = relative(CHAOX_DIR, file).split(sep).join('/');
    // chaox/mcp is the local MCP server (and its player page): nothing a browser run needs.
    if (path.startsWith('mcp/')) continue;
    add(`chaox/${path}`, await readFile(file));
  }
  add('chaox/packages.json', await readFile(join(REPO, 'runtime', 'packages.json')));
  const distInfo = `chaox-${version}.dist-info`;
  const encode = (text) => new TextEncoder().encode(text);
  add(
    `${distInfo}/METADATA`,
    encode(
      `Metadata-Version: 2.1\nName: chaox\nVersion: ${version}\nSummary: Chaox simulation runtime\n` +
        'License: Apache-2.0\nRequires-Python: >=3.11\nRequires-Dist: numpy\n',
    ),
  );
  add(`${distInfo}/WHEEL`, encode('Wheel-Version: 1.0\nGenerator: chaox-sandbox\nRoot-Is-Purelib: true\nTag: py3-none-any\n'));
  record.push(`${distInfo}/RECORD,,`);
  files[`${distInfo}/RECORD`] = [encode(`${record.join('\n')}\n`), { mtime }];
  return zipSync(files, { level: 9 });
}

async function checkVendored() {
  const lockPath = join(SANDBOX, 'runtime-lock.json');
  const marker = join(VENDOR, 'runtime-lock.sha256');
  const current = sha256(await readFile(lockPath));
  if (!existsSync(marker) || (await readFile(marker, 'utf8')).trim() !== current) {
    throw new BuildError('The vendored runtime is missing or out of date. Run: npm run vendor');
  }
  return JSON.parse(await readFile(lockPath, 'utf8'));
}

async function writeFileIn(dir, path, data) {
  await mkdir(join(dir, dirname(path)), { recursive: true });
  await writeFile(join(dir, path), data);
}

// Pyodide's core files, and the wheels and the standard library with their bytecode added at build time
// (scripts/compile-python.mjs), each under a name with its content hash, as Pyodide's own lock names them.
async function buildRuntime(lock) {
  const runtime = join(DIST, 'runtime');
  const core = `pyodide-${lock.pyodide}`;
  for (const file of ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm']) {
    await writeFileIn(runtime, `${core}/${file}`, await readFile(join(VENDOR, 'pyodide', file)));
  }
  // MPL-2.0 asks for its text next to the executable form. Pyodide's npm package and release files don't carry it,
  // so it is committed (pyodide/pyodide's LICENSE at the pinned release).
  await writeFileIn(runtime, `${core}/LICENSE`, await readFile(join(SANDBOX, 'licenses', 'pyodide-LICENSE')));
  // CPython, which pyodide.asm.wasm is compiled from, and its standard library (python_stdlib-*.zip): the PSF
  // License asks for its text to be kept with copies (python/cpython's LICENSE at the release runtime-lock.json pins).
  await writeFileIn(runtime, `${core}/PYTHON-LICENSE`, await readFile(join(SANDBOX, 'licenses', 'python-LICENSE')));
  const python = new PythonBuild({ vendor: VENDOR, interpreter: lock.core['pyodide.asm.wasm'].sha256, log });

  // Package file names are relative to runtime/ (Pyodide's packageBaseUrl).
  const pyodideLock = JSON.parse(await readFile(join(VENDOR, 'pyodide-lock.json'), 'utf8'));
  const version = await chaoxVersion();
  pyodideLock.packages.chaox = {
    name: 'chaox',
    version,
    file_name: `chaox-${version}-py3-none-any.whl`,
    install_dir: 'site',
    sha256: '',
    package_type: 'package',
    imports: ['chaox'],
    depends: ['numpy'],
    unvendored_tests: false,
  };
  const compiled = {};
  for (const [name, entry] of Object.entries(pyodideLock.packages).sort(([a], [b]) => a.localeCompare(b))) {
    const source = name === 'chaox' ? await buildChaoxWheel(version) : await readFile(join(VENDOR, 'packages', entry.file_name));
    const wheel = await python.wheel(source);
    const hash = sha256(wheel);
    entry.file_name = `${name === 'chaox' ? 'chaox' : 'packages'}/${hash.slice(0, 16)}/${entry.file_name}`;
    entry.sha256 = hash;
    compiled[name] = hash;
    await writeFileIn(runtime, entry.file_name, wheel);
  }
  await writeFile(join(runtime, 'pyodide-lock.json'), JSON.stringify(pyodideLock));

  const stdlibSource = await readFile(join(VENDOR, 'pyodide', 'python_stdlib.zip'));
  const vendored = Object.keys(compiled).filter((name) => name !== 'chaox');
  const modules = await python.stdlibModules({
    runtime,
    packages: vendored,
    packagesKey: sha256(JSON.stringify([sha256(stdlibSource), vendored.map((name) => [name, compiled[name]])])),
    chaoxKey: sha256(JSON.stringify([sha256(stdlibSource), compiled.numpy, compiled.chaox])),
  });
  const stdlib = await python.stdlib(stdlibSource, modules);
  const stdlibFile = `python_stdlib-${sha256(stdlib).slice(0, 16)}.zip`;
  await writeFileIn(runtime, `${core}/${stdlibFile}`, stdlib);
  await python.prune();
  log(`bytecode: ${Object.keys(compiled).length} wheels, ${modules.length} standard library modules`);
  return { chaox: version, pyodide: lock.pyodide, python: lock.python, stdlibFile };
}

async function bundle(options) {
  const result = await esbuild.build({
    bundle: true,
    format: 'iife',
    target: 'es2022',
    minify: true,
    sourcemap: 'linked',
    legalComments: 'linked',
    outdir: DIST,
    metafile: true,
    logLevel: 'warning',
    ...options,
  });
  const outputs = Object.keys(result.metafile.outputs).filter((path) => !path.endsWith('.map'));
  return outputs.map((path) => relative(DIST, join(process.cwd(), path)).split(sep).join('/'));
}

// Immutable paths under /player/, as test/headers.mjs's isImmutable (nginx's immutable location), without the prefix.
const IMMUTABLE = /^(?:[a-z-]+-[A-Z0-9]{8}\.(?:js|css)(?:\.map)?|runtime\/(?:pyodide-[0-9][^/]*\/|packages\/|chaox\/[0-9a-f]{16}\/).+)$/;
/** Files that get a Brotli sibling: immutable ones nginx has a .br location for (docker/nginx: script and wasm types). */
const brotliFor = (path) => IMMUTABLE.test(path) && /\.(?:wasm|mjs|js)$/.test(path);

async function precompress(dir) {
  const saved = { gzip: 0, brotli: 0 };
  for (const file of await listFiles(dir)) {
    if (file.endsWith('.gz') || file.endsWith('.br') || file.endsWith('.map')) continue;
    const data = await readFile(file);
    if (data.length < 1024) continue;
    const gz = gzipSync(data, { level: 9 });
    if (gz.length >= data.length * 0.9) continue;
    await writeFile(`${file}.gz`, gz);
    saved.gzip += data.length - gz.length;
    if (!brotliFor(relative(dir, file).split(sep).join('/'))) continue;
    const br = brotliCompressSync(data, {
      params: { [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: data.length },
    });
    if (br.length < gz.length * 0.95) {
      await writeFile(`${file}.br`, br);
      saved.brotli += gz.length - br.length;
    }
  }
  return saved;
}

async function dirSize(dir, filter = () => true) {
  let total = 0;
  for (const file of await listFiles(dir)) if (filter(file)) total += (await stat(file)).size;
  return total;
}

async function main() {
  const lock = await checkVendored();
  await rm(DIST, { recursive: true, force: true });
  await mkdir(DIST, { recursive: true });

  if (!existsSync(join(CHAOX_DIR, '__init__.py'))) throw new BuildError('runtime/src/chaox is missing');
  const versions = await buildRuntime(lock);
  const [workerFile] = await bundle({
    entryPoints: { worker: join(SANDBOX, 'src', 'worker.ts') },
    entryNames: '[name]-[hash]',
    loader: { '.py': 'text' },
    define: { __PYODIDE_VERSION__: JSON.stringify(versions.pyodide), __STDLIB_FILE__: JSON.stringify(versions.stdlibFile) },
  });
  const pageFiles = await bundle({
    entryPoints: { page: join(SANDBOX, 'src', 'page.ts'), 'page-style': join(SANDBOX, 'src', 'page.css') },
    entryNames: '[name]-[hash]',
    define: {
      __WORKER_FILE__: JSON.stringify(workerFile),
      __CHAOX_VERSION__: JSON.stringify(versions.chaox),
      __PYODIDE_VERSION__: JSON.stringify(versions.pyodide),
      __PYTHON_VERSION__: JSON.stringify(versions.python),
    },
  });
  const pageJs = pageFiles.find((file) => /^page-[^/]*\.js$/.test(file));
  const pageCss = pageFiles.filter((file) => file.endsWith('.css'));
  const html = (await readFile(join(SANDBOX, 'index.html'), 'utf8'))
    .replace('%PAGE_JS%', pageJs)
    .replace(
      '<link rel="stylesheet" href="%PAGE_CSS%" />',
      pageCss.map((file) => `<link rel="stylesheet" href="${file}" />`).join('\n    '),
    );
  await writeFile(join(DIST, 'index.html'), html);
  await cp(join(SANDBOX, 'LICENSE'), join(DIST, 'LICENSE'));
  // A fixed name (hosted MCP App pages load <PublicUrl>/player/mcp-app.js), so it is revalidated, not immutable.
  await buildMcpAppScript(DIST);

  const saved = await precompress(DIST);
  const size = await dirSize(DIST, (file) => !/\.(?:gz|br|map)$/.test(file));
  log(`chaox ${versions.chaox}, Pyodide ${versions.pyodide} (Python ${versions.python})`);
  log(
    `dist: ${(size / 1e6).toFixed(1)} MB; gzip siblings save ${(saved.gzip / 1e6).toFixed(1)} MB in transfer, ` +
      `Brotli ones ${(saved.brotli / 1e6).toFixed(1)} MB more`,
  );
}

main().catch((error) => {
  console.error(`[build] ${error instanceof BuildError ? error.message : error.stack}`);
  process.exit(1);
});
