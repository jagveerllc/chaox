---
title: "Examples"
description: "Complete example simulations in plain Python: flocking, epidemics on networks, queues with SimPy, Mesa, ODEs with scipy, cellular automata and more."
---

Every example is a complete simulation, from the `chaox` package's `runtime/examples/`. To run one in the browser, choose **New simulation**, then **Example**. Or save it as a file and run it on your own machine:

```bash
# Use Python 3.12 or newer for Mesa.
pip install chaox numpy scipy pandas networkx simpy mesa
chaox run boids.py --steps 300 --seed 1
```

Each one is also checked in the runtime's tests, in CPython and in the browser runtime (Pyodide). An example that reads data files with `cx.data` has them in `runtime/examples/data/`, shown with it: add them in the editor's Files tab, or put them in a `data/` directory next to the file for `chaox run`.

| Example | Packages | Channels |
|---|---|---|
| [Bank queue (M/M/c, SimPy)](#bank-queue-mmc-simpy) | numpy, SimPy | `metric`, `points` |
| [Boids flocking](#boids-flocking) | numpy | `metric`, `points` |
| [Boltzmann wealth (Mesa)](#boltzmann-wealth-mesa) | numpy, Mesa | `metric`, `grid`, `histogram` |
| [Bouncing ball](#bouncing-ball) | none | `metric`, `points`, `log` |
| [Chaotic double pendulum](#chaotic-double-pendulum) | numpy | `metric`, `points`, `network` |
| [Counter and clock](#counter-and-clock) | none | `metric`, `log` |
| [Drone through waypoints](#drone-through-waypoints) | numpy | `metric`, `points`, `value`, `log` |
| [Entity cards](#entity-cards) | numpy | `metric`, `points`, `value` |
| [Epidemic on a small-world network](#epidemic-on-a-small-world-network) | numpy, networkx | `metric`, `network` |
| [Forest fire](#forest-fire) | numpy | `metric`, `grid` |
| [Lotka-Volterra (scipy ODE)](#lotka-volterra-scipy-ode) | numpy, scipy | `metric`, `points` |
| [Migration between cities (CSV data file)](#migration-between-cities-csv-data-file) | numpy, pandas | `metric`, `points`, `shapes`, `value` |
| [Particle fountain](#particle-fountain) | numpy | `metric`, `points` |
| [Town meeting with LLM agents](#town-meeting-with-llm-agents) | numpy | `metric`, `points`, `value` |
| [Wolves and sheep](#wolves-and-sheep) | numpy | `metric`, `points` |

## Bank queue (M/M/c, SimPy)

Customers arrive at random (a Poisson process) and wait in one line for the first free teller; service
times are exponential. SimPy runs the discrete-event model and each Chaox step advances it by dt
minutes. The summary compares the measured mean wait with queueing theory (the Erlang C formula).

`bank_queue.py` · packages: numpy, SimPy · channels: `metric`, `points`

```python
"""Bank queue (M/M/c, SimPy)

Customers arrive at random (a Poisson process) and wait in one line for the first free teller; service
times are exponential. SimPy runs the discrete-event model and each Chaox step advances it by dt
minutes. The summary compares the measured mean wait with queueing theory (the Erlang C formula).
"""

import math

import numpy as np
import simpy

import chaox as cx

params = cx.params(
    tellers=cx.integer(3, min=1, max=12, help="Tellers serving the line"),
    arrival_rate=cx.number(2.5, min=0.1, max=20.0, help="Customers arriving per minute", unit="1/min"),
    service_time=cx.number(1.0, min=0.1, max=10.0, help="Mean time to serve a customer", unit="min"),
)
cx.settings(steps=480, dt=1.0)  # an eight-hour day, a minute at a time


def customer(env, sim):
    arrived = env.now
    with sim.desks.request() as turn:
        yield turn
        sim.waits.append(env.now - arrived)
        sim.total_wait += env.now - arrived
        yield env.timeout(sim.rng.exponential(sim.params.service_time))
    sim.served += 1


def arrivals(env, sim):
    while True:
        yield env.timeout(sim.rng.exponential(1 / sim.params.arrival_rate))
        env.process(customer(env, sim))


def setup(sim):
    sim.env = simpy.Environment()
    sim.desks = simpy.Resource(sim.env, capacity=sim.params.tellers)
    sim.waits = []  # every customer's wait, for percentiles at the end
    sim.total_wait = 0.0  # a running total, so the mean costs nothing per step
    sim.served = 0
    sim.env.process(arrivals(sim.env, sim))
    show(sim)


def step(sim, dt):
    sim.env.run(until=sim.t + dt)  # SimPy's clock and Chaox's agree: both are in minutes
    show(sim)


def show(sim):
    busy, waiting = sim.desks.count, len(sim.desks.queue)
    cx.metric("waiting", waiting, group="customers")
    cx.metric("being served", busy, group="customers")
    cx.metric("mean wait", sim.total_wait / max(len(sim.waits), 1), unit="min")
    # Each marker shows occupancy of a service slot or position in the queue.
    count = sim.params.tellers
    bounds = (0, 0, 100, 66)
    desks = np.column_stack([(np.arange(count) + 0.5) * 100 / count, np.full(count, 57)])
    cx.points(
        "bank",
        desks,
        glyph="station",
        color=["#42cded"] * busy + ["#96db83"] * (count - busy),
        label=["Busy"] * busy + ["Free"] * (count - busy),
        size=min(22, 94 / count),
        bounds=bounds,
    )
    cx.points(
        "at a desk",
        desks[:busy] - [0, 10],
        glyph="person",
        color="#42cded",
        size=min(16, 130 / count),
        layer_on="bank",
        bounds=bounds,
    )
    # A serpentine line. Increase the number of columns as the queue grows to keep everyone in the scene.
    cols = max(8, math.ceil(math.sqrt(waiting * 2.5)))
    rows = max(3, math.ceil(waiting / cols))
    row, col = np.divmod(np.arange(waiting), cols)
    x = (np.where(row % 2, cols - col - 1, col) + 0.5) * 100 / cols
    y = 40 - (row + 0.5) * 40 / rows
    cx.points(
        "waiting line",
        np.column_stack([x, y]),
        glyph="person",
        color="#bc9bfd",
        size=min(17, 132 / cols),
        layer_on="bank",
        bounds=bounds,
    )


def erlang_c_wait(arrival_rate, service_time, tellers):
    """The mean wait in an M/M/c queue, or None when the queue grows without limit."""
    load = arrival_rate * service_time  # offered load, in tellers' worth of work
    if load >= tellers:
        return None
    top = load**tellers / math.factorial(tellers) * tellers / (tellers - load)
    p_wait = top / (sum(load**k / math.factorial(k) for k in range(tellers)) + top)
    return p_wait * service_time / (tellers - load)


def summary(sim):
    p = sim.params
    return {
        "served": sim.served,
        "mean_wait": float(np.mean(sim.waits)) if sim.waits else 0.0,
        "p90_wait": float(np.percentile(sim.waits, 90)) if sim.waits else 0.0,
        "theory_mean_wait": erlang_c_wait(p.arrival_rate, p.service_time, p.tellers),
        "utilisation": p.arrival_rate * p.service_time / p.tellers,
    }
```

## Boids flocking

Craig Reynolds' boids (1986): each bird follows three local rules (keep apart from the closest
neighbours, match their heading, move towards their centre) and a flock emerges. Vectorised with numpy
over all pairs of boids, on a square that wraps around at the edges.

`boids.py` · packages: numpy · channels: `metric`, `points`

```python
"""Boids flocking

Craig Reynolds' boids (1986): each bird follows three local rules (keep apart from the closest
neighbours, match their heading, move towards their centre) and a flock emerges. Vectorised with numpy
over all pairs of boids, on a square that wraps around at the edges.
"""

import numpy as np

import chaox as cx

params = cx.params(
    n=cx.integer(200, min=10, max=1000, step=10, help="Number of boids"),
    radius=cx.number(10.0, min=2.0, max=30.0, help="How far a boid sees its neighbours", live=True),
    separation=cx.number(0.05, min=0.0, max=0.3, help="Steering away from boids that are too close", live=True),
    alignment=cx.number(0.05, min=0.0, max=0.3, help="Steering towards the neighbours' heading", live=True),
    cohesion=cx.number(0.005, min=0.0, max=0.05, help="Steering towards the neighbours' centre", live=True),
    max_speed=cx.number(2.0, min=0.5, max=5.0, unit="units/s", live=True),
)
cx.settings(steps=600, dt=1.0)

SIZE = 100.0


def setup(sim):
    p = sim.params
    sim.pos = sim.rng.uniform(0, SIZE, (p.n, 2))
    direction = sim.rng.normal(0, 1, (p.n, 2))  # Gaussian vectors point in uniformly random directions
    sim.vel = direction / np.linalg.norm(direction, axis=1, keepdims=True) * p.max_speed / 2
    show(sim)


def step(sim, dt):
    p = sim.params
    # offset[i, j] points from boid i to boid j, the short way round the wrapping square.
    offset = sim.pos[None, :, :] - sim.pos[:, None, :]
    offset = (offset + SIZE / 2) % SIZE - SIZE / 2
    dist = np.sqrt((offset**2).sum(axis=-1))
    near = (dist > 0) & (dist < p.radius)
    count = near.sum(axis=1, keepdims=True)
    alone = count == 0
    count = np.maximum(count, 1)

    centre = (offset * near[..., None]).sum(axis=1) / count
    heading = np.where(alone, 0.0, (sim.vel[None, :, :] * near[..., None]).sum(axis=1) / count - sim.vel)
    crowded = near & (dist < p.radius / 3)
    away = -(offset / np.maximum(dist, 1e-9)[..., None] * crowded[..., None]).sum(axis=1)

    sim.vel = sim.vel + p.cohesion * centre + p.alignment * heading + p.separation * away
    # Boids never stop: keep each speed between half the maximum and the maximum.
    speed = np.maximum(np.linalg.norm(sim.vel, axis=1, keepdims=True), 1e-9)
    sim.vel *= np.clip(speed, p.max_speed / 2, p.max_speed) / speed
    sim.pos = (sim.pos + sim.vel * dt) % SIZE
    show(sim)


def polarisation(vel):
    """1 when every boid heads the same way, near 0 when headings are random."""
    unit = vel / np.maximum(np.linalg.norm(vel, axis=1, keepdims=True), 1e-9)
    return float(np.linalg.norm(unit.mean(axis=0)))


def show(sim):
    heading = np.arctan2(sim.vel[:, 1], sim.vel[:, 0])
    cx.points(
        "flock",
        sim.pos,
        color=heading,
        palette="bearing",
        vmin=-np.pi,
        vmax=np.pi,
        bounds=(0, 0, SIZE, SIZE),
        trail=18,
        ids=np.arange(len(heading)),
        heading=heading,
        sight=sim.params.radius,
        wrap=True,
    )
    cx.metric("polarisation", polarisation(sim.vel))
    cx.metric("mean speed", np.linalg.norm(sim.vel, axis=1).mean(), unit="units/s")


def summary(sim):
    return {"polarisation": polarisation(sim.vel), "mean_speed": float(np.linalg.norm(sim.vel, axis=1).mean())}
```

## Boltzmann wealth (Mesa)

Mesa's introductory model: every agent starts with one coin, wanders a grid, and gives a coin to a random
agent sharing its cell. Every agent follows the same fair rule, yet wealth ends up very unequal (close to
an exponential, Boltzmann-Gibbs, distribution). The Gini coefficient tracks the inequality. Mesa's own
random generator is seeded from the run's seed, so runs are reproducible.

`boltzmann_wealth.py` · packages: numpy, Mesa · channels: `metric`, `grid`, `histogram`

```python
"""Boltzmann wealth (Mesa)

Mesa's introductory model: every agent starts with one coin, wanders a grid, and gives a coin to a random
agent sharing its cell. Every agent follows the same fair rule, yet wealth ends up very unequal (close to
an exponential, Boltzmann-Gibbs, distribution). The Gini coefficient tracks the inequality. Mesa's own
random generator is seeded from the run's seed, so runs are reproducible.
"""

import mesa
import numpy as np
from mesa.discrete_space import CellAgent, OrthogonalMooreGrid

import chaox as cx

params = cx.params(
    agents=cx.integer(200, min=10, max=2000, step=10, help="Number of agents"),
    width=cx.integer(20, min=5, max=100, help="Grid width"),
    height=cx.integer(20, min=5, max=100, help="Grid height"),
)
cx.settings(steps=300)


class MoneyAgent(CellAgent):
    def __init__(self, model, cell):
        super().__init__(model)
        self.cell = cell
        self.wealth = 1

    def step(self):
        self.cell = self.cell.neighborhood.select_random_cell()
        others = [agent for agent in self.cell.agents if agent is not self]
        if self.wealth > 0 and others:
            self.random.choice(others).wealth += 1
            self.wealth -= 1


class WealthModel(mesa.Model):
    def __init__(self, agents, width, height, seed):
        super().__init__(rng=seed)
        self.grid = OrthogonalMooreGrid((width, height), torus=True, random=self.random)
        MoneyAgent.create_agents(self, agents, self.random.choices(self.grid.all_cells.cells, k=agents))

    def step(self):
        self.agents.shuffle_do("step")


def gini(wealth):
    """0 when everyone has the same, approaching 1 when one agent has everything."""
    w = np.sort(wealth)
    n = len(w)
    return float(2 * np.sum(np.arange(1, n + 1) * w) / (n * w.sum()) - (n + 1) / n)


def setup(sim):
    p = sim.params
    sim.model = WealthModel(p.agents, p.width, p.height, seed=sim.seed)
    show(sim)


def step(sim, dt):
    sim.model.step()
    show(sim)


def show(sim):
    p = sim.params
    agents = list(sim.model.agents)
    wealth = np.array([agent.wealth for agent in agents])
    # Wealth per cell as a heatmap: values[row, col] with row = y, so the grid is drawn the right way up.
    cells = np.zeros((p.height, p.width))
    for agent in agents:
        x, y = agent.cell.coordinate
        cells[y, x] += agent.wealth
    cx.grid("wealth per cell", cells, palette="magma", vmin=0)
    cx.metric("gini", gini(wealth))
    cx.metric("richest", wealth.max())
    cx.histogram("agents by wealth", wealth, x_label="coins", y_label="agents")


def summary(sim):
    wealth = np.array([agent.wealth for agent in sim.model.agents])
    return {"gini": gini(wealth), "richest": int(wealth.max()), "broke": int((wealth == 0).sum())}
```

## Bouncing ball

A ball falls under gravity, bounces off the floor and the walls, and loses a fraction of its speed at
every bounce until it rolls along the floor. Hand-written physics for one body, with a trail behind the
ball, an energy metric and done() to stop once the ball is at rest.

`bouncing_ball.py` · packages: none · channels: `metric`, `points`, `log`

```python
"""Bouncing ball

A ball falls under gravity, bounces off the floor and the walls, and loses a fraction of its speed at
every bounce until it rolls along the floor. Hand-written physics for one body, with a trail behind the
ball, an energy metric and done() to stop once the ball is at rest.
"""

import chaox as cx

params = cx.params(
    gravity=cx.number(9.81, min=1.0, max=30.0, unit="m/s²"),
    restitution=cx.number(0.8, min=0.1, max=1.0, help="Fraction of speed kept at each bounce"),
    height=cx.number(80.0, min=1.0, max=100.0, help="Starting height", unit="m"),
    vx=cx.number(6.0, min=-20.0, max=20.0, help="Horizontal speed", unit="m/s"),
)
cx.settings(steps=3000, dt=0.02)

WIDTH, HEIGHT = 100.0, 100.0
REST_SPEED = 0.5  # a bounce slower than this (m/s) leaves the ball on the floor
ROLLING = 1.0  # deceleration (m/s²) of a ball rolling on the floor


def setup(sim):
    sim.x, sim.y = 10.0, sim.params.height
    sim.vx, sim.vy = sim.params.vx, 0.0
    sim.bounces = 0
    sim.resting = False


def step(sim, dt):
    p = sim.params
    if sim.resting:  # rolling: friction slows it down until it stops
        sim.vx -= min(abs(sim.vx), ROLLING * dt) * (1 if sim.vx > 0 else -1)
    else:
        sim.vy -= p.gravity * dt
    sim.x += sim.vx * dt
    sim.y += sim.vy * dt

    if sim.y < 0:  # the floor: reflect, and lose speed
        sim.y = 0.0
        sim.vy = -sim.vy * p.restitution
        sim.bounces += 1
        if sim.vy < REST_SPEED:
            sim.vy, sim.resting = 0.0, True
            cx.log(f"at rest after {sim.bounces} bounces, t = {sim.t + dt:.2f} s")
    if not 0 <= sim.x <= WIDTH:  # the walls
        sim.x = min(max(sim.x, 0.0), WIDTH)
        sim.vx = -sim.vx * p.restitution

    energy = 0.5 * (sim.vx**2 + sim.vy**2) + p.gravity * sim.y  # per kilogram
    cx.points("ball", [sim.x, sim.y], color="tomato", size=8, trail=60, bounds=(0, 0, WIDTH, HEIGHT))
    cx.metric("height", sim.y, unit="m")
    cx.metric("energy", energy, unit="J/kg")
    cx.metric("bounces", sim.bounces)


def done(sim):
    return sim.resting and sim.vx == 0


def summary(sim):
    return {"bounces": sim.bounces, "resting": sim.resting, "x": sim.x}
```

## Chaotic double pendulum

A pendulum hanging from a pendulum: a textbook chaotic system. Several copies start a hair's breadth
apart (their lower arms differ by a millionth of a degree) and soon swing completely differently. The
equations of motion are integrated with fourth-order Runge-Kutta, vectorised over the copies; the
energy metric shows how well the integrator conserves energy, and the separation metric grows
exponentially until the copies are unrelated.

`pendulum.py` · packages: numpy · channels: `metric`, `points`, `network`

```python
"""Chaotic double pendulum

A pendulum hanging from a pendulum: a textbook chaotic system. Several copies start a hair's breadth
apart (their lower arms differ by a millionth of a degree) and soon swing completely differently. The
equations of motion are integrated with fourth-order Runge-Kutta, vectorised over the copies; the
energy metric shows how well the integrator conserves energy, and the separation metric grows
exponentially until the copies are unrelated.
"""

import numpy as np

import chaox as cx

params = cx.params(
    angle1=cx.number(120.0, min=-180.0, max=180.0, help="Starting angle of the upper arm", unit="°"),
    angle2=cx.number(-20.0, min=-180.0, max=180.0, help="Starting angle of the lower arm", unit="°"),
    copies=cx.integer(3, min=1, max=8, help="Pendulums started almost together"),
    offset=cx.number(1e-6, min=0.0, max=1.0, help="Difference in the lower arm's starting angle", unit="°"),
    mass_ratio=cx.number(1.0, min=0.1, max=10.0, help="Lower mass / upper mass"),
    substeps=cx.integer(4, min=1, max=50, help="Integration steps per frame"),
)
cx.settings(steps=1500, dt=0.02)

G = 9.81
L1 = L2 = 1.0
COLORS = ["#a78bfa", "#f58518", "#54a24b", "#e45756", "#4c78a8", "#eeca3b", "#b279a2", "#72b7b2"]


def derivatives(state, m2):
    """d/dt of (theta1, theta2, omega1, omega2) for each row, with the upper mass 1 and the lower m2."""
    t1, t2, w1, w2 = state.T
    m1 = 1.0
    delta = t1 - t2
    den = 2 * m1 + m2 - m2 * np.cos(2 * delta)
    a1 = (
        -G * (2 * m1 + m2) * np.sin(t1)
        - m2 * G * np.sin(t1 - 2 * t2)
        - 2 * np.sin(delta) * m2 * (w2**2 * L2 + w1**2 * L1 * np.cos(delta))
    ) / (L1 * den)
    a2 = (
        2 * np.sin(delta) * (w1**2 * L1 * (m1 + m2) + G * (m1 + m2) * np.cos(t1) + w2**2 * L2 * m2 * np.cos(delta))
    ) / (L2 * den)
    return np.column_stack([w1, w2, a1, a2])


def rk4(state, h, m2):
    k1 = derivatives(state, m2)
    k2 = derivatives(state + h / 2 * k1, m2)
    k3 = derivatives(state + h / 2 * k2, m2)
    k4 = derivatives(state + h * k3, m2)
    return state + h / 6 * (k1 + 2 * k2 + 2 * k3 + k4)


def positions(state):
    """(copies, 2) positions of the two bobs, with the pivot at the origin and y up."""
    t1, t2 = state[:, 0], state[:, 1]
    bob1 = np.column_stack([L1 * np.sin(t1), -L1 * np.cos(t1)])
    bob2 = bob1 + np.column_stack([L2 * np.sin(t2), -L2 * np.cos(t2)])
    return bob1, bob2


def energy(state, m2):
    t1, t2, w1, w2 = state.T
    kinetic = 0.5 * L1**2 * w1**2 + 0.5 * m2 * (L1**2 * w1**2 + L2**2 * w2**2 + 2 * L1 * L2 * w1 * w2 * np.cos(t1 - t2))
    potential = -(1 + m2) * G * L1 * np.cos(t1) - m2 * G * L2 * np.cos(t2)
    return kinetic + potential


def setup(sim):
    p = sim.params
    k = np.arange(p.copies)
    sim.state = np.column_stack(
        [
            np.full(p.copies, np.radians(p.angle1)),
            np.radians(p.angle2 + k * p.offset),
            np.zeros(p.copies),
            np.zeros(p.copies),
        ]
    )
    sim.energy0 = energy(sim.state, p.mass_ratio)
    show(sim)


def step(sim, dt):
    p = sim.params
    h = dt / p.substeps
    for _ in range(p.substeps):
        sim.state = rk4(sim.state, h, p.mass_ratio)
    show(sim)


def show(sim):
    p = sim.params
    n = p.copies
    bob1, bob2 = positions(sim.state)
    colors = COLORS[:n]
    # The arms as a network: node 0 is the pivot, then each copy's two bobs; edges pivot-bob1 and bob1-bob2.
    pos = np.vstack([[[0.0, 0.0]], np.column_stack([bob1, bob2]).reshape(2 * n, 2)])
    edges = [(0, 1 + 2 * i) for i in range(n)] + [(1 + 2 * i, 2 + 2 * i) for i in range(n)]
    cx.network(
        "arms",
        edges=edges,
        nodes=2 * n + 1,
        pos=pos,
        color=["#888888"] + [c for c in colors for _ in (0, 1)],
        size=[3] + [6, 4] * n,
        bounds=(-2.2, -2.2, 2.2, 2.2),
    )
    cx.points("tips", bob2, color=colors, size=4, trail=150, layer_on="arms", bounds=(-2.2, -2.2, 2.2, 2.2))
    drift = np.abs(energy(sim.state, p.mass_ratio) - sim.energy0).max()
    cx.metric("energy error", drift, unit="J/kg")
    if n > 1:
        # On a log scale, exponential growth is a straight line: its slope is the Lyapunov exponent.
        cx.metric("log10 separation", np.log10(np.linalg.norm(bob2[1] - bob2[0]) + 1e-300))


def summary(sim):
    _, bob2 = positions(sim.state)
    out = {"energy_error": float(np.abs(energy(sim.state, sim.params.mass_ratio) - sim.energy0).max())}
    if sim.params.copies > 1:
        out["separation"] = float(np.linalg.norm(bob2[1] - bob2[0]))
    return out
```

## Counter and clock

The smallest useful simulation: a counter and a clock, shown as metrics, with a log line now and then.
Start here to see the shape of every Chaox file: parameters and settings at the top, setup() once,
step() every step, and summary() for the numbers to report at the end.

`basic_counter.py` · packages: none · channels: `metric`, `log`

```python
"""Counter and clock

The smallest useful simulation: a counter and a clock, shown as metrics, with a log line now and then.
Start here to see the shape of every Chaox file: parameters and settings at the top, setup() once,
step() every step, and summary() for the numbers to report at the end.
"""

import chaox as cx

params = cx.params(
    increment=cx.integer(1, min=1, max=10, help="How much the counter grows each step"),
)
cx.settings(steps=100, dt=0.1)


def setup(sim):
    sim.counter = 0
    cx.log("counter started")


def step(sim, dt):
    sim.counter += sim.params.increment
    # sim.t is the time at the start of this step, so the clock reads sim.t + dt once it's done (rounded:
    # in floating point 0.1 + 0.2 is 0.30000000000000004).
    cx.metric("counter", sim.counter)
    cx.metric("time", round(sim.t + dt, 9), unit="s")
    if sim.counter % 50 == 0:
        cx.log(f"the counter reached {sim.counter}")


def summary(sim):
    return {"counter": sim.counter, "time": sim.t}
```

## Drone through waypoints

A drone flies through a list of waypoints, steering with a PD controller (pull towards the waypoint,
damp the velocity) against gravity and gusty wind, and burns fuel in proportion to its thrust. An agent
with a policy: events go to the log, cx.value shows its status, and done() ends the flight.

`drone_agent.py` · packages: numpy · channels: `metric`, `points`, `value`, `log`

```python
"""Drone through waypoints

A drone flies through a list of waypoints, steering with a PD controller (pull towards the waypoint,
damp the velocity) against gravity and gusty wind, and burns fuel in proportion to its thrust. An agent
with a policy: events go to the log, cx.value shows its status, and done() ends the flight.
"""

import numpy as np

import chaox as cx

params = cx.params(
    kp=cx.number(2.0, min=0.1, max=5.0, help="Pull towards the waypoint (proportional gain)"),
    kd=cx.number(2.2, min=0.0, max=5.0, help="Damping (derivative gain)"),
    max_thrust=cx.number(25.0, min=12.0, max=50.0, unit="m/s²"),
    gusts=cx.number(3.0, min=0.0, max=15.0, help="Wind strength", unit="m/s²"),
    fuel=cx.number(100.0, min=10.0, max=500.0, help="Starting fuel"),
)
cx.settings(steps=2000, dt=0.02)

GRAVITY = np.array([0.0, -9.81])
WAYPOINTS = np.array([[20.0, 60.0], [80.0, 85.0], [85.0, 35.0], [30.0, 30.0], [50.0, 55.0]])
REACHED = 3.0  # metres from a waypoint counts as reaching it
CRASH_SPEED = 6.0  # hitting the ground faster than this (m/s) is a crash


def setup(sim):
    sim.pos = np.array([10.0, 0.0])
    sim.vel = np.zeros(2)
    sim.wind = np.zeros(2)
    sim.fuel = sim.params.fuel
    sim.target = 0  # index of the next waypoint
    sim.status = "flying"
    show(sim)


def controller(sim):
    """The policy: accelerate towards the waypoint (damped), on top of the thrust it takes to hover."""
    if sim.fuel <= 0:
        return np.zeros(2)
    p = sim.params
    accel = p.kp * (WAYPOINTS[sim.target] - sim.pos) - p.kd * sim.vel
    # Hovering comes first; steering gets the thrust that's left.
    spare = p.max_thrust - np.linalg.norm(GRAVITY)
    size = np.linalg.norm(accel)
    if size > spare:
        accel *= spare / size
    return accel - GRAVITY


def step(sim, dt):
    p = sim.params
    thrust = controller(sim)
    # Gusts: the wind drifts as a slow random walk pulled back towards calm (an Ornstein-Uhlenbeck process).
    sim.wind += -0.5 * sim.wind * dt + p.gusts * np.sqrt(dt) * sim.rng.normal(size=2)
    sim.vel += (thrust + GRAVITY + sim.wind) * dt
    sim.pos += sim.vel * dt
    sim.fuel = max(0.0, sim.fuel - 0.1 * np.linalg.norm(thrust) * dt)

    if sim.pos[1] <= 0:  # the ground
        if sim.vel[1] < -CRASH_SPEED:
            sim.status = "crashed"
            cx.log(f"crashed at {sim.vel[1]:.1f} m/s, t = {sim.t + dt:.1f} s", level="error")
        sim.pos[1], sim.vel[1] = 0.0, max(sim.vel[1], 0.0)
        if sim.fuel == 0 and sim.status == "flying":
            sim.status = "out of fuel"
            cx.log("landed with an empty tank", level="warn")

    if np.linalg.norm(WAYPOINTS[sim.target] - sim.pos) < REACHED:
        cx.log(f"reached waypoint {sim.target + 1} at t = {sim.t + dt:.1f} s with {sim.fuel:.0f} fuel left")
        sim.target += 1
        if sim.target == len(WAYPOINTS):
            sim.status, sim.target = "done", len(WAYPOINTS) - 1
    show(sim)


def show(sim):
    visited = np.arange(len(WAYPOINTS)) < sim.target + (sim.status == "done")
    cx.points(
        "waypoints",
        WAYPOINTS,
        color=np.where(visited, "#54a24b", "#9d9d9d"),
        size=6,
        label=[str(i + 1) for i in range(len(WAYPOINTS))],
        bounds=(0, 0, 100, 100),
    )
    cx.points("drone", sim.pos, color="#a78bfa", size=7, trail=80, layer_on="waypoints", bounds=(0, 0, 100, 100))
    cx.metric("distance to waypoint", np.linalg.norm(WAYPOINTS[sim.target] - sim.pos), unit="m")
    cx.metric("speed", np.linalg.norm(sim.vel), unit="m/s")
    cx.metric("fuel", sim.fuel)
    cx.value("status", {"status": sim.status, "waypoint": int(sim.target) + 1, "fuel": round(sim.fuel, 1)})


def done(sim):
    return sim.status != "flying"


def summary(sim):
    reached = len(WAYPOINTS) if sim.status == "done" else int(sim.target)
    return {"status": sim.status, "waypoints_reached": reached, "fuel_left": sim.fuel, "time": sim.t}
```

## Entity cards

A few named balls bounce around a box, and cx.value shows their state as a table and a card of totals,
the way an inspector panel would. Use cx.value for whatever isn't a number over time or a picture:
tables of entities, status cards, the current configuration.

`entity_visualization.py` · packages: numpy · channels: `metric`, `points`, `value`

```python
"""Entity cards

A few named balls bounce around a box, and cx.value shows their state as a table and a card of totals,
the way an inspector panel would. Use cx.value for whatever isn't a number over time or a picture:
tables of entities, status cards, the current configuration.
"""

import numpy as np

import chaox as cx

params = cx.params(
    count=cx.integer(5, min=1, max=10, help="Number of balls"),
    gravity=cx.number(9.81, min=0.0, max=30.0, unit="m/s²"),
    restitution=cx.number(0.9, min=0.1, max=1.0, help="Fraction of speed kept at each bounce"),
)
cx.settings(steps=500, dt=0.02)

NAMES = ["Ada", "Bo", "Cy", "Di", "Ed", "Flo", "Gus", "Hal", "Ivy", "Jo"]
SIZE = 100.0


def setup(sim):
    n = sim.params.count
    sim.names = NAMES[:n]
    sim.mass = sim.rng.uniform(0.5, 3.0, n)
    sim.pos = sim.rng.uniform([10, 40], [90, 95], (n, 2))
    sim.vel = sim.rng.normal(0, 15, (n, 2))
    sim.bounces = np.zeros(n, dtype=int)
    show(sim)


def step(sim, dt):
    p = sim.params
    sim.vel[:, 1] -= p.gravity * dt
    sim.pos += sim.vel * dt
    # Bounce off the four walls: reflect the position and the velocity, and lose some speed.
    for axis in (0, 1):
        low, high = sim.pos[:, axis] < 0, sim.pos[:, axis] > SIZE
        hit = low | high
        sim.pos[low, axis] *= -1
        sim.pos[high, axis] = 2 * SIZE - sim.pos[high, axis]
        sim.vel[hit, axis] *= -p.restitution
        sim.bounces += hit
    show(sim)


def show(sim):
    speed = np.linalg.norm(sim.vel, axis=1)
    energy = 0.5 * sim.mass * speed**2 + sim.mass * sim.params.gravity * sim.pos[:, 1]
    cx.points(
        "balls",
        sim.pos,
        color=sim.mass,
        palette="plasma",
        vmin=0.5,
        vmax=3.0,
        size=4 + 3 * sim.mass,
        label=sim.names,
        bounds=(0, 0, SIZE, SIZE),
    )
    # A table is a list of rows (dicts with the same keys). Its name differs from the points channel's:
    # a channel name keeps its kind for the whole run.
    rows = zip(sim.names, sim.mass, sim.pos, speed, sim.bounces, strict=True)
    cx.value(
        "ball table",
        [
            {"name": name, "mass": round(m, 2), "x": round(x, 1), "y": round(y, 1), "speed": round(v, 1), "bounces": b}
            for name, m, (x, y), v, b in rows
        ],
    )
    # A card is a dict of labelled values.
    cx.value(
        "totals",
        {
            "energy": round(float(energy.sum()), 1),
            "bounces": int(sim.bounces.sum()),
            "highest": sim.names[int(np.argmax(sim.pos[:, 1]))],
            "fastest": sim.names[int(np.argmax(speed))],
        },
    )
    cx.metric("total energy", energy.sum(), unit="J")


def summary(sim):
    return {"bounces": {name: int(b) for name, b in zip(sim.names, sim.bounces, strict=True)}}
```

## Epidemic on a small-world network

An SIR epidemic (susceptible, infected, recovered) spreading over a Watts-Strogatz small-world network
built with networkx, with part of the population vaccinated at the start. Each infected neighbour passes
the infection on with a fixed probability per unit of time; infected people recover at a fixed rate.
State lives in numpy arrays and the spread is vectorised over the edge list.

`network_contagion.py` · packages: numpy, networkx · channels: `metric`, `network`

```python
"""Epidemic on a small-world network

An SIR epidemic (susceptible, infected, recovered) spreading over a Watts-Strogatz small-world network
built with networkx, with part of the population vaccinated at the start. Each infected neighbour passes
the infection on with a fixed probability per unit of time; infected people recover at a fixed rate.
State lives in numpy arrays and the spread is vectorised over the edge list.
"""

import networkx as nx
import numpy as np

import chaox as cx

params = cx.params(
    people=cx.integer(400, min=20, max=5000, step=10, help="Number of people (nodes)"),
    contacts=cx.integer(6, min=2, max=20, step=2, help="Contacts per person (an even number)"),
    rewire=cx.number(0.05, min=0.0, max=1.0, help="Share of contacts rewired to random people"),
    infection_rate=cx.number(
        0.1, min=0.0, max=1.0, help="Infections per infected contact per day", unit="1/day", live=True
    ),
    recovery_rate=cx.number(
        0.1, min=0.01, max=1.0, help="Recoveries per infected person per day", unit="1/day", live=True
    ),
    vaccinated=cx.number(0.2, min=0.0, max=0.95, help="Share vaccinated at the start"),
    initial_infected=cx.integer(5, min=1, max=50),
)
cx.settings(steps=300, dt=0.5)

SUSCEPTIBLE, INFECTED, RECOVERED, VACCINATED = 0, 1, 2, 3
# The colour of each state, in the order of their numbers; distinct when colour-blind.
STATES = {"Susceptible": "#0072b2", "Infected": "#d55e00", "Recovered": "#009e73", "Vaccinated": "#bab0ac"}


def setup(sim):
    p = sim.params
    sim.graph = nx.watts_strogatz_graph(p.people, p.contacts, p.rewire, seed=sim.seed)
    sim.edges = np.array(sim.graph.edges)
    sim.layout = nx.spring_layout(sim.graph, seed=sim.seed, iterations=40)
    sim.state = np.full(p.people, SUSCEPTIBLE)
    order = sim.rng.permutation(p.people)
    n_vaccinated = int(p.vaccinated * p.people)
    sim.state[order[:n_vaccinated]] = VACCINATED
    sim.state[order[n_vaccinated : n_vaccinated + p.initial_infected]] = INFECTED
    sim.peak = (0, 0.0)  # (infected, time)
    show(sim)


def infected_neighbours(sim):
    """How many infected neighbours each person has, counted over both ends of every edge."""
    infected = (sim.state == INFECTED).astype(float)
    a, b = sim.edges[:, 0], sim.edges[:, 1]
    n = len(sim.state)
    return np.bincount(a, weights=infected[b], minlength=n) + np.bincount(b, weights=infected[a], minlength=n)


def step(sim, dt):
    p = sim.params
    # With k infected neighbours, each passing it on at infection_rate, the chance of escaping them all
    # for dt is exp(-infection_rate * k * dt). Infected and susceptible people are disjoint, so one draw serves both.
    p_infect = 1 - np.exp(-p.infection_rate * infected_neighbours(sim) * dt)
    p_recover = 1 - np.exp(-p.recovery_rate * dt)
    draw = sim.rng.random(len(sim.state))
    newly_infected = (sim.state == SUSCEPTIBLE) & (draw < p_infect)
    recovered = (sim.state == INFECTED) & (draw < p_recover)
    sim.state[newly_infected] = INFECTED
    sim.state[recovered] = RECOVERED
    infected = int((sim.state == INFECTED).sum())
    if infected > sim.peak[0]:
        sim.peak = (infected, sim.t + dt)
    show(sim)


def show(sim):
    cx.network("contacts", sim.graph, pos=sim.layout, color=sim.state, states=STATES, size=4)
    n = len(sim.state)
    for name, code in (("susceptible", SUSCEPTIBLE), ("infected", INFECTED), ("recovered", RECOVERED)):
        cx.metric(name, (sim.state == code).sum() / n, group="share of people")


def done(sim):
    return not (sim.state == INFECTED).any()


def summary(sim):
    unvaccinated = (sim.state != VACCINATED).sum()
    return {
        "attack_rate": float(
            (sim.state == RECOVERED).sum() / max(unvaccinated, 1)
        ),  # share of the unvaccinated who caught it
        "peak_infected": sim.peak[0],
        "peak_time": sim.peak[1],
        "ended_at": sim.t,
    }
```

## Forest fire

The Drossel-Schwabl forest-fire cellular automaton. Each cell is empty, a tree or burning. Every step,
burning cells burn out, fire spreads to trees next to a fire, lightning sets a few trees alight, and
empty ground regrows. The forest settles into a state where fires of every size happen. The whole grid
updates at once with numpy array operations.

`forest_fire.py` · packages: numpy · channels: `metric`, `grid`

```python
"""Forest fire

The Drossel-Schwabl forest-fire cellular automaton. Each cell is empty, a tree or burning. Every step,
burning cells burn out, fire spreads to trees next to a fire, lightning sets a few trees alight, and
empty ground regrows. The forest settles into a state where fires of every size happen. The whole grid
updates at once with numpy array operations.
"""

import numpy as np

import chaox as cx

params = cx.params(
    size=cx.integer(150, min=20, max=500, step=10, help="Cells along each side"),
    growth=cx.number(0.01, min=0.0, max=0.2, help="Chance an empty cell grows a tree, per step", live=True),
    lightning=cx.number(1e-5, min=0.0, max=0.01, help="Chance a tree is struck, per step", live=True),
    density=cx.number(0.5, min=0.0, max=1.0, help="Share of cells starting as trees"),
)
cx.settings(steps=600)

EMPTY, TREE, FIRE = 0, 1, 2


def setup(sim):
    p = sim.params
    sim.cells = np.where(sim.rng.random((p.size, p.size)) < p.density, TREE, EMPTY)
    sim.fires = 0
    show(sim)


def burning_neighbour(burning):
    """True where any of the four neighbours (up, down, left, right) is burning; the edges don't wrap."""
    near = np.zeros_like(burning)
    near[1:, :] |= burning[:-1, :]
    near[:-1, :] |= burning[1:, :]
    near[:, 1:] |= burning[:, :-1]
    near[:, :-1] |= burning[:, 1:]
    return near


def step(sim, dt):
    p = sim.params
    cells = sim.cells
    tree, burning = cells == TREE, cells == FIRE
    draw = sim.rng.random(cells.shape)
    struck = tree & (draw < p.lightning)
    catches = tree & (burning_neighbour(burning) | struck)
    grows = (cells == EMPTY) & (draw < p.growth)

    sim.cells = np.where(burning, EMPTY, cells)
    sim.cells[catches] = FIRE
    sim.cells[grows] = TREE
    sim.fires += int(struck.sum())
    show(sim)


def show(sim):
    cells = sim.cells
    cx.grid(
        "forest", cells, vmin=EMPTY, vmax=FIRE, states={"Empty": "#182535", "Tree": "#26a67d", "Burning": "#ff9347"}
    )
    cx.metric("trees", (cells == TREE).mean(), group="share of cells")
    cx.metric("burning", (cells == FIRE).mean(), group="share of cells")


def summary(sim):
    return {"tree_density": float((sim.cells == TREE).mean()), "lightning_strikes": sim.fires}
```

## Lotka-Volterra (scipy ODE)

The classic predator-prey equations as a system of ordinary differential equations, solved with scipy's
solve_ivp one step at a time (so the parameters could change between steps):

    dx/dt = alpha x - beta x y        (prey grow, and get eaten)
    dy/dt = delta x y - gamma y       (predators grow by eating, and die)

The populations cycle forever. The phase-plane picture traces the closed orbit, and the conserved
quantity checks the solver's accuracy: it stays constant along the exact solution.

`lotka_volterra.py` · packages: numpy, scipy · channels: `metric`, `points`

```python
"""Lotka-Volterra (scipy ODE)

The classic predator-prey equations as a system of ordinary differential equations, solved with scipy's
solve_ivp one step at a time (so the parameters could change between steps):

    dx/dt = alpha x - beta x y        (prey grow, and get eaten)
    dy/dt = delta x y - gamma y       (predators grow by eating, and die)

The populations cycle forever. The phase-plane picture traces the closed orbit, and the conserved
quantity checks the solver's accuracy: it stays constant along the exact solution.
"""

import numpy as np
from scipy.integrate import solve_ivp

import chaox as cx

params = cx.params(
    alpha=cx.number(1.1, min=0.1, max=3.0, help="Prey growth rate"),
    beta=cx.number(0.4, min=0.01, max=2.0, help="Predation rate"),
    delta=cx.number(0.1, min=0.01, max=2.0, help="Predator growth per prey eaten"),
    gamma=cx.number(0.4, min=0.1, max=3.0, help="Predator death rate"),
    prey=cx.number(10.0, min=0.1, max=100.0, help="Starting prey"),
    predators=cx.number(5.0, min=0.1, max=100.0, help="Starting predators"),
)
cx.settings(steps=500, dt=0.1)


def rates(t, y, alpha, beta, delta, gamma):
    prey, predators = y
    return [alpha * prey - beta * prey * predators, delta * prey * predators - gamma * predators]


def conserved(y, p):
    """V = delta x - gamma ln x + beta y - alpha ln y, constant along every orbit."""
    prey, predators = y
    return p.delta * prey - p.gamma * np.log(prey) + p.beta * predators - p.alpha * np.log(predators)


def setup(sim):
    p = sim.params
    sim.y = np.array([p.prey, p.predators])
    sim.v0 = conserved(sim.y, p)
    show(sim)


def step(sim, dt):
    p = sim.params
    solution = solve_ivp(
        rates, (sim.t, sim.t + dt), sim.y, args=(p.alpha, p.beta, p.delta, p.gamma), rtol=1e-9, atol=1e-12
    )
    if not solution.success:
        raise RuntimeError(f"the ODE solver failed: {solution.message}")
    sim.y = solution.y[:, -1]
    show(sim)


def show(sim):
    prey, predators = sim.y
    cx.metric("prey", prey, group="population")
    cx.metric("predators", predators, group="population")
    cx.points(
        "phase plane",
        [prey, predators],
        color="#a78bfa",
        size=5,
        trail=400,
        x_label="prey",
        y_label="predators",
    )
    cx.metric("conserved quantity drift", conserved(sim.y, sim.params) - sim.v0)


def summary(sim):
    prey, predators = sim.y
    return {"prey": float(prey), "predators": float(predators), "drift": float(conserved(sim.y, sim.params) - sim.v0)}
```

## Migration between cities (CSV data file)

Twelve cities read from a data file, cities.csv, with pandas: each city's name, its position in km, its workers and
its jobs. Every day a share of each city's unemployed look for work elsewhere. They look where the vacancies are and
take a job d km away with the chance exp(-d / range), so near jobs go first and far ones slowly, and no city takes more
people than it has vacancies. Cities short of jobs shrink, cities with vacancies grow, and the region's unemployment
falls towards what its jobs allow, the faster the farther people will move. The map colours each city by its
unemployment, and its arrows show where people move: the wider, the more.

In Chaox, cities.csv is one of the simulation's data files; chaox run reads it from data/ next to migration.py. The
cities are made up for this example.

`migration.py` · packages: numpy, pandas · channels: `metric`, `points`, `shapes`, `value` · data files: `cities.csv`

```python
"""Migration between cities (CSV data file)

Twelve cities read from a data file, cities.csv, with pandas: each city's name, its position in km, its workers and
its jobs. Every day a share of each city's unemployed look for work elsewhere. They look where the vacancies are and
take a job d km away with the chance exp(-d / range), so near jobs go first and far ones slowly, and no city takes more
people than it has vacancies. Cities short of jobs shrink, cities with vacancies grow, and the region's unemployment
falls towards what its jobs allow, the faster the farther people will move. The map colours each city by its
unemployment, and its arrows show where people move: the wider, the more.

In Chaox, cities.csv is one of the simulation's data files; chaox run reads it from data/ next to migration.py. The
cities are made up for this example.
"""

import numpy as np
import pandas as pd

import chaox as cx

params = cx.params(
    mobility=cx.number(0.02, min=0.0, max=0.2, help="Share of the unemployed looking elsewhere each day", unit="1/day"),
    range=cx.number(30.0, min=1.0, max=300.0, help="How far people will move for work", unit="km"),
)
cx.settings(steps=365, dt=1.0)

# Read once, when the file loads: one row per city.
CITIES = pd.read_csv(cx.data("cities.csv"))
NAMES = CITIES["city"].tolist()
XY = CITIES[["x_km", "y_km"]].to_numpy(dtype=float)
DISTANCE = np.linalg.norm(XY[:, None, :] - XY[None, :, :], axis=-1)  # km between every two cities


def setup(sim):
    sim.workers = CITIES["workers"].to_numpy(dtype=float)
    sim.jobs = CITIES["jobs"].to_numpy(dtype=float)
    sim.start = unemployment(sim)
    sim.moved = 0.0
    show(sim, np.zeros_like(DISTANCE))


def unemployment(sim):
    """The region's share of workers without a job."""
    return np.maximum(sim.workers - sim.jobs, 0).sum() / sim.workers.sum()


def step(sim, dt):
    p = sim.params
    unemployed = np.maximum(sim.workers - sim.jobs, 0)
    vacancies = np.maximum(sim.jobs - sim.workers, 0)
    if vacancies.sum() == 0:
        show(sim, np.zeros_like(DISTANCE))
        return
    # The unemployed who look elsewhere look where the vacancies are, and take a job d km away with the chance
    # exp(-d / range): near jobs go first, far ones slowly.
    take = (vacancies / vacancies.sum())[None, :] * np.exp(-DISTANCE / p.range)
    np.fill_diagonal(take, 0.0)  # a city with vacancies has no unemployed: nobody moves to their own city
    flows = (p.mobility * dt * unemployed)[:, None] * take  # flows[i, j]: people moving from city i to city j
    # A city takes at most its vacancies: what would arrive beyond them stays at home.
    arriving = flows.sum(axis=0)
    flows *= np.divide(vacancies, arriving, out=np.ones_like(arriving), where=arriving > vacancies)
    sim.workers += flows.sum(axis=0) - flows.sum(axis=1)
    sim.moved += flows.sum()
    show(sim, flows / dt)


def show(sim, flows):
    """Draw the cities, and flows[i, j] people a day moving from city i to city j."""
    rate = np.maximum(sim.workers - sim.jobs, 0) / sim.workers
    cx.points(
        "map",
        XY,
        size=3 + np.sqrt(sim.workers) / 25,
        color=100 * rate,
        palette="coolwarm",
        vmin=0,
        vmax=20,
        label=NAMES,
        bounds=(0, 0, 100, 100),
    )
    # An arrow for every route that at least one person a day takes, from 3 km after a city to 3 km before the next.
    origin, target = np.nonzero(flows >= 1)
    gap = 3 * (XY[target] - XY[origin]) / DISTANCE[origin, target][:, None]
    cx.shapes(
        "moves",
        [{"arrow": ends} for ends in np.stack([XY[origin] + gap, XY[target] - gap], axis=1)],
        color="#8b8fa3",
        width=np.sqrt(flows[origin, target]) / 2,
        layer_on="map",
    )
    cx.metric("unemployment", 100 * unemployment(sim), unit="%")
    cx.metric("moving", flows.sum(), unit="people/day")
    cx.value(
        "by city",
        [
            {"city": name, "workers": round(w), "jobs": round(j), "unemployed %": round(100 * r, 1)}
            for name, w, j, r in zip(NAMES, sim.workers, sim.jobs, rate, strict=True)
        ],
    )


def summary(sim):
    workers, jobs = sim.workers.sum(), sim.jobs.sum()
    return {
        "unemployment_start": round(100 * sim.start, 2),
        "unemployment": round(100 * unemployment(sim), 2),
        "lowest_possible": round(100 * max(workers - jobs, 0) / workers, 2),
        "moved": round(sim.moved),
        "workers": round(workers),
    }
```

`data/cities.csv`:

```csv
city,x_km,y_km,workers,jobs
Northgate,22,78,120000,96000
Riverton,48,64,85000,88000
Millbrook,81,72,40000,52000
Eastport,90,38,60000,57000
Oakvale,12,46,18000,15000
Stonebridge,36,30,25000,27000
Westfield,6,14,33000,30000
Harbor Point,64,10,50000,47000
Fairhaven,58,40,12000,13500
Pinecrest,30,94,9000,7000
Lakeside,72,88,22000,24000
Brightwater,44,6,30000,31000
```

## Particle fountain

A fountain of particles: each leaves the nozzle with a random speed and angle, falls under gravity and
air drag, bounces off the floor, and is reborn at the nozzle when it gets too old. A fixed pool of
particles in numpy arrays, coloured by age.

`particle_system.py` · packages: numpy · channels: `metric`, `points`

```python
"""Particle fountain

A fountain of particles: each leaves the nozzle with a random speed and angle, falls under gravity and
air drag, bounces off the floor, and is reborn at the nozzle when it gets too old. A fixed pool of
particles in numpy arrays, coloured by age.
"""

import numpy as np

import chaox as cx

params = cx.params(
    particles=cx.integer(1500, min=50, max=20000, step=50, help="Size of the particle pool"),
    speed=cx.number(30.0, min=5.0, max=60.0, help="Mean launch speed", unit="m/s"),
    spread=cx.number(12.0, min=0.0, max=45.0, help="Spread of launch angles", unit="°"),
    lifetime=cx.number(5.0, min=0.5, max=20.0, help="How long a particle lives", unit="s"),
    gravity=cx.number(9.81, min=0.0, max=30.0, unit="m/s²"),
    drag=cx.number(0.1, min=0.0, max=1.0, help="Air drag per second", unit="1/s"),
)
cx.settings(steps=600, dt=0.02)

NOZZLE = np.array([50.0, 0.0])
BOUNCE = 0.5  # share of vertical speed kept when bouncing off the floor


def launch(sim, count):
    """Positions and velocities for count new particles at the nozzle."""
    p = sim.params
    angle = np.radians(90 + sim.rng.normal(0, p.spread, count))
    speed = p.speed * sim.rng.uniform(0.8, 1.2, count)
    return np.tile(NOZZLE, (count, 1)), np.column_stack([np.cos(angle), np.sin(angle)]) * speed[:, None]


def setup(sim):
    n = sim.params.particles
    sim.pos, sim.vel = launch(sim, n)
    # Start with ages spread over a lifetime, so particles are reborn a few at a time, not all at once.
    sim.age = sim.rng.uniform(0, sim.params.lifetime, n)
    sim.born = 0


def step(sim, dt):
    p = sim.params
    sim.vel[:, 1] -= p.gravity * dt
    sim.vel *= 1 - p.drag * dt
    sim.pos += sim.vel * dt
    sim.age += dt

    below = sim.pos[:, 1] < 0
    sim.pos[below, 1] *= -1
    sim.vel[below, 1] *= -BOUNCE

    old = sim.age > p.lifetime
    sim.pos[old], sim.vel[old] = launch(sim, int(old.sum()))
    sim.age[old] = 0
    sim.born += int(old.sum())

    cx.points(
        "fountain",
        sim.pos,
        color=sim.age,
        palette="inferno",
        vmin=0,
        vmax=p.lifetime,
        size=2.5,
        bounds=(0, 0, 100, 60),
    )
    cx.metric("mean height", sim.pos[:, 1].mean(), unit="m")
    cx.metric("kinetic energy", 0.5 * (sim.vel**2).sum(axis=1).mean(), unit="J/kg")
    cx.metric("born per second", old.sum() / dt)


def summary(sim):
    return {"born": sim.born, "mean_height": float(sim.pos[:, 1].mean()), "max_height": float(sim.pos[:, 1].max())}
```

## Town meeting with LLM agents

Eight residents sit in a circle and debate whether to build a park. Each round, everyone who heard a neighbour
change their mind decides again with the language model: one cx.llm_batch per round, with a JSON schema for
the answer. The others keep their stance without a call, which saves most calls once opinions settle. It needs
a model: a server run with AI, CHAOX_LLM_PROVIDER on your machine, or the recorded calls next to this file
(chaox run llm_town_meeting.py --llm-replay llm_town_meeting.llm.jsonl), which come from a scripted stand-in
model, not a real one.

`llm_town_meeting.py` · packages: numpy · channels: `metric`, `points`, `value`

```python
"""Town meeting with LLM agents

Eight residents sit in a circle and debate whether to build a park. Each round, everyone who heard a neighbour
change their mind decides again with the language model: one cx.llm_batch per round, with a JSON schema for
the answer. The others keep their stance without a call, which saves most calls once opinions settle. It needs
a model: a server run with AI, CHAOX_LLM_PROVIDER on your machine, or the recorded calls next to this file
(chaox run llm_town_meeting.py --llm-replay llm_town_meeting.llm.jsonl), which come from a scripted stand-in
model, not a real one.
"""

import numpy as np

import chaox as cx

params = cx.params(
    rounds=cx.integer(6, min=1, max=20, help="Rounds of discussion at most"),
    stubborn=cx.boolean(False, help="Tell the residents to rarely change their minds"),
)
cx.settings(steps=20, dt=1.0)

RESIDENTS = [  # name, who they are, what they think at first, and why
    ("Ana", "a retired teacher who walks by the river every morning", "for", "I miss a bench by the water."),
    ("Ben", "a shop owner who worries about his customers", "against", "My customers park on that lot."),
    ("Chloe", "a parent of two small children", "for", "The nearest playground is a bus ride away."),
    ("Dev", "a council accountant who watches the budget", "against", "Nobody has said who pays for it."),
    ("Elena", "a nurse who works night shifts", "undecided", "Green is good, noise while I sleep isn't."),
    ("Femi", "a student who plays football", "for", "We have nowhere to play."),
    ("Greta", "a builder who wanted to put flats on the lot", "against", "The town needs homes more than grass."),
    ("Hugo", "a bird watcher", "undecided", "Herons nest there. It depends on the plan."),
]
STANCES = {"for": "#4caf50", "against": "#e45756", "undecided": "#9e9e9e"}  # each with its colour
DECISION = {
    "type": "object",
    "properties": {"stance": {"enum": list(STANCES)}, "reason": {"type": "string", "maxLength": 120}},
    "required": ["stance", "reason"],
}
SYSTEM = (
    "You are a resident at a town meeting about building a park on the empty lot by the river. "
    "Stay in character, answer what your neighbours said, and give a short reason. "
)
OPEN = "You want the town to agree: an idea that meets your worry, or a better argument, changes your mind."
STUBBORN = "You rarely change your mind."


def setup(sim):
    n = len(RESIDENTS)
    sim.stance = [stance for _, _, stance, _ in RESIDENTS]
    sim.reason = [reason for _, _, _, reason in RESIDENTS]
    sim.changed = [True] * n  # everyone has just spoken
    sim.calls = 0
    angle = np.linspace(0, 2 * np.pi, n, endpoint=False)
    sim.seats = np.column_stack([np.cos(angle), np.sin(angle)])
    show(sim, asked=0)


def prompt(sim, i):
    n = len(RESIDENTS)
    name, who, *_ = RESIDENTS[i]
    heard = []
    for j in ((i - 1) % n, (i + 1) % n):
        heard.append(f"{RESIDENTS[j][0]} said ({sim.stance[j]}): {sim.reason[j]}")
    return (
        f"You are {name}, {who}. Your stance so far: {sim.stance[i]}. {sim.reason[i]}\n"
        + "\n".join(heard)
        + "\nWhat is your stance now: for, against or undecided?"
    )


def step(sim, dt):
    n = len(RESIDENTS)
    # Only someone who changed their mind, or whose neighbour did, has something new to think about. The others' answers
    # stand and cost nothing.
    ask = [i for i in range(n) if sim.changed[i] or sim.changed[(i - 1) % n] or sim.changed[(i + 1) % n]]
    system = SYSTEM + (STUBBORN if sim.params.stubborn else OPEN)
    answers = cx.llm_batch([prompt(sim, i) for i in ask], system=system, schema=DECISION, max_tokens=120)
    changed = [False] * n
    for i, answer in zip(ask, answers, strict=True):
        changed[i] = answer["stance"] != sim.stance[i]
        sim.stance[i], sim.reason[i] = answer["stance"], answer["reason"]
    sim.changed = changed
    sim.calls += len(ask)
    show(sim, asked=len(ask))


def show(sim, asked):
    cx.points(
        "room",
        sim.seats,
        color=[list(STANCES).index(s) for s in sim.stance],
        states=STANCES,
        size=14,
        label=[name for name, *_ in RESIDENTS],
        bounds=(-1.5, -1.5, 1.5, 1.5),
    )
    for stance in STANCES:
        cx.metric(stance, sim.stance.count(stance), group="residents")
    cx.metric("model calls", asked)
    cx.value("said", {name: f"{sim.stance[i]}: {sim.reason[i]}" for i, (name, *_) in enumerate(RESIDENTS)})


def done(sim):
    # The meeting ends after its rounds, or once a round changed nobody's mind.
    return sim.step >= sim.params.rounds or not any(sim.changed)


def summary(sim):
    return {**{stance: sim.stance.count(stance) for stance in STANCES}, "model_calls": sim.calls}
```

## Wolves and sheep

A spatial predator-prey model with individual animals. Sheep wander and breed (more slowly as the field
fills up); wolves chase the nearest sheep they can see, gain energy by eating, spend it to live, breed
when well fed and starve when not. Sheep in the fenced strip on the left are safe, and now and then a
wolf wanders in from outside, so neither side dies out for good. The populations rise and fall in turn.
Agents are rows of numpy arrays: births append rows and deaths drop them.

`predator_prey.py` · packages: numpy · channels: `metric`, `points`

```python
"""Wolves and sheep

A spatial predator-prey model with individual animals. Sheep wander and breed (more slowly as the field
fills up); wolves chase the nearest sheep they can see, gain energy by eating, spend it to live, breed
when well fed and starve when not. Sheep in the fenced strip on the left are safe, and now and then a
wolf wanders in from outside, so neither side dies out for good. The populations rise and fall in turn.
Agents are rows of numpy arrays: births append rows and deaths drop them.
"""

import numpy as np

import chaox as cx

params = cx.params(
    sheep=cx.integer(400, min=10, max=3000, step=10, help="Starting sheep"),
    wolves=cx.integer(40, min=1, max=300, help="Starting wolves"),
    sheep_birth=cx.number(0.3, min=0.0, max=1.0, help="Lambs per sheep per unit time, on an empty field"),
    capacity=cx.integer(1000, min=100, max=5000, step=100, help="Sheep the field can hold"),
    vision=cx.number(10.0, min=1.0, max=40.0, help="How far a wolf sees"),
    wolf_speed=cx.number(3.0, min=0.5, max=10.0),
    food=cx.number(1.0, min=0.2, max=5.0, help="Energy a wolf gains from a sheep"),
    hunger=cx.number(0.8, min=0.05, max=3.0, help="Energy a wolf spends per unit time"),
    refuge=cx.number(10.0, min=0.0, max=50.0, help="Width of the fenced strip where sheep are safe"),
    immigration=cx.number(0.1, min=0.0, max=2.0, help="Wolves wandering in per unit time"),
)
cx.settings(steps=3000, dt=0.1)

SIZE = 100.0
CATCH = 1.5  # a wolf this close to a sheep eats it
SHEEP_SPEED = 1.0
MAX_SHEEP, MAX_WOLVES = 5000, 1000


def setup(sim):
    p = sim.params
    sim.sheep = sim.rng.uniform(0, SIZE, (p.sheep, 2))
    sim.wolves = sim.rng.uniform(0, SIZE, (p.wolves, 2))
    sim.energy = sim.rng.uniform(0.5, 1.5, p.wolves) * p.food
    sim.eaten = 0
    show(sim)


def wrapped(offset):
    """The shortest offset on a field that wraps around at the edges."""
    return (offset + SIZE / 2) % SIZE - SIZE / 2


def step(sim, dt):
    p = sim.params
    rng = sim.rng

    # Sheep wander.
    sim.sheep = (sim.sheep + rng.normal(0, SHEEP_SPEED * np.sqrt(dt), sim.sheep.shape)) % SIZE

    # Wolves head for the nearest sheep in sight, or wander.
    move = rng.normal(0, p.wolf_speed * np.sqrt(dt), sim.wolves.shape)
    if len(sim.sheep) and len(sim.wolves):
        offset = wrapped(sim.sheep[None, :, :] - sim.wolves[:, None, :])  # (wolves, sheep, 2)
        dist = np.hypot(offset[..., 0], offset[..., 1])
        dist[:, sim.sheep[:, 0] < p.refuge] = np.inf  # wolves can't get at sheep behind the fence
        nearest = dist.argmin(axis=1)
        d = dist[np.arange(len(sim.wolves)), nearest]
        chasing = d < p.vision
        towards = offset[np.arange(len(sim.wolves)), nearest] / np.maximum(d, 1e-9)[:, None]
        move[chasing] = towards[chasing] * np.minimum(p.wolf_speed * dt, d[chasing])[:, None]

        # Each sheep in reach is eaten once, by the first wolf that reaches it.
        hungry = np.flatnonzero(d < CATCH)
        prey, first = np.unique(nearest[hungry], return_index=True)
        sim.energy[hungry[first]] += p.food
        sim.sheep = np.delete(sim.sheep, prey, axis=0)
        sim.eaten += len(prey)
    sim.wolves = (sim.wolves + move) % SIZE

    # Wolves live on their energy, starve without it, and split it with a cub when well fed.
    sim.energy -= p.hunger * dt
    alive = sim.energy > 0
    sim.wolves, sim.energy = sim.wolves[alive], sim.energy[alive]
    parents = np.flatnonzero(sim.energy > 2 * p.food)[: MAX_WOLVES - len(sim.wolves)]
    sim.energy[parents] /= 2
    cubs = (sim.wolves[parents] + rng.normal(0, 1, (len(parents), 2))) % SIZE
    sim.wolves = np.vstack([sim.wolves, cubs])
    sim.energy = np.concatenate([sim.energy, sim.energy[parents]])
    if rng.random() < p.immigration * dt:
        sim.wolves = np.vstack([sim.wolves, rng.uniform(0, SIZE, (1, 2))])
        sim.energy = np.append(sim.energy, p.food)

    # Sheep breed logistically: fewer lambs as the field fills up.
    crowding = max(0.0, 1 - len(sim.sheep) / p.capacity)
    births = rng.random(len(sim.sheep)) < p.sheep_birth * crowding * dt
    lambs = (sim.sheep[births] + rng.normal(0, 1, (int(births.sum()), 2))) % SIZE
    sim.sheep = np.vstack([sim.sheep, lambs])[:MAX_SHEEP]
    show(sim)


def show(sim):
    animals = np.vstack([sim.sheep, sim.wolves])
    colors = ["#e8e8e8"] * len(sim.sheep) + ["#e45756"] * len(sim.wolves)
    sizes = [3] * len(sim.sheep) + [6] * len(sim.wolves)
    cx.points("field", animals, color=colors, size=sizes, bounds=(0, 0, SIZE, SIZE))
    cx.metric("sheep in the refuge", int((sim.sheep[:, 0] < sim.params.refuge).sum()))
    cx.metric("sheep", len(sim.sheep), group="population")
    cx.metric("wolves", len(sim.wolves), group="population")


def done(sim):
    return len(sim.sheep) == 0


def summary(sim):
    return {"sheep": len(sim.sheep), "wolves": len(sim.wolves), "eaten": sim.eaten, "time": sim.t}
```
