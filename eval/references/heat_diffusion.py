"""Heat spreading from a hot corner through a plate with insulated edges (explicit finite differences)."""

import numpy as np

import chaox as cx

params = cx.params(
    size=cx.integer(50, min=12, max=500, help="Cells along each side"),
    diffusivity=cx.number(1.0, min=0.01, max=1.25),
    hot=cx.number(100.0, min=1.0, max=1000.0, help="Starting temperature of the hot square"),
)
cx.settings(steps=500, dt=0.2)


def setup(sim):
    n = sim.params.size
    sim.temp = np.zeros((n, n))
    sim.temp[:10, :10] = sim.params.hot
    show(sim)


def step(sim, dt):
    t = sim.temp
    # Ghost cells copy the edge: no gradient, so no heat crosses the edge.
    p = np.pad(t, 1, mode="edge")
    laplacian = p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:] - 4 * t
    sim.temp = t + sim.params.diffusivity * dt * laplacian
    show(sim)


def show(sim):
    t = sim.temp
    cx.metric("total_heat", t.sum())
    cx.metric("max_temp", t.max(), group="temperature")
    cx.metric("min_temp", t.min(), group="temperature")
    cx.metric("corner_temp", t[-1, -1], group="temperature")
    cx.grid("plate", t, vmin=0, vmax=sim.params.hot, palette="inferno")
