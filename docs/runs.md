---
title: Runs and recordings
description: "Run and compare simulations in the browser, on a server or locally. Learn how to reproduce, record, share and export results."
sidebar:
  label: Runs
---

A **run** is one execution of a simulation: its code, parameter values, seed, steps and `dt`, the versions of
Python and the packages that ran it, its status and summary, and a **recording** that the player replays without
running the code again. A simulation runs in three places:

| Kind of run | Where it runs | Stored | Metered |
|---|---|---|---|
| **Browser run** | In your browser, in the sandboxed player page | Only when you choose **Save run** | No |
| **Check** | On the server: load, `setup` and one step | No | No |
| **Quick run** | On the server, up to a minute; the editor waits for it | Yes | Server run CPU time |
| **Batch run** | On the server, up to an hour, with the CPU and memory you ask for | Yes | Server run CPU time |
| **On your machine** | `chaox run sim.py` with `pip install chaox`; `chaox view` replays them | In `./.chaox/runs/` | No |

The browser and server use the supported package versions in `packages.json`. On your own machine,
`python -m pip install chaox` includes numpy. Install `'chaox[packages]'` to add scipy, pandas,
networkx, SimPy and, on Python 3.12 or later, Mesa. Use `chaox version` to check local versions
against the supported set.

## Browser runs

**Run** in the editor runs the code in the editor (saved or not) in the player page: Python compiled to
WebAssembly (Pyodide) in a Web Worker, inside a sandboxed frame. The page loads Python, `chaox` and numpy when the
editor opens, and other packages when the code imports them; the browser caches all of it.

- The player draws each frame as it comes and keeps a bounded history you can scrub through.
- The parameters form comes from `cx.params`. Changing a value starts the run again from `setup`, with the same
  seed. Parameters marked **live** [change while the run goes on](#changing-things-while-a-simulation-runs).
- Play, pause, step, reset and speed are in the player's controls; Ctrl+Enter (⌘↵) runs and pauses from the
  editor.
- When a step takes more than a few seconds, the player says so and offers **Stop**: it ends a run that waits on a
  loop that never finishes.
- On a phone, swipe up over the plot to reach the charts and parameters. Tap **Pan** to drag or pinch the model,
  then **Fit** to restore the view and scrolling. In landscape, **Panels** brings back the model tabs.
- **Copy run settings** links to the version, changed parameters, seed, step count and time step of the current
  run. For example, `/simulations/{id}?p.rate=0.3&seed=7&steps=80&dt=0.04&version=1` opens version 1.
  `p.<name>` uses the same values as `chaox run -p name=value`. Invalid settings or unknown parameters
  are skipped with a warning. Run again to share settings you just edited.
- A failure shows where it happened ("Failed in step() after 4 steps, line 11"), with the message, the source
  line and a traceback of your code; the editor marks the line.
- A run ends after its number of steps, when `done()` returns true, or when it fails.

The frame has an opaque origin: code in it can't see your session, the app's storage or any other page, and it
may only load the player's own runtime files. Public simulations by other people run there too.

**Save run** keeps a browser run: the player page hands its recording to the app, which uploads it
(at most 30 MiB by default, and only where the server has storage for recordings). When a run of 30 seconds or more ends, the
editor offers it by itself. A saved run is listed with the server runs and replays without
running again. It stays in the workspace, even on a public simulation. Saving it isn't metered.

### Changing things while a simulation runs

A parameter declared with `live=True` can change without a restart:

```python
infection_rate=cx.number(0.1, min=0.0, max=1.0, live=True),
```

Move its slider while the simulation runs, or while it is paused, and the next step has the new value. The form marks these
parameters as **live**. The charts get a small mark where something changed, with the old and the new value.

- The changes are part of the run. A saved run, a secret link and a guide play it with the same changes, and the same code,
  seed and changes give the same result.
- **Quick run** and **Batch run** repeat them on the server, with the same seed. In the batch run's form you can leave them
  out.
- **Reset** starts again with the values that the form shows, without changes.
- Before the first step and after the last one, a live parameter starts the run again like any other.
- A run can change at 1,000 steps. Then its live controls stop, and a note says so.

You can also give the changes when a run starts. This lowers the infection rate from step 120 on:

```bash
chaox run epidemic.py --seed 1 --change 120:infection_rate=0.05
```

Repeat `--change` for more of them. The API takes them as
[`changes`](CONTRACTS.md#creating-a-server-run), and assistants can give them too, for questions such as what a measure
does from day 60 on. When a connected assistant proposes such a run, you see the changes before you approve it. A value that
the parameter doesn't take, or a change to a parameter that isn't live, stops the run before it starts.

## Server runs

Server runs need a server with a [cloudrunner](self-hosting.md) and, to start a quick or batch run, the
workspace's `cloud` feature. Checks need only the cloudrunner. Members, Admins and Owners start them; Viewers
see them.

| Kind | Limits (the server's defaults) | Answer |
|---|---|---|
| Check | 10 s, 512 MB, one core | Problems with lines, the parameters, the channels, the setup and step time; not stored |
| Quick run | 60 s, 1 GB, one core | The editor waits up to 25 s, then follows the run |
| Batch run | Your choice up to 60 minutes (and the workspace's longest run), 4 cores and 8 GB; by default 10 minutes, one core and 2 GB | Starts at once and shows up under **Runs** |

In the editor, **Check** checks the code in the editor, and **Run on server** starts a **Quick run** or a
**Batch run…** (steps, `dt`, seed, parameter values, time limit, CPU, memory) of it, saved or not. The workspace's
plan may cap how many server runs go at once (`concurrent_cloud_runs`) and how long one may take
(`max_run_minutes`).

When every machine is busy, the run says **Waiting for a machine** and starts by itself. Its time limit and what it is charged
for start with it. After 30 minutes it ends with an error, and you can start it again later.

**An email when it ends.** Tick **Email me when it ends** on a server run or a sweep that is still going, and close the
page. The email says how it ended, with a link to it. Every member of the workspace can ask for their own, also for a run
that someone else or an agent started. You get none for a run that you cancel yourself, or that you can no longer open by
then. The email goes to your account's address. The **Email** page of your account turns such emails off for every app.

A server run ends with one of these statuses:

| Status | Means | Recording |
|---|---|---|
| `completed` | Ran every step, or `done()` stopped it | Yes |
| `time_limit` | Stopped at its time limit, keeping what it had | Yes |
| `failed` | The simulation raised an error (shown with its line and traceback) | Up to the error; with no frames when the code didn't load. None when a parameter value was refused, because nothing ran |
| `canceled` | Someone canceled it | No |
| `error` | It was stopped for a limit (out of memory, a step that wouldn't stop at the time limit, a recording too large), its code ended its own process without a usable recording (an exit with any code, a signal or a crash; the error's phase is `code`), or the infrastructure failed | No |

Server runs are metered as CPU-core seconds (`cloud_cpu_seconds`): the cores the run had times the seconds it ran.
Completed, time-limited and failed runs count, as do runs stopped for their own limits, runs whose code ended them
without a recording and runs canceled after they started; runs the infrastructure lost, and runs that failed before
their code started (a broken runtime image, say), don't. See [Usage](workspaces.md#usage) for where it shows.

**Data files.** A check or server run of a saved simulation gets the [data files](simulations.md#data-files) of the
version it runs (the current one unless you pick another), so `cx.data("cities.csv")` reads the same file on the
server as in the browser; so do a sweep's runs. Code run without a simulation (a scratch run, an agent's draft) has
none. The run's pod gets its own read-only copy, checked against each file's sha256 before your code starts, and
`run.json` lists the files the run had, with their sizes and hashes. If a file is deleted while a run waits to start,
that run ends with `error`.

With the Helm chart, each check and server run gets its own pod, which can reach nothing but the cloudrunner
and, when the operator sets it up, runs under gVisor; it can't see other runs, the app or the network. [Self-hosting](self-hosting.md#executors-and-sandboxing)
has the details, and the caveats of the docker compose setup.

## LLM-driven agents

A simulation's agents can decide with a language model: `cx.llm(prompt)` asks once, `cx.llm_batch(prompts)` asks
many at once (one call per step can serve every agent), and `schema=` (a JSON schema) returns parsed JSON checked
against it. For an object schema the model is also asked to answer in it (structured output: OpenAI's JSON schema
response format, Anthropic's structured outputs, Gemini's response schema), so answers that need a retry are rare; a
model or server that doesn't take that gets the schema in its instructions only, as before. [Writing simulations](simulations.md#patterns) shows the pattern; the
[town meeting](examples.md#town-meeting-with-llm-agents) is a complete example.

| Where | How the model is reached |
|---|---|
| Server runs | When the server's operator turned it on (`Ai:Llm:Enabled`, [configuration](configuration.md#ai)) and the workspace has the `ai` feature. The run never sees a key: its calls go through its run worker, the cloudrunner and the API, which calls the server's model |
| On your machine | `chaox run` with `CHAOX_LLM_PROVIDER` (`openai`, `anthropic` or `gemini`), `CHAOX_LLM_MODEL` and the provider's key in the environment; `CHAOX_LLM_BASE_URL` points at any OpenAI-compatible server (Ollama, vLLM, a gateway) |
| Browser runs | Not available: `cx.llm` raises `cx.LLMError` ("cx.llm needs a server run") |
| Checks | Never call the model: `cx.llm` returns placeholders (`""`, or the simplest value the schema allows), and the check's log says so |

`model=` picks the model: on a server one of the models it offers (the **Model** menu of Chaox AI lists them; leave
it out for the server's own model for runs), locally any model of your provider. A `cx.choice` parameter lets people
pick it in the player: `cx.llm(prompt, model=sim.params.model)`. A model the server doesn't offer raises
`cx.LLMError` with `code` `invalid`.

By default, a server run allows 2,000 calls and 500,000 weighted `ai_tokens`, with up to 1,024 answer tokens and
60 seconds per call. Before a batch starts, the server budgets one input token per UTF-8 byte of the prompt,
system text and schema, plus the answer limit. Gemini and Vertex also reserve 4,096 reasoning tokens per call.
The server applies the model's weights to each call and checks the whole batch against the run and workspace limits.

The workspace pays for the tokens used when the run ends, even if it failed or was canceled. CPU is charged
separately. If a batch exceeds a limit or the workspace has too little credit, `cx.llm` raises `cx.LLMError`
with code `cap` or `refused`. The simulation can catch it and carry on. A run's replay shows the **calls made** (every call the
simulation made, sent or not), their input and output tokens and the model that answered, and how many got **no
answer**: past the run's cap, refused, or failed (a timeout, for example).

Model answers aren't deterministic, so every call is recorded in the run's `llm.jsonl` (below). `chaox run sim.py
--llm-replay RUN_DIR` (or `cx.run(..., llm_replay=dir)`) answers each call from it instead of calling a model, and
repeats the run exactly as long as it asks the same prompts in the same order; a prompt that differs raises
`cx.LLMError` (`replay`).

## The runs list

**Runs** lists a simulation's server runs and saved browser runs, newest first: status, kind, which version ran
(or "unsaved code"), steps, duration, seed, resources and summary, and the **model calls sent** (`cx.llm`): the calls
the server sent to the model and charged, with their tokens when you point at the count. Calls past the run's cap are
never sent, so the replay's **calls made**, every call the simulation made, can be more. **Agent runs** and a sweep's
runs show the count too.
The **Public** or **Workspace only** label tells you who can open a run link. Copying a link does not grant access.
Use **Copy run link** to share a recording at `/simulations/{id}?run={runId}`. **Secret link** makes a link that opens this one
run for anyone who has it, with the code it ran. **Share** in the editor lists those links and switches them off.

- **Replay** loads the frames as the run plays. Below it are the [comments](workspaces.md#comments): tick **At step** to say
  which step yours is about.
- [Export](#exporting-runs) a video, GIF, metrics or the whole recording.
- [Name a run](#naming-runs) and add a note.
- Cancel an active run or delete a finished run and its recording.

### Naming runs

Members, Admins and Owners of the workspace choose **Name** (or **Rename**) on a run to give it a **name**, up to 100
characters on one line, and a **note**, up to 2,000 characters: what the run tried, what came of it. Leave a field
empty to remove it. Runs can be named while they run, in a simulation's **Runs** and on **Agent runs**.

The name is how the run is shown from then on: at the top of its entry in the list, as the replay's title and in
Compare's legend; the note shows under the run's facts. Anyone who can see the run sees its name and note (including visitors to a
public replay), and agents get the name in `run_simulation`, `get_run` and `compare_runs` results.

### Finding runs

Once a list has runs, a bar above it filters them:

- **Search names and notes**: runs whose name or note contains the text, case ignored. The list follows once you
  stop typing.
- **Status**: running (queued or running), finished (completed, or stopped at its time limit), failed (the
  simulation raised, or the run couldn't be carried out) or canceled.
- **From**: browser runs, server runs a person started, runs the AI assistant started, or runs agents started over
  MCP. **Agent runs** offers only the last two.

The server applies the filters before it pages, so **Load more** goes on through the runs that match. **Clear
filters** shows every run again, as does starting a run the filters would hide.

### Comparing runs

Tick two to six runs that have ended with a recording (completed, out of time, failed or canceled) and choose
**Compare**. The runs are shown side by side, oldest first, each with a letter, a colour and a marker:

- **Parameters**: the values that differ between the runs, each run's seed and what changed while it ran; the values they
  share are listed under "Same in every run".
- **Final values**: each metric's last value in each run and the runs' summaries, the highest in each row in bold.
- **Charts**: each metric of every run on one chart over time, the first eight at once and the rest behind
  **Show all**.

Choose [**Link replays**](explore.md#compare-saved-runs) to seek through the recordings on one
clock. Playback stops at the shortest recording. The charts still include later observations from
the longer runs, so check that final values cover comparable time spans.

An empty metric value is missing data. If the recorded metric stream is truncated, its last values
and statistics are unavailable. A separately saved summary can still be available.

Agents compare runs with the MCP tool `compare_runs` ([MCP](agents.md#what-the-tools-do)). On your machine,
`chaox compare` compares recordings the same way and prints the table:

```bash
chaox compare .chaox/runs/20261106-101500-boids .chaox/runs/20261106-102200-boids
chaox compare .chaox/sweeps/20261106-110000-epidemic/runs/0000-p0-s1 .chaox/sweeps/20261106-110000-epidemic/runs/0004-p4-s1 --metric infected --json
```

It takes 2 to 6 run directories (of `chaox run`, `chaox sweep`, `chaox view --watch` or `chaox mcp`), named by
their directories, and prints the parameters that differ, the ones every run shares, each run's seed, status and
error, and each metric's last value; `--metric` picks the metrics, and `--json` prints the comparison as the tool
returns it, with each metric's minimum, maximum, mean and `--points N` values over time (20 by default).

### Sharing a replay

A link with `?run=ID&step=N` opens a recording at the requested step. The player reports the
actual frame it can show. A link grants no additional access and stops working when the recording
expires or is deleted.

Only a verified server run of a published version submitted while the simulation was public can have a
public replay. Select the published number with `version` when submitting the run. Its parameters, results,
recording and any name or note are visible to anyone while the simulation is public. All draft runs,
browser recordings, sweeps and their runs, and scratch runs stay in the
workspace. Publishing a draft later does not make its earlier runs public. To show one of these to someone, use a
[secret link](#the-runs-list).

## Exporting runs

**Export** on a run (in a simulation's **Runs**, on **Agent runs** and in the replay) saves it as a file:

| Export | What you get |
|---|---|
| **Video (WebM)** | The replay as a 1280 × 720 video at 30 frames a second (VP9), titled with the simulation's name |
| **Video (MP4)** | The same as H.264, for slides and players that don't take WebM. Offered where the browser can encode H.264 |
| **Animated GIF** | The replay at 640 × 360, up to 600 frames, for chats and READMEs |
| **Options…** | A video or GIF of the size, panels and title you choose ([below](#video-options)) |
| **Metrics (CSV)** | `metrics.csv`: one row per metric per step, `step,t,name,value` |
| **Metrics (Parquet)** | The same rows as Parquet, for pandas, Polars, DuckDB and Arrow |
| **Recording (zip)** | Every file of the run (below), to keep or to open with `chaox.read_run` |
| **Open in Python** | A snippet that opens the zip with `chaox.read_run` and the metrics with pandas |

Videos and GIFs are drawn from the recording in your browser, frame by frame, with the same panels and charts as
the replay (never a screen capture). One recorded frame becomes one video frame, so a video plays like the replay at
1×.

- A video holds up to 3,600 frames (2 minutes at 30 fps), a GIF up to 600. A longer run is sampled evenly to fit, so
  it plays faster.
- Making one shows its progress, and **Cancel** stops it.
- Videos need a browser with WebCodecs (current Chrome, Edge, Firefox and Safari), which browsers offer only on
  https pages or localhost. Where it's missing, the menu says so; GIFs work everywhere.

### Video options

The video items make the defaults in one click. **Options…** opens a dialog for a video or GIF:

| Option | Choices |
|---|---|
| Format | WebM, MP4 (where the browser encodes H.264) or GIF |
| Size | Small, Medium (the default) or Large: 640 × 360, 1280 × 720 or 1920 × 1080 for video; 480 × 270, 640 × 360 or 800 × 450 for a GIF |
| Panels | The run's spatial panels, charts and value cards, all shown by default; untick the ones to leave out |
| Title | Drawn at the top left, the simulation's name unless you change it; untick it for none |

The dialog starts where you left it: your last format, size and whether to draw the title are kept in this browser,
for your account only. The panels and the title's text are the run's own each time.

Every export is fetched with your sign-in, like the replay, so it is for whoever may see the run.
`GET /api/runs/{runId}/files/metrics.parquet` gives the Parquet file directly (it is made from `metrics.csv` when
asked for and never stored). The extracted zip is the run directory below:

```python
import zipfile

import chaox as cx
import pandas as pd

zipfile.ZipFile("run-1a2b3c4d.zip").extractall("run-1a2b3c4d")
rec = cx.read_run("run-1a2b3c4d")
metrics = pd.read_parquet("run-1a2b3c4d-metrics.parquet")   # or pd.read_csv("run-1a2b3c4d/metrics.csv")
wide = metrics.pivot(index="t", columns="name", values="value")
```

## Recordings

A recording is a directory of plain files, the same whether it was made in the browser, on a server or by
`chaox run` on your machine:

| File | Contents |
|---|---|
| `run.json` | The manifest: `chaox`, Python and package versions and the platform, the code's sha256, parameter values, seed, steps, `dt`, `record_every`, status, times, `summary`, `error`, the channel index, the list of frame chunks and, when the simulation has [data files](simulations.md#data-files), each file's name, size and sha256 (`data`; the files aren't copied) |
| `sim.py` | The source that ran |
| `metrics.csv` | Every metric value, one row per metric per step: `step,t,name,value` (empty when missing) |
| `logs.jsonl` | One log entry per line: `{"step", "t", "level", "message"}` |
| `frames/000000.cxf.gz`, ... | The spatial channels (points, networks, grids, values), in gzipped chunks of up to 100 frames |
| `llm.jsonl` | Only when the run called a language model: one entry per call (step, model, the hash and text of the prompt, the answer, tokens); `run.json`'s `llm` counts the calls and tokens |

Metrics and logs are kept for every step. Spatial channels are recorded every `record_every` steps, by default
often enough to stay within 2,000 frames and about 256 MB; the first and last frames are always recorded, and each
recorded frame carries the latest value of every channel emitted since the previous one. Set `record_every` in
`cx.settings`, in a batch run's options or with `chaox run --record-every K`.

To work with a recording:

```python
import pandas as pd

import chaox as cx

rec = cx.read_run("runs/epidemic")             # rec.run (run.json), rec.metrics, rec.logs, rec.frames()
print(rec.run["status"], rec.run["summary"])
metrics = pd.read_csv("runs/epidemic/metrics.csv").pivot(index="t", columns="name", values="value")
```

A server run's files are at `GET /api/runs/{runId}/files/{path}` (`run.json`, `sim.py`, `metrics.csv`,
`logs.jsonl`, `llm.jsonl`, `frames/NNNNNN.cxf.gz`), for anyone who may see the run. Every field and the frame chunk format are
in [CONTRACTS.md](CONTRACTS.md#recordings-c4).

## Watching runs on your machine

`chaox view` replays recordings in your browser: one run's directory, or every run below a directory, such as
`.chaox`, where `chaox run` and `chaox mcp` keep theirs.

```bash
chaox view .chaox                                 # the runs below .chaox, newest first; each opens in the player
chaox view .chaox/runs/20261106-101500-boids      # one run
chaox view .chaox --port 8765 --no-browser        # a fixed port, and only print the address
```

It serves the files read-only on 127.0.0.1, on a free port unless `--port` names one, opens your browser, and runs
until you press Ctrl-C. The player is the one the app and the inline player use, without Python: it replays the
recording and fetches the frames as it plays them, so long runs open at once. Its parameters form can't run the
simulation again here; it shows the `chaox run` command for the values you set. A run shows up in the list once it
has finished (it then has a `run.json`): reload the list to see new ones. Runs are looked for up to four levels
below the directory, without following symbolic links.

The address carries a random token, so other users of the machine and pages from other sites can't read your runs;
the browser is opened through a file only you can read, so the token isn't on any command line either. Treat the
address like a password while the viewer runs. Only a recording's own files are served, never through a symbolic
link, and the pages run sandboxed, with no cookies or storage of their own.

### Running a file on each save

`chaox view --watch` runs a simulation file, shows the run, and runs it again each time you save the file: the page
in your browser goes to the new run by itself, so you can keep the editor and the player side by side.

```bash
chaox view --watch epidemic.py                         # a run now and after each save
chaox view --watch epidemic.py -p people=500 --steps 200 --seed 7
```

- Every run takes the same seed (`--seed`, or one picked at the start and printed), so what changes between two
  runs is the code. `-p`, `--steps`, `--dt`, `--time-limit` and `--data` work as in `chaox run`.
- A save while a run is going stops it and starts the new one. A run that fails (a syntax error, an exception) is
  shown like any other, with its error; a save that can't run at all (a `-p` the file no longer declares) leaves
  the page on the last run and says why.
- The data files in `data/` next to the file (or `--data DIR`) are watched too.
- The runs go to `./.chaox/watch/<name>/0001`, `0002`, ... (or `--out DIR`); the newest 10 of them are kept,
  and nothing else in that directory is touched. The terminal logs each run with its status.

It is the same viewer, so the same rules hold: read-only, on 127.0.0.1, behind a token. Ctrl-C stops it and the run
going.

## Reproducibility

Replay reads the recording. To rerun a model, keep the exact source, files, parameters, seed, steps, `dt`,
environment and any external responses. A recording lists hashes, so it can identify the files but cannot restore
them. A [retained server sweep](data-files.md#keeping-an-experiment-reproducible) preserves its inputs.

Between the browser and a server (or a laptop), arithmetic still matches exactly, but `sin`, `exp`, `log`, powers
and matrix products may differ in the last digit, and a chaotic model (a double pendulum, say) amplifies that over a
long run. Draw all randomness from `sim.rng`, seed other libraries from `sim.seed`, and don't depend on the clock or
on the order of sets: [Writing simulations](simulations.md#rules) lists the rules.

## How long runs are kept

Server runs and saved browser runs are kept for the workspace's run retention (`run_retention_days`), and indefinitely
when the workspace has none. A run's expiry (`expiresAtUtc`) is fixed when it is created; an hourly sweep then
deletes the run and its recording. Deleting a run deletes its recording too. The runs of a deleted simulation go when it
[is deleted for good](workspaces.md#deleted-simulations). Checks and unsaved browser runs are never stored.

## Sweeps

A **sweep** runs a simulation over many parameter values, each with several seeds, and returns a table: how the
summary and the metrics depend on the parameters. It can also [search for the best settings](#searching-for-the-best-settings),
for example the ones that fit measured numbers. Each of its runs is an ordinary quick or batch run on the server
(listed, metered and kept like any other), so a sweep needs what server runs need. In the web app it is the
editor's **Sweeps** tab; an agent uses the `sweep` tool ([Assistants and API keys](agents.md#what-the-tools-do)); on your
machine, `chaox sweep` runs them, and so does the local `chaox mcp` ([below](#sweeps-on-your-machine)).

A server sweep captures its source, resolved settings and data files when submitted. Editing a draft later
does not change any of the sweep's runs. See [Keeping an experiment reproducible](data-files.md#keeping-an-experiment-reproducible)
for input retention and private exports.

A sweep is described by a spec:

```json
{
  "axes": {"beta": [0.1, 0.2, 0.3], "n": {"from": 100, "to": 1000, "count": 4, "log": true}},
  "seeds": 3,
  "params": {"recovery": 0.05},
  "steps": 500,
  "metrics": ["infected"]
}
```

- `axes` gives each swept parameter a list of values, or a range: `count` values from `from` to `to`, evenly spaced,
  or geometrically with `log`. An integer parameter's values are rounded and repeats dropped, so `{"from": 1, "to": 3,
  "count": 10}` gives 1, 2, 3. Every value must fit the parameter's declaration (its kind, `min` and `max`, its
  options); a boolean or a choice takes a list.
- `mode` is `grid` (the default: every combination, here 3 × 4 = 12 points), `random`: `samples` points drawn
  uniformly from the ranges (log-uniformly with `log`) and lists, or
  [`search`](#searching-for-the-best-settings): `samples` tries for a `goal`. The draw's seed (`sampleSeed`; `sample_seed`
  for the tool) is recorded with the sweep, so the same spec draws the same points again.
- `seeds` is a count k (seeds 1 to k, here 36 runs in all) or a list of seeds. `params` fixes the parameters that
  aren't swept; the rest take their defaults. `steps`, `dt` and `kind` (`quick` or `batch`) apply to every run.
- `metrics` picks the metrics whose last values the table holds (by default every metric).

All points run their first seed before any second seed, so results cover the whole space early (a search goes
round by round instead). If a workspace has
at least two server-run slots (`concurrent_cloud_runs`), its sweeps leave one free for interactive work.
Sweeps with fewer active runs get priority, rotating ties as children are admitted. A one-slot workspace shares
that single slot. The experiment displays the time until its first child was admitted, separate from worker
startup. A workspace's plan may cap a sweep's runs (points × seeds,
`max_sweep_runs`), and the server caps them too (`Runs:Sweeps:MaxRuns`).

**Results.** The raw `results.csv` includes each run's point, seed, status, identifier, swept parameters,
summary numbers as `summary.key`, and the last recorded value for each metric. The `points.csv` file gives
means, sample standard deviations, minima and maxima per point. A standard deviation needs two or more
values. A blank cell means the statistic is unavailable.

Comparisons include only completed runs that reached the full planned step count at a common time step.
Runs ending early through `done()` or a time limit keep their individual results. If full endpoints differ,
review the individual runs. A metric's sample size counts only finite observations.

```text
point,seed,status,run_id,beta,n,infected,summary.peak
0,1,completed,6f1c…,0.1,100,41,12.5
1,1,completed,0b6f…,0.1,215,77,20
```

Each run of the table is a run of the simulation: open it to replay it. A sweep's runs are listed with the sweep,
not in the runs list (`GET /api/simulations/{id}/runs?sweep={sweepId}` lists them).

**Compare scenarios.** In **Sweeps**, open an experiment and choose a measure. Start with the default
**Compare only** view, or choose **Lowest mean**, **Highest mean**, **At most** or **At least**.
For a threshold, enter the value in the units used by the model. For instance, to test a one-minute wait
in the bank queue example, choose `summary.p90_wait`, **At most**, and `1`. Each marked seed reports
whether that day's 90th percentile met the target. Rates use valid observations. A sweep needs a verified
value for every planned run before Chaox ranks scenarios. Tied scenarios stay tied.

Choose **Set baseline** to see differences in means for complete seed sets. Select a seed to read its exact value
or replay its recording. **Compare replays** opens the baseline and alternative for that seed together. A
matching seed alone cannot guarantee identical arrivals or other inputs when a model consumes random numbers
in a different order. A handful of successful seeds cannot establish reliability.

**Copy sweep link** opens the sweep for workspace members, even when the simulation itself is public. **Secret link** makes a
link that opens it for anyone who has it, with its results and the recordings of its runs. The
[comments](workspaces.md#comments) are below the results.
For a finished experiment, **Copy experiment link** also preserves the selected measure, baseline and
objective in the URL. **Report JSON** downloads a
snapshot with the spec, code hash, selected metric, coverage, per-seed results and run identifiers. Treat the
URL and downloaded information as private when the settings or results are sensitive.

**Refine around it** prepares a new sweep around a unique leading point. Numeric ranges narrow toward that
point, while choices stay fixed. Review the new settings, size and estimated usage before confirming the
batch. Refinements use the current editor code and files, which may have changed since the original sweep.

The chart and heatmap pool eligible runs across any other varying parameters, weighting each valid run
equally. Their spread can include parameter variation as well as seed variation. The sensitivity chart gives
each point equal weight and shows the range of average outcomes at different parameter values. Click a bar
to chart that parameter.

A numeric parameter with more than 12 values (a random sweep) is grouped into 12 equal bins in the sensitivity chart
and the heatmap. Click a marker, a cell or a table row for its runs.

### Searching for the best settings

A grid of three parameters with ten values each is 1,000 runs. A **search** gets close to the best settings in about a
hundred: it tries some, sees how they did, and puts the next ones where the results are better.

```json
{
  "axes": {"contact": {"from": 0.5, "to": 4}, "recovery": {"from": 0.1, "to": 1}},
  "mode": "search", "samples": 60,
  "goal": {"metric": "infected error", "aim": "lowest"},
  "seeds": 1
}
```

- `goal` names one number and says what to look for: the `lowest` (the default), the `highest`, or a number to come near
  (`"aim": 200`). The number is one of the run's result, such as what `summary()` returns, or a metric's last value.
- **To fit measured numbers**, compare a metric with them in `setup` with
  [`cx.measured`](channels.md#measured-numbers), and look for the lowest `"<metric> error"`.
- `samples` is how many settings it tries. Two parameters need 60 to 100, three about 150 and four about 250.
- With several seeds a setting is as good as its average. A setting with a run that fails, is stopped or doesn't give
  the number counts as the worst, so the search goes on without it. For a simulation without randomness one seed is
  enough.
- It works in rounds of 8 to 32 settings, and the next round starts when the one before has ended. When no setting
  gives the number, it stops after the first round and says which numbers the runs did give.

In the editor's **Sweeps** tab choose **Search** under **Points**. The sweep's page shows the best settings so far and how
the search got there. **Use these settings** runs them in the player, and **Refine around it** searches a quarter of each
range around them. The best is the best it found: another search with a different `sampleSeed` that ends at the same
settings is a good sign. When several settings do equally well, the results table shows them next to each other.

Everything else is as in any sweep: each try is a run you can replay, its runs count towards the usage, and a search that
reaches a limit keeps its best result so far.

### Statuses

A sweep is `queued`, then `running`, then one of: `completed` (every run ran), `partial` (it stopped early and
kept its results: the workspace's usage ran out, or a search's runs didn't give the number it looks for), `canceled` (someone canceled it; its runs going were canceled)
or `failed` (no run had a result, or it couldn't go on, for example its creator can no longer run code there).
Canceling a sweep cancels its runs; deleting it deletes them with their recordings. A sweep is kept as long as
its runs (`run_retention_days`), and goes with its simulation.

### Sweeps on your machine

`chaox sweep` takes the same spec from its options, runs it with the same rules and writes the same tables:

```bash
chaox sweep epidemic.py -p infection=0.1:0.5:5 -p reach=1,2,3 --seeds 3          # 15 points, 45 runs
chaox sweep epidemic.py -p infection=0.1:0.5 -p people=100:2000:log --samples 30 # 30 random points
chaox sweep epidemic.py -p infection=0.2:0.4:3 -p people=500 --metric infected --steps 200 --jobs 4
chaox sweep flu.py -p contact=0.5:4 -p recovery=0.1:1 --samples 60 --lowest "infected error"   # a search
```

- `-p NAME=LO:HI:N` sweeps a number or an integer over N values (`LO:HI:N:log` on a log scale), `-p NAME=A,B,C` over
  a list, and `-p NAME=VALUE` fixes it. In a random sweep (`--samples N`) a range needs no N; `--sample-seed S`
  draws the same points again (the report prints the seed it used).
- `--lowest NAME`, `--highest NAME` or `--near NAME=X` with `--samples N` makes it a
  [search](#searching-for-the-best-settings) of N tries, and the table lists the best first.
- `--seeds K` runs seeds 1 to K at each point, `--seeds 1,7,9` those seeds. `--metric NAME` (repeatable) picks the
  metrics, `--steps` and `--dt` apply to every run.
- Each run is a run of its own, in a child process, `--jobs N` at once (half the CPUs by default), stopped after
  its time limit: a minute, an hour with `--batch`, or `--time-limit SECONDS`. A sweep has at most 200 runs, like
  the `sweep` tool's, unless `--max-runs N` allows more.

It prints each point's mean ± standard deviation over its seeds, and writes `sweep.json`, `results.csv`,
`points.csv` and each run's recording (`runs/<n>-p<point>-s<seed>/`) to `./.chaox/sweeps/<time>-<name>/` (or
`--out DIR`), updated as each run ends, so `chaox compare` and `chaox view` can open any run. `--json` prints the
result as the `sweep` tool's `get_sweep` returns it. Ctrl-C stops the runs going and keeps what had ended; the
command exits 1 when no run had a result.

## API

| Route | |
|---|---|
| `POST /api/simulations/{id}/runs` | Start a quick or batch run (`kind`, `version`, `source`, `params`, `seed`, `steps`, `dt`, `recordEvery`; batch: `timeLimitSeconds`, `cpuMillicores`, `memoryMb`) |
| `GET /api/simulations/{id}/runs` | List a simulation's runs (each with `llm`, as below), filtered by `status`, `kind`, `origin` and `q` ([Run list filters](CONTRACTS.md#run-list-filters)) |
| `GET /api/runs/{runId}`, `POST /api/runs/{runId}/cancel`, `DELETE /api/runs/{runId}` | A run's status (with `llm`: its model calls and tokens); cancel; delete |
| `PATCH /api/runs/{runId}` | Name a run and keep a note on it (`name`, `note`; Members and up) |
| `GET /api/runs/{runId}/files/{path}` | A recording file |
| `GET /api/runs/{runId}/files/metrics.parquet` | The metrics as Parquet, made from `metrics.csv` |
| `POST /api/simulations/{id}/runs/upload` | Save a browser run's recording |
| `POST /api/simulations/{id}/check`, `POST /api/workspaces/{slug}/check` | A server check. The simulation route accepts `expectedRevision` and `expectedFiles` to detect a changed draft before dispatch |
| `GET /api/simulations/{id}/data`, `GET\|PUT\|DELETE /api/simulations/{id}/data/{name}` | A version's [data files](CONTRACTS.md#on-the-server-the-api): list (`?version=N`), download, upload (the raw body), delete |
| `POST /api/simulations/{id}/sweeps`, `POST /api/workspaces/{slug}/sweeps` | Start a sweep of a simulation, or of code that isn't saved (the spec, plus `source`) |
| `GET /api/sweeps/{id}`, `POST /api/sweeps/{id}/cancel`, `DELETE /api/sweeps/{id}` | A sweep's status and counts; cancel; delete |
| `GET /api/sweeps/{id}/results?format=csv\|json&aggregate=run\|point` | Its results |
| `GET /api/sweeps/{id}/inputs.zip` | [Private export](data-files.md#keeping-an-experiment-reproducible) of verified source and files, available to editors in an interactive session |

[CONTRACTS.md](CONTRACTS.md#runs-api) has the request and response shapes, and [Sweeps](CONTRACTS.md#sweeps-c15)
the spec's rules.
