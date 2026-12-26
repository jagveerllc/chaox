"""Wolves, sheep and regrowing grass on a wrap-around grid (agent-based, one animal at a time)."""

import numpy as np

import chaox as cx

params = cx.params(
    size=cx.integer(40, min=5, max=200),
    sheep=cx.integer(100, min=0, max=5000, help="Starting sheep"),
    wolves=cx.integer(25, min=0, max=5000, help="Starting wolves"),
    regrowth=cx.integer(30, min=1, max=500, help="Steps for eaten grass to grow back"),
    sheep_gain=cx.number(4.0, min=0.0, max=50.0),
    wolf_gain=cx.number(20.0, min=0.0, max=100.0),
    sheep_birth=cx.number(0.04, min=0.0, max=1.0),
    wolf_birth=cx.number(0.05, min=0.0, max=1.0),
)
cx.settings(steps=500, dt=1.0)

MOVES = [(dx, dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1) if (dx, dy) != (0, 0)]


class Animal:
    __slots__ = ("alive", "energy", "kind", "x", "y")

    def __init__(self, kind, x, y, energy):
        self.kind, self.x, self.y, self.energy, self.alive = kind, x, y, energy, True


def setup(sim):
    p = sim.params
    sim.grass = np.ones((p.size, p.size), dtype=bool)
    sim.regrow = np.zeros((p.size, p.size), dtype=int)
    sim.animals = []
    for kind, count, top in (("sheep", p.sheep, 8), ("wolf", p.wolves, 40)):
        for _ in range(count):
            x, y = sim.rng.integers(p.size, size=2)
            sim.animals.append(Animal(kind, int(x), int(y), float(sim.rng.integers(1, top + 1))))
    show(sim)


def step(sim, dt):
    p = sim.params
    sheep_at = {}
    for a in sim.animals:
        if a.kind == "sheep":
            sheep_at.setdefault((a.x, a.y), set()).add(a)
    for i in sim.rng.permutation(len(sim.animals)):
        a = sim.animals[i]
        if not a.alive:
            continue
        dx, dy = MOVES[sim.rng.integers(len(MOVES))]
        if a.kind == "sheep":
            sheep_at[(a.x, a.y)].discard(a)
        a.x, a.y = (a.x + dx) % p.size, (a.y + dy) % p.size
        a.energy -= 1
        if a.kind == "sheep":
            sheep_at.setdefault((a.x, a.y), set()).add(a)
            if sim.grass[a.x, a.y]:
                sim.grass[a.x, a.y] = False
                sim.regrow[a.x, a.y] = p.regrowth
                a.energy += p.sheep_gain
        else:
            prey = sheep_at.get((a.x, a.y))
            if prey:
                victim = prey.pop()
                victim.alive = False
                a.energy += p.wolf_gain
        if a.energy <= 0:
            a.alive = False
            if a.kind == "sheep":
                sheep_at[(a.x, a.y)].discard(a)
    eaten = ~sim.grass
    sim.regrow[eaten] -= 1
    sim.grass |= eaten & (sim.regrow <= 0)
    born = []
    for a in sim.animals:
        if a.alive and sim.rng.random() < (p.sheep_birth if a.kind == "sheep" else p.wolf_birth):
            a.energy /= 2
            born.append(Animal(a.kind, a.x, a.y, a.energy))
    sim.animals = [a for a in sim.animals if a.alive] + born
    show(sim)


def show(sim):
    sheep = [(a.x, a.y) for a in sim.animals if a.kind == "sheep"]
    wolves = [(a.x, a.y) for a in sim.animals if a.kind == "wolf"]
    cx.metric("sheep", len(sheep), group="animals")
    cx.metric("wolves", len(wolves), group="animals")
    cx.metric("grass", int(sim.grass.sum()))
    cx.grid("pasture", sim.grass.T, vmin=0, vmax=1, palette="viridis", bounds=(0, 0, sim.params.size, sim.params.size))
    shift = np.array([0.5, 0.5])
    cx.points("flock", np.array(sheep, dtype=float).reshape(-1, 2) + shift, color="white", size=3)
    cx.points("pack", np.array(wolves, dtype=float).reshape(-1, 2) + shift, color="tomato", size=4)
