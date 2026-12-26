---
title: Write a model in Python
description: "One Python file, explained line by line, then run in the browser, on a server and on your own machine with the chaox command."
---

This page writes one simulation from an empty file. For a first look without writing anything, start with
[Getting started](getting-started.md).

The same file runs in three places:

| Where | How | Good for |
|---|---|---|
| Your browser | The web app runs it in a sandboxed player page (Python compiled to WebAssembly, with Pyodide) | Playing with it live: sliders, pause, step, reset |
| A Chaox server | **Run on server** in the web app: a check, a quick run or a batch run | Long or heavy runs, runs to keep and share |
| Your own machine | `pip install chaox`, then `chaox run sim.py` | Scripts, notebooks, CI, coding agents |

Every run is a reproducible record: the code, its parameter values, the seed and the versions of Python and the
packages, plus a recording that the player replays anywhere. The same code, parameters, seed and versions on the
same platform give the same results.

Chaox is for complex systems: agent-based models, networks and contagion, queues and other discrete-event
processes, system dynamics and ODEs, cellular automata and fields, markets and ecosystems.

## A first simulation

People wander a square and pass an infection to the people near them, who recover after a while. Save it as
`epidemic.py`:

```python
"""Epidemic among walkers

People wander a square; an infected person infects the susceptible people within reach, and recovers after a
while. The curve of infections rises, peaks and falls as people recover.
"""

import numpy as np

import chaox as cx

params = cx.params(
    people=cx.integer(300, min=10, max=3000, help="Number of people"),
    reach=cx.number(2.0, min=0.5, max=10.0, help="How close is close enough to infect", unit="m"),
    infection=cx.number(0.3, min=0.0, max=1.0, help="Chance per contact per day", unit="1/day"),
    recovery_days=cx.number(7.0, min=1.0, max=30.0, help="Days until recovered", unit="days"),
)
cx.settings(steps=400, dt=0.25)  # a quarter of a day per step

SIZE = 50.0
SUSCEPTIBLE, INFECTED, RECOVERED = 0, 1, 2
STATES = {"Susceptible": "#4c78a8", "Infected": "#e45756", "Recovered": "#54a24b"}


def setup(sim):
    p = sim.params
    sim.pos = sim.rng.uniform(0, SIZE, (p.people, 2))
    sim.state = np.full(p.people, SUSCEPTIBLE)
    sim.state[:3] = INFECTED
    sim.sick_for = np.zeros(p.people)
    show(sim)


def step(sim, dt):
    p = sim.params
    sim.pos = (sim.pos + sim.rng.normal(0, 1.0, sim.pos.shape) * np.sqrt(dt)) % SIZE

    infected = sim.state == INFECTED
    dist = np.linalg.norm(sim.pos[:, None, :] - sim.pos[None, infected, :], axis=-1)
    contacts = (dist < p.reach).sum(axis=1)  # infected people within reach of each person
    p_catch = 1 - np.exp(-p.infection * contacts * dt)
    catches = (sim.state == SUSCEPTIBLE) & (sim.rng.random(p.people) < p_catch)

    sim.sick_for[infected] += dt
    sim.state[infected & (sim.sick_for >= p.recovery_days)] = RECOVERED
    sim.state[catches] = INFECTED
    show(sim)


def show(sim):
    cx.points("people", sim.pos, color=sim.state, states=STATES, size=4, bounds=(0, 0, SIZE, SIZE))
    for name, code in (("susceptible", SUSCEPTIBLE), ("infected", INFECTED), ("recovered", RECOVERED)):
        cx.metric(name, int((sim.state == code).sum()), group="people")


def done(sim):
    return not (sim.state == INFECTED).any()


def summary(sim):
    return {"ever_infected": int((sim.state != SUSCEPTIBLE).sum()), "days": sim.t}
```

What each part does:

- **`cx.params`** declares the parameters. They become sliders in the player, fields in the run forms and
  options on the command line. Their values must be literals, because Chaox reads them without running the file.
- **`cx.settings`** sets the default number of steps and the time step `dt`; a run can override both.
- **`setup(sim)`** runs once. `sim` holds your state (`sim.pos`, `sim.state`), and Chaox keeps `sim.params`,
  `sim.rng` (a seeded numpy generator: draw every random number from it), `sim.t` and `sim.step` on it.
- **`step(sim, dt)`** runs every step, here as plain numpy over every person at once.
- **`show(sim)`** emits the channels: a `points` scatter of the people, coloured by state with a key that
  names the colours (`states`), and three metrics that share one chart (`group`).
- **`done(sim)`** (optional) stops the run early, here once nobody is infected; **`summary(sim)`** (optional)
  returns the numbers a run reports at the end.

[Writing simulations](simulations.md) is the whole API on one page, and [Channels](channels.md) shows every
channel.

## Run it in the browser

1. Sign in, open **Simulations** in your workspace and choose **New simulation** (**New** on phones).
2. Choose **Python file** and open `epidemic.py`. **Example** starts from one of the simulations in
   [Examples](examples.md) instead, **GitHub link** gets [a file from GitHub](github.md), and **Describe it** has Chaox AI
   write one, where your plan has it.
3. Press **Run** (Ctrl+Enter, or ⌘↵ on a Mac).

**Play view** hides the code: the picture gets the whole window, with the parameters and charts beside it. **Show code**
brings the code back, and the run goes on. On a phone, use **Code** to edit the simulation. **Run settings** in the
**Player** tab changes the number of steps, the time step or the random seed for the next run.

While you type, the editor suggests what fits: Chaox's functions after `cx.`, the values on `sim`, your parameters and a
call's arguments, each with a short explanation. Point at a function to read what it does, and press Ctrl+Space for
suggestions anywhere. **Functions and packages** below the code lists all of them.

The player shows the scatter, the chart and the log as the simulation runs, and a parameters form built from
`cx.params`: change a value and the run starts again from `setup` with it, or goes on with it when the parameter is
[live](runs.md#changing-things-while-a-simulation-runs). Pause, step, reset and change the speed
with the controls. If the code fails, the editor marks the line and the player shows the error with its traceback.

The first run in a session loads Python and the packages the file imports, which takes a few seconds (scipy and
networkx take longer than numpy); the browser keeps them for later runs. The code runs in a sandboxed frame with no
access to your account or the network, so opening someone else's public simulation is safe.

**Save** updates the workspace draft. **Publish** locks a version and starts a new draft.
Visitors can see a version and its files only when it is published and the simulation is public.
Signed-in readers can **Fork** a public version into a workspace where they can create simulations.
The copy starts private.

Browser runs disappear unless you choose **Save run**. This uploads a recording for your workspace.
Members can replay it without running the code again. See [sharing a replay](runs.md#sharing-a-replay)
for the server runs you can show publicly.

## Run it on a server

When the server has server runs turned on, the editor has two more buttons:

- **Check** loads the code on the server, runs `setup` and one step, and reports problems with their lines, the
  parameters, the channels it saw and how long a step takes.
- **Run on server** starts a **Quick run** (up to a minute; the editor waits for it) or a **Batch run…** with
  the steps, `dt`, seed, parameter values, time limit, CPU and memory you choose. Both run the code in the editor,
  saved or not.

Server runs are listed under **Runs** with their status, summary and resources, and each one can be replayed,
exported (a video, a GIF, its metrics as CSV or Parquet, or the whole recording), linked to, canceled or deleted.
They are metered as server run CPU time. See [Runs](runs.md).

## Run it on your own machine

```bash
pip install chaox                          # Python 3.11 or later; depends on numpy only
chaox check epidemic.py                    # load, setup and one step: errors with line numbers
chaox run epidemic.py -p people=500 --seed 1
```

`chaox check` prints what it found:

```text
ok
params: people (integer, 300), reach (number, 2), infection (number, 0.3), recovery_days (number, 7)
settings: steps=400, dt=0.25
channels: people (points), susceptible (metric), infected (metric), recovered (metric)
setup 0.0017 s, one step 0.0019 s
summary: ever_infected=3, days=0.25
```

`chaox run` prints the status, the summary and each metric's last value, and writes the recording to
`./.chaox/runs/<time>-epidemic/` (or `--out DIR`): `run.json`, `metrics.csv`, `logs.jsonl`, the frames and the
source. `--steps`, `--dt` and `--seed` override the settings, `-p NAME=VALUE` sets a parameter, and `--json`
prints `run.json`. Install the other packages your simulation imports (`pip install scipy networkx simpy mesa
pandas`); Chaox servers and the browser have all of them.

The same from Python:

```python
from pathlib import Path

import chaox as cx

result = cx.run(Path("epidemic.py").read_text(), params={"people": 500}, seed=1)
print(result.status, result.summary)        # completed {'ever_infected': 447, 'days': 83.5}
steps, t, infected = result.series("infected")
result.write("runs/epidemic")               # the recording
```

`metrics.csv` has one row per metric per step (`step,t,name,value`), so pandas reads it directly:
`pd.read_csv("runs/epidemic/metrics.csv").pivot(index="t", columns="name", values="value")`.

While you write it, `chaox view --watch epidemic.py` runs the file and shows the run in your browser, then runs it
again each time you save: the page follows the newest run. Then sweep a parameter to see what it changes, and
compare two runs:

```bash
chaox view --watch epidemic.py                             # a run on each save, replayed in your browser
chaox sweep epidemic.py -p infection=0.1:0.5:5 --seeds 3   # a table: the summary and metrics at each value
chaox run epidemic.py -p people=500 --seed 2 --out runs/second
chaox compare runs/epidemic runs/second --metric infected  # uses the first recording saved above
```

`chaox guide` prints the API guide, which is also the text to give a coding agent that writes simulations for you.

### The chaox command

| Command | What it does |
|---|---|
| `chaox check SIM.py` | Loads the file and runs `setup` and one step: errors with line numbers |
| `chaox run SIM.py` | Runs it and writes the recording ([Runs](runs.md#recordings)) |
| `chaox sweep SIM.py -p NAME=VALUES` | Runs it over a grid or a random sample of values, or searches for the best ones, with seeds ([Sweeps](runs.md#sweeps-on-your-machine)) |
| `chaox compare RUN_DIR RUN_DIR` | Compares 2 to 6 recordings ([Comparing runs](runs.md#comparing-runs)) |
| `chaox view DIR` | Replays recordings in your browser ([Watching runs](runs.md#watching-runs-on-your-machine)) |
| `chaox view --watch SIM.py` | Runs it on each save, and the page follows ([Running a file on each save](runs.md#running-a-file-on-each-save)) |
| `chaox push SIM.py`, `chaox pull ID` | Saves it (with its data files) to a Chaox server, and back ([Push and pull](agents.md#push-and-pull-from-the-command-line)) |
| `chaox params SIM.py` | The parameters and settings, read without running |
| `chaox guide`, `chaox version` | The API guide; the version |
| `chaox mcp` | The MCP server for agents ([The local server](agents.md#the-local-server)) |

Every command takes `--help`. Exit codes: 0 it worked, 1 the simulation failed (or no run of a sweep had a
result, or the server refused), 2 a usage or parameter error (nothing ran), 130 interrupted.
