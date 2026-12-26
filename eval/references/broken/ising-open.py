"""Broken: the lattice has open edges instead of periodic boundaries."""

import math

import numpy as np

import chaox as cx

params = cx.params(
    size=cx.integer(32, min=4, max=256),
    cold=cx.number(1.5, min=0.1, max=10.0, help="Temperature for the first part"),
    hot=cx.number(4.0, min=0.1, max=10.0, help="Temperature after the switch"),
    switch_step=cx.integer(300, min=0, max=100_000),
)
cx.settings(steps=600, dt=1.0)


def temperature(sim):
    return sim.params.cold if sim.step < sim.params.switch_step else sim.params.hot


def setup(sim):
    n = sim.params.size
    sim.spins = np.ones((n, n), dtype=np.int64)
    sim.temp = temperature(sim)
    show(sim)


def step(sim, dt):
    n = sim.params.size
    sim.temp = temperature(sim)
    s = sim.spins.tolist()  # plain lists are much faster than numpy for single-site updates
    accept = {de: math.exp(-de / sim.temp) for de in (4, 8)}
    rows = sim.rng.integers(n, size=n * n).tolist()
    cols = sim.rng.integers(n, size=n * n).tolist()
    draws = sim.rng.random(n * n).tolist()
    for i, j, u in zip(rows, cols, draws, strict=True):
        neighbours = (
            (s[i + 1][j] if i + 1 < n else 0)
            + (s[i - 1][j] if i > 0 else 0)
            + (s[i][j + 1] if j + 1 < n else 0)
            + (s[i][j - 1] if j > 0 else 0)
        )
        de = 2 * s[i][j] * neighbours
        if de <= 0 or u < math.exp(-de / sim.temp):
            s[i][j] = -s[i][j]
    sim.spins = np.array(s, dtype=np.int64)
    show(sim)


def show(sim):
    s = sim.spins
    bonds = np.zeros_like(s)
    bonds[1:, :] += s[1:, :] * s[:-1, :]
    bonds[:, 1:] += s[:, 1:] * s[:, :-1]
    cx.metric("magnetization", s.mean())
    cx.metric("energy", -bonds.sum() / s.size)
    cx.metric("temperature", sim.temp)
    cx.grid("spins", s, vmin=-1, vmax=1, palette="gray")
