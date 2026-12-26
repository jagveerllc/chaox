"""Ants find food and lay pheromone trails home; evaporation keeps the trails fresh."""

import numpy as np

import chaox as cx

params = cx.params(
    ants=cx.integer(50, min=1, max=2000),
    evaporation=cx.number(0.05, min=0.0, max=1.0, help="Share of pheromone lost per step"),
)
cx.settings(steps=1000, dt=1.0)

SIZE = 50
NEST = (25, 25)
PILES = [(10, 10), (40, 15), (25, 42)]
MOVES = [(dx, dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1) if (dx, dy) != (0, 0)]


def setup(sim):
    sim.food = np.zeros((SIZE, SIZE), dtype=int)
    for x, y in PILES:
        sim.food[x - 2 : x + 3, y - 2 : y + 3] = 4
    sim.pheromone = np.zeros((SIZE, SIZE))
    sim.pos = np.tile(NEST, (sim.params.ants, 1))
    sim.carrying = np.zeros(sim.params.ants, dtype=bool)
    sim.delivered = 0
    show(sim)


def step(sim, dt):
    for a in range(len(sim.pos)):
        x, y = sim.pos[a]
        if sim.carrying[a]:
            sim.pheromone[x, y] += 1
            x, y = x + np.sign(NEST[0] - x), y + np.sign(NEST[1] - y)
            if (x, y) == NEST:
                sim.carrying[a] = False
                sim.delivered += 1
        else:
            options = [(x + dx, y + dy) for dx, dy in MOVES if 0 <= x + dx < SIZE and 0 <= y + dy < SIZE]
            weights = np.array([1 + sim.pheromone[c] for c in options])
            x, y = options[sim.rng.choice(len(options), p=weights / weights.sum())]
            if sim.food[x, y] > 0:
                sim.food[x, y] -= 1
                sim.carrying[a] = True
        sim.pos[a] = x, y
    sim.pheromone *= 1 - sim.params.evaporation
    show(sim)


def show(sim):
    cx.metric("food_at_nest", sim.delivered, group="food")
    cx.metric("food_left", sim.food.sum(), group="food")
    cx.metric("carrying", int(sim.carrying.sum()))
    cx.metric("pheromone", sim.pheromone.sum())
    cx.grid("trails", sim.pheromone.T, palette="magma", bounds=(0, 0, SIZE, SIZE))
    cx.points("ants", sim.pos + 0.5, color=np.where(sim.carrying, "orange", "white").tolist(), size=3,
              bounds=(0, 0, SIZE, SIZE))
