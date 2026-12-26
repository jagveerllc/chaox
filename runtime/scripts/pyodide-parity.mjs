// Runs scripts/parity.py in Pyodide (under Node) and compares its digest with one from CPython.
//
//   uv run python scripts/parity.py > /tmp/cpython.json
//   node scripts/pyodide-parity.mjs /tmp/cpython.json [--steps 300] [--seed 1]
//
// Loads numpy, scipy, pandas and networkx from the Pyodide distribution and installs simpy and mesa with
// micropip, at the versions in packages.json (and fails if the Pyodide release ships other versions), puts
// runtime/src/chaox on the path, runs parity.py with the same arguments CPython used, and compares every
// example's status, summary and hashes.
//
// Each example is identical (every hash and value matches), differs in the last bits only, or different.
// Transcendental functions (sin, exp, pow, ...) and BLAS products are not correctly rounded, so hosts may
// differ in their last bit, and chaotic models amplify that over a run. "Last bits only" means the status
// matches and the metrics of the first 10 steps agree to a relative 1e-7: last-bit noise stays far below
// that even in metrics that subtract nearly equal numbers, while a real difference (another code path,
// other random numbers, another package version) is far above it. Exit code 1 if any example is
// different or a package version isn't the pinned one.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPyodide, version as pyodideVersion } from "pyodide";

const here = dirname(fileURLToPath(import.meta.url));
const runtime = join(here, "..");
const pinned = JSON.parse(readFileSync(join(runtime, "packages.json"), "utf8"));

const [digestPath, ...rest] = process.argv.slice(2);
if (!digestPath) {
  console.error("usage: node pyodide-parity.mjs CPYTHON_DIGEST.json [--steps N] [--seed S]");
  process.exit(2);
}
const cpython = JSON.parse(readFileSync(digestPath, "utf8"));
const args = ["--steps", String(cpython.steps), "--seed", String(cpython.seed), ...rest];

const problems = [];
if (pyodideVersion !== pinned.pyodide) {
  problems.push(`Pyodide is ${pyodideVersion}, packages.json pins ${pinned.pyodide}`);
}

const started = performance.now();
let output = "";
const py = await loadPyodide({
  stdout: (line) => (output += line + "\n"),
  stderr: (line) => console.error(line),
});
const distributed = ["numpy", "scipy", "pandas", "networkx"];
await py.loadPackage([...distributed, "micropip"], { messageCallback: () => {} });
const fromPypi = ["simpy", "mesa"].map((name) => `${name}==${pinned.packages[name]}`);
await py.runPythonAsync(`import micropip\nawait micropip.install(${JSON.stringify(fromPypi)})`);
console.error(`Pyodide ${pyodideVersion} ready in ${((performance.now() - started) / 1000).toFixed(1)} s`);

// The chaox sources, the examples and the script go into Pyodide's in-memory file system.
const copy = (from, to, filter) => {
  py.FS.mkdirTree(to);
  for (const name of readdirSync(from).filter(filter)) {
    py.FS.writeFile(`${to}/${name}`, readFileSync(join(from, name)));
  }
};
copy(join(runtime, "src", "chaox"), "/parity/src/chaox", (n) => n.endsWith(".py") || n.endsWith(".md"));
py.FS.writeFile("/parity/src/chaox/packages.json", readFileSync(join(runtime, "packages.json")));
// An example that calls a language model replays its recorded calls (NAME.llm.jsonl), in Pyodide as in CPython, and
// one that reads data files reads them from examples/data/.
copy(join(runtime, "examples"), "/parity/examples", (n) => n.endsWith(".py") || n.endsWith(".llm.jsonl"));
const data = join(runtime, "examples", "data");
copy(data, "/parity/examples/data", (n) => statSync(join(data, n)).isFile());
py.FS.writeFile("/parity/parity.py", readFileSync(join(here, "parity.py")));

py.globals.set("parity_args", py.toPy([...args, "--examples", "/parity/examples"]));
output = ""; // only the digest: package loading prints to stdout too
await py.runPythonAsync(`
import sys
sys.path.insert(0, "/parity/src")
sys.argv = ["parity.py"]
import runpy
namespace = runpy.run_path("/parity/parity.py", run_name="parity")
exit_code = namespace["main"](list(parity_args))
`);
const pyodide = JSON.parse(output);
console.error(`examples ran in ${((performance.now() - started) / 1000).toFixed(1)} s`);

for (const [name, version] of Object.entries(pinned.packages)) {
  const got = pyodide.runtime.packages[name];
  if (got !== version) problems.push(`${name} in Pyodide is ${got}, packages.json pins ${version}`);
}

const fields = ["status", "steps_completed", "t", "summary", "error", "metric_rows", "metrics_sha256", "frames",
  "frames_sha256", "logs_sha256", "early_metrics", "data"];
const close = (x, y) => x === y || (typeof x === "number" && typeof y === "number" &&
  Math.abs(x - y) <= 1e-7 * Math.max(Math.abs(x), Math.abs(y)) + 1e-12);
const earlyClose = (a, b) => a.length === b.length &&
  a.every(([step, name, value], i) => step === b[i][0] && name === b[i][1] && close(value, b[i][2]));

const names = new Set([...Object.keys(cpython.examples), ...Object.keys(pyodide.examples)]);
const identical = [], lastBits = [], differing = [];
for (const name of [...names].sort()) {
  const a = cpython.examples[name];
  const b = pyodide.examples[name];
  if (!a || !b) {
    differing.push(name);
    problems.push(`${name}: only in ${a ? "CPython" : "Pyodide"}`);
    continue;
  }
  const diff = fields.filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
  if (!diff.length) {
    identical.push(name);
  } else if (a.status === b.status && earlyClose(a.early_metrics, b.early_metrics)) {
    lastBits.push(name);
  } else {
    differing.push(name);
    for (const key of diff.filter((k) => k !== "early_metrics")) {
      problems.push(`${name}: ${key} differs\n  CPython ${JSON.stringify(a[key])}\n  Pyodide ${JSON.stringify(b[key])}`);
    }
    if (diff.includes("early_metrics")) problems.push(`${name}: the first steps' metrics differ beyond 1e-7`);
  }
}

const versions = (r) => `Python ${r.python} (${r.platform}), ` +
  Object.entries(r.packages).map(([k, v]) => `${k} ${v}`).join(", ");
console.log(`CPython: ${versions(cpython.runtime)}`);
console.log(`Pyodide: ${versions(pyodide.runtime)}`);
console.log(`${names.size} examples, ${cpython.steps} steps, seed ${cpython.seed}`);
console.log(`identical (${identical.length}): ${identical.join(", ") || "none"}`);
console.log(`last bits only (${lastBits.length}): ${lastBits.join(", ") || "none"}`);
console.log(`different (${differing.length}): ${differing.join(", ") || "none"}`);
for (const problem of problems) console.log(`- ${problem}`);
process.exit(problems.length ? 1 : 0);
