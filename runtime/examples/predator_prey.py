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
