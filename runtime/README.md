# chaox

Simulations in plain Python. A simulation is one file with a `setup(sim)` and a `step(sim, dt)`, written with
numpy, scipy, pandas, networkx, SimPy or Mesa. The `chaox` package adds parameters, seeded randomness and
output channels, runs the file, and records what it did. The same file runs on a laptop, on a Chaox server and
in the browser (Pyodide). For repeatable runs, match code, input files, parameters, seed, package versions
and platform. For differences across platforms, see [Pyodide parity](#development).

```bash
pip install chaox
chaox guide          # the one-page guide to writing simulations
```

Python 3.11 or later is required. The base install includes numpy. Use `pip install 'chaox[packages]'`
for scipy, pandas, networkx, SimPy and, on Python 3.12 or later, Mesa. `chaox version` lists package
versions.

## A simulation

Save this example as `sim.py`.

```python
"""Random walkers"""
import numpy as np
import chaox as cx

params = cx.params(
    n=cx.integer(300, min=10, max=5000, help="Number of walkers"),
    step_size=cx.number(1.0, min=0.1, max=5.0),
)
cx.settings(steps=600, dt=0.1)

def setup(sim):
    sim.pos = sim.rng.uniform(0, 100, (sim.params.n, 2))

def step(sim, dt):
    sim.pos = (sim.pos + sim.rng.normal(0, sim.params.step_size, sim.pos.shape)) % 100
    cx.points("walkers", sim.pos, bounds=(0, 0, 100, 100))
    cx.metric("mean x", sim.pos[:, 0].mean())

def summary(sim):
    return {"spread": float(sim.pos.std())}
```

`chaox/examples/` in the installed package has more: boids, epidemics on networks, a SimPy bank queue, a Mesa wealth model, an ODE with
scipy, a forest fire on a grid, and others.
`chaox guide` prints the whole API.

## Command line

```bash
chaox check sim.py                        # load, setup and one step
chaox params sim.py                       # parameter schema and settings
chaox run sim.py -p n=500 --steps 1000 --seed 1 --out runs/first
chaox run sim.py -p n=500 --steps 1000 --seed 2 --out runs/second
chaox run sim.py --change 120:rate=0.05   # a live parameter gets a new value at step 120
chaox compare runs/first runs/second
chaox sweep sim.py -p step_size=0.5:1.5:3 --steps 20 --seeds 2 --jobs 1 --out runs/grid
chaox sweep sim.py -p step_size=0.5:1.5 --samples 4 --steps 20 --jobs 1 --out runs/sample
chaox view runs                           # Ctrl-C to stop the local player
chaox view --watch sim.py                 # rerun on each save
```

Additional commands depend on your simulation, input files and server configuration.

```bash
chaox run sim.py --params-json params.json --out runs/a --json   # prints run.json
chaox run sim.py --llm-replay runs/a      # reuse recorded cx.llm() calls
chaox run sim.py --data inputs/           # directory for cx.data()
chaox push sim.py                         # requires CHAOX_URL and CHAOX_TOKEN
chaox pull "$SIMULATION_ID"               # set this to the ID of a saved simulation
chaox mcp                                 # needs chaox[mcp], see below
```

`chaox run` writes a recording to `./.chaox/runs/<time>-<name>/` unless `--out` says otherwise. Exit codes:
0 completed (or stopped at `--time-limit`), 1 the simulation failed (the recording is still written, with the
error), 2 a usage or parameter error (nothing ran), 3 an internal error, 130 interrupted (Ctrl-C).

`chaox sweep SIM.py -p NAME=VALUES ...` runs the simulation over a grid of parameter values, or `--samples N`
random points, with `--seeds K` (or `--seeds 1,7,9`) seeds each, `--jobs N` runs at once (half the CPUs by default),
each in a process of its own that is stopped after its time limit (60 s, or an hour with `--batch`; `--time-limit`
sets it). `-p` takes `LO:HI:N` (N values; `LO:HI:N:log` on a log scale; `LO:HI` with `--samples`), `A,B,C`, or one
value to fix. The spec, its rules and its limits are `chaox mcp`'s `sweep` tool's (at most 200 runs unless
`--max-runs` allows more), and so are the files it writes in `./.chaox/sweeps/<time>-<name>/` (or `--out`):
`sweep.json`, `results.csv` (a row per run), `points.csv` (each point's mean, std, min and max over its seeds) and
each run's recording under `runs/`. It prints the points table (`--json`: the result as `get_sweep` returns it, with
the spec), and exits 0 when at least one run had a result, 1 when none did. Ctrl-C stops every run and keeps what
had ended.

`chaox push SIM.py` and `chaox pull ID|URL` move a simulation file and the data files in `data/` next to it to and
from a Chaox server, through its `/mcp` endpoint (the tools `save_simulation`, `get_simulation`, `put_data_file`
and `get_data_file`), with nothing beyond the standard library. The server is `CHAOX_URL` (or `--url`). Create a
workspace API key under **Settings → API keys**. Keep `read` for pulls and add `write` for pushes. Supply the key
through `CHAOX_TOKEN`. The CLI sends it only to that server's `/mcp`, over HTTPS unless the server is on this machine; redirects aren't followed,
and data files too large for a tool's answer are fetched from their signed links without it. `.chaox/remote.json`
next to the file remembers the simulation each file goes to; a push refuses to replace code changed on the server
since (`--force`), and a pull to replace files with changes of their own (`--force`). New simulations are private:
an API key can't publish (`--publish` says so), a person does, in the web app.

`chaox compare RUN_DIR RUN_DIR ...` compares 2 to 6 recordings (of `chaox run`, `chaox sweep` or `chaox mcp`) as
the `compare_runs` tool does: the parameters that differ, the seeds and each metric's last value (`--metric` picks
them; `--json` adds min, max, mean and `--points N` points over time).

`chaox view DIR [--port N] [--no-browser]` serves a run directory, or a list of the runs found up to four levels
below `DIR` (a run is a directory with a `run.json`), read-only on 127.0.0.1, on a free port unless `--port` names
one, and opens the browser; Ctrl-C stops it. The page is `chaox mcp`'s player (`chaox/mcp/player.html`) replaying
the run and fetching each file as it needs it; it runs no Python. Every URL carries a random token (the browser is
opened through a redirect file only you can read, so the token is on no command line), requests must name
127.0.0.1 or localhost as their host, only GET and HEAD are answered, only a recording's own files (C4) are served,
never through a symbolic link, and every page has a sandboxing Content-Security-Policy (an opaque origin; the
player runs only its own script).

`chaox view --watch SIM.py` runs the simulation, serves the run the same way, and runs it again each time the file
(or a data file in `data/`, or `--data`) is saved: the open page goes to the newest run by itself, and says why a
save didn't run. Every run takes the same seed (`--seed`, or one picked at the start), so what changes is the code;
`-p`, `--steps`, `--dt`, `--time-limit` and `--data` work as in `chaox run`. A save stops the run still going. The
runs go to `./.chaox/watch/<name>/` (or `--out`), numbered, and the newest 10 are kept.

## Data files

A simulation reads data files of its own (CSV, JSON, text, NumPy arrays) with `cx.data(name)`, which returns the
file's path, at the top level of the file or in any of its functions:

```python
cities = pd.read_csv(cx.data("cities.csv"))
cx.data_files()                     # ["cities.csv", ...], sorted
```

`chaox run` and `chaox check` read them from `--data DIR`, by default the `data/` directory next to the simulation
file when there is one; `cx.run`, `cx.check` and `cx.Session` take `data_dir`. Only regular files whose names
follow the rule are listed (letters, digits, `.`, `_` and `-`, flat, not ending in `.`), and symbolic links aren't
followed. A name the simulation doesn't have raises `FileNotFoundError`, which lists the files it has. `run.json`'s
`data` lists each file with its size and sha256 (the files aren't copied into the recording). A check warns about
each literal name (`cx.data("x.csv")`) the directory lacks, and that warning and the error the missing file
causes carry `data_file`.

## Agents driven by a language model

`cx.llm(prompt, system=None, schema=None, max_tokens=512, temperature=None)` and `cx.llm_batch(prompts, ...)`
let a simulation's agents decide with a language model; with `schema` the answer is parsed JSON, checked
against the schema. On a Chaox server the calls go through the server (metered, with per-run caps). On a
laptop, set the provider in the environment (standard library HTTP; the package still needs only numpy):

```bash
export CHAOX_LLM_PROVIDER=openai CHAOX_LLM_MODEL=<model> OPENAI_API_KEY=...   # or anthropic / gemini
export CHAOX_LLM_BASE_URL=http://localhost:11434/v1   # optional: any OpenAI-compatible server (no key needed)
chaox run llm_town_meeting.py                         # one of the examples
```

`ANTHROPIC_API_KEY`, `GEMINI_API_KEY` (or `CHAOX_LLM_API_KEY` for any) hold the keys; `CHAOX_LLM_TIMEOUT` (60 s),
`CHAOX_LLM_CONCURRENCY` (8 prompts of a batch at once), `CHAOX_LLM_MAX_CALLS` (2000) and `CHAOX_LLM_MAX_TOKENS`
(500,000 per run) bound a run. Calls run in the simulation's process, which holds the key: run only code you
trust with it. In the browser `cx.llm` raises `cx.LLMError` ("cx.llm needs a server run"); a check returns
placeholders and calls nothing. Every call is recorded in `llm.jsonl`, and `--llm-replay` (or
`cx.run(..., llm_replay=dir)`) repeats a run exactly from it.

## For AI agents: `chaox mcp`

```bash
claude mcp add chaox -- uvx --from 'chaox[mcp]' chaox mcp      # Claude Code; other clients run the same command
```

`chaox mcp` is an MCP server over stdio with the Chaox tools (the guide, examples, check, run, run data, saved
simulations and their data files, sweeps), the same contract as a Chaox server's `/mcp` (`shared/mcp/tools.json`
in the repository, shipped as `chaox/mcp/tools.json`). Each check and run is a child process (`python -m
chaox._child`) in its own process group with a time limit. The group is killed when the child runs too long,
after it exits, and when the server stops (on SIGTERM and SIGHUP too); a pipe only the server holds lets the child
take its group down when the server dies without stopping. A process that leaves the group (`setsid`) escapes all
of it. Runs and saved simulations are files in `./.chaox/` (`--dir`), read and written without following symbolic
links; a saved simulation's data files are in `simulations/<id>/data/` (a locked version's in
`versions/<n>/data/`), and its runs, checks and sweeps get them. Clients with MCP Apps get the inline player
(`chaox/mcp/player.html`, built from `sandbox/`). The `mcp` extra adds the MCP SDK and the supported packages
(`chaox[packages]`); `import chaox` imports none of it. It runs simulations on this machine without a sandbox, as
you: connect only agents you trust to run code here.

## Python API

```python
import chaox as cx

result = cx.run(source, params={"n": 500}, seed=1, steps=1000)   # RunResult
result.status, result.summary, result.error                      # "completed" | "time_limit" | "failed"
result.series("mean x")                                          # (steps, t, values) numpy arrays
result.write("runs/a")                                           # the recording; returns run.json
cx.run(source, directory="runs/b")                               # streams the recording as it runs

cx.run(source, data_dir="data")                                 # with the simulation's data files (cx.data)

cx.check(source, data_dir=None)     # static checks + load + setup + one step: problems, params, channels, timings
cx.check(source, static=True)       # the static checks alone: none of the code runs
cx.inspect_source(source)           # params, settings, imports, data file names and problems, without running it
rec = cx.read_run("runs/a")         # rec.run (run.json), rec.metrics, rec.logs, rec.frames()
```

Hosts that drive a simulation step by step (the browser worker, servers) use a `Session`:

```python
s = cx.Session(source, params={"n": 500}, seed=1)    # loads the file (data_dir=...); raises cx.SimulationError
s.info()                                             # params, settings, seed, channels so far
frame = s.setup()                                    # step 0
while not s.done and s.steps_completed < s.steps:
    frame = s.step()
    header, buffers = frame.encode()                 # JSON header + little-endian float32/int32 buffers
s.summary()
```

`s.change({"rate": 0.05})` gives [live parameters](src/chaox/guide.md#parameters) new values from the next step on, and
`s.changes` lists what changed so far. `cx.run(..., changes=[{"step": 120, "params": {"rate": 0.05}}])` and
`Session(..., changes=...)` take them in advance.

To record a session the host steps itself (a live browser run it then exports, say), feed its frames to a
`Recorder`; `cx.run` is built on it:

```python
recorder = cx.Recorder(s, max_frames=2000, directory=None)   # or directory=... to stream chunks to disk
recorder.add(s.setup())
for _ in range(100):
    recorder.add(s.step())
export = recorder.snapshot("runs/so-far")            # the run so far; the recorder stays open
recorder.add(s.step())
result = recorder.finish()                           # status "completed" ("time_limit" and "failed" too)
```

A snapshot is a complete recording of the steps so far: its run.json has `"snapshot": true` and, while the
run is still going, `steps` equal to `steps_completed` (status `completed`).

The setup frame and the last frame are always recorded, and no channel is lost: when a run has to record
fewer frames (to stay within `max_frames` or 256 MB), the channels of the frames it drops move on to the next
recorded one.

`SimulationError.to_json()` gives `{phase, message, line, step, source_line, traceback}`, plus `data_file` when the
error is `cx.data`'s `FileNotFoundError`; the line and the traceback refer to the simulation file only. `cx.run`
never raises for problems with the simulation, its parameter values included: it returns a `failed` result (phase
`params` for refused values, and then nothing is written to `directory`).

One interpreter can run many simulations one after another (each load resets numpy's error handling and the
warning filters, and each simulation gets its own copy of the `chaox` module, wherever it imports it), but a
simulation is ordinary Python with the run's privileges: for untrusted code, give each run its own
interpreter (a process, a Web Worker).

## Recordings

A run directory holds `run.json` (the manifest: versions, code hash, params, seed, status, summary, error,
channel index, the data files it had), `sim.py`, `metrics.csv` (`step,t,name,value`), `logs.jsonl` and
`frames/NNNNNN.cxf.gz` (chunks of up to 100 frames: gzip of `CXF1`, a JSON header and aligned binary buffers), and
`llm.jsonl` when the run called a language model (one entry per call: step, model, prompt hash and text, response,
tokens; run.json's `llm` names it and counts the calls and tokens). Every metric value and log entry is kept;
spatial channels are recorded every `record_every` steps (by default enough to stay under `max_frames`, 2000, and
256 MB), and each recorded frame carries every channel emitted since the previous one.

## Supported packages

`packages.json` (shipped as `chaox/packages.json`) pins the Pyodide release and the package versions Chaox ships in
the browser and on the server: numpy, scipy, pandas, networkx, SimPy and Mesa, plus the standard library. Simulations that import anything else still run on a laptop where it's installed, and
`chaox check` warns.

## Development

```bash
uv run pytest                              # tests, including every example and chaox mcp
uv run ruff check . && uv run ruff format --check .
python3 scripts/sync-mcp.py                # after changing shared/mcp/tools.json (--check in CI)

# Pyodide parity: every example gives the same results in Pyodide (Node) as in CPython
(cd scripts && npm ci)
uv run python scripts/parity.py > /tmp/cpython.json
node scripts/pyodide-parity.mjs /tmp/cpython.json
```

Parity classifies each example as identical, different in the last bits only, or different (which fails).
Arithmetic, `sqrt` and numpy's reductions give the same bits in Pyodide and CPython; transcendental
functions (`sin`, `exp`, `log`, `pow`, ...) and BLAS products are not correctly rounded and may differ in the
last bit between hosts, which chaotic models amplify. Today 12 of the 15 examples are bit-identical; the
double pendulum, Lotka-Volterra and the particle fountain differ in the last bits. An example that reads data files
gets `examples/data/` in both. A last case, "(data files)",
writes a data directory and runs a simulation that reads it: the files listed, their values and sha256, and the
errors and check warnings for a missing file are identical.

The package depends on numpy only. The runtime adds microseconds per step, so the simulation's own code
dominates: `uv run python scripts/overhead.py` measures it (on a 2019 Intel MacBook: about 2-3 µs for an
empty step, 6-8 µs with two metrics, 20 µs with 100 points).

## License

Apache-2.0 (the LICENSE file in the package).
