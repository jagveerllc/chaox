---
title: Patterns
description: "Build models with NumPy agents, networks, SimPy, Mesa, differential equations, system dynamics, grids and cellular automata."
---

Every Chaox simulation has the same shape (`setup` once, `step` every step, channels to show what happens), but
different kinds of model fill it differently. Each pattern below names the [example](examples.md) that shows it in
full.

| What you model | Pattern | Example |
|---|---|---|
| Many individuals that move or decide | [Agents as numpy arrays](#agents-as-numpy-arrays) | [Boids flocking](examples.md#boids-flocking) |
| Things joined to each other | [Networks](#networks) | [Epidemic on a small-world network](examples.md#epidemic-on-a-small-world-network) |
| Queues, machines and other events in time | [Discrete events with SimPy](#discrete-events-with-simpy) | [Bank queue](examples.md#bank-queue-mmc-simpy) |
| Agents with rules in classes | [Mesa models](#mesa-models) | [Boltzmann wealth](examples.md#boltzmann-wealth-mesa) |
| Rates and equations | [ODEs and system dynamics](#odes-and-system-dynamics) | [Lotka-Volterra](examples.md#lotka-volterra-scipy-ode) |
| Cells that change with their neighbours | [Grids, cellular automata and fields](#grids-cellular-automata-and-fields) | [Forest fire](examples.md#forest-fire) |
| People who talk or reason | [Agents that decide with a language model](#agents-that-decide-with-a-language-model) | [Town meeting](examples.md#town-meeting-with-llm-agents) |

## Agents as numpy arrays

Keep one array per attribute, with one row per agent, and update every agent at once. A Python loop over thousands
of agents every step is slow; the same rule as a numpy expression is fast, in the browser too.

```python
def setup(sim):
    p = sim.params
    sim.pos = sim.rng.uniform(0, SIZE, (p.n, 2))      # row i is agent i
    sim.vel = sim.rng.normal(0, 1, (p.n, 2))
    sim.energy = np.full(p.n, 1.0)


def step(sim, dt):
    # offset[i, j] points from agent i to agent j; near[i, j] says whether j is a neighbour of i
    offset = sim.pos[None, :, :] - sim.pos[:, None, :]
    dist = np.hypot(offset[..., 0], offset[..., 1])
    near = (dist > 0) & (dist < sim.params.radius)
    ...
```

**Births and deaths** are rows added and removed. Keep the arrays of one population in step by filtering them with
the same mask:

```python
alive = sim.energy > 0                                   # deaths: keep the rows that live
sim.pos, sim.energy = sim.pos[alive], sim.energy[alive]
parents = np.flatnonzero(sim.energy > 2 * food)          # births: append rows
sim.energy[parents] /= 2
sim.pos = np.vstack([sim.pos, sim.pos[parents] + sim.rng.normal(0, 1, (len(parents), 2))])
sim.energy = np.concatenate([sim.energy, sim.energy[parents]])
```

**Many agents.** All-pairs distances cost n² memory and time, which is fine up to about a thousand agents. Beyond
that, find neighbours with a k-d tree (`boxsize` makes it wrap around a square of that size):

```python
from scipy.spatial import cKDTree

pairs = cKDTree(sim.pos, boxsize=SIZE).query_pairs(radius, output_type="ndarray")   # (m, 2) index pairs
crowd = np.bincount(pairs.ravel(), minlength=len(sim.pos))                         # neighbours per agent
```

Show agents with `cx.points`, coloured by a number per agent (`color=speed, vmin=0, vmax=2`) or by category
(`color=state, states=STATES`, [with a key](channels.md#colours-that-mean-something)). Trails (`trail=k`) follow rows by position, so they suit a fixed population.

Examples: [Boids flocking](examples.md#boids-flocking) (all pairs, a wrapping square, trails),
[Wolves and sheep](examples.md#wolves-and-sheep) (two populations with births, deaths and hunting) and
[Particle fountain](examples.md#particle-fountain) (a fixed pool of particles that are reborn).

## A few agents as Python objects

When there are only a handful of agents, each with its own rules and history, plain Python objects (or a
dataclass per agent) read better than arrays. Show their state as a table with `cx.value`:

```python
cx.value("drones", [{"name": d.name, "fuel": round(d.fuel, 1), "target": d.target} for d in sim.drones])
```

Examples: [Drone through waypoints](examples.md#drone-through-waypoints) (an agent with a controller, events in the
log, `done()` to end the flight) and [Entity cards](examples.md#entity-cards) (tables and cards with `cx.value`).

## Networks

Build the graph once in `setup` with networkx, keep each node's state in a numpy array indexed like
`graph.nodes`, and do the per-step work over the edge list:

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

- Seed every networkx call that draws at random from the run (`seed=sim.seed`), so the graph and its layout are
  the same in every run with the same seed.
- Compute the layout once and pass it as `pos`; without one the player lays the graph out itself, which is fine
  for exploring but differs from viewer to viewer.
- Turn rates into chances per step with `1 - np.exp(-rate * dt)`, so results don't depend much on `dt`.

Example: [Epidemic on a small-world network](examples.md#epidemic-on-a-small-world-network) (SIR with
vaccination, vectorised over the edges, `done()` once the epidemic is over).

## Discrete events with SimPy

Discrete-event models (queues, factories, call centres) fit the same shape: create the SimPy environment and its
processes in `setup`, and let each Chaox step advance SimPy's clock by `dt`. Draw every random time from `sim.rng`.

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
    sim.env.run(until=sim.t + dt)          # SimPy's clock and Chaox's are the same unit (minutes here)
    cx.metric("waiting", len(sim.desks.queue))
```

Choose `dt` for how often you want to look, not for the events: SimPy processes every event between two steps,
however many there are. Keep running totals (`sim.total_wait += wait`) rather than recomputing statistics over a
growing list every step, and compute percentiles once, in `summary()`.

Example: [Bank queue (M/M/c, SimPy)](examples.md#bank-queue-mmc-simpy), whose summary compares the measured mean
wait with queueing theory.

## Mesa models

Write the model as Mesa 3 expects (`mesa.Model`, `mesa.discrete_space` grids, `CellAgent`s), seed it from the
run, and step it once per Chaox step:

```python
class WealthModel(mesa.Model):
    def __init__(self, n, width, height, seed):
        super().__init__(rng=seed)                    # Mesa's own generator, seeded from the run
        self.grid = OrthogonalMooreGrid((width, height), torus=True, random=self.random)
        MoneyAgent.create_agents(self, n, self.random.choices(self.grid.all_cells.cells, k=n))

    def step(self):
        self.agents.shuffle_do("step")


def setup(sim):
    sim.model = WealthModel(sim.params.agents, 20, 20, seed=sim.seed)


def step(sim, dt):
    sim.model.step()
    wealth = np.array([agent.wealth for agent in sim.model.agents])
    cx.metric("gini", gini(wealth))
```

Inside the model, use Mesa's `self.random` (seeded through `rng=`) rather than `sim.rng`. To draw a grid model,
build a numpy array of the cells, indexed `[y, x]`, and pass it to `cx.grid`.

Example: [Boltzmann wealth (Mesa)](examples.md#boltzmann-wealth-mesa).

## ODEs and system dynamics

Integrate from `sim.t` to `sim.t + dt` in each step, so the state at every step is exact to the solver's
tolerance and the parameters can change between steps:

```python
from scipy.integrate import solve_ivp


def rates(t, y, alpha, beta, delta, gamma):
    prey, predators = y
    return [alpha * prey - beta * prey * predators, delta * prey * predators - gamma * predators]


def step(sim, dt):
    p = sim.params
    solution = solve_ivp(rates, (sim.t, sim.t + dt), sim.y, args=(p.alpha, p.beta, p.delta, p.gamma), rtol=1e-9)
    sim.y = solution.y[:, -1]
    cx.metric("prey", sim.y[0], group="population")
    cx.metric("predators", sim.y[1], group="population")
```

For many copies of a small system, write a fixed-step integrator (fourth-order Runge-Kutta) over arrays instead,
and for simple stock-and-flow models an explicit update (`sim.stock += (inflow - outflow) * dt`) with a small `dt`
is enough. A phase-plane picture is one point with a long trail: `cx.points("phase", [x, y], trail=400)`.

Examples: [Lotka-Volterra (scipy ODE)](examples.md#lotka-volterra-scipy-ode) and
[Chaotic double pendulum](examples.md#chaotic-double-pendulum) (Runge-Kutta over several copies, drawn as a network
of arms).

## Grids, cellular automata and fields

Keep the grid in a 2D numpy array and update every cell at once. Count neighbours with shifted slices, or with
`np.roll` when the grid wraps around:

```python
alive = sim.cells == 1
neighbours = sum(np.roll(np.roll(alive, dy, 0), dx, 1) for dy in (-1, 0, 1) for dx in (-1, 0, 1)) - alive
sim.cells = ((neighbours == 3) | (alive & (neighbours == 2))).astype(np.int8)
cx.grid("life", sim.cells, vmin=0, vmax=1, palette="gray")
```

Fields such as heat or a chemical diffuse with the same slicing:

```python
lap = np.zeros_like(T)
lap[1:-1, 1:-1] = T[:-2, 1:-1] + T[2:, 1:-1] + T[1:-1, :-2] + T[1:-1, 2:] - 4 * T[1:-1, 1:-1]
sim.T = T + 0.2 * lap          # explicit diffusion: stable while D·dt/dx² stays at or below 0.25
```

Row 0 is drawn at the bottom, so index `values[y, x]`. Give `vmin` and `vmax` for categories (empty, tree, fire)
so the colours stay put as the counts change.

Example: [Forest fire](examples.md#forest-fire).

## Agents that decide with a language model

For agents whose behaviour is easier to describe in words than in rules (residents debating, traders reading news,
voters persuaded by neighbours), let a language model decide. Keep the state in Python, describe each agent's
situation in its prompt, and ask every agent at once with `cx.llm_batch` and a JSON schema, so the answers come
back as values the step can use:

```python
DECISION = {"type": "object", "properties": {"stance": {"enum": ["for", "against", "undecided"]},
            "reason": {"type": "string", "maxLength": 120}}, "required": ["stance", "reason"]}

def step(sim, dt):
    ask = [i for i in range(len(sim.agents)) if sim.changed[i]]        # the others would be asked the same again
    answers = cx.llm_batch([prompt(sim, i) for i in ask], system=PERSONA, schema=DECISION, max_tokens=120)
    for i, answer in zip(ask, answers):
        sim.stance[i] = answer["stance"]
    cx.metric("model calls", len(ask))
```

Calls cost tokens and time, so keep the agents few (tens), the prompts short, and ask only the agents whose situation
changed. Runs on a server are capped and metered; replays from the run's `llm.jsonl` repeat it exactly. Where it
runs, the caps and replays: [Runs](runs.md#llm-driven-agents).

Example: [Town meeting with LLM agents](examples.md#town-meeting-with-llm-agents).

## Make it check itself

A run that finishes isn't necessarily a run that behaves. Give the model numbers that say whether it does:

- **Invariants as metrics.** Energy in a frictionless system, the conserved quantity of an ODE, the total number of
  people across SIR states: emit the drift (`cx.metric("energy drift", e - sim.e0)`), which should stay near zero.
- **Theory in the summary.** When a known result applies (queueing formulas, an equilibrium), return both the
  measured and the expected value from `summary()`, as the bank queue does.
- **Stop when it's over.** `done()` ends the run when nothing more can happen (the epidemic died out, the ball came
  to rest); the status is still `completed`.

`chaox check` and the server **Check** run `setup` and one step, which catches errors; a short run and a look at
these metrics catch wrong behaviour.
