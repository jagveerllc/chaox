"""Broken: fire also spreads diagonally (8 neighbours instead of 4)."""

import numpy as np

import chaox as cx

params = cx.params(
    size=cx.integer(60, min=10, max=1000, help="Cells along each side"),
    density=cx.number(0.7, min=0.0, max=1.0, help="Chance that a cell holds a tree"),
)
cx.settings(steps=300, dt=1.0)

EMPTY, TREE, FIRE, ASH = 0, 1, 2, 3


def setup(sim):
    n = sim.params.size
    sim.forest = np.where(sim.rng.random((n, n)) < sim.params.density, TREE, EMPTY)
    left = sim.forest[:, 0]
    left[left == TREE] = FIRE
    show(sim)


def step(sim, dt):
    f = sim.forest
    fire = f == FIRE
    near_fire = np.zeros_like(fire)
    near_fire[1:, :] |= fire[:-1, :]
    near_fire[:-1, :] |= fire[1:, :]
    near_fire[:, 1:] |= fire[:, :-1]
    near_fire[:, :-1] |= fire[:, 1:]
    near_fire[1:, 1:] |= fire[:-1, :-1]
    near_fire[:-1, :-1] |= fire[1:, 1:]
    near_fire[1:, :-1] |= fire[:-1, 1:]
    near_fire[:-1, 1:] |= fire[1:, :-1]
    new = f.copy()
    new[fire] = ASH
    new[(f == TREE) & near_fire] = FIRE
    sim.forest = new
    show(sim)


def show(sim):
    f = sim.forest
    cx.metric("trees", np.count_nonzero(f == TREE), group="cells")
    cx.metric("burning", np.count_nonzero(f == FIRE), group="cells")
    cx.metric("burnt", np.count_nonzero(f == ASH), group="cells")
    cx.grid("forest", f[::-1], vmin=0, vmax=3, palette="inferno")
