"""Independent ±1 random walkers on a line: the mean stays at 0 and the mean squared displacement grows as t."""

import numpy as np

import chaox as cx

params = cx.params(walkers=cx.integer(2000, min=10, max=100_000, help="Number of walkers"))
cx.settings(steps=400, dt=1.0)


def setup(sim):
    sim.x = np.zeros(sim.params.walkers)
    show(sim)


def step(sim, dt):
    sim.x += sim.rng.choice([-1.0, 1.0], size=sim.x.size)
    show(sim)


def show(sim):
    cx.metric("mean_position", sim.x.mean())
    cx.metric("msd", np.mean(sim.x**2))
    # Spread the walkers vertically so the cloud is visible.
    rows = np.arange(sim.x.size) % 100
    cx.points("walkers", np.column_stack([sim.x, rows]), size=2, bounds=(-60, -1, 60, 100))
