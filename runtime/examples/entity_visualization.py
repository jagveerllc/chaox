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
