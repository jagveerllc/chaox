---
title: Channels
description: "What a simulation shows and records: metrics, points, networks, grids, shapes and maps, bars, values and the log, with colours, palettes and limits."
---

Channels are how a simulation shows what it does. Call them from `setup`, `step` or `done`; the channels one step
emits make that step's **frame**, which the player draws and a run records. Each call takes a name, which is also
the panel's title.

| Call | Shows | Recorded in |
|---|---|---|
| `cx.metric(name, value, group=, unit=)` | A line over time; metrics with the same `group` share a chart | `metrics.csv`, every step |
| `cx.measured(name, t, values)` | Real numbers for a metric, as dots over its line | `run.json` |
| `cx.points(name, xy, color=, size=, label=, bounds=, trail=, palette=, vmin=, vmax=, x_label=, y_label=)` | Many items where they are, with optional fading trails, or a scatter plot | the frames |
| `cx.network(name, graph, edges=, nodes=, pos=, color=, size=, labels=, bounds=, palette=, vmin=, vmax=)` | A graph; takes a networkx graph as it is | the frames |
| `cx.grid(name, values, bounds=, vmin=, vmax=, palette=)` | A heatmap of a 2D array | the frames |
| `cx.shapes(name, shapes, color=, width=, fill=, label=, bounds=, palette=, vmin=, vmax=)` | Lines, arrows and areas, or a map from a GeoJSON file | the frames |
| `cx.bars(name, values, labels=, edges=, color=, vmin=, vmax=, x_label=, y_label=)` | One bar per number, with names or over ranges of numbers | the frames |
| `cx.histogram(name, values, bins=, range=, color=, vmax=, x_label=, y_label=)` | How often values occur, as bars | the frames |
| `cx.value(name, obj)` | Any JSON-like value: a number, a card, a table | the frames |
| `cx.log(message, level="info")` | A line in the log (`print()` works too) | `logs.jsonl` |

The player lays out the panels in the order the channels first appear: pictures (points, networks, grids, shapes) first,
then charts (metrics and bars), cards and the log.

## How frames work

- **Metrics append.** Each step adds one value per metric; a second call with the same name in the same step
  replaces the first. A metric that isn't emitted in a step has no row for that step.
- **Pictures and values persist.** Points, networks, grids, shapes, bars and values stay as they are until they are emitted
  again, so emit them when they change. A layout drawn once in `setup` stays on screen.
- **A name keeps its kind.** `"agents"` can't be points in one place and a value in another; that is an error.
- **Arrays in, float32 out.** Pass numpy arrays or lists; numpy scalars are fine everywhere. Spatial data is sent
  and recorded as little-endian float32 (int32 for edges).
- **`summary()` can only log.** No frame follows it, so only `cx.log()` and `print()` work there.

A `show(sim)` helper called from both `setup` and `step` keeps the first frame and the rest consistent:

```python
def setup(sim):
    sim.pos = sim.rng.uniform(0, 100, (500, 2))
    show(sim)


def step(sim, dt):
    sim.pos = (sim.pos + sim.rng.normal(0, 1, sim.pos.shape)) % 100
    show(sim)


def show(sim):
    cx.points("walkers", sim.pos, bounds=(0, 0, 100, 100), size=3)
    cx.metric("mean x", sim.pos[:, 0].mean())
```

## Metrics

```python
cx.metric("infected", n_infected, group="SIR")       # shares a chart with every other "SIR" metric
cx.metric("susceptible", n_susceptible, group="SIR")
cx.metric("mean wait", wait, unit="min")             # its own chart, with a unit
cx.metric("ratio", a / b if b else None)             # None, NaN and infinity are recorded as missing
```

The chart's x axis is the run's time `t`. Every metric value of a run is kept (up to 5 million), even when the
pictures are recorded less often, and `metrics.csv` has them in long format: `step,t,name,value`.

### Measured numbers

`cx.measured` compares a metric with real numbers. Call it in `setup`, with the metric's name, the times and the values:

```python
def setup(sim):
    cases = pd.read_csv(cx.data("cases.csv"))
    cx.measured("infected", cases["day"], cases["cases"])
```

The player draws them as rings over the metric's line, in the chart of a live run, a recording and an export. The run's
result gets one more number, `"infected error"`: how far the line is from the rings, as the root mean square of the
differences, in the metric's own unit. Lower is a better fit. Like every result number it is in the list of runs, in
comparisons and in sweeps. To find the settings that fit best,
[let a sweep search for the lowest error](runs.md#searching-for-the-best-settings).

- **Time.** The times are the run's own: with `dt=1.0` meaning a day, day 5 is `5`. What `step` emits is the state at
  `sim.t + dt`, so for a value measured at time 0 emit the metric in `setup` too.
- **Between two steps** the line is straight, as it is drawn.
- **Outside the run** nothing is compared: what was measured before the metric's first value, or after the run's end, is
  drawn but not counted, and the log says how many values were. A run that `done()` ends early keeps its last value until
  the end that was planned for it.
- Rows where the time or the value is missing are left out. A run takes 5,000 measured values, and one call per metric.
- `"infected error"` is that number's name, so no channel and no number of `summary()` can have it too.

## Points

`xy` is an `(n, 2)` array of x, y, or one `(x, y)` pair.

```python
cx.points("flock", pos, color=speed, palette="turbo", vmin=0, vmax=2, bounds=(0, 0, 100, 100), trail=5)
cx.points("ball", [x, y], color="tomato", size=8, trail=60)
cx.points("field", xy, color=kind, states={"Sheep": "#e8e8e8", "Wolf": "#e45756"}, size=np.where(kind == 1, 6, 3))
cx.points("cities", xy, label=names, size=5)
```

- `color`: see [Colours and palettes](#colours-and-palettes). `size`: a radius in pixels, one for all or one per
  point. `label`: one text per point, or one text for all (labels are drawn for up to 300 points).
- `bounds=(xmin, ymin, xmax, ymax)` fixes the view, with y pointing up. Without it the view grows to fit every
  position shown so far, so give bounds whenever the space is known.
- `trail=k` (up to 1,000) draws each point's last k positions as a fading line. Trails follow points by their
  position in the array, so they suit a fixed set of items in a fixed order. A jump of more than 30% of the view
  (an item wrapping around the edge) isn't drawn.
- Up to 250,000 points per frame; the player keeps that interactive, trails included.

### Scatter plots

Points are drawn as places in a space: a step in x is as long as a step in y. To plot one quantity against another, name
what x and y measure. The panel then has axes with numbers, and x and y each fill it with a scale of their own:

```python
cx.points("income by age", np.column_stack([sim.age, sim.income]), x_label="age", y_label="income",
          color=sim.kind, states=STATES, bounds=(0, 0, 100, 200_000))
cx.shapes("poverty line", [{"line": [(0, 14_000), (100, 14_000)]}], layer_on="income by age", color="#fbbf24")
```

One of the two labels is enough. Everything else works as it does for points: colours, trails, zooming, tapping a point, and
shapes on top when the points have `bounds`.

## Networks

Pass a networkx graph, or `edges=` (an `(m, 2)` array of node indices) and `nodes=` (the number of nodes; by
default one more than the largest index).

```python
cx.network("contacts", sim.graph, pos=sim.layout, color=sim.state, states=STATES, size=4)
cx.network("arms", edges=[(0, 1), (1, 2)], nodes=3, pos=points, color="#888888")
cx.network("follows", nx.DiGraph(pairs))                     # directed graphs get arrowheads
```

- Per-node `color` and `size` follow `graph.nodes` order (or node index with `edges=`).
- `pos` is an `(n, 2)` array or a `{node: (x, y)}` dict, as `nx.spring_layout` returns. Without `pos` the
  player lays the graph out itself with a force layout, which keeps node positions from frame to frame and only
  moves again when the edges change. Compute a layout once in `setup` (seeded: `nx.spring_layout(G,
  seed=sim.seed)`) when the picture should be the same in every run.
- `labels`: one text per node. A networkx graph of up to 500 nodes named by text or numbers is labelled with
  its node names unless you give others. The player draws labels on small graphs.
- Up to 100,000 nodes and 500,000 edges per frame.

## Grids

```python
cx.grid("temperature", T, vmin=0, vmax=100, palette="magma")
cx.grid("forest", cells, states={"Empty": "#182535", "Tree": "#26a67d", "Burning": "#ff9347"})
cx.grid("density", counts, bounds=(0, 0, 100, 100))        # place it in world coordinates
```

`values[row, col]`, with row 0 drawn at the bottom, so index a field as `values[y, x]`. Without `bounds` the grid
spans `(0, 0, columns, rows)`. Colours scale to `vmin`/`vmax`, or to the data seen so far without them. When each
cell is in one of a few states, [name them](#colours-that-mean-something). Up to 4,000,000 cells per frame.

## Shapes and maps

`cx.shapes` draws lines, arrows and areas in the picture's own coordinates: the walls of a building, a road, the districts
of a city.

```python
cx.shapes("plan", [
    {"line": [(0, 0), (10, 0), (10, 8)]},          # through two or more points
    {"arrow": [(1, 7), (3, 7)]},                   # with a head at its last point
    {"rect": (2, 2, 3, 1)},                        # x, y, width, height
    {"circle": (7, 5, 1)},                         # x, y, radius
    {"polygon": [(8, 1), (9, 1), (8.5, 2)]},
], label=["wall", "way in", "desk", "", "plant"])
```

- `color`, `palette`, `vmin`, `vmax` and `states` work [as for points](#colours-and-palettes), one per shape. Without a
  colour shapes are gray, as a background for the rest. `width` is the width of lines and outlines in pixels, one for all or
  one per shape. `fill=False` draws only the outline of areas. Later shapes lie on earlier ones.
- `label` is one text per shape. A label is in the middle of its area when it fits there; zoom in to see more of them.
- Without `bounds` the view fits the shapes as they are first drawn, with some space around them, and then stays.
- Tap a shape and the panel says which one it is, with its label and its number or state.
- Up to 20,000 shapes with 250,000 points in all per frame.

### Maps from GeoJSON files

Give `cx.shapes` the content of a GeoJSON [data file](simulations.md#data-files) and each of its features is a shape. Colours and
labels follow the order of the features:

```python
import json

import chaox as cx

DISTRICTS = json.loads(cx.data("districts.geojson").read_text())   # once, when the file loads
NAMES = [feature["properties"]["name"] for feature in DISTRICTS["features"]]


def show(sim):
    cx.shapes("cases", DISTRICTS, color=sim.cases, label=NAMES, palette="magma", vmin=0, vmax=50)
    cx.points("people", sim.pos, layer_on="cases", size=2)
```

- **What is drawn**: `Polygon` (with its holes) and `MultiPolygon` as areas, `LineString` and `MultiLineString` as lines. A
  `FeatureCollection`, one feature, one geometry or a list of features will do. A feature whose geometry is `null` draws
  nothing and keeps its place in the order.
- **What isn't**: `Point` and `MultiPoint` (draw them with `cx.points`), `GeometryCollection` and TopoJSON. The error says
  which feature it is. Convert TopoJSON files to GeoJSON.
- **Coordinates are used as they are**, x first, and heights are left out. GeoJSON has longitude and latitude in degrees. They
  draw a flat map, on which countries far from the equator look wider than they are. Where that matters, or when agents walk in
  metres, project the file to metres first, with QGIS for example, and use the same coordinates for everything in the picture.
- **Detail** costs time. A map of a few hundred areas with some tens of points each is quick. Simplify detailed borders,
  with [mapshaper](https://mapshaper.org) for example.
- A map that is drawn once stays on screen and is recorded once. When only its colours change, recordings keep its outlines
  once per 100 frames.

### Pictures in layers

`layer_on="name"` draws points or shapes over an earlier channel, in the same panel and bounds: people on a map, routes over
a grid. The channel under them can be points, a grid or a network that has `bounds` (a network also needs `pos`), or shapes,
which always have bounds. Each layer gets a button that hides it.

## Bars and histograms

`cx.bars` draws one bar per number, and `cx.histogram` counts values into bars for you.

```python
cx.bars("votes", {"Red": red, "Blue": blue}, color=["#e45756", "#4c78a8"], y_label="people")
cx.bars("neighbors", np.bincount(degrees), x_label="friends", y_label="people")    # bar 3: how many have 3 friends
cx.bars("ages", counts, edges=[0, 18, 65, 100], x_label="age")                     # each bar covers a range

cx.histogram("wealth", sim.wealth, x_label="coins", y_label="people")
cx.histogram("speed", speed, bins=30, range=(0, 5))
```

- **What a bar is.** Name the bars with `labels=` or a dict, or give `edges=`, one more than there are bars, when each
  covers a range of numbers. Without either they are numbered from 0. Point at a bar, tap it or use the arrow keys, and the
  panel says what it is and its value.
- **The bins of a histogram.** `bins` is about how many bars (20 if you don't say). Their edges are round numbers that fit
  every value shown so far. They change only when a value doesn't fit, and then leave room for more, so the picture seldom
  moves. Whole numbers are in the middle of their bar.
- **Fixed bins.** `range=(low, high)` gives exactly `bins` equal bars from low to high, and `bins=[0, 18, 65, 100]` gives
  the edges themselves. The panel says how many values are outside them. Use a fixed range to compare runs.
- **The value axis** starts at 0 and fits the bars of the frame. `vmax=` fixes its top, which keeps heights comparable over
  the whole run. `cx.bars` also takes `vmin=`. Bars can be negative.
- `color` is one CSS colour, or for `cx.bars` one per bar. NaN leaves a bar out, and a histogram doesn't count NaN and
  infinity. Up to 1,000 bars.

## Values

Anything JSON-like: numbers, text, lists and dicts.

```python
cx.value("phase", "outbreak")                                               # big text
cx.value("status", {"day": day, "hospital beds free": beds})                # a card
cx.value("agents", [{"name": a.name, "wealth": a.wealth} for a in sim.agents[:20]])  # a table
```

A dict is a card of keys and values, and a list of dicts with the same keys is a table. Use values for what
isn't a number over time or a picture: tables of entities, status cards, the current configuration. At most
100 KB of JSON per value.

## The log

```python
cx.log(f"bounce {sim.bounces} at t = {sim.t:.1f} s")
cx.log("fuel low", level="warn")     # debug, info, warn or error
print("also logged, at level info")
```

`print()` output is logged at level `info`, and anything written to stderr (warnings included) at level `warn`.
The log keeps 10,000 entries of up to 2,000 characters each per run; after that one notice says later entries
were dropped. Log events ("the queue overflowed at t = 40"), not every step.

## Colours and palettes

`color` (in `cx.points`, `cx.network` and `cx.shapes`) can be:

| Value | Example | Means |
|---|---|---|
| One CSS colour | `color="tomato"`, `color="#4c78a8"` | Every item that colour |
| One CSS colour per item | `color=[row.colour for row in rows]`, a list or array of text | Colours of your own |
| One state per item, with `states=` | `color=state, states=STATES` | [Categories, with a key](#colours-that-mean-something) |
| One number | `color=0.5` | Every item, through the palette |
| One number per item | `color=speed` | Mapped through `palette`, scaled by `vmin`/`vmax` |

Numbers map through the palette over `vmin` to `vmax`, or, without them, over the smallest and largest values the
player has seen on that channel; a legend shows the range. Give `vmin` and `vmax` when values have a natural range
(an angle from `-np.pi` to `np.pi`, a share from 0 to 1), so colours mean the same thing all run. Palettes:
`viridis` (the default), `magma`, `inferno`, `plasma`, `cividis`, `turbo`, `gray` and `coolwarm`. For thousands
of items, numbers are lighter than per-item colour names (which count towards a limit of 200,000 characters of
labels and colour names per frame).

`size`, `vmin` and `vmax` must be finite numbers; a NaN size is an error.

### Colours that mean something

When a colour stands for a state or a kind, name it with `states`. The player then shows a key under the picture, so
people who see your simulation for the first time know what they are looking at.

```python
STATES = {"Healthy": "#4c78a8", "Sick": "#e45756", "Recovered": "#54a24b"}

cx.points("people", pos, color=state, states=STATES)
cx.network("contacts", graph, color=state, states=STATES)
cx.grid("town", cells, states=STATES)
```

`states` maps 1 to 32 names (up to 48 characters each) to `#RRGGBB` colours. `color`, or a grid's `values`, then holds
whole numbers that count the names from 0: here 0 is healthy and 2 is recovered. `palette`, `vmin` and `vmax` have no
effect. Inspecting an item says its state.

## Limits

| Per frame and channel | |
|---|---|
| Points | 250,000 |
| Network nodes, edges | 100,000, 500,000 |
| Grid cells | 4,000,000 |
| Shapes, and the points in them | 20,000, 250,000 |
| Bars | 1,000 |
| A value | 100 KB of JSON |
| Labels and per-item colour names | 200,000 characters |

| Per run | |
|---|---|
| Channels | 64 |
| Metric values | 5,000,000 |
| Log entries | 10,000, of up to 2,000 characters |
| Recorded frames | 2,000 by default, and about 256 MB |

A channel call past a limit fails the run with a `limit` error that names the channel.

## How runs record channels

A run's recording holds every metric value and every log entry. Pictures, bars and values are recorded every `record_every` steps: by default often enough to stay within the frame budget, which a
run can change (`record_every` in `cx.settings` or the run options, `--record-every` and `--max-frames` on the
command line). The first and the last frame are always recorded, and nothing is lost in between: each recorded
frame carries the latest value of every channel emitted since the previous one. [Runs](runs.md#recordings)
describes the files.
