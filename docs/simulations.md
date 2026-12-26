---
title: "Writing simulations"
description: "The chaox Python API: the shape of a simulation file, parameters, settings, the sim object, channels, patterns and rules."
---

This page is the guide to the `chaox` API, the same text `chaox guide` prints. [Channels](channels.md) shows what each channel looks like and how it is recorded, [Patterns](patterns.md) walks through the common kinds of model, and [Examples](examples.md) has complete simulations.

A Chaox simulation is one ordinary Python file. It declares its parameters, sets up its state once in `setup(sim)`, advances it
in `step(sim, dt)`, and shows what happens through **channels**: metrics, points, networks, grids, shapes, bars, values and
logs. numpy, scipy, pandas, networkx, SimPy and Mesa are available.

## The shape of a file

```python
"""Random walkers

Walkers take Gaussian steps on a square that wraps around; the spread grows like sqrt(t).
"""

import numpy as np

import chaox as cx

params = cx.params(
    n=cx.integer(300, min=10, max=5000, help="Number of walkers"),
    step_size=cx.number(1.0, min=0.1, max=5.0, help="Typical step length", unit="m"),
)
cx.settings(steps=500, dt=0.1)

SIZE = 100.0  # constants and helper functions live at the top level too


def setup(sim):  # once, before the first step
    sim.pos = sim.rng.uniform(0, SIZE, (sim.params.n, 2))
    sim.start = sim.pos.copy()
    show(sim)


def step(sim, dt):  # every step
    sim.pos = (sim.pos + sim.rng.normal(0, sim.params.step_size * np.sqrt(dt), sim.pos.shape)) % SIZE
    show(sim)


def show(sim):  # one place that emits the channels, called from setup and step
    cx.points("walkers", sim.pos, bounds=(0, 0, SIZE, SIZE), size=3)
    cx.metric("mean x", sim.pos[:, 0].mean())


def done(sim):  # optional: return True to stop early
    return False


def summary(sim):  # optional: the numbers to report at the end (a dict of JSON-able values)
    return {"mean_x": float(sim.pos[:, 0].mean())}
```

- Start with a docstring: a short title line, a blank line, then what the model is and shows.
- `setup` and `step` are required; `done` and `summary` are optional. Without `summary`, the result is each metric's last value.
- The top level only declares things: imports, `cx.params`, `cx.settings`, constants, functions and classes, and reading data
  files with `cx.data`. Do the work in `setup` and `step`.

## Parameters

```python
params = cx.params(
    n=cx.integer(200, min=10, max=5000, step=10, help="Number of agents"),
    rate=cx.number(0.3, min=0.0, max=1.0, help="Infection rate", unit="1/day"),
    wrap=cx.boolean(True, help="Wrap around the edges"),
    layout=cx.choice("random", ["random", "grid", "ring"]),
    speed=2.0,  # a plain float is a number; an int is an integer; True/False is a boolean
)
```

- Parameters become sliders, run options, sweep axes and an agent's input schema. Give each a `help` text and sensible
  `min`/`max`.
- Every value must be a **literal** (`200`, `0.3`, `"grid"`), because Chaox reads them without running the file.
  `n=cx.integer(N * 2)` or `n=SIZE` is an error.
- Read values as `sim.params.n` (or `params.n`). They're read-only; keep changing values on `sim`.
- `cx.integer` values are Python ints, `cx.number` values are floats.
- `live=True`, as in `cx.number(0.3, min=0.0, max=1.0, live=True)`, lets people change a parameter while a run goes on: from the
  next step `sim.params` has the new value. Use it for what `step` reads, not for what only `setup` does (such as the number of
  agents), where a change starts the run again. The recording keeps the changes, so a replay is exact.

## Settings

`cx.settings(steps=600, dt=0.1)` sets the defaults (200 steps, `dt` 1.0 when not given); a run can override both. Choose `dt` in
the model's own time unit (seconds, days, minutes) and say which in the docstring or the metric units. `record_every=K` records
the spatial channels every K steps in long runs (metrics are always recorded every step).

## The sim object

`sim` holds your state: set anything on it in `setup` (`sim.pos = ...`, `sim.graph = ...`, `sim.model = MyMesaModel(...)`) and
use it in `step`. Chaox maintains these read-only attributes:

| Attribute | Meaning |
|---|---|
| `sim.params` | this run's parameter values |
| `sim.rng` | a seeded `numpy.random.Generator`: use it for **all** randomness |
| `sim.seed` | the run's seed (an int), for seeding other libraries |
| `sim.t` | time at the start of the current step (0.0 in setup) |
| `sim.dt` | the step's dt (also passed to `step`) |
| `sim.step` | completed steps so far (0 in setup and in the first step) |
| `sim.steps` | the number of steps planned for this run (None in an open-ended live run) |

During `step`, the state you compute is the state at `sim.t + dt`. Assigning to these names (`sim.step = 3`) is an error; use
your own (`sim.round = 3`).

## Channels

Call channels from `setup` or `step` (a `show(sim)` helper called from both is a good habit). The channels emitted in one step
make that step's frame. Pass numpy arrays or lists; numpy scalars are fine everywhere.

**`cx.metric(name, value, group=None, unit=None)`**: one number per step, drawn as a line over time. Metrics with the same
`group` share a chart. A second call with the same name in one step replaces the first; NaN and infinity are recorded as
missing.

```python
cx.metric("infected", n_infected, group="SIR")
cx.metric("mean wait", wait, unit="min")
```

**`cx.measured(name, t, values)`**, in `setup`: real numbers for a metric, drawn as dots over its line. The run's result gets
`"infected error"`, how far the line is from the dots (the root mean square of the differences): lower is a better fit.

```python
cases = pd.read_csv(cx.data("cases.csv"))
cx.measured("infected", cases["day"], cases["cases"])
```

`t` is in the run's time: what `step` emits is at `sim.t + dt`, so emit the metric in `setup` too for a value at 0. Between two
values the line is straight. What was measured before the metric's first value or after the run's end isn't compared, and the
log says so. A run that `done` ends early keeps its last value until its planned end.

**`cx.points(name, xy, color=, size=, label=, bounds=, trail=0, palette="viridis", vmin=, vmax=, states=, ids=, heading=, sight=, wrap=False, glyph=, layer_on=, x_label=, y_label=)`**
draws a 2D scatter of many items. `xy` is an `(n, 2)` array (or one `(x, y)` pair).

```python
cx.points("flock", pos, color=speed, palette="turbo", vmin=0, vmax=2, bounds=(0, 0, 100, 100), trail=5)
cx.points("ball", [x, y], color="tomato", size=8, trail=60)
cx.points("field", xy, color=kind, states={"Sheep": "#e8e8e8", "Wolf": "#e45756"}, size=np.where(kind == 1, 6, 3))
```

- `color`: one CSS color for all, one CSS color per item, one number, or one number per item mapped through `palette` (viridis,
  magma, inferno, plasma, cividis, turbo, gray, coolwarm, bearing), scaled by `vmin`/`vmax` or else by the data. For thousands
  of items, prefer numbers to per-item color names.
- `states={"Healthy": "#4c78a8", "Sick": "#e45756"}` (1 to 32 names with `#RRGGBB` colors) when colors mean something: `color`
  is then each item's state as a whole number counted from 0, and a key under the picture names the colors.
- `size`: a radius in pixels, or one per item. `label`: one text per item (or one for all).
- `bounds=(xmin, ymin, xmax, ymax)` fixes the view; y points up. Give bounds whenever the space is known.
- `trail=k` connects the last k samples (0 to 1000). Supply `ids=` with one unique signed 32-bit integer per point when items
  move between rows. Without IDs, keep the rows in a fixed order. Gaps in ID history break trails.
- `heading=` draws arrows from radians counterclockwise from +x (one value or one per point). To color by heading, use
  `color=angles, palette="bearing", vmin=-np.pi, vmax=np.pi`.
- `sight=r` counts neighbors at a positive distance below r in recorded coordinates. With `wrap=True`, the player measures
  across periodic edges using explicit bounds. Use `glyph="person"` or `glyph="station"` for undirected items. Very large sets
  use dots for speed.
- `layer_on="name"` draws points or shapes over an earlier channel, in its bounds: points, a grid or a network with `bounds=`,
  or shapes. That channel can't lie on another one.
- `x_label=` or `y_label=` make a scatter plot of two quantities, with axes and a scale for each:
  `cx.points("people", np.column_stack([age, income]), x_label="age", y_label="income")`.

**`cx.network(name, graph, pos=, color=, size=, labels=, bounds=, palette=, vmin=, vmax=, states=)`**: a graph. Pass a networkx
graph, or `edges=` (an `(m, 2)` array of node indices) and `nodes=` (the count). Per-node `color` and `size` follow
`graph.nodes` order, and `states` names the colors as in `cx.points`. The player lays the graph out unless `pos` is given: an
`(n, 2)` array or a `{node: (x, y)}` dict, as from `nx.spring_layout`.

```python
cx.network("contacts", sim.graph, pos=sim.layout, color=sim.state, states=STATES, size=4)
cx.network("arms", edges=[(0, 1), (1, 2)], nodes=3, pos=points, color="#888888")
```

**`cx.grid(name, values, bounds=, vmin=, vmax=, palette="viridis", states=)`** draws a 2D array: `values[row, col]`, with row 0
at the bottom, so index as `values[y, x]`. `states` names whole numbers as in `cx.points`.

```python
cx.grid("temperature", T, vmin=0, vmax=100, palette="magma")
```

**`cx.shapes(name, shapes, color=, width=, fill=True, label=, bounds=, layer_on=, palette="viridis", vmin=, vmax=, states=)`**
draws lines, areas and maps in the picture's coordinates. `shapes` is a list of these, or the content of a GeoJSON file, whose
features are the shapes:

```python
cx.shapes("plan", [{"line": [(0, 0), (10, 0), (10, 8)]}, {"rect": (x, y, width, height)}, {"circle": (x, y, radius)}])
cx.shapes("wind", [{"arrow": [(x, y), (x + u, y + v)]} for x, y, u, v in wind], layer_on="plan", color="#38bdf8")
AREAS = json.loads(cx.data("districts.geojson").read_text())   # at the top level
cx.shapes("cases", AREAS, color=sim.cases_per_1000, label=[f["properties"]["name"] for f in AREAS["features"]], vmin=0, vmax=50)
cx.points("people", pos, layer_on="cases")
```

- `{"polygon": points}` is the fifth kind of shape. `color`, `palette` and `states` work as in `cx.points`, one per shape;
  without a color shapes are gray, as a background. `width` is in pixels. `fill=False` draws only the outline of areas.
- GeoJSON: `Polygon`, `MultiPolygon`, `LineString` and `MultiLineString`; draw places with `cx.points`. Coordinates are used as
  they are, x (longitude) first. Colors follow the order of the features.
- Without `bounds` the view fits the shapes as first drawn. Draw what never changes once, in `setup`.

**`cx.bars(name, values, labels=, edges=, color=, vmin=, vmax=, x_label=, y_label=)`** draws one bar per number. `values` is a
list, or a dict of names and numbers. Name the bars with `labels=`, or give `edges=` (one more than there are bars) when each
covers a range; otherwise they are numbered from 0. `color` is one CSS color, or one per bar.

**`cx.histogram(name, values, bins=20, range=, color=, vmax=, x_label=, y_label=)`** counts how often values occur, as bars.
Pass the values themselves, one per item.

```python
cx.bars("votes", {"Red": red, "Blue": blue}, color=["#e45756", "#4c78a8"], y_label="people")
cx.histogram("wealth", sim.wealth, x_label="coins", y_label="people")
cx.histogram("speed", speed, bins=30, range=(0, 5))
```

- A histogram has about `bins` bars, with round edges that fit every value shown so far. `range=(low, high)` fixes them, with
  exactly `bins` bars. `bins` can also be the edges themselves, e.g. `[0, 18, 65, 100]`.
- The value axis starts at 0 and fits the bars of each frame. `vmax=` fixes its top, to compare heights over a whole run.

**`cx.value(name, obj)`**: any JSON-like value (numbers, text, lists, dicts) shown as a card or a table: a dict is a card, a
list of dicts with the same keys is a table.

```python
cx.value("status", {"phase": "outbreak", "day": day, "hospital beds free": beds})
cx.value("agents", [{"name": a.name, "wealth": a.wealth} for a in sim.agents[:20]])
```

**`cx.log(message, level="info")`** (`debug`, `info`, `warn`, `error`): a line in the run's log, for events ("bounce 3 at t =
4.2 s"). `print()` works too and is logged at level `info`.

Rules for channels:
- Every channel has its own name, whatever its kind: a grid `"grass"` and a metric `"grass"` can't both exist. Call the number
  `"grass left"`.
- Points, networks, grids, shapes, bars and values stay on screen until emitted again; emit them when they change.
- In `summary()` only `cx.log()` and `print()` work. A summary past 64 KB of JSON is left out, with a warning.
- Sizes, colors and `vmin`/`vmax` must be finite numbers (a NaN size is an error).
- Limits per frame: 250,000 points, 100,000 nodes, 500,000 edges, 4,000,000 grid cells, 20,000 shapes with 250,000 points,
  1,000 bars, 100 KB per value, 200,000 characters of labels and per-item color names, 64 MB in all. Per run: 64 channels,
  5 million metric values, 5,000 measured values, 10,000 log lines (2,000 characters each). Long runs record fewer frames;
  metrics are always complete.

## Data files

A simulation can read data files of its own: CSV or TSV tables, JSON or GeoJSON, text, and NumPy `.npy`/`.npz` arrays. In Chaox
they are the simulation's files, kept with each version like its code (agents add them with `put_data_file`); with
`chaox run sim.py`, they are the files in the `data/` directory next to `sim.py` (or `--data DIR`). `cx.data(name)` returns a
file's path, which pandas, numpy and `open()` take:

```python
cities = pd.read_csv(cx.data("cities.csv"))   # at the top level: read once, when the file loads

def setup(sim):
    sim.population = cities["population"].to_numpy(dtype=float)
    sim.distance = np.load(cx.data("distances.npy"))
    sim.regions = json.loads(cx.data("regions.geojson").read_text())
```

- A name that isn't there raises `FileNotFoundError`, which lists the files there are; `cx.data_files()` gives the names. Names
  are flat and case-sensitive: letters, digits, `.`, `_` and `-` (`cities.csv`).
- Write the name as a literal, `cx.data("cities.csv")`: a check then warns when the simulation lacks the file.
- Read each file once, at the top level or in `setup`, never in `step`. The files are read-only.
- The same files, code, parameters and seed give the same run; the recording lists each file it had, with its size and sha256
  (not the file itself).
- A server takes 20 files of up to 25 MB each, 100 MB in all, unless it is configured otherwise. Excel and Parquet need packages
  Chaox doesn't have: save the table as CSV.

## Patterns

**Many agents: vectorise with numpy.** Keep one array per attribute, update all agents at once, and use boolean masks for births
and deaths. A Python loop over thousands of agents every step is slow.

```python
offset = sim.pos[None, :, :] - sim.pos[:, None, :]           # (n, n, 2): from each agent to every other
dist = np.hypot(offset[..., 0], offset[..., 1])
near = (dist > 0) & (dist < sim.params.radius)
alive = sim.energy > 0                                       # deaths: keep the rows that live
sim.pos, sim.energy = sim.pos[alive], sim.energy[alive]
sim.pos = np.vstack([sim.pos, newborns])                     # births: append rows
```

All-pairs distances are fine up to about a thousand agents; beyond that use `scipy.spatial.cKDTree`
(`tree.query_pairs(radius, output_type="ndarray")`).

**Networks (networkx).** Build the graph once, keep node state in a numpy array, and count neighbours over the edge list:

```python
def setup(sim):
    sim.graph = nx.watts_strogatz_graph(sim.params.n, 6, 0.05, seed=sim.seed)
    sim.edges = np.array(sim.graph.edges)
    sim.layout = nx.spring_layout(sim.graph, seed=sim.seed)
    sim.state = np.zeros(sim.params.n, dtype=int)

def infected_neighbours(sim):
    infected = (sim.state == INFECTED).astype(float)
    a, b = sim.edges[:, 0], sim.edges[:, 1]
    n = len(sim.state)
    return np.bincount(a, weights=infected[b], minlength=n) + np.bincount(b, weights=infected[a], minlength=n)
```

**Discrete events (SimPy).** Create the environment in `setup`, draw times from `sim.rng`, and advance the event clock by one
step in `step`:

```python
def customer(env, sim):
    with sim.desks.request() as turn:
        yield turn
        yield env.timeout(sim.rng.exponential(sim.params.service_time))

def arrivals(env, sim):
    while True:
        yield env.timeout(sim.rng.exponential(1 / sim.params.arrival_rate))
        env.process(customer(env, sim))

def setup(sim):
    sim.env = simpy.Environment()
    sim.desks = simpy.Resource(sim.env, capacity=sim.params.tellers)
    sim.env.process(arrivals(sim.env, sim))

def step(sim, dt):
    sim.env.run(until=sim.t + dt)
    cx.metric("waiting", len(sim.desks.queue))
```

**Mesa models.** Write the model as usual (Mesa 3: `mesa.Model`, `mesa.discrete_space` grids and `CellAgent`s), seed it from the
run, and step it once per Chaox step:

```python
class WealthModel(mesa.Model):
    def __init__(self, n, width, height, seed):
        super().__init__(rng=seed)
        self.grid = OrthogonalMooreGrid((width, height), torus=True, random=self.random)
        MoneyAgent.create_agents(self, n, self.random.choices(self.grid.all_cells.cells, k=n))

    def step(self):
        self.agents.shuffle_do("step")

def setup(sim):
    sim.model = WealthModel(sim.params.n, 20, 20, seed=sim.seed)

def step(sim, dt):
    sim.model.step()
    wealth = np.array([a.wealth for a in sim.model.agents])
    cx.metric("gini", gini(wealth))
```

**ODEs and system dynamics (scipy).** Integrate from `sim.t` to `sim.t + dt` each step:

```python
from scipy.integrate import solve_ivp

def step(sim, dt):
    p = sim.params
    sol = solve_ivp(rates, (sim.t, sim.t + dt), sim.y, args=(p.alpha, p.beta), rtol=1e-8)
    sim.y = sol.y[:, -1]
    cx.metric("prey", sim.y[0], group="population")
```

For simple models, `sim.x += dx_dt * dt` with a small `dt` is fine too.

**Cellular automata and fields.** Keep the grid in a numpy array and update it all at once; count neighbours with slices (or
`np.roll` for a grid that wraps around):

```python
alive = sim.cells == 1
neighbours = sum(np.roll(np.roll(alive, dy, 0), dx, 1) for dy in (-1, 0, 1) for dx in (-1, 0, 1)) - alive
sim.cells = (neighbours == 3) | (alive & (neighbours == 2))
cx.grid("life", sim.cells, vmin=0, vmax=1, palette="gray")
```

**Agents that decide with a language model (`cx.llm`).**
`cx.llm(prompt, system=None, schema=None, max_tokens=512, temperature=None, model=None)` asks the run's model and returns its
text; with `schema` (a JSON schema: `type`, `properties`, `required`, `enum`, `items`, bounds) it returns the parsed value,
checked against the schema, retrying once when the answer doesn't fit. With an object schema whose objects list their
properties, the model is also asked to answer in that shape where the provider supports it (structured output). A model that
takes no `temperature` answers without it.
`cx.llm_batch(prompts, ...)` asks many prompts at once and returns the answers in order. Ask every agent in one batch per step,
not one call per agent:

```python
DECISION = {"type": "object", "properties": {"action": {"enum": ["cooperate", "defect"]},
            "reason": {"type": "string", "maxLength": 100}}, "required": ["action", "reason"]}

def step(sim, dt):
    ask = [i for i in range(sim.params.n) if sim.changed[i]]   # unchanged situations keep their answer
    prompts = [describe(sim, i) for i in ask]
    try:
        answers = cx.llm_batch(prompts, system=PERSONA, schema=DECISION, max_tokens=120)
    except cx.LLMError as error:                                 # error.code: cap, refused, timeout, ...
        cx.log(f"no decisions this step: {error}", level="warn")
        return
    for i, answer in zip(ask, answers):
        sim.action[i] = answer["action"]
    cx.metric("model calls", len(ask))
```

- Calls cost tokens (metered as `ai_tokens` on a server) and time: keep agents few (tens, not thousands), prompts short,
  `max_tokens` small, and call only when an agent's situation changed (a cache keyed by what the prompt says works too). Leave
  the arithmetic of the model to numpy.
- `model=` picks another model for a call or batch: on a server one it offers (Chaox AI's Model menu lists them; some count more
  usage per token; others raise `cx.LLMError` code `invalid`), locally any of your provider's. A `cx.choice` parameter lets
  people pick it: `cx.llm(prompt, model=sim.params.model)`.
- Where it runs: server runs, when the server and the workspace have AI (a run has caps on calls and tokens); `chaox run` on
  your machine with `CHAOX_LLM_PROVIDER` (`openai`, `anthropic` or `gemini`), `CHAOX_LLM_MODEL` and the provider's key. Not in
  the browser: there it raises `cx.LLMError` ("cx.llm needs a server run"). A check never calls the model; it gets placeholders
  (`""`, or the simplest value the schema allows).
- Model answers aren't deterministic, so every call is recorded in the run's `llm.jsonl`:
  `chaox run sim.py --llm-replay RUN_DIR` (or `cx.run(..., llm_replay=dir)`) answers with the recorded calls and repeats the run
  exactly, as long as it asks the same prompts in the same order (same code, parameters, seed and steps); a prompt that differs
  from the recording's raises `cx.LLMError`.

## Rules

- **Packages:** numpy, scipy, pandas, networkx, simpy, mesa and the Python standard library. Nothing else can be installed.
  There's no matplotlib: show things through channels.
- **Determinism:** the same code, parameters and seed must give the same run. Draw every random number from `sim.rng`; seed
  other libraries from `sim.seed` (`nx.spring_layout(G, seed=sim.seed)`, `mesa.Model(rng=sim.seed)`). `random` and `np.random`
  are seeded too, but prefer `sim.rng`. Don't depend on the clock (`time.time()`) or on `id()`. Iterate over sorted sets
  (`for x in sorted(s)`): the order of a set of strings or objects changes from run to run and between hosts. Runs on one platform
  repeat bit for bit. Between the browser and a server, arithmetic still matches exactly, but `sin`, `exp`, `log`, powers and
  matrix products may differ in the last digit, and a chaotic model amplifies that over a long run.
- **No outside world:** no network access, no files except the simulation's data files (`cx.data`), no threads or subprocesses,
  no `input()`. A language model is reached only through `cx.llm`.
- **Speed:** a step should take well under 100 ms for a live run to feel smooth. Vectorise.
- **One step is one time step.** Don't loop over the whole run inside `step`; make the run longer instead.

## Common mistakes

- Computed or non-literal parameter values: `cx.params(n=N)` → write `cx.params(n=200)`.
- Emitting channels at the top level of the file; call them from `setup` or `step`.
- Assigning a reserved attribute (`sim.t = ...`, `sim.step = ...`, `sim.rng = ...`).
- Using one name for two kinds of channel, e.g. `cx.points("agents", ...)` and `cx.value("agents", ...)`.
- `cx.points` with a flat list `[x1, y1, x2, y2]`: pass an `(n, 2)` array, e.g. `np.column_stack([xs, ys])`.
- A per-item list (colors, sizes, labels) whose length differs from the number of items.
- `summary()` that forgets to `return` its dict.
- Unseeded randomness (`np.random.default_rng()`, `random.Random()`) or a library seeded with a constant.
- A grid indexed as `values[x, y]`: rows are y, so use `values[y, x]`.

## Checking and running

```bash
chaox check sim.py                      # loads it, runs setup and one step: errors with line numbers
chaox run sim.py -p n=500 --steps 1000 --seed 1
chaox run sim.py --change 120:rate=0.05     # a live parameter gets a new value at step 120
```

A check reports problems (with the line and a traceback of your code), the parameters, the channels it saw, the time a step
takes, and warnings, such as a step that emits nothing. A run reports its status (`completed`, `time_limit` or `failed`), the
summary, every metric and the log, and saves a recording the player replays. Read the metrics to see whether the model *behaves*
(populations stay non-negative, energy is conserved, the queue is stable), not just whether it runs.
